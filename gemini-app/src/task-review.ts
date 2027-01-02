import type { ApprovalPreview, KernelSessionContext } from "@baocode/kernel-sdk";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { MAX_BYTES, stretch, type Changes } from "./changes";
import { checkedRun, projectRevision, reviewParts, type Patch, type TestResult } from "./loop";
import {
  approvalForTest,
  detectTestPlan,
  parseTestPreset,
  runTestPlan,
  TEST_TIMEOUT_MS,
  withProjectTestLock,
  type TestPlan,
} from "./task-test";

function unchanged(root: string, file: Patch) {
  const unsafe = /^[.~-]|[\x00-\x1f\\:]|[\u202a-\u202e\u2066-\u2069]|^(?:node_modules|credentials|secrets?|id_(?:rsa|ed25519))(?:[._-]|$)|\.(pem|key|p12|pfx|kdbx)$/i;
  if (file.path.split("/").some(part => !part || unsafe.test(part))) return false;
  const path = resolve(root, file.path);
  if (realpathSync(dirname(path)) !== dirname(path)) return false;
  const stat = lstatSync(path);
  return stat.isFile() && stat.nlink === 1 && stat.size <= MAX_BYTES && readFileSync(path, "utf8") === file.after;
}

/** Only named text edits from this task are eligible. Never upload a workspace scan. */
export class TaskReview {
  private readonly files = new Map<string, Patch>();
  private incomplete = false;
  private repair?: { allowed:Set<string>; outside:string; revision:string };
  private pending?: { id: string; finish: (allow: boolean) => void };
  private approvals: Promise<void> = Promise.resolve();
  constructor(
    private ctx: KernelSessionContext,
    private signal: AbortSignal,
    private changes: Changes,
    private readonly timeoutMs = TEST_TIMEOUT_MS,
  ) {
    changes.audited = true;
    const previous = changes.onChange;
    changes.onChange = (file, before, after, named) => {
      previous?.(file, before, after, named);
      const name = relative(ctx.cwd!,file);
      const first = this.files.get(name);
      if (!named || (this.repair && !this.repair.allowed.has(name)) || before === undefined || after === undefined ||
          Buffer.byteLength(after)>MAX_BYTES || Buffer.byteLength(before)>MAX_BYTES ||
          first && first.after !== before) {
        this.incomplete = true;
        return;
      }
      this.files.set(name, { path:name, before:first?.before ?? before, after });
    };
  }

  get changed() { return this.changes.partial || this.incomplete || this.files.size > 0; }

  answer(id: string, allow: boolean) {
    if (id !== this.pending?.id) return false;
    this.pending.finish(allow);
    return true;
  }

  private ask(title: string, preview: ApprovalPreview) {
    const wait = this.approvals.then(() => this.askNow(title, preview));
    this.approvals = wait.then(() => {}, () => {});
    return wait;
  }

  private askNow(title: string, preview: ApprovalPreview) {
    const { signal, ctx: { emit } } = this;
    signal.throwIfAborted();
    return new Promise<boolean>(resolvePromise => {
      const id = randomUUID();
      let done = false;
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, 300_000);
      const finish = (allow: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        if (this.pending?.id === id) this.pending = undefined;
        emit.interactionResolved(id);
        resolvePromise(allow && !signal.aborted);
      };
      this.pending = { id, finish };
      signal.addEventListener("abort", cancel, { once:true });
      emit.interactionRequested({ id, type:"approval", toolName:"L3", title, preview });
      if (signal.aborted) cancel();
    });
  }

  private permits(tool: string) {
    const tools = this.ctx.workspace?.tools;
    return !tools || tools.includes(tool);
  }

  current() {
    try {
      const root = realpathSync(this.ctx.cwd!);
      return !this.changes.partial && !this.incomplete && [...this.files.values()].every(file => unchanged(root, file)) &&
        (!this.repair || this.repair.outside === projectRevision(this.ctx.cwd!,this.repair.allowed));
    } catch { return false; }
  }

  private changedFiles() {
    return [...this.files.values()].filter(file => file.before !== file.after).map(file => file.path);
  }

  async approveRequirements(inputs:string[]){
    if(!inputs.length)return true;
    return this.permits("Read") && this.current() &&
      await this.ask("向本轮独立审阅者提供已核验的早期要求", {type:"text",text:inputs.join("\n")}) &&
      this.permits("Read") && this.current();
  }

  async snapshot(): Promise<Patch[]> {
    if (!this.permits("Read") || !this.current()) return [];
    const root = realpathSync(this.ctx.cwd!);
    const valid = (file: Patch) => {
      try {
        return !this.incomplete && !this.changes.partial && this.permits("Read") && unchanged(root, file);
      } catch { return false; }
    };
    const out: Patch[]=[];
    for (const file of this.files.values()) {
      if(file.before===file.after) continue;
      if (!valid(file)) return [];
      const patch = {path:file.path, ...stretch(file.before,file.after)};
      const lines = (text:string,type:"removed"|"added") => text.split("\n").map((text,i)=>({type,lineNumber:i+1,text}));
      const before=reviewParts(patch.before), after=reviewParts(patch.after);
      const count=Math.max(before.length,after.length);
      for(let part=0;part<count;part++){
        const label=count===1 ? "" : ` · 第 ${part+1}/${count} 段`;
        if (!await this.ask("将改动片段交给独立的 Gemini 任务审阅（超长时分段发送）"+label,{
          type:"diff",path:resolve(this.ctx.cwd!,file.path),
          lines:[...lines(before[part]??"","removed"),...lines(after[part]??"","added")],
        })) return [];
        if (!valid(file)) return [];
      }
      out.push(patch);
    }
    return this.permits("Read") && this.current() ? out : [];
  }

  testRunner() {
    if (!this.permits("Bash") || this.ctx.permissionMode === "plan" || this.ctx.settings?.mode === "plan" || !this.ctx.cwd) return;
    const preset = parseTestPreset(this.ctx.host.config?.testArgv);
    if (!this.current()) return;
    const initial = detectTestPlan(this.ctx.cwd, this.changedFiles(), preset, this.timeoutMs);
    if (!initial) return;
    const withPlan = (plan: TestPlan, result: TestResult): TestResult => ({
      ...result,
      source: plan.source,
      files: plan.files,
      argv: plan.argv,
      cwd: plan.cwd,
      timeoutMs: plan.timeoutMs,
    });
    return async (): Promise<TestResult> => {
      this.signal.throwIfAborted();
      if (!this.current()) {
        return withPlan(initial, { status: "stale", exitCode: null, output: "文件在测试前发生变化。", dirty: true });
      }
      const plan = detectTestPlan(this.ctx.cwd!, this.changedFiles(), preset, this.timeoutMs);
      if (!plan) {
        return withPlan(initial, { status: "not_run", exitCode: null, output: "未检测到与本轮改动明确相关的可验证测试，未运行测试。" });
      }
      return withProjectTestLock(plan.cwd, this.signal, async () => {
        const revision = projectRevision(plan.cwd);
        if (!revision || !this.current()) {
          return withPlan(plan, { status:"stale",exitCode:null,output:"无法核验待执行的项目版本。",dirty:true });
        }
        const view = approvalForTest(plan);
        const approved = await this.ask(view.title, { type: "command", command: view.command, description: view.description });
        this.signal.throwIfAborted();
        if (!approved) {
          return withPlan(plan, {status:"denied",exitCode:null,output:"测试未获批准，未运行。"});
        }
        if (!this.current() || projectRevision(plan.cwd) !== revision ||
            this.ctx.permissionMode === "plan" || this.ctx.settings?.mode === "plan" || !this.permits("Bash")) {
          return withPlan(plan, { status: "stale", exitCode: null, output: "文件在执行前发生变化。", dirty: true });
        }
        try {
          const raw = await checkedRun(plan.cwd, () => runTestPlan(plan, this.signal), revision);
          const dirty = raw.dirty === true || !this.current();
          const status = raw.aborted ? "cancelled" : raw.timedOut ? "timeout" : dirty ? "stale" : raw.status;
          return withPlan(plan, { ...raw, dirty, status });
        } catch (error) {
          return withPlan(plan, {
            status: "error",
            exitCode: null,
            output: error instanceof Error ? error.message : String(error),
            dirty: true,
          });
        }
      });
    };
  }

  private canRepair() {
    return this.ctx.permissionMode !== "plan" && this.ctx.settings?.mode !== "plan" &&
      this.permits("Edit") && this.current();
  }

  async approveRepair(note: string, revision = projectRevision(this.ctx.cwd!)) {
    if (!revision || !this.canRepair()) return null;
    const files = this.changedFiles();
    const details = JSON.stringify({files,diagnostics:JSON.parse(note)});
    if (!await this.ask("交回 Gemini 原任务核实并尝试一次修复",{
      type:"text", text:details,
    }) || !this.canRepair()) return null;
    const allowed = new Set(files);
    const outside = projectRevision(this.ctx.cwd!,allowed);
    if (!outside || revision !== projectRevision(this.ctx.cwd!)) return null;
    this.repair = {allowed,outside,revision};
    return details;
  }

  checkRepairSubmission() {
    if (!this.repair || !this.canRepair() || projectRevision(this.ctx.cwd!) !== this.repair.revision) {
      throw Error("修复授权或项目版本已变化，未提交修复。");
    }
  }
}
