import type { ApprovalPreview, KernelSessionContext } from "@baocode/kernel-sdk";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { stretch, type Changes } from "./changes";
import { checkedRun, type Patch, type TestResult } from "./loop";

function unchanged(root: string, file: Patch) {
  const unsafe = /^[.~-]|[\x00-\x1f\\:]|[\u202a-\u202e\u2066-\u2069]|^(?:node_modules|credentials|secrets?|id_(?:rsa|ed25519))(?:[._-]|$)|\.(pem|key|p12|pfx|kdbx)$/i;
  if (file.path.split("/").some(part => !part || unsafe.test(part))) return false;
  const path = resolve(root, file.path);
  if (realpathSync(dirname(path)) !== dirname(path)) return false;
  const stat = lstatSync(path);
  return stat.isFile() && stat.nlink === 1 && stat.size <= 48_000 && readFileSync(path, "utf8") === file.after;
}

function testProject(args: string[], cwd: string, signal: AbortSignal): Promise<TestResult> {
  return new Promise(resolve => {
    execFile(args[0]!, args.slice(1), {
      cwd, signal, timeout: 120_000, maxBuffer: 128_000, encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG, TMPDIR: process.env.TMPDIR },
    }, (error, stdout, stderr) => resolve({
      exitCode: !error ? 0 : typeof error.code === "number" ? error.code : null,
      signal: error?.signal, output: (stdout + stderr).slice(-2000),
    }));
  });
}

/** Only named text edits from this task are eligible. Never upload a workspace scan. */
export class TaskReview {
  private readonly files = new Map<string, Patch>();
  private incomplete = false;
  private repairing = false;
  private pending?: { id: string; finish: (allow: boolean) => void };
  constructor(private ctx: KernelSessionContext, private signal: AbortSignal, changes: Changes) {
    changes.onChange = (file,before,after,named) => {
      const name = relative(ctx.cwd!,file);
      const first = this.files.get(name);
      if (!named || (this.repairing && !first) || before === undefined || after === undefined || after.length > 48000 || before.length > 48000 ||
          first && first.after !== before || this.files.size >= 50 && !first) {
        this.incomplete = true;
        return;
      }
      this.files.set(name, { path:name, before:first?.before ?? before, after });
    };
  }

  get changed() { return this.incomplete || this.files.size > 0; }

  answer(id: string, allow: boolean) {
    if (id !== this.pending?.id) return false;
    this.pending.finish(allow);
    return true;
  }

  private ask(title: string, preview: ApprovalPreview) {
    const { signal, ctx: { emit } } = this;
    signal.throwIfAborted();
    return new Promise<boolean>(resolve => {
      const id = randomUUID();
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, 300_000);
      const finish = (allow: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        this.pending = undefined;
        emit.interactionResolved(id);
        resolve(allow && !signal.aborted);
      };
      this.pending = { id, finish };
      signal.addEventListener("abort", cancel, { once:true });
      emit.interactionRequested({ id, type:"approval", toolName:"L3", title, preview });
    });
  }

  private permits(tool: string) {
    const tools = this.ctx.workspace?.tools;
    return !tools || tools.includes(tool);
  }

  current() {
    try {
      const root = realpathSync(this.ctx.cwd!);
      return !this.incomplete && [...this.files.values()].every(file => unchanged(root, file));
    } catch { return false; }
  }

  async snapshot(): Promise<Patch[]> {
    if (!this.permits("Read") || !this.current()) return [];
    const out: Patch[]=[];
    for (const file of this.files.values()) {
      if(file.before===file.after) continue;
      const patch = {path:file.path, ...stretch(file.before,file.after)};
      const lines = (text:string,type:"removed"|"added") => text.split("\n").map((text,i)=>({type,lineNumber:i+1,text}));
      if (!await this.ask("将改动片段交给独立的 Gemini 任务审阅",{
        type:"diff",path:resolve(this.ctx.cwd!,file.path),
        lines:[...lines(patch.before,"removed"),...lines(patch.after,"added")],
      })) return [];
      out.push(patch);
    }
    return out;
  }

  testRunner() {
    const preset=this.ctx.host.config?.testArgv;
    if (!this.permits("Bash") || typeof preset !== "string" || !preset.trim()) return;
    let args: string[];
    try {
      args = JSON.parse(preset);
      if (!Array.isArray(args) || !args.every(v => typeof v === "string" && !/[\x00-\x1f]/.test(v)) || !args[0]?.trim()) throw Error();
    } catch { throw new Error("L3 测试命令需要非空字符串数组。"); }
    return async () => {
      if (!await this.ask("在项目中运行预设测试，失败摘要会发给主会话",{
        type:"command",command:JSON.stringify(args),description:this.ctx.cwd,
      }) || !this.current()) throw new Error("测试未获准或文件已变更");
      return checkedRun(this.ctx.cwd!, () => testProject(args,this.ctx.cwd!,this.signal));
    };
  }

  async approveRepair(note: string) {
    const details = JSON.stringify({ files: [...this.files.keys()], diagnostics: JSON.parse(note) });
    this.repairing = this.permits("Edit") && await this.ask("交回 Gemini 原任务核实并尝试一次修复",{
      type:"text", text:details,
    }) && this.current();
    return this.repairing ? details : null;
  }
}
