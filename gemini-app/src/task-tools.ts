import type { InteractionAnswer, KernelCommand, KernelSessionContext, KernelTask } from "@baocode/kernel-sdk";
import type { Gemini } from "./chat";
import type { Feed } from "./feed";
import { Colleagues, reserveProject } from "./colleagues";
import { Jobs } from "./jobs";
import { hostTools } from "./host-tools";
import { fastEnabled, fastServer } from "./fast-install";
import { runFast } from "./fast";
import { worktrees } from "./worktrees";
import { duel } from "./duel";

export const localCommands: KernelCommand[] = [
  { name:"duel",description:"两个独立 Neon 方案与隐藏用例回放",subcommands:["run","replay"] },
  { name:"worktrees",description:"独立 Git 工作树与合并预检",subcommands:["list","new","check"] },
  { name:"jobs", description:"本机后台命令与工作流",subcommands:["list","start","status","input","stop","wait","workflow","remind"] },
  { name:"colleagues", description:"管理任务模式的同事", subcommands:["list","new","send","stop"] },
  { name:"host-tools", description:"手动选择 DioCode 服务与工具",subcommands:["list","call","resources","read"] },
  { name:"fast", description:"项目批量搜索、读取、检查和编辑",subcommands:["batch_search","read_slices","quick_outline","apply_edits","run_checks"] },
];

export function localRequest(text: string) {
  const match = /^\/(jobs|colleagues|host-tools|fast|worktrees|duel)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match ? { command:match[1]!,input:match[2]?.trim() || "" } : undefined;
}

/** Local actions are reachable from a user turn only, never from a reply or a handoff. */
export class TaskTools {
  readonly colleagues: Colleagues;
  private pending?: {id:string;finish:(yes:boolean)=>void};
  private jobs?: Jobs;
  private workers:KernelTask[]=[];
  private processes:KernelTask[]=[];

  constructor(private ctx: KernelSessionContext, private gemini: Gemini) {
    this.colleagues=new Colleagues(ctx,gemini,tasks=>{this.workers=tasks;this.publish()});
  }

  private publish() {this.ctx.emit.tasks([...this.workers,...this.processes]);}

  get runningJob() {
    return this.processes.find(t=>t.kind==="command" && t.status==="running")?.id;
  }

  private approve = async (title:string,detail:string,signal:AbortSignal) => {
    const ctx=this.ctx;
    if(signal.aborted || this.pending || ctx.approvesAll || ctx.workspace?.approvesAll) return false;
    const {cwd, instanceId, sessionId, accountId} = ctx;
    const {hostTools,localJobs,localWorktrees,blindSuite} = ctx.host.config ?? {};
    const enabled = fastEnabled(ctx.host);
    const id=crypto.randomUUID();
    return new Promise<boolean>(resolve=>{
      const cancel=()=>finish(false);
      const timer=setTimeout(cancel,300000);
      const finish=(ok:boolean)=>{
        if(this.pending?.id!==id)return;
        this.pending=undefined;
        clearTimeout(timer);
        signal.removeEventListener("abort",cancel);
        ctx.emit.interactionResolved(id);
        resolve(ok && !signal.aborted && ctx.cwd===cwd && ctx.instanceId===instanceId &&
          ctx.sessionId===sessionId && ctx.accountId===accountId && !ctx.hostInfo?.isRemote &&
          !ctx.approvesAll && !ctx.workspace?.approvesAll && !Array.isArray(ctx.workspace?.tools) &&
          ctx.permissionMode!=="plan" && ctx.settings.mode!=="plan" && fastEnabled(ctx.host)===enabled &&
          ctx.host.config?.hostTools===hostTools && ctx.host.config?.localJobs===localJobs &&
          ctx.host.config?.localWorktrees===localWorktrees && ctx.host.config?.blindSuite===blindSuite);
      };
      this.pending={id,finish};
      signal.addEventListener("abort",cancel,{once:true});
      // Ask a real question so the host's auto-approval mode cannot run a command.
      ctx.emit.interactionRequested({type:"question",id,title,questions:[{
        prompt:title+"\n"+detail,allowOther:false,allowMultiple:false,
        options:[{label:"取消"},{label:"仅本次允许"}],
      }]});
    });
  };

  answer(id:string, answer:InteractionAnswer) {
    if(this.pending?.id!==id)return false;
    this.pending.finish(answer.type==="question" && !answer.skipped && answer.picks.length===1 &&
      answer.picks[0]?.length===1 && answer.picks[0][0]==="仅本次允许");
    return true;
  }

  async run(req:NonNullable<ReturnType<typeof localRequest>>, feed:Feed, model:string, signal:AbortSignal) {
    const {command,input}=req;
    const {cwd,host,hostInfo,workspace}=this.ctx;
    if(hostInfo?.isRemote || Array.isArray(workspace?.tools) || this.ctx.permissionMode==="plan" || this.ctx.settings.mode==="plan")
      throw Error("当前工作区不允许手动工具。");
    if(command==="duel")return duel(this.ctx,this.gemini,input,model,signal,this.approve);
    if(command==="worktrees"){
      if(host.config?.localWorktrees!==true)return "独立工作树未启用。";
      return worktrees(this.ctx,input,signal,this.approve);
    }
    if(command==="colleagues") {
      if(!input || input==="list") return this.colleagues.list();
      const parsed=/^(new|send|stop)\s+(\S+)(?:\s+([\s\S]+))?$/.exec(input);
      if(!parsed)throw Error("用法：/colleagues new 名字 任务，send 编号 消息，stop 编号");
      const [,action,id,task]=parsed;
      if(action==="stop"&&!task) {
        if (!this.workers.some(t=>t.id===id)) throw Error("本会话没有该运行中的同事任务。");
        await this.colleagues.stop(id!);
        return "已处理停止请求。";
      }
      if(!task || action==="stop") throw Error("请检查同事编号与任务。");
      if(!await this.approve("在独立任务中交给这位同事",JSON.stringify({action,id,cwd,task}),signal))return "未委派。";
      return action==="new"?this.colleagues.create(id!,task,feed,model,signal):this.colleagues.message(id!,task,feed,model,signal);
    }
    if(command==="host-tools"){
      if(host.config?.hostTools!==true)return "手动宿主工具未启用。";
      return hostTools(this.ctx,input,signal,this.approve);
    }
    if(!cwd)throw Error("请先选择本机项目。");
    if(command==="jobs"){
      if(host.config?.localJobs!==true)return "本机后台命令未启用。";
      this.jobs??=new Jobs({root:cwd,scope:this.ctx,reserve:reserveProject,approve:this.approve,
        publish:tasks=>{this.processes=tasks;this.publish()}});
      return this.jobs.run(input,signal);
    }
    if(!fastEnabled(host))return "Gemini 专用 agy-fast 未启用。";
    const parsed=/^(batch_search|read_slices|quick_outline|apply_edits|run_checks)\s+([\s\S]+)$/.exec(input);
    if(!parsed)return "/fast 工具名 JSON对象\n"+localCommands.at(-1)!.subcommands!.join("、");
    const args=JSON.parse(parsed[2]!);
    if(!await this.approve("使用独立 agy-fast 副本（首次需下载并校验）",JSON.stringify({cwd,tool:parsed[1],args}),signal))return "未执行。";
    return runFast(parsed[1]!,args,{root:cwd,signal,server:await fastServer(host,signal),
      beforeEdit:this.ctx.beforeEdit, afterEdit:this.ctx.afterEdit,
      approve:(title,detail)=>this.approve(title,detail,signal)});
  }

  async stop(id:string) {
    if(this.workers.some(t=>t.id===id))return this.colleagues.stop(id);
    if(this.jobs)return this.jobs.stop(id);
    throw Error("当前任务未持有此句柄。");
  }

  async dispose() {
    this.pending?.finish(false);
    await this.jobs?.dispose();
  }
}
