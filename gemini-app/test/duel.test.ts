import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duel } from "../src/duel";
import { scoreCopies } from "../src/duel-runner";
import { FakeGemini } from "./fake_gemini";
import { Store } from "../src/store";
import { TaskReviewer } from "../src/reviewer";
import { Conversation } from "../src/conversation";

const macTest=test.skipIf(process.platform!=="darwin");
const temps:string[]=[];
afterEach(()=>{ for (const d of temps.splice(0)) rmSync(d,{recursive:true,force:true}) });
const fix=(after="Math.abs(n)",path="lib.cjs")=>JSON.stringify({edits:[{path,before:"return n;",after:"return "+after+";"}]});
const run="run Return the absolute value of the input";
function fixture(){
  const home=realpathSync(mkdtempSync(join(tmpdir(),"duel-test-")));
  temps.push(home);
  const root=join(home,"repo"), data=join(home,"private"), suite=join(home,"suite.json");
  mkdirSync(root); mkdirSync(data,{mode:0o700});
  const git=(...args:string[])=>execFileSync("/usr/bin/git",["-c","core.hooksPath=/dev/null",...args],{cwd:root,encoding:"utf8"}).trim();
  git("init","-q");
  const sample=join(import.meta.dir,"../examples/duel");
  const base=readFileSync(join(sample,"project/lib.cjs"),"utf8");
  writeFileSync(join(root,"lib.cjs"),base);
  writeFileSync(join(root,"cli.cjs"),readFileSync(join(sample,"project/cli.cjs")));
  writeFileSync(join(root,"unrelated.txt"),"do-not-share");
  git("add",".");git("-c","user.email=test@example.invalid","-c","user.name=test","commit","-qm","baseline");
  writeFileSync(join(root,"unrelated.txt"),"dirty-original");
  const plan=JSON.parse(readFileSync(join(sample,"suite.json"),"utf8")) as
    {files:string[];support:string[];entry:string;cases:{stdin:string;stdout:string}[]};
  writeFileSync(suite,JSON.stringify(plan),{mode:0o600});
  const ctx:any={cwd:root,host:{pluginDataDir:data,config:{blindSuite:suite}},settings:{},sessionId:"session",instanceId:"i",model:"Neon",emit:{notice(){}}};
  const prompts:string[]=[],requests:string[]=[];
  const candidates=[fix(),fix("-n")];
  const gemini:any={reviewer:()=>({reported:"Neon",turn:async(text:string)=>{
    prompts.push(text);
    return {chat:"chat-"+prompts.length,text:candidates[(prompts.length-1)%2]};
  }})};
  const approve=async(title:string,detail:string)=>{requests.push(title+detail);return true};
  const call=(input=run,accept=approve,signal=AbortSignal.timeout(20000))=>duel(ctx,gemini,input,"Neon",signal,accept);
  return {home,root,data,suite,plan,ctx,git,base,prompts,candidates,requests,gemini,call};
}

test.skipIf(process.platform==="darwin")("a missing native sandbox never falls back to the user's shell",async()=>{
  await expect(fixture().call()).rejects.toThrow("隔离运行器");
});

macTest("a green baseline, no fix, and changed consent cannot lead to an automatic selection",async()=>{
  const f=fixture();
  f.candidates[0]=fix("1");
  f.candidates[1]=fix("2");
  const failed=await f.call();
  expect(failed).toContain("没有方案全部通过");
  f.plan.cases.shift();
  writeFileSync(f.suite,JSON.stringify(f.plan));
  f.candidates[0]=fix();
  const irrelevant=await f.call();
  expect(irrelevant).toContain("原版已全部通过");
  expect(irrelevant).not.toContain("推荐 A");
  let checks=0;
  await expect(scoreCopies([[{path:"cli.cjs",text:"console.log(42)"}]],"cli.cjs",
    [{stdin:"2",stdout:"42\n"}],[0],AbortSignal.timeout(5000),()=>++checks===1)).rejects.toThrow("范围已变化");
  expect(checks).toBe(2);
},30000);

macTest("TypeScript candidates use the same stdout contract and partial runs cannot count as a pass",async()=>{
  const files=[{path:"cli.ts",text:'const v:number=42; console.log(v)'}];
  const cases=[{stdin:"",stdout:"42\n"}];
  const signal=AbortSignal.timeout(8000);
  const actual=await scoreCopies([files],"cli.ts",cases,[0],signal);
  expect(actual.results[0]).toEqual(["ok"]);
  await expect(scoreCopies([files],"cli.ts",cases,[],signal)).rejects.toThrow("顺序不完整");
  const limited=await scoreCopies([[{path:"cli.cjs",text:"process.stdout.write('A'.repeat(300000))"}]],"cli.cjs",cases,[0],signal);
  expect(limited.results[0]).toEqual(["limit"]);
});

macTest("every candidate sees the same neutral working directory without a scoring label",async()=>{
  const copies=["baseline","first","second"].map(comment=>[{
    path:"cli.cjs",text:"// "+comment+"\nconsole.log(require('node:path').basename(process.cwd()))"
  }]);
  const {results}=await scoreCopies(copies,"cli.cjs",[{stdin:"",stdout:"run\n"}],[0],AbortSignal.timeout(5000));
  expect(results).toEqual([["ok"],["ok"],["ok"]]);
});

macTest("identical isolated prompts, real hidden CLI cases, regression gate, no changes and exact replay",async()=>{
  const f=fixture(), dirty=f.git("status","--porcelain");
  const result=await f.call();
  expect(f.prompts).toHaveLength(2);
  expect(f.prompts[0]).toBe(f.prompts[1]);
  expect(f.prompts[0]).toContain("return n;");
  expect(f.requests).toHaveLength(2);
  expect(JSON.stringify([f.prompts,f.requests,result])).not.toMatch(/98761|dirty-original|do-not-share/);
  expect(result).toContain("推荐 A");
  expect(result).toContain("3/3");
  // Negation regresses both positive inputs and zero (stdout is "-0").
  expect(result).toContain("回归 2");
  expect(result).toContain("未合并");
  expect(result).toContain("两轮一致");
  expect(readFileSync(join(f.root,"lib.cjs"),"utf8")).toBe(f.base);
  expect(f.git("status","--porcelain")).toBe(dirty);
  const id=result.match(/\btrial-[a-f0-9]{20}\b/)![0];
  const directory=join(f.data,"blind-trials",readdirSync(join(f.data,"blind-trials"))[0]!);
  for (const side of ["A","B"]){
    const patch=join(directory,id+"-"+side+".patch");
    expect(result).toContain(patch);
    f.git("apply","--check",patch);
    const body=readFileSync(patch,"utf8");
    expect(body).toContain("lib.cjs");
    expect(body).not.toMatch(/cli.cjs|unrelated|98761/);
  }
  const replay=await f.call("replay "+id);
  expect(replay).toContain("复现一致");
  expect(f.prompts).toHaveLength(2);
  expect(f.requests).toHaveLength(3);
  f.candidates[1]=fix("n<0 ? -n : n");
  const next=await f.call();
  expect(next).toContain("历史失败优先");
  expect(next).toContain("并列");
  const files=readdirSync(f.data,{recursive:true,withFileTypes:true}).filter(e=>e.isFile());
  const content=files.map(e=>readFileSync(join(e.parentPath,e.name),"utf8")).join("");
  expect(content).not.toMatch(/98761|Return the absolute value|dirty-original/);
  expect(files.every(e=>(lstatSync(join(e.parentPath,e.name)).mode&0o077)===0)).toBe(true);
},30000);

macTest("real sandbox denies outside reads, file writes, forks and network, permits local modules and distinguishes instability",async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"duel-boundary-")));
  temps.push(root);
  const marker=join(root,"private");
  writeFileSync(marker,"not for candidates");
  const code=[
    "import os,socket,subprocess,sys",
    "from helper import x",
    "for operation in [lambda:open("+JSON.stringify(marker)+"),lambda:open('side','w'),lambda:subprocess.run(['/bin/true']),lambda:socket.socket().bind(('127.0.0.1',0))]:",
    "    try:operation()",
    "    except PermissionError:continue",
    "    else:raise RuntimeError('sandbox allowed operation')",
    "print(x + int(sys.stdin.read()))",
  ].join("\n");
  const reply=await scoreCopies([
    [{path:"cli.py",text:code},{path:"helper.py",text:"x=40"}],
    [{path:"cli.py",text:"import os;print(os.getpid())"}],
  ],"cli.py",[{stdin:"2",stdout:"42\n"}],[0],AbortSignal.timeout(7000));
  expect(reply.results[0]).toEqual(["ok"]);
  expect(reply.results[1]).toEqual(["unstable"]);
  expect(readFileSync(marker,"utf8")).toBe("not for candidates");
});

macTest("an interrupted or unstable trial never recommends a solution, and the deadline kills runaway work",async()=>{
  const f=fixture();
  f.candidates[1]=fix("process.pid");
  const report=await f.call();
  expect(report).toContain("unstable");
  expect(report).not.toContain("推荐 A");
  const score=await scoreCopies([[{path:"cli.cjs",text:"while(true){}"}]],"cli.cjs",
    [{stdin:"1",stdout:"1"}],[0],AbortSignal.timeout(10000));
  expect(score.results[0]).toEqual(["timeout"]);
  const abort=new AbortController();
  const pending=scoreCopies([[{path:"cli.cjs",text:"while(true){}"}]],"cli.cjs",
    [{stdin:"1",stdout:"1"}],[0],abort.signal);
  setTimeout(()=>abort.abort(),180);
  await expect(pending).rejects.toThrow();
},20000);

macTest("only the same session, task base, suite and unmodified receipt can replay without model calls",async()=>{
  const f=fixture();
  const report=await f.call();
  const id=report.match(/trial-[0-9a-f]{20}/)![0];
  const command="replay "+id;
  f.ctx.sessionId="foreign";
  await expect(f.call(command)).rejects.toThrow();
  f.ctx.sessionId="session";
  const filename=report.split("回放记录 ")[1]!.split("\n")[0]!;
  const patch=report.split("A 补丁 ")[1]!.split("\n")[0]!;
  const before=readFileSync(patch,"utf8");
  writeFileSync(patch,before.replace("Math.abs","Math.cos"));
  await expect(f.call(command)).rejects.toThrow("补丁");
  writeFileSync(patch,before);
  const original=readFileSync(filename,"utf8");
  writeFileSync(filename,original.replace("Math.abs","Math.cos"));
  await expect(f.call(command)).rejects.toThrow("记录");
  writeFileSync(filename,original);
  await expect(f.call(command,async()=>{
    writeFileSync(patch,before+"\n");
    return true;
  })).rejects.toThrow("补丁");
  writeFileSync(patch,before);
  writeFileSync(f.suite,JSON.stringify(f.plan,null,2));
  await expect(f.call(command)).rejects.toThrow();
  writeFileSync(f.suite,JSON.stringify(f.plan));
  f.git("-c","user.email=test@example.invalid","-c","user.name=test","commit","--allow-empty","-qm","drift");
  await expect(f.call(command)).rejects.toThrow("基线");
  expect(f.requests).toHaveLength(2);
  expect(f.prompts).toHaveLength(2);
},20000);

macTest("the dispatcher opens exactly two empty task-mode sessions, even on redelivery",async()=>{
  const f=fixture(), db=new FakeGemini(),store=new Store(db.path,db.key);
  const seen:string[]=[],messages:string[]=[];
  let selected="",n=0,approvals=0;
  const app={say:(_:string,zh:string)=>zh,exclusive:(work:()=>Promise<unknown>)=>work(),
    selected:()=>selected,checkReviewStart(){},checkEmptyTask(){expect(selected).toBe("")},
    startTask:async(folder?:string)=>{expect(folder).toBeUndefined();selected=""},
    pickModel:async(model:string)=>{expect(model).toBe("Neon")},
    submit:async(text:string)=>{
      messages.push(text);selected="task-"+(++n);
      db.add(selected,true,[[3,text]]);
      db.add(selected,false,[[3,f.candidates[n-1]!],[32,2],[47,"Neon"]]);
      return "";
    }};
  const shared:any={app,store:async()=>store,reviewer:()=>new TaskReviewer(f.ctx,shared,"Neon")};
  const emit=new Proxy({assistantDone(_:string,text:string){seen.push(text)},
    interactionRequested(q:any){approvals++;c.answer(q.id,{type:"question",picks:[["仅本次允许"]]})},
  },{get:(t,k)=>Reflect.get(t,k)??(()=>{})}) as any;
  f.ctx.emit=emit;
  const c=new Conversation(f.ctx,shared);
  const turn={id:"repeated-duel",text:"/duel "+run};
  try{
    await c.send(turn,emit);await c.send(turn,emit);
    expect(approvals).toBe(2);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toBe(messages[1]);
    expect(messages[0]).not.toContain("98761");
    expect(seen[0]).toContain("推荐 A");
  }finally{await c.dispose();store.close();db.close()}
},30000);

macTest("approval, active scope and the frozen suite are verified again before execution",async()=>{
  for(const action of ["decline","revoke","change-case","change-base","decline-execution","change-tools"]){
    const f=fixture();
    let count=0;
    const attempt=f.call(run,async()=>{
      count++;
      if(action==="decline")return false;
      if(action==="revoke")f.ctx.settings.mode="plan";
      if(count===2){
        if(action==="change-tools")f.ctx.switches={"claudeCode.disabledMcpServers":["changed"]};
        if(action==="change-case")writeFileSync(f.suite,"{}");
        if(action==="change-base")writeFileSync(join(f.root,"lib.cjs"),"changed");
        if(action==="decline-execution")return false;
      }
      return true;
    });
    await expect(attempt).rejects.toThrow();
    expect(f.prompts.length).toBe(["decline","revoke"].includes(action)?0:2);
    expect(readdirSync(f.data,{recursive:true}).some(p=>String(p).endsWith(".json"))).toBe(false);
  }
},30000);

macTest("suspicious credentials in a source file or request never enter a prompt or a preview",async()=>{
  const f=fixture();
  const credential="api_key="+"dummy_for_test_only";
  await expect(f.call("run "+credential)).rejects.toThrow("凭据");
  await expect(f.call("run "+JSON.stringify({api_key:credential.split("=")[1]}))).rejects.toThrow("凭据");
  writeFileSync(join(f.root,"lib.cjs"),f.base+"// "+credential);
  f.git("add","lib.cjs");
  f.git("-c","user.email=test@example.invalid","-c","user.name=test","commit","-qm","marker");
  await expect(f.call()).rejects.toThrow("凭据");
  expect(f.requests).toBeEmpty();
  expect(f.prompts).toBeEmpty();
});

macTest("reused task, wrong model, nonunique and out-of-scope edits never reach execution",async()=>{
  for(const mode of ["same","other","scope","ambiguous","empty","malformed","overlap","level"]){
    const f=fixture();
    if(mode==="scope")f.candidates[1]=fix("42","cli.cjs");
    if(mode==="ambiguous")f.candidates[0]=JSON.stringify({edits:[{path:"lib.cjs",before:"n",after:"42"}]});
    if(mode==="empty")f.candidates[0]=fix("n");
    if(mode==="overlap"){
      const edit=JSON.parse(fix()).edits[0];
      f.candidates[0]=JSON.stringify({edits:[edit,edit]});
    }
    let assigned=0;
    if(mode==="level")f.gemini.reviewer=()=>{
      const id=++assigned;
      return {reported:id===1?"Neon Low":"Neon High",turn:async()=>({chat:"r"+id,text:fix()})};
    };
    if(mode==="malformed")f.candidates[1]="OK";
    if(mode==="same"||mode==="other")f.gemini.reviewer=()=>({reported:mode==="other"?"Carbon":"Neon",turn:async()=>({chat:"same",text:fix()})});
    await expect(f.call()).rejects.toThrow();
    expect(f.requests.length).toBeLessThan(2);
  }
},30000);

macTest("rejects remote, private-suite aliases, non-regular paths and unsafe output scopes before any submission",async()=>{
  for(const kind of ["remote","restricted","link","in-repo","untracked","dot","dirty","duplicate","private"]){
    const f=fixture();
    if(kind==="remote")f.ctx.hostInfo={isRemote:true};
    if(kind==="restricted")f.ctx.workspace={tools:["Read"]};
    if(kind==="private")f.ctx.persist=false;
    if(kind==="link"){symlinkSync(f.suite,join(f.home,"alias.json"));f.ctx.host.config.blindSuite=join(f.home,"alias.json")}
    if(kind==="in-repo"){const p=join(f.root,"hidden.json");writeFileSync(p,JSON.stringify(f.plan));f.ctx.host.config.blindSuite=p}
    if(kind==="dirty")writeFileSync(join(f.root,"lib.cjs"),"dirty");
    if(kind==="untracked"){writeFileSync(join(f.root,"x.cjs"),"no");f.plan.files.push("x.cjs")}
    if(kind==="dot")f.plan.files.push("../suite.json");
    if(kind==="duplicate")f.plan.files.push("LIB.cjs");
    writeFileSync(f.suite,JSON.stringify(f.plan));
    await expect(f.call()).rejects.toThrow();
    expect(f.prompts).toBeEmpty();
  }
},30000);
