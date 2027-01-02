import { dlopen } from "bun:ffi";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { KernelSessionContext, KernelTask } from "@baocode/kernel-sdk";

import { GeminiError } from "./app";
import { Chat, type Gemini } from "./chat";
import type { Errand } from "./errands";
import type { Feed } from "./feed";
import { mismatch, reportText } from "./model";
import type { Reply } from "./reply";
import { activities, activityText } from "./task-history";

interface Run {
  task: string;
  cancelled: boolean;
  done: Promise<void>;
}

interface Colleague {
  /** Stable for this conversation, never derived from the display name. */
  id: string;
  name: string;
  chat: Chat;
  /** One errand at a time for the same colleague. */
  queue: SerialQueue;
  /** Cancels current and queued runs; replaced on stop so later work starts fresh. */
  cancel: AbortController;
  runs: Set<Run>;
  /** First active time of the current batch, zero when idle. */
  startedAt: number;
}

interface Outcome {
  said: string;
  failed: boolean;
  report: string;
}

const EMPTY: Outcome = { said: "", failed: true, report: "" };

const MAX_COLLEAGUES = 32;
const MAX_RUNS_PER_COLLEAGUE = 8;
const MAX_RUNS = 32;
const LOCK_POLL_MS = 25;

const libc = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
const flock = (process.platform === "darwin" || process.platform === "linux")
  ? dlopen(libc, { flock: { args: ["int", "int"], returns: "int" } }).symbols.flock
  : () => { throw new Error("Gemini App requires macOS"); };

function realFolder(folder?: string): string | null {
  if (!folder) return null;
  try {
    return statSync(folder).isDirectory() ? realpathSync(folder) : null;
  } catch {
    return null;
  }
}

export async function reserveProject(cwd: string | undefined, signal: AbortSignal) {
  const folder = realFolder(cwd);
  if (!folder) return;
  return (await acquireFolderLock(folder, signal)) ?? undefined;
}

function folderLockPath(folder: string): string {
  const id = createHash("sha256").update(folder).digest("hex");
  return join(tmpdir(), `geminidock-${process.getuid?.() ?? 0}-colleagues-${id}.lock`);
}

function openFolderLock(path: string): number | null {
  try {
    const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 && !(stat.mode & 0o077)) return fd;
    } catch {
      // Fall through and close the unusable descriptor.
    }
    closeSync(fd);
    return null;
  } catch {
    return null;
  }
}

function releaseLocks(fds: number[]): void {
  for (let index = fds.length - 1; index >= 0; index--) {
    const fd = fds[index]!;
    try { flock(fd, 8); } catch {}
    try { closeSync(fd); } catch {}
  }
}

function lockChain(folder: string): string[] {
  const chain: string[] = [];
  let current = folder;
  for (;;) {
    chain.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return chain.reverse();
}

/**
 * Cross-process writer lock for one real folder; null when cancelled before acquiring it.
 * Ancestors are shared and the leaf is exclusive. Every retry starts from no held locks, so a
 * blocked child can never keep a partial chain while another writer waits for an ancestor.
 */
async function acquireFolderLock(folder: string, signal: AbortSignal): Promise<(() => void) | null> {
  const chain = lockChain(folder);
  for (;;) {
    if (signal.aborted) {
      return null;
    }
    const acquired: number[] = [];
    let contended = false;
    try {
      for (let index = 0; index < chain.length; index++) {
        if (signal.aborted) {
          releaseLocks(acquired);
          return null;
        }
        const fd = openFolderLock(folderLockPath(chain[index]!));
        if (fd === null) throw new Error("Could not open the colleague folder lock.");
        const operation = index === chain.length - 1 ? 2 : 1;
        if (flock(fd, operation | 4) !== 0) {
          try { closeSync(fd); } catch {}
          contended = true;
          break;
        }
        acquired.push(fd);
      }
    } catch (error) {
      releaseLocks(acquired);
      throw error;
    }
    if (contended) {
      releaseLocks(acquired);
      await Bun.sleep(LOCK_POLL_MS);
      continue;
    }
    if (signal.aborted) {
      releaseLocks(acquired);
      return null;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseLocks(acquired);
    };
  }
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** FIFO mutex whose waiters can be cancelled without consuming a turn. */
class SerialQueue {
  private locked = false;
  private readonly waiters: Array<{ grant: () => void }> = [];

  async acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    if (!this.locked && !this.waiters.length) {
      this.locked = true;
      return true;
    }
    return await new Promise<boolean>((resolve) => {
      let done = false;
      let waiter: { grant: () => void };
      const abort = () => {
        if (done) return;
        done = true;
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve(false);
      };
      waiter = {
        grant: () => {
          if (done) return;
          done = true;
          signal.removeEventListener("abort", abort);
          resolve(true);
        },
      };
      signal.addEventListener("abort", abort, { once: true });
      this.waiters.push(waiter);
      if (signal.aborted) abort();
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next.grant();
    else this.locked = false;
  }
}

export class Colleagues {
  private readonly byId = new Map<string, Colleague>();
  private readonly byName = new Map<string, Colleague>();
  private readonly folder: string | null;
  private reported = "";
  private dispatching = false;

  constructor(
    private readonly ctx: KernelSessionContext,
    private readonly gemini: Gemini,
    private readonly publish?: (tasks: KernelTask[]) => void,
  ) {
    this.folder = realFolder(ctx.cwd);
  }

  async send(errands: Errand[], feed: Feed, model: string, signal?: AbortSignal): Promise<string> {
    return await this.schedule(() => {
      this.checkSend(errands);
      const reports = errands.map((errand) => {
        const colleague = this.colleagueFor(errand.name);
        const shown = feed.errand(errand, this.who(colleague.name));
        return this.enqueue(colleague, errand.task, shown, feed, model, signal);
      });
      return Promise.all(reports).then((items) => items.filter(Boolean).join("\n\n"));
    });
  }

  async message(id: string, text: string, feed: Feed, model: string, signal?: AbortSignal): Promise<string> {
    return await this.schedule(() => {
      const colleague = this.byId.get(id);
      if (!colleague) {
        throw new GeminiError(this.gemini.app.say("No colleague with that id. Message not sent.", "找不到这位同事，消息未发送。"));
      }
      this.checkTask(text);
      this.checkQueue(colleague, 1);
      const shown = feed.errand({ name: colleague.name, task: text }, this.who(colleague.name));
      return this.enqueue(colleague, text, shown, feed, model, signal);
    });
  }

  async create(name: string, text: string, feed: Feed, model: string, signal: AbortSignal): Promise<string> {
    return await this.schedule(() => {
      this.checkTask(text);
      if (this.totalRuns() + 1 > MAX_RUNS) throw this.queueFull();
      if (this.byId.size + 1 > MAX_COLLEAGUES) throw this.tooManyColleagues();
      const display = name.trim() || this.gemini.app.say("Colleague", "同事");
      const colleague = this.newColleague(display);
      const shown = feed.errand({ name: display, task: text }, this.who(display));
      return this.enqueue(colleague, text, shown, feed, model, signal).then((report) => this.gemini.app.say(
        `Colleague ${colleague.id} (${display}):\n\n${report}`,
        `同事 ${colleague.id}（${display}）：\n\n${report}`,
      ));
    });
  }

  chats(): Chat[] {
    return [...this.byId.values()].map((colleague) => colleague.chat);
  }

  list(): string {
    const history=activities(this.ctx).filter(e=>e.id.startsWith("colleague-")&&!this.byId.has(e.id));
    if (!this.byId.size && !history.length) return this.gemini.app.say("No colleagues yet.", "还没有同事。");
    const active=[...this.byId.values()].map((colleague) => {
      const task = this.activeTask(colleague);
      const status = task !== null ? `running | ${oneLine(task)}` : "idle";
      return `${colleague.id} | ${oneLine(colleague.name)} | ${status}`;
    });
    return [...active,...history.map(activityText)].join("\n");
  }

  /** Waits until every queued or running colleague task has finished its cleanup. */
  async waitForIdle(): Promise<void> {
    for (;;) {
      const runs = [...this.byId.values()].flatMap((colleague) => [...colleague.runs]);
      if (!runs.length) return;
      await Promise.all(runs.map((run) => run.done));
    }
  }

  async stop(id: string): Promise<void> {
    const colleague = this.byId.get(id);
    if (!colleague) return;
    // Confirm Gemini stopped before claiming this colleague stopped. On failure leave the run,
    // active task and feed card in place so the caller can retry without a false success.
    await colleague.chat.stop();
    const cancel = colleague.cancel;
    colleague.cancel = new AbortController();
    const runs = [...colleague.runs];
    cancel.abort();
    await Promise.all(runs.map((run) => run.done));
    this.emitTasks();
  }

  private who(name: string): string {
    return this.gemini.app.say(`${name}: `, `${name}：`);
  }

  private newColleague(name: string): Colleague {
    const colleague: Colleague = {
      id: `colleague-${crypto.randomUUID()}`,
      name,
      chat: new Chat(this.ctx, this.gemini, null, this.who(name)),
      queue: new SerialQueue(),
      cancel: new AbortController(),
      runs: new Set(),
      startedAt: 0,
    };
    this.byId.set(colleague.id, colleague);
    return colleague;
  }

  private colleagueFor(name: string): Colleague {
    const known = this.byName.get(name);
    if (known) return known;
    const colleague = this.newColleague(name);
    this.byName.set(name, colleague);
    return colleague;
  }

  private schedule<T>(work: () => Promise<T>): Promise<T> {
    if (this.dispatching) {
      throw new GeminiError(this.gemini.app.say("Colleague dispatch cannot re-enter itself.", "禁止循环派发同事任务。"));
    }
    this.dispatching = true;
    try {
      return work();
    } finally {
      this.dispatching = false;
    }
  }

  private checkTask(text: string): void {
    if (!text.trim()) {
      throw new GeminiError(this.gemini.app.say("A colleague task cannot be empty. Nothing was dispatched.", "同事任务不能为空，未派发。"));
    }
  }

  private checkQueue(colleague: Colleague, added: number): void {
    if (colleague.runs.size + added > MAX_RUNS_PER_COLLEAGUE || this.totalRuns() + added > MAX_RUNS) {
      throw this.queueFull();
    }
  }

  private checkSend(errands: Errand[]): void {
    if (errands.some((errand) => !errand.task.trim())) {
      throw new GeminiError(this.gemini.app.say("A colleague task cannot be empty. Nothing was dispatched.", "同事任务不能为空，未派发。"));
    }
    if (!errands.length) return;
    const known = new Map<Colleague, number>();
    const fresh = new Map<string, number>();
    for (const errand of errands) {
      const colleague = this.byName.get(errand.name);
      if (colleague) known.set(colleague, (known.get(colleague) ?? 0) + 1);
      else fresh.set(errand.name, (fresh.get(errand.name) ?? 0) + 1);
    }
    for (const [colleague, added] of known) {
      if (colleague.runs.size + added > MAX_RUNS_PER_COLLEAGUE) throw this.queueFull();
    }
    for (const added of fresh.values()) {
      if (added > MAX_RUNS_PER_COLLEAGUE) throw this.queueFull();
    }
    if (this.totalRuns() + errands.length > MAX_RUNS) throw this.queueFull();
    if (this.byId.size + fresh.size > MAX_COLLEAGUES) throw this.tooManyColleagues();
  }

  private queueFull(): GeminiError {
    return new GeminiError(this.gemini.app.say(
      "Too many colleague tasks are already active or queued. Nothing was queued.",
      "同时进行或排队的同事任务过多，未加入排队。",
    ));
  }

  private tooManyColleagues(): GeminiError {
    return new GeminiError(this.gemini.app.say(
      "This conversation has reached the colleague limit. Nothing was created.",
      "本对话的同事数量已达上限，未创建。",
    ));
  }

  private totalRuns(): number {
    let total = 0;
    for (const colleague of this.byId.values()) total += colleague.runs.size;
    return total;
  }

  private enqueue(
    colleague: Colleague,
    task: string,
    shown: ReturnType<Feed["errand"]>,
    feed: Feed,
    model: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const cancel = colleague.cancel;
    const combined = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal;
    let finish!: () => void;
    const run: Run = { task, cancelled: combined.aborted, done: new Promise<void>((resolve) => { finish = resolve; }) };
    const onAbort = () => {
      if (run.cancelled) return;
      run.cancelled = true;
      try {
        this.emitTasks();
      } catch {
        // Cancellation cleanup must continue even if the publisher fails.
      }
    };
    if (!run.cancelled) combined.addEventListener("abort", onAbort, { once: true });
    if (!colleague.runs.size) colleague.startedAt = Date.now();
    colleague.runs.add(run);
    try {
      this.emitTasks();
    } catch (error) {
      colleague.runs.delete(run);
      if (!colleague.runs.size) colleague.startedAt = 0;
      combined.removeEventListener("abort", onAbort);
      finish();
      throw error;
    }

    const work = (async () => {
      let outcome: Outcome = EMPTY;
      let heldColleague = false;
      let releaseFolder: (() => void) | undefined;
      try {
        heldColleague = await colleague.queue.acquire(combined);
        if (!heldColleague) return outcome;
        if (this.folder) {
          try {
            releaseFolder = await reserveProject(this.folder, combined);
          } catch {
            const message = this.gemini.app.say("Could not create the colleague folder lock. Nothing ran.", "无法创建同事目录锁，未执行。");
            outcome = this.failure(colleague.name, new GeminiError(message), combined);
            return outcome;
          }
          if (!releaseFolder) return outcome;
        }
        if (combined.aborted) return outcome;
        activities(this.ctx,{id:colleague.id,state:"started"});
        outcome = await this.entrust(colleague, task, combined, feed, shown.hear, model);
        activities(this.ctx,{id:colleague.id,state:outcome.failed?"failed":"reported"});
        return outcome;
      } finally {
        combined.removeEventListener("abort", onAbort);
        colleague.runs.delete(run);
        if (!colleague.runs.size) colleague.startedAt = 0;
        releaseFolder?.();
        if (heldColleague) colleague.queue.release();
        try {
          shown.end(outcome.said, outcome.failed);
        } finally {
          try {
            this.emitTasks();
          } finally {
            finish();
          }
        }
      }
    })();
    return work.then((outcome) => outcome.report);
  }

  private async entrust(
    colleague: Colleague,
    task: string,
    signal: AbortSignal,
    feed: Feed,
    hear: (reply: Reply) => void,
    model: string,
  ): Promise<Outcome> {
    const { app, backup } = this.gemini;
    const { name } = colleague;
    try {
      const sent = await colleague.chat.send({ text: task }, model, signal);
      if (!sent) return EMPTY;
      feed.changes?.copies.push(backup(sent.chat));
      // No next callback: a colleague's reply can never send for more colleagues or take over another task.
      const replies = await colleague.chat.follow(sent, (_, reply) => hear(reply));
      if (!replies) return EMPTY;
      const unexpected = replies.find((reply) => mismatch(model, reply.reported));
      if (unexpected) throw new GeminiError(`同事选择了 ${model}。${reportText(unexpected.reported)}未采纳该报告。`);
      const said = replies.findLast((reply) => reply.text)?.text ?? "";
      if (!said.trim() || replies.at(-1)?.state !== "done") throw new GeminiError("同事没有返回完整报告，结果未确认。");
      return { said, failed: false, report: app.say(`Report from ${name}:\n\n${said}`, `${name}的报告：\n\n${said}`) };
    } catch (error) {
      return this.failure(name, error, signal);
    }
  }

  private failure(name: string, error: unknown, signal: AbortSignal): Outcome {
    if (signal.aborted) return EMPTY;
    const said = this.explain(error);
    return { said, failed: true, report: this.gemini.app.say(`${name} could not do it: ${said}`, `${name}没能干完：${said}`) };
  }

  private activeTask(colleague: Colleague): string | null {
    for (const run of colleague.runs) {
      if (!run.cancelled) return run.task;
    }
    return null;
  }

  private activeTasks(): KernelTask[] {
    const tasks: KernelTask[] = [];
    for (const colleague of this.byId.values()) {
      const task = this.activeTask(colleague);
      if (task === null) continue;
      tasks.push({
        id: colleague.id,
        kind: "agent",
        description: oneLine(colleague.name) || colleague.id,
        status: "running",
        startedAt: colleague.startedAt,
        background: true,
        stoppable: true,
        summary: shorten(oneLine(task), 200),
      });
    }
    return tasks;
  }

  private emitTasks(): void {
    const tasks = this.activeTasks();
    const encoded = JSON.stringify(tasks);
    if (encoded === this.reported) return;
    this.reported = encoded;
    if (this.publish) this.publish(tasks);
    else this.ctx.emit.tasks(tasks);
  }

  private explain(error: unknown): string {
    if (!(error instanceof GeminiError)) this.ctx.host.log?.("error", "Turn failed", { error: String(error) });
    return error instanceof Error ? error.message : String(error);
  }
}
