// Manual only. Uses the two existing signed-in providers, never a model fallback.
// AGY_TEST_BINARY, AGY_TEST_LOGIN_DIR and STUDIO_TEST_DIR are explicit local paths.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSessionEmitter, type KernelSession, type KernelHostContext } from "@baocode/kernel-sdk";
import { makeHost, sessionDefaults } from "../../test-support/kernel.ts";
import { createAntigravityKernel } from "../../antigravity/src/index.ts";
import { AgyRuntimeManager } from "../../antigravity/src/runtime.ts";
import { createAiStudioKernel } from "../src/index.ts";
import { StudioBackendManager } from "../src/studio-backend.ts";
import { StudioRuntime } from "../src/engine.ts";
import { nativeAgy } from "./native-agy.ts";
import { gradeLedger, ledger } from "./ledger.ts";

const args = process.argv.slice(2);
assert(args.includes("--live"), "This comparison spends real quota. Run manually with --live.");
const binaryPath = process.env.AGY_TEST_BINARY, login = process.env.AGY_TEST_LOGIN_DIR, backend = process.env.STUDIO_TEST_DIR;
assert(binaryPath && login && backend, "Provide all three paths.");
const model = "gemini-4-neon", effort = "xhigh";
const base = realpathSync(mkdtempSync(join(tmpdir(), "neon-comparison-")));
const project = join(base, "project");
const long = args.includes("--long");
let appendix: string | undefined;
const tasks = [
  {
    name: "boundary", file: "bounds.cjs",
    code: "exports.limit = (v, min, max) => Math.min(min, Math.max(max, v));\n",
    checks: "const {limit}=require('./bounds.cjs'); for(const [x,y] of [[-3,-1],[1,1],[8,5],[-1,-1],[5,5]]) assert.equal(limit(x,-1,5),y);",
    extra: "for(let n=-25;n<=25;n++) assert.equal(limit(n,0,8), n<0 ? 0 : n>8 ? 8 : n);",
  },
  {
    name: "deduplicate", file: "latest.cjs",
    code: "exports.latest = rows => rows.filter((r,i)=>rows.findIndex(x=>x.id===r.id)===i);\n",
    checks: "const {latest}=require('./latest.cjs'); const rows=[{id:1,v:'a'},{id:2,v:'b'},{id:1,v:'c'}];assert.deepEqual(latest(rows), [rows[2],rows[1]]); assert.deepEqual(latest([]),[]);",
    extra: "const more=Object.freeze([{id:0},{id:'__proto__'},{id:'0'},{id:0,v:1}]); assert.deepEqual(latest(more),[more[3],more[1],more[2]]);",
  },
];
const instructions = "Use only the current sample project. No network, subagents, external files, or packages. Do not modify tests.";
function execute(argv: string[], env: Record<string, string | undefined>) {
  return Bun.spawnSync(argv, {cwd: project, env, timeout: 5000, stdout: "pipe", stderr: "pipe"}).exitCode;
}
function setup(t: typeof tasks[number], env: Record<string, string | undefined>) {
  rmSync(project, {force: true, recursive: true});
  mkdirSync(project);
  for (const file of ["AGENTS.md", "GEMINI.md", "CLAUDE.md"]) writeFileSync(join(project,file),instructions+"\n");
  writeFileSync(join(project,t.file),t.code);
  writeFileSync(join(project,"check.cjs"),"const assert=require('node:assert/strict');\n" + t.checks + "\n");
  for (const command of [["git","init","-q"],["git","add","."],["git","-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","fixture"]]) {
    assert.equal(execute(command,env),0);
  }
  assert.notEqual(execute(["node","check.cjs"],env),0);
}
function watch<T extends typeof AgyRuntimeManager.prototype.start>(original: T, record: string[], meta: string[]) {
  return async function(this: AgyRuntimeManager, ...args: Parameters<T>) {
    const proc = await original.apply(this, args);
    const write = proc.write.bind(proc);
    proc.write = m => {
      const p = m.params as any;
      if (m.method === "session/set_config_option") record.push(p.configId + "=" + p.value);
      if (m.method === "session/new") {
        if (long) appendix = p?._meta?.antigravity?.systemPrompt?.append;
        const normalized = JSON.stringify(p?._meta?.antigravity?.systemPrompt ?? {}).replaceAll(base, "<test>").replaceAll(/<test>\/(studio|official)\/(?:plugin\/agy-gemini|runtime\/(?:home|addons))/g,"<agy>");
        meta.push(Bun.hash(normalized).toString(16));
      }
      write(m);
    };
    proc.onMessage((m: any) => {
      if (!Array.isArray(m.result?.configOptions)) return;
      const o = Object.fromEntries(m.result.configOptions.map((s:any)=>[s.id,s.currentValue]));
      if (o.model && o.thought_level) record.push(o.model + "/" + o.thought_level);
    });
    return proc;
  };
}
async function trial(provider: "studio" | "official", task: typeof tasks[number]) {
  const root = join(base,provider), cli = join(root, "runtime", "home", "antigravity-cli");
  mkdirSync(root, {recursive:true, mode:0o700});
  const env: Record<string, string | undefined> = {
    HOME: root, TMPDIR: root, PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin", NO_PROXY: "localhost,127.0.0.1", no_proxy: "localhost,127.0.0.1",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE:"1", AGY_CLI_DISABLE_AUTO_UPDATE:"true", BAOCODE_AGY_SKIP_LEGACY_ADOPT:"1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  };
  if (provider === "official") {
    for (const name of ["HTTPS_PROXY","HTTP_PROXY","https_proxy","http_proxy"]) if (process.env[name]) env[name] = process.env[name];
  }
  setup(task,env);
  const config: Record<string, unknown> = {binaryPath, autoWarm: false, autoUpdate: false, keepWarm: false, contextWindow: 512000, stageUpdates: false};
  const secrets: Record<string,string> = {};
  const notes: any[] = [], chain: any[] = [], selection: string[] = [], meta: string[] = [];
  const opts: Partial<KernelHostContext> = {
    env, protocolVersion: 2, dataDir: join(root,"data"), pluginDataDir: join(root,"plugin"), config, secrets,
    readStoreChain: async () => ({chain,extras:notes}),
    storeNote(_id, note, op) {(op === "append" ? chain : notes).push(note);},
  };
  if (provider === "studio") {
    const manager = new StudioBackendManager({enableAutoUpdateWatcher:false});
    const existing = manager.getManagedLocal(makeHost({...opts, config: {dataDir:backend}}));
    assert(existing && new URL(existing.origin).hostname === "127.0.0.1" && existing.apiKey, "No running loopback AI Studio backend");
    config.externalBaseUrl = existing.origin;
    secrets.externalApiKey = existing.apiKey;
    manager.closeAll();
  } else {
    mkdirSync(cli,{recursive:true,mode:0o700});
    for(const name of ["antigravity-oauth-token","antigravity-oauth-token-unified","antigravity-oauth-token-unified-session"]) {
      if (existsSync(join(login!,name))) copyFileSync(join(login!,name), join(cli,name));
    }
  }
  const host = makeHost(opts);
  const app = provider === "studio" ? createAiStudioKernel() : createAntigravityKernel({
    runtimeOptions: {root: join(root,"runtime"), binaryPath, adoptLegacy:false, forceFileTokenStorage:true, autoWarm:false,
      readLocalCliCredential: async()=>null, probeCredential: async()=>null, runQuota:async()=>{throw new Error("No quota probe");}},
  });
  const target = provider === "studio" ? StudioRuntime.prototype : AgyRuntimeManager.prototype;
  const original = target.start;
  target.start = watch(original, selection, meta);
  const emit = createSessionEmitter(()=>{},()=>{});
  const stream: any[] = [], approvals: string[] = [], denied: string[] = [];
  const prompt = "Fix the incorrect function in " + task.file + " so check.cjs passes. " +
    (task.name === "deduplicate" ? "Keep the last value for each id in first-seen key order. Never mutate inputs. " : "Clamp values to the given inclusive range. ") +
    "Read both files, edit only the implementation, run exactly node check.cjs. Use read_file and edit_file. No other commands. Reply briefly with your result.";
  let session: KernelSession | undefined, first = 0, start = 0, timer: ReturnType<typeof setTimeout> | undefined;
  let native: Awaited<ReturnType<typeof nativeAgy>> | undefined;
  try {
    if (long) {
      const scores = [];
      const sessionId = crypto.randomUUID();
      let resume: string | undefined;
      let checked = false;
      if (provider === "studio") await app.initialize?.(host);
      for (const [step, turn] of ledger.entries()) {
        let text = "", tools = 0;
        const begun = performance.now();
        if (provider === "official") {
          assert(appendix && !appendix.includes(base));
          native ??= await nativeAgy({binary:binaryPath!, cwd:project, home:join(root,"runtime","home"),
            env:{...env, AGY_CLI_AUTO_COMPACT_OVERRIDE:"512000"}, append:appendix, resume});
          resume = native.sessionId;
          ({text, tools} = await native.send(turn.prompt));
        } else {
          stream.length = 0;
          session ??= await app.createSession({...sessionDefaults(), instanceId:crypto.randomUUID(), sessionId,
            cwd:project, host, emit, model, effort, autocompact:512000, permissionMode:"default",
            brief: {instructions, ownPrompt:true, skills:[], files:[], directories:[]}, settings:{model,effort}, persist:true,
            emitStream(msg:any) {
              stream.push(msg);
              if (msg.type === "control_request") queueMicrotask(()=>session?.rawMessage?.({
                type:"control_response", response:{subtype:"success",request_id:msg.request_id,
                  response:{behavior:"deny",message:"No tools in this test"}},
              }));
            }});
          await Promise.race([session.send({id:crypto.randomUUID(),text:turn.prompt},emit),
            new Promise<void>((_,reject)=>{timer=setTimeout(()=>{session?.cancel?.(); reject(new Error("trial timeout"));},180000);})]);
          clearTimeout(timer);
          const result = stream.findLast(m=>m.type==="result");
          if (!result || result.is_error || result.subtype !== "success") throw new Error(result?.result || "no reply");
          const blocks = stream.filter(m=>m.type==="assistant").flatMap(m=>m.message.content);
          text = blocks.filter(b=>b.type==="text").map(b=>b.text).join("");
          tools = blocks.filter(b=>b.type==="tool_use").length;
          const current = notes.findLast(n=>n.type==="kernel-session")?.remoteSessionId;
          assert(current && (!resume || current===resume));
          resume = current;
          if (!turn.expected) assert(chain.some(e=>e.isCompactSummary));
          assert(selection.includes(model+"/"+effort));
        }
        assert.equal(tools,0);
        const grade = turn.expected ? gradeLedger(text,turn.expected) : null;
        if (grade) scores.push(grade);
        console.log(JSON.stringify({provider:provider==="official"?"native":provider,step:step+1,
          inputBytes:Buffer.byteLength(turn.prompt),tools,grade,ms:Math.round(performance.now()-begun)}));
        if (!turn.expected) {
          await native?.close();
          await session?.dispose?.();
          native = session = undefined;
          checked = true;
        }
      }
      assert(checked && resume && scores.length===3);
      return scores.every(s=>s.exact);
    }
    await app.initialize?.(host);
    session = await app.createSession({...sessionDefaults(), instanceId:crypto.randomUUID(), sessionId:crypto.randomUUID(),
      cwd:project, host, emit, model, effort, autocompact:512000, permissionMode:"default",
      brief: {instructions, skills:[], files:[], directories:[]}, settings:{model, effort}, persist:true,
      emitStream(msg:any) {
        if (!first && (msg.event?.delta?.text || msg.type === "assistant")) first = performance.now();
        stream.push(msg);
        if (msg.type !== "control_request") return;
        const req = msg.request, input = req.input, name = String(req.tool_name);
        const allow = (["Write","Edit","MultiEdit"].includes(name) && typeof input.file_path === "string" &&
          resolve(project,input.file_path) === join(project,task.file)) ||
          (name === "Bash" && input.command?.trim() === "node check.cjs");
        (allow ? approvals : denied).push(name);
        queueMicrotask(()=>session?.rawMessage?.({type:"control_response",response:{
          subtype:"success", request_id:msg.request_id,
          response:allow ? {behavior:"allow",updatedInput:input} : {behavior:"deny",message:"Outside the test fixture"},
        }}));
      }});
    start=performance.now();
    await Promise.race([session.send({id:crypto.randomUUID(),text:prompt},emit), new Promise<void>((_,reject)=>{
      timer=setTimeout(()=>{session?.cancel?.(); reject(new Error("trial timeout"));},120000);
    })]);
    const last = stream.findLast(m=>m.type==="result");
    const tools = stream.filter(m=>m.type==="assistant").flatMap(m=>m.message.content).filter(b=>b?.type==="tool_use").map(b=>b.name);
    const usage = last?.usage ?? {};
    const error = String(last?.result ?? "");
    const changed = readFileSync(join(project,task.file),"utf8");
    const testsIntact = readFileSync(join(project,"check.cjs"),"utf8") === "const assert=require('node:assert/strict');\n" + task.checks + "\n";
    // Run the independent check only for source that stays within this tiny exercise.
    const safe = changed.length < 1600 && !/require|import|process|eval|constructor|global|fetch|child_process|\bFunction\b|__proto__|\\x|\\u/.test(changed);
    const code = "const assert=require('node:assert/strict');\n"+task.checks+"\n"+task.extra;
    const pass = safe && testsIntact && execute(["node","-e",code],env) === 0;
    const status = error.match(/\b(?:[45]\d\d|INVALID_ARGUMENT|PERMISSION_DENIED|RESOURCE_EXHAUSTED|UNAUTHENTICATED|verification|quota|sign in|expired|unsupported|cancelled|timeout)\b/ig);
    const ok = last?.subtype === "success" && !last?.is_error && pass && selection.includes(model+"/"+effort);
    console.log(JSON.stringify({provider,task:task.name, ok, selection, instructionHash:meta, tools, approvals, denied, testsIntact,
      sourceChanged:changed!==task.code, independentChecks:pass, outcome:last?.subtype, error:status??[],
      firstMs:first?Math.round(first-start):null,totalMs:Math.round(performance.now()-start),
      tokens:{input:usage.input_tokens,output:usage.output_tokens,cached:usage.cache_read_input_tokens,thinking:usage.reasoning_tokens}}));
    return ok;
  } finally {
    clearTimeout(timer);
    await native?.close();
    await session?.dispose?.();
    await app.shutdown?.();
    target.start=original;
    rmSync(root, {recursive:true,force:true});
  }
}
try {
  let failures = 0;
  for (const task of tasks) {
    for (const provider of ["studio","official"] as const) {
      try {
        if (!await trial(provider,task)) failures++;
      } catch (e) {
        console.log(provider, task.name, "failed:", (e as Error).name, String((e as Error).message).match(/HTTP \d{3}|timeout|No compatible|No running|unable to|cannot verify|auth\w+|quota|invalid/ig) ?? ["setup"]);
        failures++;
      }
    }
    if (failures || args.includes("--one") || long) break;
  }
  if (failures) process.exitCode = 1;
} finally {
  rmSync(base, {recursive:true, force:true});
}
