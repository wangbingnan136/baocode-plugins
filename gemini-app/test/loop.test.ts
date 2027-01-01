import { expect, test } from "bun:test";
import { reviewLoop, type ReviewWork } from "../src/loop";
import { ReviewPending } from "../src/dialog";

function setup() {
  const events: string[] = [];
  let revision=0;
  const controller=new AbortController();
  const work: ReviewWork = {
    signal: controller.signal, model: "Neon", parallel: true, question: "keep zero",
    async snapshot(){return [{path:"a.ts",before:"old",after:revision?"fixed":"bug"}]},
    current: () => true,
    reviewer: () => ({
      reported:"Neon High",
      async turn(binding,prompt,_stop,write){
        expect(binding).toBeNull();
        const data=JSON.parse(prompt.split("\n\n").at(-1)!);
        events.push("review "+data.changes[0].after);
        await Bun.sleep(10);
        write(revision ? "OK" : "FIX zero was lost");
        events.push("done");
        return {chat:crypto.randomUUID(),digest:"x"};
      },
    }),
    async test(){events.push("test");return {exitCode:revision?0:1,output:revision?"ok":"0 missing"}},
    async repair(note){
      expect(note).toContain("0 missing");
      expect(note).toContain("zero was lost");
      events.push("repair");revision++;return true;
    },
  };
  return {events,work,controller};
}

test("both checks and the test overlap, duplicate findings go to one repair, then fresh changes and tests are checked", async()=>{
  const {work,events}=setup();
  const result=await reviewLoop(work);
  expect(events.slice(0,3).sort()).toEqual(["review bug","review bug","test"]);
  expect(events.filter(e=>e==="repair")).toHaveLength(1);
  expect(events.filter(e=>e==="review fixed")).toHaveLength(2);
  expect(events.filter(e=>e==="test")).toHaveLength(2);
  expect(result).toContain("复验通过");
});

test("approval failure, stale edits, cancellation and missing reviewers cannot initiate writes or claim success",async()=>{
  for(const reason of ["deny","stale","cancel","missing","action","wrong"]){
    const {work,events,controller}=setup();
    const reviewer=work.reviewer;
    if(reason==="deny") work.test=async()=>{throw Error("denied")};
    if(reason==="stale")work.current=()=>false;
    if(reason==="cancel")work.test=async()=>{controller.abort(); return {exitCode:0,output:""}};
    if(reason==="missing")work.reviewer=()=>({...reviewer(),turn:async()=>null});
    if(reason==="action")work.reviewer=()=>({...reviewer(),turn:async(_b,_q,_s,write)=>{
      write('{"op":"test"}'); return {chat:"x",digest:"y"};
    }});
    if(reason==="wrong")work.reviewer=()=>({...reviewer(),reported:"Helium"});
    const value=await reviewLoop(work).catch(()=> "interrupted");
    expect(events).not.toContain("repair");
    expect(value).not.toMatch(/复验通过|审查通过/);
  }
});

test("absent tests cannot certify a clean review, even with a model saying OK",async()=>{
  const {work}=setup();
  work.test=undefined;
  work.reviewer=()=>({reported:"Neon",turn:async(_b,_q,_s,write)=>{write("OK");return {chat:crypto.randomUUID(),digest:"v"};}});
  expect(await reviewLoop(work)).toContain("未完成验收");
});

test("only a reviewer that could not start can fall back to sequential delivery",async()=>{
  const {work}=setup();
  let calls=0, finished=false;
  work.test=async()=>({exitCode:0,output:""});
  work.reviewer=()=>({reported:"Neon",turn:async(_b,_q,_s,write)=>{
    const id=++calls;
    if (id===2) throw new ReviewPending();
    if (id===1) {await Bun.sleep(25); finished=true;}
    else expect(finished).toBe(true);
    write("OK");return {chat:String(id),digest:"ok"};
  }});
  expect(await reviewLoop(work)).toContain("审查通过");
  expect(calls).toBe(3);
  calls=0;
  work.reviewer=()=>({reported:"Neon",turn:async()=>{calls++;throw Error("uncertain delivery")}});
  expect(await reviewLoop(work)).toContain("未完成");
  expect(calls).toBe(2);
});

test("a second failing test or unchanged output cannot start another repair",async()=>{
  const {work,events}=setup();
  work.test=async()=>({exitCode:1,output:"0 missing"});
  expect(await reviewLoop(work)).toContain("一次修复上限");
  expect(events.filter(e=>e==="repair")).toHaveLength(1);
});

test("an incomplete reviewer cannot erase evidence of a failing run or emit a success banner",async()=>{
  const {work}=setup();
  work.reviewer=()=>({reported:"Neon",turn:async()=>null});
  expect(await reviewLoop(work)).toContain("预设测试失败");
});

test("a missing test result or a killed test cannot certify a fix",async()=>{
  const {work}=setup();
  work.reviewer=()=>({reported:"Neon",turn:async(_b,_q,_s,write)=>{write("OK");return {chat:"r",digest:"v"};}});
  work.test=async()=>({exitCode:0,signal:"SIGTERM",output:""});
  expect(await reviewLoop(work)).toContain("未判定通过");
});

test("a repair with no changes reports the actual unresolved issue",async()=>{
  const {work}=setup();
  work.repair=async()=>true;
  const result=await reviewLoop(work);
  expect(result).toContain("zero was lost");
});

test("two responses from the same chat cannot certify independent reviewers",async()=>{
  const {work}=setup();
  work.reviewer=()=>({reported:"Neon",turn:async(_b,_q,_s,write)=>{write("OK");return {chat:"same",digest:"v"};}});
  work.test=async()=>({exitCode:0,output:"0"});
  expect(await reviewLoop(work)).not.toContain("审查通过");
});

test("a reviewer on the wrong effort cannot authorize a repair or validate the code", async () => {
  const { work, events } = setup();
  const make = work.reviewer;
  work.reviewer = () => ({ ...make(), effort: "low" });
  expect(await reviewLoop(work)).toContain("未完成独立审查");
  expect(events).not.toContain("repair");
});
