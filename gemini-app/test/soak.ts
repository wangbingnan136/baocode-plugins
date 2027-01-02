// bun test/soak.ts — isolated SQLite + real dispatcher and window lock, no Gemini process or account.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { Conversation } from "../src/conversation";
import { Store } from "../src/store";
import { withWindow } from "../src/window-lock";
import { summaryRequest } from "../src/handoff";
import { checkpoint } from "./checkpoint";
import { FakeGemini } from "./fake_gemini";

const long = process.argv.includes("--long");
const threads = long?10:6, turns = long?1000:100, interval = long?50:10;
const root = mkdtempSync(join(tmpdir(),"neon-soak-"));
const fixture = new FakeGemini(), store = new Store(fixture.path,fixture.key);
const faults={busy:0,rewrites:0};
if(long){
  let seed=713;
  const jitter=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)%1000);
  const following=store.following.bind(store);
  let retry=false;
  store.following=row=>{
    if(!retry && jitter()<12) {
      faults.busy++;retry=true;
      throw Object.assign(Error("temporary test lock"),{code:"SQLITE_BUSY"});
    }
    retry=false;
    return following(row);
  };
}
const owners = new Map<string,string>(), delivered = new Set<string>();
let selected = "", summaries = 0, replays = 0, recoveries = 0, split = 0;
const epochs = new Map<string,number>();
function note(tag:string,epoch:number) {
  if (epoch===1) return checkpoint(tag).replace("goal","accept-"+tag).replace("constraints","protect-"+tag);
  // Subsequent summaries progressively drop the goal, prohibitions and last correction.
  const decision = epoch===2 || epoch===6 ? "Correction: "+tag+" policy-"+epoch :
    epoch%2 ? "rename validator-"+epoch : "-";
  return checkpoint(decision).replace("facts","owner-"+tag);
}
const start = performance.now();
const app = {
  say: (_:string, zh:string) => zh,
  exclusive: (work:()=>Promise<unknown>, signal?:AbortSignal) => withWindow(work,30000,signal),
  startTask: async () => {
    selected = "chat-"+owners.size;
    fixture.name(selected,"identical title");
    return false;
  },
  listed: (id:string) => owners.has(id),
  show: async (id:string) => { selected=id; },
  selected: () => selected,
  pickModel: async () => {},
  submit: async (text:string) => {
    const chat = selected;
    let owner = owners.get(chat);
    let reply: string;
    if (text===summaryRequest) {
      assert(owner);
      const epoch = (epochs.get(owner)??0)+1;
      epochs.set(owner,epoch);
      reply = note(owner,epoch);
      summaries++;
    } else {
      const [tag,round] = text.split("\n")[0]!.split(" ");
      assert(tag && round);
      if (owner) assert.equal(owner,tag,"cross-session delivery");
      else {
        owners.set(chat,tag);
        if (Number(round)>1) {
          const epoch=(Number(round)-1)/interval;
          assert(text.includes(note(tag,epoch).replaceAll("\n","\\n")),"missing or wrong handoff");
          assert(text.includes("accept-"+tag)&&text.includes("protect-"+tag),"lost criteria or prohibition");
          if(epoch>=2)assert(text.includes(tag+" policy-"+(epoch>=6?6:2)),"lost latest correction");
          if(epoch>=6)assert(!text.includes("policy-2"),"superseded correction");
          for(const other of epochs.keys()) if(other!==tag)assert(!text.includes(other),"foreign task");
          recoveries++;
        }
      }
      const key=tag+"-"+round;
      assert(!delivered.has(key),"duplicate operation: "+key);
      delivered.add(key);
      reply=key+(Number(round)%interval===0 ? "长".repeat(256000) : "");
    }
    fixture.add(chat,true,[[3,text]]);
    if (text===summaryRequest && epochs.get(owner!)!%2===1) {
      const part=reply.indexOf("[5]");
      fixture.add(chat,false,[[3,reply.slice(0,part)],[31,[[5,[[1,4]]]]],[32,2],[47,"Neon"]]);
      reply=reply.slice(part);
      split++;
    }
    if(long && text!==summaryRequest && (delivered.size*73)%101<8){
      const r=fixture.add(chat,false,[[3,"partial"],[32,1]]);
      faults.rewrites++;
      setTimeout(()=>fixture.change(r,[[3,reply],[32,2],[47,"Neon"]]),10);
    }else setTimeout(()=>fixture.add(chat,false,[[3,reply],[32,2],[47,"Neon"]]),10);
    return "";
  },
};
const shared={app, store:async()=>store, backup:()=>""};

async function exercise() {
  const owner=crypto.randomUUID();
  let first="", id="";
  const run=async (turnId:string,text:string) => {
    let answer="", interrupted=true;
    const emit=new Proxy({
      state(s:any) {if(s.sessionId)id=s.sessionId},
      assistantDone(_:string,t:string){answer=t},
      turnEnded(_:string,info:any){interrupted=info.interrupted},
      notice(_:string,level:string,why:string){if(level==="error")throw Error(why)},
    },{get:(t,k)=>Reflect.get(t,k)??(()=>{})}) as any;
    const c=new Conversation({sessionId:owner,instanceId:crypto.randomUUID(),model:"Neon",
      resume:first?{id:first}:undefined,settings:{},host:{pluginDataDir:root,config:{}},emit} as any,shared as any);
    try {await c.send({id:turnId,text},emit)} finally {await c.dispose()}
    assert(!interrupted);
    assert(id && owners.get(id)===owner);
    first ||= id;
    return answer;
  };
  const delayed: [string,string][]=[];
  for(let n=1;n<=turns;n++){
    const t=crypto.randomUUID(), question=owner+" "+n;
    assert((await run(t,question)).startsWith(owner+"-"+n));
    if(n%7===0){assert.equal(await run(t,question),"");replays++}
    if(n%11===0)delayed.push([t,question]);
  }
  for (const [turnId,text] of delayed) {assert.equal(await run(turnId,text),"");replays++}
  assert.equal(await run(crypto.randomUUID(),"/context "+Math.floor((turns-1)/interval)), note(owner,1));
}

try {
  const results=await Promise.allSettled(Array.from({length:threads},exercise));
  for(const result of results)if(result.status==="rejected")throw result.reason;
  assert.equal(delivered.size,threads*turns);
  assert.equal(summaries,threads*Math.floor((turns-1)/interval));
  assert.equal(owners.size,summaries+threads);
  assert.equal(recoveries,summaries);
  assert.equal(split,threads*Math.ceil((turns-1)/interval/2));
  if(long)assert(faults.busy>0 && faults.rewrites>0);
  console.log({threads,turns:delivered.size,summaries,split,recoveries,faults,filteredReplays:replays,elapsedMs:Math.round(performance.now()-start)});
}finally{
  store.close();
  fixture.close();
  rmSync(root,{recursive:true,force:true});
  rmSync(dirname(fixture.path),{recursive:true,force:true});
}
