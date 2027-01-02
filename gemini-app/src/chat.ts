import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InteractionAnswer, KernelSessionContext, KernelTurn, Question } from "@baocode/kernel-sdk";

import { MEDIA, memoryScopeNote, sessionRules, sessionServers } from "./abilities";
import { type GeminiApp, GeminiError, PATIENCE_MS, until } from "./app";
import { opening } from "./opening";
import { expandManualSkill, hookAndToolNotes, prepareSkills } from "./skill-copies";
import type { Reviewer } from "./reviewer";
import { collect, match } from "./media";
import { type Card, type Reply, folderRequest, readReply } from "./reply";
import type { Row, Store } from "./store";
import { readWhenReady, transientRead } from "./store";
import { trackReply } from "./window-lock";

/** What every conversation shares: one Gemini window and one file of chats. */
export interface Gemini {
  app: GeminiApp;
  reviewer(model: string, ctx: KernelSessionContext): Reviewer;
  store(): Promise<Store>;
  /** Where Gemini copies a chat's folders to before it changes anything in them. */
  backup(chat: string): string;
}

/** What goes to Gemini: a message of the user's, or a colleague's errand or report. */
export type Letter = Pick<KernelTurn, "text" | "notes" | "images">;

const POLL_MS = 80;
const QUIET_MS = 3 * 60_000;
/** Gemini answers its helpers' reports in a message of its own, a moment after the last is done. */
const REPORT_MS = 3000;

const words = (text: string) => text.replace(/\s+/g, " ").trim();

// Commands and unknown cards always require the exact storage revision.
function requestKey(row: Row, reply: Reply) {
  if (!row.fromUser && reply.finished && reply.state === "waiting") {
    const last = reply.steps.at(-1);
    if (reply.questions) return JSON.stringify([row.id, last?.id, reply.questions]);
    if (reply.card && last?.id && last.source === "client" && last.tool === "connect_folders") {
      const payload = folderRequest(row.message, last.id);
      if (payload) return JSON.stringify([row.chat, row.id, last, reply.card, payload]);
    }
  }
  return `${row.id}:${row.version}`;
}

function waitingForInput(store: Store, chat: string) {
  const last = store.lastPair(chat).at(-1);
  if (!last || last.fromUser) return false;
  const reply = readReply(last.message);
  return reply.finished && reply.state === "waiting";
}

const textOf = ({ text, notes = [] }: Letter) => [text, ...notes].join("\n\n");

/** Gemini takes files, not data. */
function saveImages(images: { data: string; mediaType: string }[]): { files: string[]; remove(): void } {
  if (!images.length) return { files: [], remove() {} };
  const folder = mkdtempSync(join(tmpdir(), "gemini-app-"));
  const files = images.map(({ data, mediaType }, index) => {
    const file = join(folder, `image-${index + 1}.${mediaType.split("/")[1] ?? "png"}`);
    writeFileSync(file, Buffer.from(data, "base64"));
    return file;
  });
  return { files, remove: () => rmSync(folder, { recursive: true, force: true }) };
}

/** A chat in Gemini, and what it is at work on there. */
export class Chat {
  /** Keep follow-ups on the model selected when the current turn began. */
  private activeModel?: string;
  private activeRow?: number;
  /** Goes off when the user stops that. */
  private signal = AbortSignal.abort();
  /** The request under way, and which of Gemini's messages since the letter it is in. */
  private request: {
    id: string; message: number; version: string;
    card: Card | Question[]; answer?: InteractionAnswer;
  } | null = null;
  /** Letters on their way to Gemini that belong to what it is at work on. */
  private joining = 0;

  constructor(
    private readonly ctx: KernelSessionContext,
    private readonly gemini: Gemini,
    /** Null until Gemini has its first message. */
    public id: string | null,
    /** Goes before what the user is told of a colleague's chat; empty for their own. */
    private readonly who = "",
  ) {}

  /** Sends a letter, in a new chat if there is none yet, and gives it back as Gemini saved it; null when stopped before. */
  async send(letter: Letter, model: string, signal: AbortSignal, background = false, beforeSubmit?: () => void): Promise<Row | null> {
    const { app } = this.gemini;
    if (this.activeModel) throw new GeminiError("上一条任务还未确认停止，请先检查 Gemini。");
    this.signal = signal;
    const store = await this.gemini.store();
    return app.exclusive(async () => {
      if (signal.aborted) return null;
      if (this.id && await readWhenReady(() => waitingForInput(store, this.id!), signal)) {
        throw new GeminiError("Gemini 正等你在 Mac 上回答。请先处理原任务中的卡片，不要重发操作。");
      }
      const review = background && !this.id;
      const previous = review ? new Set<string>() : undefined;
      if (previous) {
        app.checkReviewStart(store);
        app.selected(undefined, previous);
        await app.startTask(undefined);
      } else if (background) app.checkReviewWindow(true);
      if (this.id) {
        await this.show(store);
        this.checkTaskMode(app);
      }
      const body = background || this.who ? letter.text : this.expandManual(letter.text);
      const outgoing: Letter = body === letter.text ? letter : { ...letter, text: body };
      const text = this.id || review ? textOf(outgoing) : await this.begin(outgoing);
      if (signal.aborted) return null;
      await app.pickModel(model, signal);
      if (review) app.checkEmptyTask();
      const sent = await this.deliver(text, letter, store, signal, model, false, background, beforeSubmit);
      if (!sent) return null;
      if (previous && (previous.has(sent.chat) || store.saved(0, sent.chat)[0]?.id !== sent.id)) {
        throw new GeminiError("无法确认复核任务的归属，未采纳。");
      }
      this.id = sent.chat;
      this.activeModel = model;
      this.activeRow = sent.id;
      return sent;
    }, signal);
  }

  /** Reattach to a verified native turn without replaying its instructions. */
  async recover(row: Row, model: string, signal: AbortSignal, tell: (index: number, reply: Reply) => void) {
    if (row.chat !== this.id || (this.activeModel && (!this.signal.aborted || row.id !== this.activeRow))) {
      throw new GeminiError("任务归属发生变化，未重新发送。");
    }
    const store = await this.gemini.store();
    const history = await readWhenReady(() => store.following(row), signal);
    const boundary = history.findIndex((r, i) => {
      const previous = history[i-1];
      if (!r.fromUser || !previous || previous.fromUser) return false;
      const reply = readReply(previous.message);
      return reply.finished && reply.state === "done";
    });
    if (boundary >= 0) {
      this.activeModel = undefined;
      const completed = history.slice(0,boundary).filter(r=>!r.fromUser).map(r=>readReply(r.message));
      completed.forEach((reply,i)=>tell(i,reply));
      this.ctx.emit.notice(row.id+":later","warning","原任务已有后续消息。仅恢复先前已完成的回复，未处理后续操作。");
      return completed;
    }
    this.signal = signal;
    this.activeModel = model;
    this.activeRow = row.id;
    return this.follow(row, tell);
  }

  /** Has Gemini take in a letter with what it is at work on; false when that has to wait. */
  async steer(letter: Letter, user = true, beforeSubmit?: () => void, submitted?:(row:Row)=>void): Promise<boolean> {
    const { signal } = this;
    this.joining++;
    try {
      const store = await this.gemini.store();
      return await this.gemini.app.exclusive(async () => {
        // It may be done, or have come to a request the user has to answer first, while others had the window.
        if (!this.activeModel || signal !== this.signal || signal.aborted || this.request) return false;
        await this.show(store);
        if (this.request) return false;
        this.checkTaskMode(this.gemini.app);
        const body = user && !this.who ? this.expandManual(letter.text) : letter.text;
        const outgoing = body === letter.text ? letter : { ...letter, text: body };
        const sent=await this.deliver(textOf(outgoing), outgoing, store, signal, this.activeModel, true, false, beforeSubmit);
        if(sent)submitted?.(sent);
        return sent!==null;
      }, signal);
    } finally {
      this.joining--;
    }
  }

  /** Has Gemini stop what it is at work on. */
  async stop(background = false): Promise<void> {
    const { app } = this.gemini;
    // A pending question has no Stop button. It can be left on the Mac without claiming the window.
    if (!background && this.activeModel && this.id && this.request && !this.request.answer) {
      const store = await this.gemini.store();
      if (await readWhenReady(() => waitingForInput(store, this.id!))) {
        this.settle();
        this.activeModel = undefined;
        return;
      }
    }
    await app.exclusive(async () => {
      if (!this.activeModel) return;
      const store = await this.gemini.store();
      // The polling loop may already have withdrawn the local card while we waited for the window.
      if (!background && this.id && await readWhenReady(() => waitingForInput(store, this.id!))) {
        this.settle();
        this.activeModel = undefined;
        return;
      }
      if (background) app.checkReviewWindow();
      await this.show(store);
      if (!(await app.stop(this.id!))) throw new GeminiError("未能确认停止，请检查原对话后重试。");
      this.activeModel = undefined;
    });
  }

  /** Gives the files of what Gemini drew and composed in answer to the last message; null for what was not saved. */
  async save(sent: Row): Promise<(string | null)[]> {
    const { app } = this.gemini;
    const store = await this.gemini.store();
    const folder = join(this.ctx.host.dataDir, "images");
    const rows = store.following(sent);
    const answer = rows.slice(rows.findLastIndex((row) => row.fromUser) + 1).map((row) => readReply(row.message));
    const media = answer.flatMap((reply) => reply.media);
    const { pictures, tracks } = collect(answer.flatMap((reply) => reply.files), MEDIA, folder);
    const count = media.filter((each) => !each.track).length;
    if (pictures.length >= count) return match(media, pictures, tracks);
    const saved = await app.exclusive(async () => {
      await this.show(store);
      return app.savePictures(count, folder, this.signal);
    });
    return match(media, saved, tracks);
  }

  answer(id: string, answer: InteractionAnswer): void {
    const request = this.request;
    if (!request || request.id !== id || request.answer || !answer) return;
    if (answer.type !== (Array.isArray(request.card) ? "question" : "approval")) return;
    request.answer = answer;
  }

  /**
   * Follows what Gemini makes of a letter until it is done, and gives back all its messages; null when stopped. `tell`
   * gets each of them as it grows. When Gemini is done, `next` gets those it has not had yet, and may promise another
   * letter, which then belongs to it too.
   */
  async follow(
    sent: Row,
    tell: (index: number, reply: Reply, row?:Row) => void,
    next: (replies: Reply[]) => Promise<string> | null = () => null,
  ): Promise<Reply[] | null> {
    const { app } = this.gemini;
    const { emit } = this.ctx;
    const replies: Reply[] = [];
    const versions: string[] = [];
    let known = "";
    let progress = "", repeated = false;
    /** Which of Gemini's messages was the latest that another will follow. */
    let answered = -1;
    let failure: unknown;
    let release: (() => void) | undefined;
    try {
      release = trackReply(sent.chat, sent.message.text(3));
      let store = await this.gemini.store();
      let checkFileAt = 0;
      let revision: number | undefined;
      let rows: Row[] = [];
      for (let changedAt = Date.now(), told = false; !this.signal.aborted; await Bun.sleep(POLL_MS)) {
        if (failure) throw failure;
        if (Date.now() >= checkFileAt) {
          checkFileAt = Date.now() + 1000;
          if (!store.current()) {
            const fresh = await this.gemini.store();
            const row = fresh.path === store.path && fresh.current() &&
              await readWhenReady(() => fresh.message(sent.chat, sent.id), this.signal);
            if (!row || !row.fromUser || row.message.text(3) !== sent.message.text(3)) {
              throw new GeminiError("Gemini 数据库已切换，无法核验任务归属。已停止读取，未重发。");
            }
            store = fresh;
            this.settle();
            revision = undefined;
            versions.length = 0;
          }
        }
        await readWhenReady(() => {
          const current = store.revision();
          if (current === undefined || current !== revision) {
            rows = store.following(sent);
            revision = current;
          }
        }, this.signal);
        const versionOf = (row: Row) => `${row.id}:${row.version}`;
        const changed=known !== (known = rows.map(versionOf).join());

        // Gemini also saves messages of the user's that they never wrote, for answers to requests and helpers' reports. So
        // where the task stands is for its own latest message to say. It may number them anew, or put a new row in the
        // place of one, so they are told apart by their order alone.
        const own = rows.filter((row) => !row.fromUser);
        if (own.length < replies.length) replies.length = versions.length = own.length;
        for (const [index, row] of own.entries()) {
          if (versions[index] === versionOf(row)) continue;
          versions[index] = versionOf(row);
          tell(index, (replies[index] = readReply(row.message)),row);
        }

        // Storage version churn alone is not progress. Never interrupt or replay a native command here.
        if (changed) {
          const last=replies.at(-1);
          const marker=JSON.stringify([rows.at(-1)?.fromUser,replies.length,last?.state,last?.text.length,
            last?.text.slice(-120),last?.summary,last?.todos,last?.files,last?.steps.at(-1)?.id,last?.helpers]);
          if(marker!==progress){progress=marker;changedAt=Date.now();told=false}
          if(!repeated && last?.state==="running" && !this.request && !this.joining){
            const tail=replies.slice(-5).flatMap(r=>r.steps.slice(-5)).slice(-5);
            const signatures=tail.map(s=>JSON.stringify([s.source,s.tool,s.title,s.path,s.command]));
            if(tail.length===5 && new Set(tail.map(s=>s.id)).size===5 && new Set(signatures).size===1){
              repeated=true;
              emit.notice(sent.id+":repeated","warning","发现连续 5 个重复步骤，可能没有取得进展。仍在等待，未自动取消或重试。");
            }
          }
        }
        const quiet = Date.now() - changedAt;

        const { request } = this;
        // Answered here, or in Gemini's window, where the answer is a message of its own.
        if (request && (!own[request.message] || own[request.message] !== rows.at(-1))) {
          answered = request.message;
          this.settle();
        } else if (request && changed && request.version !== requestKey(own[request.message]!, replies[request.message]!)) {
          // A replacement at the same position must earn its own approval.
          this.settle();
        } else if (request?.answer) {
          const { answer, card } = request;
          if (answer.type === "question" && (answer.skipped || !Array.isArray(answer.picks) || !answer.picks.length ||
              answer.picks.some(picks => !Array.isArray(picks) || !picks.length))) {
            emit.notice(`${sent.id}:question`, "info", this.who + app.say("No answer sent. The question is still open in Gemini on your Mac.", "没有提交答案，问题仍保留在 Mac 的 Gemini 窗口里。"));
            return replies;
          }
          const current = () => {
            if (this.signal.aborted || this.request !== request) return false;
            const last = store.following(sent).at(-1);
            return !!last && !last.fromUser && requestKey(last, readReply(last.message)) === request.version;
          };
          const applied = await app.exclusive(async () => {
            if (!current()) return false;
            await this.show(store);
            if (!current()) return false;
            if (Array.isArray(card) && answer.type === "question") {
              return app.answerQuestions(sent.chat, card, answer.picks, current, this.signal);
            }
            if (Array.isArray(card) || answer.type !== "approval") return false;
            return app.answer(card, answer.decision === "allowOnce" || answer.decision === "allowAlways", current, this.signal, sent.chat);
          }, this.signal);
          this.settle();
          if (!applied) continue;
          if (answer.type === "approval" && answer.decision === "deny") {
            const denied = replies[request.message]!;
            const call = denied.steps.at(-1);
            if (call) {
              call.denied = true;
              tell(request.message, denied);
            }
          }
          answered = request.message;
          changedAt = Date.now();
        }

        const latest = own.length - 1;
        const reply = replies[latest];
        // Gemini may call the task done well before its words are there, so only a finished message counts. One whose
        // request has its answer, or that another letter comes after, is followed by another.
        if (reply?.finished && own[latest] === rows.at(-1) && !this.request && !this.joining && latest > answered) {
          // A completion can arrive in a new message without rewriting the earlier running event.
          const helpers = new Map(replies.flatMap(each => each.helpers.map(helper => [helper.id, helper] as const)));
          if (reply.state === "waiting") {
            const card = reply.questions ?? reply.card;
            if (!card) {
              emit.notice(`${sent.id}:question`, "warning", this.who + app.say("Gemini needs your input on the Mac. Nothing was approved. Do not resend the task.", "Gemini 有一张需要在 Mac 上处理的卡片，插件没有代选或授权。请在原任务确认，不要重发。"));
              return replies;
            }
            this.ask(latest, requestKey(own[latest]!, reply), card, reply.steps.at(-1)?.command);
          } else if (reply.state === "done" && [...helpers.values()].every(helper => helper.done) && quiet >= (helpers.size ? REPORT_MS : 0)) {
            const letter = next(replies.slice(answered + 1));
            if (!letter) return replies;
            answered = latest;
            this.join(letter).catch((error) => (failure = error));
          }
        }
        if (quiet > QUIET_MS && !told && !this.request && !this.joining) {
          told = true;
          emit.notice(
            `${sent.id}:quiet:${changedAt}`,
            "info",
            this.who + app.say("No update for 3 minutes. Still waiting. Check the native task before retrying.", "Gemini 已经 3 分钟没有新动静了，仍在等待。请先查看原任务，避免重复操作。"),
          );
        }
      }
      return null;
    } finally {
      release?.();
      if (!this.signal.aborted) this.activeModel = undefined;
      this.settle();
    }
  }

  /** Hands Gemini a letter once it is there and Gemini can take it. */
  private async join(letter: Promise<string>): Promise<void> {
    this.joining++;
    try {
      const text = await letter;
      while (this.activeModel && !this.signal.aborted && !(await this.steer({ text }, false))) await Bun.sleep(POLL_MS);
    } finally {
      this.joining--;
    }
  }

  /** Puts a text into the chat on show, and gives it back as Gemini saved it. */
  private async deliver(text: string, { images = [] }: Letter, store: Store, signal: AbortSignal, model: string, atOnce = false, background = false, beforeSubmit?: () => void): Promise<Row | null> {
    if (signal.aborted) return null;
    const { app } = this.gemini;
    const attached = saveImages(images);
    try {
      // Opening a chat may have brought in older messages, so look only from here on.
      const before = await readWhenReady(() => store.latest(), signal);
      beforeSubmit?.();
      const draft = await app.submit(text, attached.files, atOnce, signal, undefined, { model, background, chat: this.id });
      if (draft === null) return null;
      // Until Gemini has saved the message its window has to stay on it.
      const sent = await until(() => {
        // A different window can submit exactly the same prompt. Never search across chats.
        const id = this.id ?? app.selected(undefined, undefined, true);
        if (!id) return null;
        let matches: Row[];
        try {
          matches = store.saved(before, id).filter(row => row.fromUser && words(row.message.text(3)) === words(text));
        } catch (error) {
          if (transientRead(error)) return null;
          throw error;
        }
        if (matches.length > 1) throw new GeminiError("有多条相同的消息，无法确认本轮归属。请检查原对话。");
        return matches[0];
      }, PATIENCE_MS);
      if (!sent) throw new GeminiError(app.say("Could not verify delivery. Check Gemini before retrying.", "未能核验发送结果，请先查看 Gemini 原对话，避免重复发送。"));
      if (draft && !(await app.leaveDraft(draft, this.id !== null).catch(() => false))) {
        this.ctx.emit.notice(`${sent.id}:draft`, "info", app.say(
          "Message sent. Could not restore the previous Gemini draft; the current input was left alone.",
          "消息已发送。原草稿未能恢复，未覆盖 Gemini 当前输入。",
        ));
      }
      return sent;
    } finally {
      attached.remove();
    }
  }

  /** Opens a new chat and gives back its first message. */
  private async begin({ text, notes = [] }: Letter): Promise<string> {
    const { app } = this.gemini;
    const { brief, cwd: folder, host } = this.ctx;
    const ownPrompt = Boolean(brief?.ownPrompt || this.ctx.workspace?.ownPrompt);
    let skills: { name: string; description?: string; path?: string }[] = [];
    const contextNotes: string[] = [];
    const manualSkills: { name: string; description?: string }[] = [];
    const [connected, prepared] = await Promise.all([
      app.startTask(folder),
      prepareSkills(brief, {
        cwd: folder, switches: this.ctx.switches, workspaceOwnPrompt: Boolean(this.ctx.workspace?.ownPrompt),
      }).catch((error) => {
        host.log?.("warn", "Skills could not be shared with Gemini", { error: String(error) });
        return { folder: "", skills: [], failed: [], notes: ["技能目录隔离准备失败，本轮未挂载技能副本。"] };
      }),
    ]);
    skills = prepared.skills;
    const skillsFolder = prepared.folder;
    for (const note of prepared.notes) {
      const manualMatch = /^手动技能 \/(\S+) /.exec(note);
      if (manualMatch) {
        const cmd = brief?.commands?.find(c => c.name === manualMatch[1]);
        manualSkills.push({ name: manualMatch[1]!, ...(cmd?.description || cmd?.name ? { description: cmd.description || cmd.name } : {}) });
      } else {
        contextNotes.push(note);
      }
    }
    contextNotes.push(...hookAndToolNotes(ownPrompt ? undefined : brief, this.ctx.workspace?.tools));
    if (brief?.autoMemoryDir && !ownPrompt) contextNotes.push(memoryScopeNote(brief, this.ctx.workspace?.tools));
    const rules = sessionRules(this.ctx);
    const ruleNotes = rules.notes ? [...rules.notes] : [];
    const servers = sessionServers(this.ctx);
    const colleague = this.who !== "";
    const about = {
      text, notes, folder, connected, rules, ruleNotes, servers, skills, skillsFolder,
      media: MEDIA, colleague, contextNotes, manualSkills,
    };
    return opening(about, app.say("", "zh") === "zh");
  }

  private expandManual(text: string): string {
    const expanded = expandManualSkill(text, this.ctx.brief, {
      cwd: this.ctx.cwd, switches: this.ctx.switches, workspaceOwnPrompt: Boolean(this.ctx.workspace?.ownPrompt),
      sessionId: this.ctx.sessionId ?? this.ctx.instanceId,
    });
    return expanded ?? text;
  }

  /** Refuse Gemini's chat (Ask) mode; this plugin only runs native tasks. */
  private checkTaskMode(app: GeminiApp): void {
    const lookup = (app as unknown as { control?: (id: string) => { flag(name: string): unknown } | null }).control;
    if (typeof lookup !== "function") return;
    const assign = lookup.call(app, "chat-input-mode-assign");
    const ask = lookup.call(app, "chat-input-mode-ask");
    if (ask?.flag("AXSelected") || (assign && !assign.flag("AXSelected"))) {
      throw new GeminiError("当前 Gemini 窗口未处于任务模式（处于对话模式或模式未确认），已停止发送。请切回任务模式或新建任务。");
    }
  }

  private ask(message: number, version: string, card: Card | Question[], command?: string): void {
    const id = crypto.randomUUID();
    this.request = { id, message, version, card };
    if (Array.isArray(card)) {
      this.ctx.emit.interactionRequested({ type: "question", id, title: this.who + "Gemini", questions: card });
      return;
    }
    const details = card.details.slice(command ? 1 : 0).map(({ name, value }) => name ? `${name}：${value}` : value);
    const text = [card.text, ...details].filter(Boolean).join("\n\n");
    this.ctx.emit.interactionRequested({
      type: "approval",
      id,
      title: this.who + (card.title.trim() || "Gemini"),
      toolName: "Gemini",
      ...(card.warning ? { reason: card.warning } : {}),
      preview: command ? { type: "command", command, description: text } : { type: "text", text },
    });
  }

  private settle(): void {
    if (!this.request) return;
    this.ctx.emit.interactionResolved(this.request.id);
    this.request = null;
  }

  private async show(store: Store): Promise<void> {
    const { app } = this.gemini;
    // A verified sidebar UUID is independent of titles. Do not decrypt unrelated chat names.
    if (app.listed?.(this.id!)) return app.show(this.id!, null);
    const name = await readWhenReady(() => store.name(this.id!));
    if (!name) {
      throw new GeminiError(
        app.say("Gemini no longer has this chat. Start a new conversation.", "Gemini 里已经没有这个对话了，请新开一个对话。"),
      );
    }
    await app.show(this.id!, name.alone ? name.title : null);
  }
}
