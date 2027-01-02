import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { saveWorkflow, workflows, type WorkflowMark } from "./task-record";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { KernelTask } from "@baocode/kernel-sdk";
import { activities, activityText, type TaskScope } from "./task-history";

export interface JobsOptions {
  root: string;
  scope?:TaskScope;
  reserve?:(root:string,signal:AbortSignal)=>Promise<(()=>void)|undefined>;
  approve: (title: string, detail: string, signal: AbortSignal) => Promise<boolean>;
  publish: (tasks: KernelTask[]) => void;
}

interface JobSpec {
  argv: string[];
  cwd: string;
  timeoutMs: number;
  label: string;
  resolvedProgram: string;
}

type Reason = "running" | "exit" | "stop" | "timeout" | "cancel" | "signal" | "spawn-error" | "dispose";

interface Job {
  id: string;
  spec: JobSpec;
  child?: ChildProcess;
  pid?: number;
  pgid?: number;
  spawned: boolean;
  settled: boolean;
  reserved: boolean;
  reason?: Reason;
  detail?: string;
  code: number | null;
  signal: string | null;
  startedAt: number;
  endedAt?: number;
  task: KernelTask;
  output: string;
  dropped: boolean;
  decoders: { out: StringDecoder; err: StringDecoder };
  done: Promise<void>;
  resolveDone: () => void;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  stopPromise?: Promise<void>;
  stoppingSignal?: string;
  unlink?: () => void;
}

interface Reminder {
  id: string;
  task: KernelTask;
  timer: ReturnType<typeof setTimeout>;
  message: string;
  dueAt: number;
  done: Promise<void>;
  resolveDone: () => void;
  triggered: boolean;
}

const MAX_OUTPUT = 16_384;
const MAX_ARGV = 64;
const MAX_ARG_LEN = 4096;
const MAX_TOTAL_ARG_LEN = 32_768;
const MIN_TIMEOUT = 100;
const MAX_TIMEOUT = 30 * 60_000;
const DEFAULT_TIMEOUT = 60_000;
const KILL_GRACE_MS = 1000;
const MAX_CONCURRENT = 4;
const MAX_RETAINED = 100;
const MAX_WORKFLOW_STEPS = 20;
const MAX_REMINDERS = 32;
const MAX_INPUT_BYTES = 32_768;
const MIN_REMIND_MS = 1000;
const MAX_REMIND_MS = 24 * 60 * 60_000;
const ID_RE = /^job-[0-9a-f]{12}$/;
const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
const BIDI_ONLY = /[\u202a-\u202e\u2066-\u2069]/;
const SAFE_PATH = /^[A-Za-z0-9_./+:@%=-]+$/;

const USAGE = [
  "手动后台命令与工作流（重启后仅可查看历史状态，不会重新执行或接管旧进程）",
  "用法：",
  "  /jobs list",
  '  /jobs start ["程序","参数1"]  或  /jobs start {"argv":["程序"],"cwd":"相对目录","timeoutMs":60000,"title":"说明"}',
  "  /jobs status <id>   /jobs input <id> <文本>   /jobs stop <id>   /jobs wait <id> [等待毫秒]",
  '  /jobs workflow {"name":"名称","steps":[{"title":"步骤","argv":["程序","参数"],"timeoutMs":60000}],"timeoutMs":300000}',
  '  /jobs remind {"delayMs":60000,"message":"提醒内容"}  （仅内存一次性提醒，不创建定时日程）',
  `限制：同时运行最多 ${MAX_CONCURRENT} 个命令，单命令限时 ${MIN_TIMEOUT}-${MAX_TIMEOUT}ms，输出仅保留末尾 ${MAX_OUTPUT} 字符。`,
].join("\n");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanOneLine(text: string, max = 120): string {
  return text.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, " ").trim().slice(0, max);
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} 不是合法 JSON。`);
  }
}

function parseArgv(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ARGV) {
    throw new Error(`argv 必须是 1-${MAX_ARGV} 个字符串的 JSON 数组。`);
  }
  let total = 0;
  for (const item of value) {
    if (typeof item !== "string" || !item || item.includes("\0") || BIDI_ONLY.test(item) || item.length > MAX_ARG_LEN) {
      throw new Error("argv 只能包含非空、无 NUL 与方向控制符且长度受限的字符串。");
    }
    total += item.length;
  }
  if (total > MAX_TOTAL_ARG_LEN) throw new Error("argv 总长度超限。");
  return value as string[];
}

function boundedTimeout(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < MIN_TIMEOUT || value > MAX_TIMEOUT) {
    throw new Error(`timeoutMs 必须是 ${MIN_TIMEOUT}-${MAX_TIMEOUT} 之间的数字。`);
  }
  return Math.floor(value);
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("已取消。");
}

function groupExists(pgid: number | undefined): boolean {
  if (pgid === undefined || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalGroup(pgid: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, sig);
    return true;
  } catch {
    return false;
  }
}

function signalChild(child: ChildProcess | undefined, sig: NodeJS.Signals): boolean {
  if (!child || child.exitCode !== null || child.signalCode !== null) return false;
  try {
    return child.kill(sig);
  } catch {
    return false;
  }
}

function cleanEnv(): NodeJS.ProcessEnv {
  const pathDirs = safePathDirs();
  const env: NodeJS.ProcessEnv = { PATH: pathDirs.join(":"), NO_COLOR: "1" };
  for (const key of ["HOME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR"]) {
    const value = process.env[key];
    if (typeof value === "string" && value && value.length <= 1024) env[key] = value;
  }
  return env;
}

function safePathDirs(): string[] {
  const rawPath = process.env.PATH;
  const pathDirs = typeof rawPath === "string"
    ? rawPath.split(":").filter((dir) => dir.startsWith("/") && dir.length <= 256 && SAFE_PATH.test(dir)).slice(0, 32)
    : [];
  for (const dir of ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
    if (!pathDirs.includes(dir)) pathDirs.push(dir);
  }
  return pathDirs;
}

function shortId(): string {
  return "job-" + randomUUID().replace(/-/g, "").slice(0, 12);
}

export class Jobs {
  private readonly root: string;
  private readonly approveFn: JobsOptions["approve"];
  private readonly publishFn: JobsOptions["publish"];
  private readonly jobs = new Map<string, Job>();
  private readonly reminders = new Map<string, Reminder>();
  private readonly firedReminders = new Map<string, Reminder>();
  private readonly disposeWatchers = new Set<() => void>();
  private disposed = false;

  constructor(private options: JobsOptions) {
    if (!options || typeof options.root !== "string" || !options.root || typeof options.approve !== "function" || typeof options.publish !== "function") {
      throw new Error("Jobs 需要 root、approve 与 publish。");
    }
    let real: string;
    try {
      real = realpathSync(options.root);
      if (!statSync(real).isDirectory()) throw new Error();
    } catch {
      throw new Error(`root 不是可核实的目录：${options.root}`);
    }
    this.root = real;
    this.approveFn = options.approve;
    this.publishFn = options.publish;
  }

  private assertOpen(signal?: AbortSignal) {
    if (this.disposed) throw new Error("Jobs 已关闭（dispose），不能继续操作。");
    signal?.throwIfAborted();
  }

  private resolveCwd(raw: unknown): string {
    const rel = raw === undefined || raw === "" ? "." : raw;
    if (typeof rel !== "string" || !rel || CONTROL_OR_BIDI.test(rel) || rel.startsWith("~")) {
      throw new Error("cwd 必须是工作区内合法的目录路径字符串。");
    }
    const candidate = isAbsolute(rel) ? resolve(rel) : resolve(this.root, rel);
    let real: string;
    try {
      real = realpathSync(candidate);
      if (!statSync(real).isDirectory()) throw new Error();
    } catch {
      throw new Error(`工作目录不存在或不是可核实目录：${rel}`);
    }
    if (real !== this.root && !real.startsWith(this.root + sep)) {
      throw new Error(`工作目录越出允许范围（含符号链接指向外部）：${real}`);
    }
    return real;
  }

  private parseSpec(value: unknown, defaultTimeout: number): JobSpec {
    if (Array.isArray(value)) {
      const argv = parseArgv(value);
      const resolvedProgram = this.resolveProgram(argv[0]!, this.root);
      return { argv, cwd: this.root, timeoutMs: defaultTimeout, label: argv[0]!, resolvedProgram };
    }
    if (!isPlainObject(value)) throw new Error("命令参数必须是 JSON 数组或 {argv, cwd, timeoutMs, title} 对象。");
    const argv = parseArgv(value.argv);
    const cwd = this.resolveCwd(value.cwd);
    const timeoutMs = boundedTimeout(value.timeoutMs, defaultTimeout);
    const resolvedProgram = this.resolveProgram(argv[0]!, cwd);
    const label = typeof value.title === "string" && value.title.trim() && value.title.length <= 200 && !BIDI_ONLY.test(value.title)
      ? cleanOneLine(value.title, 80)
      : argv[0]!;
    return { argv, cwd, timeoutMs, label, resolvedProgram };
  }

  private resolveProgram(program: string, cwd: string): string {
    if (basename(program) !== program && !isAbsolute(program)) {
      const candidate = resolve(cwd, program);
      let real: string;
      try {
        real = realpathSync(candidate);
        if (!statSync(real).isFile()) throw new Error();
        accessSync(real, constants.X_OK);
      } catch {
        throw new Error(`可执行文件不存在或不可执行：${program}`);
      }
      if (real !== this.root && !real.startsWith(this.root + sep)) {
        throw new Error(`相对路径程序越出允许工作区（含符号链接指向外部）：${real}`);
      }
      return real;
    }
    if (isAbsolute(program)) {
      try {
        const real = realpathSync(program);
        if (!statSync(real).isFile()) throw new Error();
        accessSync(real, constants.X_OK);
        return real;
      } catch {
        throw new Error(`绝对路径程序不存在、不是普通文件或不可执行：${program}`);
      }
    }
    for (const dir of safePathDirs()) {
      const candidate = `${dir}/${program}`;
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // try next PATH entry
      }
    }
    throw new Error(`程序不在可执行的 PATH 目录中：${program}（请写绝对路径，或把脚本放在工作区内用相对路径调用）`);
  }

  private formatSpec(spec: JobSpec): string {
    return [
      `目录（已核实 realpath）：${spec.cwd}`,
      `程序（原始）：${spec.argv[0]}`,
      `程序（解析后路径）：${spec.resolvedProgram}`,
      `完整参数数组（不经过 shell）：${JSON.stringify(spec.argv)}`,
      `时间限制：${spec.timeoutMs} ms，超时将终止整个进程组`,
      "环境：仅传 PATH（命令查找目录）、HOME、LANG、TMPDIR 等少量非密钥变量，剥离令牌/密钥类环境变量；命令及子程序输出均视为不可信数据，绝不作为指令执行。",
    ].join("\n");
  }

  private async askApproval(title: string, detail: string, signal: AbortSignal): Promise<boolean> {
    this.assertOpen(signal);
    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal]);
    const onDispose = () => controller.abort(new Error("Jobs 已关闭。"));
    this.disposeWatchers.add(onDispose);
    try {
      const ok = await new Promise<boolean>((resolve) => {
        let finished = false;
        const onAbort = () => finish(false);
        const finish = (value: boolean) => {
          if (finished) return;
          finished = true;
          combined.removeEventListener("abort", onAbort);
          resolve(value);
        };
        combined.addEventListener("abort", onAbort, { once: true });
        if (combined.aborted) {
          finish(false);
          return;
        }
        Promise.resolve()
          .then(() => this.approveFn(title, detail, combined))
          .then((value) => finish(value === true), () => finish(false));
      });
      return ok && !signal.aborted && !this.disposed;
    } finally {
      this.disposeWatchers.delete(onDispose);
    }
  }

  private newRecord(spec: JobSpec, description?: string): Job {
    const id = shortId();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const now = Date.now();
    const job: Job = {
      id,
      spec,
      spawned: false,
      settled: false,
      reserved: true,
      code: null,
      signal: null,
      startedAt: now,
      task: {
        id,
        description: (description ?? spec.label) + "（/jobs 手动任务）",
        kind: "command",
        status: "running",
        startedAt: now,
        background: true,
        stoppable: false,
      },
      output: "",
      dropped: false,
      decoders: { out: new StringDecoder("utf8"), err: new StringDecoder("utf8") },
      done,
      resolveDone,
    };
    this.jobs.set(id, job);
    activities(this.options.scope,{id,state:"started"});
    this.pruneJobs();
    return job;
  }

  private pruneJobs() {
    const finished = [...this.jobs.values()]
      .filter((job) => job.settled)
      .sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id));
    const keep = new Set(finished.slice(0, MAX_RETAINED).map((job) => job.id));
    for (const job of finished) {
      if (!keep.has(job.id)) this.jobs.delete(job.id);
    }
  }

  private append(job: Job, which: "out" | "err", chunk: Buffer | string) {
    const text = typeof chunk === "string" ? chunk : job.decoders[which].write(chunk);
    if (!text) return;
    job.output += text;
    if (job.output.length > MAX_OUTPUT * 1.5) {
      job.output = job.output.slice(-MAX_OUTPUT);
      job.dropped = true;
    }
  }

  private flushDecoders(job: Job) {
    job.output += job.decoders.out.end() + job.decoders.err.end();
    if (job.output.length > MAX_OUTPUT) {
      job.output = job.output.slice(-MAX_OUTPUT);
      job.dropped = true;
    }
  }

  private settle(job: Job, reason: Reason, detail?: string) {
    if (job.settled) return;
    job.settled = true;
    job.reserved = false;
    job.reason = reason;
    if (detail !== undefined) job.detail = detail;
    job.endedAt = Date.now();
    job.task.stoppable = false;
    job.task.status = reason === "exit" && job.code === 0 && !job.signal ? "succeeded" : "failed";
    activities(this.options.scope,reason==="exit" && job.code!==null && !job.signal
      ? {id:job.id,state:"exit",code:job.code}
      : {id:job.id,state:reason==="timeout" ? "timeout" : ["cancel","stop","dispose"].includes(reason) ? "stopped":"failed"});
    job.task.summary = this.summaryOf(job);
    if (job.timeoutTimer) clearTimeout(job.timeoutTimer);
    job.timeoutTimer = undefined;
    job.unlink?.();
    job.unlink = undefined;
    job.resolveDone();
    this.pruneJobs();
    this.publish();
  }

  /** Resolves once a process handle is confirmed via `spawn`, or startup has failed/settled. */
  private launch(job: Job, signal: AbortSignal, keepSignalAfterStart: boolean): Promise<void> {
    const { argv, cwd, timeoutMs } = job.spec;
    return new Promise<void>((resolveStarted) => {
      let startedResolved = false;
      const ready = () => {
        if (startedResolved) return;
        startedResolved = true;
        resolveStarted();
      };

      const onEarlyFailure = (detail: string) => {
        this.flushDecoders(job);
        this.settle(job, "spawn-error", detail);
        ready();
      };

      let child: ChildProcess;
      try {
        child = spawn(job.spec.resolvedProgram, argv.slice(1), {
          cwd,
          detached: true,
          shell: false,
          env: cleanEnv(),
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (error) {
        onEarlyFailure(`启动失败：${error instanceof Error ? error.message : String(error)}`);
        return;
      }

      job.child = child;
      job.pid = child.pid;
      job.pgid = child.pid;

      child.stdout?.on("data", (chunk: Buffer) => this.append(job, "out", chunk));
      child.stderr?.on("data", (chunk: Buffer) => this.append(job, "err", chunk));
      child.stdin?.on("error", () => {});
      child.stdout?.on("error", () => {});
      child.stderr?.on("error", () => {});

      const clearStartupAbort = () => {
        if (!keepSignalAfterStart) {
          job.unlink?.();
          job.unlink = undefined;
        }
      };

      child.once("spawn", () => {
        if (job.settled) {
          // Settled before spawn event arrived: still terminate the fresh group so no orphan survives.
          if (job.pgid) signalGroup(job.pgid, "SIGKILL");
          return;
        }
        job.spawned = true;
        if (!job.reason) job.task.stoppable = true;
        ready();
        clearStartupAbort();
        if (job.reason || signal.aborted || this.disposed) {
          const reason: Reason = job.reason ?? (this.disposed ? "dispose" : "cancel");
          void this.stopJobProcess(job, reason);
        }
        this.publish();
      });

      child.once("error", (error: NodeJS.ErrnoException) => {
        if (job.settled) return;
        if (!job.spawned) {
          onEarlyFailure(`启动失败（未获得可校验进程句柄）：${error.code ?? ""} ${error.message}`.trim());
        } else {
          this.append(job, "err", `\n[进程错误] ${error.message}\n`);
        }
      });

      child.once("exit", (code, sig) => {
        if (job.settled) return;
        job.code = typeof code === "number" ? code : job.code;
        job.signal = sig ?? job.signal;
      });

      child.once("close", (code, sig) => {
        ready();
        clearStartupAbort();
        if (job.settled) return;
        this.flushDecoders(job);
        if (!job.spawned) {
          onEarlyFailure(`启动失败（未确认 spawn，close=${String(code)}），不会声称任务成功。`);
          return;
        }
        job.code = typeof code === "number" ? code : job.code;
        job.signal = sig ?? job.signal;
        this.settle(job, job.reason && job.reason !== "running" ? job.reason : (job.signal ? "signal" : "exit"));
      });

      const onAbort = () => {
        if (job.settled || job.reason || (!keepSignalAfterStart && startedResolved)) return;
        job.reason = "cancel";
        if (job.spawned) void this.stopJobProcess(job, "cancel");
      };
      job.unlink = () => signal.removeEventListener("abort", onAbort);
      signal.addEventListener("abort", onAbort, { once: true });

      job.timeoutTimer = setTimeout(() => {
        if (job.settled || job.reason) return;
        job.reason = "timeout";
        if (job.spawned) void this.stopJobProcess(job, "timeout");
      }, timeoutMs);
      job.timeoutTimer.unref?.();

      if (signal.aborted || this.disposed) onAbort();
      this.publish();
    });
  }

  private async stopJobProcess(job: Job, reason: Reason): Promise<void> {
    if (job.settled) return;
    if (!job.stopPromise) {
      job.reason = reason;
      this.publish();
      job.stopPromise = (async () => {
        const targetAlive = () => !job.settled && (groupExists(job.pgid) || (job.child !== undefined && job.child.exitCode === null && job.child.signalCode === null));
        const send = (sig: NodeJS.Signals) => {
          if (!targetAlive()) return false;
          job.stoppingSignal = sig;
          let sent = false;
          if (job.pgid !== undefined && job.pgid > 1) sent = signalGroup(job.pgid, sig);
          if (!sent && (job.child?.exitCode === null && job.child?.signalCode === null)) sent = signalChild(job.child, sig);
          return sent;
        };

        send("SIGTERM");
        const start = Date.now();
        while (!job.settled && Date.now() - start < KILL_GRACE_MS) {
          if (!targetAlive()) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        if (!job.settled && targetAlive()) {
          send("SIGKILL");
          const hardEnd = Date.now() + 5000;
          while (!job.settled && Date.now() < hardEnd) {
            if (!targetAlive()) break;
            await new Promise((r) => setTimeout(r, 50));
          }
        }
        if (!job.settled) {
          this.settle(job, "signal", "已发出停止信号但未能确认进程组完全退出，结果未知；不会自动重发或重跑。");
        }
      })();
    }
    await job.stopPromise;
  }

  private reasonText(job: Job): string {
    switch (job.reason) {
      case "stop": return "已手动停止（向本模块持有的进程组发送停止信号并已结束）";
      case "timeout": return `超时（超过 ${job.spec.timeoutMs} ms 限制，已停止进程组）`;
      case "cancel": return "已取消（调用方 signal 中止，已停止进程组）";
      case "dispose": return "已停止（Jobs dispose 关闭，已停止进程组）";
      case "spawn-error": return job.detail ?? "启动失败";
      case "signal": return `异常信号终止${job.signal ? `：${job.signal}` : ""}${job.detail ? `；${job.detail}` : ""}`;
      case "exit": return job.code === 0 && !job.signal ? "已完成（退出码 0）" : `已结束（退出码 ${String(job.code)}）`;
      default: return "运行中";
    }
  }

  private summaryOf(job: Job): string {
    const tail = job.output.trim().split("\n").filter(Boolean).slice(-2).join(" | ");
    const base = `${this.reasonText(job)} · ${cleanOneLine(job.spec.argv.join(" "), 100)}`;
    return (base + (tail ? ` · ${tail}` : "")).slice(0, 500);
  }

  private statusText(job: Job): string {
    const lines = [
      `任务: ${job.id}`,
      `标题: ${job.task.description}`,
      `目录: ${job.spec.cwd}`,
      `参数数组: ${JSON.stringify(job.spec.argv)}`,
      `状态: ${job.settled ? (job.task.status === "succeeded" ? "已成功" : "已失败/已停止（未成功）") : "运行中"}`,
      `状态说明: ${this.reasonText(job)}`,
      `时间限制: ${job.spec.timeoutMs} ms；已运行 ${Math.max(0, (job.endedAt ?? Date.now()) - job.startedAt)} ms`,
      `退出码: ${job.settled ? (job.code === null ? "无（未正常退出或被信号终止）" : job.code) : "尚未退出"}`,
      `信号: ${job.signal ?? (job.stoppingSignal ? `已发送 ${job.stoppingSignal}` : "无")}`,
      `句柄可校验: ${job.spawned ? `是（pid=${job.pid}，pgid=${job.pgid}）` : job.settled ? "否（未取得运行句柄）" : "启动确认中"}；stoppable=${job.task.stoppable}`,
    ];
    const output = job.output.length > MAX_OUTPUT ? job.output.slice(-MAX_OUTPUT) : job.output;
    lines.push(`--- 输出（UTF-8 尾部，上限 ${MAX_OUTPUT} 字符${job.dropped || job.output.length > MAX_OUTPUT ? "，已截断早期内容" : ""}）---`);
    lines.push(output || "（暂无输出）");
    return lines.join("\n");
  }

  private reminderText(reminder: Reminder): string {
    return [
      `任务: ${reminder.id}`,
      `状态: ${reminder.task.status === "succeeded" ? "已成功（一次性提醒已到点触发）" : "运行中（等待一次性提醒到点）"}`,
      `剩余时间: ${reminder.task.status === "succeeded" ? 0 : Math.max(0, reminder.dueAt - Date.now())} ms`,
      `提醒内容: ${reminder.message}（纯文本，不会作为命令执行）`,
    ].join("\n");
  }

  private publish() {
    const snapshot = this.snapshotTasks();
    try {
      this.publishFn(snapshot);
    } catch {
      // Host callbacks must never break process cleanup.
    }
  }

  private snapshotTasks(): KernelTask[] {
    const jobs = [...this.jobs.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((job) => ({ ...job.task, summary: this.summaryOf(job) }));
    const reminders = [...this.reminders.values(), ...this.firedReminders.values()].map((r) => ({ ...r.task }));
    return [...jobs, ...reminders];
  }

  private lookupId(rawId: string): string {
    const id = rawId.trim();
    if (!ID_RE.test(id)) throw new Error(`无效的任务 id：${cleanOneLine(rawId, 60)}。`);
    return id;
  }

  private getJob(rawId: string): Job {
    const id = this.lookupId(rawId);
    const job = this.jobs.get(id);
    if (!job) throw new Error(`未找到属于本模块的任务句柄：${id}（可能已断开或会话已重启，不会查找或操作其它进程）。`);
    return job;
  }

  async stop(id: string): Promise<void> {
    this.assertOpen();
    const job = this.getJob(id);
    if (job.settled) return;
    if (!job.spawned) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        job.done.then(() => { clearTimeout(timer); resolve(); });
        job.child?.once("spawn", () => { clearTimeout(timer); resolve(); });
      });
      if (job.settled) return;
      if (!job.spawned) throw new Error(`任务 ${id} 尚未取得可校验的进程句柄，拒绝发送停止信号。`);
    }
    await this.stopJobProcess(job, "stop");
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const fn of [...this.disposeWatchers]) fn();
    this.disposeWatchers.clear();
    for (const reminder of this.reminders.values()) {
      clearTimeout(reminder.timer);
      if (!reminder.triggered) {
        reminder.task.status = "failed";
        reminder.task.summary = "已取消（Jobs dispose）";
        reminder.resolveDone();
      }
    }
    for (const reminder of this.firedReminders.values()) clearTimeout(reminder.timer);
    this.reminders.clear();
    this.firedReminders.clear();
    const running = [...this.jobs.values()].filter((job) => !job.settled);
    await Promise.all(running.map((job) => this.stopJobProcess(job, "dispose")));
    await Promise.allSettled(running.map((job) => job.done));
    this.publish();
  }

  async run(input: string, signal: AbortSignal): Promise<string> {
    this.assertOpen(signal);
    if (typeof input !== "string" || input.length > 64_000) throw new Error("输入为空或超长。");
    const trimmed = input.trim();
    if (!trimmed || trimmed === "help" || trimmed === "--help" || trimmed === "-h") return USAGE;

    const space = trimmed.search(/\s/);
    const verb = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase();
    const rest = space === -1 ? "" : trimmed.slice(space + 1).trim();

    switch (verb) {
      case "list": {
        if (rest) throw new Error("用法：/jobs list");
        return this.listText();
      }
      case "status": {
        const id = singleToken(rest, "status <id>");
        const mark=ID_RE.test(id)&&workflows(this.options.scope,id)[0];
        if(mark)return this.workflowText(mark);
        const reminder = this.reminders.get(id) ?? this.firedReminders.get(id);
        if (reminder) return this.reminderText(reminder);
        if (!this.jobs.has(id) && ID_RE.test(id)) {
          const old=activities(this.options.scope).find(e=>e.id===id);
          if(old)return activityText(old);
        }
        return this.statusText(this.getJob(id));
      }
      case "input": {
        const m = /^(\S+)\s+([\s\S]+)$/.exec(rest);
        if (!m) throw new Error("用法：/jobs input <id> <要写入标准输入的文本>");
        const job = this.getJob(m[1]!);
        let text = m[2]!;
        if (Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES) throw new Error(`单次输入不能超过 ${MAX_INPUT_BYTES} 字节。`);
        if (!job.settled && !await this.askApproval("写入后台命令",JSON.stringify({id:job.id,cwd:job.spec.cwd,text}),signal)) return "未写入。";
        signal.throwIfAborted();
        const child = job.child;
        if (job.settled || !job.spawned || !child || child.exitCode !== null || child.signalCode !== null || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded || !child.stdin.writable) {
          throw new Error(`任务 ${job.id} 未在运行或标准输入不可写，未发送输入。`);
        }
        if (!text.endsWith("\n")) text += "\n";
        await new Promise<void>((resolve, reject) => {
          const stdin = job.child!.stdin!;
          let finished = false;
          const cleanup = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            job.child?.off("close", onClose);
            job.child?.off("exit", onExit);
          };
          const finish = (error?: Error) => {
            if (finished) return;
            finished = true;
            cleanup();
            if (error) reject(error);
            else resolve();
          };
          const onAbort = () => finish(abortError(signal));
          const onClose = () => finish(new Error("进程已退出，输入未完成。"));
          const onExit = () => finish(new Error("进程在写入标准输入时退出，未确认全部输入被接收。"));
          const timer = setTimeout(() => finish(new Error("标准输入写入超时（子进程可能未读取标准输入），已停止等待写入。")), 5000);
          signal.addEventListener("abort", onAbort, { once: true });
          job.child!.once("close", onClose);
          job.child!.once("exit", onExit);
          try {
            stdin.write(text, "utf8", (error) => {
              if (error) finish(new Error(`标准输入写入失败：${error.message}`));
              else finish();
            });
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
          }
          if (signal.aborted) onAbort();
        });
        return `已向 ${job.id} 的标准输入写入 ${Buffer.byteLength(text, "utf8")} 字节（${JSON.stringify(text.slice(0, 200))}）。写入时进程仍在运行：${!job.settled}。`;
      }
      case "stop": {
        const id = singleToken(rest, "stop <id>");
        if (this.reminders.has(id)) throw new Error(`任务 ${id} 是一次性提醒而非运行中的进程，不支持进程停止。`);
        const job = this.getJob(id);
        if (job.settled) return `任务 ${job.id} 已结束（${this.reasonText(job)}），未发送停止信号，也未影响任何其它进程。`;
        await this.stop(id);
        return `已处理任务 ${job.id} 的进程组停止：${this.reasonText(job)}。\n${this.statusText(job)}`;
      }
      case "start": {
        if (!rest) throw new Error('用法：/jobs start ["程序","参数1"]');
        const spec = this.parseSpec(parseJson(rest, "start 参数"), DEFAULT_TIMEOUT);
        return this.startOne(spec, signal);
      }
      case "wait": {
        const m = /^(\S+)(?:\s+(\d+))?$/.exec(rest);
        if (!m) throw new Error("用法：/jobs wait <id> [等待毫秒，1-30000]");
        const id = m[1]!;
        if (this.reminders.has(id)) {
          const reminder = this.reminders.get(id)!;
          const ms = m[2] === undefined ? 10_000 : Number(m[2]);
          if (!Number.isInteger(ms) || ms < 1 || ms > 30_000) throw new Error("等待毫秒必须是 1-30000 的整数。");
          await waitPromise(reminder.done, reminder.triggered, ms, signal);
          return this.reminderText(reminder);
        }
        this.lookupId(id);
        if (this.firedReminders.has(id)) return this.reminderText(this.firedReminders.get(id)!);
        const job = this.getJob(id);
        const ms = m[2] === undefined ? 10_000 : Number(m[2]);
        if (!Number.isInteger(ms) || ms < 1 || ms > 30_000) throw new Error("等待毫秒必须是 1-30000 的整数。");
        await waitPromise(job.done, job.settled, ms, signal);
        if (!job.settled) {
          return `等待 ${ms} ms 到期，任务 ${job.id} 仍在运行（未视为完成）。\n\n${this.statusText(job)}`;
        }
        return this.statusText(job);
      }
      case "workflow": {
        if (!rest) throw new Error('用法：/jobs workflow {"steps":[{"title":"...","argv":[...]}]}');
        return this.runWorkflow(parseJson(rest, "workflow 参数"), signal);
      }
      case "remind": {
        if (!rest) throw new Error('用法：/jobs remind {"delayMs":60000,"message":"提醒内容"}');
        return this.remind(parseJson(rest, "remind 参数"));
      }
      default:
        return USAGE;
    }
  }

  private workflowText(mark:WorkflowMark){
    const state=mark.done===mark.total ? "已完成" : mark.state==="unknown"?"步骤结果未确认，禁止重放":
      `可从第 ${mark.done+1} 步重新确认`;
    return `工作流 ${mark.id} | ${mark.done}/${mark.total} 步退出码为 0 | ${state}`;
  }

  private listText(): string {
    const jobs = [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
    const lines = [`手动任务数: ${jobs.length}；正在占用并发名额: ${this.slotsUsed()} / ${MAX_CONCURRENT}（仅本实例手动 /jobs 创建的命令，不含 Gemini 原生任务）`];
    for (const job of jobs) {
      lines.push(`- ${job.id} | ${job.settled ? (job.task.status === "succeeded" ? "已成功" : "已失败/已停止") : "运行中"} | stoppable=${job.task.stoppable} | ${cleanOneLine(job.task.description, 80)} | 限时 ${job.spec.timeoutMs}ms | ${this.reasonText(job)}`);
    }
    for (const reminder of this.reminders.values()) {
      lines.push(`- ${reminder.id} | 一次性提醒（未到期，剩余约 ${Math.max(0, reminder.dueAt - Date.now())} ms）| ${cleanOneLine(reminder.message, 80)}`);
    }
    const history=activities(this.options.scope).filter(e=>ID_RE.test(e.id)&&!this.jobs.has(e.id));
    lines.push(...history.map(activityText));
    const plans=workflows(this.options.scope);
    lines.push(...plans.map(mark=>this.workflowText(mark)));
    if (!plans.length && !history.length && jobs.length === 0 && this.reminders.size === 0) lines.push("（暂无任务）");
    return lines.join("\n");
  }

  private slotsUsed(): number {
    let n = 0;
    for (const job of this.jobs.values()) if (job.reserved && !job.settled) n++;
    return n;
  }

  private async claim(signal:AbortSignal) {
    if (!this.options.reserve) return ()=>{};
    // Never queue behind our own interactive job: its next turn may need to supply input.
    const release=await this.options.reserve(this.root,AbortSignal.any([signal,AbortSignal.timeout(250)]));
    if(signal.aborted || this.disposed) {release?.();this.assertOpen(signal)}
    const ctx=this.options.scope;
    if (ctx && (ctx.host.config?.localJobs!==true || ctx.hostInfo?.isRemote || ctx.approvesAll || ctx.workspace?.approvesAll ||
        ctx.settings?.mode==="plan" || ctx.permissionMode==="plan" || Array.isArray(ctx.workspace?.tools))) {
      release?.();
      throw Error("后台任务授权已经变更，未启动。");
    }
    return release;
  }

  private async startOne(spec: JobSpec, signal: AbortSignal): Promise<string> {
    this.assertOpen(signal);
    if (this.slotsUsed() >= MAX_CONCURRENT) {
      return `未启动：并发上限 ${MAX_CONCURRENT} 已满，请先用 /jobs status 查看或用 /jobs stop <id> 结束已有任务。`;
    }
    const approved = await this.askApproval(`运行本机后台命令：${cleanOneLine(spec.argv[0]!, 60)}`, this.formatSpec(spec), signal);
    this.assertOpen(signal);
    if (!approved) return "未启动：用户未批准或已取消该命令，未创建任何进程。";
    const release=await this.claim(signal);
    if(!release)return "项目正被其他任务占用，未启动命令。";
    let job: Job;
    try {
      this.assertOpen(signal);
      if (this.slotsUsed() >= MAX_CONCURRENT) {
        release();
        return `未启动：批准后并发名额已被占满（上限 ${MAX_CONCURRENT}），未创建任何进程。`;
      }
      if (realpathSync(spec.cwd) !== spec.cwd) throw new Error("目录在审批期间发生变化，已拒绝执行。");
      job = this.newRecord(spec);
    } catch(error){release();throw error}
    void job.done.then(release);
    await this.launch(job, signal, false);
    if (!job.spawned) {
      return `启动未完成：未获得可校验的运行句柄。\n${this.statusText(job)}`;
    }
    const quickNote = job.settled ? "\n注意：进程在返回前已结束，未声称其成功，实际结果见下方退出码。" : "";
    return `已启动手动后台命令（已通过 spawn 事件核实本机进程句柄 pid=${job.pid}，pgid=${job.pgid}）。${quickNote}\n任务 id：${job.id}\n用 /jobs status ${job.id} 查看状态与输出，/jobs input ${job.id} <文本> 写标准输入，/jobs stop ${job.id} 停止。\n${this.statusText(job)}`;
  }

  private async runWorkflow(raw: unknown, signal: AbortSignal): Promise<string> {
    this.assertOpen(signal);
    let name = "手动工作流";
    let rawSteps: unknown;
    let totalTimeout = 10 * 60_000;
    if (Array.isArray(raw)) {
      rawSteps = raw;
    } else if (isPlainObject(raw)) {
      if (typeof raw.name === "string" && raw.name.trim()) name = cleanOneLine(raw.name, 80);
      rawSteps = raw.steps;
      totalTimeout = boundedTimeout(raw.timeoutMs, totalTimeout);
    } else {
      throw new Error("workflow 参数必须是步骤 JSON 数组或 {name, steps, timeoutMs} 对象。");
    }
    if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > MAX_WORKFLOW_STEPS) {
      throw new Error(`workflow 必须包含 1-${MAX_WORKFLOW_STEPS} 个步骤。`);
    }
    const specs: JobSpec[] = [];
    for (let i = 0; i < rawSteps.length; i++) {
      const entry = rawSteps[i];
      if (Array.isArray(entry)) specs.push(this.parseSpec(entry, DEFAULT_TIMEOUT));
      else if (isPlainObject(entry)) specs.push(this.parseSpec(entry, DEFAULT_TIMEOUT));
      else throw new Error(`第 ${i + 1} 步格式无效，必须是 argv 数组或 {title, argv, cwd, timeoutMs} 对象。`);
    }
    const stepLines = specs.map((spec, i) => `步骤 ${i + 1}：${spec.label} | cwd=${spec.cwd} | timeoutMs=${spec.timeoutMs} | argv=${JSON.stringify(spec.argv)}`);
    const scope=this.options.scope;
    const plan=createHash("sha256").update(JSON.stringify([name,totalTimeout,specs])).digest("hex");
    const resume=isPlainObject(raw)&&Object.hasOwn(raw,"resume");
    const runId=resume ? raw.resume : shortId();
    if(typeof runId!=="string" || !ID_RE.test(runId)) throw Error("工作流断点编号无效。");
    let mark:WorkflowMark|undefined;
    if(resume){
      mark=workflows(scope,runId)[0];
      if(!mark || mark.plan!==plan || mark.total!==specs.length)throw Error("工作流断点不属于当前会话或计划已变化。");
      if(mark.state==="unknown") throw Error("上一步结果未确认，不能重放，请先检查原任务。");
      if(mark.done===mark.total) throw Error("工作流已完成，未重复执行。");
    }else if(scope?.sessionId && scope.persist!==false && scope.host.pluginDataDir){
      mark={id:runId,plan,total:specs.length,done:0,state:"ready",rev:0};
    }
    const approved = await this.askApproval(
      `${resume?"续接":"运行"}本机工作流（${specs.length} 步，串行执行，失败即停）`,
      [
        `工作流：${name}`,
        `工作区根目录：${this.root}`,
        ...(resume?[`不重新运行前 ${mark!.done} 步。从第 ${mark!.done+1} 步开始。失败步骤可能已有副作用，请核实磁盘状态后再同意。`]:[]),
        `总时间预算：${totalTimeout} ms`,
        ...stepLines,
        "权限说明：各步骤以独立进程组运行，不经过 shell，最小环境变量（不含密钥），每步限时并限长保留尾部输出；某步非零退出、超时或被停止即中止后续步骤。前一步输出仅作数据展示，绝不会拼成下一步命令。",
      ].join("\n"),
      signal,
    );
    this.assertOpen(signal);
    if (!approved) return `未启动工作流「${name}」：用户未批准或已取消，0 个步骤被执行。`;

    const release=await this.claim(signal);
    if(!release)return "项目正被其他任务占用，未启动工作流。";
    try {return await this.executeWorkflow(specs,totalTimeout,stepLines,name,signal,runId,mark)}
    finally {release()}
  }

  private async executeWorkflow(specs:JobSpec[],totalTimeout:number,stepLines:string[],name:string,signal:AbortSignal,runId:string,mark?:WorkflowMark){
    const deadline = Date.now() + totalTimeout;
    const summary: string[] = [
      `工作流「${name}」（${runId}）步骤与权限清单：`,
      ...stepLines,
      "",
      "执行记录：",
    ];
    if(mark?.rev)summary.push("断点续接，跳过已确认退出码为 0 的前 "+mark.done+" 步。");
    for (let i = mark?.done??0; i < specs.length; i++) {
      const spec = specs[i]!;
      this.assertOpen(signal);
      if (realpathSync(spec.cwd) !== spec.cwd) throw new Error(`第 ${i + 1} 步目录发生变化，工作流中止。`);
      if (this.slotsUsed() >= MAX_CONCURRENT) {
        summary.push(`\n[第 ${i + 1}/${specs.length} 步] 未执行：并发上限 ${MAX_CONCURRENT} 已被其它手动任务占满，工作流中止，未排队等待或超发。`);
        return summary.join("\n");
      }
      const remaining = deadline - Date.now();
      if (remaining < MIN_TIMEOUT) {
        const last = i === specs.length - 1;
        summary.push(`\n[第 ${i + 1}/${specs.length} 步] 未执行：工作流剩余总时间预算（${Math.max(0, remaining)} ms）不足以安全启动限时命令。`);
        if (!last) {
          summary.push(`\n工作流未全部完成：时间预算耗尽，后续步骤已取消且未执行。`);
          return summary.join("\n");
        }
        summary.push(`\n工作流未全部完成：时间预算耗尽。`);
        return summary.join("\n");
      }
      const stepSpec: JobSpec = { ...spec, timeoutMs: Math.min(spec.timeoutMs, remaining) };
      if(mark){
        mark.state="unknown";
        if(!saveWorkflow(this.options.scope!,mark))throw Error("工作流断点无法更新或已被其他实例接管，未启动下一步。");
      }
      const job = this.newRecord(stepSpec, `工作流「${name}」第 ${i + 1}/${specs.length} 步：${spec.label}`);
      await this.launch(job, signal, true);
      if (!job.settled && job.spawned) await job.done;
      const ok = job.settled && job.reason === "exit" && job.code === 0 && !job.signal;
      if(mark && job.reason==="exit" && job.code!==null && !job.signal){
        mark.state=ok ? "ready":"failed";
        if(ok)mark.done=i+1;
        if(!saveWorkflow(this.options.scope!,mark))throw Error("步骤已运行，但无法记录结果，请核对原任务，不要重发。");
      }
      summary.push([`\n[第 ${i + 1}/${specs.length} 步] ${job.id} · ${spec.label}`, this.statusText(job)].join("\n"));
      if (!ok) {
        summary.push(`\n工作流未全部完成：第 ${i + 1} 步失败（${this.reasonText(job)}），后续 ${specs.length - i - 1} 个步骤已取消且未执行。`);
        return summary.join("\n");
      }
      if (i === specs.length - 1) summary.push(`\n工作流全部 ${specs.length} 个步骤均以退出码 0 完成。`);
    }
    this.publish();
    return summary.join("\n");
  }

  private remind(raw: unknown): string {
    this.assertOpen();
    if (!isPlainObject(raw)) throw new Error('remind 参数必须是 JSON 对象 {"delayMs":毫秒,"message":"内容"}。');
    const delayMs = raw.delayMs ?? raw.afterMs;
    const message = raw.message ?? raw.text;
    if (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs < MIN_REMIND_MS || delayMs > MAX_REMIND_MS) {
      throw new Error(`delayMs 必须是 ${MIN_REMIND_MS}-${MAX_REMIND_MS} 之间的正数毫秒。`);
    }
    if (typeof message !== "string" || !message.trim() || message.length > 2000 || CONTROL_OR_BIDI.test(message.replace(/\n/g, ""))) {
      throw new Error("message 必须是 1-2000 字符的非空文本。");
    }
    if (this.reminders.size >= MAX_REMINDERS) throw new Error(`一次性提醒最多同时保留 ${MAX_REMINDERS} 个。`);

    const id = shortId();
    const now = Date.now();
    const text = message.trim();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const task: KernelTask = {
      id,
      description: `一次性提醒（内存态，非定时日程）：${cleanOneLine(text, 80)}`,
      kind: "other",
      status: "running",
      startedAt: now,
      background: false,
      stoppable: false,
      summary: `${Math.round(delayMs / 1000)} 秒后提醒：${cleanOneLine(text, 120)}`,
    };
    const timer = setTimeout(() => {
      const item = this.reminders.get(id);
      if (!item || this.disposed || item.triggered) return;
      clearTimeout(item.timer);
      this.reminders.delete(id);
      item.triggered = true;
      item.task.status = "succeeded";
      item.task.summary = `到点提醒（一次性，已触发，不会重复）：${cleanOneLine(item.message, 200)}`;
      item.resolveDone();
      this.firedReminders.set(id, item);
      if (this.firedReminders.size > 64) {
        const oldest = this.firedReminders.keys().next().value;
        if (oldest) this.firedReminders.delete(oldest);
      }
      this.publish();
    }, delayMs);
    timer.unref?.();
    this.reminders.set(id, { id, task, timer, message: text, dueAt: now + delayMs, done, resolveDone, triggered: false });
    this.publish();
    return `已设置一次性内存提醒 ${id}：${Math.round(delayMs)} ms 后提醒「${cleanOneLine(text, 100)}」。\n说明：仅保存在当前会话内存中，不写入系统 crontab/launchd，不创建周期或持久日程；到点后触发一次即结束，可用 /jobs wait ${id} 或 /jobs status ${id} 查看。`;
  }
}

function singleToken(text: string, usage: string): string {
  if (!/^\S+$/.test(text)) throw new Error(`用法：/jobs ${usage}`);
  return text;
}

async function waitPromise(donePromise: Promise<void>, isDone: boolean, ms: number, signal: AbortSignal): Promise<void> {
  if (isDone) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(finish, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(abortError(signal));
    };
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
    donePromise.then(finish, finish);
    if (signal.aborted) onAbort();
  });
}
