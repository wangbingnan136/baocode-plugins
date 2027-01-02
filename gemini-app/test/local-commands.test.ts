import {test,expect} from "bun:test";
import {Conversation} from "../src/conversation";
import {mkdtempSync,readFileSync,readdirSync,rmSync} from "node:fs";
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

test("duel and replay are local, opt-in, and cannot be sent as native prompts or as steering",async()=>{
  const f=make();
  try {
    await f.send("/duel run hidden test");
    await f.send("/duel replay trial-invalid");
    expect(await f.chat.steer({id:"s",text:"/duel run do not send"} as any)).toBe(false);
    expect(f.seen.filter(r=>r[0]==="assistantDone" && r[2].includes("未启用"))).toHaveLength(2);
    expect(JSON.stringify(f.seen)).not.toContain("unexpected model");
    expect(f.seen.filter(r=>r[0]==="interactionRequested")).toBeEmpty();
  }finally{await f.clean()}
});

test("worktrees are opt-in local turns, never native submissions or inherited permissions",async()=>{
  const f=make();
  try {
    await f.send("/worktrees list");
    expect(f.seen.find(r=>r[0]==="assistantDone")?.[2]).toContain("未启用");
    f.ctx.host.config.localWorktrees=true;
    await f.send("/worktrees new isolated");
    expect(f.seen.some(r=>r[0]==="notice"&&r[3].includes("Git"))).toBe(true);
    expect(JSON.stringify(f.seen)).not.toContain("unexpected model");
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

test("after reopening, only the owner can read the historical exit and never the command, input or output",async()=>{
  const f=make({localJobs:true});
  const reopened=(extra={})=>new Conversation({...f.ctx,...extra,instanceId:randomUUID()},
    {app:{say:(_:string,zh:string)=>zh},store:()=>{throw Error("unexpected store")}} as any);
  const ask=async(chat:Conversation,text:string)=>{
    const from=f.seen.length;
    await chat.send({id:randomUUID(),text},f.ctx.emit);
    return f.seen.slice(from).find(r=>r[0]==="assistantDone")?.[2] || "";
  };
  try{
    const sent=f.send('/jobs start ["/usr/bin/printf","private-marker"]');
    while(!f.seen.some(r=>r[0]==="interactionRequested"))await Bun.sleep(5);
    f.chat.answer(f.seen.find(r=>r[0]==="interactionRequested")[1].id,{type:"question",picks:[["仅本次允许"]]});
    await sent;
    const id=f.seen.flatMap(r=>r[0]==="tasks"?r[1]:[])[0].id;
    await f.send("/jobs wait "+id+" 1500");
    await f.chat.dispose();
    const resumed=reopened();
    expect(await ask(resumed,"/jobs list")).toContain(id);
    const status=await ask(resumed,"/jobs status "+id);
    expect(status).toContain("退出码 0");
    expect(status).toContain("历史");
    expect(status).not.toContain("private-marker");
    for(const other of [{persist:false},{accountId:"else"},{sessionId:"other"}])
      expect(await ask(reopened(other),"/jobs list")).not.toContain(id);
    for(const file of readdirSync(f.ctx.cwd,{recursive:true,withFileTypes:true})){
      if(file.isFile())expect(readFileSync(join(file.parentPath,file.name),"utf8")).not.toContain("private-marker");
    }
    expect(await ask(resumed,"/jobs stop "+id)).toBe("");
    await resumed.dispose();
  }finally{await f.clean()}
});

test("mixed case stdin needs its own approval and a second session cannot launch into an occupied root",async()=>{
  const f=make({localJobs:true});
  const answer=async(chat:Conversation,p:Promise<void>,allow:boolean)=>{
    for(let i=0;i<100;i++){
      const req=f.seen.find(r=>r[0]==="interactionRequested"&&!f.seen.some(s=>s[0]==="interactionResolved"&&s[1]===r[1].id));
      if(req){chat.answer(req[1].id,{type:"question",picks:[[allow?"仅本次允许":"取消"]]});break}
      await Bun.sleep(5);
    }
    await p;
  };
  try{
    await answer(f.chat,f.send('/jobs start ["/bin/cat"]'),true);
    const id=f.seen.flatMap(r=>r[0]==="tasks"?r[1]:[])[0].id;
    const next=new Conversation({...f.ctx,sessionId:randomUUID(),instanceId:randomUUID()},
      {app:{say:(_:string,zh:string)=>zh}} as any);
    const pending=next.send({id:randomUUID(),text:'/jobs start ["/usr/bin/printf","other"]'},f.ctx.emit);
    await answer(next,pending,true);
    expect(f.seen.filter(r=>r[0]==="assistantDone").at(-1)?.[2]).toContain("占用");
    await next.dispose();
    const follow=f.send("do not wait forever behind cat");
    const ended=await Promise.race([follow.then(()=>true),Bun.sleep(500).then(()=>false)]);
    if (!ended) await f.chat.stopTask(id);
    await follow;
    expect(ended).toBe(true);
    expect(f.seen.some(r=>r[0]==="notice"&&r[3].includes("/jobs input"))).toBe(true);
    const before=f.seen.filter(r=>r[0]==="interactionRequested").length;
    await answer(f.chat,f.send("/jobs InPuT "+id+" blocked"),false);
    expect(f.seen.filter(r=>r[0]==="interactionRequested")).toHaveLength(before+1);
    await f.send("/jobs status "+id);
    expect(f.seen.filter(r=>r[0]==="assistantDone").at(-1)?.[2]).not.toContain("blocked");
    await f.send("/jobs stop "+id);
    expect(f.seen.some(r=>r[0]==="notice"&&r[3].includes("unexpected"))).toBe(false);
  }finally{await f.clean()}
});

test("a workflow with another session in the same project cannot start and releases its lock on failure",async()=>{
  const f=make({localJobs:true});
  const {reserveProject}=await import("../src/colleagues");
  const signal=new AbortController().signal;
  const start=async()=>{
    const count=f.seen.length;
    const p=f.send('/jobs workflow {"steps":[["/usr/bin/false"]]}');
    for(let n=0;n<100;n++){
      const q=f.seen.slice(count).find(r=>r[0]==="interactionRequested");
      if(q){f.chat.answer(q[1].id,{type:"question",picks:[["仅本次允许"]]});break}
      await Bun.sleep(5);
    }
    await p;
    return f.seen.slice(count).find(r=>r[0]==="assistantDone")?.[2];
  };
  try{
    const release=await reserveProject(f.ctx.cwd,signal);
    try {expect(await start()).toContain("占用")}finally{release?.()}
    expect(await start()).toContain("未全部完成");
    const again=await reserveProject(f.ctx.cwd,AbortSignal.timeout(600));
    expect(again).toBeDefined();
    again?.();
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
