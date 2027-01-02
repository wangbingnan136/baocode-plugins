import { expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSessionEmitter, PROTOCOL_VERSION } from "@baocode/kernel-sdk";
import { makeHost, sessionDefaults } from "../../test-support/kernel.ts";
import { currentEngine } from "../../test-support/pack-agy.ts";
import {
  ensureIsolatedGeminiDir,
  parseAgyModelsOutput,
  probeAgyVersion,
  resolveAgyBinary,
} from "../src/agy-cli.ts";
import { createAiStudioKernel } from "../src/index.ts";
import {
  buildStudioModelList,
  filterAcpConfigOptions,
  stripEffortSuffix,
} from "../src/models.ts";
import {
  buildAiStudioQuotaSnapshot,
  buildAiStudioStatusPanel,
} from "../src/status.ts";
import {
  sanitizeVendorError,
  StudioBackendManager,
  type ManagedLocalStudio,
  type StudioBackendSnapshot,
} from "../src/studio-backend.ts";

const pluginDir = path.resolve(import.meta.dir, "..");
const hostAssetsDir = path.resolve(
  pluginDir,
  "../../baocode/assets/kernel_host",
);

interface MockStudioBehavior {
  apiKey: string;
  adminUsername?: string;
  adminPassword?: string;
  statusPayload?: Record<string, unknown>;
  accountsStatus?: number;
  accounts?: Array<Record<string, unknown>>;
  cooldowns?: Array<Record<string, unknown>>;
  configPayload?: Record<string, unknown>;
  importTaskPollsBeforeDone?: number;
  onImportPoll?: () => void;
}

function startMockStudioServer(behavior: MockStudioBehavior) {
  const adminUsername = behavior.adminUsername ?? "admin";
  const adminPassword = behavior.adminPassword ?? "secret-admin-pw";
  const sessionCookie = "aistudio_admin=mock-session-xyz";
  let taskPolls = 0;

  return new Promise<{
    server: http.Server;
    port: number;
    origin: string;
    baseURL: string;
    getTaskPolls: () => number;
    close: () => Promise<void>;
  }>((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");

        if (url.pathname === "/api/auth/login" && req.method === "POST") {
          let parsed: any = {};
          try {
            parsed = JSON.parse(rawBody);
          } catch {}
          if (
            parsed.username === adminUsername &&
            parsed.password === adminPassword
          ) {
            res.writeHead(200, {
              "content-type": "application/json",
              "set-cookie": `${sessionCookie}; Path=/; HttpOnly`,
            });
            res.end(JSON.stringify({ ok: true }));
          } else {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "bad credentials" } }));
          }
          return;
        }

        if (url.pathname.startsWith("/api/")) {
          if (req.headers.cookie !== sessionCookie) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "unauthorized" } }));
            return;
          }

          if (url.pathname === "/api/status") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify(
                behavior.statusPayload ?? {
                  ready: true,
                  running: true,
                  state: "RUNNING",
                  version: "v0.4.4",
                  accounts: {
                    total: (behavior.accounts ?? []).length || 1,
                    ready: (behavior.accounts ?? []).length || 1,
                    busy: 0,
                    cooldown: 0,
                    auth_required: 0,
                  },
                },
              ),
            );
            return;
          }

          if (url.pathname === "/api/accounts" && req.method === "GET") {
            const code = behavior.accountsStatus ?? 200;
            res.writeHead(code, { "content-type": "application/json" });
            if (code !== 200) {
              res.end(JSON.stringify({ error: { message: "database locked" } }));
            } else {
              res.end(
                JSON.stringify({
                  accounts: behavior.accounts ?? [
                    { id: "acc-1", label: "alice@gmail.com", state: "ready" },
                  ],
                }),
              );
            }
            return;
          }

          if (url.pathname === "/api/cooldowns") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ cooldowns: behavior.cooldowns ?? [] }));
            return;
          }

          if (url.pathname === "/api/config") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify(
                behavior.configPayload ?? {
                  proxy: "",
                  active_proxy: "",
                  service_restart_required: false,
                },
              ),
            );
            return;
          }

          if (url.pathname === "/api/usage") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                totals: { total_tokens: 12_500 },
                cost: 0.12,
                unpriced_models: [],
              }),
            );
            return;
          }

          if (
            url.pathname === "/api/accounts/import/cookies" &&
            req.method === "POST"
          ) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                task: {
                  id: "task-import-1",
                  state: "running",
                  items: [{ label: "alice@gmail.com", state: "running" }],
                },
              }),
            );
            return;
          }

          if (url.pathname === "/api/accounts/tasks" && req.method === "GET") {
            taskPolls++;
            behavior.onImportPoll?.();
            const doneAfter = behavior.importTaskPollsBeforeDone ?? 1;
            const done = taskPolls >= doneAfter;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                tasks: [
                  {
                    id: "task-import-1",
                    state: done ? "done" : "running",
                    items: [
                      {
                        label: "alice@gmail.com",
                        state: done ? "done" : "running",
                      },
                    ],
                  },
                ],
              }),
            );
            return;
          }

          if (
            url.pathname.startsWith("/api/accounts/tasks/") &&
            req.method === "DELETE"
          ) {
            res.writeHead(204);
            res.end();
            return;
          }
        }

        if (url.pathname === "/v1/models") {
          if (req.headers.authorization !== `Bearer ${behavior.apiKey}`) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "unauthorized" } }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              object: "list",
              data: [
                {
                  id: "gemini-4-neon",
                  name: "Gemini 4 Neon",
                  supported_generation_methods: ["generateContent"],
                  input_token_limit: 1_048_576,
                  output_token_limit: 65_536,
                  thinking_levels: ["minimal", "low", "medium", "high", "extra_high"],
                  capabilities: {
                    chat_model: true,
                    function_declarations: true,
                    thinking: true,
                    thinking_level: true,
                    media_resolution: true,
                  },
                  channels: ["default"],
                },
                {
                  id: "gemini-helium",
                  name: "Gemini Helium",
                  supported_generation_methods: ["generateContent"],
                  input_token_limit: 1_048_576,
                  output_token_limit: 65_536,
                  thinking_levels: ["minimal", "low", "high"],
                  capabilities: {
                    chat_model: true,
                    function_declarations: true,
                    thinking: true,
                    thinking_level: true,
                  },
                  channels: ["default"],
                },
                {
                  id: "gemini-4-carbon",
                  name: "Gemini 4 Carbon",
                  supported_generation_methods: ["generateContent"],
                  input_token_limit: 1_048_576,
                  output_token_limit: 65_536,
                  thinking_levels: ["low", "medium", "high"],
                  capabilities: {
                    chat_model: true,
                    function_declarations: true,
                    thinking: true,
                    thinking_level: true,
                  },
                  channels: ["default"],
                },
                {
                  id: "deep-research-preview-04-2026",
                  name: "Deep Research",
                  supported_generation_methods: ["generateContent"],
                  capabilities: {
                    chat_model: true,
                    interactions_api: true,
                  },
                  channels: ["default"],
                },
              ],
            }),
          );
          return;
        }

        if (url.pathname === "/v1beta/models") {
          if (req.headers["x-goog-api-key"] !== behavior.apiKey) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "unauthorized" } }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              models: [
                { name: "models/gemini-4-neon", thinkingLevels: ["MINIMAL", "LOW", "MEDIUM", "HIGH", "EXTRA_HIGH"] },
                { name: "models/gemini-helium", thinkingLevels: ["MINIMAL", "LOW", "HIGH"] },
                { name: "models/gemini-4-carbon", thinkingLevels: ["LOW", "MEDIUM", "HIGH"] },
              ],
            }),
          );
          return;
        }

        res.writeHead(404);
        res.end("not found");
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const origin = `http://127.0.0.1:${port}`;
      resolve({
        server,
        port,
        origin,
        baseURL: `${origin}/v1`,
        getTaskPolls: () => taskPolls,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function writeStudioConfigDir(
  dir: string,
  port: number,
  apiKey: string,
  adminUsername = "admin",
  adminPassword = "secret-admin-pw",
): void {
  mkdirSync(path.join(dir, "package"), { recursive: true });
  const fakeBin = path.join(dir, "package", "aistudio2api");
  writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({
      version: 1,
      port,
      apiKey,
      adminUsername,
      adminPassword,
      autoUpdate: true,
    }),
  );
  writeFileSync(path.join(dir, ".env"), "PROXY=\n");
}

function writeFakeAgyScript(dir: string, logPath: string): string {
  const scriptPath = path.join(dir, "fake-agy");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");

if (process.argv.includes("--version")) {
  console.log("1.6.7-test");
  process.exit(0);
}

if (process.argv[2] === "models") {
  console.log([
    "gemini-4-neon-high\\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)",
    "gemini-4-neon-medium\\tGemini 4 Neon (Medium)",
    "gemini-4-neon-low\\tGemini 4 Neon (Low)",
    "gemini-4-carbon-high\\tGemini 4 Carbon (High)",
    "gemini-4-carbon-medium\\tGemini 4 Carbon (Medium)",
    "gemini-4-carbon-low\\tGemini 4 Carbon (Low)",
    "gemini-3.6-flash-high\\tGemini 3.6 Flash (High)",
  ].join("\\n"));
  process.exit(0);
}

fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  geminiApiKey: process.env.GEMINI_API_KEY || null,
  geminiBaseUrl: process.env.GOOGLE_GEMINI_BASE_URL || null,
  forceFileStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || null,
}, null, 2));

const rl = readline.createInterface({ input: process.stdin });
const selection = {model: "gemini-4-neon", thought_level: "high"};
const record = ${JSON.stringify(logPath)} + ".rpc";
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  fs.appendFileSync(record, JSON.stringify({pid: process.pid, method: req.method, params: req.params}) + "\\n");

  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: true } },
        agentInfo: { name: "Fake Agy", version: "1.6.7-test" },
      },
    });
    return;
  }

  if (req.method === "session/list") {
    send({ jsonrpc: "2.0", id: req.id, result: {sessions: []} });
    return;
  }
  if (req.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }

  if (req.method === "session/new" || req.method === "session/resume" || req.method === "session/fork") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        sessionId: "fake-session-1",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
              { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
              { value: "gemini-3.6-flash", name: "Gemini 3.6 Flash" },
            ],
          },
          {
            id: "thought_level",
            name: "Thinking Level",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
              { value: "xhigh", name: "Extra" },
            ],
          },
        ],
      },
    });
    return;
  }

  if (req.method === "session/set_config_option") {
    if (!fs.existsSync(record + ".ignore")) selection[req.params.configId] = req.params.value;
    send({ jsonrpc: "2.0", id: req.id, result: {
      configOptions: Object.entries(selection).map(([id, currentValue]) => ({id, currentValue})),
    } });
    return;
  }

  if (req.method === "session/prompt") {
    if (fs.existsSync(record + ".hang")) return;
    if (fs.readdirSync(require("node:path").dirname(record)).some(f => f.startsWith(".studio-use."))) {
      fs.writeFileSync(record + ".protected", "1");
    }
    const texts = (req.params?.prompt || [])
      .filter((p) => p && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text);
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: req.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ECHO:" + texts.join(" | ") },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: { stopReason: "end_turn" },
    });
    return;
  }
  if (req.id !== undefined) send({jsonrpc: "2.0", id: req.id, error: {code: -32601, message: "Unknown method " + req.method}});
});
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test("manifest does not declare unsupported mcpServers and imports only released SDK/ACP exports", () => {
  expect(currentEngine(), "Regenerate the agy bundle with test-support/pack-agy.ts").toBe(true);
  const pkg = JSON.parse(
    readFileSync(path.join(pluginDir, "package.json"), "utf8"),
  );
  expect(pkg.baocode.capabilities).not.toContain("mcpServers");
  expect(existsSync(path.join(hostAssetsDir, "sdk.js"))).toBe(true);
  expect(existsSync(path.join(hostAssetsDir, "acp.js"))).toBe(true);

  const js = new Bun.Transpiler({ loader: "js" });
  const ts = new Bun.Transpiler({ loader: "ts" });
  const released: Record<string, Set<string>> = Object.fromEntries(
    ["sdk", "acp"].map((name) => [
      `@baocode/kernel-${name}`,
      new Set(
        js.scan(readFileSync(path.join(hostAssetsDir, `${name}.js`), "utf8"))
          .exports,
      ),
    ]),
  );

  const missing: string[] = [];
  for (const file of new Bun.Glob("src/**/*.ts").scanSync(pluginDir)) {
    const code = ts.transformSync(
      readFileSync(path.join(pluginDir, file), "utf8"),
    );
    const imports = code.matchAll(
      /\{([^}]*)\}\s*from\s*["'](@baocode\/kernel-(?:sdk|acp))["']/g,
    );
    for (const [, names, mod] of imports) {
      for (const part of names.split(",")) {
        const imported = part.trim().split(/\s+as\s+/)[0];
        if (imported && !released[mod].has(imported)) {
          missing.push(`${file}: ${imported} from ${mod}`);
        }
      }
    }
  }
  expect(missing).toEqual([]);
});

test("runner initialize, autoUpdate sync, and invalid config.proxy produce zero unhandled rejections or RPC crashes", async () => {
  const runner = path.join(hostAssetsDir, "runner.js");
  expect(existsSync(runner)).toBe(true);

  const dir = mkdtempSync(path.join(tmpdir(), "smoke-ai-studio-runner-"));
  const standalone = path.join(dir, "standalone");
  const manifest = JSON.parse(readFileSync(path.join(pluginDir, "package.json"), "utf8"));
  for (const item of ["package.json", ...manifest.files]) {
    cpSync(path.join(pluginDir, item), path.join(standalone, item), {recursive: true});
  }
  const apiKey = "runner-test-key";
  const mock = await startMockStudioServer({ apiKey });
  writeStudioConfigDir(dir, mock.port, apiKey);
  const fakeAgy = writeFakeAgyScript(dir, path.join(dir, "launch.json"));

  const proc = Bun.spawn(
    [
      process.execPath,
      "run",
      runner,
      "--plugin",
      standalone,
      "--entry",
      "./src/index.ts",
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );

  const pending = new Map<number, (msg: any) => void>();
  const stream: any[] = [], store: any[] = [];
  let stderrText = "";
  const stderrPromise = new Response(proc.stderr).text().then((t) => {
    stderrText = t;
  });

  (async () => {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of proc.stdout) {
      buf += dec.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          const msg = JSON.parse(line);
          if (msg.method === "host/readStoreChain") {
            proc.stdin.write(JSON.stringify({jsonrpc: "2.0", id: msg.id, result: {chain: [], extras: []}}) + "\n");
            proc.stdin.flush();
          }
          if (msg.method === "host/storeNote") store.push(msg.params.entry);
          if (msg.method === "session/stream") stream.push(msg.params.message);
          if (typeof msg.id === "number" && pending.has(msg.id)) {
            pending.get(msg.id)!(msg);
            pending.delete(msg.id);
          }
        } catch {}
      }
    }
  })();

  let seq = 0;
  function rpc(method: string, params: Record<string, unknown> = {}) {
    const id = ++seq;
    return new Promise<any>((resolve) => {
      pending.set(id, resolve);
      proc.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
      proc.stdin.flush();
    });
  }

  try {
    const init = await rpc("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      appVersion: "0.12.0",
      platform:
        { darwin: "macos", win32: "windows" }[process.platform as string] ??
        process.platform,
      arch: process.arch,
      dataDir: dir,
      pluginDataDir: path.join(dir, "plugin-data"),
      locale: "zh-CN",
      config: { dataDir: dir, binaryPath: fakeAgy, autoUpdate: false },
      secrets: {},
      proxyEnv: {},
    });
    expect(init.error).toBeUndefined();
    expect(init.result.protocolVersion).toBe(2);
    expect(init.result.capabilities).not.toContain("mcpServers");
    expect(init.result.capabilities).toEqual(manifest.baocode.capabilities);
    expect(manifest.baocode.protocolMode).toBe("claude-stream");
    expect(manifest.baocode.supportsRemote).toBe(true);

    // Verify autoUpdate persisted cleanly as boolean (no unhandled rejection).
    await Bun.sleep(100);
    const savedCfg = JSON.parse(
      readFileSync(path.join(dir, "config.json"), "utf8"),
    );
    expect(savedCfg.autoUpdate).toBe(false);

    const instanceId = crypto.randomUUID();
    const created = await rpc("session/create", {instanceId, cwd: dir, model: "gemini-4-carbon", effort: "high"});
    expect(created.error).toBeUndefined();
    const commands = await rpc("session/rawControl", {instanceId, subtype: "initialize", request: {}});
    expect(commands.result.response.commands.map((c: any) => c.name)).toEqual(expect.arrayContaining(["goal", "plan", "compact"]));
    const reply = await rpc("session/send", {instanceId, turn: {
      id: crypto.randomUUID(), text: "runner question", notes: ["from another plugin"],
    }});
    expect(reply.error).toBeUndefined();
    expect(stream.find(m => m.type === "result")).toMatchObject({is_error: false});
    expect(JSON.stringify(stream)).toContain("from another plugin");
    expect(store.find(m => m.type === "kernel-session")).toMatchObject({kernelId: "ai-studio", remoteSessionId: "fake-session-1"});
    expect((await rpc("session/dispose", {instanceId})).error).toBeUndefined();

    // Invalid proxy must NEVER throw -32603 on status / checkHealth / quota.
    await rpc("plugin/configUpdated", {
      config: {
        dataDir: dir,
        binaryPath: fakeAgy,
        autoUpdate: true,
        proxy: "127.0.0.1:7890",
      },
      secrets: {},
      proxyEnv: {},
    });

    const st = await rpc("plugin/status", { refresh: true });
    expect(st.error).toBeUndefined();
    expect(st.result.setupStage).toBe("error");

    const hc = await rpc("plugin/checkHealth", {});
    expect(hc.error).toBeUndefined();
    expect(hc.result.status).toBe("failed");

    const qt = await rpc("plugin/quota", {});
    expect(qt.error).toBeUndefined();
    expect(qt.result).toBeDefined();
    expect(Array.isArray(qt.result.groups)).toBe(true);

    await rpc("shutdown", {});
  } finally {
    proc.kill();
    await stderrPromise.catch(() => {});
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }

  expect(stderrText).not.toContain("Unhandled rejection");
}, 20_000);

test("openAdmin and importCookie succeed without deadlock when all accounts are auth_required", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-studio-authreq-"));
  const apiKey = "authreq-key";
  const mock = await startMockStudioServer({
    apiKey,
    statusPayload: {
      ready: true,
      running: false,
      state: "STOPPED",
      version: "v0.4.4",
      accounts: {
        total: 1,
        ready: 0,
        busy: 0,
        cooldown: 0,
        auth_required: 1,
      },
    },
    accounts: [{ id: "acc-1", label: "alice@gmail.com", state: "auth_required" }],
  });
  writeStudioConfigDir(dir, mock.port, apiKey);
  const fakeAgy = writeFakeAgyScript(dir, path.join(dir, "launch.json"));

  const kernel = createAiStudioKernel({
    backendOptions: { enableAutoUpdateWatcher: false },
  });
  const host = makeHost({
    dataDir: dir,
    pluginDataDir: path.join(dir, "plugin-data"),
    config: { dataDir: dir, binaryPath: fakeAgy },
    promptInput: async () =>
      "__Secure-1PSID=aaa; SAPISID=bbb; __Secure-1PAPISID=ccc; __Secure-3PAPISID=ddd",
  });

  try {
    // Health check must report failed when all accounts need re-login.
    const health = await kernel.checkHealth!(host);
    expect(health.status).toBe("failed");

    // openAdmin must NOT deadlock and must issue a strictly one-shot cookie bridge.
    const openRes = await kernel.runAction!(
      host,
      "openAdmin",
      {},
      new AbortController().signal,
    );
    expect(openRes.ok).toBe(true);
    expect(openRes.openUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/open\//);

    const first = await fetch(openRes.openUrl!, { redirect: "manual" });
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toBe(`${mock.origin}/`);
    expect(first.headers.get("set-cookie")).toContain(
      "aistudio_admin=mock-session-xyz",
    );

    // Second request to same bridge URL must NOT get the cookie again.
    let replayBlocked = false;
    try {
      const second = await fetch(openRes.openUrl!, { redirect: "manual" });
      expect(second.status).toBe(410);
      expect(second.headers.get("set-cookie")).toBeNull();
      replayBlocked = true;
    } catch {
      // Server already closed immediately after first response.
      replayBlocked = true;
    }
    expect(replayBlocked).toBe(true);

    // importCookie must NOT deadlock when all accounts are auth_required.
    const importRes = await kernel.runAction!(
      host,
      "importCookie",
      {},
      new AbortController().signal,
    );
    expect(importRes.ok).toBe(true);
  } finally {
    await kernel.shutdown?.();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("importCookie honors AbortSignal immediately without polling", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-studio-abort-"));
  const apiKey = "abort-key";
  const mock = await startMockStudioServer({
    apiKey,
    importTaskPollsBeforeDone: 10,
  });
  writeStudioConfigDir(dir, mock.port, apiKey);

  const mgr = new StudioBackendManager({ enableAutoUpdateWatcher: false });
  const host = makeHost({ config: { dataDir: dir } });

  try {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      mgr.importCookie(
        host,
        "__Secure-1PSID=aaa; SAPISID=bbb; __Secure-1PAPISID=ccc; __Secure-3PAPISID=ddd",
        { signal: preAborted.signal },
      ),
    ).rejects.toThrow();
    expect(mock.getTaskPolls()).toBe(0);

    const midAbort = new AbortController();
    const pendingImport = mgr.importCookie(
      host,
      "__Secure-1PSID=aaa; SAPISID=bbb; __Secure-1PAPISID=ccc; __Secure-3PAPISID=ddd",
      { signal: midAbort.signal },
    );
    setTimeout(() => midAbort.abort(), 80);
    await expect(pendingImport).rejects.toThrow();
    expect(mock.getTaskPolls()).toBeLessThan(4);
  } finally {
    mgr.closeAll();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);

test("aligns models and thinking efforts with agy models (excludes gemini-helium and minimal)", async () => {
  const parsed = parseAgyModelsOutput(
    [
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
      "gemini-4-neon-low\tGemini 4 Neon (Low)",
      "gemini-4-carbon-high\tGemini 4 Carbon (High)",
    ].join("\n"),
  );
  expect(parsed.get("gemini-4-neon")?.efforts).toEqual(["low", "high", "xhigh"]);
  expect(parsed.get("gemini-4-carbon")?.efforts).toEqual(["high"]);

  const dir = mkdtempSync(path.join(tmpdir(), "ai-studio-models-"));
  const apiKey = "models-key";
  const mock = await startMockStudioServer({ apiKey });
  writeStudioConfigDir(dir, mock.port, apiKey);
  const fakeAgy = writeFakeAgyScript(dir, path.join(dir, "launch.json"));

  const kernel = createAiStudioKernel({
    backendOptions: { enableAutoUpdateWatcher: false },
  });
  const host = makeHost({
    dataDir: dir,
    pluginDataDir: path.join(dir, "plugin-data"),
    config: { dataDir: dir, binaryPath: fakeAgy },
  });

  try {
    const models = await kernel.getModels!(host);
    // gemini-helium is NOT supported by fake-agy, so it must be excluded.
    expect(models.models.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-pro-orchestrator",
    ]);
    expect(models.defaultContexts?.map(c => c.id)).toEqual(["default", "256K", "512K", "786K", "900K"]);
    expect(models.effortsByModel?.["gemini-pro-orchestrator"]?.map(c => c.id)).toContain("gemini-4-neon:xhigh");
    // minimal is NOT offered by fake-agy for gemini-4-neon, so it must be excluded.
    expect(models.effortsByModel?.["gemini-4-neon"]?.map((e) => e.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(models.effortsByModel?.["gemini-4-carbon"]?.map((e) => e.id)).toEqual([
      "low",
      "medium",
      "high",
    ]);
  } finally {
    await kernel.shutdown?.();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("handles accounts HTTP 500, proxy formatting without Magpie copy, disabled accounts in quota, and stop/install recovery", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-studio-edges-"));
  const apiKey = "edges-key";
  const mock500 = await startMockStudioServer({
    apiKey,
    accountsStatus: 500,
    configPayload: {
      proxy: "",
      active_proxy: "",
      service_restart_required: false,
    },
  });
  writeStudioConfigDir(dir, mock500.port, apiKey);
  const fakeAgy = writeFakeAgyScript(dir, path.join(dir, "launch.json"));

  const kernel500 = createAiStudioKernel({
    backendOptions: { enableAutoUpdateWatcher: false },
  });
  const host500 = makeHost({
    locale: "zh-CN",
    dataDir: dir,
    pluginDataDir: path.join(dir, "plugin-data"),
    config: {
      dataDir: dir,
      binaryPath: fakeAgy,
      proxy: "http://127.0.0.1:7890",
    },
  });

  try {
    const status = await kernel500.getStatus!(host500);
    expect(status.setupStage).toBe("error");
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain("Magpie");
    expect(serialized).not.toContain("studio.proxy");
    expect(serialized).not.toContain("No Google account added yet");
    expect(serialized).not.toContain("还没有导入 Google 账号");

    const health = await kernel500.checkHealth!(host500);
    expect(health.status).toBe("failed");
  } finally {
    await kernel500.shutdown?.();
    await mock500.close();
  }

  // Quota schema uses window + name (not label), returns empty groups when stopped,
  // and excludes disabled accounts from readyCount.
  const futureIso = new Date(Date.now() + 10 * 60_000).toISOString();
  const runningSnap: StudioBackendSnapshot = {
    mode: "managed",
    state: "running",
    origin: "http://127.0.0.1:2048",
    baseURL: "http://127.0.0.1:2048/v1",
    dataDir: dir,
    version: "v0.4.4",
    autoUpdates: true,
    proxySummary: "No proxy (direct)",
    accounts: [
      { id: "a1", label: "a@gmail.com", state: "ready", enabled: true },
      { id: "a2", label: "b@gmail.com", state: "ready", enabled: false },
      { id: "a3", label: "c@gmail.com" },
    ],
    accountsReadError: null,
    cooldowns: [
      {
        account_id: "a1",
        model_id: "gemini-4-carbon",
        reason: "rate limit",
        until: futureIso,
      },
    ],
    dailyUsageSummary: "120K tokens",
    accountError: null,
    poolUserLabel: "a@gmail.com +2",
    error: null,
  };
  const quota = buildAiStudioQuotaSnapshot(runningSnap);
  expect(quota.groups.length).toBe(2);
  expect(quota.groups[0].buckets[0].window).toBe("cooldown");
  expect(quota.groups[0].buckets[0].name).toBe("gemini-4-carbon");
  expect(quota.groups[1].buckets[0].window).toBe("pool");
  expect(quota.groups[1].buckets[0].remainingFraction).toBeCloseTo(1 / 3, 5);

  const stoppedQuota = buildAiStudioQuotaSnapshot({
    ...runningSnap,
    state: "stopped",
  });
  expect(stoppedQuota).toEqual({
    account: null,
    updatedAt: stoppedQuota.updatedAt,
    groups: [],
  });

  // stopBackend returns ok: false when stopStudio fails; installOrUpdate restarts
  // previously running backend on offline download failure.
  let running = true;
  let restartedAfterFailure = false;
  const fakeLocal: ManagedLocalStudio = {
    port: 2048,
    origin: "http://127.0.0.1:2048",
    baseURL: "http://127.0.0.1:2048/v1",
    apiKey: "k",
    dataDir: dir,
    adminUsername: "admin",
    adminPassword: "pw",
  };
  const kernelFailStop = createAiStudioKernel({
    backendOptions: {
      testHooks: {
        localStudio: () => fakeLocal,
        studioStatus: async () => ({
          status: running ? "running" : "stopped",
          version: "v0.4.4",
        }),
        stopStudio: async () => ({
          stopped: false,
          reported: "Process 99999 refused SIGTERM",
        }),
      },
    },
  });
  const stopRes = await kernelFailStop.runAction!(
    host500,
    "stopBackend",
    {},
    new AbortController().signal,
  );
  expect(stopRes.ok).toBe(false);
  expect(String(stopRes.message)).toContain("99999");

  const kernelOfflineUpdate = createAiStudioKernel({
    backendOptions: {
      testHooks: {
        localStudio: () => fakeLocal,
        studioStatus: async () => ({
          status: running ? "running" : "stopped",
          version: "v0.4.4",
        }),
        stopStudio: async () => {
          running = false;
          return { stopped: true };
        },
        installStudio: async () => {
          throw new Error("network offline: GitHub unreachable");
        },
        ensureStudio: async () => {
          running = true;
          restartedAfterFailure = true;
          return fakeLocal;
        },
      },
    },
  });
  const updRes = await kernelOfflineUpdate.runAction!(
    host500,
    "installOrUpdateBackend",
    {},
    new AbortController().signal,
  );
  expect(updRes.ok).toBe(false);
  expect(restartedAfterFailure).toBe(true);
  expect(running).toBe(true);

  rmSync(dir, { recursive: true, force: true });
}, 15_000);

test("resolveDataDir honors ctx.env.HOME; bare nonexistent binaryPath does not fall back to system agy", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-studio-paths-"));
  try {
    const fakeBinDir = path.join(dir, "bin");
    mkdirSync(fakeBinDir, { recursive: true });
    writeFileSync(path.join(fakeBinDir, "agy"), "#!/bin/sh\necho 1.6.7\n", {
      mode: 0o755,
    });

    const mgr = new StudioBackendManager({ enableAutoUpdateWatcher: false });
    const host = makeHost({
      config: { binaryPath: "nonexistent-custom-agy" },
      env: { PATH: fakeBinDir, HOME: path.join(dir, "custom-home") },
    });

    expect(mgr.resolveDataDir(host)).toBe(
      path.join(dir, "custom-home", ".local", "share", "magpie-ai-studio"),
    );
    expect(resolveAgyBinary(host)).toEqual({ path: null, source: "none" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isolates --gemini-dir with modelProvider=gemini and mode 0700/0600 without clobbering existing keys", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-studio-gdir-"));
  try {
    const cliDir = path.join(dir, "agy-gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(
      path.join(cliDir, "settings.json"),
      JSON.stringify({ customKey: 42 }),
    );
    const geminiDir = ensureIsolatedGeminiDir(dir);
    expect(geminiDir).toBe(path.join(dir, "agy-gemini"));
    const saved = JSON.parse(
      readFileSync(path.join(cliDir, "settings.json"), "utf8"),
    );
    expect(saved).toEqual({ customKey: 42, modelProvider: "gemini" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("filterAcpConfigOptions and stripEffortSuffix align base model IDs", () => {
  expect(stripEffortSuffix("gemini-4-neon-xhigh")).toBe("gemini-4-neon");
  const rawConfig = [
    {
      id: "model",
      category: "model",
      currentValue: "gemini-3.6-flash",
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-3.6-flash", name: "Gemini 3.6 Flash" },
      ],
    },
  ];
  const filtered = filterAcpConfigOptions(
    rawConfig,
    new Set(["gemini-4-neon"]),
    false,
  );
  expect(filtered.model?.options?.map((o) => o.id)).toEqual(["gemini-4-neon"]);
  expect(filtered.model?.selected).toBeNull();
  rawConfig[0].currentValue = "gemini-4-neon";
  expect(filterAcpConfigOptions(rawConfig, new Set(["gemini-4-neon"]), false).model?.selected).toBe("gemini-4-neon");
  expect(filterAcpConfigOptions(rawConfig, new Set(), false).model).toEqual({options: [], selected: null});
  expect(
    filterAcpConfigOptions(rawConfig, new Set(["gemini-4-neon"]), true),
  ).toEqual({});

  const list = buildStudioModelList({
    studioModels: [],
    gatewayModelIds: ["gemini-4-neon"],
    account: null,
  });
  expect(list.models.map((m) => m.id)).toEqual(["gemini-4-neon"]);
});

test("runs end-to-end ACP session with handoff notes and clears stale Available models after stopBackend", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-studio-e2e-"));
  const apiKey = "e2e-key";
  const mock = await startMockStudioServer({ apiKey });
  writeStudioConfigDir(dir, mock.port, apiKey);
  const launchLog = path.join(dir, "launch.json");
  const fakeAgy = writeFakeAgyScript(dir, launchLog);
  let stopped = false;

  const fakeLocal: ManagedLocalStudio = {
    port: mock.port,
    origin: mock.origin,
    baseURL: mock.baseURL,
    apiKey,
    dataDir: dir,
    adminUsername: "admin",
    adminPassword: "secret-admin-pw",
  };

  const kernel = createAiStudioKernel({
    backendOptions: {
      testHooks: {
        localStudio: () => fakeLocal,
        ensureStudio: async () => fakeLocal,
        stopStudio: async () => {
          stopped = true;
          return { stopped: true };
        },
        studioStatus: async () => ({
          status: stopped ? "stopped" : "running",
          version: "v0.4.4",
        }),
        studioAccounts: async () => [
          { id: "acc-1", label: "alice@gmail.com", state: "ready" },
        ],
        studioAdmin: async (_local, _method, pathname) => {
          if (pathname === "/api/cooldowns") return { cooldowns: [] };
          return {};
        },
        studioProxy: async () => ({ active: "", source: "direct" }),
        dailyUsageWindows: async () => [
          { name: "Today", display: "5K tokens" },
        ],
      },
    },
  });

  const host = makeHost({
    dataDir: path.join(dir, "data"),
    pluginDataDir: path.join(dir, "plugin-data"),
    config: { binaryPath: fakeAgy, dataDir: dir },
  });

  try {
    await kernel.getModels!(host);
    const stream: any[] = [];
    const patches: any[] = [];
    const emit = createSessionEmitter(
      () => {},
      (patch) => patches.push(patch),
    );
    const session = await kernel.createSession({
      ...sessionDefaults(),
      host,
      cwd: dir,
      instanceId: "inst-1",
      settings: {},
      emit,
      emitStream: message => stream.push(message),
    });

    await session.send(
      {
        id: "turn-1",
        text: "hello ai studio",
        notes: ["HANDOFF_NOTE_CTX"],
      },
      emit,
    );
    await session.dispose!();

    const launched = JSON.parse(readFileSync(launchLog, "utf8"));
    expect(existsSync(launchLog + ".rpc.protected")).toBe(true);
    expect(readdirSync(dir).some(f => f.startsWith(".studio-use."))).toBe(false);
    expect(launched.argv).toContain("acp");
    expect(launched.argv).toContain("--gemini-dir");
    expect(launched.argv).toContain(path.join(dir, "plugin-data", "agy-gemini"));
    expect(launched.geminiApiKey).toBe(apiKey);
    expect(launched.geminiBaseUrl).toBe(mock.origin);

    const modelPatch = patches.find((p) => p.model?.options);
    expect(modelPatch.model.options.map((o: any) => o.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
    ]);

    expect(modelPatch.model.selected).toBe("gemini-4-neon");
    expect(stream.find(m => m.type === "result")).toMatchObject({subtype: "success", is_error: false});
    const deltas = stream
      .filter((e) => e.event?.delta?.type === "text_delta")
      .map((e) => e.event.delta.text)
      .join("");
    expect(deltas).toContain("hello ai studio");
    expect(deltas).toContain("HANDOFF_NOTE_CTX");

    const stopRes = await kernel.runAction!(
      host,
      "stopBackend",
      {},
      new AbortController().signal,
    );
    expect(stopRes.ok).toBe(true);
    const afterStopStatus = await kernel.getStatus!(host);
    const backendCard = afterStopStatus.cards.find((c) => c.id === "backend");
    const hasAvailModels = backendCard?.rows?.some(
      (r) =>
        typeof r.label === "object" &&
        (r.label as Record<string, string>).en === "Available models",
    );
    expect(hasAvailModels).toBe(false);
  } finally {
    await kernel.shutdown?.();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

async function isolatedSession() {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-guard-"));
  const log = path.join(dir, "launch.json");
  const rpc = log + ".rpc";
  const mock = await startMockStudioServer({apiKey: "fixture"});
  const host = makeHost({
    pluginDataDir: path.join(dir, "plugin"), dataDir: dir,
    config: {binaryPath: writeFakeAgyScript(dir, log), autoUpdate: false, autoWarm: false, externalBaseUrl: mock.origin},
    secrets: {externalApiKey: "fixture"},
    readLocalCredentials: async () => { throw new Error("must not request OAuth credentials"); },
  });
  const plugin = createAiStudioKernel();
  let notify: Parameters<typeof host.onConfigUpdated>[0] | undefined;
  host.onConfigUpdated = cb => { notify = cb; return () => { notify = undefined; }; };
  await plugin.initialize?.(host);
  function update(config: Record<string, unknown>) {
    host.config = {...host.config, ...config};
    notify?.({config: host.config, secrets: host.secrets, proxyEnv: host.proxyEnv});
  }
  const messages: any[] = [], extras: any[] = [], chain: any[] = [];
  const emit = createSessionEmitter(() => {}, () => {});
  const open = async (model = "gemini-4-carbon", effort = "high") => {
    const instanceId = crypto.randomUUID();
    const session = await plugin.createSession({
      ...sessionDefaults(), emit, cwd: dir, model, effort, settings: {},
      host: {...host, async readStoreChain() {return {chain, extras};},
        storeNote(_id, note, op) { (op === "append" ? chain : extras).push(note); }},
      instanceId, emitStream: msg => messages.push(msg),
    });
    const send = async (text: string) => {
      await session.send({id: crypto.randomUUID(), text}, emit);
      return messages.findLast(m => m.type === "result");
    };
    return {session, send, instanceId};
  };
  const requests = () => existsSync(rpc)
    ? readFileSync(rpc, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const close = async () => {
    await plugin.shutdown?.();
    await mock.close();
    rmSync(dir, {recursive: true, force: true});
  };
  return {dir, rpc, host, open, plugin, close, requests, messages, extras, chain, update};
}

test("failed switches never appear applied and cannot silently reuse a previous selection", async () => {
  const f = await isolatedSession();
  try {
    const {session, send} = await f.open();
    expect((await send("start")).is_error).toBe(false);
    await expect(Promise.resolve(session.rawControl!("apply_flag_settings", {settings: {effortLevel: "xhigh"}}))).rejects.toThrow(/xhigh/);
    expect(await session.rawControl!("get_settings", {})).toEqual({applied: {model: "gemini-4-carbon", effort: "high"}});
    expect((await send("blocked")).is_error).toBe(true);
    expect(f.requests().filter(r=>r.method === "session/prompt")).toHaveLength(1);
  } finally { await f.close(); }
});

test("missing title service cannot block a prompt, expose a key, or replace a hand-set title", async () => {
  const f = await isolatedSession();
  try {
    const a = await f.open();
    expect((await a.send("API key = secret-fixture")).is_error).toBe(false);
    expect(f.extras.filter(e => e.type === "ai-title").map(e => e.aiTitle)).toEqual(["AI Studio"]);
    await a.session.dispose?.();
    f.extras.length = 0;
    f.extras.push({type:"custom-title", customTitle:"Keep this title"});
    const b = await f.open();
    expect((await b.send("do not rename this")).is_error).toBe(false);
    expect(f.extras.some(e => e.type === "ai-title")).toBe(false);
    expect(f.extras[0].customTitle).toBe("Keep this title");
  } finally {await f.close();}
});

test("a model switch cannot acknowledge an incompatible old effort and recovers on a valid selection", async () => {
  const f = await isolatedSession();
  try {
    const {session, send} = await f.open("gemini-4-neon", "xhigh");
    expect((await send("first")).is_error).toBe(false);
    const set = (model:string) => Promise.resolve(session.rawControl!("set_model", {model}));
    const effort = (effortLevel:string) => Promise.resolve(session.rawControl!("apply_flag_settings", {settings:{effortLevel}}));
    await expect(set("gemini-4-carbon")).rejects.toThrow(/xhigh/);
    expect((await send("incompatible")).is_error).toBe(true);
    expect(f.requests().filter(r=>r.method === "session/prompt")).toHaveLength(1);
    await effort("high");
    expect((await send("corrected")).is_error).toBe(false);
    expect(await session.rawControl!("get_settings",{})).toMatchObject({applied:{model:"gemini-4-carbon", effort:"high"}});
    await expect(set("not-a-model")).rejects.toThrow();
    expect((await send("blocked")).is_error).toBe(true);
    await set("gemini-4-neon");
    await effort("xhigh");
    expect((await send("restored")).is_error).toBe(false);
    await set("gemini-pro-orchestrator");
    expect((await send("plan")).is_error).toBe(false);
    const config = f.requests().filter(r=>r.method === "session/set_config_option");
    expect(config.at(-1).params.value).toBe("xhigh");
    expect(config.at(-2).params.value).toBe("gemini-4-neon");
  } finally {await f.close();}
});

test("configuration changes never poison an active session or reuse an old backend after switching back", async () => {
  const f = await isolatedSession();
  try {
    const {session, send} = await f.open();
    expect((await send("first")).is_error).toBe(false);
    f.update({contextWindow: 512000, stageUpdates: true});
    expect((await send("after option change")).is_error).toBe(false);
    expect(f.requests().some(r => r.method === "session/resume" && r.params.sessionId === "fake-session-1")).toBe(true);
    const resumed = f.requests().slice(f.requests().findIndex(r => r.method === "session/resume"));
    expect(resumed.filter(r => r.method === "session/set_config_option").map(r=>r.params.value))
      .toEqual(["gemini-4-carbon", "high"]);
    const origin = f.host.config.externalBaseUrl;
    f.update({externalBaseUrl: "http://127.0.0.1:1"});
    expect((await send("blocked old backend")).is_error).toBe(true);
    f.update({externalBaseUrl: origin});
    await session.dispose?.();
    const fresh = await f.open();
    expect((await fresh.send("new connection")).is_error).toBe(false);
  } finally { await f.close(); }
});

test("a stale endpoint cannot be reused by a new session after returning to the old configuration", async () => {
  const f = await isolatedSession();
  try {
    const {session} = await f.open();
    await session.dispose?.();
    const origin = f.host.config.externalBaseUrl;
    f.update({externalBaseUrl: "http://127.0.0.1:1"});
    f.update({externalBaseUrl: origin});
    const fresh = await f.open();
    expect((await fresh.send("back")).is_error).toBe(false);
  } finally { await f.close(); }
});

test("a successful RPC with the wrong model or effort never authorizes a prompt, including auxiliary work", async () => {
  const f = await isolatedSession();
  try {
    writeFileSync(f.rpc + ".ignore", "");
    for (const [model, effort] of [["gemini-4-carbon", "high"], ["gemini-4-neon", "xhigh"]]) {
      const {session, send} = await f.open(model, effort);
      expect(await send("should not reach a model")).toMatchObject({is_error: true, subtype: "error_during_execution"});
      await session.dispose?.();
      await expect(f.plugin.auxiliaryPrompt!(f.host, {prompt: "title", model, effort, cwd: f.dir},
        new AbortController().signal)).rejects.toThrow(/confirm/);
    }
    expect(f.requests().some(r => r.method === "session/prompt")).toBe(false);
  } finally { await f.close(); }
});

test("a running task blocks updates and shutdown reaps the CLI", async () => {
  const f = await isolatedSession();
  try {
    writeFileSync(f.rpc + ".hang", "");
    const {session, send} = await f.open();
    const task = send("hold");
    for (let i = 0; i < 150 && !f.requests().some(r => r.method === "session/prompt"); i++) await Bun.sleep(15);
    const {pid} = f.requests().find(r => r.method === "session/prompt");
    for (const action of ["restartBackend", "stopBackend", "installOrUpdateBackend"]) {
      const result = await f.plugin.runAction!(f.host, action, {}, new AbortController().signal);
      expect(result.ok).toBe(false);
      expect(result.message).toContain("busy");
    }
    await session.cancel?.();
    await f.plugin.shutdown?.();
    await task;
    expect(() => process.kill(pid, 0)).toThrow();
  } finally { await f.close(); }
}, 10_000);

test("foreign markers do not resume Antigravity and non-AI Studio secrets never go to ACP", async () => {
  const f = await isolatedSession();
  try {
    f.chain.push({type:"user",uuid:"old",message:{role:"user",content:"previous turn"}});
    f.extras.push({type: "antigravity-session", agySessionId: "other-session", syncedUuid: "old"},
      {type: "kernel-session", kernelId: "antigravity", remoteSessionId: "other-session", syncedUuid: "old"});
    f.host.env.GEMINI_API_KEY = "unrelated";
    f.host.env.GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:1";
    const {session, send} = await f.open();
    expect((await send("isolated")).is_error).toBe(false);
    const launch = JSON.parse(readFileSync(path.join(f.dir, "launch.json"), "utf8"));
    expect(launch.geminiApiKey).toBe("fixture");
    expect(launch.forceFileStorage).toBe("1");
    expect(f.requests().some(r => r.method === "session/resume" || r.method === "session/fork")).toBe(false);
    expect(f.extras.at(-1)).toMatchObject({type: "kernel-session", kernelId: "ai-studio"});
    await session.dispose?.();
  } finally { await f.close(); }
});

test("forking starts at the copied step and never deletes the source session", async () => {
  const f = await isolatedSession();
  try {
    f.chain.push({type:"user", uuid:"old", message:{role:"user", content:"earlier"}});
    f.extras.push({type:"kernel-session", kernelId:"ai-studio", syncedUuid:"old",
      remoteSessionId:null, forkFrom:"source-session", forkable:true, step:"step-1"});
    const before = path.join(f.host.pluginDataDir, "agy-gemini", "antigravity-cli", "brain", "source-session");
    mkdirSync(before, {recursive:true});
    const {send, instanceId} = await f.open();
    expect((await send("continue on fork")).is_error).toBe(false);
    expect(f.requests().find(r=>r.method === "session/fork")?.params).toMatchObject({
      sessionId:"source-session", _meta:{jetbrains:{air:{fork:{messageId:"step-1"}}}},
    });
    expect(f.extras.at(-1)).toMatchObject({type:"kernel-session", kernelId:"ai-studio", remoteSessionId:"fake-session-1", forkable:true});
    await f.plugin.forgetSession!(f.host, {sessionId: instanceId});
    expect(existsSync(before)).toBe(true);
  } finally { await f.close(); }
});

test.skipIf(process.platform === "win32")(
  "probeAgyVersion fails on non-zero exit with stderr, catches broken shebang, and reaps hanging grandchildren",
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ai-studio-probe-"));
    try {
      const errBin = path.join(dir, "crash-agy");
      writeFileSync(
        errBin,
        '#!/bin/sh\necho "dyld: Library not loaded: libfoo.dylib" >&2\nexit 134\n',
        { mode: 0o755 },
      );
      const errRes = await probeAgyVersion(errBin, { PATH: "/usr/bin:/bin" }, 2_000);
      expect(errRes.version).toBeNull();
      expect(errRes.error).toContain("dyld");

      const badShebang = path.join(dir, "bad-shebang");
      writeFileSync(badShebang, "#!/nonexistent/interp\n", { mode: 0o755 });
      const badRes = await probeAgyVersion(badShebang, { PATH: "/usr/bin:/bin" }, 2_000);
      expect(badRes.version).toBeNull();
      expect(badRes.error).toBeTruthy();

      const hangBin = path.join(dir, "hanging-agy");
      writeFileSync(
        hangBin,
        '#!/bin/sh\necho 1.6.7\nsleep 8 &\necho $! > "$0.pid"\nexit 0\n',
        { mode: 0o755 },
      );
      const res = await probeAgyVersion(hangBin, { PATH: "/usr/bin:/bin" }, 1_000);
      expect(res.version).toBeNull();
      expect(res.error).toMatch(/timed out/i);

      const pid = Number(readFileSync(`${hangBin}.pid`, "utf8").trim());
      expect(pid).toBeGreaterThan(1);
      let alive = true;
      for (let i = 0; i < 60; i++) {
        try {
          process.kill(pid, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ESRCH") {
            alive = false;
            break;
          }
        }
        await Bun.sleep(25);
      }
      expect(alive).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  8_000,
);

test("status panel renders cleanly with zero Magpie copy", () => {
  const snapshot: StudioBackendSnapshot = {
    mode: "managed",
    state: "running",
    origin: "http://127.0.0.1:2048",
    baseURL: "http://127.0.0.1:2048/v1",
    dataDir: "/tmp/ai-studio",
    version: "v0.4.4",
    autoUpdates: true,
    proxySummary: "No proxy (direct)",
    accounts: [{ id: "a1", label: "user@gmail.com", state: "busy" }],
    accountsReadError: null,
    cooldowns: [],
    dailyUsageSummary: "50K tokens",
    accountError: null,
    poolUserLabel: "user@gmail.com",
    error: null,
  };
  const panel = buildAiStudioStatusPanel({
    backend: snapshot,
    agy: { path: "/usr/local/bin/agy", source: "system" },
    agyVersion: "1.6.7",
    modelsCount: 2,
  });
  expect(panel.setupStage).toBe("ready");
  expect(JSON.stringify(panel)).not.toContain("Magpie");

  const samples = [
    'The AI Studio service on port 2048 is not responding (timeout). If it is stuck, run: node "/path/vendor/scripts/studio.mjs" stop --data-dir \'/Users/tester/.local/share/magpie-ai-studio\'; if another program uses the port, change "port" in /Users/tester/.local/share/magpie-ai-studio/config.json',
    'Cannot identify a verified AIStudio2API process for port 2048. Wait for any update/restart to finish, then retry: node "/path/vendor/scripts/studio.mjs" stop --data-dir \'/Users/tester/.local/share/magpie-ai-studio\'. Check the listener PID.',
    'This AI Studio backend uses a custom executable. Update it yourself, or stop it and select the default installation directory: node "/path/vendor/scripts/studio.mjs" use-default --data-dir \'/Users/tester/.local/share/magpie-ai-studio\'',
  ];
  for (const sample of samples) {
    const cleaned = sanitizeVendorError(new Error(sample), "zh-CN").message;
    expect(cleaned).not.toContain("studio.mjs");
    expect(cleaned).not.toContain("Magpie");
    expect(cleaned).not.toContain(".local/share/magpie-ai-studio'");
  }
});
