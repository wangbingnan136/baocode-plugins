import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { GeminiApp, GeminiError, PATIENCE_MS, until } from "./app";
import type { Element } from "./ax";
import { thinkingLevel } from "./effort";
import { match, show } from "./media";
import { reportedModel } from "./model";
import { mediaIn } from "./reply";
import type { Row, Store } from "./store";
import { trackedReply, trackReply } from "./window-lock";

export async function openLiveStore(data = join(homedir(), "Library", "Application Support", "baocode", "kernels", "data", "gemini-app")) {
  const { findStore, Store } = await import("./store");
  const { loadKey } = await import("./key");
  const path = findStore();
  if (!path) throw new GeminiError("未找到已登录的 Gemini，请检查应用。");
  return new Store(path, await loadKey(data));
}

export type Binding = { chat: string; digest: string };
/** Only thrown before any attempt to type or submit the next review. */
export class ReviewPending extends GeminiError {}
export type Pair = { question: string; answer: string; complete: boolean };
const changed = () => new GeminiError("无法确认当前 Gemini 对话或回复归属。请检查 Gemini 窗口，勿自动重发。");
const digest = (messages: Pair[]) => createHash("sha256").update(JSON.stringify(messages)).digest("hex");

/** Only the user heading and its adjacent reply belong together. Ignore suggestions, status buttons and other rows. */
export function transcript(pane: Element): Pair[] {
  const pairs: Pair[] = [];
  pane.walk((row) => {
    if (row.role !== "AXRow") return;
    const groups = row.elements().flatMap((cell) => cell.elements());
    const parts = groups.flatMap((group) => group.elements());
    const heading = parts.find((part) => part.role === "AXHeading");
    if (heading) {
      pairs.push({ question: heading.label, answer: "", complete: false });
      return false;
    }
    const last = pairs.at(-1);
    if (!last || last.complete) return false;
    const words = parts.filter((part) => part.role === "AXStaticText").map((part) => part.text("AXValue"));
    const controls = parts.filter((part) => part.role === "AXGroup").flatMap((part) => part.elements()).map((part) => part.id);
    if (words.length) last.answer = words.join("\n");
    last.complete = !!last.answer && controls.includes("copy-button") && controls.some((id) => id.startsWith("thumb-"));
    return false;
  });
  return pairs;
}

/** A previous snapshot must be a prefix of the current one; ACP cannot retract text it has emitted. */
export function delta(previous: string, next: string): string {
  if (!next.startsWith(previous)) throw new GeminiError("Gemini 重写了已输出的文本，请在原窗口核对。不会自动重发。");
  return next.slice(previous.length);
}

// ACP can only append. Gemini rewrites the active table row and closes unfinished Markdown temporarily.
function stableText(answer: string, complete: boolean) {
  if (complete) return answer;
  const start = answer.lastIndexOf("\n") + 1;
  const line = answer.slice(start);
  if (line.includes("|") || /^\s*(?:```|~~~)/.test(line)) return answer.slice(0, start).trimEnd();
  return answer.replace(/[`*_~”’」』]+$/u, "").trimEnd();
}

type Pending = { chat: string; previous: Pair[]; text: string; after?: Row };

function savedPairs(rows: Row[]): Pair[] {
  const pairs: Pair[] = [];
  for (let i = 0; i < rows.length; i += 2) {
    const user = rows[i]!;
    const reply = rows[i + 1];
    if (!user.fromUser || !reply || reply.fromUser || reply.message.number(32) !== 2) throw changed();
    pairs.push({ question: user.message.text(3), answer: reply.message.text(3).trimEnd(), complete: true });
  }
  return pairs;
}

/** Optional live mode reads only the chat identified by the window and the exact user echo. */
export class Dialog extends GeminiApp {
  model?: string;
  effort?: string;
  reported?: string;

  /** `folder` is where the pictures go. */
  constructor(zh: boolean, private readonly openStore?: () => Promise<Store>, private readonly folder?: string) {
    super(zh);
  }

  /** The chat on show. Once a message is `out`, a Gemini too busy to answer must not pass for one without a sidebar. */
  private selected(expected?: string, existing?: Set<string>, out = false): string | null {
    if (expected) return this.sidebarRow(expected)?.flag("AXSelected") ? expected : null;
    const panes = this.halves();
    if (panes.length < 2 && out) return null;
    if (panes.length < 2) throw new GeminiError("请打开 Gemini 主窗口和侧边栏。");
    const selected: string[] = [];
    panes[0]!.walk((item) => {
      const id = item.id;
      if (!id.startsWith("sidebar.conversation.")) return;
      const chat = id.slice("sidebar.conversation.".length);
      existing?.add(chat);
      if (item.flag("AXSelected")) selected.push(chat);
      return false;
    });
    if (selected.length > 1) throw changed();
    return selected[0] ?? null;
  }

  private idle(leavingFor?: string | null, review = false) {
    const problem = this.problem();
    if (problem) throw new GeminiError(problem);
    const box = this.composer();
    if (!box || box.text("AXValue") || this.control("send_button")) {
      throw new GeminiError("请打开 Gemini 主窗口，等待回答结束并保留空输入框。不会覆盖草稿和附件。");
    }
    if (this.control("stop_button")) {
      if (leavingFor !== undefined && this.openStore) {
        this.checkReviewWindow();
        const chat = this.selected();
        const last = chat && chat !== leavingFor && this.messages().at(-1);
        if (last && trackedReply(chat!, last.question) && this.selected(chat!) === chat) {
          this.checkReviewWindow();
          return box;
        }
      }
      if (review) throw new ReviewPending();
      throw new GeminiError("Gemini 正在回答，无法确认可以切走，未发送。");
    }
    return box;
  }

  private messages() {
    const pane = this.halves().at(-1);
    if (!pane) throw changed();
    return transcript(pane);
  }

  private async restore(binding: Binding, store?: Store) {
    await this.ready();
    this.idle(binding.chat);
    if (this.selected(binding.chat) !== binding.chat) await this.show(binding.chat, null);
    this.idle();
    if (this.selected(binding.chat) !== binding.chat) throw changed();
    const verified = this.history(binding, store);
    if (this.selected(binding.chat) !== binding.chat) throw changed();
    return verified;
  }

  private history(binding: Binding, store?: Store) {
    const rows = store?.saved(0, binding.chat);
    const pairs = rows ? savedPairs(rows) : this.messages();
    if (!pairs.length || digest(pairs) !== binding.digest) throw changed();
    this.reported = rows?.length ? reportedModel(rows.at(-1)!.message) : undefined;
    return { previous: pairs, after: rows?.at(-1) };
  }

  async load(binding: Binding, localOnly = false): Promise<Pair[]> {
    const store = await this.openStore?.();
    try {
      // Replay by the saved binding only. Sending still requires a fresh UI and digest check.
      if (store) return this.history(binding, store).previous;
      if (localOnly) throw changed();
      return (await this.exclusive(() => this.restore(binding))).previous;
    } finally { store?.close(); }
  }

  async turn(binding: Binding | null, text: string, signal: AbortSignal, write: (s: string) => void, finalOnly = false): Promise<Binding | null> {
    if (signal.aborted) return null;
    const store = await this.openStore?.();
    let release: (() => void) | undefined;
    try {
      const result = await this.exclusive(async () => {
        const sent = await this.sendAndIdentify(binding, text, signal, write, store, finalOnly);
        if (sent && "previous" in sent) release = trackReply(sent.chat, sent.text);
        return sent;
      }, signal);
      if (!result || "digest" in result) return result;
      if (!store) throw changed();
      return await this.follow(store, result, signal, write, finalOnly);
    } finally { release?.(); store?.close(); }
  }

  private async sendAndIdentify(binding: Binding | null, text: string, signal: AbortSignal, write: (s: string) => void, store?: Store, finalOnly = false): Promise<Binding | Pending | null> {
    if (signal.aborted) return null;
    if (finalOnly) this.checkReviewWindow();
    const existing = new Set<string>();
    const { previous, after } = binding ? await this.restore(binding, store) : { previous: [], after: undefined };
    if (!binding) {
      await this.ready();
      this.selected(undefined, existing);
      this.idle(null, finalOnly);
      if (finalOnly) this.checkReviewWindow();
      if (signal.aborted) return null;
      await this.newChat();
      const ask = () => this.control("chat-input-mode-ask");
      if (this.model && !ask()?.flag("AXSelected") && this.control("chat-input-mode-assign")?.flag("AXSelected")) {
        this.idle();
        if (signal.aborted) return null;
        if (this.selected() || this.messages().length || !ask()?.perform()) throw changed();
        if (!await until(() => ask()?.flag("AXSelected"), 3000, signal)) throw changed();
      }
      if (!ask()?.flag("AXSelected") || this.selected() || this.messages().length) throw changed();
    }
    this.idle();
    const hidden = this.hidden();
    if (this.model && !signal.aborted) await this.pickModel(this.model, signal, hidden ? this.effort : undefined);
    if (!hidden && this.effort && this.effort !== "default" && !signal.aborted) {
      await thinkingLevel(() => this.halves().at(-1), this.effort, signal, () => this.windows());
    }
    const box = this.idle();
    if (binding ? !this.selected(binding.chat) : !this.control("chat-input-mode-ask")?.flag("AXSelected") || this.selected()) throw changed();
    if (finalOnly) this.checkReviewWindow();
    const selection = this.model ? { model: this.model, effort: this.effort, background: finalOnly } : undefined;
    if (signal.aborted || (await this.submit(text, [], false, signal, box, selection)) === null) return null;
    let chat = binding?.chat;
    let sent = "";
    const start = Date.now();
    for (; Date.now() - start < 180_000; await Bun.sleep(140)) {
      const selected = this.selected(chat, undefined, true);
      if (!selected && Date.now() - start < PATIENCE_MS) continue;
      if (!selected || existing.has(selected)) throw changed();
      const pairs = this.messages();
      const last = pairs.at(-1);
      // A long conversation may expose only the most recent rows to Accessibility.
      // Only relax the UI count when the verified store cursor also locates the new user row.
      let completeHistory = pairs.length === previous.length + 1;
      if (!completeHistory && after && store && pairs.length <= previous.length && last?.question === text) {
        const [question, answer, extra] = store.following(after);
        if (extra || answer?.fromUser) throw changed();
        completeHistory = !!question?.fromUser && question.message.text(3) === text;
      }
      if (!completeHistory && pairs.length <= previous.length && !sent && Date.now() - start < 15_000) continue;
      if (!last || !completeHistory || last.question !== text || !this.selected(selected)) throw changed();
      if (!store && binding && digest(pairs.slice(0, -1)) !== binding.digest) throw changed();
      chat = selected;
      const busy = !!this.control("stop_button");
      if (signal.aborted && busy) {
        if (!this.selected(chat) || !(await this.stop()) || !(await until(() => !this.control("stop_button"), 5000)) || !this.selected(chat)) throw changed();
        return null;
      }
      if (store) {
        // The exact user echo and the sidebar agree. Release the window before the first database write.
        // Do not wait for a spare blank page. The next sender can leave this tracked turn on demand.
        return { chat, previous, text, after };
      }
      if (last.answer && (finalOnly ? last.complete && !busy : busy || last.complete)) {
        const next = stableText(last.answer, last.complete && !busy);
        const addition = delta(sent, next);
        if (addition) write(addition);
        sent = next;
      }
      if (last.complete && !busy) return { chat, digest: digest(pairs) };
      if (signal.aborted) throw changed();
    }
    throw new GeminiError("未确认 Gemini 回答完成，请检查原窗口。不会自动重发。");
  }

  private async follow(store: Store, { chat, previous, text, after }: Pending, signal: AbortSignal, write: (s: string) => void, finalOnly = false): Promise<Binding | null> {
    let sent = "", version = "";
    let placeholder: Row | undefined;
    let started: number | undefined;
    const current = () => {
      const rows = after ? store.following(after) : store.saved(0, chat);
      const [user, reply] = rows;
      if (rows.length > 2 || reply?.fromUser) throw changed();
      if (!user?.fromUser) {
        // Only a fresh, AX-verified conversation can own a lone, initially empty reply.
        if (after || !user || reply) return;
        if (placeholder?.id !== user.id) {
          // The first empty row can be replaced at the same position before the first token.
          if (started !== undefined || (placeholder && placeholder.place !== user.place)) throw changed();
          const empty = user.message;
          if (empty.number(32) !== 1 || empty.text(3)) return;
          placeholder = user;
        }
        return user.message.number(32) !== 2 ? user : undefined;
      }
      if (user.message.text(3) !== text || (started !== undefined && reply && reply.id !== started)) throw changed();
      return reply;
    };
    for (const end = Date.now() + (finalOnly ? 600_000 : 180_000); Date.now() < end; await Bun.sleep(80)) {
      const row = current();
      if (signal.aborted) {
        await this.exclusive(async () => {
          if (finalOnly) this.checkReviewWindow();
          if (!this.selected(chat)) {
            this.idle(chat);
            await this.show(chat, null);
          }
          if (!this.selected(chat) || this.messages().at(-1)?.question !== text) throw changed();
          if (current()?.message.number(32) === 2) return;
          if (!(await this.stop()) || !(await until(() => !this.control("stop_button"), 5000)) || !this.selected(chat)) throw changed();
        });
        return null;
      }
      if (!row || version === `${row.id}:${row.version}`) continue;
      version = `${row.id}:${row.version}`;
      const message = row.message;
      const answer = message.text(3).trimEnd();
      const complete = message.number(32) === 2;
      if (answer) started ??= row.id;
      if (finalOnly && !complete) continue;
      const next = stableText(answer, complete);
      if (!complete && !next.startsWith(sent)) continue;
      const addition = delta(sent, next);
      if (addition) write(addition);
      sent = next;
      if (complete) {
        const media = mediaIn(message);
        if (!answer && !media.length) throw new GeminiError("Gemini 未返回纯文本，请到原对话查看。");
        if (media.length && !finalOnly) {
          const count = media.filter((each) => !each.track).length;
          const pictures = !count || !this.folder ? [] : await this.exclusive(async () => {
            await this.show(chat, null);
            return this.savePictures(count, this.folder!, signal);
          }).catch(() => []);
          const files = match(media, pictures, []);
          write((answer && "\n\n") + show(media, files, "图片"));
          // Only a task can transfer files to this Mac.
          if (files.includes(null)) write("\n\n以上链接要在登录了同一个 Google 账号的浏览器里才能打开。音乐和一次多张图，请用任务模式生成，会直接存成文件。");
        }
        this.reported = reportedModel(message);
        return { chat, digest: digest([...previous, { question: text, answer, complete }]) };
      }
    }
    throw new GeminiError("未收到本轮完成信号，请检查 Gemini，不要重复发送。");
  }
}
