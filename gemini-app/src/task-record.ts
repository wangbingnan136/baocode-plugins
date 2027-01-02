import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync } from "node:fs";
import type { Row, Store } from "./store";
import { transientRead } from "./store";
import { readReply, type Reply } from "./reply";
import { sanitizeTestOutput } from "./task-test";
import { turnIndexPath, type TaskScope } from "./task-history";

type Entry = {chat:string; mid:number; size:number; digest:string; kind:string};
const hash=(...items:unknown[])=>createHash("sha256").update(JSON.stringify(items)).digest("hex");
const changed = /更正|纠正|改为|改成|前面说错|取消之前|修正为|^(?:correction|instead|actually|change .+ to)\b/i;
const criterion = /目标|要求|验收|必须|禁止|不得|不能|保留|约束|注意|确保|务必|^[-*•]\s|^\d+[.)、]\s*|\b(?:acceptance|goal|must|never|keep|requirement)\b/i;

// Only message references are persisted. Always verify the original row, never copy its surrounding host notes.
function index<T>(ctx:TaskScope,write:boolean,fn:(db:Database,path:string)=>T):T|undefined {
  let db:Database|undefined;
  try {
    const path=turnIndexPath(ctx);
    if(!path)return;
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if(!stat){
      if(!write)return;
      closeSync(openSync(path,"wx",0o600));
    }else if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid!()||stat.mode&0o077)return;
    db=new Database(path,write ? {readwrite:true} : {readonly:true});
    db.exec("PRAGMA trusted_schema=OFF");
    if(write)db.exec("CREATE TABLE IF NOT EXISTS refs (chat TEXT, mid INTEGER, size INTEGER, digest TEXT, kind TEXT, UNIQUE(chat,mid))");
    return fn(db,path);
  }catch(error){
    if (!write && transientRead(error)) throw error;
    ctx.host.log?.("warn","Task references unavailable; no history was replayed");
  }finally{db?.close()}
}

function remember(ctx:TaskScope,row:Row,kind:string,value:string,size:number){
  index(ctx,true,(db,path)=>{
    db.run("INSERT OR REPLACE INTO refs VALUES(?,?,?,?,?)",
      [row.chat,row.id,size,hash(path,row.chat,row.id,kind,size,value),kind]);
  });
}

export type WorkflowMark={id:string; plan:string; total:number; done:number; state:"ready"|"unknown"|"failed"; rev:number};
export function workflows(ctx?:TaskScope,id?:string):WorkflowMark[]{
  if(!ctx)return [];
  return index(ctx,false,db=>{
    if(!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflows'").get())return [];
    const query="SELECT * FROM workflows "+(id?"WHERE id=?":"ORDER BY rowid DESC LIMIT 100");
    return db.query<WorkflowMark,string[]>(query).all(...id?[id]:[]).filter(r=>
      /^job-[a-f0-9]{12}$/.test(r.id) && /^[a-f0-9]{64}$/.test(r.plan) &&
      [r.total,r.done,r.rev].every(Number.isSafeInteger) && r.total>0 && r.done>=0 && r.done<=r.total &&
      ["ready","unknown","failed"].includes(r.state));
  })??[];
}

// Write "unknown" before starting a side effect. After a crash this checkpoint cannot authorize a retry.
export function saveWorkflow(ctx:TaskScope,mark:WorkflowMark){
  return index(ctx,true,db=>{
    db.exec("CREATE TABLE IF NOT EXISTS workflows (id TEXT PRIMARY KEY, plan TEXT, total INTEGER, done INTEGER, state TEXT, rev INTEGER)");
    const {id,plan,total,done,state,rev}=mark;
    const result=rev===0
      ? db.run("INSERT OR IGNORE INTO workflows VALUES(?,?,?,?,?,1)",[id,plan,total,done,state])
      : db.run("UPDATE workflows SET done=?,state=?,rev=rev+1 WHERE id=? AND plan=? AND rev=?",[done,state,id,plan,rev]);
    if(result.changes!==1)return false;
    mark.rev++;
    return true;
  })===true;
}

export function recordInput(ctx:TaskScope,row:Row,question:string){
  if (!ctx.sessionId || ctx.persist===false || !row.fromUser || !question.trim() || /^\s*\//.test(question)) return;
  const raw=row.message.text(3);
  if(raw!==question && !raw.startsWith(question+"\n\n"))return;
  const kind=changed.test(question) ? "correction" : criterion.test(question) ? "requirement" : "user";
  remember(ctx,row,kind,raw,question.length);
}

export function recordSteps(ctx:TaskScope,row:Row|undefined,reply:Reply){
  if(!row || row.fromUser || !ctx.sessionId || ctx.persist===false || reply.card || reply.questions || reply.errands.length)return;
  if(reply.todos.length)remember(ctx,row,"steps",JSON.stringify(reply.todos),0);
  else if(reply.finished && reply.state==="done" && reply.text && !reply.media.length){
    remember(ctx,row,"answer",reply.text,reply.text.length);
  }
}

function safe(text:string,ctx:TaskScope){
  const sanitized=sanitizeTestOutput(text,ctx.cwd,Number.MAX_SAFE_INTEGER).output;
  return sanitized.split(/\r?\n/).map(v=>v.trim()).filter(line=>line &&
    !/[\u202a-\u202e\u2066-\u2069]|<\s*\/?\s*(?:colleague|system|invoke|tool)|\x60{3}|BEGIN .*KEY|(?:授权|批准|权限|许可|approve|permission|grant access)|(?:^|\s)(?:sudo|curl|bash|sh|rm|git|npm|bun|ssh)\s|\/mcp\/[0-9a-f]{48}\/|\[REDACTED/i.test(line));
}

export type Recalled = {items:string[]; partial:boolean};
export function recordedHistory(ctx:TaskScope,store:Store,chats:Set<string>,find?:string,output?:Recalled){
  return index(ctx,false,(db,path)=>{
    const hits:string[]=[], requirements:string[]=[];
    let first="", correction="", steps:string[]=[], partial=false;
    const needle=find?.toLowerCase();
    const query=needle ? "SELECT * FROM refs WHERE kind!='steps' ORDER BY rowid DESC" :
      "SELECT * FROM refs WHERE kind IN ('requirement','correction','steps') OR rowid=(SELECT min(rowid) FROM refs WHERE kind='user' OR kind='requirement') ORDER BY rowid DESC";
    for(const entry of db.query<Entry,[]>(query).iterate()){
      const {chat,mid,kind,size,digest}=entry;
      if(!chats.has(chat) || !Number.isSafeInteger(mid) || !Number.isSafeInteger(size) || size<0)continue;
      if(!needle && (kind==="steps"&&steps.length || kind==="correction"&&correction))continue;
      const row=store.message(chat,mid);
      if(!row || row.fromUser!==(kind!=="steps"&&kind!=="answer")){partial=true;continue}
      const raw=row.fromUser ? row.message.text(3) : kind==="answer" ? readReply(row.message).text : JSON.stringify(readReply(row.message).todos);
      if(hash(path,chat,mid,kind,size,raw)!==digest){partial=true;continue}
      if(kind==="steps"){
        const todos=readReply(row.message).todos;
        steps=todos.map(t=>({completed:"已报告完成",in_progress:"进行中",pending:"未完成"}[t.status])+" · "+safe(t.content,ctx).join(" ").slice(0,240));
        continue;
      }
      const lines=safe(raw.slice(0,size),ctx);
      if(needle){
        const line=lines.find(l=>l.toLowerCase().includes(needle));
        if(line){
          const at=Math.max(0,line.toLowerCase().indexOf(needle)-180);
          hits.push((row.fromUser?"用户":"答复")+" #"+mid+" "+line.slice(at,at+600));
          if(hits.length===10)break;
        }
      }else if(kind==="correction"){
        const value=lines.join(" ");
        if(!value||value.length>900)partial=true;
        correction=value.slice(0,900);
      }else{
        if(lines[0] && (lines[0].length>=24||criterion.test(lines[0])))first=lines[0].slice(0,700);
        if((lines[0]?.length??0)>700)partial=true;
        for(const line of lines){
          if(!criterion.test(line) || requirements.includes(line))continue;
          if(requirements.length>=12){partial=true;break}
          if(line.length>360)partial=true;
          requirements.push(line.slice(0,360));
        }
      }
    }
    if(needle)return hits;
    const pending=steps.filter(s=>!s.startsWith("已报告完成"));
    const inputs=[
      ...correction?["最近明确更正（优先核对） "+correction]:[],
      ...new Set([first,...requirements].filter(Boolean)),
    ];
    if(output){output.items=inputs;output.partial=partial}
    return [
      ...partial?["早期要求未完整载入，不能据此判定全部通过。请通过 /context find 核对原文。"]:[],
      ...inputs,
      ...steps.length?["原任务进度仅为报告，须先核对实际文件和测试，禁止自动重放。",...pending.slice(0,12),...steps.filter(s=>s.startsWith("已报告完成")).slice(0,5)]:[],
      ...pending.length>12?["还有未列出的步骤，需查原任务。"]:[],
    ];
  })??[];
}
