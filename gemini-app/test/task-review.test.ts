import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { InteractionRequest } from "@baocode/kernel-sdk";
import { Changes } from "../src/changes";
import { TaskReview } from "../src/task-review";
import { hostTools } from "../src/host-tools";
import { projectRevision, reviewLoop } from "../src/loop";

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function setup(config: Record<string, unknown> = {}, options: { tools?: string[]; timeoutMs?: number } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "task-review-")));
  temps.push(root);
  const changes: { onChange?: (path: string, before: string | undefined, after: string | undefined, named: boolean) => void } = {};
  const requested: InteractionRequest[] = [];
  const resolved: string[] = [];
  const answered = new Set<string>();
  const controller = new AbortController();
  const ctx: any = {
    cwd: root,
    host: { config },
    settings: {},
    workspace: options.tools ? { tools: options.tools } : {},
    emit: {
      interactionRequested(request: InteractionRequest) {
        requested.push(request);
      },
      interactionResolved(id: string) {
        resolved.push(id);
      },
    },
  };
  const review = new TaskReview(ctx, controller.signal, changes as any, options.timeoutMs);
  const change = (rel: string, before: string | undefined, after: string | undefined, named = true) => {
    if (after !== undefined) {
      const path = join(root, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, after);
    }
    changes.onChange?.(join(root, rel), before, after, named);
  };
  const answerNext = async (allow = true, target: TaskReview = review) => {
    for (let i = 0; i < 600; i++) {
      const request = requested.find((each) => !answered.has(each.id));
      if (request) {
        answered.add(request.id);
        return target.answer(request.id, allow);
      }
      await Bun.sleep(5);
    }
    throw new Error("no approval request appeared");
  };
  return { root, requested, resolved, controller, ctx, review, change, answerNext };
}

test("a red project is repaired once, verified green and kept separate from an interrupted MCP operation",async()=>{
  const f=setup({testArgv:JSON.stringify([process.execPath,"check.js"]),hostTools:true});
  writeFileSync(join(f.root,"check.js"),'process.exit(require("./sum.js")(7,5)===12?0:1)');
  const bad="module.exports=(a,b)=>a-b\n";
  const good="module.exports=(a,b)=>a+b\n";
  f.change("sum.js","module.exports=()=>0\n",bad);
  let repairs=0, attempts=0;
  const exits:(number|null|undefined)[]=[];
  const approvals=setInterval(()=>{
    const current=f.requested.find(r=>!f.resolved.includes(r.id));
    if(current)f.review.answer(current.id,true);
  },10);
  try{
    const check=f.review.testRunner()!;
    const report=await reviewLoop({
      question:"fix addition",signal:f.controller.signal,model:"Neon",parallel:false,
      current:()=>f.review.current(), snapshot:()=>f.review.snapshot(),
      reviewer:()=>({reported:"Neon",turn:async()=>({chat:crypto.randomUUID(),text:"OK"})}),
      test:async()=>{const result=await check();exits.push(result.exitCode);return result},
      repair:async(note,revision)=>{
        if (!await f.review.approveRepair(note,revision)) return false;
        f.review.checkRepairSubmission();
        repairs++;f.change("sum.js",bad,good);return true;
      },
    });
    expect(report).toContain("复验通过");
    expect(exits).toEqual([1,0]);
    expect(repairs).toBe(1);
    Object.assign(f.ctx,{sdkServers:["lab"],instanceId:crypto.randomUUID()});
    f.ctx.host.mcpCall=async(_:string,m:any)=>{
      if (m.method==="tools/call"){attempts++;throw Error("disconnected")}
      return {id:m.id,result:m.method==="tools/list"?{tools:[{name:"challenge"}]}:{protocolVersion:"2025-06-18",capabilities:{tools:{}}}};
    };
    await expect(hostTools(f.ctx,"call lab challenge {}",f.controller.signal,async()=>true)).rejects.toThrow("结果未确认");
    expect(attempts).toBe(1);
    expect(readFileSync(join(f.root,"sum.js"),"utf8")).toBe(good);
    writeFileSync(join(f.root,"sum.js"),bad);
    expect(f.review.current()).toBe(false);
  } finally {clearInterval(approvals)}
});

test("test runner replacement while approval is open cannot execute unreviewed code", async()=>{
  const f=setup({testArgv:JSON.stringify([process.execPath,"check.js"])});
  f.change("sum.js","old","new");
  const script=join(f.root,"check.js");
  writeFileSync(script,"process.exit(0)");
  const result=f.review.testRunner()!();
  while(!f.requested.length)await Bun.sleep(5);
  writeFileSync(script,'require("node:fs").writeFileSync("unexpected","ran")');
  await f.answerNext();
  expect((await result).status).toBe("stale");
  expect(existsSync(join(f.root,"unexpected"))).toBe(false);
});

test("a changed test file or unedited dependency during review invalidates a real exit zero",async()=>{
  for(const path of ["check.js","dependency.js"]){
    const f=setup({testArgv:JSON.stringify([process.execPath,"check.js"])});
    writeFileSync(join(f.root,"check.js"),'process.exit(require("./dependency.js")===42?0:1)');
    writeFileSync(join(f.root,"dependency.js"),'module.exports=42');
    f.change("index.js","old","new");
    const result=reviewLoop({
      question:"preserve 42",signal:f.controller.signal,model:"Neon",parallel:true,
      current:()=>f.review.current(),snapshot:()=>f.review.snapshot(),test:f.review.testRunner(),
      reviewer:()=>({reported:"Neon",turn:async()=>{
        writeFileSync(join(f.root,path),"throw Error('no longer green')");
        return {chat:crypto.randomUUID(),text:"OK"};
      }}),
      repair:async()=>{throw Error("must not repair against stale evidence")},
    });
    await f.answerNext();
    await f.answerNext();
    const report=await result;
    expect(report).not.toContain("审查通过");
    expect(report).toMatch(/过期|变化/);
  }
});

test("history used in an L3 continuation needs separate approval and a fresh scope",async()=>{
  for(const allow of [true,false]) {
    const f=setup();
    f.change("a.ts","old","new");
    const approved=f.review.approveRequirements(["保留零值","禁止舍入"]);
    await f.answerNext(allow);
    expect(await approved).toBe(allow);
    expect(JSON.stringify(f.requested)).toContain("禁止舍入");
  }
});

test("a small edit in a large source shares only the approved diff and a later edit invalidates it",async()=>{
  const f=setup();
  const prefix="// original private context\n".repeat(12000);
  f.change("large.ts",prefix+"export const a=1;\n",prefix+"export const a=2;\n");
  expect(f.review.current()).toBe(true);
  const pending=f.review.snapshot();
  await f.answerNext();
  expect(await pending).toEqual([{path:"large.ts",before:"export const a=1;\n",after:"export const a=2;\n"}]);
  expect(JSON.stringify(f.requested)).not.toContain("private context");
  writeFileSync(join(f.root,"large.ts"),prefix+"export const a=3;\n");
  expect(f.review.current()).toBe(false);
});

test("a long change requires approval of every part, without dropping the leading or trailing text",async()=>{
  for(const allow of [true,false]){
    const f=setup();
    const text="中".repeat(45999)+"😀".repeat(4500)+"END";
    f.change("a.ts","old",text);
    const pending=f.review.snapshot();
    await f.answerNext();
    await f.answerNext(allow);
    const snapshot=await pending;
    expect(f.requested).toHaveLength(2);
    expect(snapshot).toEqual(allow?[{path:"a.ts",before:"old",after:text}]:[]);
    const shared=f.requested.map((r:any)=>r.preview.lines.filter((l:any)=>l.type==="added").map((l:any)=>l.text).join("\n"));
    expect(shared[0]).toHaveLength(45999);
    expect(shared.join("")).toBe(text);
  }
});

test("a fifty-first tracked file is reviewed and returned rather than hidden",async()=>{
  const f=setup();
  const tracker=new Changes(f.root,[],Date.now()-100);
  const audit=new TaskReview(f.ctx,f.controller.signal,tracker);
  const paths=Array.from({length:51},(_,i)=>join(f.root,"file-"+i+".ts"));
  tracker.name(paths);
  for(const file of paths)writeFileSync(file,"export const n=1;");
  for(let i=0;i<5;i++) tracker.take(0);
  expect(audit.changed).toBe(true);
  expect(audit.current()).toBe(true);
  const pending=audit.snapshot();
  for(let i=0;i<51;i++) await f.answerNext(true, audit);
  const snapshot=await pending;
  expect(snapshot).toHaveLength(51);
  expect(new Set(snapshot.map(file=>file.path)).size).toBe(51);
  expect(f.requested).toHaveLength(51);
  expect(f.requested.every(request=>request.type==="approval" && request.preview?.type==="diff")).toBe(true);
});

async function drainBatches(tracker: Changes) {
  for (let i = 0; i < 50; i++) { tracker.take(0); tracker.gone(); }
}

test("real tracker batches over 120 files are all reviewed and returned through reviewLoop",async()=>{
  const f=setup({}, {tools:["Read"]});
  const tracker=new Changes(f.root,[],Date.now()-1000);
  const audit=new TaskReview(f.ctx,f.controller.signal,tracker);
  tracker.begin("many",true);
  const expected:string[]=[];
  for(let i=0;i<123;i++){
    const rel=`src/m${String(i).padStart(3,"0")}.ts`;
    const path=join(f.root,rel);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,`export const v${i} = ${i};\n`);
    tracker.name([path]);
    expected.push(rel);
  }
  await drainBatches(tracker);
  expect(tracker.partial).toBe(false);
  expect(audit.current()).toBe(true);

  const prompts:string[]=[];
  const progress:string[]=[];
  const running=reviewLoop({
    question:"check 123 modules",signal:f.controller.signal,model:"Neon",parallel:true,
    current:()=>audit.current(),snapshot:()=>audit.snapshot(),test:undefined,
    progress:(message)=>progress.push(message),
    reviewer:()=>({reported:"Neon",turn:async(prompt)=>{
      prompts.push(prompt);
      return {chat:crypto.randomUUID(),text:"OK"};
    }}),
    repair:async()=>false,
  });
  for(let i=0;i<123;i++) await f.answerNext(true, audit);
  const report=await running;
  expect(f.requested).toHaveLength(123);
  expect(progress.some(message=>message.includes("123 个文件"))).toBe(true);
  expect(report).toContain("L3 未发现明确缺陷");
  expect(prompts.length).toBeGreaterThan(0);
  for(const prompt of prompts){
    const parts=prompt.split("\n\n");
    const json=parts.slice(1).join("\n\n");
    const data=JSON.parse(json);
    expect(data.changes).toHaveLength(123);
  }
  const shared=new Set(prompts.flatMap(prompt=>{
    const parts=prompt.split("\n\n");
    return JSON.parse(parts.slice(1).join("\n\n")).changes.map((c:any)=>c.path);
  }));
  expect([...shared].sort()).toEqual(expected.sort());
});

test("snapshot verifies only the file awaiting approval until the final full check (no O(N^2) rereads)",async()=>{
  const f=setup();
  for(let i=0;i<60;i++) f.change(`src/f${i}.ts`,"",`export const n${i}=${i};\n`);
  const spy=spyOn(fs,"readFileSync");
  try{
    const pending=f.review.snapshot();
    for(let i=0;i<60;i++) await f.answerNext();
    const snapshot=await pending;
    expect(snapshot).toHaveLength(60);
    const projectReads=spy.mock.calls.filter(([path])=>String(path).startsWith(f.root)).map(([path])=>String(path));
    // Initial current(), per-file before/after approval checks, and one final current(): linear in N, never N².
    expect(projectReads).toHaveLength(60*4);
    expect(new Set(projectReads).size).toBe(60);
  } finally {
    spy.mockRestore();
  }
});

test("conflicting or cross-batch edits to a file and unsafe files fail closed without partial approval",async()=>{
  // Same file reported twice with a mismatched base.
  {
    const f=setup();
    f.change("a.ts","","v1\n");
    f.change("a.ts","other\n","v2\n");
    expect(f.review.current()).toBe(false);
    expect(await f.review.snapshot()).toEqual([]);
    expect(f.requested).toEqual([]);
  }
  // Same file edited again in a later batch keeps its original base and latest after.
  {
    const f=setup();
    const tracker=new Changes(f.root,[],Date.now()-1000);
    const audit=new TaskReview(f.ctx,f.controller.signal,tracker);
    const paths=Array.from({length:52},(_,i)=>join(f.root,`f${i}.ts`));
    tracker.begin("cmd",true);
    for(const path of paths) writeFileSync(path,"first\n");
    tracker.name(paths);
    tracker.take(0);
    await Bun.sleep(20);
    writeFileSync(paths[0]!,"second\n");
    await Bun.sleep(20);
    for(let i=0;i<4;i++) tracker.take(0);
    expect(tracker.partial).toBe(false);
    const pending=audit.snapshot();
    for(let i=0;i<52;i++) await f.answerNext(true, audit);
    const snapshot=await pending;
    expect(snapshot).toHaveLength(52);
    expect(snapshot.find(file=>file.path==="f0.ts")).toEqual({path:"f0.ts",before:"",after:"second\n"});
  }
  // Unnamed, binary, oversized and deleted files all block certification.
  for(const kind of ["unnamed","binary","large","deleted"]){
    const f=setup();
    const extra=join(f.root,`extra-${kind}`);
    writeFileSync(extra,"text\n");
    const tracker=new Changes(f.root,[],Date.now()-1000);
    const audit=new TaskReview(f.ctx,f.controller.signal,tracker);
    tracker.begin("cmd",true);
    const paths=Array.from({length:55},(_,i)=>join(f.root,`ok${i}.txt`));
    for(const path of paths) writeFileSync(path,"ok\n");
    if(kind==="binary") writeFileSync(extra,Buffer.from([0,1,2,3]));
    else if(kind==="large") writeFileSync(extra,"x".repeat((2<<20)+10));
    else writeFileSync(extra,"text\n");
    tracker.name(paths);
    if(kind==="deleted") rmSync(extra);
    await drainBatches(tracker);
    expect(audit.changed).toBe(true);
    expect(audit.current()).toBe(false);
    expect(await audit.snapshot()).toEqual([]);
    expect(audit.testRunner()).toBeUndefined();
    expect(f.requested).toEqual([]);
  }
}, 20_000);

test("denial, cancellation and permission withdrawal on file 51 abort snapshot without sending the rest",async()=>{
  {
    const f=setup();
    for(let i=0;i<55;i++) f.change(`f${i}.ts`,"",`v${i}\n`);
    const pending=f.review.snapshot();
    for(let i=0;i<50;i++) await f.answerNext(true);
    await f.answerNext(false);
    expect(await pending).toEqual([]);
    await Bun.sleep(20);
    expect(f.requested).toHaveLength(51);
    expect(f.resolved).toHaveLength(51);
  }
  {
    const f=setup();
    for(let i=0;i<55;i++) f.change(`f${i}.ts`,"",`v${i}\n`);
    const pending=f.review.snapshot();
    for(let i=0;i<50;i++) await f.answerNext(true);
    while(f.requested.length<51) await Bun.sleep(5);
    f.controller.abort();
    expect(await pending).toEqual([]);
    expect(f.requested).toHaveLength(51);
  }
  {
    const f=setup();
    for(let i=0;i<55;i++) f.change(`f${i}.ts`,"",`v${i}\n`);
    const pending=f.review.snapshot();
    for(let i=0;i<50;i++) await f.answerNext(true);
    while(f.requested.length<51) await Bun.sleep(5);
    f.ctx.workspace.tools=["Bash"];
    await f.answerNext(true);
    expect(await pending).toEqual([]);
    expect(f.requested).toHaveLength(51);
  }
});

test("an edit to a later-batch file while approving an earlier batch is caught without rereading everything",async()=>{
  // Editing the file under approval stops immediately before the next request.
  {
    const f=setup();
    for(let i=0;i<60;i++) f.change(`f${i}.ts`,"",`v${i}\n`);
    const pending=f.review.snapshot();
    while(!f.requested.length) await Bun.sleep(5);
    writeFileSync(join(f.root,"f0.ts"),"externally modified\n");
    const id=f.requested[0]!.id;
    expect(f.review.answer(id,true)).toBe(true);
    expect(await pending).toEqual([]);
    expect(f.requested).toHaveLength(1);
  }
  // Editing a file from a later batch is caught by the final full check before any patch is returned.
  {
    const f=setup();
    for(let i=0;i<60;i++) f.change(`f${i}.ts`,"",`v${i}\n`);
    const pending=f.review.snapshot();
    await f.answerNext(true);
    writeFileSync(join(f.root,"f58.ts"),"externally modified\n");
    for(let i=0;i<57;i++) await f.answerNext(true);
    expect(await pending).toEqual([]);
    // The externally changed file is rejected by its pre-approval check before asking about it.
    expect(f.requested).toHaveLength(58);
  }
});

test("only named text changes can be shared after explicit approval, and external edits stop review", async () => {
  const f = setup();
  f.change("src/a.ts", "", "one\n");
  expect(f.review.changed).toBe(true);
  expect(f.review.current()).toBe(true);

  const snap = f.review.snapshot();
  await f.answerNext(true);
  expect(await snap).toEqual([{ path: "src/a.ts", before: "", after: "one\n" }]);
  expect(f.requested[0]).toMatchObject({
    type: "approval",
    toolName: "L3",
    preview: { type: "diff", path: join(f.root, "src/a.ts") },
  });
  expect(f.resolved).toHaveLength(1);

  writeFileSync(join(f.root, "src/a.ts"), "changed by someone else\n");
  expect(f.review.current()).toBe(false);
  expect(await f.review.snapshot()).toEqual([]);

  const denied = setup();
  denied.change("a.ts", "", "x\n");
  const pending = denied.review.snapshot();
  await denied.answerNext(false);
  expect(await pending).toEqual([]);

  const noRead = setup({}, { tools: ["Bash"] });
  noRead.change("a.ts", "", "x\n");
  expect(await noRead.review.snapshot()).toEqual([]);
  expect(noRead.requested).toEqual([]);
});

test("preset tests show directory, arguments, timeout and redacted summary, and require one-time approval", async () => {
  const f = setup({ testArgv: JSON.stringify([process.execPath, "check.js"]) });
  f.change("src/a.ts", "", "x\n");
  writeFileSync(
    join(f.root, "check.js"),
    'console.log("all good"); console.log("api_key=supersecret"); console.log("/Users/alice/private");',
  );
  const runner = f.review.testRunner()!;
  const first = runner();
  await f.answerNext(true);
  const result = await first;
  expect(result.exitCode).toBe(0);
  expect(result.status).toBe("passed");
  expect(result.output).not.toContain("supersecret");
  expect(result.output).not.toContain("alice");
  const request = f.requested.at(-1)!;
  expect(request.type).toBe("approval");
  if (request.type === "approval") {
    expect(request.preview?.type).toBe("command");
    const text = JSON.stringify(request.preview);
    expect(text).toContain(f.root);
    expect(text).toContain("check.js");
    expect(text).toContain("120");
    expect(text).toContain("脱敏");
  }

  const second = runner();
  expect(f.requested).toHaveLength(1);
  await f.answerNext(true);
  expect((await second).exitCode).toBe(0);
  expect(f.requested).toHaveLength(2);

  const third = runner();
  await f.answerNext(false);
  const denied = await third;
  expect(denied.status).toBe("denied");
  expect(denied.output).toContain("未获");
});

test("files changed during approval or written by the test make the result stale instead of passing", async () => {
  const approval = setup({ testArgv: JSON.stringify([process.execPath, "check.js"]) });
  approval.change("src/a.ts", "", "x\n");
  writeFileSync(join(approval.root, "check.js"), 'import { writeFileSync } from "node:fs"; writeFileSync("artifact.txt", "made");');
  const pending = approval.review.testRunner()!();
  await approval.answerNext(true);
  const afterRun = await pending;
  expect(afterRun.exitCode).toBe(0);
  expect(afterRun.dirty).toBe(true);
  expect(afterRun.status).toBe("stale");

  const stale = setup({ testArgv: JSON.stringify([process.execPath, "check.js"]) });
  stale.change("src/a.ts", "", "x\n");
  writeFileSync(join(stale.root, "check.js"), 'import { writeFileSync } from "node:fs"; writeFileSync("ran.txt", "yes");');
  const waiting = stale.review.testRunner()!();
  while (!stale.requested.length) await Bun.sleep(5);
  writeFileSync(join(stale.root, "src/a.ts"), "changed while waiting\n");
  await stale.answerNext(true);
  const stopped = await waiting;
  expect(stopped.dirty).toBe(true);
  expect(stopped.status).toBe("stale");
  expect(existsSync(join(stale.root, "ran.txt"))).toBe(false);
});

test("without a preset only change-relevant tests are offered and unrelated projects skip tests", async () => {
  const f = setup();
  writeFileSync(join(f.root, "package.json"), JSON.stringify({ name: "demo", devDependencies: { vitest: "^2.0.0" } }));
  mkdirSync(join(f.root, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(f.root, "node_modules/.bin/vitest"), "#!/bin/sh\necho vitest-ran\n", { mode: 0o755 });
  f.change("src/math.ts", "", "export const add = (a, b) => a + b;\n");
  writeFileSync(join(f.root, "src/math.test.ts"), 'import { test } from "vitest"; test("x", () => {});\n');
  mkdirSync(join(f.root, "test"), { recursive: true });
  writeFileSync(join(f.root, "test/unrelated.test.ts"), 'import { test } from "vitest"; test("y", () => {});\n');

  const runner = f.review.testRunner();
  expect(runner).toBeDefined();
  const pending = runner!();
  await f.answerNext(true);
  const request = f.requested[0]!;
  if (request.type === "approval") {
    expect(request.preview?.type).toBe("command");
    const text = JSON.stringify(request.preview);
    expect(text).toContain("vitest");
    expect(text).toContain("src/math.test.ts");
    expect(text).not.toContain("unrelated");
  }
  const result = await pending;
  expect(result.source).toBe("detected");
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("vitest-ran");

  const unrelated = setup();
  writeFileSync(join(unrelated.root, "bunfig.toml"), "[test]\n");
  unrelated.change("README.md", "", "# hi\n");
  mkdirSync(join(unrelated.root, "test"), { recursive: true });
  writeFileSync(join(unrelated.root, "test/unrelated.test.ts"), 'import { test } from "bun:test"; test("x", () => {});\n');
  expect(unrelated.review.testRunner()).toBeUndefined();

  const noBash = setup({}, { tools: ["Read"] });
  noBash.change("src/a.ts", "", "x\n");
  expect(noBash.review.testRunner()).toBeUndefined();
});

test("a timed-out test kills its child processes and reports timeout", async () => {
  const f = setup({ testArgv: JSON.stringify([process.execPath, "hang.js"]) }, { timeoutMs: 250 });
  f.change("src/a.ts", "", "x\n");
  writeFileSync(
    join(f.root, "hang.js"),
    [
      'import { writeFileSync } from "node:fs";',
      'const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"]);',
      'writeFileSync("child.pid", String(child.pid));',
      "setTimeout(() => {}, 60000);",
    ].join("\n"),
  );
  const pending = f.review.testRunner()!();
  await f.answerNext(true);
  const result = await pending;
  expect(result.timedOut).toBe(true);
  expect(result.status).toBe("timeout");
  const child = Number(readFileSync(join(f.root, "child.pid"), "utf8"));
  let alive = true;
  for (let i = 0; i < 40; i++) {
    try {
      process.kill(child, 0);
      await Bun.sleep(25);
    } catch {
      alive = false;
      break;
    }
  }
  expect(alive).toBe(false);
}, 10_000);

test("a repair cannot use expired evidence or withdrawn permissions while approval is pending",async()=>{
  for(const change of ["dependency","plan","tool"]){
    const f=setup();
    f.change("src/a.ts","","broken");
    writeFileSync(join(f.root,"case.js"),"original");
    const pending=f.review.approveRepair(JSON.stringify({findings:["wrong amount"]}));
    await Bun.sleep(10);
    expect(f.requested).toHaveLength(1);
    if(change==="dependency")writeFileSync(join(f.root,"case.js"),"changed");
    if(change==="plan")f.ctx.settings.mode="plan";
    if(change==="tool")f.ctx.workspace.tools=["Read"];
    await f.answerNext();
    expect(await pending).toBeNull();
  }
});

test("a workspace alias has the same revision, and exclusions stay project-relative",()=>{
  const f=setup();
  f.change("src/sum.js","old","broken");
  const sibling=setup();
  const alias=join(sibling.root,"workspace");
  symlinkSync(f.root,alias,"dir");
  const revision=projectRevision(f.root);
  expect(revision).toBeTruthy();
  expect(projectRevision(alias)).toBe(revision);
  const allowed=new Set(["src/sum.js"]);
  const before=projectRevision(alias,allowed);
  f.change("src/sum.js","broken","fixed");
  expect(projectRevision(alias)).not.toBe(revision);
  expect(projectRevision(f.root,allowed)).toBe(before);
  writeFileSync(join(f.root,"check.js"),"changed");
  expect(projectRevision(alias,allowed)).not.toBe(before);
});

test("a queued repair rechecks its approved root and a replaced test cannot certify the repair",async()=>{
  const f=setup({testArgv:JSON.stringify([process.execPath,"check.js"])});
  f.change("sum.js","old","broken");
  writeFileSync(join(f.root,"check.js"),"process.exit(1)");
  const pending=f.review.approveRepair(JSON.stringify({findings:["wrong amount"]}));
  await f.answerNext();
  expect(await pending).toContain("sum.js");
  expect(()=>f.review.checkRepairSubmission()).not.toThrow();
  f.ctx.permissionMode="plan";
  expect(()=>f.review.checkRepairSubmission()).toThrow();
  f.ctx.permissionMode="default";
  writeFileSync(join(f.root,"check.js"),"process.exit(0)");
  expect(()=>f.review.checkRepairSubmission()).toThrow();
  expect(f.review.current()).toBe(false);
  f.change("sum.js","broken","fixed");
  expect(f.review.current()).toBe(false);
  expect(f.review.testRunner()).toBeUndefined();
});

test("passing tests for only one of two edited modules cannot certify the other module",async()=>{
  const f=setup();
  f.change("src/split.js","","export const split=()=>713;");
  f.change("src/ledger.js","","export const ledger=()=>-1;");
  writeFileSync(join(f.root,"src/split.test.js"),'import {test,expect} from "bun:test";import {split} from "./split";test("amount",()=>expect(split()).toBe(713));');
  const materials:string[]=[];
  const pending=reviewLoop({
    question:"both conserve 713",signal:f.controller.signal,model:"Neon",parallel:true,
    current:()=>f.review.current(),snapshot:()=>f.review.snapshot(),test:f.review.testRunner(),
    reviewer:()=>({reported:"Neon",turn:async(prompt)=>{
      materials.push(prompt);
      return {chat:crypto.randomUUID(),text:"OK"};
    }}),
    repair:async()=>{throw Error("a coverage gap is not a diagnosis")},
  });
  await f.answerNext();await f.answerNext();await f.answerNext();
  const result=await pending;
  expect(result).not.toContain("审查通过");
  expect(result).toContain("src/ledger.js");
  expect(result).toContain("未匹配");
  expect(JSON.stringify(f.requested.at(-1))).toContain("src/ledger.js");
  expect(materials).toHaveLength(2);
  for(const prompt of materials){
    const data=JSON.parse(prompt.split("\n\n").at(-1)!);
    expect(data.test.exitCode).toBe(0);
    expect(data.test.unmatched).toEqual(["src/ledger.js"]);
  }
});

test("a repair that touches another file cannot be reviewed again", async () => {
  const f = setup({ testArgv: JSON.stringify([process.execPath, "check.js"]) });
  f.change("src/a.ts", "", "one\n");
  writeFileSync(join(f.root, "check.js"), "process.exit(1);");
  const approved = f.review.approveRepair(JSON.stringify({ findings: ["bad"], failedTest: "fail" }));
  await f.answerNext(true);
  expect(await approved).toContain("src/a.ts");

  f.change("src/b.ts", "", "two\n");
  expect(f.review.current()).toBe(false);
  expect(await f.review.snapshot()).toEqual([]);
});

test("concurrent test requests are approved one at a time and never overlap", async () => {
  const f = setup({ testArgv: JSON.stringify([process.execPath, "check.js"]) });
  f.change("src/a.ts", "", "x\n");
  writeFileSync(
    join(f.root, "check.js"),
    [
      'const fs = require("node:fs");',
      'fs.appendFileSync("runs.log", "start\\n");',
      'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);',
      'fs.appendFileSync("runs.log", "end\\n");',
    ].join("\n"),
  );
  const runner = f.review.testRunner()!;
  const first = runner();
  const second = runner();
  for (let i = 0; i < 100 && f.requested.length < 1; i++) await Bun.sleep(5);
  expect(f.requested).toHaveLength(1);
  await f.answerNext(true);
  for (let i = 0; i < 200 && f.requested.length < 2; i++) await Bun.sleep(5);
  expect(f.requested).toHaveLength(2);
  await f.answerNext(true);
  const [a, b] = await Promise.all([first, second]);
  expect(a.exitCode).toBe(0);
  expect(b.exitCode).toBe(0);
  const lines = readFileSync(join(f.root, "runs.log"), "utf8").trim().split("\n");
  expect(lines).toEqual(["start", "end", "start", "end"]);
});
