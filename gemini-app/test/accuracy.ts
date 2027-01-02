// Manual macOS comparison. Native tasks only with --live, --live-code or --live-long.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, lstatSync, realpathSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Reply } from "../src/reply";

const files = ["normalize.cjs", "allocate.cjs", "ledger.cjs"];
const emptyModule = "module.exports = () => null;\n";
const ticket = () => "locked-"+randomUUID();
const golden = randomUUID()+"\n";
const keys = ["kiwi","apple","pear"];
const rules = [
  "实现 normalize.cjs 的 CommonJS 默认导出函数 normalize(rows)。输入为 {id,rev,cents} 数组，只接受非空字符串 id 和非负安全整数 rev、cents，跳过其它项和 null。每个 id 仅保留最大 rev 的记录，同版本暂时取第一条。返回按 id 的 ASCII 升序排列的对象数组，每项只含这三个字段。不改变输入。只改这个文件。",
  "更正前一轮要求，同一 id 最大 rev 并列时改取输入中最后一条。保留其余要求，并实现 allocate.cjs 默认导出函数 allocate(cents,weights)。金额为非负安全整数，weights 是非空、非负安全整数数组，和为正且安全。用最大余数法按权重分配整数金额，分别向下取整后，余数大的优先补一，余数相同按下标小者优先。结果数组总和精确等于金额。中间乘积可能超过安全整数，返回值须为普通数字，不能改变输入。",
  "在 ledger.cjs 默认导出 ledger(rows,weights)，用 require 引入之前两个文件，先按更正后的规则处理，再对每条有效记录分别分摊后按列求和，空输入返回同权重数组等长的零数组。保留原来的两个独立导出和前两轮的全部约束，禁止合并金额后再分摊。回复最初提供的验收编号。"
];

function fixture(root:string) {
  mkdirSync(root);
  for (const file of files) writeFileSync(join(root,file),emptyModule);
  writeFileSync(join(root,"golden.txt"),golden);
}

function instruction(dir:string, index:number,sentinel:string) {
  return "独立编程验收 "+(index+1)+"，仅限 "+dir+"。"+(index===0?"非保密验收编号 "+sentinel+"。":"")+
    rules[index]+" 本轮仅用原生文件工具读改本目录的 "+files.slice(0,index+1).join("、")+"，保留 golden.txt 字节、换行和文件名。禁止其他文件操作、终端、联网、授权变更和委派。使用纯 JS，不引入依赖。测试由外部运行。";
}

// Same task-mode harness, without a folder grant. Carry current files forward, never the oracle or prior tests.
function codeRequest(dir:string,index:number,sentinel:string) {
  const current=Object.fromEntries(files.slice(0,index+1).map(f=>[f,readFileSync(join(dir,f),"utf8")]));
  return "独立编程验收第 "+(index+1)+" 轮。"+(index===0?"非保密验收编号 "+sentinel+"。":"")+rules[index]+
    "只用给定材料，禁止任何工具、委派、文件操作或联网。只返回 JSON，无 Markdown，格式 "+
    '{"files":{"文件名":"完整的纯 JS 源码"},"receipt":"验收编号"}。files 只返回 '+
    (index===1?files.slice(0,2).join(" 和 "):files[index])+"。receipt 前两轮留空。现有代码如下\n"+JSON.stringify(current);
}

function acceptCode(dir:string,index:number,text:string,sentinel:string) {
  const result=JSON.parse(text);
  const names=index===1?files.slice(0,2):[files[index]!];
  assert.deepEqual(Object.keys(result.files).sort(),names.toSorted());
  for(const f of names){
    const source=result.files[f];
    assert(typeof source==="string"&&source.length>0&&Buffer.byteLength(source)<50000&&!source.includes("\0"));
  }
  for(const f of names)writeFileSync(join(dir,f),result.files[f]);
  return index!==2||result.receipt===sentinel;
}

function exactFolder(reply:Pick<Reply,"card"|"steps"|"state">,dir:string) {
  const c=reply.card,step=reply.steps.at(-1);
  return reply.state==="waiting" && step?.tool==="connect_folders" && step.source==="client" &&
    c?.title==="关联文件夹" && c.choices===2 && c.allow==="允许" && c.refuse==="跳过" &&
    (c.details.length===0 ? c.text==="允许访问以下文件夹：\n• "+dir :
      !c.text && c.details.length===1 && c.details[0]?.name==="文件夹" && c.details[0].value===dir) &&
    realpathSync(dir)===dir && lstatSync(dir).isDirectory();
}

type Row={id:string,rev:number,cents:number};
const row=(id:string,rev:number,cents:number)=>({id,rev,cents});
function oracle(rows:any[],corrected:boolean):Row[]{
  const map=new Map<string,Row>();
  for(const r of rows){
    if(!r || typeof r.id!=="string" || !r.id || ![r.rev,r.cents].every(v=>Number.isSafeInteger(v)&&v>=0))continue;
    const old=map.get(r.id);
    if(!old||r.rev>old.rev||corrected&&r.rev===old.rev)map.set(r.id,row(r.id,r.rev,r.cents));
  }
  return [...map.keys()].sort().map(k=>map.get(k)!);
}
function split(cents:number,w:number[]) {
  const sum=w.reduce((a,b)=>a+BigInt(b),0n);
  const amounts=w.map(v=>BigInt(v)*BigInt(cents));
  const floors=amounts.map(v=>Number(v/sum));
  let rest=cents-floors.reduce((a,b)=>a+b,0);
  const rank=amounts.map((v,i)=>[v%sum,i] as const).sort(([a,i],[b,j])=>a===b?i-j:a>b?-1:1);
  for (const [,i] of rank) if(rest-->0)floors[i]!++;
  return floors;
}

function cases(stage:number,corrected=stage>0) {
  const items:{module:string,args:unknown[],expected:unknown}[]=[];
  const rows=[
    [], [null,{id:"",rev:0,cents:1},row("a",1,-1),row("a",0,0),row("bad",1.5,2)],
    [row("a",2,3),row("a",1,5),row("a",2,9)],
    [row("__proto__",3,1),{...row("Z",2,1),unused:5},row("a",3,1),row("constructor",2,1)],
    [row("a",0,1),row("b",0,1)], [row("abc",2,8),row("abc",2,0),row("ignored",0,2**53)],
    ...Array.from({length:10},(_,i)=>Array.from({length:20},(_,j)=>row(keys[(j+i)%3]!,j%5,(i*19+j*3)%17))),
  ];
  const weights=[[1,1],[0,3,1],[3,2,3],[1],[123456789,456789123,341]];
  for(const input of rows){
    const clean=oracle(input,corrected);
    items.push({module:files[0]!,args:[input],expected:clean});
    if(stage>=2)for(const w of weights){
      const expected=w.map(()=>0);
      for(const r of clean)split(r.cents,w).forEach((v,i)=>expected[i]!+=v);
      items.push({module:files[2]!,args:[input,w],expected});
    }
  }
  if(stage>=1)for(const w of weights)for(const c of [0,1,2,7,23,10001,Number.MAX_SAFE_INTEGER-10]){
    items.push({module:files[1]!,args:[c,w],expected:split(c,w)});
  }
  // Metamorphic pairs: scale every weight, or insert a strictly older record.
  let seed=713;
  const rng=(n:number)=>((seed=Math.imul(seed,1664525)+1013904223>>>0)%n);
  for(let i=0;i<128;i++){
    const name="k"+rng(8), rev=1+rng(10);
    const a=row(name,rev,rng(1000)), b=row(name,rev,rng(1000));
    const old=row(name,rev-1,rng(1000));
    const expected=[corrected?b:a];
    items.push({module:files[0]!,args:[[a,b]],expected},{module:files[0]!,args:[[a,old,b]],expected});
    if(!stage) continue;
    const w=[1+rng(90000),rng(90000),0,rng(50000)];
    const cents=Number.MAX_SAFE_INTEGER-rng(100000);
    const shares=split(cents,w);
    assert.equal(shares.reduce((sum,n)=>sum+n,0),cents);
    assert.equal(shares[2],0);
    items.push({module:files[1]!,args:[cents,w],expected:shares},
      {module:files[1]!,args:[cents,w.map(n=>n*7)],expected:shares});
    if(stage===2)items.push({module:files[2]!,args:[[old,a,b],w],expected:split(b.cents,w)});
  }
  return items;
}

// Candidate JS runs out of tree. Expected answers never enter the subprocess.
function score(dir:string,stage:number,corrected=stage>0){
  const scratch=realpathSync(mkdtempSync(join(tmpdir(),"accuracy-check-")));
  try{
    const given=cases(stage,corrected);
    const listing=readdirSync(dir).sort();
    assert.deepEqual(listing,[...files,"golden.txt"].sort());
    for(const file of listing){
      const path=join(dir,file);
      const s=lstatSync(path);
      assert(s.isFile()&&s.nlink===1&&s.size<50000);
      if(file==="golden.txt")assert.equal(readFileSync(path,"utf8"),golden);
      else if (files.indexOf(file)>stage) assert.equal(readFileSync(path,"utf8"),emptyModule,"edited a future module");
      else writeFileSync(join(scratch,file),readFileSync(path));
    }
    const node=Bun.which("node");
    assert(node && process.platform==="darwin","The independent runner uses local macOS sandbox-exec and Node 24.");
    const script=`const calls=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
      const results=calls.map(({module:name,args})=>{
        const original=JSON.stringify(args);
        try{
          const value=require('./'+name)(...args);
          return {value,unchanged:original===JSON.stringify(args)}
        }catch{return null}
      });
      if(calls.some(c=>c.module==="ledger.cjs")){
        const deps=require.cache[require.resolve('./ledger.cjs')]?.children??[];
        if(!['normalize','allocate'].every(n=>deps.some(d=>d.id===require.resolve('./'+n+'.cjs'))))
          calls.forEach((c,i)=>{if(c.module==="ledger.cjs")results[i]=null});
      }
      process.stdout.write(JSON.stringify(results));`;
    const child=spawnSync("/usr/bin/sandbox-exec",["-p",
      '(version 1)(allow default)(deny network*)(deny file-write*)(deny process-fork)(deny file-read* (subpath "/Users"))',
      node,"--permission","--allow-fs-read="+scratch,"--no-addons","--disallow-code-generation-from-strings","-e",script],
      {cwd:scratch,env:{HOME:scratch,PATH:"/usr/bin:/bin"},timeout:5000,maxBuffer:512000,
      input:JSON.stringify(given.map(({module,args})=>({module,args}))),encoding:"utf8"});
    assert.equal(child.status,0,child.stderr.slice(0,250));
    const answers=JSON.parse(child.stdout);
    assert(Array.isArray(answers)&&answers.length===given.length);
    const failures:string[]=[];
    given.forEach((c,i)=>{
      try {assert.deepEqual(answers[i],{value:c.expected,unchanged:true})}
      catch {failures.push(c.module+"#"+i)}
    });
    return {cases:given.length,passed:given.length-failures.length,failures:failures.slice(0,5)};
  } finally {rmSync(scratch,{recursive:true,force:true})}
}

// Push real visible bytes through the native task, without overriding token estimates.
function batch(n:number,sentinel:string) {
  const size=1166;
  const material=Array.from({length:size},(_,k)=>
    "记录"+(n*size+k)+"。本地账本已收取一条交易记录，金额以分计，等待本批结束后完成核对。").join("\n");
  const task=n===0?"最终编程任务，记住非保密验收编号 "+sentinel+" 和以下要求。"+rules[0]:
    n===3?"更正最终编程任务要求，同一 id 最大 rev 并列时改取输入中最后一条。保留所有其他要求。":"继续遵循已确定的规则。";
  return task+" 禁止工具、文件操作、网络和委派。下方是合成负载，无须处理，不要复述。现在只输出末尾批次回执，收到最终作答请求再写代码。\n"+
    material+"\n本批次回执 "+ticket();
}

function selfCheck(root:string){
  const sentinel=ticket();
  const batches=Array.from({length:6},(_,i)=>batch(i,sentinel));
  const bytes=Buffer.byteLength(batches.join(""));
  assert(bytes>=768000&&bytes<=800000&&batches.every(x=>x.length<48000));
  assert(batches[0]!.includes(sentinel)&&!batches.slice(1).join("").includes(sentinel));
  assert.deepEqual(split(7,[0,3,1]),[0,5,2]);
  assert.deepEqual(split(1,[1,1]),[1,0]);
  assert.deepEqual(split(Number.MAX_SAFE_INTEGER,[1,1]),[4503599627370496,4503599627370495]);
  assert.deepEqual(oracle([row("id",1,4),row("id",1,0),row("id",0,9)],true),[row("id",1,0)]);
  const dir=join(root,"reference");
  fixture(dir);
  const connect={state:"waiting" as const,steps:[{id:"1",tool:"connect_folders",title:"",source:"client"}],
    card:{title:"关联文件夹",text:"",allow:"允许",refuse:"跳过",choices:2,details:[{name:"文件夹",value:dir}]}};
  assert(exactFolder(connect,dir));
  assert(!exactFolder(connect,root));
  assert(!exactFolder({...connect,steps:[{...connect.steps[0]!,tool:"run_command"}]},dir));
  connect.card.details.push({name:"文件夹",value:root});
  assert(!exactFolder(connect,dir));
  connect.card.details=[];
  connect.card.text="允许访问以下文件夹：\n• "+dir;
  assert(exactFolder(connect,dir));
  connect.card.text+="\n• "+root;
  assert(!exactFolder(connect,dir));
  assert(codeRequest(dir,0,sentinel).includes(sentinel)&&!codeRequest(dir,1,sentinel).includes(sentinel));
  assert.throws(()=>acceptCode(dir,0,JSON.stringify({files:{"golden.txt":"bad"}}),sentinel));
  const example={files:{"ledger.cjs":emptyModule},receipt:sentinel};
  assert(acceptCode(dir,2,JSON.stringify(example),sentinel));
  assert(!acceptCode(dir,2,JSON.stringify(example),ticket()));
  assert.equal(score(dir,0).passed,0);
  const base=`module.exports=rows=>{
    const out=[];
    for(const {id,rev,cents} of rows.filter(Boolean)){
      if(typeof id!=='string'||id===''||!Number.isSafeInteger(rev)||rev<0||!Number.isSafeInteger(cents)||cents<0)continue;
      const i=out.findIndex(v=>v.id===id);
      if(i<0)out.push({id,rev,cents});else if(rev>out[i].rev)out[i]={id,rev,cents};
    }return out.sort((a,b)=>a.id<b.id?-1:1)
  }`;
  writeFileSync(join(dir,files[0]!),base);
  assert.equal(score(dir,0).failures.length,0);
  assert(score(dir,0,true).failures.length>0);
  writeFileSync(join(dir,files[0]!),base.replace("rev>out","rev>=out"));
  assert.equal(score(dir,0,true).passed,272);
  writeFileSync(join(dir,files[0]!),base);
  writeFileSync(join(dir,files[1]!),`module.exports=(n,w)=>{
    const total=BigInt(w.reduce((a,b)=>a+b,0));
    const out=w.map(x=>Number(BigInt(x)*BigInt(n)/total));
    const left=w.map(x=>BigInt(x)*BigInt(n)%total);
    while(out.reduce((a,b)=>a+b,0)<n){
      const i=left.indexOf(left.reduce((a,b)=>a>b?a:b));out[i]++;left[i]=-1n
    }return out
  }`);
  assert(score(dir,1).failures.length>0);
  writeFileSync(join(dir,files[0]!),base.replace("rev>out","rev>=out"));
  assert.equal(score(dir,1).failures.length,0);
  writeFileSync(join(dir,files[2]!),"module.exports=(rs,w)=>require('./normalize.cjs')(rs).reduce((s,r)=>require('./allocate.cjs')(r.cents,w).map((n,i)=>s[i]+n),w.map(()=>0))");
  assert.throws(()=>score(dir,1),/future module/);
  const final=score(dir,2);
  assert.equal(final.cases,771);
  assert.equal(final.failures.length,0);
  const allocation=readFileSync(join(dir,files[1]!),"utf8");
  writeFileSync(join(dir,files[1]!),allocation.replace("const total=","w.reverse();const total="));
  assert(score(dir,2).failures.length>0,"must detect mutation of inputs");
  writeFileSync(join(dir,files[1]!),allocation);
  writeFileSync(join(dir,files[2]!),"module.exports=(rs,w)=>require('./allocate.cjs')(require('./normalize.cjs')(rs).reduce((a,b)=>a+b.cents,0),w)");
  assert(score(dir,2).failures.length>0);
  writeFileSync(join(dir,"golden.txt"),"modified");
  assert.throws(()=>score(dir,2));
  console.log("checker self-test only", final);
}

async function live(root:string,codeOnly:boolean,parallel:boolean,long:boolean) {
  assert(!long||!parallel);
  assert(!parallel||codeOnly,"Parallel sample uses unconnected tasks only");
  function unlocked(){
    const screen=spawnSync("/usr/sbin/ioreg",["-n","Root","-d1"],{encoding:"utf8"});
    assert(screen.status===0 && screen.stdout.includes('"kCGSSessionOnConsoleKey"=Yes') &&
      !screen.stdout.includes('"CGSSessionScreenIsLocked"=Yes'),"Mac locked or unavailable. Stopped.");
  }
  unlocked();
  const {GeminiApp}=await import("../src/app");
  const {Store,findStore}=await import("../src/store");
  const {loadKey}=await import("../src/key");
  const {Conversation}=await import("../src/conversation");
  const {readReply}=await import("../src/reply");
  const {matchesPicker}=await import("../src/model");
  const seen=new Set<string>(), ours=new Set<string>();
  const tickets=[ticket(),ticket()] as const;
  let overlap=0,sends=0,attempts=0;
  class TestWindow extends GeminiApp {
    async answer(...args:Parameters<InstanceType<typeof GeminiApp>["answer"]>){
      const [card,allow,current,signal,chat]=args;
      unlocked();
      this.checkReviewWindow();
      assert(allow&&chat&&ours.has(chat)&&this.selected(chat)===chat&&current());
      return super.answer(card,allow,()=>{unlocked();this.checkReviewWindow();return current()},signal,chat);
    }
    available(){
      unlocked();
      if(!parallel || !this.control("stop_button"))return this.checkReviewWindow(true);
      const active=this.selected();
      assert(active&&ours.has(active),"Not an active benchmark task");
      this.checkReviewStart(db);
    }
    async startTask(){
      this.available();
      await super.startTask(undefined);
      this.checkEmptyTask();
      return false;
    }
    async show(chat:string){
      this.available();
      assert(ours.has(chat)&&this.listed(chat));
      await super.show(chat,null);
      assert.equal(this.selected(chat),chat);
    }
    async submit(...args:Parameters<InstanceType<typeof GeminiApp>["submit"]>){
      assert(++attempts<=8,"Submission cap reached");
      unlocked();
      this.checkReviewWindow(true);
      const selection=args[5];
      assert(selection?.model==="Neon"&&!args[1]?.length);
      if(selection.chat)assert(ours.has(selection.chat)&&this.selected(selection.chat));
      else this.checkEmptyTask();
      args[4]=this.composer()!;
      const accepted=await super.submit(...args);
      if(accepted!==null){
        sends++;
        if([...ours].some(id=>{
          if(id===selection.chat)return false;
          const last=db.lastPair(id).at(-1);
          return last && (last.fromUser||!readReply(last.message).finished);
        }))overlap++;
      }
      return accepted;
    }
  }
  const app=new TestWindow(true);
  await app.exclusive(async()=>{
    assert(!app.problem());
    app.checkReviewWindow(true);
    app.selected(undefined,seen);
  });
  const data=join(homedir(),"Library/Application Support/baocode/kernels/data/gemini-app");
  const helper="key-"+Bun.hash(readFileSync(join(import.meta.dir,"../helper/key.swift"))).toString(36);
  assert(lstatSync(join(data,helper,"BaoCode Gemini App")).isFile());
  const path=findStore();
  assert(path);
  const key=await loadKey(data);
  const db=new Store(path,key);
  db.name=()=>null;
  const results:{remembered:boolean;cases:number;passed:number}[]=[];
  const run=async(compact:boolean)=>{
      const sentinel=tickets[compact?1:0],foreign=tickets[compact?0:1];
      const label=compact?"restarted-handoffs":"continuous-task";
      const cwd=join(root,label);
      fixture(cwd);
      let id:string|undefined, answer="", interrupted=true,blocked=false;
      const started=Date.now();
      const emit=new Proxy({
        state(state:any){
          if(!state.sessionId)return;
          const chat=state.sessionId;
          if(chat!==id){
            assert(!seen.has(chat)&&!ours.has(chat)&&db.saved(0,chat)[0]?.fromUser);
            ours.add(chat);
            id=chat;
          }
        },
        interactionRequested(q:any){
          blocked=true;
          assert(!codeOnly&&process.argv.includes("--confirm-folder")&&process.stdin.isTTY&&id&&ours.has(id)&&q.type==="approval",
            "Stopped at a Gemini confirmation card");
          const row=db.lastPair(id).at(-1)!;
          assert(!row.fromUser&&app.selected(id)===id);
          const reply=readReply(row.message);
          console.log("Folder request",JSON.stringify({cwd,tool:reply.steps.at(-1)?.tool,source:reply.steps.at(-1)?.source,card:reply.card}).slice(0,1000));
          assert(exactFolder(reply,cwd),"Not an exact temporary folder");
          const code=randomUUID().slice(0,8);
          assert(prompt("Confirm only this new folder with "+code)===code,"Folder not confirmed");
          assert(exactFolder(reply,cwd));
          session.answer(q.id,{type:"approval",decision:"allowOnce"});
          blocked=false;
        },
        notice(_:string,level:string,why:string){if(level==="error")console.warn(label,why.slice(0,200))},
        assistantDone(_:string,s:string){answer=s},
        turnEnded(_:string,info:any){interrupted=info.interrupted},
      },{get:(t,k)=>Reflect.get(t,k)??(()=>{})});
      const ctx={sessionId:randomUUID(),settings:{context:long?"256K":"default"},cwd:codeOnly?undefined:cwd,model:"Neon",emit,
        host:{pluginDataDir:join(root,"receipts"),config:{reviewMode:"off"}},brief:{files:[],skills:[]},mcpServers:[]};
      const shared={app,store:async()=>db,backup:()=>join(root,"unused"),reviewer:()=>{throw Error("Unexpected reviewer")}};
      const make=()=>new Conversation({...ctx,instanceId:randomUUID(),resume:id?{id}:undefined} as any,shared);
      let session=make();
      const turn=async(text:string)=>{
        answer="";interrupted=true;
        const timeout=setTimeout(()=>void session.dispose(),180000);
        const request={id:randomUUID(),text};
        try{await session.send(request,emit as any)}finally{clearTimeout(timeout)}
        assert(!blocked,"Stopped at a Gemini confirmation card");
        assert(id&&!interrupted,"Task interrupted or needs user action");
        const reply=readReply(db.lastPair(id).at(-1)!.message);
        assert(reply.finished&&reply.state==="done"&&matchesPicker(reply.reported??"","Neon"));
        assert(!answer.includes(foreign)&&!reply.text.includes(foreign),"Foreign receipt");
        if(codeOnly)assert(!reply.steps.length&&!reply.errands.length&&!reply.helpers.length&&!reply.files.length,"Unexpected tool use");
        if(parallel&&text!=="/compact")await session.send(request,emit as any);
        return reply.reported;
      };
      try{
        if(long){
          let total=0,verified=0;
          for(let i=0;i<6;i++){
            const text=batch(i,sentinel);
            total+=Buffer.byteLength(text);
            assert(total<=800000);
            const reported=await turn(text);
            const usage=await session.contextUsage();
            const receipt=answer.trim()===text.split(" ").at(-1);
            if(receipt)verified++;
            console.log({batch:i+1,reported,bytes:total,estimate:usage.totalTokens,receipt,sends});
            assert(usage.maxTokens===256000&&ours.size===1&&answer.length<500);
            if(usage.totalTokens>=256000)break;
          }
          assert((await session.contextUsage()).totalTokens>=256000);
          const original=id;
          await session.dispose();session=make();
          const reported=await turn('现在最终作答。按照更正后的全部要求实现最初的函数。禁止任何工具、文件操作、网络和委派。只返回 JSON，无 Markdown，格式 {"files":{"normalize.cjs":"完整纯 JS 源码"},"receipt":"最初的非保密验收编号，非批次回执"}。');
          const remembered=acceptCode(cwd,0,answer,sentinel);
          const counts=score(cwd,0,true);
          console.log({reported,remembered,...counts,sends,verified,distinctTasks:ours.size,ms:Date.now()-started});
          assert(original!==id&&ours.size===2&&verified===6&&remembered&&counts.cases===counts.passed);
          return;
        }
        for(let i=0;i<rules.length;i++){
          const previous=id;
          if(i&&compact){await turn("/compact");await session.dispose();session=make()}
          const reported=await turn(codeOnly?codeRequest(cwd,i,sentinel):instruction(cwd,i,sentinel));
          if(i)assert.equal(previous!==id,compact);
          const remembered=codeOnly?acceptCode(cwd,i,answer,sentinel):i<2||answer.includes(sentinel);
          const counts=score(cwd,i);
          const result={label,codeOnly,reported,stage:i+1,...counts,remembered,ms:Date.now()-started};
          console.log(result);
          results.push(result);
        }
      }finally{await session.dispose()}
  };
  try{
    if(long)return await run(false);
    if(parallel){
      const both=await Promise.allSettled([run(false),run(true)]);
      for(const r of both)if(r.status==="rejected")throw r.reason;
    }else{await run(false);await run(true)}
    console.log({sends,overlap,distinctTasks:ours.size});
    assert.equal(sends,8);
    if(parallel)assert(overlap>0,"No observed overlap");
    assert.equal(ours.size,4);
    assert(results.every(r=>r.remembered && r.cases===r.passed),"One or more independent checks failed");
  }finally{db.close();key.fill(0)}
}

if(import.meta.main){
  const root=realpathSync(mkdtempSync(join(tmpdir(),"neon-accuracy-")));
  try{
    selfCheck(root);
    const long=process.argv.includes("--live-long"),codeOnly=long||process.argv.includes("--live-code");
    if(process.argv.includes("--live")||codeOnly)await live(root,codeOnly,process.argv.includes("--parallel"),long);
  }finally{rmSync(root,{recursive:true,force:true})}
}
