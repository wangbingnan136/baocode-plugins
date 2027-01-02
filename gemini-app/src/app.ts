import { homedir } from "node:os";

import type { Question } from "@baocode/kernel-sdk";
import type { Element } from "./ax";
import { answerQuestions, questionHeading } from "./questions";
import { keep } from "./media";
import { matchesPicker, modelNames } from "./model";
import { type Card, permissionLabel } from "./reply";
import type { Store } from "./store";
import { trackedReply, WindowBusy, withWindow } from "./window-lock";

// Catalog discovery can load the entry point on hosts without macOS frameworks.
const ax: typeof import("./ax") | undefined = process.platform === "darwin" ? require("./ax") : undefined;
const BUNDLE_ID = "com.google.GeminiMacOS";
// The few controls Gemini gives no identifier, by what its languages call them.
const FOLDERS = ["文件夹", "Folders", "資料夾", "フォルダ"];
const USAGE = ["用量限额", "Usage limits", "用量限制", "用量上限", "使用量上限"];
const SAVE_PICTURE = /^Name:(Download image|下载图片|下載圖[片像]|画像をダウンロード)\n/;
const NEW_CHAT_KEY = "O";
const NEXT_MODEL_KEY = "]";
const SETTINGS_KEY = ",";
/** For what is bound to come. On a Mac with far too much to do, Gemini was seen to hang for 19 seconds. */
export const PATIENCE_MS = 30_000;

/** What went wrong, in words for the user. */
export class GeminiError extends Error {}
/** Busy before a review started: the only case where sequential delivery is safe. */
export class ReviewPending extends GeminiError {}

export async function until<T>(check: () => T, timeout: number, signal?: AbortSignal): Promise<T | null> {
  for (const end = Date.now() + timeout; !signal?.aborted; await Bun.sleep(15)) {
    const found = check();
    if (found || Date.now() > end) return found || null;
  }
  return null;
}

function open(...args: string[]): void {
  // -g leaves the user's own app in front.
  Bun.spawnSync(["/usr/bin/open", "-g", ...args]);
}

function isRunning(pid: number): boolean {
  if (!pid) return false;
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** The action that saves a picture, or the first of several. */
const saving = (card: Element) => card.actions.find((action) => SAVE_PICTURE.test(action));

/** Which of the buttons on show answers the card, or -1. */
export function buttonFor(labels: string[], card: Card, allow: boolean): number {
  const offset = labels.length - card.choices;
  if (offset < 0 || card.choices < 2) return -1;
  // Older cards may still be visible. Never infer consent from the position of an unrecognized button.
  const current = labels.slice(offset).map(label => permissionLabel(label, card.choices));
  if (current.includes(undefined) || current.filter(role => role === "once").length !== 1 ||
      current.filter(role => role === "deny").length !== 1) return -1;
  return offset + current.indexOf(allow ? "once" : "deny");
}

/**
 * Works Gemini's window through its own controls: no keystrokes, no clipboard, and out of the user's sight.
 * Messages differ by language only, so `zh` picks theirs.
 */
export class GeminiApp {
  private pid = 0;
  private app: Element | null = null;
  private readonly rows = new Map<string, Element>();
  /** Whether the user was elsewhere when the window was last taken. */
  private away = false;

  constructor(private readonly zh: boolean) {}

  say(en: string, zh: string): string {
    return this.zh ? zh : en;
  }

  /** Gemini shows one chat at a time, so whoever needs the window waits in line. */
  async exclusive<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    try {
      return await withWindow(async () => {
        this.window();
        this.away = !this.app?.flag("AXFrontmost");
        return work();
      }, signal ? 300_000 : 60_000, signal);
    } catch (error) {
      if (error instanceof WindowBusy) throw new GeminiError(error.message);
      throw error;
    }
  }

  /**
   * Keeps Gemini from the user's screen, unless they are in it. Merely opening its menu of folders would put its window
   * over theirs, though their app stays the active one. `out`: what was just done brings it to the front by itself; else
   * it is there because the user has gone to it since.
   */
  private async hide(out = false): Promise<void> {
    if (!this.away || !this.app || this.hidden() || (!out && this.app.flag("AXFrontmost"))) return;
    this.app.turnOn("AXHidden");
    await until(() => this.hidden(), 1000);
  }

  /** Has Gemini open a link or files. It comes to the front for them, but goes on as well out of sight. */
  private async hand(...what: string[]): Promise<void> {
    open(...what);
    await until(() => this.app?.flag("AXFrontmost"), 1500);
    await this.hide(true);
  }

  /** Why Gemini cannot be worked, or null. */
  problem(): string | null {
    if (!ax) return this.say("Gemini App requires a local Mac.", "Gemini App 仅支持本机 Mac。");
    if (!ax.isTrusted()) {
      return this.say(
        "Allow this app under System Settings → Privacy & Security → Accessibility. If it is already on, remove it with “−” and add it again.",
        "请在「系统设置 → 隐私与安全性 → 辅助功能」里允许本应用。如果开关已经亮着，先用“−”删掉，再重新添加。",
      );
    }
    return null;
  }

  /** Shows the chat; `title` is how Gemini names it, if it names no other chat so. */
  async show(chat: string, title: string | null): Promise<void> {
    await this.ready();
    const question = () => !!this.selected(chat) && !!questionHeading(this.halves().at(-1));
    const titled = () => !!title && this.window()?.text("AXTitle").replace(/^Gemini . /, "") === title;
    // A question replaces the input box. Do not leave it to open the same task again.
    const before = await until(() => this.composer() ?? (question() ? "question" : null), 3000);
    if (before === "question") return;
    // Its row in the sidebar opens a chat also while Gemini is hidden. The list is gone for a moment when it changes.
    const row = await until(() => this.sidebarRow(chat), this.halves().length > 1 ? 3000 : 0);
    const marked = () => this.sidebarRow(chat)?.flag("AXSelected") ?? false;
    if (row) {
      if (marked() && (before || question())) return;
      row.perform();
      if (await this.turned(before, marked, question)) return;
      // Switching may have crashed Gemini, and one started by a link does not open its chat.
      await this.ready();
    } else if (before && titled()) return;
    // A link finds chats that are not listed, but brings Gemini out. It tells nothing of when its chat is there, and names
    // change in the first seconds of one. So leave first: then the next chat to come is the right one.
    await this.newChat();
    const empty = this.composer();
    await this.hand(`googlegemini://chat/${chat}`);
    if (!(await this.turned(empty, () => !this.isEmpty() && (marked() || titled()), question))) {
      throw new GeminiError(
        this.say(
          "Could not verify the Gemini task window. Check the task on your Mac before sending anything again.",
          "无法确认 Gemini 原任务窗口。请先在 Mac 上查看任务进度，不要重复发送。",
        ),
      );
    }
  }

  /** An empty task, with the folder connected if Gemini has been given it before; tells whether it was. */
  async startTask(folder: string | undefined): Promise<boolean> {
    await this.ready();
    await this.newChat();
    const task = () => this.control("chat-input-mode-assign");
    if (!task()?.flag("AXSelected")) task()?.perform();
    if (!(await until(() => task()?.flag("AXSelected"), PATIENCE_MS))) {
      throw new GeminiError(this.say("Turn on Task mode in Gemini's settings first.", "请先在 Gemini 的设置里开启任务模式。"));
    }
    const folders = await until(() => this.find((e) => e.role === "AXButton" && FOLDERS.includes(e.label)), 10_000);
    return folder !== undefined && folders !== null && this.connect(folders, folder);
  }

  private modelLabel() {
    return this.control("tab_stop_model_selector")?.label.split(/[，,]/)[0]!.trim();
  }

  protected windows() {
    return this.app?.elements("AXWindows") ?? [];
  }

  protected hidden() {
    return this.app?.flag("AXHidden") ?? false;
  }

  checkReviewStart(store: Store) {
    this.checkReviewWindow();
    if (this.composer()?.text("AXValue") !== "" || this.control("send_button")) {
      throw new GeminiError("Gemini 中有草稿或附件，未开始复核。");
    }
    if (!this.control("stop_button")) return;
    const chat = this.selected();
    const question = chat && store.lastPair(chat).findLast(row => row.fromUser);
    if (!chat || !question || !trackedReply(chat, question.message.text(3)) || !this.selected(chat)) throw new ReviewPending();
    this.checkReviewWindow();
  }

  checkEmptyTask() {
    this.checkReviewWindow(true);
    if (this.selected() || !this.control("chat-input-mode-assign")?.flag("AXSelected") ||
        !this.find(e => e.role === "AXButton" && FOLDERS.includes(e.label))) {
      throw new GeminiError("无法确认独立任务未关联文件夹，已停止复核。");
    }
  }

  /** An automatic review must not take over somebody else's foreground or draft. */
  checkReviewWindow(requireEmpty = false) {
    if (!this.window() || this.app?.flag("AXFrontmost") ||
        (requireEmpty && (this.composer()?.text("AXValue") !== "" || this.control("stop_button") || this.control("send_button"))) ||
        this.windows().filter(w => /^Gemini( \S |$)/.test(w.text("AXTitle"))).length !== 1) {
      throw new GeminiError("Gemini 正在使用或窗口不明确，已停止自动复核。");
    }
  }

  /** Next Model can advance just the level. Only strip the suffix when comparing to the target. */
  async pickModel(model: string, signal?: AbortSignal): Promise<void> {
    if (!modelNames.includes(model)) throw new GeminiError(this.say("Unknown Gemini model.", "不支持这个 Gemini 模型。"));
    let current = await until(() => this.modelLabel(), PATIENCE_MS, signal);
    const seen = new Set<string>();
    while (current && !seen.has(current) && !signal?.aborted) {
      if (matchesPicker(current, model)) return;
      seen.add(current);
      await this.command(NEXT_MODEL_KEY, signal);
      current = await until(() => {
        const next = this.modelLabel();
        return next !== current ? next : null;
      }, 10_000, signal);
    }
    if (!signal?.aborted) throw new GeminiError(this.say(`Could not select ${model} in Gemini.`, `Gemini 未能选中 ${model}，没有发送。`));
  }

  /**
   * Sends the text with the files; gives back the text the user had left in the message box unsent. Sent at once, Gemini
   * takes it in with what it is working on.
   */
  async submit(text: string, files: string[] = [], atOnce = false, signal?: AbortSignal, expected?: Element,
    selection?: { model: string; background?: boolean; chat?: string | null }): Promise<string | null> {
    const box = await until(() => this.composer(), PATIENCE_MS, signal);
    // Gemini takes a moment to wrap up a reply, and would take what comes in between for a part of it.
    const idle = atOnce || await until(() => !this.control("stop_button"), 10_000, signal);
    if (signal?.aborted) return null;
    if (!idle) throw new GeminiError(this.say("Gemini is still answering. Nothing was sent.", "Gemini 仍在回答，未发送。"));
    const changed = () => new GeminiError(this.say("Gemini's chat or draft changed. Nothing was sent.", "Gemini 对话或草稿已变，未发送。"));
    const verifyTarget = (beforeClick: boolean) => {
      if (selection?.chat === undefined) return;
      const task = this.control("chat-input-mode-assign");
      if (this.control("chat-input-mode-ask")?.flag("AXSelected") || (task && !task.flag("AXSelected"))) throw changed();
      if (selection.chat === null) {
        // Only the empty task composer has a mode switch. Scan the entire sidebar once, at the click.
        if (!task || (beforeClick && this.selected())) throw changed();
      } else if (!this.selected(selection.chat)) throw changed();
    };
    verifyTarget(false);
    if (!box || !box.is(this.composer())) throw changed();
    const draft = box.text("AXValue");
    if (selection?.background) this.checkReviewWindow(true);
    if (expected && (!expected.is(box) || draft || this.control("stop_button"))) throw changed();
    if (draft && !box.setText("AXValue", "")) throw changed();
    let submitted = false;
    try {
      // An empty box offers to send only when files are attached. Those are the user's, and would go out with this.
      const empty = await until(() => !this.control("send_button"), 5000, signal);
      if (signal?.aborted) return null;
      if (!empty) {
        throw new GeminiError(this.say(
          "Gemini's message box still holds files that were not sent. Send or remove them in its window, then send this again.",
          "Gemini 的输入框里还留着没发出去的附件。请到 Gemini 窗口里发掉或移除，再重新发送这条消息。",
        ));
      }
      if (!box.is(this.composer()) || box.text("AXValue")) throw changed();
      if (files.length) {
        await this.hand("-b", BUNDLE_ID, ...files);
        const ready = await until(() => this.control("send_button"), 10_000, signal);
        if (signal?.aborted) return null;
        if (!ready) throw new GeminiError(this.say("Gemini did not take the attachments.", "Gemini 没有收下附件。"));
        if (!box.is(this.composer()) || box.text("AXValue")) throw changed();
      }
      if (!box.setText("AXValue", text)) throw changed();
      const send = await until(() => {
        const button = this.control("send_button");
        return button?.flag("AXEnabled") ? button : null;
      }, 20_000, signal);
      if (signal?.aborted) return null;
      if (!box.is(this.composer()) || box.text("AXValue") !== text) throw changed();
      if (selection) {
        const { model } = selection;
        if (!matchesPicker(this.modelLabel() ?? "", model)) {
          throw new GeminiError(this.say(`Could not confirm ${model}. Nothing was sent.`, `发送前无法确认 ${model}，已停止发送。`));
        }
      }
      if (signal?.aborted) return null;
      if (selection?.background) this.checkReviewWindow();
      verifyTarget(true);
      submitted = send?.perform() ?? false;
      if (!submitted) throw new GeminiError(this.say("Gemini did not take the message.", "Gemini 没有收下这条消息。"));
      return draft;
    } finally {
      if (!submitted && box.is(this.composer())) {
        const current = box.text("AXValue");
        if (current === text || !current) box.setText("AXValue", draft);
      }
    }
  }

  /** Puts back what the user had left unsent, in the chat on show or in a new one's message box. */
  async leaveDraft(text: string, here: boolean): Promise<boolean> {
    if (!here) {
      if (this.composer()?.text("AXValue")) return false;
      await this.newChat();
    }
    const box = await until(() => this.composer(), PATIENCE_MS);
    return !!box && !box.text("AXValue") && box.setText("AXValue", text);
  }

  /** What Gemini's settings say on its limits, line by line. Opening them brings even a hidden Gemini to the front for a second. */
  async usage(): Promise<string[] | null> {
    if (this.problem() || !this.window()) return null;
    const settings = () =>
      this.app!.elements("AXWindows").find((window) => window.walk(({ id }) => (id === "settings_search_field" ? "stop" : undefined)));
    const closed = !settings();
    if (closed) {
      await this.command(SETTINGS_KEY);
      await until(settings, 5000);
      await this.hide(true);
    }
    const page = (which: (names: string[]) => boolean) => {
      settings()?.walk((row) => {
        if (row.role !== "AXRow") return;
        const names: string[] = [];
        row.walk((element) => void names.push(element.label));
        if (which(names)) return row.turnOn("AXSelected") && "stop";
        return false;
      });
    };
    const lines = () => {
      const found: string[] = [];
      settings()?.walk((element) => void (element.role === "AXStaticText" && found.push(element.text("AXValue"))));
      return found;
    };
    // Gemini asks for the figures anew each time the page is opened, so another comes first.
    page((names) => names.some(Boolean));
    await until(() => !lines().some((line) => line.includes("%")), 2000);
    page((names) => names.some((name) => USAGE.includes(name)));
    const figures = await until(() => (lines().filter((line) => line.includes("%")).length > 1 ? lines() : null), 8000);
    if (closed) settings()?.element("AXCloseButton")?.perform();
    return figures;
  }

  /** Stops the reply in the chat on show; false when there is none. */
  async stop(expected?: string): Promise<boolean> {
    const box = this.composer();
    if (!box) return false;
    const stop = await until(() => this.control("stop_button"), 5000);
    if (!stop || !box.is(this.composer()) || (expected && !this.selected(expected)) || !stop.perform()) return false;
    return !!await until(() => !this.control("stop_button"), 5000) && (!expected || !!this.selected(expected));
  }

  async answerQuestions(chat: string, questions: Question[], picks: string[][], current: () => boolean, signal: AbortSignal) {
    return answerQuestions(questions, picks, () => questionHeading(this.halves().at(-1)), () => {
      if (!this.selected(chat)) throw new GeminiError("Gemini 窗口已切换，请在原任务中核对答案。");
      return current();
    }, signal);
  }

  /** Answers the request for leave in the chat on show; allows a thing this once only. */
  async answer(card: Card, allow: boolean, current: () => boolean, signal: AbortSignal, chat?: string): Promise<boolean> {
    const box = this.composer();
    const button = await until(() => {
      const buttons = this.requestButtons();
      return buttons[buttonFor(buttons.map((each) => each.label), card, allow)];
    }, 10_000, signal);
    if (!current() || signal.aborted) return false;
    if ((chat && !this.selected(chat)) || !box?.is(this.composer()) || !button?.perform()) {
      throw new GeminiError(this.say("Answer this one in Gemini's window.", "这个请求请到 Gemini 窗口里回答。"));
    }
    // A second card can replace the first without a single frame free of buttons.
    if (!await until(() => !current() || ((!chat || !!this.selected(chat)) && !this.requestButtons().length), 3000, signal)) {
      throw new GeminiError(this.say("Gemini's response was not confirmed. Check the original task before continuing.", "Gemini 未确认这次响应。请先检查原任务，未确认前不要重试。"));
    }
    return true;
  }

  /**
   * Has Gemini save the pictures of its last answer, in the chat on show; null for each it did not save. Hidden, it does
   * not load them, and the panel it saves each from brings it out: so its window is there for a moment, behind the one the
   * user is in.
   */
  async savePictures(count: number, folder: string, signal?: AbortSignal): Promise<(string | null)[]> {
    const cards = () => {
      const found = this.pictures();
      // Rather none than an older one. Each can be saved only once it is loaded.
      return found.length === count && found.every((card) => !card || saving(card)) ? found : null;
    };
    if (this.hidden() && !cards()) this.app!.turnOff("AXHidden");
    const found = await until(cards, 10_000, signal);
    await this.hide();
    const files: (string | null)[] = [];
    for (let index = 0; index < count; index++) {
      const card = signal?.aborted ? null : found?.[index];
      files.push(card ? await keep(folder, (name) => this.saveAs(card, name)) : null);
    }
    return files;
  }

  /** The pictures below the user's last message; null for one that cannot be saved. */
  private pictures(): (Element | null)[] {
    const rows: Element[] = [];
    this.halves()
      .at(-1)
      ?.walk((element) => {
        if (element.role !== "AXRow") return;
        rows.push(element);
        return false;
      });
    const found: (Element | null)[] = [];
    for (const row of rows.reverse()) {
      const cards: (Element | null)[] = [];
      let heading = false;
      let answer = false;
      row.walk((element) => {
        heading ||= element.role === "AXHeading";
        answer ||= element.id === "copy-button";
        // Side by side they are one control, called by all their names, with the actions of the first.
        const count = element.id.split("tab_stop_rich_image_card_").length - 1;
        if (!count) return;
        cards.push(element, ...Array<null>(count - 1).fill(null));
        return false;
      });
      found.unshift(...cards);
      // The user's messages are headings; an answer can have some too, but has buttons below.
      if (heading && !answer) break;
    }
    return found;
  }

  /** Saves a picture under a name, to the folder Gemini's panel offers. */
  private async saveAs(card: Element, name: string): Promise<boolean> {
    const panel = () => this.windows().find((window) => window.id === "save-panel");
    const save = saving(card);
    // A panel that is open already is the user's.
    if (!save || panel() || !card.perform(save)) return false;
    const opened = await until(panel, PATIENCE_MS);
    const part = (id: string) => this.find((e) => e.id === id, opened);
    const saved = !!part("saveAsNameTextField")?.setText("AXValue", name) && !!part("OKButton")?.perform();
    if (!saved) part("CancelButton")?.perform();
    await this.hide();
    return saved;
  }

  /** The buttons of requests for leave, which are among the messages: only theirs are identified by their own label. */
  private requestButtons(): Element[] {
    const found: Element[] = [];
    this.window()?.walk((element) => {
      if (element.role === "AXOutline") return false;
      if (element.role === "AXButton" && element.id === `tab_stop_${element.label}`) found.push(element);
    });
    return found;
  }

  /** Gemini running, with its window there but out of the user's way. */
  protected async ready(): Promise<void> {
    const problem = this.problem();
    if (problem) throw new GeminiError(problem);
    // It may only be too busy to answer, and opening it again would bring it out.
    if (!this.window() && this.app) await until(() => this.app?.role, PATIENCE_MS);
    const closed = !this.window();
    if (closed) {
      open("-b", BUNDLE_ID);
      if (!(await until(() => this.window(), 60_000))) {
        throw new GeminiError(this.say("Gemini's window did not open.", "Gemini 的窗口没有打开。"));
      }
    }
    await this.hide(closed);
  }

  private window(): Element | null {
    if (!ax) return null;
    if (!isRunning(this.pid)) {
      this.pid = Number(Bun.spawnSync(["/usr/bin/pgrep", "-x", "Gemini"]).stdout.toString().split("\n")[0]);
      this.app = this.pid ? ax.Element.application(this.pid) : null;
    }
    // Its settings are a window too, titled after their page, one of which is on Gemini's voice.
    return this.app?.elements("AXWindows").find((window) => /^Gemini( \S |$)/.test(window.text("AXTitle"))) ?? null;
  }

  protected async newChat(): Promise<void> {
    // On an empty page it would do nothing but turn Task mode off, a moment later.
    if (this.isEmpty()) return;
    const before = this.composer();
    await this.command(NEW_CHAT_KEY);
    if (!(await this.turned(before, () => this.isEmpty()))) {
      throw new GeminiError(this.say("Gemini did not open a new chat.", "Gemini 没有打开新对话。"));
    }
  }

  /** Whether a new chat is on show that has no message yet: only there Gemini offers the choice between its modes. */
  private isEmpty(): boolean {
    return this.control("chat-input-mode-ask") !== null;
  }

  /**
   * Waits for another chat to be on show. Each has a message box of its own, which is the last to come: until then what
   * is written still goes to the chat before.
   */
  private async turned(before: Element | null, there: () => boolean, question?: () => boolean): Promise<boolean> {
    const { pid } = this;
    const outcome = await until(() => {
      if (!isRunning(pid)) return "crashed";
      const box = this.composer();
      return (box ? !box.is(before) && there() : question?.()) && "there";
    }, PATIENCE_MS);
    return outcome === "there";
  }

  private async connect(folders: Element, folder: string): Promise<boolean> {
    const shown = folder.replace(new RegExp(`^${homedir()}(?=/|$)`), "~");
    folders.openMenu();
    const menu = await until(() => this.find((e) => e.role === "AXMenu" && e.elements().length > 0), PATIENCE_MS);
    const item = this.find((e) => e.role === "AXMenuItem" && e.elements().some((part) => part.text("AXValue") === shown));
    if (!item) {
      menu?.perform("AXCancel");
      return false;
    }
    item.perform();
    return (await until(() => !this.find((e) => e.role === "AXButton" && FOLDERS.includes(e.label)), 10_000)) !== null;
  }

  /** Has Gemini do one of the commands in its menu bar. */
  private async command(key: string, signal?: AbortSignal): Promise<void> {
    await until(() => this.menuItem(key)?.perform(), PATIENCE_MS, signal);
  }

  /** One of Gemini's own commands in the menu bar, by its shortcut: the names differ by language. */
  private menuItem(key: string): Element | undefined {
    return this.app
      ?.element("AXMenuBar")
      ?.elements()
      .flatMap((title) => title.elements())
      .flatMap((menu) => menu.elements())
      .find((item) => item.id === "menuAction:" && item.text("AXMenuItemCmdChar") === key);
  }

  protected composer(): Element | null {
    return this.find((e) => e.role === "AXTextArea");
  }

  protected control(id: string): Element | null {
    return this.find((e) => e.id === id);
  }

  /** The first match beside the sidebar and above the messages, or elsewhere. */
  private find(matches: (element: Element) => boolean, where: Element | null = this.halves().at(-1) ?? null): Element | null {
    let found: Element | null = null;
    where?.walk((element) => {
      if (/^AX(Row|Outline)$/.test(element.role)) return false;
      if (!matches(element)) return;
      found = element;
      return "stop";
    });
    return found;
  }

  /** The chat on show. Once a message is `out`, a Gemini too busy to answer must not pass for one without a sidebar. */
  selected(expected?: string, existing?: Set<string>, out = false): string | null {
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
    if (selected.length > 1) throw new GeminiError("无法确认唯一的 Gemini 对话，已停止。");
    return selected[0] ?? null;
  }

  /** The chat's row, if the sidebar is open and lists it. */
  listed(chat: string): boolean {
    return !!this.sidebarRow(chat);
  }

  protected sidebarRow(chat: string): Element | null {
    const id = `sidebar.conversation.${chat}`;
    // Going through the sidebar takes a fifth of a second. A row may be given to another chat since, which its id tells.
    const known = this.rows.get(chat);
    if (known?.id === id) return known;
    this.rows.delete(chat);
    const halves = this.halves();
    if (halves.length < 2) return null;
    halves[0]!.walk((element) => {
      if (element.id !== id) return;
      this.rows.set(chat, element);
      return "stop";
    });
    return this.rows.get(chat) ?? null;
  }

  /** The sidebar and what is beside it. */
  protected halves(): Element[] {
    const split = this.window()?.elements().flatMap((group) => group.elements()).find((e) => e.role === "AXSplitGroup");
    return split?.elements() ?? [];
  }
}
