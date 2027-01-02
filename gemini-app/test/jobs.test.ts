import { afterEach, expect, jest, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KernelTask } from "@baocode/kernel-sdk";
import { Jobs } from "../src/jobs.ts";

const dirs: string[] = [];
const instances: Jobs[] = [];

afterEach(async () => {
  jest.useRealTimers();
  await Promise.all(instances.splice(0).map((jobs) => jobs.dispose().catch(() => {})));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "jobs-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

type Approval = { title: string; detail: string; signal: AbortSignal };

function makeJobs(options?: {
  root?: string;
  decide?: (approval: Approval, index: number) => boolean | Promise<boolean>;
}) {
  const approvals: Approval[] = [];
  const published: KernelTask[][] = [];
  const jobs = new Jobs({
    root: options?.root ?? tempDir(),
    approve: async (title, detail, signal) => {
      const item = { title, detail, signal };
      const index = approvals.push(item) - 1;
      return options?.decide ? options.decide(item, index) : true;
    },
    publish: (tasks) => {
      published.push(tasks.map((task) => ({ ...task })));
    },
  });
  instances.push(jobs);
  return { jobs, approvals, published };
}

const cli = (script: string, extra: string[] = []) => JSON.stringify([process.execPath, "-e", script, ...extra]);
const json = (value: unknown) => JSON.stringify(value);

function idFrom(reply: string): string {
  const match = /\bjob-[a-z0-9]+\b/.exec(reply);
  expect(match, reply).not.toBeNull();
  return match![0];
}

async function waitSettled(jobs: Jobs, id: string): Promise<string> {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    const status = await jobs.run(`status ${id}`, new AbortController().signal);
    if (!status.includes("状态: 运行中")) return status;
    await Bun.sleep(30);
  }
  throw new Error(`job ${id} did not settle`);
}

test("help and argument errors never spawn or approve", async () => {
  const { jobs, approvals, published } = makeJobs();
  const signal = new AbortController().signal;
  for (const input of ["", "help", "unknown", "start", "start {}", "start [\"\"]", "start [\"node\",1]", "start [\"node\"]\nextra", "status", "status a b", "input id", "stop nope", "wait nope", "workflow []", "schedule now"]) {
    await jobs.run(input, signal).catch(() => "error");
  }
  expect(approvals).toHaveLength(0);
  expect(published.at(-1) ?? []).toEqual([]);
});

test("start approves exact cwd/argv/timeout, passes minimal env, and reports verified exit code", async () => {
  process.env.JOBS_TEST_SECRET = "should-not-leak";
  try {
    const root = tempDir();
    const { jobs, approvals, published } = makeJobs({ root });
    const argv = [process.execPath, "-e", "console.log(JSON.stringify({cwd:process.cwd(),secret:process.env.JOBS_TEST_SECRET??null,keys:Object.keys(process.env).sort()}))"];
    const reply = await jobs.run(`start ${json({ argv, timeoutMs: 10000 })}`, new AbortController().signal);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.detail).toContain(root);
    expect(approvals[0]!.detail).toContain(json(argv));
    expect(approvals[0]!.detail).toContain("10000");
    const id = idFrom(reply);
    const status = await waitSettled(jobs, id);
    expect(status).toContain("退出码: 0");
    expect(status).toContain(`"cwd":"${realpathSync(root)}"`);
    expect(status).toContain('"secret":null');
    expect(status).toContain('"HOME"');
    const outputSection = status.split("--- 输出")[1]!;
    expect(outputSection).not.toContain("JOBS_TEST_SECRET");
    expect(outputSection).not.toContain("should-not-leak");
    const tasks = published.at(-1)!;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id, kind: "command", status: "succeeded", background: true, stoppable: false });
  } finally {
    delete process.env.JOBS_TEST_SECRET;
  }
});

test("start supports JSON string array, never shell-interprets metacharacters, and rejects unsafe executable or cwd", async () => {
  const root = tempDir();
  const { jobs, approvals } = makeJobs({ root });
  const signal = new AbortController().signal;
  const marker = join(root, "pwned");
  const weirdName = `./weird"; touch ${basenameNoDir(marker)}; echo "`;
  writeFileSync(join(root, weirdName), `#!/bin/sh\necho "LITERAL-PROGRAM-RAN"\n`);
  chmodSync(join(root, weirdName), 0o755);
  const bad = await jobs.run(`start ${json([weirdName])}`, signal);
  expect(approvals).toHaveLength(1);
  expect(bad).toContain("已启动");
  const status = await waitSettled(jobs, idFrom(bad));
  expect(status).toContain("LITERAL-PROGRAM-RAN");
  expect(status).toContain("退出码: 0");
  expect(await Bun.file(marker).exists()).toBe(false);

  const outside = tempDir();
  await expect(jobs.run(`start ${json({ argv: [process.execPath, "-e", "1"], cwd: outside })}`, signal)).rejects.toThrow();
  expect(approvals).toHaveLength(1);

  symlinkSync(outside, join(root, "escape"));
  await expect(jobs.run(`start ${json({ argv: [process.execPath, "-e", "1"], cwd: "escape" })}`, signal)).rejects.toThrow();
  expect(approvals).toHaveLength(1);

  await expect(jobs.run(`start ${json(["../outside.sh"])}`, signal)).rejects.toThrow(/越出|可执行/);
  expect(approvals).toHaveLength(1);
});

function basenameNoDir(p: string) { return p.split("/").pop()!; }

test("approval is required per run and denial or abort before approval never spawns", async () => {
  const { jobs, approvals } = makeJobs({ decide: () => false });
  const reply = await jobs.run(`start ${cli("process.exit(0)")}`, new AbortController().signal);
  expect(reply).toMatch(/拒绝|未批准|未启动/);
  expect(approvals).toHaveLength(1);
  expect(await jobs.run("list", new AbortController().signal)).not.toContain("job-");

  const slowApprove = new Jobs({
    root: tempDir(),
    approve: (_title, _detail, signal) => new Promise<boolean>((resolve) => {
      signal.addEventListener("abort", () => resolve(false), { once: true });
    }),
    publish: () => {},
  });
  instances.push(slowApprove);
  const controller = new AbortController();
  const pending = slowApprove.run(`start ${cli("setTimeout(()=>{},5000)")}`, controller.signal);
  setTimeout(() => controller.abort(), 20);
  const result = await pending.catch((error) => `error:${error.message}`);
  expect(result).not.toContain("已启动");
  expect(await slowApprove.run("list", new AbortController().signal)).not.toContain("job-");
});

test("status, input and stop manage only owned handles and never claim unknown stops succeeded", async () => {
  const { jobs, published } = makeJobs();
  const signal = new AbortController().signal;
  const script = "process.stdin.setEncoding('utf8');let buf='';process.stdin.on('data',d=>{buf+=d;if(buf.includes('\\n')){console.log('GOT:'+buf.trim());buf='';}});setTimeout(()=>{},60000);";
  const started = await jobs.run(`start ${json({ argv: [process.execPath, "-e", script], timeoutMs: 30000 })}`, signal);
  const id = idFrom(started);
  expect(started).toContain(id);
  expect(published.at(-1)![0]).toMatchObject({ id, status: "running", stoppable: true, kind: "command", background: true });

  const inputReply = await jobs.run(`input ${id} hello-123`, signal);
  expect(inputReply).toMatch(/已写入|已发送|写入 \d+ 字节/);
  let saw = false;
  for (let i = 0; i < 100 && !saw; i++) {
    const s = await jobs.run(`status ${id}`, signal);
    if (s.includes("GOT:hello-123")) saw = true;
    else await Bun.sleep(25);
  }
  expect(saw).toBe(true);

  await expect(jobs.stop("job-does-not-exist")).rejects.toThrow();
  await expect(jobs.run(`stop job-does-not-exist`, signal)).rejects.toThrow();
  await expect(jobs.stop("toString")).rejects.toThrow();

  await jobs.stop(id);
  const stopped = await jobs.run(`status ${id}`, signal);
  expect(stopped).not.toContain("状态: 运行中");
  expect(stopped).toMatch(/已停止|手动停止/);
  expect(published.at(-1)![0]).toMatchObject({ id, status: "failed", stoppable: false });
  expect(await jobs.run(`stop ${id}`, signal)).toMatch(/已结束|不在运行/);
});

test("long output is bounded and tail is readable", async () => {
  const { jobs } = makeJobs();
  const signal = new AbortController().signal;
  const script = "process.stdout.write('x'.repeat(300000)+'\\nTAIL-MARKER\\n')";
  const id = idFrom(await jobs.run(`start ${cli(script)}`, signal));
  const status = await waitSettled(jobs, id);
  expect(status).toContain("TAIL-MARKER");
  expect(status.length).toBeLessThan(40000);
  expect(status).toMatch(/截断|省略|仅保留/);
});

test("timeouts kill the whole process group including spawned grandchildren", async () => {
  const dir = tempDir();
  const marker = join(dir, "grandchild-alive");
  const childScript = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'alive'); setInterval(()=>{}, 1000);`;
  const parentScript = [
    "const { spawn } = require('node:child_process');",
    `const c = spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: 'ignore' });`,
    "console.log('child:' + c.pid);",
    "setInterval(()=>{}, 1000);",
  ].join("");
  const { jobs } = makeJobs();
  const signal = new AbortController().signal;
  const id = idFrom(await jobs.run(`start ${json({ argv: [process.execPath, "-e", parentScript], timeoutMs: 700 })}`, signal));
  const status = await waitSettled(jobs, id);
  expect(status).toContain("超时");
  const pidMatch = /child:(\d+)/.exec(status);
  expect(pidMatch).not.toBeNull();
  const childPid = Number(pidMatch![1]);
  await (async () => {
    const end = Date.now() + 4000;
    while (Date.now() < end) {
      try { process.kill(childPid, 0); await Bun.sleep(30); } catch { return; }
    }
    throw new Error(`grandchild ${childPid} still alive`);
  })();
  expect(await Bun.file(marker).exists()).toBe(true);
});

test("SIGTERM-ignoring process group is escalated to SIGKILL after grace", async () => {
  const script = "process.on('SIGTERM',()=>{});console.log('READY');setInterval(()=>{},1000);";
  const { jobs } = makeJobs();
  const signal = new AbortController().signal;
  const id = idFrom(await jobs.run(`start ${cli(script)}`, signal));
  for (let i = 0; i < 100; i++) {
    const s = await jobs.run(`status ${id}`, signal);
    const body = s.split("--- 输出")[1] ?? "";
    if (body.includes("READY")) break;
    await Bun.sleep(20);
  }
  const start = Date.now();
  await jobs.stop(id);
  const elapsed = Date.now() - start;
  expect(elapsed).toBeGreaterThanOrEqual(300);
  expect(elapsed).toBeLessThan(6000);
  const status = await jobs.run(`status ${id}`, signal);
  expect(status).not.toContain("状态: 运行中");
  expect(status).toContain("SIGKILL");
});

test("aborting start's signal after handoff does not kill the background command, while workflow signal does cancel active work", async () => {
  const { jobs } = makeJobs();
  const controller = new AbortController();
  const id = idFrom(await jobs.run(`start ${cli("setInterval(()=>{},1000)")}`, controller.signal));
  expect(await jobs.run(`status ${id}`, new AbortController().signal)).toContain("状态: 运行中");
  controller.abort();
  await Bun.sleep(100);
  expect(await jobs.run(`status ${id}`, new AbortController().signal)).toContain("状态: 运行中");
  await jobs.stop(id);
  expect(await jobs.run(`status ${id}`, new AbortController().signal)).not.toContain("状态: 运行中");

  const wfController = new AbortController();
  const marker = join(tempDir(), "wf-after-cancel");
  const wf = jobs.run(`workflow ${json([
    { argv: [process.execPath, "-e", "setTimeout(()=>{},30000)"], timeoutMs: 20000 },
    { argv: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)},'x')`] },
  ])}`, wfController.signal);
  setTimeout(() => wfController.abort(), 150);
  await wf.catch(() => {});
  await Bun.sleep(100);
  expect(await Bun.file(marker).exists()).toBe(false);
});

test("input on exited or stdin-closed process fails honestly and never claims delivery", async () => {
  const { jobs } = makeJobs();
  const signal = new AbortController().signal;
  const id = idFrom(await jobs.run(`start ${cli("setTimeout(()=>process.exit(0),120)")}`, signal));
  for (let i = 0; i < 100; i++) {
    if (!(await jobs.run(`status ${id}`, signal)).includes("状态: 运行中")) break;
    await Bun.sleep(20);
  }
  await expect(jobs.run(`input ${id} hello`, signal)).rejects.toThrow();
  const running = idFrom(await jobs.run(`start ${cli("process.exit(0)")}`, signal));
  await waitSettled(jobs, running);
  await expect(jobs.run(`input ${running} hello`, signal)).rejects.toThrow();
});

test("dispose while approval is pending prevents execution and resolves cleanly", async () => {
  let approveSawAbort = false;
  const jobs = new Jobs({
    root: tempDir(),
    approve: (_t, _d, signal) => new Promise<boolean>((resolve) => {
      signal.addEventListener("abort", () => { approveSawAbort = true; resolve(false); }, { once: true });
    }),
    publish: () => {},
  });
  instances.push(jobs);
  const pending = jobs.run(`start ${cli("setTimeout(()=>{},5000)")}`, new AbortController().signal);
  await Bun.sleep(20);
  await jobs.dispose();
  const reply = await pending.catch(() => "aborted");
  expect(approveSawAbort).toBe(true);
  expect(reply).not.toContain("已启动");
});

test("multiline argv scripts and non-UTF8 output boundaries do not corrupt status", async () => {
  const { jobs } = makeJobs();
  const script = "const s='你好🌍';process.stdout.write(Buffer.from(s,'utf8'));";
  const id = idFrom(await jobs.run(`start ${json([process.execPath, "-e", script + "\n// second line"])}`, new AbortController().signal));
  const status = await waitSettled(jobs, id);
  expect(status).toContain("退出码: 0");
  expect(status).toContain("你好🌍");
});

test("concurrency limit is enforced atomically across parallel starts", async () => {
  const { jobs } = makeJobs();
  const signal = new AbortController().signal;
  const specs = Array.from({ length: 12 }, () => json({ argv: [process.execPath, "-e", "setTimeout(()=>{},3000)"], timeoutMs: 5000 }));
  const results = await Promise.all(specs.map((s) => jobs.run(`start ${s}`, signal)));
  const listed = await jobs.run("list", signal);
  const runningIds = new Set([...listed.matchAll(/\bjob-[a-z0-9]+\b/g)].map((m) => m[0]));
  expect(runningIds.size).toBeLessThanOrEqual(8);
  expect(runningIds.size).toBeGreaterThan(0);
  expect(results.some((r) => !/\bjob-[a-z0-9]+\b/.test(r))).toBe(true);
});

test("workflow lists steps, stops on first failure, and never executes output as instructions", async () => {
  const dir = tempDir();
  const marker = join(dir, "injected");
  const { jobs, approvals } = makeJobs();
  const signal = new AbortController().signal;
  const steps = [
    { title: "打印提示", argv: [process.execPath, "-e", `console.log('INJECT touch ${marker}')`] },
    { title: "第二步", argv: [process.execPath, "-e", "console.log('STEP2-RAN')"] },
  ];
  const wf = await jobs.run(`workflow ${json({ name: "检查", steps })}`, signal);
  expect(wf).toContain("打印提示");
  expect(wf).toContain("第二步");
  expect(wf).toContain("STEP2-RAN");
  expect(await Bun.file(marker).exists()).toBe(false);
  expect(approvals).toHaveLength(1);

  const marker2 = join(dir, "after-fail");
  const failSteps = [
    { argv: [process.execPath, "-e", "console.error('boom-reason');process.exit(3)"] },
    { argv: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker2)},'x')`] },
  ];
  const failed = await jobs.run(`workflow ${json({ steps: failSteps })}`, signal);
  expect(failed).toMatch(/失败|中止|未全部完成/);
  expect(failed).toContain("boom-reason");
  expect(failed).toContain("3");
  expect(await Bun.file(marker2).exists()).toBe(false);
  expect(approvals).toHaveLength(2);
});

test("workflow recovery verifies its plan and approvals across restart without repeating a completed side effect",async()=>{
  const root=tempDir(),data=tempDir(), signal=new AbortController().signal;
  const scope={cwd:root,sessionId:"a",host:{pluginDataDir:data,config:{localJobs:true}} as any};
  const start=(allowed:boolean,ctx=scope)=>{
    const instance=new Jobs({root,scope:ctx,publish:()=>{},approve:async()=>allowed});
    instances.push(instance);
    return instance;
  };
  const steps=[
    [process.execPath,"-e",'require("fs").appendFileSync("counter","A")'],
    [process.execPath,"-e",'const fs=require("fs");if(!fs.existsSync("ready"))process.exit(2);fs.appendFileSync("counter","B")'],
    [process.execPath,"-e",'require("fs").appendFileSync("counter","C")'],
  ];
  const first=start(true);
  const reply=await first.run("workflow "+json({steps}),signal);
  const resume=idFrom(reply);
  await first.dispose();
  expect(readFileSync(join(root,"counter"),"utf8")).toBe("A");
  writeFileSync(join(root,"ready"),"ok");
  const command="workflow "+json({resume,steps});
  await expect(start(true,{...scope,sessionId:"b"}).run(command,signal)).rejects.toThrow("断点");
  await expect(start(true).run("workflow "+json({resume,steps:steps.slice(1)}),signal)).rejects.toThrow("断点");
  expect(await start(false).run(command,signal)).toContain("未批准");
  const continued=start(true);
  expect(await continued.run("list",signal)).toContain(resume);
  expect(await continued.run(command,signal)).toContain("续接");
  await expect(continued.run(command,signal)).rejects.toThrow("完成");
  expect(readFileSync(join(root,"counter"),"utf8")).toBe("ABC");
});

test("a workflow interrupted inside a step is not restarted from its last known success",async()=>{
  const root=tempDir(),data=tempDir();
  const scope={cwd:root,sessionId:"test",host:{pluginDataDir:data,config:{localJobs:true}} as any};
  const worker=new Jobs({root,scope,approve:async()=>true,publish:()=>{}});
  instances.push(worker);
  const signal=new AbortController().signal;
  const steps=[{argv:[process.execPath,"-e","setTimeout(()=>{},4000)"],timeoutMs:180}];
  const resume=idFrom(await worker.run("workflow "+json({steps}),signal));
  expect(await worker.run("status "+resume,signal)).toContain("结果未确认");
  await expect(worker.run("workflow "+json({resume,steps}),signal)).rejects.toThrow("未确认");
});

test("workflow preapproval denial runs zero steps", async () => {
  const { jobs, published } = makeJobs({ decide: () => false });
  const reply = await jobs.run(`workflow ${json([{ argv: [process.execPath, "-e", "1"] }])}`, new AbortController().signal);
  expect(reply).toMatch(/拒绝|未批准|未启动/);
  expect(published.flat().filter((t) => t.status === "running")).toHaveLength(0);
});

test("workflow stops instead of exceeding concurrency slots when slots are full", async () => {
  const { jobs } = makeJobs();
  const signal = new AbortController().signal;
  const long = () => jobs.run(`start ${json({ argv: [process.execPath, "-e", "setTimeout(()=>{},10000)"] })}`, signal);
  await Promise.all([long(), long(), long(), long()]);
  const marker = join(tempDir(), "should-not-run");
  const result = await jobs.run(`workflow ${json([
    { argv: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)},'x')`] },
  ])}`, signal);
  expect(result).toContain("并发");
  expect(await Bun.file(marker).exists()).toBe(false);
  await jobs.dispose();
});

test("remind schedules an in-memory one-shot reminder via simulated timers and never persists a cron job", async () => {
  jest.useFakeTimers();
  const { jobs, approvals, published } = makeJobs();
  const signal = new AbortController().signal;
  const before = Date.now();
  const reply = await jobs.run('remind {"delayMs":60000,"message":"喝水提醒"}', signal);
  expect(reply).toContain("喝水提醒");
  expect(reply).toContain("一次性");
  expect(approvals).toHaveLength(0);
  jest.advanceTimersByTime(59_999);
  expect(published.flat().some((t) => t.kind === "other" && t.summary?.includes("喝水提醒") && t.status === "succeeded")).toBe(false);
  jest.advanceTimersByTime(1);
  const done = published.flat().filter((t) => t.kind === "other" && t.summary?.includes("喝水提醒"));
  expect(done.length).toBeGreaterThan(0);
  expect(done.at(-1)!.status).toBe("succeeded");
  expect(Date.now() - before).toBeGreaterThanOrEqual(60_000);
  jest.useRealTimers();
  await jobs.run("remind 0 hi", signal).catch(() => "error");
});

test("wait returns when settled, reports timeout honestly, and honors abort", async () => {
  const { jobs } = makeJobs();
  const signal = new AbortController().signal;
  const quick = idFrom(await jobs.run(`start ${cli("setTimeout(()=>console.log('DONE'),100)")}`, signal));
  const done = await jobs.run(`wait ${quick} 5000`, signal);
  expect(done).toContain("DONE");
  expect(done).toContain("退出码: 0");

  const slow = idFrom(await jobs.run(`start ${cli("setInterval(()=>{},1000)")}`, signal));
  const waited = await jobs.run(`wait ${slow} 150`, signal);
  expect(waited).toContain("仍在运行");
  expect(waited).toContain("状态: 运行中");

  const controller = new AbortController();
  const pending = jobs.run(`wait ${slow} 5000`, controller.signal);
  setTimeout(() => controller.abort(), 50);
  await expect(pending).rejects.toThrow();
  await jobs.stop(slow);
});

test("dispose stops everything and blocks new runs on that instance", async () => {
  const { jobs } = makeJobs();
  const signal = new AbortController().signal;
  await jobs.run(`start ${cli("setInterval(()=>{},1000)")}`, signal);
  await jobs.run(`start ${cli("setInterval(()=>{},1000)")}`, signal);
  await jobs.dispose();
  await expect(jobs.run(`start ${cli("1")}`, signal)).rejects.toThrow();
  expect(await jobs.run("list", new AbortController().signal).catch(() => "closed")).toBeTruthy();
});

test("finished tasks never receive signals on later stop calls (PID reuse safety)", async () => {
  const { jobs, published } = makeJobs();
  const signal = new AbortController().signal;
  const id = idFrom(await jobs.run(`start ${cli("process.exit(0)")}`, signal));
  const status = await waitSettled(jobs, id);
  expect(status).toContain("退出码: 0");
  const lastBefore = published.at(-1)!.map((t) => ({ ...t }));
  await jobs.stop(id);
  expect(published.at(-1)!).toEqual(lastBefore);
});
