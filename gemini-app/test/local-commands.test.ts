import {test,expect} from "bun:test";
import {Conversation} from "../src/conversation";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";

const make= (config:any={}, permissionMode="default")=>{
  const root=mkdtempSync(join(tmpdir(),"local-only-"));
  const seen:any[]=[];
  const emit=new Proxy({}, {get:(_,k)=>(...args:any[])=>{seen.push([k,...args])}}) as any;
  const ctx:any={sessionId:randomUUID(),instanceId:randomUUID(),cwd:root,host:{config,pluginDataDir:root},settings:{},permissionMode,emit,sdkServers:["lab"],mcpServers:[]};
  const chat=new Conversation(ctx,{app:{say:(_:string,zh:string)=>zh},store:()=>{throw Error("unexpected model or store access")}} as any);
  const send=(text:string)=>chat.send({id:randomUUID(),text},emit);
  const clean=async()=>{await chat.dispose(); rmSync(root,{recursive:true,force:true});};
  return {chat,seen,ctx,send,clean};
};

test("local commands don't send tools, jobs or arguments to the model, even when disabled",async()=>{
  const f=make();
  try{
    for(const cmd of ["/jobs start [\"id\"]","/fast quick_outline {}","/host-tools call lab secret {}","/colleagues list"])await f.send(cmd);
    expect(JSON.stringify(f.seen)).not.toContain("unexpected model");
    expect(f.seen.filter(r=>r[0]==="interactionRequested")).toBeEmpty();
    expect(f.seen.filter(r=>r[0]==="turnEnded")).toHaveLength(4);
    expect(f.seen.filter(r=>r[0]==="assistantDone").map(r=>r[2]).join(" ")).toContain("未启用");
  }finally{await f.clean()}
});

test("an approved local background job can be queried, but its result never becomes a native task",async()=>{
  const f=make({localJobs:true});
  try{
    const sent=f.send('/jobs start ["/usr/bin/printf","ok"]');
    for(let n=0;n<100&&!f.seen.some(r=>r[0]==="interactionRequested");n++) await Bun.sleep(10);
    const request=f.seen.find(r=>r[0]==="interactionRequested")?.[1];
    expect(request.type).toBe("question");
    f.chat.answer(request.id,{type:"question",picks:[["仅本次允许"]]});
    await sent;
    await Bun.sleep(100);
    await f.send("/jobs list");
    const id=f.seen.flatMap(r=>r[0]==="tasks"?r[1]:[])[0]?.id;
    expect(id).toBeTruthy();
    await f.send("/jobs status "+id);
    expect(f.seen.filter(r=>r[0]==="assistantDone").at(-1)?.[2]).toContain("ok");
    expect(JSON.stringify(f.seen)).not.toContain("unexpected model");
  }finally{await f.clean()}
});

test("redelivery of a local tool turn cannot prompt for or execute a second action",async()=>{
  const f=make({localJobs:true});
  const turn={id:randomUUID(),text:'/jobs start ["/usr/bin/printf","once"]'};
  try{
    for(const allow of [true,false]){
      const sent=f.chat.send(turn,f.ctx.emit);
      await Bun.sleep(40);
      const req=f.seen.filter(r=>r[0]==="interactionRequested").at(-1)?.[1];
      if(req)f.chat.answer(req.id,{type:"question",picks:[[allow?"仅本次允许":"取消"]]});
      await sent;
      if (allow) await f.send("/jobs list");
    }
    expect(f.seen.filter(r=>r[0]==="interactionRequested")).toHaveLength(1);
    expect(f.seen.some(r=>r[0]==="notice"&&r[3].includes("未重复"))).toBe(true);
  } finally {await f.clean()}
});

test("revoking jobs while its question is open invalidates approval and a replay",async()=>{
  const f=make({localJobs:true});
  try {
    const sent=f.send('/jobs start ["/usr/bin/printf","ok"]');
    for(let i=0;i<100&&!f.seen.some(r=>r[0]==="interactionRequested");i++)await Bun.sleep(5);
    const id=f.seen.find(r=>r[0]==="interactionRequested")[1].id;
    f.ctx.host.config.localJobs=false;
    f.chat.answer(id,{type:"question",picks:[["仅本次允许"]]});
    await sent;
    f.ctx.host.config.localJobs=true;
    f.chat.answer(id,{type:"question",picks:[["仅本次允许"]]});
    expect(f.seen.filter(r=>r[0]==="tasks"&&r[1].length)).toBeEmpty();
  } finally {await f.clean()}
});

test("plan mode blocks both local jobs and the host bridge before asking",async()=>{
  const f=make({localJobs:true,hostTools:true},"plan");
  try{
    await f.send("/host-tools call lab challenge {}");
    await f.send("/jobs start [\"id\"]");
    expect(f.seen.filter(r=>r[0]==="interactionRequested")).toBeEmpty();
    expect(f.seen.filter(r=>r[0]==="turnEnded"&&r[2].interrupted)).toHaveLength(2);
  }finally{await f.clean()}
});
