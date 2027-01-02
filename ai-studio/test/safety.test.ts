import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeHost, sessionDefaults } from "../../test-support/kernel.ts";
import { createSessionEmitter } from "@baocode/kernel-sdk";
import { ensureIsolatedGeminiDir, parseAgyModelsOutput, probeAgyModels, probeAgyVersion } from "../src/agy-cli.ts";
import { createAiStudioKernel } from "../src/index.ts";
import { buildStudioModelList } from "../src/models.ts";
import { StudioBackendManager } from "../src/studio-backend.ts";
import { buildAiStudioStatusPanel } from "../src/status.ts";
import { StudioEngine } from "../src/engine.ts";
import { acquireStudioUse } from "../vendor/magpie-studio/studio-updates.mjs";

const neon = "gemini-4-neon";
const agyModels = parseAgyModelsOutput(neon + "-high\tNeon (High)");

test.skipIf(process.platform === "win32")("read-only probes never launch agy's background updater", async () => {
  const root = mkdtempSync(join(tmpdir(),"studio-probe-"));
  const file = join(root,"fixture");
  try {
    writeFileSync(file, '#!/bin/sh\n[ "$AGY_CLI_DISABLE_AUTO_UPDATE" = true ] || exit 13\nif [ "$1" = models ]; then echo gemini-4-neon-high; else echo 1.6.7; fi\n',{mode:0o700});
    const env = {HOME:root,PATH:"/usr/bin:/bin"};
    expect((await probeAgyVersion(file,env)).version).toBe("1.6.7");
    const models = await probeAgyModels({executable:file,env,apiBaseUrl:"http://127.0.0.1:1",apiKey:"test"});
    expect(models?.get(neon)?.efforts).toEqual(["high"]);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test("an empty model intersection never exposes the entire CLI catalog", () => {
  expect(buildStudioModelList({ studioModels: [], gatewayModelIds: ["gemini-helium"], agyModels }).models).toEqual([]);
  expect(buildStudioModelList({ studioModels: [], gatewayModelIds: [], agyModels }).models).toEqual([]);
});

test("no common thinking level makes that model unavailable", () => {
  const result = buildStudioModelList({
    agyModels, gatewayModelIds: [neon],
    studioModels: [{id: neon, name: "Neon", reasoning: true, thinkingLevels: ["low"],
      contextLimit: 1000000, outputLimit: 65536, imageInput: true, videoInput: true, imageOutput: false, toolcall: true}],
  });
  expect(result.models).toEqual([]);
  expect(result.effortsByModel?.[neon]).toBeUndefined();
});

test("malformed and non-object settings are never overwritten", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-config-"));
  try {
    const file = join(ensureIsolatedGeminiDir(dir), "antigravity-cli", "settings.json");
    for (const bad of ['{"unfinished":', "[]", "null", ""]) {
      writeFileSync(file, bad);
      expect(() => ensureIsolatedGeminiDir(dir)).toThrow();
      expect(readFileSync(file, "utf8")).toBe(bad);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("health, status, quota and picker share an external catalog request, isolated by key", async () => {
  const hits: string[] = [];
  const server = Bun.serve({port: 0, hostname: "127.0.0.1", async fetch(request) {
    hits.push(new URL(request.url).pathname);
    const id = request.headers.get("x-goog-api-key") === "second" ? "gemini-4-carbon" : neon;
    await Bun.sleep(15);
    return Response.json({models: [{name: "models/" + id, thinkingLevels: ["high"]}]});
  }});
  let probes = 0;
  const app = createAiStudioKernel({
    probeModels: async () => parseAgyModelsOutput(neon + "-high\tNeon\ngemini-4-carbon-high\tCarbon"),
    resolveBinary: () => ({path: process.execPath, source: "custom"}),
    probeVersion: async () => { probes++; return {version: "1.6.7"}; },
  });
  const host = makeHost({ config: {externalBaseUrl: server.url.origin}, secrets: {externalApiKey: "first"} });
  try {
    const [, , , list] = await Promise.all([app.checkHealth!(host), app.getStatus!(host), app.getQuota!(host), app.getModels!(host)]);
    expect(list.models.map(m => m.id)).toEqual([neon]);
    expect(hits).toEqual(["/v1beta/models"]);
    expect(probes).toBe(1);
    const other = await app.getModels!({...host, secrets: {externalApiKey: "second"}});
    expect(other.models.map(m => m.id)).toEqual(["gemini-4-carbon"]);
    expect(hits).toHaveLength(2);
  } finally {
    await app.shutdown?.();
    server.stop(true);
  }
});

test("an invalid proxy keeps a running account visible; proxy credentials stay out of status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-status-"));
  const local = {origin: "http://127.0.0.1:2048", port: 2048, baseURL: "http://127.0.0.1:2048/v1",
    dataDir: dir, apiKey: "dummy", adminUsername: "admin", adminPassword: "dummy"};
  const backend = new StudioBackendManager({testHooks:{
    localStudio: () => local, studioStatus: async () => ({status:"running"}),
    studioAccounts: async () => [{id:"a", state:"ready"}],
    studioAdmin: async () => ({}), dailyUsageWindows: async () => [],
    studioProxy: async () => ({active:"https://example:fixture-password@localhost:8443",source:"saved"}),
  }});
  try {
    const snapshot = await backend.getSnapshot(makeHost({config:{dataDir:dir,proxy:"bad address"}}));
    expect(snapshot.state).toEqual("running");
    expect(snapshot.error).toMatch(/proxy/i);
    const panel = buildAiStudioStatusPanel({backend:snapshot, agy:{path:"fake",source:"custom"}, agyVersion:"test"});
    expect(panel.setupStage).toBe("error");
    expect(JSON.stringify(panel)).not.toContain("Backend offline");
    const withProxy = await backend.getSnapshot(makeHost({config:{dataDir:dir}}));
    expect(withProxy.proxySummary).not.toContain("fixture-password");
  } finally {backend.closeAll();rmSync(dir,{force:true,recursive:true});}
});

test("a delayed model list from an old login never replaces the current one", async () => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const server = Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req) {
    const first = req.headers.get("x-goog-api-key")==="first";
    if (first) { started.resolve();await finish.promise; }
    return Response.json({models:(first ? [neon,"gemini-4-carbon"] : [neon]).map(id=>({
      name:"models/"+id,thinkingLevels:["HIGH"],
    }))});
  }});
  const host = makeHost({config:{externalBaseUrl:server.url.origin},secrets:{externalApiKey:"first"}});
  const engine = new StudioEngine(new StudioBackendManager(), {
    resolveBinary:()=>({path:process.execPath,source:"custom"}),
    probeModels:async()=>parseAgyModelsOutput(neon+"-high\tNeon\ngemini-4-carbon-high\tCarbon"),
  });
  try {
    const previous = engine.models(host);
    await started.promise;
    host.secrets = {externalApiKey:"second"};
    engine.configChanged(host);
    expect((await engine.models(host)).models.map(m=>m.id)).toEqual([neon]);
    finish.resolve();
    await expect(previous).rejects.toThrow("configuration changed");
    expect(engine.count(host)).toBe(1);
  } finally { finish.resolve();await engine.shutdown();server.stop(true); }
});

test("a temporary CLI probe failure is retryable without changing its executable", async () => {
  let n = 0;
  const app = createAiStudioKernel({
    resolveBinary: () => ({path:process.execPath,source:"custom"}),
    probeVersion: async () => ++n === 1 ? {version:null,error:"probe failed"} : {version:"recovered"},
  });
  const server = Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>Response.json({models:[{name:"models/"+neon}]})});
  const host = makeHost({config:{externalBaseUrl:server.url.origin},secrets:{externalApiKey:"test"}});
  try {
    expect((await app.checkHealth!(host)).status).toBe("failed");
    expect((await app.checkHealth!(host)).status).toBe("ready");
    expect(n).toBe(2);
  } finally {await app.shutdown?.();server.stop(true);}
});

test("an explicit refresh bypasses stale catalogs, never falls back after a rejected key or redirect", async () => {
  let status = 200, leaked = false;
  const sink = Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>{leaked=true;return Response.json({models:[]});}});
  const origin = Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>status === 302 ? Response.redirect(sink.url.href) :
    Response.json({models:[{name:"models/"+neon,thinkingLevels:["HIGH"]}]},{status})});
  const app = createAiStudioKernel({
    resolveBinary: () => ({path: process.execPath,source:"custom"}), probeModels:async()=>agyModels,
  });
  const host = makeHost({config:{externalBaseUrl:origin.url.origin},secrets:{externalApiKey:"test"}});
  try {
    expect((await app.getModels!(host)).models[0].id).toBe(neon);
    for (status of [401,403,429,503,302]) {
      await expect(app.getModels!(host,{refresh:true})).rejects.toThrow();
      await expect(app.getModels!(host)).rejects.toThrow();
    }
    expect(leaked).toBe(false);
    status = 200;
    expect((await app.getModels!(host)).models[0].id).toBe(neon);
  } finally {await app.shutdown?.();origin.stop(true);sink.stop(true);}
});

test("another window cannot stop, restart or install over an active task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-shared-"));
  const release = await acquireStudioUse({dataDir:dir});
  const host = makeHost({config:{dataDir:dir}});
  let calls = 0;
  const plugin = createAiStudioKernel({backendOptions:{testHooks:{
    stopStudio:async()=>{calls++;return {stopped:true};},
    studioStatus:async()=>({status:"running"}),
    installStudio:async()=>{calls++;},
    ensureStudio:async()=>{throw new Error("unexpected start");},
  }}});
  const run = (action:string) => plugin.runAction!(host,action,{},new AbortController().signal);
  try {
    for (const action of ["stopBackend","restartBackend","installOrUpdateBackend"]) {
      const result = await run(action);
      expect(result.ok).toBe(false);
      expect(result.message).toContain("busy");
    }
    expect(calls).toBe(0);
    release();
    expect((await run("stopBackend")).ok).toBe(true);
    expect(calls).toBe(1);
  } finally {
    release();
    await plugin.shutdown?.();
    rmSync(dir,{recursive:true,force:true});
  }
});

test("a background version check leaves traffic and a current catalog alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-check-"));
  const host = makeHost({config:{dataDir:dir}});
  const local = {origin:"http://127.0.0.1:2048",port:2048,baseURL:"http://127.0.0.1:2048/v1",
    dataDir:dir,apiKey:"test",adminUsername:"admin",adminPassword:"test"};
  writeFileSync(join(dir, "config.json"), JSON.stringify({...local,version:1}));
  const conn = {...local, mode:"managed" as const, local};
  let hits = 0;
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const manager = new StudioBackendManager({
    enableAutoUpdateWatcher:true, autoUpdateIntervalMs:10,
    fetchFn:Object.assign(async()=>{hits++;return Response.json({models:[]});}, {preconnect:fetch.preconnect}),
    testHooks:{localStudio:()=>local,updateStudioAutomatically:async()=>{
      started.resolve(); await finish.promise; return {state:"current"};
    }},
  });
  try {
    await manager.listModels(conn);
    manager.startAutoUpdateWatcher(host);
    await started.promise;
    manager.stopAutoUpdateWatcher();
    const available = await Promise.race([manager.idleBackend().then(()=>true),Bun.sleep(120).then(()=>false)]);
    finish.resolve();
    await Bun.sleep(10);
    await manager.listModels(conn);
    expect(available).toBe(true);
    expect(hits).toBe(1);
  } finally { finish.resolve();manager.closeAll();rmSync(dir,{recursive:true,force:true}); }
});

test("maintenance does not race another update or an active turn", async () => {
  const m = new StudioBackendManager();
  let busy = true, installs = 0;
  m.isBusy = () => busy;
  const install = () => m.maintain(async () => {installs++; await Bun.sleep(30);});
  await expect(install()).rejects.toThrow("busy");
  busy = false;
  const first = install();
  await expect(install()).rejects.toThrow("busy");
  await m.idleBackend();
  await first;
  expect(installs).toBe(1);
  m.closeAll();
});

test("explicit cold selection uses the native catalog and the sending ACP process, without extra CLI launches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-cold-"));
  const server = Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>Response.json({
    models:[{name:"models/"+neon,thinkingLevels:["HIGH","EXTRA_HIGH"]}],
  })});
  const host = makeHost({pluginDataDir:dir,config:{autoWarm:false,externalBaseUrl:server.url.origin},secrets:{externalApiKey:"test"}});
  let probes = 0;
  const kernel = createAiStudioKernel({
    resolveBinary:()=>({path:process.execPath,source:"custom"}),
    probeVersion:async()=>{probes++;return {version:"version"};},
    probeModels:async()=>{probes++;return agyModels;},
  });
  try {
    const session = await kernel.createSession({...sessionDefaults(),host,cwd:dir,settings:{},model:neon,effort:"high",
      instanceId:"cold",emit:createSessionEmitter(()=>{},()=>{})});
    await session.dispose?.();
    expect(probes).toBe(0);
    const list = await kernel.getModels!(host);
    expect(probes).toBe(1);
    expect(list.effortsByModel?.[neon]?.map(e=>e.id)).toEqual(["high"]);
  } finally { await kernel.shutdown?.();server.stop(true);rmSync(dir,{recursive:true,force:true}); }
});
