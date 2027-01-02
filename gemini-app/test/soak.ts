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

const threads = 6, turns = 100, interval = 10;
const root = mkdtempSync(join(tmpdir(),"neon-soak-"));
const fixture = new FakeGemini(), store = new Store(fixture.path,fixture.key);
const owners = new Map<string,string>(), delivered = new Set<string>();
let selected = "", summaries = 0, replays = 0;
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
      reply = checkpoint(owner);
      summaries++;
    } else {
      const [tag,round] = text.split("\n")[0]!.split(" ");
      assert(tag && round);
      if (owner) assert.equal(owner,tag,"cross-session delivery");
      else {
        owners.set(chat,tag);
        if (Number(round)>1) assert(text.includes("[5] "+tag),"missing handoff marker");
      }
      const key=tag+"-"+round;
      assert(!delivered.has(key),"duplicate operation: "+key);
      delivered.add(key);
      reply=key+(Number(round)%interval===0 ? "长".repeat(256000) : "");
    }
    fixture.add(chat,true,[[3,text]]);
    setTimeout(()=>fixture.add(chat,false,[[3,reply],[32,2],[47,"Neon"]]),10);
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
  assert.equal(await run(crypto.randomUUID(),"/context "+Math.floor((turns-1)/interval)), checkpoint(owner));
}

try {
  const results=await Promise.allSettled(Array.from({length:threads},exercise));
  for(const result of results)if(result.status==="rejected")throw result.reason;
  assert.equal(delivered.size,threads*turns);
  assert.equal(summaries,threads*Math.floor((turns-1)/interval));
  assert.equal(owners.size,summaries+threads);
  console.log({threads,turns:delivered.size,summaries,filteredReplays:replays,elapsedMs:Math.round(performance.now()-start)});
}finally{
  store.close();
  rmSync(root,{recursive:true,force:true});
  rmSync(dirname(fixture.path),{recursive:true,force:true});
}
