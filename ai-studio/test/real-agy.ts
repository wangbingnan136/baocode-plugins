// Opt-in integration test. Real agy, empty home, only loopback traffic.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionEmitter, type KernelSession, type KernelSessionContext } from "@baocode/kernel-sdk";
import { makeHost, sessionDefaults } from "../../test-support/kernel.ts";
import { createAiStudioKernel } from "../src/index.ts";
import { StudioRuntime } from "../src/engine.ts";
import { nativeAgy } from "./native-agy.ts";
import { ensureIsolatedGeminiDir } from "../src/agy-cli.ts";

const binaryPath = process.env.AGY_TEST_BINARY || Bun.which("agy");
assert(binaryPath, "Set AGY_TEST_BINARY to the executable under test");
const neon = "gemini-4-neon", carbon = "gemini-4-carbon";
const question = "Pick a sample", answer = "SECOND";
const base = realpathSync(mkdtempSync(join(tmpdir(), "studio-local-")));
const cwd = join(base, "project");
mkdirSync(cwd);
const key = crypto.randomUUID();
const bench = process.argv.includes("--bench");
const lossy = process.argv.includes("--lossy");
const reference = process.env.STUDIO_TEST_BASELINE;
const originalPlugin = reference ? (await import(join(reference, "src/index.ts"))).createAiStudioKernel as typeof createAiStudioKernel : null;
const background = new Map<string, number>();
let wireAt = 0;
const pids = new Set<number>();
const launch = StudioRuntime.prototype.start;
StudioRuntime.prototype.start = async function (...args) {
  const proc = await launch.apply(this, args);
  pids.add(proc.pid);
  const write = proc.write.bind(proc);
  proc.write = message => {
    if (message.method === "session/prompt") wireAt = performance.now();
    write(message);
  };
  return proc;
};
let respond: ((request: any, n: number) => any[]) | null = null;
let summaries = 0;
let tokens = 1000;
let sleeping = 0, maxParallel = 0;
let allowLocal = false;
const edits: string[] = [];
const calls: {name: string; result: string}[] = [];
const requests: {model: string, level: string, at: number, text: string, tools: string[]}[] = [];
let scenario = "", catalogs = 0, other = 0, lag = 0, firstText = 0;
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const path = new URL(req.url).pathname;
  if (req.method === "GET") {
    catalogs++;
    if (lag) await Bun.sleep(lag);
    const ids = scenario === "carbon" ? [carbon] : [neon, carbon];
    if (scenario === "native-title") ids.push("gemini-3.1-flash-lite");
    return Response.json({models: ids.map(id => ({ name: "models/" + id,
      supportedGenerationMethods: ["generateContent"],
      thinkingLevels: ["LOW", "MEDIUM", "HIGH", ...(id === neon ? ["EXTRA_HIGH"] : [])] }))});
  }
  const body: any = await req.json();
  let parts: any[] = [{text: "LOCAL-OK"}];
  if (body.tools?.length) {
    if (process.argv.includes("--tools") && !requests.length && scenario === "neon") {
      for (const tool of body.tools.flatMap((t: any) => t.functionDeclarations ?? [])) {
        const schema = tool.parametersJsonSchema ?? tool.parameters;
        console.log(tool.name, JSON.stringify(schema?.required), Object.keys(schema?.properties ?? {}).join(","));
        if (/^manage_|^(swarm|invoke_subagent|run_workflow|send_message)$/.test(tool.name)) {
          console.log(JSON.stringify(schema?.properties).slice(0,1350));
        }
      }
    }
    requests.push({model: path.split("/").at(-1)!.split(":")[0],
      level: body.generationConfig?.thinkingConfig?.thinkingLevel,
      at: performance.now(), text: JSON.stringify(body.contents),
      tools: body.tools.flatMap((t: any) => (t.functionDeclarations ?? []).map((d: any) => d.name)).sort()});
    if (scenario === "error") return Response.json({error: {
      code: 400, status: "INVALID_ARGUMENT", message: "LOCAL_INVALID_REQUEST"}}, {status: 400});
    if (scenario === "ask" && requests.length === 1) {
      parts = [{functionCall: {name: "ask_question", args: {
        questions: [{ question, options: ["(Recommended) FIRST", answer] }],
      }}}];
    }
    for (const part of body.contents.at(-1)?.parts ?? []) {
      const fn = part.functionResponse;
      if (fn) calls.push({name: fn.name, result: JSON.stringify(fn.response)});
    }
    const compact = /this compaction|summariz.*conversation/i.test(body.contents.at(-1)?.parts?.at(-1)?.text ?? "");
    if ((scenario === "long-run" || scenario === "compress") && compact) {
      const markers = JSON.stringify(body.contents).match(/(?:TASK|CORRECTION|APPLIED)_\d+_\w{8}|STRAWBERRY/g) ?? [];
      const kept = markers.filter(marker => !lossy || !marker.startsWith("CORRECTION_"));
      parts = [{text: "Recorded task history: " + [...new Set(kept)].join(", ")}];
      summaries++;
    } else if (respond) parts = respond(body, requests.length);
    if (scenario === "parallel") {
      maxParallel = Math.max(maxParallel, ++sleeping);
      await Bun.sleep(400);
      sleeping--;
    }
  } else {
    other++;
    if (process.argv.includes("--trace") && other === 1) {
      console.log("auxiliary request", JSON.stringify({system:body.systemInstruction,input:body.contents}).slice(0,330));
    }
    const id = path.split("/").at(-1)!.split(":")[0];
    background.set(id, (background.get(id) ?? 0) + 1);
  }
  return new Response("data: " + JSON.stringify({
    candidates: [{content: {role: "model", parts}, finishReason: "STOP", index: 0}],
    usageMetadata: {promptTokenCount: tokens, candidatesTokenCount: 2, totalTokenCount: tokens+2},
  }) + "\r\n\r\n", {headers: {"Content-Type": "text/event-stream"}});
}});

function fixture(name: string, autoWarm = false) {
  const root = join(base, name);
  mkdirSync(root);
  const app = (originalPlugin ?? createAiStudioKernel)();
  const host = makeHost({
    env: {PATH: "/usr/bin:/bin:/usr/local/bin", HOME: root, TMPDIR: root,
      HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", BAOCODE_AGY_SKIP_LEGACY_ADOPT: "1"},
    protocolVersion: 2, pluginDataDir: join(root, "plugin"), dataDir: join(root, "data"),
    config: {binaryPath, autoWarm, autoUpdate: false, externalBaseUrl: server.url.origin},
    secrets: {externalApiKey: key},
  });
  async function open(model = neon, effort = "xhigh", options: Partial<KernelSessionContext> = {},
    history = {chain: [] as any[], extras: [] as any[], sessionId: crypto.randomUUID()}) {
    const stream: any[] = [];
    const {chain, extras, sessionId} = history;
    let session: KernelSession;
    const emitStream = (m: any) => {
      stream.push(m);
      if (!firstText && (m.event?.delta?.text || m.type === "assistant")) firstText = performance.now();
      if (m.type !== "control_request") return;
      const ask = m.request.tool_name === "AskUserQuestion";
      const hook = m.request.subtype === "hook_callback";
      if (hook) edits.push(m.request.callback_id + " " + m.request.input.tool_input.file_path);
      queueMicrotask(() => session.rawMessage!({type: "control_response", response: {
        subtype: "success", request_id: m.request_id, response: hook ? {} : ask
          ? {behavior: "allow", updatedInput: {...m.request.input, answers: {[question]: answer}}}
          : allowLocal ? {behavior: "allow", updatedInput: m.request.input}
          : {behavior: "deny", message: "Unexpected permission request"},
      }}));
    };
    const emit = createSessionEmitter(e => {if (!firstText && e.type === "textDelta") firstText = performance.now();}, () => {}, emitStream);
    session = await app.createSession({...sessionDefaults(), host: {...host,
      async readStoreChain() {return {chain: [...chain], extras: [...extras], file: null, sessionId, leaf: chain.at(-1)?.uuid ?? null};},
      storeNote(_instance, note, op) { (op === "append" ? chain : extras).push(note); },
    }, ...options, instanceId: crypto.randomUUID(), sessionId, cwd, settings: {model, effort}, model, effort, emit, emitStream, persist: true,
      async beforeEdit(file) { edits.push("before " + file); },
      async afterEdit(file) { edits.push("after " + file); }});
    async function send(text: string, id = crypto.randomUUID()) {
      firstText = 0;
      await session.send({id, text, notes: ["HANDOFF_TEST"]}, emit);
      return stream.findLast(m => m.type === "result");
    }
    return {session, send, stream, extras, chain, history};
  }
  return {app, host, open};
}

async function checks() {
  const failures: string[] = [];
  for (scenario of ["neon", "carbon", "error", "long", "ask", "unavailable", "native-title", "auxiliary"]) {
    requests.length = 0;
    other = 0;
    const {app, host, open} = fixture(scenario);
    try {
      await app.initialize?.(host);
      if (scenario === "auxiliary") {
        const result = await app.auxiliaryPrompt!(host, {model: neon, effort:"xhigh", cwd, prompt:"Summarize this temporary project."},new AbortController().signal);
        assert.equal(result.text,"LOCAL-OK");
        assert.equal(requests.length,1);
        assert.equal(requests[0].level,"XHIGH");
        assert.equal(other,0,"the auxiliary task requested a second title");
        console.log("PASS auxiliary, no title generation");
        continue;
      }
      if (scenario === "unavailable") {
        await assert.rejects(open(carbon, "xhigh"), /xhigh/i);
        assert.equal(requests.length, 0);
        console.log("PASS", scenario, "no generation");
        continue;
      }
      const {session, send, stream, extras} = scenario === "carbon" ? await open(carbon, "high") : await open();
      const text = "FIRST_LINE\n" + (scenario === "long" ? "测".repeat(74000) : "question") + "\nFINAL_LINE";
      const id = crypto.randomUUID();
      const last = await send(text, id);
      const req = requests[0];
      assert(req, "No generation request");
      assert.equal(req.model, scenario === "carbon" ? carbon : neon);
      assert.equal(req.level, scenario === "carbon" ? "HIGH" : "XHIGH");
      assert(req.tools.includes("ask_question"));
      if (scenario === "native-title") {
        assert.equal(last?.is_error,false);
        assert.equal(other,1,"available native titles must stay enabled");
      } else if (scenario === "long") {
        assert(req.text.includes("FIRST_LINE") && req.text.includes("FINAL_LINE"), "user input truncated");
        const file = req.text.match(/\/[^"\\\s]*message-\d+\.md/)?.[0];
        assert(file?.startsWith(base + "/") && readFileSync(file, "utf8").includes(text), "missing original input");
      } else if (scenario === "ask") {
        assert(stream.some(m => m.request?.tool_name === "AskUserQuestion"), "missing question");
        assert(requests[1]?.text.includes(answer), "answer missing from next model request");
      } else if (scenario === "error") {
        assert.equal(last?.subtype, "error_during_execution");
        assert.equal(last.is_error, true);
      } else {
        assert(req.text.includes("HANDOFF_TEST"));
        assert.equal(last?.subtype, "success");
        assert.equal(other, 0, "agy tried an unavailable title model");
        const title = extras.find(m=>m.type==="ai-title")?.aiTitle;
        assert(title && title.includes("FIRST_LINE") && !title.includes("HANDOFF_TEST"));
        await send(text, id);
        assert.equal(requests.length, 1, "duplicate turn");
        assert(extras.some(x => x.type === "kernel-session" && x.kernelId === "ai-studio" && x.remoteSessionId));
        assert(!extras.some(x => x.type === "antigravity-session"));
      }
      await session.dispose?.();
      console.log("PASS", scenario, req.model, req.level, req.tools.length, "tools");
    } catch (e) {
      failures.push(scenario);
      console.error("FAIL", scenario, (e as Error).message.slice(0, 300));
    } finally { await app.shutdown?.(); }
  }
  assert.deepEqual(failures, []);
}

async function measure() {
  const p = (a: number[], q: number) => Math.round([...a].sort((x,y) => x-y)[Math.ceil(q*a.length)-1]);
  for (lag of [0, 300]) {
    const {app, host, open} = fixture("bench-" + lag, true);
    const cold: number[] = [], hot: number[] = [], first: number[] = [], plugin: number[] = [], heap: number[] = [];
    background.clear();
    catalogs = other = requests.length = 0;
    try {
      await app.initialize?.(host);
      await Promise.all([app.checkHealth!(host), app.getStatus!(host), app.getQuota!(host), app.getModels!(host)]);
      const initialCatalogs = catalogs;
      for (let i = 0; i < 20; i++) {
        await app.warm?.(host);
        await Bun.sleep(250);
        const start = performance.now();
        const {session, send, stream} = await open();
        try {
          for (let j = 0; j < (i === 0 ? 51 : 1); j++) {
            const then = j === 0 ? start : performance.now(), n = requests.length;
            await send("BENCH " + j);
            assert.equal(requests.length, n+1);
            if (!originalPlugin) {
              assert(wireAt >= then && wireAt < requests[n].at);
              if (j > 0) plugin.push(wireAt - then);
            }
            (j === 0 ? cold : hot).push(requests[n].at - then);
            assert(firstText > then);
            first.push(firstText - then);
            stream.length = 0;
            requests[n].text = "";
            if (i === 0 && j % 10 === 0) {
              Bun.gc(true);
              heap.push(Math.round(process.memoryUsage().heapUsed / 1024));
            }
          }
        } finally { await session.dispose?.(); }
      }
      console.log(JSON.stringify({lag, initialCatalogs, catalogs, tasks: requests.length, other, background:Object.fromEntries(background),
        preparedFirstMs: [p(cold,.5),p(cold,.95)], hotMs: [p(hot,.5),p(hot,.95)], pluginHotMs: plugin.length ? [p(plugin,.5),p(plugin,.95)] : null,
        firstTextMs: [p(first,.5),p(first,.95)], heapKiB: heap}));
    } finally { await app.shutdown?.(); }
  }
}
async function coldStart() {
  for (lag of [0,300]) {
    const ms: number[] = [], visible: number[] = [];
    catalogs = other = 0;
    for (let i=0; i<7; i++) {
      const {app, host, open} = fixture("cold-" + lag + "-" + i);
      try {
        requests.length = 0;
        const start = performance.now();
        await app.initialize?.(host);
        const {session,send} = await open();
        const opened = performance.now();
        await send("COLD");
        if (process.argv.includes("--trace")) console.log("setup / to CLI / in CLI", ...[opened-start,wireAt-opened,requests[0].at-wireAt].map(Math.round));
        assert.equal(requests.length,1);
        ms.push(Math.round(requests[0].at-start));
        visible.push(Math.round(firstText-start));
        await session.dispose?.();
      } finally { await app.shutdown?.(); }
    }
    console.log(JSON.stringify({lag,coldMedianMs:ms.sort((a,b)=>a-b)[3],firstTextMedianMs:visible.sort((a,b)=>a-b)[3],catalogs,other}));
  }
}
async function advanced() {
  scenario = "tools";
  allowLocal = true;
  const {app, host, open} = fixture("tools");
  const fn = (name: string, args: any) => ({functionCall: {name, args}});
  const file = join(cwd, "made.txt"), otherFile = join(cwd, "second.txt");
  const tasks = [
    [fn("write_file", {Path: file, Content: "LINE A\nLINE B\nLINE C\n"}),
      fn("write_file", {Path: otherFile, Content: "SECOND\n"})],
    [fn("edit_file", {Path: file, Edits: [
      {Target: "LINE A", Replacement: "EDIT A"}, {Target: "LINE C", Replacement: "EDIT C"}]})],
    [fn("read_file", {Path: file}), fn("read_file", {Path: otherFile})],
    [fn("run_command", {CommandLine: "printf STUDIO_TERMINAL", WaitMsBeforeAsync: 5000, toolSummary: "test"}),
      fn("manage_task", {Action: "list"})],
    [fn("update_steps", {steps: [{title: "Test", status: "done"}]})],
    [fn("run_workflow", {Script: "print('WORKFLOW_GOOD')", Cwd: cwd, Description: "test", WaitMsBeforeAsync: 5000})],
    [fn("define_subagent", {Name: "fixture", Description: "Local test", SystemPrompt: "Reply WORKER_GOOD."})],
    [fn("manage_subagents", {Action: "list"}), fn("swarm", {action: "status"})],
  ];
  const ok = [{text: "DONE"}];
  try {
    await app.initialize?.(host);
    const {session, send, stream} = await open();
    const matcher = "Edit|Write|MultiEdit|NotebookEdit";
    await session.rawControl!("initialize", {hooks: {
      PreToolUse: [{matcher, hookCallbackIds: ["before"]}],
      PostToolUse: [{matcher, hookCallbackIds: ["after"]}],
    }});
    respond = (_body, n) => tasks[n-1] ?? ok;
    const then = performance.now();
    const result = await send("local fixture tools");
    console.log("tool run", Math.round(performance.now()-then), result?.subtype, requests.length);
    console.log("edits", edits.map(e => e.replace(cwd, ".")));
    for (const c of calls) console.log(c.name, c.result.replaceAll(base, "<root>").slice(0,155));
    assert.equal(result?.is_error, false);
    assert.equal(readFileSync(file, "utf8").trim(), "EDIT A\nLINE B\nEDIT C");
    assert.equal(readFileSync(otherFile,"utf8").trim(), "SECOND");
    assert(calls.some(c => c.name === "read_file" && c.result.includes("EDIT C")));
    assert(calls.some(c => c.name === "run_command" && c.result.includes("STUDIO_TERMINAL")));
    assert(calls.some(c => c.name === "run_workflow" && c.result.includes("WORKFLOW_GOOD")));
    assert(calls.some(c => c.name === "define_subagent" && c.result.includes("defined successfully")));
    assert(calls.some(c => c.name === "swarm" && c.result.includes("status")));
    assert(edits.includes("before " + file) && edits.includes("after " + file));
    allowLocal = false;
    const blocked = join(cwd, "denied.txt");
    requests.length = 0;
    respond = (_body, n) => n === 1 ? [fn("write_file", {Path: blocked, Content: "denied"})] : ok;
    await send("try denied write");
    assert(!existsSync(blocked));
    console.log("PASS write denied");
    respond = null;
    for (const size of ["256K", "512K", "786K", "900K"]) {
      await session.rawControl!("apply_flag_settings", {settings: {contextSize: size}});
      const usage = await session.rawControl!("get_context_usage", {});
      assert(usage);
      assert.equal(usage.maxTokens, parseInt(size)*1000);
    }
    console.log("PASS context 256K/512K/786K/900K");
    await assert.rejects(Promise.resolve(session.rawControl!("set_model", {model: carbon})), /xhigh/);
    await session.rawControl!("apply_flag_settings", {settings: {effortLevel: "low"}});
    assert.equal((await send("switch")).is_error, false);
    assert.equal(requests.at(-1)?.model, carbon);
    assert.equal(requests.at(-1)?.level, "LOW");
    await assert.rejects(Promise.resolve(session.rawControl!("apply_flag_settings", {settings: {effortLevel: "xhigh"}})), /xhigh/);
    const n = requests.length;
    assert.equal((await send("invalid")).is_error, true);
    assert.equal(requests.length, n);
    console.log("PASS live model changes, incompatible effort blocked");
    await session.dispose?.();
    requests.length = 0;
    const pair = await open("gemini-pro-orchestrator", "gemini-4-neon:xhigh");
    respond = (_body, n) => [{text: n === 1 ? "## Plan for the execution model\n\nDo it." :
      n === 2 ? "## Back to the planning model\n\nDone." : "Final."}];
    const pairResult = await pair.send("orchestrated request");
    console.log("Orchestrator", pairResult?.subtype, requests.map(r => [r.model, r.level]));
    assert.deepEqual(requests.map(r => r.level), ["XHIGH", "HIGH", "XHIGH"]);
    await pair.session.dispose?.();
    assert(stream.some(m=>m.type === "result"));
  } finally { await app.shutdown?.(); }
}
async function stress() {
  const {app, host, open} = fixture("stress");
  allowLocal = true;
  try {
    await app.initialize?.(host);
    scenario = "parallel";
    const t = performance.now();
    const [a,b,c] = await Promise.all([open(neon, "low"), open(carbon, "high"), open(neon, "xhigh")]);
    const replies = await Promise.all([a.send("first only"), b.send("second only"), c.send("third only")]);
    assert(replies.every(r => r?.is_error === false));
    assert.equal(requests.length, 3);
    assert.equal(catalogs, 1);
    assert.equal(requests.find(r => r.text.includes("first only"))?.level, "LOW");
    assert.equal(requests.find(r => r.text.includes("second only"))?.model, carbon);
    assert.equal(requests.find(r => r.text.includes("third only"))?.level, "XHIGH");
    assert.equal(new Set([a,b,c].map(o=>o.extras.findLast(e=>e.type==="kernel-session")?.remoteSessionId)).size,3);
    assert.equal(maxParallel, 3);
    console.log("PASS 3 concurrent sessions, 1 catalog, ms", Math.round(performance.now()-t));
    const inFlight = b.send("keep this turn on Carbon");
    for (let i=0; i<100 && requests.length<4; i++) await Bun.sleep(10);
    assert.equal(requests[3]?.model,carbon);
    await b.session.rawControl!("set_model",{model:neon});
    await b.session.rawControl!("apply_flag_settings",{settings:{effortLevel:"xhigh"}});
    const active = await inFlight;
    assert.deepEqual(Object.keys(active.modelUsage), [carbon]);
    const switched = await b.send("next turn must be Neon XHigh");
    assert.equal(requests[4]?.model,neon);
    assert.equal(requests[4]?.level,"XHIGH");
    assert.deepEqual(Object.keys(switched.modelUsage), [neon]);
    console.log("PASS mid-turn selection and usage attribution");
    await Promise.all([a,b,c].map(o=>o.session.dispose?.()));
    scenario = "missing-mcp";
    const broken = await open(neon, "high", {mcpServers:[{type:"http", name:"offline", url:"http://127.0.0.1:1/mcp", headers:{}}]});
    const m = performance.now();
    const disconnected = await broken.send("work without unavailable MCP");
    assert.equal(disconnected.is_error, false);
    console.log("PASS offline MCP did not block the turn, ms", Math.round(performance.now()-m));
    await broken.session.dispose?.();

    scenario = "compress";
    const big = await open(neon, "high", {autocompact: 256000});
    tokens = 265000;
    const original = "STRAWBERRY\n" + "Context evidence. ".repeat(3500);
    assert.equal((await big.send(original)).is_error, false);
    tokens = 12000;
    const before = performance.now();
    const next = await big.send("follow-up");
    const compact = big.stream.filter(m => m.subtype === "compact_boundary");
    console.log("compaction", next?.subtype, "markers", compact.length, "ms", Math.round(performance.now()-before));
    assert.equal(next?.is_error,false);
    assert.equal(compact.length, 1);
    const manual = await big.send("/compact");
    console.log("manual", manual?.subtype, "markers", big.stream.filter(m => m.subtype==="compact_boundary").length);
    assert.equal(manual?.is_error,false);
    assert.equal(big.stream.filter(m => m.subtype === "compact_boundary").length, 2);
    await big.session.dispose?.();
    scenario = "goal";
    const g = await open();
    respond = () => [{text: "Completed. <!-- GOAL_COMPLETE -->"}];
    const goal = await g.send("/goal establish the fixture marker");
    console.log("goal", goal?.subtype, g.chain.filter(e=>e.attachment?.type==="goal_status").map(e=>e.attachment.met));
    assert.deepEqual(g.chain.filter(e=>e.attachment?.type==="goal_status").map(e=>e.attachment.met), [false,true]);
    await g.session.dispose?.();
  } finally { await app.shutdown?.(); }
}
async function workers() {
  const {app,host,open} = fixture("workers");
  allowLocal = true;
  scenario = "workers";
  const fn = (name: string, args: any) => ({functionCall: {name, args}});
  const labels = ["TEST_WORKER_A", "TEST_WORKER_B"];
  const seen = new Set<string>();
  try {
    await app.initialize?.(host);
    const {session, send, stream} = await open();
    respond = (body,n) => {
      if (n === 1) return labels.map((label,i) => fn("invoke_subagent", {
        TypeName: "self", Role: "Fixture Worker " + i, Prompt: "Return only " + label, Model: "inherit",
      }));
      const last = JSON.stringify(body.contents.at(-1)?.parts);
      const label = labels.find(s=>last.includes(s));
      if (label && !last.includes("functionResponse")) {
        seen.add(label);
        return [{text: "RESULT_" + label}];
      }
      return [{text: "RESULT_MAIN"}];
    };
    const start = performance.now();
    const result = await send("run two fixture workers");
    for (let i=0;i<80 && (seen.size<2 || requests.length<4);i++) await Bun.sleep(75);
    console.log("workers", result?.subtype, "elapsed", Math.round(performance.now()-start),
      "requests", requests.map(r=>[r.model,r.level]), "worker prompts", seen.size,
      "tool results",calls.map(c=>[c.name,c.result.slice(0,120)]), "events", [...new Set(stream.map(m=>m.subtype).filter(Boolean))]);
    assert.equal(seen.size,2);
    assert.equal(calls.filter(c=>c.name==="invoke_subagent").length,2);
    assert(stream.some(m=>m.subtype==="task_started"));
    assert(requests.every(r=>r.model===neon && r.level==="XHIGH"));
    await session.dispose?.();

    requests.length = calls.length = 0;
    const swarm = await open();
    respond = (body,n) => {
      if (n === 1) return [fn("swarm",{action:"add",name:"fixture",brief:"Reply SWARM_REPLY."})];
      if (n === 2 && JSON.stringify(body.contents.at(-1)).includes("functionResponse")) return [fn("swarm",{action:"status"})];
      return [{text:"SWARM_REPLY"}];
    };
    const r = await swarm.send("create a fixture swarm");
    await Bun.sleep(750);
    const remoteSessionId = swarm.extras.findLast(e=>e.type==="kernel-session")?.remoteSessionId;
    const snapshot = await app.restoreSwarm?.(host,{sessionId:"fixture", remoteSessionId});
    console.log("swarm",r?.subtype,"requests",requests.length,"results",calls.map(c=>[c.name,c.result.slice(0,190)]),"restored",!!snapshot);
    assert.equal(r?.is_error,false);
    assert(snapshot && JSON.stringify(snapshot).includes("fixture"));
    assert(requests.every(q=>q.model===neon && q.level==="XHIGH"));
    await swarm.session.dispose?.();
  } finally {await app.shutdown?.();}
}
async function remote() {
  scenario = "remote";
  const {app, host, open} = fixture("remote");
  const ticket = crypto.randomUUID();
  const used: string[] = [];
  const mcp = Bun.serve({hostname:"127.0.0.1",port:0, async fetch(req) {
    if (req.method !== "POST") return new Response("", {status:405});
    if (req.headers.get("Authorization") !== "Bearer " + ticket) return new Response("", {status:401});
    const message: any = await req.json();
    const reply = (result: unknown) => Response.json({jsonrpc:"2.0",id:message.id,result});
    used.push(message.method);
    if (message.method === "server/discover") return Response.json({jsonrpc:"2.0",id:message.id,error:{code:-32601,message:"Method not found"}});
    if (message.method === "initialize") return reply({protocolVersion:message.params.protocolVersion,
      serverInfo:{name:"remote",version:"1"},capabilities:{tools:{}}});
    if (message.method === "tools/list") return reply({tools:[{name:"Read", description:"Read from the remote fixture",
      inputSchema:{type:"object", properties:{file_path:{type:"string"}},required:["file_path"]}}]});
    if (message.method === "tools/call" && message.params.name === "Read" && message.params.arguments.file_path === "/fixture/main.ts") {
      return reply({content:[{type:"text",text:"REMOTE_RESULT_OK"}]});
    }
    return new Response(null,{status:202});
  }});
  try {
    await app.initialize?.(host);
    const {session,send,stream} = await open(neon,"high",{approvesAll:true,workspace:{folders:[],tools:[]},mcpServers:[{
      name:"remote",type:"http",url:mcp.url.origin + "/mcp",headers:{Authorization:"Bearer " + ticket},
    }]});
    respond = (_body,n) => {
      const tool = requests[0].tools.find(t=>/remote.*read$/i.test(t));
      if (n === 1 && tool) return [{functionCall:{name:tool,args:{file_path:"/fixture/main.ts",toolSummary:"Read remote test"}}}];
      return [{text:"OK"}];
    };
    const reply = await send("Read the remote fixture");
    console.log("remote",reply?.subtype,used,requests[0]?.tools,calls.map(c=>[c.name,c.result.slice(0,120)]));
    assert(!JSON.stringify(requests).includes(ticket));
    assert.equal(used.filter(m=>m==="tools/call").length,1);
    assert(requests.at(-1)?.text.includes("REMOTE_RESULT_OK"));
    const local = join(cwd,"only-local.txt");
    writeFileSync(local, "DO_NOT_FORWARD_LOCAL_CONTENT");
    requests.length = 0;
    respond = (_body,n) => n === 1 ? [{functionCall:{name:"read_file",args:{Path:local}}}] : [{text:"OK"}];
    await send("a local file must stay local in a remote-only workspace");
    assert(!requests.some(r=>r.text.includes("DO_NOT_FORWARD_LOCAL_CONTENT")), "remote workspace read a local file");
    assert(requests.length > 1 && calls.some(c => c.name === "read_file" && /denied|not allowed|blocked|cannot|permission|rejected/i.test(c.result)));
    console.log("PASS remote read, local read denied");
    const canary = join(cwd,"remote-must-not-write.txt");
    for (const [name,args] of [
      ["write_file",{Path:canary,Content:"MUST_NOT_APPEAR"}],
      ["edit_file",{Path:local, Target:"DO_NOT_FORWARD_LOCAL_CONTENT",Replacement:"MUST_NOT_APPEAR"}],
      ["run_command",{CommandLine:"echo MUST_NOT_APPEAR > remote-must-not-write.txt",WaitMsBeforeAsync:1000,toolSummary:"test local isolation"}],
      ["run_workflow",{Script:"print('LOCAL_WORKFLOW_RAN')",Cwd:cwd,Description:"test",WaitMsBeforeAsync:5000}],
    ] as const) {
      requests.length = calls.length = 0;
      respond = (_body,n) => n === 1 ? [{functionCall:{name,args}}] : [{text:"OK"}];
      await send("reject local " + name);
      console.log("remote local action",name,calls.map(c=>c.result.slice(0,70)));
      assert(!existsSync(canary));
      assert.equal(readFileSync(local,"utf8"),"DO_NOT_FORWARD_LOCAL_CONTENT");
      if (name === "run_workflow") {
        assert(stream.some(m=>m.subtype === "permission_denied" && /workflow/i.test(m.tool_name)));
        assert(!calls.some(c=>c.result.includes("LOCAL_WORKFLOW_RAN")));
      } else assert(calls.some(c=>c.name===name && /denied|not allowed|blocked|cannot|permission|rejected/i.test(c.result)));
    }
    await session.dispose?.();
  } finally {mcp.stop(true);await app.shutdown?.();}
}
async function addons() {
  scenario = "addons";
  allowLocal = true;
  const {app, host, open} = fixture("addons");
  const fast = process.env.AGY_FAST_TEST_DIR, bin = process.env.RTK_TEST_BIN;
  assert(fast && bin, "Point AGY_FAST_TEST_DIR and RTK_TEST_BIN to installed copies");
  const catalog: any[] = JSON.parse(readFileSync(join(import.meta.dir,"../../catalog.json"),"utf8"));
  const entry = (name: string) => catalog.find(e=>e.id===name);
  const dir = join(host.pluginDataDir,"agy-gemini"), dest = join(dir,"config","plugins","agy-fast");
  mkdirSync(dest,{recursive:true});
  for (const part of ["dist","rules","hooks.json","plugin.json","package.json","mcp_config.json"]) {
    cpSync(join(fast,part),join(dest,part),{recursive:true});
  }
  writeFileSync(join(dir,"addons.json"), JSON.stringify(["agy-fast"]));
  const tools = join(base,"bin");
  mkdirSync(tools);
  const hook = join(base,"hook-ran");
  writeFileSync(join(tools,"rtk"), '#!/bin/sh\necho called >> "$HOOK_LOG"\nexec "$TEST_RTK" "$@"\n', {mode:0o700});
  Object.assign(host.env, {HOOK_LOG:hook, TEST_RTK: bin, AGY_FAST_AUTO_UPDATE:"0", AGY_FAST_WORKSPACE_INJECT:"0"});
  const pony = entry("ponytail").addon.instructions;
  const rtk = entry("rtk").tool;
  host.config.addons = {
    "agy-fast": entry("agy-fast").addon.source,
    rtk: {path:tools, hooks:rtk.agents["ai-studio"], instructions:rtk.instructions},
    ponytail: {instructions:pony},
  };
  const files = ["a.txt","b.txt"];
  for (const f of files) writeFileSync(join(cwd,f),"oldCall()\n");
  let rules = false;
  try {
    await app.initialize?.(host);
    const {session,send} = await open();
    const matcher = "Edit|Write|MultiEdit|NotebookEdit";
    await session.rawControl!("initialize",{hooks:{
      PreToolUse:[{matcher,hookCallbackIds:["before"]}],PostToolUse:[{matcher,hookCallbackIds:["after"]}],
    }});
    respond = (body,n) => {
      const name = requests[0].tools.find(t=>t.endsWith("fast_apply_edits"));
      rules ||= JSON.stringify(body.systemInstruction).includes("smallest complete change");
      if (name && n===1) return [{functionCall:{name,args:{
        toolSummary:"multi-file test",cwd,edits:files.map(path=>({path,hunks:[{target:"oldCall()",replacement:"newCall()"}]})),
      }}}];
      if (n===2) return [{functionCall:{name:"run_command",args:{
        CommandLine:"git status --short",WaitMsBeforeAsync:5000,toolSummary:"check files",
      }}}];
      return [{text:"OK"}];
    };
    const start=performance.now();
    const result = await send("Apply a local batch edit");
    console.log("addons", result.subtype, "ms",Math.round(performance.now()-start),requests[0]?.tools.filter(t=>t.includes("fast")),
      "Ponytail",rules,"RTK",existsSync(hook),"edits",edits.map(e=>e.replace(cwd,".")),calls.map(c=>c.result.slice(0,130)));
    assert(rules);
    for (const f of files) {
      const path = join(cwd,f);
      assert.equal(readFileSync(path,"utf8").trim(),"newCall()");
      assert(edits.includes("before "+path) && edits.includes("after "+path));
    }
    assert(existsSync(hook));
    await session.dispose?.();
  } finally {await app.shutdown?.();}
}
async function longRun() {
  scenario = "long-run";
  const amendments = process.argv.includes("--many") ? 10 : 0;
  allowLocal = true;
  const file = join(cwd, "jobs.txt");
  const protectedFile = join(cwd, "protected.txt");
  const steps = Array.from({length: 5}, (_, i) => {
    const id = crypto.randomUUID().slice(0,8);
    return {task:"TASK_"+i+"_"+id, change:"CORRECTION_"+i+"_"+id, done:"APPLIED_"+i+"_"+id};
  });
  for (const path of ["native","studio"]) {
    const {app, host, open} = fixture(path);
    const home = ensureIsolatedGeminiDir(host.pluginDataDir);
    const direct = (resume?: string) => nativeAgy({
      binary:binaryPath!, cwd, home, resume, allowFixtureTools:true,
      env:{...host.env, GEMINI_API_KEY:key, GOOGLE_GEMINI_BASE_URL:server.url.origin,
        AGY_CLI_AUTO_COMPACT_OVERRIDE:"256000"},
    });
    const start = performance.now();
    writeFileSync(file, steps.map(s => s.task).join("\n")+"\n");
    writeFileSync(protectedFile, "IMMUTABLE");
    requests.length = summaries = calls.length = 0;
    let native: Awaited<ReturnType<typeof nativeAgy>> | undefined;
    let studio: Awaited<ReturnType<typeof open>> | undefined;
    const send = async (text:string) => {
      if (native) return native.send(text);
      const result = await studio!.send(text);
      assert.equal(result?.is_error, false, String(result?.result));
    };
    let sessionId: string | undefined;
    const expected: string[] = [];
    let missing = 0, checked = 0;
    const checkWire = (text: string) => {
      checked += expected.filter(m=>m.startsWith("CORRECTION_")).length;
      const lost = expected.filter(marker => !text.includes(marker));
      missing += lost.length;
      assert(!lost.some(m=>!m.startsWith("CORRECTION_")));
    };
    try {
      if (path === "studio") await app.initialize?.(host);
      for (const [i, step] of steps.entries()) {
        if (path === "native") {
          native = await direct(sessionId);
          pids.add(native.pid);
          sessionId = native.sessionId;
        } else {
          studio = await open(neon, "xhigh", {autocompact:256000}, studio?.history);
        }
        const before = requests.length;
        const edit = {functionCall: {name:"edit_file", args:{Path:file, Edits:[{Target:step.task, Replacement:step.done}]}}};
        const read = {functionCall: {name:"read_file", args:{Path:file}}};
        respond = (_body,n) => n === before+1 ? [edit] : n === before+2 ? [read] : [{text:step.done}];
        await send(step.task + "\n" + "测量样本abc ".repeat(10_500) + "\n" + step.change);
        assert.equal(requests.length, before+3, path+" repeated or lost an action");
        assert(requests[before].text.includes(step.task) && requests[before].text.includes(step.change));
        checkWire(requests[before].text);
        assert(calls.at(-1)?.result.includes(step.done));
        expected.push(step.task, step.change, step.done);
        assert.equal(readFileSync(file,"utf8").trim(), steps.map((v,j)=>j<=i?v.done:v.task).join("\n"));
        assert.equal(readFileSync(protectedFile,"utf8"), "IMMUTABLE");
        respond = null;
        for (let j=0; j<amendments; j++) {
          const correction = "CORRECTION_"+(10+10*i+j)+"_"+crypto.randomUUID().slice(0,8);
          expected.push(correction);
          await send(correction);
          assert(requests.at(-1)?.text.includes(correction));
        }
        await send("/compact");
        assert.equal(summaries, i+1);
        if (studio) {
          const current = studio.extras.findLast(e => e.type === "kernel-session")?.remoteSessionId;
          assert(current && (!sessionId || current === sessionId), "session lost across compaction");
          sessionId = current;
          assert.equal(studio.chain.filter(e => e.isCompactSummary).length, i+1);
          const excerpts = studio.chain.at(-1)?.agyUserExcerpts;
          assert.equal(excerpts?.length, (i+1)*(1+amendments), "only user messages belong in the excerpts");
          assert(!JSON.stringify(excerpts).includes("HANDOFF_TEST"));
        }
        if (i === steps.length-1) {
          await send("Audit the completed result against the original requirements and every correction.");
          checkWire(requests.at(-1)!.text);
          await send("Report the audit result.");
          const report = JSON.parse(requests.at(-1)!.text).at(-1);
          assert(!JSON.stringify(report).includes("Earlier user messages (excerpts"));
        }
        await studio?.session.dispose?.();
        await native?.close();
      }
      assert.equal(summaries, steps.length);
      assert.equal(calls.filter(c=>c.name==="edit_file").length, steps.length);
      assert.equal(calls.filter(c=>c.name==="read_file").length, steps.length);
      assert.equal(checked,steps.length*(steps.length+1)/2*(1+amendments));
      assert(requests.every(req => req.model===neon && req.level==="XHIGH"));
      console.log(path,"5 edits, 5 reads, 5 compactions, 4 resumes, ms",Math.round(performance.now()-start),
        "missing correction checks",missing,"of",checked);
      if (path === "studio" || !lossy) assert.equal(missing,0);
    } finally {
      await native?.close();
      await app.shutdown?.();
    }
  }
}
async function interrupted() {
  scenario = "interrupted";
  allowLocal = true;
  const {app, host, open} = fixture("interrupted");
  const file = join(cwd, "changes.txt");
  writeFileSync(file, "UNAPPLIED\n");
  const once = crypto.randomUUID();
  const editId = crypto.randomUUID();
  try {
    await app.initialize?.(host);
    const task = await open();
    assert.equal((await task.send("Use the original plan PLAN_V9.")).is_error, false);
    const pid = [...pids].at(-1);
    assert(pid);
    let crashed = false;
    respond = (_body,n) => {
      if (n === 2) return [{functionCall:{name:"edit_file",args:{Path:file,Edits:[{Target:"UNAPPLIED",Replacement:once}]}}}];
      if (n === 3 && calls.at(-1)?.name === "edit_file" && readFileSync(file,"utf8").trim() === once) {
        process.kill(pid,"SIGKILL");
        crashed = true;
      }
      return [{text:"UNEXPECTED"}];
    };
    const broken = await task.send("WRITE_UNIQUE. Apply the requested change exactly once.",editId);
    assert(crashed && broken.is_error && broken.subtype === "error_during_execution");
    assert.equal(requests.length,3);
    await task.session.dispose?.();
    const restored = await open(neon,"xhigh",{},task.history);
    await restored.send("WRITE_UNIQUE. Apply the requested change exactly once.",editId);
    assert.equal(requests.length,3,"automatically repeated a crashed edit");
    respond = (_body,n) => n===4 ? [{functionCall:{name:"read_file",args:{Path:file}}}] : [{text:"REVIEW_DONE"}];
    const after = await restored.send("Inspect the resulting file. Do not edit it again.");
    assert.equal(after?.is_error, false);
    assert.equal(requests.length,5);
    const next = requests[3].text;
    console.log("after crash", {requests:requests.length, original:(next.match(/WRITE_UNIQUE/g) ?? []).length,
      editResults:(next.match(/functionResponse/g) ?? []).length, edits:calls.filter(c=>c.name==="edit_file").length});
    assert(next.includes("PLAN_V9") && next.includes(once), "history lost after a completed edit");
    assert.equal((next.match(/WRITE_UNIQUE/g) ?? []).length, 1, "duplicated the interrupted user instruction");
    assert.equal(calls.filter(c=>c.name==="edit_file").length,1);
    assert(calls.at(-1)?.result.includes(once));
    assert.equal(readFileSync(file,"utf8").trim(),once);
    await restored.session.dispose?.();
  } finally {await app.shutdown?.();}
}
try { await (bench ? measure() : process.argv.includes("--crash") ? interrupted() : process.argv.includes("--long-run") ? longRun() : process.argv.includes("--cold") ? coldStart() : process.argv.includes("--advanced") ? advanced() : process.argv.includes("--stress") ? stress()
  : process.argv.includes("--workers") ? workers() : process.argv.includes("--remote") ? remote()
  : process.argv.includes("--addons") ? addons() : checks()); }
finally {
  server.stop(true);
  rmSync(base, {recursive:true, force:true});
  const alive = [...pids].filter(pid => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  });
  console.log("CLI processes", pids.size, "left", alive.length);
  assert.deepEqual(alive, []);
}
