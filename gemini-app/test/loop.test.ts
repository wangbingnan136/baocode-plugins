import { expect, test } from "bun:test";
import { reviewLoop, type ReviewWork } from "../src/loop";
import { ReviewPending } from "../src/app";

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
      async turn(prompt){
        const data=JSON.parse(prompt.split("\n\n").at(-1)!);
        events.push("review "+data.changes[0].after);
        await Bun.sleep(10);
        events.push("done");
        return {chat:crypto.randomUUID(),text:revision ? "OK" : "FIX zero was lost"};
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
    if(reason==="action")work.reviewer=()=>({...reviewer(),turn:async()=>({chat:"x",text:'{"op":"test"}'})});
    if(reason==="wrong")work.reviewer=()=>({...reviewer(),reported:"Helium"});
    const value=await reviewLoop(work).catch(()=> "interrupted");
    expect(events).not.toContain("repair");
    expect(value).not.toMatch(/复验通过|审查通过/);
  }
});

test("a failed status with exit zero and a passing status with exit one cannot certify a fix",async()=>{
  for(const [status,exitCode] of [["failed",0],["passed",1]] as const){
    const {work,events}=setup();
    work.test=async()=>({status,exitCode,output:""});
    work.reviewer=()=>({reported:"Neon",turn:async()=>({chat:crypto.randomUUID(),text:"OK"})});
    const result=await reviewLoop(work);
    expect(result).not.toContain("审查通过");
    expect(result).toContain("未判定通过");
    expect(events).not.toContain("repair");
  }
});

test("absent tests cannot certify a clean review, even with a model saying OK",async()=>{
  const {work}=setup();
  work.test=undefined;
  work.reviewer=()=>({reported:"Neon",turn:async()=>({chat:crypto.randomUUID(),text:"OK"})});
  expect(await reviewLoop(work)).toContain("未完成验收");
});

test("only a reviewer that could not start can fall back to sequential delivery",async()=>{
  const {work}=setup();
  let calls=0, finished=false;
  work.test=async()=>({exitCode:0,output:""});
  work.reviewer=()=>({reported:"Neon",turn:async()=>{
    const id=++calls;
    if (id===2) throw new ReviewPending();
    if (id===1) {await Bun.sleep(25); finished=true;}
    else expect(finished).toBe(true);
    return {chat:String(id),text:"OK"};
  }});
  expect(await reviewLoop(work)).toContain("审查通过");
  expect(calls).toBe(3);
  calls=0;
  work.reviewer=()=>({reported:"Neon",turn:async()=>{calls++;throw Error("uncertain delivery")}});
  expect(await reviewLoop(work)).toContain("未完成");
  expect(calls).toBe(2);
});

test("a different successful check cannot erase the original failing check after repair",async()=>{
  const {work}=setup();
  let phase=0;
  work.test=async()=>phase++===0
    ? {source:"detected",files:["a.test.ts","b.test.ts"],argv:["bun","test","a.test.ts","b.test.ts"],output:"b failed: 0 missing",exitCode:1}
    : {source:"detected",files:["a.test.ts"],argv:["bun","test","a.test.ts"],output:"a passed",exitCode:0};
  const result=await reviewLoop(work);
  expect(result).not.toContain("复验通过");
  expect(result).toContain("测试范围");
});

test("both reviewers need distinct identities and every part must be acknowledged by its original reviewer",async()=>{
  for(const failure of ["same","switch","missing","updated","none"]){
    const {work}=setup();
    let created=0,checks=0;
    work.snapshot=async()=>[{path:"a.ts",before:"a".repeat(32500),after:"b".repeat(29000)}];
    work.test=async()=>{checks++;return {exitCode:0,output:"ok"}};
    work.reviewer=()=>{
      const role=++created;
      let part=0;
      return {reported:"Neon",turn:async(text)=>{
        part++;
        expect(text).toStartWith("分段复核 "+part+"/2");
        if (failure==="missing" && role===2 && part===2)throw new ReviewPending();
        if (failure==="updated" && role===1 && part===2){
          let stale=true;
          work.current=()=>{if(!stale)return true;stale=false;return false};
        }
        return {chat:failure==="same"?"x":failure==="switch"?role+"-"+part:"r"+role,text:part===1?"ACK 1/2":"OK"};
      }};
    };
    const result=await reviewLoop(work);
    expect(result.includes("审查通过")).toBe(failure==="none");
    expect(checks).toBe(1);
    expect(created).toBeLessThan(3);
  }
});

test("green tests and two OK answers do not certify omitted criteria, invented evidence or an untested boundary",async()=>{
  for(const problem of ["bare","absent","invented","duplicate","no-case","none"]){
    const {work,events}=setup();
    work.question="验收条件\n1. 保留零金额\n2. 拒绝负数";
    work.snapshot=async()=>[{path:"value.ts",before:"",after:"if(n<0) throw Error('negative'); return n;"}];
    work.test=async()=>({exitCode:0,output:"two passed"});
    work.reviewer=()=>({reported:"Neon",turn:async prompt=>{
      const checks=[
        {id:1,status:"met",path:"value.ts",quote:"return n;",counterexample:"n=0",expected:"0"},
        {id:2,status:"met",path:"value.ts",quote:"if(n<0)",counterexample:"n=-1",expected:"throw"},
      ];
      if(problem==="absent")checks.pop();
      if(problem==="invented")checks[1]!.quote="return true";
      if(problem==="duplicate")checks[1]!.id=1;
      if(problem==="no-case")checks[0]!.counterexample="";
      return {chat:crypto.randomUUID(),text:problem==="bare"?"OK":JSON.stringify(checks)};
    }});
    const report=await reviewLoop(work);
    expect(report.includes("审查通过")).toBe(problem==="none");
    if(problem==="none")expect(report).toContain("2/2");
    expect(events).not.toContain("repair");
  }
});

test("a missing criterion can trigger targeted repair and every criterion must pass a fresh review",async()=>{
  const {work}=setup();
  work.question="- keep 0\n- reject negatives";
  let fixes=0;
  work.snapshot=async()=>[{path:"a.ts",before:"",after:fixes?"guard(n); return n;":"return n;"}];
  work.test=async()=>({exitCode:0,output:"smoke passed"});
  work.reviewer=()=>({reported:"Neon",turn:async()=>({chat:crypto.randomUUID(),text:JSON.stringify([
    {id:1,status:"met",path:"a.ts",quote:"return n;",counterexample:"zero",expected:"0"},
    {id:2,status:fixes?"met":"missing",path:"a.ts",quote:fixes?"guard(n)":"return n;",counterexample:"minus one",expected:"reject"},
  ])})});
  work.repair=async note=>{expect(note).toContain("minus one");fixes++;return true};
  expect(await reviewLoop(work)).toContain("复验通过");
  expect(fixes).toBe(1);
});

test("bounded repairs converge on a second fix, and cycles or repeated failures stop early",async()=>{
  for(const kind of ["fixed","cycle","same","budget"]){
    const {work}=setup();
    let fixes=0;
    Object.assign(work,{maxRepairs:3});
    work.snapshot=async()=>[{path:"a.ts",before:"x",after:"stage "+(kind==="cycle"?fixes%2:fixes)}];
    work.test=async()=>({exitCode:kind==="fixed"&&fixes===2?0:1,output:"failure "+(kind==="same"?0:fixes)});
    work.reviewer=()=>({reported:"Neon",turn:async()=>({chat:crypto.randomUUID(),text:"OK"})});
    work.repair=async()=>{fixes++;return true};
    const report=await reviewLoop(work);
    expect(fixes).toBe(kind==="same"?1:kind==="budget"?3:2);
    expect(report.includes("复验通过")).toBe(kind==="fixed");
    if(kind==="cycle")expect(report).toContain("重复");
    if(kind==="same")expect(report).toContain("相同");
  }
});

test("a truncated history cannot certify all requirements",async()=>{
  const {work}=setup();
  Object.assign(work,{incompleteRequirements:true});
  work.test=async()=>({exitCode:0,output:"ok"});
  work.reviewer=()=>({reported:"Neon",turn:async()=>({chat:crypto.randomUUID(),text:"OK"})});
  const report=await reviewLoop(work);
  expect(report).not.toContain("审查通过");
  expect(report).toContain("未完整");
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
  work.reviewer=()=>({reported:"Neon",turn:async()=>({chat:"r",text:"OK"})});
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
  work.reviewer=()=>({reported:"Neon",turn:async()=>({chat:"same",text:"OK"})});
  work.test=async()=>({exitCode:0,output:"0"});
  expect(await reviewLoop(work)).not.toContain("审查通过");
});

test("a reviewer with conflicting model labels cannot authorize a repair or validate the code", async () => {
  const { work, events } = setup();
  const make = work.reviewer;
  work.reviewer = () => ({ ...make(), reported: "conflict" });
  expect(await reviewLoop(work)).toContain("未完成独立审查");
  expect(events).not.toContain("repair");
});

test("reviewers receive sanitized test evidence and still check concurrently", async () => {
  let active = 0;
  let peak = 0;
  const seen: any[] = [];
  const work: ReviewWork = {
    signal: new AbortController().signal,
    model: "Neon",
    parallel: true,
    question: "keep zero",
    async snapshot() {
      return [{ path: "src/a.ts", before: "old", after: "fixed" }];
    },
    current: () => true,
    reviewer: () => ({
      reported: "Neon",
      async turn(prompt) {
        const data = JSON.parse(prompt.split("\n\n").at(-1)!);
        seen.push(data.test);
        active++;
        peak = Math.max(peak, active);
        await Bun.sleep(20);
        active--;
        return { chat: crypto.randomUUID(), text: "OK" };
      },
    }),
    async test() {
      return {
        exitCode: 0,
        output: "passed\napi_key=supersecret\n/Users/alice/project/src/a.ts\n",
        status: "passed",
        source: "detected",
        files: ["src/a.test.ts"],
        timeoutMs: 120_000,
      };
    },
    repair: async () => false,
  };
  const result = await reviewLoop(work);
  expect(result).toContain("审查通过");
  expect(peak).toBe(2);
  expect(seen).toHaveLength(2);
  for (const evidence of seen) {
    expect(evidence).toMatchObject({ status: "passed", exitCode: 0, files: ["src/a.test.ts"], source: "detected" });
    expect(evidence.output).not.toContain("supersecret");
    expect(evidence.output).not.toContain("alice");
  }
});

test("denied, timed-out, stale and incomplete reviewer runs report separately and never pass", async () => {
  const denied = setup();
  denied.work.test = async () => ({ status: "denied", exitCode: null, output: "测试未获授权，未运行。" });
  denied.work.reviewer = () => ({ reported: "Neon", turn: async () => ({ chat: crypto.randomUUID(), text: "OK" }) });
  const deniedResult = await reviewLoop(denied.work);
  expect(deniedResult).toContain("批准");
  expect(deniedResult).not.toContain("审查通过");

  const timed = setup();
  timed.work.test = async () => ({
    status: "timeout",
    exitCode: null,
    signal: "SIGTERM",
    timedOut: true,
    output: "slow",
    timeoutMs: 120_000,
  });
  timed.work.reviewer = () => ({ reported: "Neon", turn: async () => ({ chat: crypto.randomUUID(), text: "OK" }) });
  const timedResult = await reviewLoop(timed.work);
  expect(timedResult).toContain("超时");
  expect(timedResult).toContain("未判定通过");

  const stale = setup();
  stale.work.test = async () => ({ exitCode: 0, output: "ok", dirty: true });
  let reviewerCalls = 0;
  stale.work.reviewer = () => ({
    reported: "Neon",
    turn: async () => {
      reviewerCalls++;
      return { chat: crypto.randomUUID(), text: "OK" };
    },
  });
  const staleResult = await reviewLoop(stale.work);
  expect(staleResult).toContain("过期");
  expect(staleResult).not.toContain("审查通过");
  expect(reviewerCalls).toBe(0);

  const incomplete = setup();
  incomplete.work.test = async () => ({ exitCode: 0, output: "ok" });
  incomplete.work.reviewer = () => ({ reported: "Neon", turn: async () => null });
  const incompleteResult = await reviewLoop(incomplete.work);
  expect(incompleteResult).toContain("未完成独立审查");
  expect(incompleteResult).not.toContain("审查通过");
});

test("passing tests and two OK reviewers cannot certify loosened test assertions", async () => {
  for (const patch of [
    { path: "test/a.test.ts", before: "expect(value()).toBe(1)\n", after: "expect(value()).toBeDefined()\n" },
    { path: "test/a.test.ts", before: "expect(value()).toBe(1)\n", after: "expect(value()).toBe(2)\n" },
  ]) {
    const work: ReviewWork = {
      signal: new AbortController().signal,
      model: "Neon",
      parallel: true,
      question: "keep strict",
      async snapshot() {
        return [{ path: "src/a.ts", before: "return 1", after: "return 1" }, patch];
      },
      current: () => true,
      reviewer: () => ({ reported: "Neon", turn: async () => ({ chat: crypto.randomUUID(), text: "OK" }) }),
      test: async () => ({ exitCode: 0, output: "1 passing" }),
      repair: async () => false,
    };
    const result = await reviewLoop(work);
    expect(result).not.toContain("审查通过");
    expect(result).toContain("断言");
  }
});

test("a repair that widens the changed file set stops before re-testing or claiming success", async () => {
  const events: string[] = [];
  let phase = 0;
  const work: ReviewWork = {
    signal: new AbortController().signal,
    model: "Neon",
    parallel: true,
    question: "fix",
    async snapshot() {
      phase++;
      return phase === 1
        ? [{ path: "a.ts", before: "old", after: "bug" }]
        : [
            { path: "a.ts", before: "old", after: "fixed" },
            { path: "b.ts", before: "", after: "new" },
          ];
    },
    current: () => true,
    reviewer: () => ({
      reported: "Neon",
      async turn(prompt) {
        const data = JSON.parse(prompt.split("\n\n").at(-1)!);
        events.push("review");
        return {
          chat: crypto.randomUUID(),
          text: data.changes.some((change: any) => change.path === "a.ts" && change.after === "fixed") ? "OK" : "FIX bug",
        };
      },
    }),
    async test() {
      events.push("test");
      return { exitCode: phase === 1 ? 1 : 0, output: "" };
    },
    async repair() {
      events.push("repair");
      return true;
    },
  };
  const result = await reviewLoop(work);
  expect(result).toContain("范围");
  expect(result).not.toContain("复验通过");
  expect(events.filter((event) => event === "test")).toHaveLength(1);
});

test("a file change after the test ran invalidates its result before reviewers see it", async () => {
  let reviewerCalls = 0;
  let current = true;
  const work: ReviewWork = {
    signal: new AbortController().signal,
    model: "Neon",
    parallel: true,
    question: "keep zero",
    async snapshot() {
      return [{ path: "a.ts", before: "old", after: "fixed" }];
    },
    current: () => current,
    reviewer: () => ({
      reported: "Neon",
      turn: async () => {
        reviewerCalls++;
        return { chat: crypto.randomUUID(), text: "OK" };
      },
    }),
    async test() {
      current = false;
      return { exitCode: 0, output: "ok" };
    },
    repair: async () => false,
  };
  const result = await reviewLoop(work);
  expect(result).toContain("未继续修复或判定通过");
  expect(result).not.toContain("审查通过");
  expect(reviewerCalls).toBe(0);
});
