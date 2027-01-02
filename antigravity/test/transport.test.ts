import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ACP_TIMEOUT_CODE, AcpError } from "@baocode/kernel-acp";
import {
  createSessionEmitter,
  type CredentialSyncResult,
  type ForeignBrief,
  type KernelHostContext,
  type KernelSessionContext,
  type McpHttpServerConfig,
  type PluginStatusPanel,
} from "@baocode/kernel-sdk";
import {
  createAntigravityKernel,
  type AntigravityRuntimeLike,
} from "../src/index.ts";
import { AgyRuntimeManager, AgyUnavailable } from "../src/runtime.ts";
import {
  MainTranscriptState,
  SubagentTranscriptWatch,
  isSafeSegment,
  mainTranscriptFilePath,
  resolveContainedBrainPath,
  stepOutputFilePath,
  subagentTranscriptFilePath,
  transcriptArgMatches,
} from "../src/subagent_watcher.ts";
import type { AgyMcpServer } from "../src/mcp_servers.ts";
import { SwarmWatcher } from "../src/swarm_watcher.ts";
import * as transportExports from "../src/transport.ts";
import {
  AGY_HELLO,
  AGY_SYNC_TYPE,
  AgyTransport,
  AgyTransportConnection,
  DEFAULT_APPENDED_SYSTEM_PROMPT,
  buildHandoffReminder,
  buildHandoffTranscript,
  runAgyAuxiliaryPrompt,
  withoutReminders,
  type AcpExitInfo,
  type AgyAcpTransport,
  type AgyTransportRuntime,
  type AgyTransportTimings,
} from "../src/transport.ts";

// --- Test Harness ------------------------------------------------------------

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3_000,
  stepMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

const unexpectedAccountCall = async (): Promise<never> => {
  throw new Error("Unexpected account operation");
};

const noAccounts = {
  isApiKeyMode: false,
  handleAuthConfigChanged() {},
  getAccounts: unexpectedAccountCall,
  addAccount: unexpectedAccountCall,
  activateAccount: unexpectedAccountCall,
  removeAccount: unexpectedAccountCall,
  setAccountEnabled: unexpectedAccountCall,
  renameAccount: unexpectedAccountCall,
  reorderAccounts: unexpectedAccountCall,
  setBalanceStrategy: unexpectedAccountCall,
  refreshAccountQuota: unexpectedAccountCall,
  selectAccount: unexpectedAccountCall,
  prepareSessionAccount: unexpectedAccountCall,
  ensureTurnAccount: async () => ({
    switched: false, fromAccountId: null, fromAccount: null,
    toAccountId: null, toAccount: null, toFingerprint: null,
  }),
  failoverAccount: unexpectedAccountCall,
};

type FakeAgentHandler = (
  agent: FakeAcpTransport,
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown> | unknown;

class FakeAcpTransport implements AgyAcpTransport {
  private readonly listeners = new Set<(msg: Record<string, unknown>) => void>();
  private readonly doneListeners = new Set<() => void>();
  private readonly asked = new Map<number, Deferred<unknown>>();
  private readonly exitDeferred = deferred<AcpExitInfo>();
  private nextId = 1000;
  ended = false;
  idle = false;
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly exited: Promise<AcpExitInfo> = this.exitDeferred.promise;

  constructor(private readonly handler: FakeAgentHandler) {}

  onMessage(cb: (msg: Record<string, unknown>) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  onDone(cb: () => void): () => void {
    if (this.ended) {
      cb();
      return () => {};
    }
    this.doneListeners.add(cb);
    return () => this.doneListeners.delete(cb);
  }

  touch(): void {}

  write(message: Record<string, unknown>): void {
    if (this.ended) return;
    if (typeof message.method === "string") {
      const method = message.method;
      const params =
        message.params && typeof message.params === "object"
          ? (message.params as Record<string, unknown>)
          : {};
      this.requests.push({ method, params });
      const id = message.id;
      if (id === undefined || id === null) {
        void Promise.resolve(this.handler(this, method, params)).catch(() => {});
        return;
      }
      void Promise.resolve()
        .then(() => this.handler(this, method, params))
        .then(
          (result) => this.send({ jsonrpc: "2.0", id, result }),
          (err: unknown) => {
            const code =
              err && typeof err === "object" && typeof (err as { code?: unknown }).code === "number"
                ? (err as { code: number }).code
                : -32603;
            const msg = err instanceof Error ? err.message : String(err);
            const data =
              err && typeof err === "object" && "data" in err
                ? (err as { data: unknown }).data
                : undefined;
            this.send({
              jsonrpc: "2.0",
              id,
              error: { code, message: msg, ...(data !== undefined ? { data } : {}) },
            });
          },
        );
      return;
    }
    if (typeof message.id === "number") {
      const pending = this.asked.get(message.id);
      if (pending) {
        this.asked.delete(message.id);
        pending.resolve(message.result);
      }
    }
  }

  send(message: Record<string, unknown>): void {
    if (this.ended) return;
    for (const cb of [...this.listeners]) cb(message);
  }

  say(sessionId: string, update: Record<string, unknown>): void {
    this.send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update },
    });
  }

  ask(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = ++this.nextId;
    const d = deferred<unknown>();
    this.asked.set(id, d);
    this.send({ jsonrpc: "2.0", id, method, params });
    return d.promise;
  }

  close(code = 0, stderr = ""): void {
    if (this.ended) return;
    this.ended = true;
    this.exitDeferred.resolve({ code, stderr });
    for (const cb of [...this.doneListeners]) cb();
    this.doneListeners.clear();
    this.listeners.clear();
  }
}

const ownServer = (name: string, more: Partial<AgyMcpServer> = {}): AgyMcpServer => ({
  name, scope: "plugin", disabled: false, tools: null, switch: { file: "mcp_config.json", key: name }, ...more,
});

class FakeRuntime implements AgyTransportRuntime {
  readonly started: FakeAcpTransport[] = [];
  readonly deleted: string[] = [];
  warmCount = 0;
  installedVersion: string | null = "1.5.19";
  onSync?: () => Promise<CredentialSyncResult> | CredentialSyncResult;

  constructor(
    private readonly makeAgent: () => FakeAcpTransport,
    readonly brainDir: string | null = null,
  ) {}

  async version(): Promise<string | null> {
    return this.installedVersion;
  }

  readonly withAddons: (boolean | undefined)[] = [];
  readonly projectMcp: string[][] = [];
  localNotes?: string[];
  askAgy?: AgyTransportRuntime["askAgy"];
  ownServers: AgyMcpServer[] = [];
  mcpServers(): AgyMcpServer[] {
    return this.ownServers;
  }
  async switchMcpServer(server: AgyMcpServer, enabled: boolean): Promise<void> {
    server.disabled = !enabled;
  }
  addonInstructions: string[] = [];

  readonly compactAt: (number | null | undefined)[] = [];
  quota?: AgyTransportRuntime["quota"];
  cachedModels?: AgyTransportRuntime["cachedModels"];
  failoverAccount?: AgyTransportRuntime["failoverAccount"];
  terminalCommand?: AgyTransportRuntime["terminalCommand"];
  setSetting?: AgyTransportRuntime["setSetting"];

  async start(
    _cwd: string,
    opts?: { addons?: boolean; compactAt?: number | null; projectMcp?: string[] },
  ): Promise<AgyAcpTransport> {
    this.projectMcp.push(opts?.projectMcp ?? []);
    this.withAddons.push(opts?.addons);
    this.compactAt.push(opts?.compactAt);
    const agent = this.makeAgent();
    this.started.push(agent);
    return agent;
  }

  warm(): void {
    this.warmCount++;
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.deleted.push(sessionId);
  }

  async syncCredentials(): Promise<CredentialSyncResult> {
    if (this.onSync) return await this.onSync();
    return { changed: false };
  }
}

interface MockStore {
  sessionId: string;
  file: string | null;
  chain: Record<string, unknown>[];
  extras: Record<string, unknown>[];
}

function createHostAndSessionCtx(opts: {
  root: string;
  cwd: string;
  sessionId?: string;
  instanceId?: string;
  resumeId?: string;
  storeFile?: string | null;
  initialChain?: Record<string, unknown>[];
  initialExtras?: Record<string, unknown>[];
  model?: string;
  effort?: string;
  permissionMode?: string;
  autocompact?: number;
  persist?: boolean;
  approvesAll?: boolean;
  brief?: ForeignBrief & { autoMemoryDir?: string };
  mcpServers?: McpHttpServerConfig[];
  sdkServers?: string[];
  config?: Record<string, unknown>;
  onMcpCall?: (
    server: string,
    message: Record<string, unknown>,
    instanceId?: string,
  ) => Promise<Record<string, unknown> | null>;
}): {
  host: KernelHostContext;
  ctx: KernelSessionContext;
  store: MockStore;
  stream: Record<string, unknown>[];
  storeNotes: Array<{ op: string; entry: Record<string, unknown> }>;
  progress: Array<{ actionId: string; progress: number | null }>;
  onStream: (cb: (msg: Record<string, unknown>) => void) => () => void;
  configure: (config: Record<string, unknown>) => void;
} {
  const sessionId = opts.sessionId ?? opts.resumeId ?? "12345678-1111-2222-3333-444444444444";
  const instanceId = opts.instanceId ?? `inst-${sessionId}`;
  const store: MockStore = {
    sessionId,
    file: opts.storeFile ?? null,
    chain: [...(opts.initialChain ?? [])],
    extras: [...(opts.initialExtras ?? [])],
  };
  const stream: Record<string, unknown>[] = [];
  const streamListeners = new Set<(m: Record<string, unknown>) => void>();
  const storeNotes: Array<{ op: string; entry: Record<string, unknown> }> = [];
  const progress: Array<{ actionId: string; progress: number | null }> = [];
  const configListeners = new Set<(u: { config: Record<string, unknown>; secrets: Record<string, string>; proxyEnv: Record<string, string> }) => void>();

  const host: KernelHostContext = {
    protocolVersion: 2,
    appVersion: "1.0.0",
    platform: process.platform,
    arch: process.arch,
    dataDir: join(opts.root, "data"),
    pluginDataDir: join(opts.root, "plugin-data"),
    locale: "en",
    config: { ...(opts.config ?? {}) },
    secrets: {},
    proxyEnv: {},
    env: {
      HOME: opts.root,
      PATH: process.env.PATH,
      BAOCODE_AGY_SKIP_LEGACY_ADOPT: "1",
      BAOCODE_AGY_IGNORE_SYSTEM: "1",
    },
    hostInfo: {
      isRemote: false,
      platform: process.platform,
      arch: process.arch,
    },
    log() {},
    async openUrl() {
      return true;
    },
    async beforeEdit() {},
    async afterEdit() {},
    onConfigUpdated(cb) {
      configListeners.add(cb);
      return () => configListeners.delete(cb);
    },
    reportActionProgress(actionId, value) {
      progress.push({ actionId, progress: value });
    },
    reportAccountsUpdated() {},
    reportQuotaUpdated() {},
    reportStatusUpdated() {},
    reportModelsUpdated() {},
    async promptInput() {
      return null;
    },
    async downloadAsset() {
      return { path: "" };
    },
    async forwardLoopback() {
      return { localPort: 0, id: "" };
    },
    async closeLoopback() {},
    async readLocalCredentials() {
      return null;
    },
    mcpCall: opts.onMcpCall
      ? opts.onMcpCall
      : (undefined as unknown as KernelHostContext["mcpCall"]),
    storeNote(_id, note, op = "note") {
      storeNotes.push({ op, entry: note });
      if (op === "append") {
        store.chain.push(note);
      } else if (note.op === "rewindTo") {
        const at = store.chain.findIndex(
          (e) => e.uuid === (note.entry as Record<string, unknown>).uuid,
        );
        if (at >= 0) store.chain.splice(at);
      } else {
        store.extras.push(note);
      }
      if (store.file) {
        mkdirSync(dirname(store.file), { recursive: true });
        appendFileSync(store.file, `${JSON.stringify(note)}\n`, "utf8");
      }
    },
    async readStoreChain() {
      const leaf =
        store.chain.length > 0 && typeof store.chain[store.chain.length - 1].uuid === "string"
          ? (store.chain[store.chain.length - 1].uuid as string)
          : null;
      return {
        chain: [...store.chain],
        ...(store.file === null ? { extras: [...store.extras] } : {}),
        file: store.file,
        sessionId: store.sessionId,
        leaf,
      };
    },
    async getSecret() {
      return null;
    },
    async setSecret() {},
    async deleteSecret() {},
  };

  const emitStream = (message: Record<string, unknown>) => {
    stream.push(message);
    for (const cb of [...streamListeners]) cb(message);
  };
  const emit = createSessionEmitter(
    () => {},
    () => {},
    emitStream,
  );

  const ctx: KernelSessionContext = {
    instanceId,
    cwd: opts.cwd,
    resume: opts.resumeId
      ? {
          id: opts.resumeId,
          title: "Resumed",
          updatedAt: Date.now(),
          cwd: opts.cwd,
          ...(store.file ? { path: store.file } : {}),
        }
      : undefined,
    settings: {},
    mcpServers: opts.mcpServers ?? [],
    sdkServers: opts.sdkServers ?? [],
    brief: opts.brief,
    persist: opts.persist ?? true,
    approvesAll: opts.approvesAll ?? false,
    autocompact: opts.autocompact,
    permissionMode: opts.permissionMode,
    effort: opts.effort,
    model: opts.model,
    sessionId,
    hostInfo: host.hostInfo,
    host,
    emit,
    emitStream,
    async beforeEdit() {},
    async afterEdit() {},
  };

  return {
    host,
    ctx,
    store,
    stream,
    storeNotes,
    progress,
    configure(config) {
      Object.assign(host.config, config);
      for (const cb of configListeners) cb({ config: host.config, secrets: {}, proxyEnv: {} });
    },
    onStream: (cb) => {
      streamListeners.add(cb);
      return () => streamListeners.delete(cb);
    },
  };
}

class KernelHarness {
  readonly asked: Record<string, unknown>[] = [];
  readonly results: Record<string, unknown>[] = [];
  allow: boolean;
  answers: Record<string, string>;
  onControlRequest?: (
    req: Record<string, unknown>,
  ) => Record<string, unknown> | undefined;

  constructor(
    readonly transport: AgyTransport,
    readonly stream: Record<string, unknown>[],
    onStream: (cb: (m: Record<string, unknown>) => void) => () => void,
    opts: {
      allow?: boolean;
      answers?: Record<string, string>;
      onControlRequest?: (
        req: Record<string, unknown>,
      ) => Record<string, unknown> | undefined;
    } = {},
  ) {
    this.allow = opts.allow ?? true;
    this.answers = opts.answers ?? {};
    this.onControlRequest = opts.onControlRequest;

    onStream((message) => {
      if (message.type === "control_request") {
        // Every plugin-originated control_request must use the distinct `agy-`
        // prefix so it never collides with host `baocode-` request IDs.
        expect(String(message.request_id)).toMatch(/^agy-\d+$/);
        const req = message.request as Record<string, unknown>;
        this.asked.push(req);
        const custom = this.onControlRequest?.(req);
        let responsePayload: Record<string, unknown>;
        if (custom !== undefined) {
          responsePayload = custom;
        } else if (req.subtype === "can_use_tool" && req.tool_name === "ExitPlanMode") {
          responsePayload = { behavior: "deny", message: "Plan shown to user." };
        } else if (req.subtype === "can_use_tool" && req.tool_name === "AskUserQuestion") {
          responsePayload = {
            behavior: "allow",
            updatedInput: {
              ...(req.input as Record<string, unknown>),
              answers: this.answers,
            },
          };
        } else if (req.subtype === "can_use_tool") {
          responsePayload = {
            behavior: this.allow ? "allow" : "deny",
            message: "no",
          };
        } else {
          responsePayload = {};
        }
        queueMicrotask(() => {
          this.transport.write({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: message.request_id,
              response: responsePayload,
            },
          });
        });
      }
      if (message.type === "result") {
        this.results.push(message);
      }
    });
  }

  async send(
    text: string,
    opts: {
      uuid?: string;
      priority?: string;
      _handoff?: string | Record<string, unknown>;
      _brief?: ForeignBrief & { text?: string };
    } = {},
  ): Promise<Record<string, unknown>> {
    return this.sendContent([{ type: "text", text }], opts);
  }

  async sendContent(
    content: Record<string, unknown>[],
    opts: {
      uuid?: string;
      priority?: string;
      _handoff?: string | Record<string, unknown>;
      _brief?: ForeignBrief & { text?: string };
    } = {},
  ): Promise<Record<string, unknown>> {
    const before = this.results.length;
    this.transport.write({
      type: "user",
      ...(opts.uuid ? { uuid: opts.uuid } : {}),
      ...(opts.priority ? { priority: opts.priority } : {}),
      ...(opts._handoff ? { _handoff: opts._handoff } : {}),
      ...(opts._brief ? { _brief: opts._brief } : {}),
      message: { role: "user", content },
    });
    await waitFor(() => this.results.length > before);
    return this.results[this.results.length - 1];
  }

  async control(
    subtype: string,
    fields: Record<string, unknown> = {},
    requestId = `ctrl-${Math.random().toString(36).slice(2)}`,
  ): Promise<Record<string, unknown>> {
    this.transport.write({
      type: "control_request",
      request_id: requestId,
      request: { subtype, ...fields },
    });
    await waitFor(() =>
      this.stream.some(
        (m) =>
          m.type === "control_response" &&
          (m.response as Record<string, unknown> | undefined)?.request_id === requestId,
      ),
    );
    const msg = this.stream.findLast(
      (m) =>
        m.type === "control_response" &&
        (m.response as Record<string, unknown> | undefined)?.request_id === requestId,
    )!;
    return msg.response as Record<string, unknown>;
  }
}

const FAST_TIMINGS: AgyTransportTimings = {
  idleForMs: 5_000,
  botIdleForMs: 80,
  maxLiveProcesses: 2,
  cancelGraceMs: 40,
  bgTaskPollIntervalMs: 20,
  bgBlockIdleFlushDelayMs: 35,
  subagentPollIntervalMs: 20,
  subagentIdlePollsToStop: 2,
  subagentMissingPollsToStop: 4,
  fallbackTranscriptRetryDelayMs: 15,
  swarmPollIntervalMs: 25,
};

function defaultAgent(
  reply = "Done.",
  opts: { sessionId?: string; resumes?: boolean } = {},
): FakeAgentHandler {
  const sid = opts.sessionId ?? "agy-1";
  return (_agent, method) => {
    switch (method) {
      case "initialize":
        return { protocolVersion: 1 };
      case "session/new":
        return { sessionId: sid };
      case "session/resume":
        if (opts.resumes === false) {
          throw Object.assign(new Error("no such session"), { code: -32000 });
        }
        return {};
      case "session/set_config_option":
      case "session/set_mode":
        return {};
      case "session/prompt":
        if (reply) {
          _agent.say(sid, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: reply },
          });
        }
        return { stopReason: "end_turn" };
      default:
        return {};
    }
  };
}

// --- Tests -------------------------------------------------------------------

describe("AgyTransport & plugin integration", () => {
  let root: string;
  let cwd: string;
  let brainDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "baocode-agy-transport-"));
    cwd = join(root, "project");
    brainDir = join(root, "brain");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(brainDir, { recursive: true });
    SwarmWatcher.clearDiskCache();
  });

  afterEach(async () => {
    for (const t of new Set(AgyTransport.running.values())) {
      await t.end();
    }
    AgyTransport.running.clear();
    rmSync(root, { recursive: true, force: true });
  });

  test("handshake, streaming text/thought, unsigned thought exclusion, tool calls, and sync marker", async () => {
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            agent.say(sid, {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "secret thought" },
            });
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "call 1",
              name: "run_command",
              kind: "execute",
              status: "pending",
              rawInput: { CommandLine: "ls", toolSummary: "List files" },
            });
            const ans = (await agent.ask("session/request_permission", {
              sessionId: sid,
              toolCall: { toolCallId: "call 1" },
              options: [
                { optionId: "allow", kind: "allow_once", name: "Allow" },
                { optionId: "deny", kind: "reject_once", name: "Deny" },
              ],
            })) as { outcome: { optionId?: string } };
            const ok = ans.outcome.optionId === "allow";
            agent.say(sid, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call 1",
              status: ok ? "completed" : "failed",
              content: [{ type: "content", content: { text: ok ? "a.txt" : "denied" } }],
            });
            agent.say(sid, {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: "ignored replay" },
            });
            agent.say(sid, {
              sessionUpdate: "config_option_update",
              configOptions: [
                { id: "model", currentValue: "gemini-3.8-flash" },
                { id: "thought_level", currentValue: "medium" },
              ],
            });
            agent.say(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Done." },
            });
            return { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 3 } };
          }
          return defaultAgent("")(agent, method, params);
        }),
      brainDir,
    );

    const { ctx, stream, store, onStream } = createHostAndSessionCtx({
      root,
      cwd,
      model: "gemini-3.8-flash",
      effort: "high",
    });
    const transport = new AgyTransport(ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);

    const initResp = await kernel.control("initialize");
    expect(initResp.subtype).toBe("success");
    const initPayload = initResp.response as { commands: Array<{ name: string }>; current_permission_mode: string };
    expect(initPayload.commands.some((c) => c.name === "swarm")).toBe(true);
    expect(initPayload.commands.some((c) => c.name === "compact")).toBe(true);
    expect(initPayload.current_permission_mode).toBe("default");

    const result = await kernel.send("list files", { uuid: "u1" });
    expect(result.subtype).toBe("success");
    expect(result.is_error).toBe(false);
    expect((result.usage as { input_tokens: number; output_tokens: number }).input_tokens).toBe(12);
    expect((result.usage as { output_tokens: number }).output_tokens).toBe(3);

    const agent = runtime.started[0];
    expect(agent.requests.slice(0, 2).map((r) => r.method)).toEqual([
      "initialize",
      "session/new",
    ]);
    expect(agent.requests[0].params).toEqual(AGY_HELLO);
    const opts = agent.requests
      .filter((r) => r.method === "session/set_config_option")
      .map((r) => `${r.params.configId}=${r.params.value}`);
    expect(opts).toEqual(["model=gemini-3.8-flash", "thought_level=high"]);

    // Live stream included unsigned thinking, but store chain excluded it.
    const streamedThinking = stream.find(
      (m) =>
        m.type === "assistant" &&
        Array.isArray((m.message as { content: unknown[] }).content) &&
        ((m.message as { content: Array<{ type: string }> }).content[0]?.type === "thinking"),
    );
    expect(streamedThinking).toBeDefined();
    expect(
      (((streamedThinking!.message as { content: Array<{ signature: string }> }).content[0])).signature,
    ).toBe("");

    const persistedBlocks = store.chain.flatMap((e) =>
      ((e.message as { content: Array<{ type: string }> })?.content ?? []).map(
        (b) => `${e.type}:${b.type}`,
      ),
    );
    expect(persistedBlocks).toEqual([
      "user:text",
      "assistant:tool_use",
      "user:tool_result",
      "assistant:text",
    ]);

    const toolUseEntry = store.chain.find(
      (e) =>
        e.type === "assistant" &&
        (e.message as { content: Array<{ type: string }> }).content[0]?.type === "tool_use",
    )!;
    expect(((toolUseEntry.message as { id: string }).id).startsWith("msg_agy_")).toBe(true);
    expect(
      ((toolUseEntry.message as { content: Array<{ id: string }> }).content[0]).id,
    ).toBe("toolu_agy_call_1");

    const sync = store.extras.findLast((e) => e.type === AGY_SYNC_TYPE)!;
    expect(sync.agySessionId).toBe("agy-1");
    expect(sync.syncedUuid).toBe(store.chain[store.chain.length - 1].uuid);

    // config_option_update updated effort.
    const settings = (await kernel.control("get_settings")).response as {
      applied: { model: string; effort: string };
    };
    expect(settings.applied).toEqual({ model: "gemini-3.8-flash", effort: "medium" });
  });

  test("real fake-ACP subprocess end-to-end via AgyRuntimeManager and createAntigravityKernel", async () => {
    const fakeScript = join(root, "fake-agy.ts");
    const wrapper = join(root, "fake-agy.sh");
    writeFileSync(
      fakeScript,
      `
const decoder = new TextDecoder();
let buf = "";
const send = (obj: unknown) => {
  process.stdout.write(JSON.stringify(obj) + "\\n");
};
const reader = Bun.stdin.stream().getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += decoder.decode(value, { stream: true });
  let idx = buf.indexOf("\\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "subproc-1",
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "custom", description: "Custom cmd" }],
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "subproc-1" } });
    } else if (msg.method === "session/set_config_option" || msg.method === "session/set_mode") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hello from real subprocess!" },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
}
`,
      "utf8",
    );
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.9.0-test"
  exit 0
fi
exec "${process.execPath}" run "${fakeScript}" "$@"
`,
      "utf8",
    );
    chmodSync(wrapper, 0o755);

    const { host, ctx, stream, onStream } = createHostAndSessionCtx({
      root,
      cwd,
      model: "gemini-3.8-flash",
      config: { binaryPath: wrapper, autoWarm: false },
    });
    const kernelDef = createAntigravityKernel({
      runtimeOptions: {
        root: join(root, "agy-root"),
        adoptLegacy: false,
        autoWarm: false,
        binaryPath: wrapper,
        probeCredential: async () => null,
      },
      timings: FAST_TIMINGS,
    });
    const health = await kernelDef.checkHealth!(host);
    expect(health.status).toBe("ready");
    expect(health.version).toBe("1.9.0");

    const session = (await kernelDef.createSession(ctx)) as AgyTransport;
    const harness = new KernelHarness(session, stream, onStream);
    const res = await harness.send("ping", { uuid: "sub-u1" });
    expect(res.subtype).toBe("success");
    expect(res.is_error).toBe(false);

    const assistantText = stream.find(
      (m) =>
        m.type === "assistant" &&
        ((m.message as { content: Array<{ type: string; text?: string }> }).content[0]?.type === "text"),
    );
    expect(
      ((assistantText!.message as { content: Array<{ text: string }> }).content[0]).text,
    ).toBe("Hello from real subprocess!");

    const cmdsChanged = stream.find(
      (m) => m.type === "system" && m.subtype === "commands_changed",
    );
    expect(cmdsChanged).toBeDefined();

    await kernelDef.shutdown!();
    expect(session.isClosed).toBe(true);
    expect(AgyTransport.running.size).toBe(0);
    // Reference AgyRuntimeManager so test verifies class compatibility.
    expect(typeof AgyRuntimeManager).toBe("function");
  });

  test("DioCode: the app is told of each file agy-fast's batch edit changes, before and after", async () => {
    writeFileSync(join(cwd, "a.ts"), "1");
    // What each file held when the app was told: it keeps that, to undo to.
    const told: string[] = [];
    const edit = (id: string, input: Record<string, unknown>) => ({
      toolCallId: id,
      name: "mcp_agy-fast_fast_apply_edits",
      kind: "other",
      status: "pending",
      rawInput: { toolSummary: "Edit", ...input },
    });
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method !== "session/prompt") return defaultAgent("")(agent, method, params);
          const edits = [{ path: "a.ts" }, { path: "/elsewhere/b.ts" }, { path: "a.ts" }];
          for (const call of [
            edit("batch", { cwd, edits }),
            // As agy sends it when it lists the tool lazily; without a folder of its own.
            edit("text", { edits: JSON.stringify([{ path: "sub/c.ts" }]) }),
            edit("relative", { cwd: "nested", edits: [{ path: "d.ts" }] }),
            edit("trial", { cwd, edits, dryRun: true }),
            edit("broken", { edits: "[{" }),
          ]) {
            agent.say("agy-1", { sessionUpdate: "tool_call", ...call });
            const { outcome } = (await agent.ask("session/request_permission", {
              sessionId: "agy-1",
              toolCall: { toolCallId: call.toolCallId },
              options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }],
            })) as { outcome: { optionId?: string } };
            expect(outcome.optionId).toBe("yes");
            writeFileSync(join(cwd, "a.ts"), "2");
            agent.say("agy-1", {
              sessionUpdate: "tool_call_update",
              toolCallId: call.toolCallId,
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: "Applied" } }],
            });
          }
          return { stopReason: "end_turn" };
        }),
    );
    runtime.ownServers = [ownServer("agy-fast_fast")];
    const { ctx, stream, onStream } = createHostAndSessionCtx({
      root,
      cwd,
      permissionMode: "bypassPermissions",
    });
    const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream, {
      onControlRequest: (req) => {
        if (req.subtype !== "hook_callback") return undefined;
        const input = req.input as { tool_input: { file_path: string } };
        const path = input.tool_input.file_path;
        told.push(`${req.callback_id} ${path}${path.endsWith("a.ts") ? ` ${readFileSync(join(cwd, "a.ts"), "utf8")}` : ""}`);
        return {};
      },
    });
    const matcher = "Edit|Write|MultiEdit|NotebookEdit";
    await kernel.control("initialize", {
      hooks: {
        PreToolUse: [{ matcher, hookCallbackIds: ["before"] }],
        PostToolUse: [{ matcher, hookCallbackIds: ["after"] }],
      },
    });
    await kernel.send("rename it");
    await waitFor(() => told.length >= 8);

    const a = join(cwd, "a.ts");
    expect(told.filter((line) => line.startsWith("before"))).toEqual([
      `before ${a} 1`,
      "before /elsewhere/b.ts",
      `before ${join(cwd, "sub/c.ts")}`,
      `before ${join(cwd, "nested/d.ts")}`,
    ]);
    expect(told.filter((line) => line.startsWith("after"))).toEqual([
      `after ${a} 2`,
      "after /elsewhere/b.ts",
      `after ${join(cwd, "sub/c.ts")}`,
      `after ${join(cwd, "nested/d.ts")}`,
    ]);
    const shown = stream.flatMap((m) =>
      m.type === "assistant" ? (m.message as { content: { name?: string }[] }).content : [],
    );
    expect(shown.find(({ name }) => name)?.name).toBe("mcp__agy-fast_fast__apply_edits");
    expect(runtime.withAddons).toEqual([true]);
    await transport.end();
  });

  test("DioCode: a project of another machine has none of the add-ons, whose tools are for this one's files", async () => {
    const runtime = new FakeRuntime(() => new FakeAcpTransport(defaultAgent()));
    runtime.addonInstructions = ["Be lazy."];
    const { ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
    ctx.workspace = { folders: [], tools: [] };
    const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
    await new KernelHarness(transport, stream, onStream).send("hello");
    expect(runtime.withAddons).toEqual([false]);
    // Words are for any machine's files.
    const opened = runtime.started[0].requests.find((r) => r.method === "session/new");
    expect(JSON.stringify(opened)).toContain("Be lazy.");
    await transport.end();
  });

  test("MCP server pass-through, local SDK loopback bridge, _noteMcpResult, and mcp_status", async () => {
    const mcpCalls: Array<{
      server: string;
      message: Record<string, unknown>;
      instanceId?: string;
    }> = [];
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            const created = agent.requests.find((r) => r.method === "session/new")!;
            const servers = created.params.mcpServers as Array<{
              type: string;
              name: string;
              url: string;
              headers: Array<{ name: string; value: string }>;
            }>;
            expect(servers.find((s) => s.name === "host-mcp")).toEqual({
              type: "http",
              name: "host-mcp",
              url: "http://127.0.0.1:9999/mcp",
              headers: [{ name: "Authorization", value: "Bearer host-tok" }],
            });
            const localSrv = servers.find((s) => s.name === "baocode")!;
            expect(localSrv.type).toBe("http");
            expect(localSrv.headers[0].name).toBe("Authorization");

            // Unauthorized request gets 404.
            const unauth = await fetch(localSrv.url, { method: "POST", body: "{}" });
            expect(unauth.status).toBe(404);

            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "call_m",
              name: "mcp_baocode_browser_open",
              kind: "other",
              status: "in_progress",
              rawInput: { url: "https://example.com" },
            });
            const resp = await fetch(localSrv.url, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                Authorization: localSrv.headers[0].value,
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 4,
                method: "tools/call",
                params: {
                  _meta: { "antigravity.google/conversation_id": sid },
                  name: "browser_open",
                  arguments: { url: "https://example.com" },
                },
              }),
            });
            expect(resp.status).toBe(200);
            const body = (await resp.json()) as { result: { content: Array<{ text: string }> } };
            expect(body.result.content[0].text).toBe("page opened");

            agent.say(sid, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_m",
              status: "completed",
            });
            return { stopReason: "end_turn" };
          }
          return defaultAgent("")(agent, method, params);
        }),
    );

    const { ctx, stream, onStream } = createHostAndSessionCtx({
      root,
      cwd,
      mcpServers: [
        {
          name: "host-mcp",
          type: "http",
          url: "http://127.0.0.1:9999/mcp",
          headers: { Authorization: "Bearer host-tok" },
        },
      ],
      sdkServers: ["baocode"],
      onMcpCall: async (server, message, instanceId) => {
        mcpCalls.push({ server, message, instanceId });
        return {
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: "page opened" }] },
        };
      },
    });
    const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);

    const status = (await kernel.control("mcp_status")).response as { mcpServers: unknown[] };
    expect(status.mcpServers).toEqual([]);

    await kernel.send("open");
    expect(mcpCalls.length).toBe(1);
    expect(mcpCalls[0].instanceId).toBe(ctx.instanceId);
    const toolResult = stream.findLast(
      (m) =>
        m.type === "user" &&
        m.isReplay !== true &&
        ((m.message as { content: Array<{ type: string }> }).content[0]?.type === "tool_result"),
    )!;
    const block = (toolResult.message as { content: Array<{ tool_use_id: string; content: string }> }).content[0];
    expect(block.tool_use_id).toBe("toolu_agy_call_m");
    expect(block.content).toBe("page opened");
  });

  test("ForeignBrief injection, ownPrompt, brief diff note on subsequent turn, and autoMemoryDir auto-allow", async () => {
    const memoryDir = join(root, "memory");
    mkdirSync(memoryDir, { recursive: true });
    let memPermReply: unknown;
    let projPermAsked = false;

    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            if (agent.requests.filter((r) => r.method === "session/prompt").length === 1) {
              memPermReply = await agent.ask("session/request_permission", {
                sessionId: sid,
                toolCall: {
                  toolCallId: "mem-1",
                  name: "write_file",
                  kind: "edit",
                  rawInput: { Path: join(memoryDir, "prefs.md"), Content: "hi" },
                },
                options: [{ optionId: "allow", kind: "allow_once" }],
              });
              await agent.ask("session/request_permission", {
                sessionId: sid,
                toolCall: {
                  toolCallId: "proj-1",
                  name: "write_file",
                  kind: "edit",
                  rawInput: { Path: join(cwd, "app.ts"), Content: "x" },
                },
                options: [{ optionId: "allow", kind: "allow_once" }],
              });
            }
            return { stopReason: "end_turn" };
          }
          return defaultAgent("")(agent, method, params);
        }),
    );

    const { ctx, stream, onStream } = createHostAndSessionCtx({
      root,
      cwd,
      brief: {
        instructions: "Extra instructions.",
        files: [
          { path: join(cwd, "CLAUDE.md"), type: "project", text: "## CLAUDE.md\nAlways test." },
        ],
        skills: [
          { name: "deploy", text: "- deploy: Ship to prod (/skills/deploy/SKILL.md)" },
        ],
        autoMemoryDir: memoryDir,
      },
    });
    const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream, {
      onControlRequest: (req) => {
        if (req.subtype === "can_use_tool") {
          projPermAsked = true;
          return { behavior: "allow" };
        }
        return undefined;
      },
    });

    const init = (await kernel.control("initialize")).response as {
      commands: Array<{ name: string; builtin: boolean; description: string; argumentHint: string }>;
    };
    expect(init.commands.find((c) => c.name === "goal")).toMatchObject({ subcommands: ["pause", "resume", "edit", "clear"] });
    const deployCmd = init.commands.find((c) => c.name === "deploy");
    expect(deployCmd).toEqual({
      name: "deploy",
      builtin: false,
      description: "Ship to prod",
      argumentHint: "",
    });

    await kernel.send("first");
    const newParams = runtime.started[0].requests.find((r) => r.method === "session/new")!.params;
    const append = (
      ((newParams._meta as Record<string, unknown>).antigravity as Record<string, unknown>)
        .systemPrompt as { append: string }
    ).append;
    expect(append).toContain(DEFAULT_APPENDED_SYSTEM_PROMPT);
    expect(append).toContain("Extra instructions.");
    expect(append).toContain("Always test.");
    expect(append).toContain("- deploy: Ship to prod");
    expect((memPermReply as { outcome: { optionId: string } }).outcome.optionId).toBe("allow");
    expect(projPermAsked).toBe(true);
    expect(kernel.asked.length).toBe(1);

    // Update brief on subsequent turn -> diff note injected.
    await kernel.send("second", {
      _brief: {
        files: [
          { path: join(cwd, "CLAUDE.md"), type: "project", text: "## CLAUDE.md\nAlways test twice." },
        ],
        skills: [
          { name: "deploy", text: "- deploy: Ship to prod (/skills/deploy/SKILL.md)" },
          { name: "lint", text: "- lint: Run linter (/skills/lint/SKILL.md)" },
        ],
      },
    });
    const prompt2 = runtime.started[0].requests.filter((r) => r.method === "session/prompt")[1]
      .params.prompt as Array<{ text: string }>;
    expect(prompt2[0].text).toContain("Always test twice.");
    expect(prompt2[0].text).toContain("- lint: Run linter");

    // ownPrompt omits default coding prompt and project CLAUDE.md.
    const ownCtx = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "own-sess-1",
      brief: {
        ownPrompt: true,
        instructions: "You are a bot.",
        files: [{ path: join(cwd, "CLAUDE.md"), type: "project", text: "SECRET" }],
        skills: [],
      },
    });
    const ownRuntime = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("ok")));
    const ownTransport = new AgyTransport(ownCtx.ctx, {
      runtime: ownRuntime,
      timings: FAST_TIMINGS,
    });
    await new KernelHarness(ownTransport, ownCtx.stream, ownCtx.onStream).send("hi");
    const ownAppend = (
      (
        (
          ownRuntime.started[0].requests.find((r) => r.method === "session/new")!.params
            ._meta as Record<string, unknown>
        ).antigravity as Record<string, unknown>
      ).systemPrompt as { append: string }
    ).append;
    expect(ownAppend).toContain("You are a bot.");
    expect(ownAppend).toContain("<system-reminder>");
    expect(ownAppend).not.toContain("<citing_code>");
    expect(ownAppend).not.toContain("SECRET");
  });

  test("appends skillsDirectory to appendedPrompt when not already present in brief text", async () => {
    const stagedDir = join(root, "staged-skills");
    mkdirSync(stagedDir, { recursive: true });
    const runWithBrief = async (sessionId: string, brief: Record<string, unknown>): Promise<string> => {
      const { ctx, stream, onStream } = createHostAndSessionCtx({
        root,
        cwd,
        sessionId,
        brief: brief as unknown as NonNullable<Parameters<typeof createHostAndSessionCtx>[0]["brief"]>,
      });
      const runtime = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("ok")));
      const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
      await new KernelHarness(transport, stream, onStream).send("hi");
      transport.close();
      return (
        (
          (
            runtime.started[0].requests.find((r) => r.method === "session/new")!.params
              ._meta as Record<string, unknown>
          ).antigravity as Record<string, unknown>
        ).systemPrompt as { append: string }
      ).append;
    };

    const fromText = await runWithBrief("sd-1", {
      text: `# Skills\n- deploy: Ship (${join(stagedDir, "deploy", "SKILL.md")})`,
      files: [],
      skills: [],
      skillsDirectory: stagedDir,
    });
    expect(fromText).toContain(`Skills directory: ${stagedDir}`);

    const alreadyListed = await runWithBrief("sd-2", {
      text: `# Skills\nSkills directory: ${stagedDir}\n- deploy: Ship`,
      files: [],
      skills: [],
      skillsDirectory: stagedDir,
    });
    expect(alreadyListed.split(stagedDir).length - 1).toBe(1);

    const onlyDir = await runWithBrief("sd-3", {
      files: [],
      skills: [],
      skillsDirectory: stagedDir,
    });
    expect(onlyDir).toContain(`# Skills\nSkills directory: ${stagedDir}`);

    const dotAndExt = await runWithBrief("sd-4", {
      text: `# Skills\n- foo: desc (${join(stagedDir, ".claude", "skills", "foo", "SKILL.md")})\nBackup: ${stagedDir}.bak`,
      files: [],
      skills: [],
      skillsDirectory: stagedDir,
    });
    expect(dotAndExt).toContain(`Skills directory: ${stagedDir}`);

    const sentenceEnd = await runWithBrief("sd-5", {
      text: `Skills live in ${stagedDir}.`,
      files: [],
      skills: [],
      skillsDirectory: stagedDir,
    });
    expect(sentenceEnd.split(stagedDir).length - 1).toBe(1);
  });

  test("exposes disable-model-invocation skills and commands via brief.commands without advertising them in systemPrompt, and expands slash calls", async () => {
    const releaseDir = join(root, "skills", "release");
    const releaseSkill = join(releaseDir, "SKILL.md");
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(
      releaseSkill,
      [
        "---",
        "name: release",
        "description: Cut a release",
        "disable-model-invocation: true",
        "argument-hint: <version> <note>",
        "---",
        "Skill dir: ${CLAUDE_SKILL_DIR}",
        "Plugin root: ${CLAUDE_PLUGIN_ROOT}",
        "Version: $1, Note: $2, All: $ARGUMENTS",
      ].join("\n"),
    );

    const reviewCmdFile = join(root, "commands", "review.md");
    mkdirSync(join(root, "commands"), { recursive: true });
    writeFileSync(
      reviewCmdFile,
      [
        "---",
        "description: Review current diff",
        "---",
        "Inspect the git diff carefully.",
      ].join("\n"),
    );

    const runtime = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("ok")));
    const { ctx, stream, onStream } = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "manual-skill-1",
      brief: {
        files: [],
        skills: [
          {
            name: "model-only",
            text: "- model-only: Internal helper (/skills/model-only/SKILL.md)",
          },
        ],
        commands: [
          {
            name: "release",
            description: "Cut a release",
            path: releaseSkill,
            argumentHint: "<version> <note>",
            isSkill: true,
            pluginRoot: "/plugins/rel",
          },
          {
            name: "review",
            description: "Review current diff",
            path: reviewCmdFile,
            isSkill: false,
          },
          {
            name: "missing",
            description: "Fallback when file is absent",
            path: join(root, "skills", "missing", "SKILL.md"),
            isSkill: true,
          },
          {
            name: "plan",
            description: "Should not shadow builtin /plan",
            path: releaseSkill,
            isSkill: true,
          },
        ],
      },
    });
    const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);

    const init = (await kernel.control("initialize")).response as {
      commands: Array<{
        name: string;
        builtin: boolean;
        description: string;
        argumentHint: string;
      }>;
    };
    expect(init.commands.find((c) => c.name === "release")).toEqual({
      name: "release",
      builtin: false,
      description: "Cut a release",
      argumentHint: "<version> <note>",
    });
    expect(init.commands.find((c) => c.name === "review")).toEqual({
      name: "review",
      builtin: false,
      description: "Review current diff",
      argumentHint: "",
    });
    // user-invocable: false skills in brief.skills alone do not show up when brief.commands is present.
    expect(init.commands.find((c) => c.name === "model-only")).toBeUndefined();
    // Builtin commands are not shadowed by brief.commands.
    expect(init.commands.find((c) => c.name === "plan")?.builtin).toBe(true);

    // Invoke disable-model-invocation skill with quoted args.
    await kernel.send('/release v2.0 "hotfix build"');
    const newParams = runtime.started[0].requests.find(
      (r) => r.method === "session/new",
    )!.params;
    const append = (
      ((newParams._meta as Record<string, unknown>).antigravity as Record<
        string,
        unknown
      >).systemPrompt as { append: string }
    ).append;
    expect(append).toContain("model-only");
    expect(append).not.toContain("Cut a release");
    expect(append).not.toContain(releaseSkill);

    const prompts = runtime.started[0].requests
      .filter((r) => r.method === "session/prompt")
      .map((r) => r.params.prompt as Array<{ text: string }>);
    expect(prompts[0]![0]!.text).toContain(`Base directory for this skill: ${releaseDir}`);
    expect(prompts[0]![0]!.text).toContain(`Skill dir: ${releaseDir}`);
    expect(prompts[0]![0]!.text).toContain("Plugin root: /plugins/rel");
    expect(prompts[0]![0]!.text).toContain('Version: v2.0, Note: hotfix build, All: v2.0 "hotfix build"');
    expect(prompts[0]![0]!.text).not.toContain("disable-model-invocation");

    // Non-skill command expands body without skill base-dir prefix and appends ARGUMENTS when no placeholder exists.
    await kernel.send("/review main");
    const promptsAfterReview = runtime.started[0].requests
      .filter((r) => r.method === "session/prompt")
      .map((r) => r.params.prompt as Array<{ text: string }>);
    expect(promptsAfterReview[1]![0]!.text).toBe(
      "Inspect the git diff carefully.\n\nARGUMENTS: main",
    );

    // Missing file falls back cleanly to path pointer.
    await kernel.send("/missing extra");
    const promptsAfterMissing = runtime.started[0].requests
      .filter((r) => r.method === "session/prompt")
      .map((r) => r.params.prompt as Array<{ text: string }>);
    expect(promptsAfterMissing[2]![0]!.text).toContain(
      `Follow the instructions in ${join(root, "skills", "missing", "SKILL.md")} for /missing.`,
    );
    expect(promptsAfterMissing[2]![0]!.text).toContain("ARGUMENTS: extra");

    // Updating _brief with new commands emits commands_changed without leaking them into system/diff prompt.
    const beforeChanged = stream.filter(
      (m) => m.type === "system" && m.subtype === "commands_changed",
    ).length;
    await kernel.send("plain follow-up", {
      _brief: {
        files: [],
        skills: [
          {
            name: "model-only",
            text: "- model-only: Internal helper (/skills/model-only/SKILL.md)",
          },
        ],
        commands: [
          {
            name: "release",
            description: "Cut a release",
            path: releaseSkill,
            argumentHint: "<version> <note>",
            isSkill: true,
          },
          {
            name: "hotfix",
            description: "Emergency fix",
            path: reviewCmdFile,
            isSkill: false,
          },
        ],
      },
    });
    const changedEvents = stream.filter(
      (m) => m.type === "system" && m.subtype === "commands_changed",
    );
    expect(changedEvents.length).toBeGreaterThan(beforeChanged);
    const latestCmds = changedEvents[changedEvents.length - 1]!.commands as Array<{
      name: string;
    }>;
    expect(latestCmds.some((c) => c.name === "hotfix")).toBe(true);
    expect(latestCmds.some((c) => c.name === "review")).toBe(false);

    // Dotted/underscore names expand, and bodies starting with `/compact` are not re-parsed by acpPrompt.
    const slashBodyFile = join(root, "commands", "_v1.2.md");
    writeFileSync(slashBodyFile, "/compact keep this literal");
    await kernel.sendContent(
      [
        { type: "text", text: "<system-reminder>keep-me</system-reminder>" },
        { type: "text", text: "/_v1.2" },
      ],
      { _brief: { files: [], skills: [{ name: "model-only", text: "- model-only: Internal helper (/skills/model-only/SKILL.md)" }], commands: [{ name: "_v1.2", path: slashBodyFile, isSkill: false }] } },
    );
    const literalBlocks = runtime.started[0].requests
      .filter((r) => r.method === "session/prompt")
      .at(-1)!.params.prompt as Array<{ text: string }>;
    expect(literalBlocks.map((b) => b.text)).toEqual([
      "<system-reminder>keep-me</system-reminder>",
      "/compact keep this literal",
    ]);

    // Remote workspace skips local readFileSync even when a local file exists at command.path.
    const rRuntime = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("ok")));
    const r = createHostAndSessionCtx({
      root, cwd, sessionId: "remote-slash-1",
      mcpServers: [{ name: "remote", type: "http", url: "http://127.0.0.1:1/mcp" }],
      brief: { files: [], skills: [], commands: [{ name: "review", path: reviewCmdFile, isSkill: false }] },
    });
    r.ctx.workspace = { folders: [], ...r.ctx.workspace, tools: [] };
    const rTransport = new AgyTransport(r.ctx, { runtime: rRuntime, timings: FAST_TIMINGS });
    await new KernelHarness(rTransport, r.stream, r.onStream).send("/review main");
    const rPrompt = (rRuntime.started[0].requests.find((req) => req.method === "session/prompt")!.params.prompt as Array<{ text: string }>)[0]!.text;
    expect(rPrompt).toContain(`Follow the instructions in ${reviewCmdFile} for /review.`);
    expect(rPrompt).not.toContain("Inspect the git diff carefully.");
    rTransport.close();

    transport.close();
  });

  test("AskUserQuestion elicitation, permissions, hooks, updatedPermissions, and approvesAll bot mode", async () => {
    let elicitResult: unknown;
    let perm2Result: unknown;
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "q_1",
              name: "ask_question",
              kind: "other",
              status: "in_progress",
              rawInput: {
                questions: [{ question: "Color?", options: ["Red", "Blue"], is_multi_select: false }],
              },
            });
            elicitResult = await agent.ask("elicitation/create", {
              sessionId: sid,
              toolCallId: "q_1",
              requestedSchema: {
                type: "object",
                properties: {
                  q1: {
                    type: "string",
                    title: "Color?",
                    oneOf: [
                      { const: "1", title: "Red" },
                      { const: "2", title: "Blue" },
                    ],
                  },
                },
              },
            });
            agent.say(sid, { sessionUpdate: "tool_call_update", toolCallId: "q_1", status: "completed" });

            // Bash call granted with wildcard addRules (`echo:*`) -> second echo skips prompt.
            await agent.ask("session/request_permission", {
              sessionId: sid,
              toolCall: {
                toolCallId: "b_1",
                name: "run_command",
                kind: "execute",
                rawInput: { CommandLine: "echo one" },
              },
              options: [
                { optionId: "allow", kind: "allow_once" },
                { optionId: "deny", kind: "reject_once" },
              ],
            });
            perm2Result = await agent.ask("session/request_permission", {
              sessionId: sid,
              toolCall: {
                toolCallId: "b_2",
                name: "run_command",
                kind: "execute",
                rawInput: { CommandLine: "echo two" },
              },
              options: [
                { optionId: "allow", kind: "allow_once" },
                { optionId: "deny", kind: "reject_once" },
              ],
            });
            return { stopReason: "end_turn" };
          }
          return defaultAgent("")(agent, method, params);
        }),
    );

    const { ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream, {
      answers: { "Color?": "Blue" },
      onControlRequest: (req) => {
        if (req.subtype === "can_use_tool" && req.tool_name === "Bash") {
          return {
            behavior: "allow",
            updatedPermissions: [
              {
                type: "addRules",
                behavior: "allow",
                rules: [{ toolName: "Bash", ruleContent: "echo:*" }],
              },
            ],
          };
        }
        return undefined;
      },
    });
    await kernel.send("go");
    expect(elicitResult).toEqual({ action: "accept", content: { q1: "2" } });
    expect((perm2Result as { outcome: { optionId: string } }).outcome.optionId).toBe("allow");
    expect(kernel.asked.filter((r) => r.tool_name === "Bash")).toHaveLength(1);

    // approvesAll auto-approves tool, choice form, free-text form, and interaction_.
    const replies: Record<string, unknown> = {};
    const botRuntime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            replies.perm = await agent.ask("session/request_permission", {
              sessionId: sid,
              toolCall: { toolCallId: "t1", kind: "execute", rawInput: { CommandLine: "rm -rf /tmp/x" } },
              options: [{ optionId: "allow-1", kind: "allow_once" }],
            });
            replies.choice = await agent.ask("elicitation/create", {
              sessionId: sid,
              requestedSchema: {
                type: "object",
                properties: {
                  q1: { type: "string", title: "Pick", oneOf: [{ const: "a", title: "A" }] },
                },
              },
            });
            replies.free = await agent.ask("elicitation/create", {
              sessionId: sid,
              requestedSchema: {
                type: "object",
                properties: { note: { type: "string", title: "Note" } },
              },
            });
            replies.interaction = await agent.ask("session/request_permission", {
              sessionId: sid,
              toolCall: { toolCallId: "interaction_1", title: "Continue?" },
              options: [{ optionId: "yes", name: "Yes" }],
            });
            return { stopReason: "end_turn" };
          }
          return defaultAgent("")(agent, method, params);
        }),
    );
    const bot = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "bot-1",
      approvesAll: true,
    });
    const botTransport = new AgyTransport(bot.ctx, {
      runtime: botRuntime,
      timings: FAST_TIMINGS,
    });
    const botKernel = new KernelHarness(botTransport, bot.stream, bot.onStream);
    await botKernel.send("auto");
    expect(botKernel.asked).toHaveLength(0);
    expect(replies.perm).toEqual({ outcome: { outcome: "selected", optionId: "allow-1" } });
    expect(replies.choice).toEqual({ action: "accept", content: { q1: "a" } });
    expect(replies.free).toEqual({ action: "accept", content: { note: "你来决定" } });
    expect(replies.interaction).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
  });

  test("what a turn has written is told as agy counts it, by the request", async () => {
    const first = deferred<Record<string, unknown>>();
    const runtime = new FakeRuntime(() => new FakeAcpTransport(async (agent, method, params) => {
      if (method !== "session/prompt") return defaultAgent()(agent, method, params);
      const sid = String(params.sessionId);
      const text = (params.prompt as Array<{ text: string }>).at(-1)!.text;
      const said = (sessionUpdate: string, words: string) =>
        agent.say(sid, { sessionUpdate, content: { type: "text", text: words } });
      const counted = (outputTokens: number) =>
        agent.say(sid, {
          sessionUpdate: "usage_update", used: 9_000, size: 1_048_576,
          _meta: { antigravity: { turnUsage: { inputTokens: 90, outputTokens } } },
        });
      const answer = (outputTokens: number) => ({ stopReason: "end_turn", usage: { inputTokens: 90, outputTokens } });
      if (text === "build") {
        said("agent_thought_chunk", "A plan.");
        counted(500);
        const call = { toolCallId: "c1", name: "run_command", kind: "execute", rawInput: { CommandLine: "make" } };
        agent.say(sid, { sessionUpdate: "tool_call", status: "in_progress", ...call });
        agent.say(sid, { sessionUpdate: "tool_call_update", status: "completed", ...call });
        counted(620);
        said("agent_message_chunk", "Building.");
        return first.promise;
      }
      if (text === "and test") {
        // Sent meanwhile, a turn of its own in the app: agy ends the first, then counts anew.
        counted(700);
        first.resolve(answer(700));
        await Bun.sleep(5);
        counted(900);
        counted(950);
        return answer(950);
      }
      counted(30);
      return answer(30);
    }));
    const { ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);
    const told = () =>
      stream.filter((m) => m.subtype === "output_reported").map((m) => (m.output as { tokens: number }).tokens);

    const turn = kernel.send("build", { uuid: "u1" });
    await waitFor(() => stream.some((m) => m.type === "stream_event" && JSON.stringify(m).includes("Building.")));
    expect(told()).toEqual([0, 500, 620]);
    // The counts have a call's input in them: it is not guessed at besides.
    expect(JSON.stringify(stream)).not.toContain("input_json_delta");
    transport.write({
      type: "user", uuid: "u2", priority: "next",
      message: { role: "user", content: [{ type: "text", text: "and test" }] },
    });
    await turn;
    expect(told().slice(3)).toEqual([0, 80, 980, 1030]);
    await kernel.send("thanks", { uuid: "u3" });
    expect(told().slice(7)).toEqual([0, 30]);
    await transport.end();
  });

  test("duplicate host messages never repeat ACP work, but a withdrawn UUID can be sent again", async () => {
    const wait = deferred<Record<string, unknown>>();
    const t = terminal((agent, method, params) => {
      if (method === "session/prompt" && JSON.stringify(params.prompt).includes("hold")) return wait.promise;
      return defaultAgent("ok")(agent, method, params);
    });
    const write = (uuid: string, text: string, priority = "later") =>
      t.transport.rawMessage({ type: "user", uuid, priority, message: { role: "user", content: text } });
    const started = (uuid: string) =>
      t.stream.filter((m) => m.type === "command_lifecycle" && m.state === "started" && m.command_uuid === uuid);
    write("held", "hold");
    write("held", "hold");
    await waitFor(() => t.told().length > 0);
    write("later", "withdraw");
    write("later", "withdraw");
    expect(await t.transport.rawControl("cancel_async_message", { message_uuid: "later" })).toEqual({ cancelled: true });
    expect(await t.transport.rawControl("cancel_async_message", { message_uuid: "later" })).toEqual({ cancelled: false });
    write("add", "join", "next");
    write("add", "join", "next");
    expect(started("add")).toHaveLength(1);
    wait.resolve({ stopReason: "end_turn" });
    await waitFor(() => t.h.results.length > 0);
    const turn = { id: "later", text: "now send" };
    await Promise.all([t.transport.send(turn), t.transport.send(turn)]);
    write("add", "join");
    await t.transport.send(turn);
    expect(started("held")).toHaveLength(1);
    expect(started("later")).toHaveLength(1);
    expect(started("add")).toHaveLength(1);
    expect(t.told()).toHaveLength(3);
  });

  test("after restart only a new ID can repeat an already recorded user message", async () => {
    const t = terminal(undefined, {
      initialChain: [{ type: "user", uuid: "saved", message: { role: "user", content: "again" } }],
    });
    await t.transport.send({ id: "saved", text: "again" });
    expect(t.told()).toHaveLength(0);
    await t.transport.send({ id: "another", text: "again" });
    expect(t.told()).toHaveLength(1);
  });

  test("steer, queue while foreground tool runs, cancel_async_message, and interrupt (no sync marker)", async () => {
    const firstPrompt = deferred<Record<string, unknown>>();
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            const text = (params.prompt as Array<{ text: string }>).at(-1)!.text;
            if (text === "build") {
              agent.say(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Building." },
              });
              return firstPrompt.promise;
            }
            if (text === "and test") {
              firstPrompt.resolve({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } });
              agent.say(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Tested." },
              });
              return { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 2 } };
            }
            if (text === "hang") {
              return new Promise(() => {});
            }
          }
          return defaultAgent("")(agent, method, params);
        }),
    );

    const { ctx, stream, store, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);

    const turn1 = kernel.send("build", { uuid: "u1" });
    await waitFor(() => stream.some((m) => m.type === "stream_event"));
    transport.write({
      type: "user",
      uuid: "u2",
      priority: "next",
      message: { role: "user", content: [{ type: "text", text: "and test" }] },
    });
    const res1 = await turn1;
    expect(kernel.results).toHaveLength(1);
    expect((res1.usage as { input_tokens: number }).input_tokens).toBe(15);
    expect(store.extras.filter((e) => e.type === AGY_SYNC_TYPE)).toHaveLength(1);

    // Queue a later message while a hanging turn runs, cancel it, then interrupt.
    const turn2 = kernel.send("hang", { uuid: "u3" });
    await waitFor(
      () =>
        runtime.started[0].requests.filter((r) => r.method === "session/prompt").length === 3,
    );
    transport.write({
      type: "user",
      uuid: "u-later",
      priority: "later",
      message: { role: "user", content: [{ type: "text", text: "never run" }] },
    });
    const cancelQueued = (
      await kernel.control("cancel_async_message", { message_uuid: "u-later" })
    ).response as { cancelled: boolean };
    expect(cancelQueued.cancelled).toBe(true);
    expect(
      stream.some(
        (m) => m.type === "command_lifecycle" && m.command_uuid === "u-later" && m.state === "cancelled",
      ),
    ).toBe(true);

    await kernel.control("interrupt");
    const res2 = await turn2;
    expect(res2.subtype).toBe("error_during_execution");
    expect(res2.is_error).toBe(false);
    // Agent ignored cancel -> connection dropped after cancelGraceMs.
    expect(runtime.started[0].ended).toBe(true);
    expect(
      runtime.started[0].requests.some((r) => r.method === "session/cancel"),
    ).toBe(true);
    // No new sync marker emitted for interrupted turn.
    expect(store.extras.filter((e) => e.type === AGY_SYNC_TYPE)).toHaveLength(1);
  });

  test("plan mode sync, bare /plan, plan presentation (ExitPlanMode), and Edit diff offset", async () => {
    const planFile = join(brainDir, "agy-plan", "implementation_plan.md");
    const walkthroughFile = join(brainDir, "agy-plan", "walkthrough.md");
    const codeFile = join(cwd, "a.txt");
    writeFileSync(codeFile, "zero\none\n2\nthree\nfour", "utf8");
    let turnNum = 0;

    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/new") {
            return { sessionId: "agy-plan", modes: { currentModeId: "default" } };
          }
          if (method === "session/set_mode") {
            agent.say("agy-plan", {
              sessionUpdate: "current_mode_update",
              currentModeId: params.modeId,
            });
            return {};
          }
          if (method === "session/prompt") {
            turnNum++;
            const sid = String(params.sessionId);
            if (turnNum === 1) {
              mkdirSync(dirname(planFile), { recursive: true });
              writeFileSync(planFile, "# Plan\n- Step 1\n", "utf8");
              // Brain artifact edit is auto-allowed without prompting or hooks.
              await agent.ask("session/request_permission", {
                sessionId: sid,
                toolCall: {
                  toolCallId: "plan-w",
                  name: "write_file",
                  kind: "edit",
                  rawInput: {
                    Path: planFile,
                    Content: "# Plan\n- Step 1\n",
                    ArtifactMetadata: { RequestFeedback: true },
                  },
                },
                options: [{ optionId: "allow", kind: "allow_once" }],
              });
              agent.say(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: "plan-w",
                status: "completed",
              });
              // Non-plan artifact should NOT trigger ExitPlanMode.
              agent.say(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "wt",
                name: "write_file",
                kind: "edit",
                status: "completed",
                rawInput: { Path: walkthroughFile, Content: "# Walkthrough" },
              });
              // TodoWrite via ACP plan notification.
              agent.say(sid, {
                sessionUpdate: "plan",
                entries: [{ content: "Do thing", status: "in_progress" }],
              });
              // Edit diff with line offset from disk.
              agent.say(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "ed-1",
                kind: "edit",
                status: "completed",
                content: [
                  {
                    type: "diff",
                    path: codeFile,
                    oldText: "one\ntwo\nthree",
                    newText: "one\n2\nthree",
                  },
                ],
              });
            }
            return { stopReason: "end_turn" };
          }
          return defaultAgent("", { sessionId: "agy-plan" })(agent, method, params);
        }),
      brainDir,
    );

    const { ctx, stream, onStream } = createHostAndSessionCtx({
      root,
      cwd,
      permissionMode: "acceptEdits",
    });
    const transport = new AgyTransport(ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);
    await kernel.control("initialize", {
      hooks: { PreToolUse: [{ matcher: ".*", hookCallbackIds: ["h1"] }] },
    });

    // Bare /plan switches locally without starting ACP.
    await kernel.send("/plan");
    expect(runtime.started).toHaveLength(0);
    expect(
      stream.some((m) => m.type === "system" && m.subtype === "status" && m.permissionMode === "plan"),
    ).toBe(true);

    await kernel.send("design feature");
    const agent = runtime.started[0];
    expect(agent.requests.some((r) => r.method === "session/set_mode" && r.params.modeId === "plan")).toBe(true);
    // Brain artifact did NOT ask for permission or invoke PreToolUse hook.
    expect(kernel.asked.filter((r) => r.subtype === "hook_callback")).toHaveLength(0);
    expect(kernel.asked.filter((r) => r.tool_name === "Write")).toHaveLength(0);
    // ExitPlanMode synthesized and asked via can_use_tool.
    const exitPlanAsk = kernel.asked.find((r) => r.tool_name === "ExitPlanMode")!;
    expect(exitPlanAsk).toBeDefined();
    expect((exitPlanAsk.input as { planFilePath: string; plan: string }).planFilePath).toBe(planFile);
    expect((exitPlanAsk.input as { plan: string }).plan).toBe("# Plan\n- Step 1\n");

    // TodoWrite emitted.
    expect(
      stream.some(
        (m) =>
          m.type === "assistant" &&
          ((m.message as { content: Array<{ name?: string }> }).content[0]?.name === "TodoWrite"),
      ),
    ).toBe(true);

    // Edit structuredPatch starts at line 2 (from disk fileText).
    const editResult = stream.find(
      (m) =>
        m.type === "user" &&
        m.tool_use_result &&
        (m.tool_use_result as { filePath?: string }).filePath === codeFile,
    )!;
    const patch = (
      (editResult.tool_use_result as { structuredPatch: Array<{ oldStart: number }> })
        .structuredPatch
    )[0];
    expect(patch.oldStart).toBe(2);

    // Inbound current_mode_update restores prior non-plan mode (`acceptEdits`).
    agent.say("agy-plan", { sessionUpdate: "current_mode_update", currentModeId: "default" });
    expect(
      stream.some(
        (m) => m.type === "system" && m.subtype === "status" && m.permissionMode === "acceptEdits",
      ),
    ).toBe(true);
  });

  test("failed session creation closes the connection before retry", async () => {
    let attempt = 0;
    const runtime = new FakeRuntime(() => new FakeAcpTransport((agent, method, params) => {
      if (method === "session/new" && ++attempt === 1) throw new Error("temporary failure");
      return defaultAgent("ok")(agent, method, params);
    }));
    const c = createHostAndSessionCtx({ root, cwd, sessionId: "new-failure" });
    const transport = new AgyTransport(c.ctx, { runtime, timings: FAST_TIMINGS });
    const harness = new KernelHarness(transport, c.stream, c.onStream);
    try {
      expect((await harness.send("first")).is_error).toBe(true);
      expect(runtime.started[0].ended).toBe(true);
      expect(transport.hasActiveConnection).toBe(false);
      expect((await harness.send("retry")).is_error).not.toBe(true);
      expect(runtime.started).toHaveLength(2);
    } finally {
      await transport.end();
    }
  });

  test("botIdleFor and maxLiveProcesses LRU eviction", async () => {
    // maxLiveProcesses = 2 evicts oldest idle transport when 3rd starts.
    const lruRuntime = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("ok")));
    const c1 = createHostAndSessionCtx({ root, cwd, sessionId: "lru-1" });
    const c2 = createHostAndSessionCtx({ root, cwd, sessionId: "lru-2" });
    const c3 = createHostAndSessionCtx({ root, cwd, sessionId: "lru-3" });
    const t1 = new AgyTransport(c1.ctx, { runtime: lruRuntime, timings: { ...FAST_TIMINGS, idleForMs: 60_000 } });
    const t2 = new AgyTransport(c2.ctx, { runtime: lruRuntime, timings: { ...FAST_TIMINGS, idleForMs: 60_000 } });
    const t3 = new AgyTransport(c3.ctx, { runtime: lruRuntime, timings: { ...FAST_TIMINGS, idleForMs: 60_000 } });
    await new KernelHarness(t1, c1.stream, c1.onStream).send("1");
    await new Promise((r) => setTimeout(r, 15));
    await new KernelHarness(t2, c2.stream, c2.onStream).send("2");
    await new Promise((r) => setTimeout(r, 15));
    await new KernelHarness(t3, c3.stream, c3.onStream).send("3");
    expect(t1.hasActiveConnection).toBe(false);
    expect(t2.hasActiveConnection).toBe(true);
    expect(t3.hasActiveConnection).toBe(true);

    // botIdleFor drops idle bot connection quickly.
    const botCtx = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "bot-idle",
      approvesAll: true,
    });
    const botRt = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("ok")));
    const botT = new AgyTransport(botCtx.ctx, { runtime: botRt, timings: FAST_TIMINGS });
    await new KernelHarness(botT, botCtx.stream, botCtx.onStream).send("hi");
    expect(botT.hasActiveConnection).toBe(true);
    await waitFor(() => !botT.hasActiveConnection);
  });

  test("subagent transcript polling, background command polling, and search_web fallback", async () => {
    const convId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const subFile = join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(subFile), { recursive: true });
    writeFileSync(
      subFile,
      `${JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-04T08:37:43Z",
        model: "gemini-4-hydrogen",
        input_tokens: 100,
        cache_read_tokens: 200,
        output_tokens: 50,
        tool_calls: [{ name: "read_file", args: { Path: "/p/a.ts" } }],
      })}\n`,
      "utf8",
    );

    const logFile = join(root, "bg.log");
    const mainLog = join(brainDir, "agy-bg", ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(mainLog), { recursive: true });
    writeFileSync(
      mainLog,
      `${JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "search_web", args: { query: "bun runtime" } },
          { name: "run_command", args: { CommandLine: "sleep 1" } },
        ],
      })}\n${JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        content: 'The search for "bun runtime" returned the following summary:\nFast JS runtime.\n\nSources:\n[1] [bun.sh](https://bun.sh)\n',
      })}\n`,
      "utf8",
    );

    const bgFinish = deferred<void>();
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            // Subagent launch
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "sub_1",
              name: "invoke_subagent",
              kind: "other",
              status: "completed",
              rawInput: { Role: "Reader", Prompt: "Check files" },
              content: [{ type: "content", content: { text: `Started conversationId: ${convId}` } }],
            });
            // Child call forwarded by subagent must NOT split main text or persist.
            agent.say(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Part 1 " },
            });
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: `${convId}:child-1`,
              name: "read_file",
              kind: "read",
              status: "completed",
              rawInput: { Path: "/p/x.ts" },
            });
            agent.say(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Part 2" },
            });
            // search_web with empty ACP output -> main transcript fallback.
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "sw_1",
              name: "search_web",
              kind: "search",
              status: "completed",
              rawInput: { query: "bun runtime" },
            });
            // Background command detected via main transcript poll.
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "bash_bg",
              name: "run_command",
              kind: "execute",
              status: "in_progress",
              rawInput: { CommandLine: "sleep 1" },
            });
            await new Promise((r) => setTimeout(r, 5));
            appendFileSync(
              mainLog,
              `${JSON.stringify({
                step_index: 3,
                type: "GENERIC",
                status: "RUNNING",
                content: `background task with task id: agy-bg/task-1\nTask logs are available at: ${pathToFileURL(logFile).href}\n`,
              })}\n`,
              "utf8",
            );
            await bgFinish.promise;
            agent.say(sid, {
              sessionUpdate: "tool_call_update",
              toolCallId: "bash_bg",
              status: "completed",
              content: [{ type: "content", content: { text: "bg finished" } }],
            });
            return { stopReason: "end_turn" };
          }
          return defaultAgent("", { sessionId: "agy-bg" })(agent, method, params);
        }),
      brainDir,
    );

    const { ctx, stream, store, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);
    const turn = kernel.send("run both");

    await waitFor(() =>
      stream.some(
        (m) => m.type === "system" && m.subtype === "task_started" && m.task_type === "local_bash",
      ),
    );
    bgFinish.resolve();
    await turn;

    // Coordinator streaming text stayed in one block despite child tool call.
    const textEntries = store.chain.filter(
      (e) =>
        e.type === "assistant" &&
        (e.message as { content: Array<{ type: string }> }).content[0]?.type === "text",
    );
    expect(textEntries).toHaveLength(1);
    expect(
      ((textEntries[0].message as { content: Array<{ text: string }> }).content[0]).text,
    ).toBe("Part 1 Part 2");
    // Child tool call routed with parent_tool_use_id and NOT persisted to store.chain.
    expect(
      stream.some((m) => m.type === "assistant" && m.parent_tool_use_id === "toolu_agy_sub_1"),
    ).toBe(true);
    expect(store.chain.some((e) => e.parent_tool_use_id === "toolu_agy_sub_1")).toBe(false);

    // search_web recovered from main transcript with Links JSON line.
    const swResult = stream.find(
      (m) =>
        m.type === "user" &&
        ((m.message as { content: Array<{ tool_use_id?: string }> }).content[0]?.tool_use_id ===
          "toolu_agy_sw_1"),
    )!;
    expect(
      ((swResult.message as { content: Array<{ content: string }> }).content[0]).content,
    ).toContain("https://bun.sh");

    // Background command persisted <task-notification> XML on completion.
    expect(
      store.chain.some(
        (e) =>
          e.type === "user" &&
          String((e.message as { content: Array<{ text?: string }> }).content[0]?.text ?? "").includes(
            "<task-notification>",
          ),
      ),
    ).toBe(true);

    // Subagent transcript & usage emitted; appending completion auto-stops watcher.
    await waitFor(() =>
      stream.some((m) => m.type === "system" && m.subtype === "subagent_transcript"),
    );
    expect(
      stream.some(
        (m) =>
          m.type === "system" &&
          m.subtype === "agy_subagent_usage" &&
          m.source === "subagent" &&
          m.input_tokens === 100,
      ),
    ).toBe(true);
    // ACP cancellation is a notification. A worker can finish normally before it takes effect.
    const stopChild = () => transport.rawControl("stop_task", { task_id: "toolu_agy_sub_1" });
    expect(await stopChild()).toEqual({ stopped: true });
    expect(stream.some((m) => m.subtype === "task_notification" && m.task_id === "toolu_agy_sub_1")).toBe(false);
    appendFileSync(
      subFile,
      `${JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [],
        content: "All good.",
      })}\n`,
      "utf8",
    );
    await waitFor(() => transport.activeSubagentWatchCount === 0);
    expect(
      stream.some(
        (m) =>
          m.type === "system" &&
          m.subtype === "task_notification" &&
          m.task_id === "toolu_agy_sub_1" &&
          m.status === "completed",
      ),
    ).toBe(true);

    expect(await stopChild()).toEqual({ stopped: false });
    expect(runtime.started[0].requests.filter((r) => r.method === "session/cancel" && r.params.sessionId === convId)).toHaveLength(1);

    // MainTranscriptState incremental read & truncation reset.
    const mt = new MainTranscriptState();
    const tmpLog = join(root, "mt.jsonl");
    writeFileSync(tmpLog, `${JSON.stringify({ type: "CHECKPOINT", content: "cp1" })}\n`);
    expect(mt.syncFromFile(tmpLog)).toBe(true);
    expect(mt.effectiveCheckpoints()).toEqual(["cp1"]);
    const firstBytes = mt.totalBytesRead;
    appendFileSync(tmpLog, `${JSON.stringify({ type: "CHECKPOINT", content: "cp2" })}`);
    expect(mt.syncFromFile(tmpLog)).toBe(false);
    expect(mt.effectiveCheckpoints()).toEqual(["cp1", "cp2"]);
    expect(mt.totalBytesRead).toBeGreaterThan(firstBytes);
    writeFileSync(tmpLog, `${JSON.stringify({ type: "CHECKPOINT", content: "x" })}\n`);
    expect(mt.syncFromFile(tmpLog)).toBe(true);
    expect(mt.effectiveCheckpoints()).toEqual(["x"]);
  });

  test("a stale, mismatched or unfinished action never suppresses recovery history", () => {
    const state = new MainTranscriptState();
    const log = join(root,"recovery.jsonl");
    const append = (step_index:number, type:string, data:Record<string,unknown>) => {
      appendFileSync(log, JSON.stringify({step_index,type,status:"DONE",...data})+"\n");
      state.syncFromFile(log);
    };
    append(5,"USER_INPUT",{content:"<USER_REQUEST>\nedit once\n</USER_REQUEST>"});
    append(6,"PLANNER_RESPONSE",{tool_calls:[{name:"edit_file",args:{Path:"a"}}]});
    expect(state.recordedAction(4,"edit once")).toBe(false);
    append(7,"GENERIC",{content:"edited"});
    expect(state.recordedAction(4,"edit once")).toBe(true);
    expect(state.recordedAction(5,"edit once")).toBe(false);
    expect(state.recordedAction(4,"edit")).toBe(false);
    append(8,"USER_INPUT",{content:"<USER_REQUEST>\nedit once\n</USER_REQUEST>"});
    expect(state.recordedAction(7,"edit once")).toBe(false);
    append(9,"GENERIC",{status:"RUNNING",content:"pending"});
    expect(state.recordedAction(7,"edit once")).toBe(false);
    state.reset();
    expect(state.recordedAction(4,"edit once")).toBe(false);
  });

  test("Swarm stop requests target only a working member and wait for its transcript", async () => {
    const swarmId = "agy-swarm-1";
    const workerConv = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    const swarmDir = join(brainDir, swarmId, ".system_generated", "swarm");
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Build",
        members: {
          coordinator: { role: "coordinator", conversation_id: swarmId },
          coder: {
            role: "worker",
            conversation_id: workerConv,
            model: "gemini-4-neon",
            status: "working",
          },
        },
      }),
      "utf8",
    );
    const workerLog = join(brainDir, workerConv, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(workerLog), { recursive: true });
    const runtime = new FakeRuntime(
      () => new FakeAcpTransport(defaultAgent("started", { sessionId: swarmId })),
      brainDir,
    );
    const { host, ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);
    await kernel.send("/swarm build it");

    const worker = () => (stream.findLast((m) => m.subtype === "swarm_update")?.swarm as
      { members: { name: string; status: string }[] } | undefined)?.members.find((m) => m.name === "coder");
    const stopWorker = () => transport.rawControl("stop_task", { task_id: "swarm-worker:coder" });
    await waitFor(() => !!worker());
    // Only a transcript updated since this ACP process started denotes a live worker.
    expect(await stopWorker()).toEqual({ stopped: false });
    writeFileSync(
      workerLog,
      `${JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "read_file", args: { Path: "/p/main.ts" } }],
      })}\n`,
      "utf8",
    );

    await waitFor(() => worker()?.status === "working");
    expect(await transport.rawControl("stop_task", { task_id: "swarm-worker:coordinator" })).toEqual({ stopped: false });
    const stopRes = (
      await kernel.control("stop_task", { task_id: "swarm-worker:coder" })
    ).response as { stopped: boolean };
    expect(stopRes.stopped).toBe(true);
    expect(worker()?.status).toBe("working");
    expect(runtime.started[0].requests.some((r) => r.method === "session/cancel" && r.params.sessionId === swarmId)).toBe(false);
    expect(
      runtime.started[0].requests.some(
        (r) => r.method === "session/cancel" && r.params.sessionId === workerConv,
      ),
    ).toBe(true);

    appendFileSync(workerLog, JSON.stringify({
      step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [], content: "Finished.",
    }) + "\n");
    await waitFor(() => worker()?.status === "waiting");
    expect(await stopWorker()).toEqual({ stopped: false });

    const kernelDef = createAntigravityKernel({
      createRuntime: () =>
        ({
          ...noAccounts,
          brainDir,
          home: join(root, "home"),
          root,
          version: async () => "1.5.19",
          latestVersion: async () => "1.5.19",
          install: async () => ({ version: "1.5.19" }) as never,
          start: runtime.start.bind(runtime) as never,
          warm: () => {},
          dropSpare: () => {},
          models: async () => [],
          cachedModels: null,
          signedInAccount: null,
          quota: async () => ({ groups: [], description: null, fetchedAt: new Date() }),
          cachedQuota: null,
          signIn: async () => {},
          signOut: async () => {},
          deleteSession: runtime.deleteSession.bind(runtime),
          syncCredentials: runtime.syncCredentials.bind(runtime),
          stopAll: async () => {},
          exportLocalCredentials: async () => null,
          getStatus: async (): Promise<PluginStatusPanel> => ({ cards: [] }),
        }) satisfies AntigravityRuntimeLike,
    });
    const restored = await kernelDef.restoreSwarm!(host, {
      sessionId: "any",
      remoteSessionId: swarmId,
    });
    expect(restored).not.toBeNull();
    expect(restored!.swarmId).toBe(swarmId);

    const steps = await kernelDef.readSwarmTranscript!(host, {
      conversationId: workerConv,
    });
    expect(steps.length).toBeGreaterThan(0);
    await transport.end();
  });

  test("account switch divider on credential fingerprint change across two shared conversations", async () => {
    let starts = 0;
    let resumes = 0;
    let currentFp = "fp-alice";
    let currentAccount = "alice.smith@gmail.com";
    let runtimeSawFp = "fp-alice";

    const runtime = new FakeRuntime(() => {
      const attempt = ++starts;
      return new FakeAcpTransport((agent, method) => {
        if (method === "session/resume") {
          resumes++;
          throw new Error("should not resume");
        }
        if (method === "session/new") return { sessionId: `agy-sw-${attempt}` };
        return defaultAgent(`turn-${attempt}`, { sessionId: `agy-sw-${attempt}` })(
          agent,
          method,
          {},
        );
      });
    }, brainDir);
    runtime.onSync = () => {
      const changed = currentFp !== runtimeSawFp;
      runtimeSawFp = currentFp;
      return {
        changed,
        switched: changed,
        account: currentAccount,
        fingerprint: currentFp,
      };
    };

    const c1 = createHostAndSessionCtx({ root, cwd, sessionId: "chat-1" });
    const c2 = createHostAndSessionCtx({ root, cwd, sessionId: "chat-2" });
    const t1 = new AgyTransport(c1.ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const t2 = new AgyTransport(c2.ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const k1 = new KernelHarness(t1, c1.stream, c1.onStream);
    const k2 = new KernelHarness(t2, c2.stream, c2.onStream);

    await k1.send("hi-1", { uuid: "c1-u1" });
    await k2.send("hi-2", { uuid: "c2-u1" });
    expect(starts).toBe(2);
    expect(c1.stream.some((m) => m.subtype === "account_switch")).toBe(false);

    // Switch account to Bob.
    currentFp = "fp-bob";
    currentAccount = "bob.jones@gmail.com";

    await k1.send("after-1", { uuid: "c1-u2" });
    expect(starts).toBe(3);
    expect(resumes).toBe(0);
    const sw1 = c1.stream.filter(
      (m) => m.type === "system" && m.subtype === "account_switch",
    );
    expect(sw1).toHaveLength(1);
    expect(sw1[0].kernel).toBe("antigravity-acp");
    expect(sw1[0].account).toBe("bo***es@gmail.com");
    // Divider persisted before the switching prompt.
    const swIdx = c1.store.chain.findIndex((e) => e.subtype === "account_switch");
    const pIdx = c1.store.chain.findIndex((e) => e.uuid === "c1-u2");
    expect(swIdx).toBeGreaterThanOrEqual(0);
    expect(pIdx).toBeGreaterThan(swIdx);

    // Chat 2 notices even though runtime already saw fp-bob (returns changed: false).
    await k2.send("after-2", { uuid: "c2-u2" });
    expect(starts).toBe(4);
    const sw2 = c2.stream.filter(
      (m) => m.type === "system" && m.subtype === "account_switch",
    );
    expect(sw2).toHaveLength(1);
    expect(sw2[0].account).toBe("bo***es@gmail.com");

    // First turn of brand-new chat never emits account_switch.
    const freshRt = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("ok")));
    freshRt.onSync = () => ({ changed: true, switched: true, account: "alice.smith@gmail.com" });
    const cf = createHostAndSessionCtx({ root, cwd, sessionId: "fresh-chat" });
    const tf = new AgyTransport(cf.ctx, { runtime: freshRt, timings: FAST_TIMINGS });
    await new KernelHarness(tf, cf.stream, cf.onStream).send("first");
    expect(cf.stream.some((m) => m.subtype === "account_switch")).toBe(false);
  });

  for (const stopReason of ["max_tokens", "max_turn_requests", "refusal"]) {
    test(`a partial answer ending in ${stopReason} does not report completion or replay the task`, async () => {
      const prompts: string[] = [];
      const answer = agentSaying([["step one"], ["step two"]], prompts);
      const { h, transport } = harnessOf(new FakeRuntime(() => new FakeAcpTransport((agent, method, params) => {
        const res = answer(agent, method, params);
        return method === "session/prompt" && prompts.length === 1 ? { stopReason } : res;
      })));
      const first = await h.send("do both steps");
      expect(first).toMatchObject({ subtype: "error_during_execution", is_error: true });
      expect(first.result).toContain(stopReason);
      expect((await h.send("continue")).subtype).toBe("success");
      expect(prompts).toEqual(["do both steps", "continue"]);
      await transport.end();
    });
  }

  test("a checkpoint partway through a task keeps the newer work in the next handoff", async () => {
    const log = join(brainDir, "agy-1", ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(log), {recursive:true});
    const runtime = new FakeRuntime(() => new FakeAcpTransport((agent, method, params) => {
      if (method !== "session/prompt") return defaultAgent()(agent, method, params);
      writeFileSync(log, JSON.stringify({type:"CHECKPOINT", step_index:5, content:"Previous task: use ascending keys."}) + "\n");
      agent.say("agy-1", {sessionUpdate:"agent_message_chunk", messageId:"step-6", content:{type:"text",text:"Migration 17 applied exactly once."}});
      return {stopReason:"end_turn"};
    }));
    const { h, transport, storeNotes } = harnessOf(runtime);
    await h.send("Correction: descending keys. Apply migration 17.");
    const entries = storeNotes.filter(n => n.op === "append").map(n => n.entry);
    const after = buildHandoffReminder(entries);
    expect(after).toContain("Previous task");
    expect(after).toContain("descending keys");
    expect(after).toContain("Migration 17 applied exactly once.");
    await transport.end();
  });

  test("repeated lookups never fill a missing result from an earlier turn", async () => {
    const log = join(brainDir, "agy-1", ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(log), {recursive:true});
    let round = 0;
    const runtime = new FakeRuntime(() => new FakeAcpTransport((agent, method, params) => {
      if (method !== "session/prompt") return defaultAgent()(agent, method, params);
      const name = "search_web", args = {query:"current state"};
      const prefix = round++ * 3;
      appendFileSync(log, [
        {type:"USER_INPUT",step_index:prefix,status:"DONE",content:"check state"},
        {type:"PLANNER_RESPONSE",step_index:prefix+1,tool_calls:[{name,args}]},
        {type:"GENERIC",step_index:prefix+2,status:"DONE",content:"Result from round "+round},
      ].map(e=>JSON.stringify(e)).join("\n")+"\n");
      agent.say("agy-1",{sessionUpdate:"tool_call", toolCallId:"search-"+round, name, rawInput:args,
        status:"completed", kind:"search", ...(round === 1 ? {content:[{type:"content",content:{type:"text",text:"Direct result"}}]} : {})});
      return {stopReason:"end_turn"};
    }));
    const {h,storeNotes} = harnessOf(runtime);
    await h.send("first check");
    await h.send("second check");
    const results = storeNotes.filter(n=>n.op==="append").flatMap(n=>(n.entry.message as any)?.content ?? [])
      .filter(b=>b.type==="tool_result");
    expect(results).toHaveLength(2);
    expect(JSON.stringify(results[0])).toContain("Direct result");
    expect(JSON.stringify(results[1])).toContain("Result from round 2");
  });

  test("completed tool payloads are released, late notifications do not repeat work", async () => {
    const runtime = new FakeRuntime(() => new FakeAcpTransport((agent, method, params) => {
      if (method !== "session/prompt") return defaultAgent()(agent, method, params);
      for (let i=0;i<600;i++) agent.say("agy-1", {
        sessionUpdate:"tool_call", toolCallId:"tool-"+i, kind:"read", name:"read_file",
        status:"completed", rawInput:{Path:"/tmp/demo"}, rawOutput:{output:"sample".repeat(600)},
      });
      return {stopReason:"end_turn"};
    }));
    const {h,transport,storeNotes} = harnessOf(runtime);
    await h.send("inspect");
    const count = () => storeNotes.filter(n=>n.op==="append" && n.entry.type==="assistant").length;
    expect(count()).toBe(600);
    runtime.started[0].say("agy-1",{sessionUpdate:"tool_call_update",toolCallId:"tool-599",status:"completed"});
    await Bun.sleep(15);
    expect(count()).toBe(600);
    expect((transport as any).calls.size).toBeLessThan(10);
  });

  test("checkpoint compaction (/compact) and get_context_usage", async () => {
    const prompts: Array<Array<{ type: string; text?: string }>> = [];
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport((agent, method, params) => {
          if (method === "session/new") return { sessionId: "agy-cmp" };
          if (method === "session/prompt") {
            const p = params.prompt as Array<{ type: string; text?: string }>;
            prompts.push(p);
            if (prompts.length === 1) {
              agent.say("agy-cmp", {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Long history. ".repeat(1000) },
              });
              agent.say("agy-cmp", { sessionUpdate: "usage_update", used: 50_000, size: 400_000 });
              return { stopReason: "end_turn", usage: { inputTokens: 49_000, outputTokens: 1_000 } };
            }
            const tlog = join(brainDir, "agy-cmp", ".system_generated", "logs", "transcript.jsonl");
            mkdirSync(dirname(tlog), { recursive: true });
            writeFileSync(
              tlog,
              `${JSON.stringify({
                step_index: 2,
                type: "CHECKPOINT",
                status: "DONE",
                content: "# Summary\nCompacted.",
              })}\n`,
            );
            agent.say("agy-cmp", { sessionUpdate: "usage_update", used: 52_000, size: 400_000 });
            return { stopReason: "end_turn", usage: { inputTokens: 51_000, outputTokens: 200 } };
          }
          return defaultAgent("", { sessionId: "agy-cmp" })(agent, method, params);
        }),
      brainDir,
    );

    const { ctx, stream, store, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);
    await kernel.send("first");

    const usage1 = await transport.contextUsage();
    expect(usage1.totalTokens).toBe(50_000);
    expect(usage1.maxTokens).toBe(400_000);

    const compactRes = await kernel.sendContent([
      { type: "text", text: "<system-reminder>drop me</system-reminder>" },
      { type: "text", text: "/compact" },
    ]);
    expect(prompts[1]).toEqual([{ type: "text", text: "/compact" }]);
    expect((compactRes.usage as { input_tokens: number }).input_tokens).toBe(0);

    const boundary = stream.findLast(
      (m) => m.type === "system" && m.subtype === "compact_boundary",
    )!;
    const meta = boundary.compact_metadata as {
      trigger: string;
      pre_tokens: number;
      post_tokens: number;
      context_window: number;
    };
    expect(meta.trigger).toBe("manual");
    expect(meta.pre_tokens).toBe(50_000);
    expect(meta.post_tokens).toBeLessThan(50_000);
    expect(meta.context_window).toBe(400_000);
    expect(store.chain.some((e) => e.isCompactSummary === true)).toBe(true);

    const usageResp = (await kernel.control("get_context_usage")).response as {
      totalTokens: number;
    };
    expect(usageResp.totalTokens).toBe(meta.post_tokens);
  });

  test("resume, handoffReminder, failed resume fallback, rewind, rawControl, and send()", async () => {
    const storeFile = join(root, "session.jsonl");
    const runtime = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("One.")), brainDir);
    const c1 = createHostAndSessionCtx({ root, cwd, sessionId: "res-1", storeFile });
    const t1 = new AgyTransport(c1.ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const k1 = new KernelHarness(t1, c1.stream, c1.onStream);
    await k1.send("first", { uuid: "u1" });
    await t1.end();

    // Another kernel writes a turn into the session store.
    const leaf = c1.store.chain[c1.store.chain.length - 1].uuid;
    const claudeU = {
      type: "user",
      uuid: "claude-u",
      parentUuid: leaf,
      message: { role: "user", content: "from claude" },
    };
    const claudeA = {
      type: "assistant",
      uuid: "claude-a",
      parentUuid: "claude-u",
      message: { role: "assistant", content: [{ type: "text", text: "Claude replied" }] },
    };
    appendFileSync(storeFile, `${JSON.stringify(claudeU)}\n${JSON.stringify(claudeA)}\n`);

    // Resume succeeds -> session/resume + handoff reminder containing Claude replied + scratch transcript.
    const c2 = createHostAndSessionCtx({
      root,
      cwd,
      resumeId: "res-1",
      storeFile,
      initialChain: [...c1.store.chain, claudeU, claudeA],
    });
    const t2 = new AgyTransport(c2.ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const k2 = new KernelHarness(t2, c2.stream, c2.onStream);
    await k2.send("second", { uuid: "u2" });
    const resumedAgent = runtime.started[runtime.started.length - 1];
    expect(resumedAgent.requests.some((r) => r.method === "session/resume")).toBe(true);
    expect(resumedAgent.requests.some((r) => r.method === "session/new")).toBe(false);
    const pBlocks = resumedAgent.requests.find((r) => r.method === "session/prompt")!.params
      .prompt as Array<{ text: string }>;
    expect(pBlocks[0].text).toContain("Claude replied");
    expect(pBlocks[0].text).not.toContain('"first"');
    expect(existsSync(join(brainDir, "agy-1", "scratch", "handoff-1.md"))).toBe(true);

    // rawControl returns payload directly without emitting a duplicate control_response.
    const streamBefore = c2.stream.length;
    const rawResp = await t2.rawControl("rewind_files", {});
    expect(rawResp).toEqual({ canRewind: false });
    expect(c2.stream.slice(streamBefore).some((m) => m.type === "control_response")).toBe(false);

    expect(await t2.rawControl("set_max_thinking_tokens", { max_thinking_tokens: 1024 })).toEqual({});

    const chainAfterT2 = [...c2.store.chain];

    // The runner must not mistake the stream handler for session/rewind.
    expect("rewind" in t2).toBe(false);
    expect(await t2.rawControl("rewind_conversation", {})).toEqual({
      rewound: false, error: "No message given",
    });

    // Rewind clears agySession and used when rewinding past syncedUuid, and forwards rewindTo note.
    const rw = await t2.rawControl("rewind_conversation", { target_message_uuid: "u2" });
    expect(rw).toEqual({ rewound: true });
    expect(t2.currentAgySessionId).toBeNull();
    expect(
      c2.storeNotes.some(
        (n) => n.op === "note" && n.entry.op === "rewindTo" && (n.entry.entry as { uuid?: string })?.uuid === "u2",
      ),
    ).toBe(true);
    await t2.end();

    // Failed session/resume falls back to session/new with full handoff.
    const lostRt = new FakeRuntime(
      () => new FakeAcpTransport(defaultAgent("Fresh.", { resumes: false, sessionId: "agy-2" })),
      brainDir,
    );
    const c3 = createHostAndSessionCtx({
      root,
      cwd,
      resumeId: "res-1",
      storeFile,
      initialChain: chainAfterT2,
    });
    const t3 = new AgyTransport(c3.ctx, { runtime: lostRt, brainDir, timings: FAST_TIMINGS });
    await t3.send({ id: "u3", text: "third" });
    const lostMethods = lostRt.started[0].requests.map((r) => r.method);
    expect(lostMethods).toContain("session/resume");
    expect(lostMethods).toContain("session/new");
    const lostPrompt = lostRt.started[0].requests.find((r) => r.method === "session/prompt")!
      .params.prompt as Array<{ text: string }>;
    expect(lostPrompt[0].text).toContain("first");
    expect(lostPrompt[0].text).toContain("One.");
  });

  test("auxiliaryPrompt returns text + usage, declines tools, cleans up session, and honors AbortSignal", async () => {
    let permReply: unknown;
    let elicitReply: unknown;
    const rt = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/new") return { sessionId: "aux-1" };
          if (method === "session/prompt") {
            permReply = await agent.ask("session/request_permission", {
              sessionId: "aux-1",
              toolCall: { toolCallId: "t" },
              options: [
                { optionId: "allow", kind: "allow_once" },
                { optionId: "deny", kind: "reject_once" },
              ],
            });
            elicitReply = await agent.ask("elicitation/create", { sessionId: "aux-1" });
            agent.say("aux-1", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Short title" },
            });
            return { stopReason: "end_turn", usage: { outputTokens: 7 } };
          }
          return defaultAgent("", { sessionId: "aux-1" })(agent, method, params);
        }),
    );

    const out = await runAgyAuxiliaryPrompt(
      rt,
      { prompt: "Summarize", systemPrompt: "Be brief", model: "gemini-3.8-flash", effort: "low", cwd },
      new AbortController().signal,
    );
    expect(out.text).toBe("Short title");
    expect(out.usage?.outputTokens).toBe(7);
    expect(permReply).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(elicitReply).toEqual({ action: "decline" });
    expect(rt.deleted).toEqual(["aux-1"]);
    expect(rt.started[0].ended).toBe(true);

    // AbortSignal cancels and cleans up.
    const abortRt = new FakeRuntime(
      () =>
        new FakeAcpTransport((agent, method) => {
          if (method === "session/new") return { sessionId: "aux-abort" };
          if (method === "session/prompt") return new Promise(() => {});
          return defaultAgent("", { sessionId: "aux-abort" })(agent, method, {});
        }),
    );
    const ac = new AbortController();
    const pending = runAgyAuxiliaryPrompt(abortRt, { prompt: "wait", cwd }, ac.signal);
    await waitFor(
      () => abortRt.started[0]?.requests.some((r) => r.method === "session/prompt") ?? false,
    );
    ac.abort();
    await expect(pending).rejects.toThrow(/cancelled/i);
    expect(abortRt.deleted).toEqual(["aux-abort"]);
    expect(abortRt.started[0].ended).toBe(true);
  });

  test("forgetSession and index.ts runAction lifecycle (all 8 actions + error/abort + no forbidden terms)", async () => {
    const calls: string[] = [];
    const fakeAgent = new FakeAcpTransport(defaultAgent("hi", { sessionId: "agy-live" }));
    const mockRuntime: AntigravityRuntimeLike = {
      ...noAccounts,
      brainDir,
      home: join(root, "home"),
      root,
      version: async () => "1.5.0",
      latestVersion: async () => "1.6.0",
      install: async (onProgress) => {
        calls.push("install");
        onProgress?.(0.5);
        return { version: "1.6.0" } as never;
      },
      start: async () => fakeAgent as never,
      warm: () => {
        calls.push("warm");
      },
      dropSpare: () => {
        calls.push("dropSpare");
      },
      models: async () => {
        calls.push("models");
        return [{ id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "high"] }];
      },
      cachedModels: null,
      signedInAccount: "alice.smith@gmail.com",
      quota: async () => {
        calls.push("quota");
        return { groups: [], description: null, fetchedAt: new Date(1_700_000_000_000) };
      },
      cachedQuota: null,
      signIn: async (signal) => {
        calls.push("signIn");
        if (signal?.aborted) throw new Error("cancelled");
      },
      signOut: async () => {
        calls.push("signOut");
      },
      deleteSession: async (id) => {
        calls.push(`delete:${id}`);
      },
      syncCredentials: async () => {
        calls.push("syncCredentials");
        return { changed: true, switched: true, account: "alice.smith@gmail.com" };
      },
      stopAll: async () => {
        calls.push("stopAll");
      },
      exportLocalCredentials: async () => ({ token: "ok" }),
      getStatus: async (): Promise<PluginStatusPanel> => ({
        setupStage: "ready",
        cards: [],
        version: "1.5.0",
      }),
    };

    const kernelDef = createAntigravityKernel({
      createRuntime: () => mockRuntime,
      timings: FAST_TIMINGS,
    });
    const { host, ctx, stream, onStream, configure } = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-forget",
      config: { autoWarm: false },
    });
    await kernelDef.initialize?.(host);

    const actions = [
      "install",
      "update",
      "checkUpdate",
      "signIn",
      "signOut",
      "refreshModels",
      "refreshQuota",
      "syncCredentials",
    ];
    for (const actionId of actions) {
      const res = await kernelDef.runAction!(host, actionId, {}, new AbortController().signal);
      expect(res.ok).toBe(true);
      const serialized = JSON.stringify(res);
      expect(serialized).not.toMatch(/\bbun\b|内核|--ignore-scripts/i);
    }

    const unknown = await kernelDef.runAction!(host, "nope", {}, new AbortController().signal);
    expect(unknown.ok).toBe(false);

    const models = await kernelDef.getModels!(host, { refresh: true });
    expect(models.models[0].id).toBe("gemini-4-neon");
    expect(models.effortsByModel?.["gemini-4-neon"]).toHaveLength(2);
    const quota = await kernelDef.getQuota!(host, { refresh: true });
    expect(quota.account).toBe("al***th@gmail.com");
    expect(await kernelDef.exportLocalCredentials!(host)).toEqual({ token: "ok" });
    await kernelDef.warm!(host);
    expect(calls).not.toContain("warm");
    configure({ autoWarm: true });
    await kernelDef.warm!(host);
    expect(calls).toContain("warm");
    configure({ autoWarm: false });
    expect(calls.at(-1)).toBe("dropSpare");

    // Start a live session then call forgetSession.
    const session = (await kernelDef.createSession(ctx)) as AgyTransport;
    await new KernelHarness(session, stream, onStream).send("hello");
    await kernelDef.forgetSession!(host, { sessionId: "sess-forget" });
    expect(fakeAgent.ended).toBe(true);
    expect(calls).toContain("delete:agy-live");

    // forgetSession with remoteSessionId fallback when not running.
    await kernelDef.forgetSession!(host, { sessionId: "other", remoteSessionId: "rem-9" });
    expect(calls).toContain("delete:rem-9");
    await kernelDef.forgetSession!(host, { sessionId: "raw-id" });
    expect(calls).toContain("delete:raw-id");

    await kernelDef.shutdown!();
    expect(calls).toContain("stopAll");
  });

  test("handoff helpers strip reminders, compact tools, and respect CJK UTF-8 budget", () => {
    expect(withoutReminders("<system-reminder>hi</system-reminder>hello")).toBe("hello");
    const chain: Record<string, unknown>[] = [
      {
        type: "user",
        uuid: "u1",
        message: { role: "user", content: "<system-reminder>meta</system-reminder>你好世界".repeat(40) },
      },
      {
        type: "assistant",
        uuid: "a1",
        message: {
          role: "assistant",
          model: "claude-opus",
          content: [
            { type: "tool_use", id: "t1", name: "Bash", input: { command: "x".repeat(500) } },
            { type: "text", text: "最终结论：已完成。" },
          ],
        },
      },
    ];
    const reminder = buildHandoffReminder(chain, { budget: 350 });
    expect(reminder).not.toBeNull();
    expect(reminder!).toContain("<system-reminder>");
    expect(reminder!).toContain("已完成");
    const transcript = buildHandoffTranscript(chain);
    expect(transcript).toContain("Tool Call: Bash");
  });

  test("priority: next queues while foreground tool runs and steers once tool finishes", async () => {
    const toolDone = deferred<void>();
    const prompt1 = deferred<Record<string, unknown>>();
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            const text = (params.prompt as Array<{ text: string }>).at(-1)!.text;
            if (text === "first") {
              agent.say(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "fg_1",
                name: "read_file",
                kind: "read",
                status: "in_progress",
                rawInput: { Path: "/p/a.ts" },
              });
              await toolDone.promise;
              agent.say(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: "fg_1",
                status: "completed",
                content: [{ type: "content", content: { text: "ok" } }],
              });
              return prompt1.promise;
            }
            prompt1.resolve({ stopReason: "end_turn" });
            return { stopReason: "end_turn" };
          }
          return defaultAgent("")(agent, method, params);
        }),
    );
    const { ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);

    const turn = kernel.send("first", { uuid: "u1" });
    await waitFor(() =>
      stream.some(
        (m) =>
          m.type === "assistant" &&
          ((m.message as { content: Array<{ type: string }> }).content[0]?.type === "tool_use"),
      ),
    );
    transport.write({
      type: "user",
      uuid: "u-steer",
      priority: "next",
      message: { role: "user", content: [{ type: "text", text: "steered" }] },
    });
    // Still only 1 session/prompt while foreground tool is running.
    expect(runtime.started[0].requests.filter((r) => r.method === "session/prompt")).toHaveLength(1);
    toolDone.resolve();
    await turn;
    expect(runtime.started[0].requests.filter((r) => r.method === "session/prompt")).toHaveLength(2);
    expect(kernel.results).toHaveLength(1);
  });

  test("priority: later waits during active reply with background command, ignores mid-stream pause, and steers once planner completes", async () => {
    const sid = "agy-bg-later";
    const logFile = join(root, "bg-later.log");
    const mainLog = join(brainDir, sid, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(mainLog), { recursive: true });
    writeFileSync(
      mainLog,
      `${JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "node --test" } }],
      })}\n`,
      "utf8",
    );

    const prompt1 = deferred<Record<string, unknown>>();
    const prompt2 = deferred<Record<string, unknown>>();
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/prompt") {
            const text = (params.prompt as Array<{ text: string }>).at(-1)!.text;
            if (text === "first") {
              agent.say(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "bash_bg_1",
                name: "run_command",
                kind: "execute",
                status: "in_progress",
                rawInput: { CommandLine: "node --test" },
              });
              appendFileSync(
                mainLog,
                `${JSON.stringify({
                  step_index: 2,
                  type: "GENERIC",
                  status: "RUNNING",
                  content: `background task with task id: ${sid}/task-1\nTask logs are available at: ${pathToFileURL(logFile).href}\n`,
                })}\n`,
                "utf8",
              );
              agent.say(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Part 1 " },
              });
              return prompt1.promise;
            }
            if (text === "follow-up-1") {
              prompt1.resolve({ stopReason: "end_turn" });
              appendFileSync(
                mainLog,
                `${JSON.stringify({
                  step_index: 4,
                  type: "USER_INPUT",
                  status: "DONE",
                  content: "follow-up-1",
                })}\n`,
                "utf8",
              );
              agent.say(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Answer 1" },
              });
              appendFileSync(
                mainLog,
                `${JSON.stringify({
                  step_index: 5,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: "Answer 1",
                })}\n`,
                "utf8",
              );
              return prompt2.promise;
            }
            if (text === "follow-up-2") {
              prompt2.resolve({ stopReason: "end_turn" });
              agent.say(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Answer 2" },
              });
              agent.say(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: "bash_bg_1",
                status: "completed",
                content: [{ type: "content", content: { text: "bg done" } }],
              });
              return { stopReason: "end_turn" };
            }
          }
          return defaultAgent("", { sessionId: sid })(agent, method, params);
        }),
      brainDir,
    );

    const { ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);

    const turn = kernel.send("first", { uuid: "u1" });
    await waitFor(() =>
      stream.some(
        (m) => m.type === "system" && m.subtype === "task_started" && m.task_type === "local_bash",
      ),
    );
    // Wait for bgBlockIdleFlush to flush "Part 1 " mid-reply while PLANNER_RESPONSE is NOT DONE yet.
    await waitFor(() =>
      stream.some(
        (m) =>
          m.type === "assistant" &&
          ((m.message as { content: Array<{ text?: string }> }).content[0]?.text === "Part 1 "),
      ),
    );

    // Queue a priority: "later" message during the mid-stream pause: must NOT steer early.
    transport.write({
      type: "user",
      uuid: "u-later-1",
      priority: "later",
      message: { role: "user", content: [{ type: "text", text: "follow-up-1" }] },
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(runtime.started[0].requests.filter((r) => r.method === "session/prompt")).toHaveLength(1);

    // Finish the first reply in ACP + main transcript -> u-later-1 steers automatically.
    runtime.started[0].say(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Part 2" },
    });
    appendFileSync(
      mainLog,
      `${JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Part 1 Part 2",
      })}\n`,
      "utf8",
    );

    await waitFor(() =>
      runtime.started[0].requests.filter((r) => r.method === "session/prompt").length === 2,
    );
    await waitFor(() =>
      stream.some(
        (m) =>
          m.type === "assistant" &&
          ((m.message as { content: Array<{ text?: string }> }).content[0]?.text === "Answer 1"),
      ),
    );

    // Sending another priority: "later" message once parked after reply steers immediately.
    transport.write({
      type: "user",
      uuid: "u-later-2",
      priority: "later",
      message: { role: "user", content: [{ type: "text", text: "follow-up-2" }] },
    });

    await turn;
    expect(runtime.started[0].requests.filter((r) => r.method === "session/prompt")).toHaveLength(3);
    expect(
      stream.filter(
        (m) => m.type === "command_lifecycle" && m.state === "started" && (m.command_uuid === "u-later-1" || m.command_uuid === "u-later-2"),
      ),
    ).toHaveLength(2);
    expect(kernel.results).toHaveLength(1);
  });

  test("priority: later steers after bgBlockIdleFlush fallback when no main transcript exists", async () => {
    const sid = "agy-nobrain-later";
    const prompt1 = deferred<Record<string, unknown>>();
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/prompt") {
            const text = (params.prompt as Array<{ text: string }>).at(-1)!.text;
            if (text === "first") {
              agent.say(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "bash_bg_nb",
                name: "run_command",
                kind: "execute",
                status: "in_progress",
                rawInput: { CommandLine: "node --test" },
                content: [{ type: "content", content: { text: `background task with task id: ${sid}/task-1` } }],
              });
              agent.say(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Done waiting on bg" },
              });
              return prompt1.promise;
            }
            prompt1.resolve({ stopReason: "end_turn" });
            agent.say(sid, {
              sessionUpdate: "tool_call_update",
              toolCallId: "bash_bg_nb",
              status: "completed",
              content: [{ type: "content", content: { text: "bg done" } }],
            });
            return { stopReason: "end_turn" };
          }
          return defaultAgent("", { sessionId: sid })(agent, method, params);
        }),
    );

    const { ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);

    const turn = kernel.send("first", { uuid: "u1" });
    await waitFor(() =>
      stream.some(
        (m) => m.type === "system" && m.subtype === "task_started" && m.task_type === "local_bash",
      ),
    );
    transport.write({
      type: "user",
      uuid: "u-later-nb",
      priority: "later",
      message: { role: "user", content: [{ type: "text", text: "second" }] },
    });

    await turn;
    expect(runtime.started[0].requests.filter((r) => r.method === "session/prompt")).toHaveLength(2);
    expect(kernel.results).toHaveLength(1);
  });

  test("priority: later still steers after main transcript switches to a new agySession with lower step_index", async () => {
    const sid1 = "agy-bg-sess-1";
    const sid2 = "agy-bg-sess-2";
    const log1 = join(brainDir, sid1, ".system_generated", "logs", "transcript.jsonl");
    const log2 = join(brainDir, sid2, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(log1), { recursive: true });
    mkdirSync(dirname(log2), { recursive: true });
    writeFileSync(
      log1,
      `${JSON.stringify({
        step_index: 10,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 1" } }],
      })}\n`,
      "utf8",
    );
    writeFileSync(
      log2,
      `${JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 2" } }],
      })}\n`,
      "utf8",
    );

    let sessions = 0;
    const prompt1 = deferred<Record<string, unknown>>();
    const prompt2 = deferred<Record<string, unknown>>();
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/new") {
            sessions++;
            return { sessionId: sessions === 1 ? sid1 : sid2 };
          }
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            const text = (params.prompt as Array<{ text: string }>).at(-1)!.text;
            if (sid === sid1 && text === "s1-first") {
              agent.say(sid1, {
                sessionUpdate: "tool_call",
                toolCallId: "bg_s1",
                name: "run_command",
                kind: "execute",
                status: "in_progress",
                rawInput: { CommandLine: "sleep 1" },
              });
              appendFileSync(
                log1,
                `${JSON.stringify({
                  step_index: 11,
                  type: "GENERIC",
                  status: "RUNNING",
                  content: `background task with task id: ${sid1}/task-11\n`,
                })}\n`,
                "utf8",
              );
              agent.say(sid1, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "S1 reply" },
              });
              appendFileSync(
                log1,
                `${JSON.stringify({
                  step_index: 12,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: "S1 reply",
                })}\n`,
                "utf8",
              );
              return prompt1.promise;
            }
            if (sid === sid1 && text === "s1-follow") {
              prompt1.resolve({ stopReason: "end_turn" });
              agent.say(sid1, {
                sessionUpdate: "tool_call_update",
                toolCallId: "bg_s1",
                status: "completed",
                content: [{ type: "content", content: { text: "s1 done" } }],
              });
              return { stopReason: "end_turn" };
            }
            if (sid === sid2 && text === "s2-first") {
              agent.say(sid2, {
                sessionUpdate: "tool_call",
                toolCallId: "bg_s2",
                name: "run_command",
                kind: "execute",
                status: "in_progress",
                rawInput: { CommandLine: "sleep 2" },
              });
              appendFileSync(
                log2,
                `${JSON.stringify({
                  step_index: 2,
                  type: "GENERIC",
                  status: "RUNNING",
                  content: `background task with task id: ${sid2}/task-2\n`,
                })}\n`,
                "utf8",
              );
              agent.say(sid2, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "S2 reply" },
              });
              appendFileSync(
                log2,
                `${JSON.stringify({
                  step_index: 3,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: "S2 reply",
                })}\n`,
                "utf8",
              );
              return prompt2.promise;
            }
            if (sid === sid2 && text === "s2-follow") {
              prompt2.resolve({ stopReason: "end_turn" });
              agent.say(sid2, {
                sessionUpdate: "tool_call_update",
                toolCallId: "bg_s2",
                status: "completed",
                content: [{ type: "content", content: { text: "s2 done" } }],
              });
              return { stopReason: "end_turn" };
            }
          }
          return defaultAgent("", { sessionId: sid1 })(agent, method, params);
        }),
      brainDir,
    );

    const { ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);

    // Session 1 advances flushedTextPlannerStep to 12.
    const t1 = kernel.send("s1-first", { uuid: "u-s1-1" });
    await waitFor(() =>
      stream.some(
        (m) =>
          m.type === "assistant" &&
          ((m.message as { content: Array<{ text?: string }> }).content[0]?.text === "S1 reply"),
      ),
    );
    transport.write({
      type: "user",
      uuid: "u-s1-2",
      priority: "later",
      message: { role: "user", content: [{ type: "text", text: "s1-follow" }] },
    });
    await t1;

    // Rewind clears agySession so the next turn opens session 2 (step_index 1..3 < 12).
    const rewound = await kernel.control("rewind_conversation", {
      target_message_uuid: "u-s1-1",
    });
    expect((rewound.response as { rewound: boolean }).rewound).toBe(true);

    const t2 = kernel.send("s2-first", { uuid: "u-s2-1" });
    await waitFor(() =>
      stream.some(
        (m) =>
          m.type === "assistant" &&
          ((m.message as { content: Array<{ text?: string }> }).content[0]?.text === "S2 reply"),
      ),
    );
    transport.write({
      type: "user",
      uuid: "u-s2-2",
      priority: "later",
      message: { role: "user", content: [{ type: "text", text: "s2-follow" }] },
    });
    await t2;

    const s2Prompts = runtime.started
      .flatMap((t) => t.requests)
      .filter((r) => r.method === "session/prompt" && r.params.sessionId === sid2);
    expect(s2Prompts).toHaveLength(2);
    expect(kernel.results).toHaveLength(2);
  });

  test("priority: later waits when one of multiple background tasks completes and wakes the model before steering", async () => {
    const sid = "agy-multi-bg-later";
    const mainLog = join(brainDir, sid, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(mainLog), { recursive: true });
    writeFileSync(
      mainLog,
      `${JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "cmd-1" } },
          { name: "run_command", args: { CommandLine: "cmd-2" } },
        ],
      })}\n`,
      "utf8",
    );

    const prompt1 = deferred<Record<string, unknown>>();
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/prompt") {
            const text = (params.prompt as Array<{ text: string }>).at(-1)!.text;
            if (text === "first") {
              agent.say(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "bg_1",
                name: "run_command",
                kind: "execute",
                status: "in_progress",
                rawInput: { CommandLine: "cmd-1" },
                content: [{ type: "content", content: { text: `background task with task id: ${sid}/task-1` } }],
              });
              agent.say(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "bg_2",
                name: "run_command",
                kind: "execute",
                status: "in_progress",
                rawInput: { CommandLine: "cmd-2" },
                content: [{ type: "content", content: { text: `background task with task id: ${sid}/task-2` } }],
              });
              agent.say(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Waiting on both" },
              });
              appendFileSync(
                mainLog,
                `${JSON.stringify({
                  step_index: 2,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: "Waiting on both",
                })}\n`,
                "utf8",
              );
              return prompt1.promise;
            }
            if (text === "after-reaction") {
              prompt1.resolve({ stopReason: "end_turn" });
              agent.say(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: "bg_2",
                status: "completed",
                content: [{ type: "content", content: { text: "bg2 done" } }],
              });
              return { stopReason: "end_turn" };
            }
          }
          return defaultAgent("", { sessionId: sid })(agent, method, params);
        }),
      brainDir,
    );

    const { ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);

    const turn = kernel.send("first", { uuid: "u1" });
    await waitFor(() =>
      stream.some(
        (m) =>
          m.type === "assistant" &&
          ((m.message as { content: Array<{ text?: string }> }).content[0]?.text === "Waiting on both"),
      ),
    );

    // bg_1 finishes while bg_2 keeps running, and Antigravity injects SYSTEM_MESSAGE to wake the planner.
    runtime.started[0].say(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: "bg_1",
      status: "completed",
      content: [{ type: "content", content: { text: "bg1 done" } }],
    });
    appendFileSync(
      mainLog,
      `${JSON.stringify({
        step_index: 3,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: "bg1 completed",
      })}\n`,
      "utf8",
    );
    await waitFor(() =>
      stream.some(
        (m) =>
          m.type === "system" &&
          m.subtype === "task_notification" &&
          m.task_id === `${sid}/task-1`,
      ),
    );

    // Sending priority: "later" during the TTFT window before the model reacts must NOT steer prematurely.
    transport.write({
      type: "user",
      uuid: "u-after-reaction",
      priority: "later",
      message: { role: "user", content: [{ type: "text", text: "after-reaction" }] },
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(runtime.started[0].requests.filter((r) => r.method === "session/prompt")).toHaveLength(1);

    // Even an ERROR_MESSAGE advancing lastStepIndex keeps later waiting until a fresh PLANNER_RESPONSE DONE lands.
    appendFileSync(
      mainLog,
      `${JSON.stringify({
        step_index: 4,
        type: "ERROR_MESSAGE",
        status: "DONE",
        content: "transient retry",
      })}\n`,
      "utf8",
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(runtime.started[0].requests.filter((r) => r.method === "session/prompt")).toHaveLength(1);

    // Once the model reacts to bg_1 and finishes its reply, u-after-reaction steers automatically.
    runtime.started[0].say(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "bg1 finished, still waiting on bg2" },
    });
    appendFileSync(
      mainLog,
      `${JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "bg1 finished, still waiting on bg2",
      })}\n`,
      "utf8",
    );

    await turn;
    expect(runtime.started[0].requests.filter((r) => r.method === "session/prompt")).toHaveLength(2);
    expect(kernel.results).toHaveLength(1);
  });

  test("priority: later recognizes background run_command and steers even when transcript.jsonl truncates CommandLine", async () => {
    const sid = "agy-bg-truncated-cmd";
    const logFile = join(root, "bg-truncated.log");
    const longCommand = `python3 - <<'PY'\nimport os, pty\nmsg = "line1\\n\\"quoted\\""\n${"x".repeat(2400)}\nPY`;
    const jsonEncoded = JSON.stringify(longCommand);
    const truncatedArg = `${jsonEncoded.slice(0, 2048)}\n<truncated ${jsonEncoded.length - 2048} bytes>`;

    // Unit checks on transcriptArgMatches across escape boundary cuts.
    expect(transcriptArgMatches(longCommand, truncatedArg)).toBe(true);
    expect(transcriptArgMatches("other command", truncatedArg)).toBe(false);
    expect(
      transcriptArgMatches('echo "a\\nb"', '"echo \\"a\\\n<truncated 4 bytes>'),
    ).toBe(true);
    expect(
      transcriptArgMatches("prefix\\tail", '"prefix\\\\\n<truncated 5 bytes>'),
    ).toBe(true);
    expect(
      transcriptArgMatches("hi\u001b[0m", '"hi\\u00\n<truncated 6 bytes>'),
    ).toBe(true);
    expect(
      transcriptArgMatches("hi\\u001b", '"hi\\\\u00\n<truncated 3 bytes>'),
    ).toBe(true);

    const mainLog = join(brainDir, sid, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(mainLog), { recursive: true });
    writeFileSync(
      mainLog,
      `${JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: truncatedArg } }],
        truncated_fields: ["tool_calls"],
      })}\n`,
      "utf8",
    );

    const prompt1 = deferred<Record<string, unknown>>();
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/prompt") {
            const text = (params.prompt as Array<{ text: string }>).at(-1)!.text;
            if (text === "first") {
              agent.say(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "bash_bg_trunc",
                name: "run_command",
                kind: "execute",
                status: "in_progress",
                rawInput: { CommandLine: longCommand },
              });
              appendFileSync(
                mainLog,
                `${JSON.stringify({
                  step_index: 2,
                  type: "GENERIC",
                  status: "RUNNING",
                  content: `Created At: 2026-12-29T14:33:22+08:00\nTool is running as a background task with task id: ${sid}/task-2255\nTask logs are available at: ${pathToFileURL(logFile).href}\n`,
                })}\n`,
                "utf8",
              );
              agent.say(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "(waiting for diagnostic task-2255)" },
              });
              appendFileSync(
                mainLog,
                `${JSON.stringify({
                  step_index: 3,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: "(waiting for diagnostic task-2255)",
                })}\n`,
                "utf8",
              );
              return prompt1.promise;
            }
            if (text === "stuck?") {
              prompt1.resolve({ stopReason: "end_turn" });
              agent.say(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Checking now" },
              });
              agent.say(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: "bash_bg_trunc",
                status: "completed",
                content: [{ type: "content", content: { text: "bg done" } }],
              });
              return { stopReason: "end_turn" };
            }
          }
          return defaultAgent("", { sessionId: sid })(agent, method, params);
        }),
      brainDir,
    );

    const { ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);

    const turn = kernel.send("first", { uuid: "u-trunc-1" });
    await waitFor(() =>
      stream.some(
        (m) =>
          m.type === "system" &&
          m.subtype === "task_started" &&
          m.task_type === "local_bash" &&
          m.task_id === `${sid}/task-2255`,
      ),
    );
    await waitFor(() =>
      stream.some(
        (m) =>
          m.type === "assistant" &&
          ((m.message as { content: Array<{ text?: string }> }).content[0]?.text ===
            "(waiting for diagnostic task-2255)"),
      ),
    );

    const later = kernel.send("stuck?", { uuid: "u-trunc-2", priority: "later" });
    await Promise.all([turn, later]);

    expect(runtime.started[0].requests.filter((r) => r.method === "session/prompt")).toHaveLength(2);
    expect(kernel.results).toHaveLength(1);
  });

  test("session_info_update names untitled session once, rename_session locks title, Auth error drops connection, session/set_model fallback", async () => {
    let starts = 0;
    const runtime = new FakeRuntime(() => {
      const attempt = ++starts;
      return new FakeAcpTransport((agent, method, params) => {
        if (method === "session/new") return { sessionId: `agy-a-${attempt}` };
        if (method === "session/set_config_option" && params.configId === "model") {
          throw Object.assign(new Error("Method not found"), { code: -32601 });
        }
        if (method === "session/set_model") return {};
        if (method === "session/prompt") {
          agent.say(`agy-a-${attempt}`, {
            sessionUpdate: "session_info_update",
            title: `Auto ${attempt}`,
          });
          if (attempt === 1) {
            throw Object.assign(new Error("Authentication required"), { code: -32000 });
          }
          return { stopReason: "end_turn" };
        }
        return defaultAgent("", { sessionId: `agy-a-${attempt}` })(agent, method, params);
      });
    });
    const { ctx, stream, onStream } = createHostAndSessionCtx({
      root,
      cwd,
      model: "gemini-4-neon",
    });
    const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);

    const r1 = await kernel.send("hi");
    expect(r1.is_error).toBe(true);
    expect(r1.result).toBe("Authentication required");
    expect(runtime.started[0].ended).toBe(true);
    expect(
      runtime.started[0].requests.some(
        (r) => r.method === "session/set_model" && r.params.modelId === "gemini-4-neon",
      ),
    ).toBe(true);

    const titles1 = stream.filter(
      (m) => m.type === "system" && m.subtype === "session_title_changed",
    );
    expect(titles1).toHaveLength(1);
    expect(titles1[0].title).toBe("Auto 1");
    expect(titles1[0].automatic).toBe(true);

    const badRename = await kernel.control("rename_session", { title: "   " });
    expect(badRename.subtype).toBe("error");
    const goodRename = await kernel.control("rename_session", { title: "Custom" });
    expect(goodRename.subtype).toBe("success");

    const r2 = await kernel.send("hi again");
    expect(r2.is_error).toBe(false);
    expect(starts).toBe(2);
    // Second Auto 2 title ignored because session is already named.
    const titles2 = stream.filter(
      (m) => m.type === "system" && m.subtype === "session_title_changed",
    );
    expect(titles2.map((m) => m.title)).toEqual(["Auto 1", "Custom"]);
  });

  test("truncated search_web reads steps/<n>/output.txt, manage_task kill & manage_subagents kill_all, and _handoff pass-through", async () => {
    const convId = "cccccccc-dddd-eeee-ffff-000000000000";
    const mainLog = join(brainDir, "agy-tr", ".system_generated", "logs", "transcript.jsonl");
    const stepOut = join(brainDir, "agy-tr", ".system_generated", "steps", "5", "output.txt");
    mkdirSync(dirname(mainLog), { recursive: true });
    mkdirSync(dirname(stepOut), { recursive: true });
    writeFileSync(
      stepOut,
      'Created At: 2026-12-04T00:00:00Z\nThe search for "zig" returned the following summary:\nFull step body.\n\nSources:\n[1] [ziglang.org](https://ziglang.org)\n',
    );
    writeFileSync(
      mainLog,
      `${JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "search_web", args: { query: "zig" } }],
      })}\n${JSON.stringify({
        step_index: 5,
        type: "GENERIC",
        status: "DONE",
        content: "truncated...",
        truncated_fields: ["content"],
      })}\n`,
    );

    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/new") return { sessionId: "agy-tr" };
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "sw_tr",
              name: "search_web",
              kind: "search",
              status: "completed",
              rawInput: { query: "zig" },
            });
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "bg_k",
              name: "run_command",
              kind: "execute",
              status: "in_progress",
              rawInput: { CommandLine: "serve", IsDaemon: true },
              content: [{ type: "content", content: { text: "background task with task id: agy-tr/t9" } }],
            });
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "kill_bg",
              name: "manage_task",
              kind: "other",
              status: "completed",
              rawInput: { Action: "kill", TaskId: "agy-tr/t9" },
            });
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "sub_k",
              name: "invoke_subagent",
              kind: "other",
              status: "completed",
              rawInput: { Role: "Worker", Prompt: "Work" },
              content: [{ type: "content", content: { text: `conversationId: ${convId}` } }],
            });
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "kill_subs",
              name: "manage_subagents",
              kind: "other",
              status: "completed",
              rawInput: { Action: "kill_all" },
            });
            return { stopReason: "end_turn" };
          }
          return defaultAgent("", { sessionId: "agy-tr" })(agent, method, params);
        }),
      brainDir,
    );

    const { ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
    // Make the transcript retry slower than the missing-file watcher.
    // A completed kill must take precedence over a guessed completion.
    const transport = new AgyTransport(ctx, {
      runtime, brainDir,
      timings: { ...FAST_TIMINGS, subagentMissingPollsToStop: 2, fallbackTranscriptRetryDelayMs: 70 },
    });
    const kernel = new KernelHarness(transport, stream, onStream);
    await kernel.send("go", { _handoff: "<system-reminder>host-handoff</system-reminder>" });

    const sentPrompt = runtime.started[0].requests.find((r) => r.method === "session/prompt")!
      .params.prompt as Array<{ text: string }>;
    expect(sentPrompt[0].text).toBe("<system-reminder>host-handoff</system-reminder>");

    const swRes = stream.find(
      (m) =>
        m.type === "user" &&
        ((m.message as { content: Array<{ tool_use_id?: string }> }).content[0]?.tool_use_id ===
          "toolu_agy_sw_tr"),
    )!;
    const swText = ((swRes.message as { content: Array<{ content: string }> }).content[0]).content;
    expect(swText).toContain("Full step body.");
    expect(swText).toContain("https://ziglang.org");

    expect(
      stream.some(
        (m) =>
          m.type === "system" &&
          m.subtype === "task_notification" &&
          m.task_id === "agy-tr/t9" &&
          m.status === "stopped",
      ),
    ).toBe(true);
    const notifications = stream.filter((m) =>
      m.type === "system" && m.subtype === "task_notification" && m.task_id === "toolu_agy_sub_k"
    );
    expect(notifications.map((m) => m.status)).toEqual(["stopped"]);
  });

  test("a failed kill_all does not mark running tasks as stopped", async () => {
    const runtime = new FakeRuntime(() => new FakeAcpTransport((agent, method, params) => {
      if (method !== "session/prompt") return defaultAgent("ok")(agent, method, params);
      const sid = String(params.sessionId);
      agent.say(sid, {
        sessionUpdate: "tool_call", name: "invoke_subagent", toolCallId: "not_killed",
        kind: "other", status: "completed", rawInput: { Role: "Worker", Prompt: "Work" },
        content: [{ type: "content", content: { text: "conversationId: cccccccc-dddd-eeee-ffff-000000000000" } }],
      });
      agent.say(sid, {
        sessionUpdate: "tool_call", name: "manage_subagents", toolCallId: "rejected",
        kind: "other", status: "failed", rawInput: { Action: "kill_all" },
        content: [{ type: "content", content: { text: "Permission denied" } }],
      });
      return { stopReason: "end_turn" };
    }));
    const { ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
    try {
      await new KernelHarness(transport, stream, onStream).send("go");
      const events = stream.filter((m) => m.task_id === "toolu_agy_not_killed");
      expect(events.some((m) => m.subtype === "task_started")).toBe(true);
      expect(events.some((m) => m.status === "stopped")).toBe(false);
    } finally {
      await transport.end();
    }
  });

  test("mcp_message control_request fallback and /compact with unknown prior usage", async () => {
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/new") return { sessionId: "agy-mcp-fb" };
          if (method === "session/prompt") {
            const created = agent.requests.find((r) => r.method === "session/new")!;
            const srv = (created.params.mcpServers as Array<{ url: string; headers: Array<{ value: string }> }>)[0];
            agent.say("agy-mcp-fb", {
              sessionUpdate: "tool_call",
              toolCallId: "m1",
              name: "mcp_baocode_ping",
              kind: "other",
              status: "in_progress",
              rawInput: {},
            });
            // Foreign conversation call must NOT attach result to main session's call.
            await fetch(srv.url, {
              method: "POST",
              headers: { "content-type": "application/json", Authorization: srv.headers[0].value },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: {
                  _meta: { "antigravity.google/conversation_id": "other-conv" },
                  name: "ping",
                },
              }),
            });
            // Main session call attaches result.
            await fetch(srv.url, {
              method: "POST",
              headers: { "content-type": "application/json", Authorization: srv.headers[0].value },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: {
                  _meta: { "antigravity.google/conversation_id": "agy-mcp-fb" },
                  name: "ping",
                },
              }),
            });
            agent.say("agy-mcp-fb", { sessionUpdate: "tool_call_update", toolCallId: "m1", status: "completed" });
            return { stopReason: "end_turn" };
          }
          return defaultAgent("", { sessionId: "agy-mcp-fb" })(agent, method, params);
        }),
    );

    const { ctx, stream, onStream } = createHostAndSessionCtx({
      root,
      cwd,
      sdkServers: ["baocode"],
    });
    const transport = new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream, {
      onControlRequest: (req) => {
        if (req.subtype === "mcp_message") {
          const msg = req.message as { id: number; params: { _meta: Record<string, string> } };
          return {
            mcp_response: {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [{ type: "text", text: `pong:${msg.params._meta["antigravity.google/conversation_id"]}` }],
              },
            },
          };
        }
        return undefined;
      },
    });
    await kernel.send("ping");
    const res = stream.find(
      (m) =>
        m.type === "user" &&
        ((m.message as { content: Array<{ tool_use_id?: string }> }).content[0]?.tool_use_id ===
          "toolu_agy_m1"),
    )!;
    expect(((res.message as { content: Array<{ content: string }> }).content[0]).content).toBe(
      "pong:agy-mcp-fb",
    );

    // /compact with unknown prior usage uses compaction usage_update as pre_tokens without poisoning _used.
    const cmpRt = new FakeRuntime(
      () =>
        new FakeAcpTransport((agent, method) => {
          if (method === "session/new") return { sessionId: "agy-cmp2" };
          if (method === "session/prompt") {
            const tlog = join(brainDir, "agy-cmp2", ".system_generated", "logs", "transcript.jsonl");
            mkdirSync(dirname(tlog), { recursive: true });
            writeFileSync(tlog, `${JSON.stringify({ type: "CHECKPOINT", content: "tiny" })}\n`);
            agent.say("agy-cmp2", { sessionUpdate: "usage_update", used: 20_000, size: 200_000 });
            return { stopReason: "end_turn" };
          }
          return defaultAgent("", { sessionId: "agy-cmp2" })(agent, method, {});
        }),
      brainDir,
    );
    const c2 = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "cmp-unknown",
      initialChain: [
        {
          type: "user",
          uuid: "prev-u",
          message: { role: "user", content: [{ type: "text", text: "write a lot" }] },
        },
        {
          type: "assistant",
          uuid: "prev-a",
          message: {
            id: "msg_agy_prev_1",
            role: "assistant",
            content: [{ type: "text", text: "Detailed output. ".repeat(2000) }],
          },
        },
      ],
    });
    const t2 = new AgyTransport(c2.ctx, { runtime: cmpRt, brainDir, timings: FAST_TIMINGS });
    await new KernelHarness(t2, c2.stream, c2.onStream).send("/compact");
    const boundary = c2.stream.findLast((m) => m.subtype === "compact_boundary")!;
    const meta = boundary.compact_metadata as { pre_tokens: number; post_tokens: number };
    expect(meta.pre_tokens).toBe(20_000);
    expect(meta.post_tokens).toBeLessThan(20_000);

    // Dart object-shaped `_handoff` bootstraps remote sessionId/syncedUuid without local store file,
    // and `brief.systemPrompt` (Claude Code's base prompt) is ignored in favor of `brief.text`.
    const remoteRt = new FakeRuntime(
      () => new FakeAcpTransport(defaultAgent("resumed", { sessionId: "agy-remote-1" })),
      brainDir,
    );
    const cr = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "shared-1",
      resumeId: "agy-remote-1",
      initialChain: [
        { type: "user", uuid: "r-u1", message: { role: "user", content: "old" } },
      ],
      brief: {
        systemPrompt: "CLAUDE_BASE_SYSTEM_PROMPT_DO_NOT_INJECT",
        files: [{ path: "/p/CLAUDE.md", type: "project", text: "PROJECT_RULE" }],
        skills: [],
      },
    });
    const tr = new AgyTransport(cr.ctx, { runtime: remoteRt, brainDir, timings: FAST_TIMINGS });
    expect(tr.currentAgySessionId).toBe("agy-remote-1");
    await new KernelHarness(tr, cr.stream, cr.onStream).send("next", {
      _handoff: {
        remoteSessionId: "agy-remote-1",
        syncedUuid: "r-u1",
        reminder: "<system-reminder>dart-handoff</system-reminder>",
      },
    });
    expect(remoteRt.started[0].requests.some((r) => r.method === "session/resume")).toBe(true);
    const rp = remoteRt.started[0].requests.find((r) => r.method === "session/prompt")!.params
      .prompt as Array<{ text: string }>;
    expect(rp[0].text).toBe("<system-reminder>dart-handoff</system-reminder>");

    // Confirm `brief.systemPrompt` is NOT injected on `session/new` when `brief.text` is used.
    const brRt = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("ok")));
    const cbr = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "br-1",
      brief: {
        systemPrompt: "CLAUDE_BASE_SYSTEM_PROMPT_DO_NOT_INJECT",
        text: "PREFORMATTED_BRIEF_TEXT",
        files: [],
        skills: [],
      } as ForeignBrief & { text: string },
    });
    const tbr = new AgyTransport(cbr.ctx, { runtime: brRt, timings: FAST_TIMINGS });
    await new KernelHarness(tbr, cbr.stream, cbr.onStream).send("hi");
    const brAppend = (
      (
        (
          brRt.started[0].requests.find((r) => r.method === "session/new")!.params
            ._meta as Record<string, unknown>
        ).antigravity as Record<string, unknown>
      ).systemPrompt as { append: string }
    ).append;
    expect(brAppend).toContain("PREFORMATTED_BRIEF_TEXT");
    expect(brAppend).not.toContain("CLAUDE_BASE_SYSTEM_PROMPT_DO_NOT_INJECT");
  });

  test("Wave-1 #95 regressions: agy- control IDs, concurrent mcpCall instanceId, path containment, copy, and AgyTransportConnection", async () => {
    // 1. Concurrent remote-mode sessions (mcpServers: [], sdkServers: ["baocode"])
    //    each forward their own distinct `instanceId` to `host.mcpCall`, and plugin
    //    `control_request` IDs (`agy-1`) do not collide with host `baocode-1`.
    const recordedCalls: Array<{ server: string; tool: string; instanceId?: string }> = [];
    const sharedMcpCall = async (
      server: string,
      message: Record<string, unknown>,
      instanceId?: string,
    ) => {
      const tool = String((message.params as { name?: string } | undefined)?.name ?? "");
      recordedCalls.push({ server, tool, instanceId });
      await new Promise((r) => setTimeout(r, instanceId === "inst-A" ? 15 : 5));
      return {
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: `reply:${instanceId}:${tool}` }] },
      };
    };

    const makeMcpAgent = (sid: string, toolName: string) =>
      new FakeAcpTransport(async (agent, method) => {
        if (method === "session/new") return { sessionId: sid };
        if (method === "session/prompt") {
          const created = agent.requests.find((r) => r.method === "session/new")!;
          const servers = created.params.mcpServers as Array<{
            name: string;
            url: string;
            headers: Array<{ name: string; value: string }>;
          }>;
          const srv = servers.find((s) => s.name === "baocode")!;
          const auth = srv.headers.find((h) => h.name === "Authorization")!.value;
          const resp = await fetch(srv.url, {
            method: "POST",
            headers: { "content-type": "application/json", Authorization: auth },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 42,
              method: "tools/call",
              params: {
                _meta: { "antigravity.google/conversation_id": sid },
                name: toolName,
              },
            }),
          });
          expect(resp.status).toBe(200);
          const json = (await resp.json()) as { result: { content: Array<{ text: string }> } };
          agent.say(sid, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: json.result.content[0].text },
          });
          return { stopReason: "end_turn" };
        }
        return defaultAgent("", { sessionId: sid })(agent, method, {});
      });

    let agentIdx = 0;
    const concRt = new FakeRuntime(
      () => (agentIdx++ === 0 ? makeMcpAgent("agy-c1", "alpha") : makeMcpAgent("agy-c2", "beta")),
      brainDir,
    );
    const ca = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-A",
      instanceId: "inst-A",
      mcpServers: [],
      sdkServers: ["baocode"],
      onMcpCall: sharedMcpCall,
    });
    const cb = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-B",
      instanceId: "inst-B",
      mcpServers: [],
      sdkServers: ["baocode"],
      onMcpCall: sharedMcpCall,
    });
    const ta = new AgyTransport(ca.ctx, { runtime: concRt, brainDir, timings: FAST_TIMINGS });
    const tb = new AgyTransport(cb.ctx, { runtime: concRt, brainDir, timings: FAST_TIMINGS });
    const ka = new KernelHarness(ta, ca.stream, ca.onStream);
    const kb = new KernelHarness(tb, cb.stream, cb.onStream);
    await Promise.all([ka.send("go A"), kb.send("go B")]);
    expect(recordedCalls).toContainEqual({ server: "baocode", tool: "alpha", instanceId: "inst-A" });
    expect(recordedCalls).toContainEqual({ server: "baocode", tool: "beta", instanceId: "inst-B" });
    // Host-originated `baocode-1` control_request responds with `baocode-1` without colliding with `agy-1`.
    const ctrlResp = await ka.control("mcp_status", {}, "baocode-1");
    expect(ctrlResp.request_id).toBe("baocode-1");

    // 2. Concurrent plugin-originated `control_request` (permission) and host `baocode-1`.
    const permGate = deferred<void>();
    const permRt = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method) => {
          if (method === "session/new") return { sessionId: "agy-perm-id" };
          if (method === "session/prompt") {
            const p = agent.ask("session/request_permission", {
              sessionId: "agy-perm-id",
              toolCall: { toolCallId: "tc-p", title: "run", kind: "execute" },
              options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
            });
            await p;
            return { stopReason: "end_turn" };
          }
          return defaultAgent("", { sessionId: "agy-perm-id" })(agent, method, {});
        }),
      brainDir,
    );
    const cp = createHostAndSessionCtx({ root, cwd, sessionId: "sess-perm" });
    const tp = new AgyTransport(cp.ctx, { runtime: permRt, brainDir, timings: FAST_TIMINGS });
    const seenPluginIds: string[] = [];
    cp.onStream((m) => {
      if (m.type === "control_request") {
        seenPluginIds.push(String(m.request_id));
        void permGate.promise.then(() => {
          tp.write({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: m.request_id,
              response: { behavior: "allow" },
            },
          });
        });
      }
    });
    const kp = new KernelHarness(tp, cp.stream, () => () => {});
    const sendPromise = tp.write({
      type: "user",
      uuid: "u-perm",
      message: { role: "user", content: "run" },
    });
    void sendPromise;
    await waitFor(() => seenPluginIds.length === 1);
    expect(seenPluginIds[0]).toBe("agy-1");
    expect(seenPluginIds[0].startsWith("baocode-")).toBe(false);
    // While `agy-1` is still in flight, send host `baocode-1` and verify it resolves cleanly.
    const hostResp = await kp.control("mcp_status", {}, "baocode-1");
    expect(hostResp.request_id).toBe("baocode-1");
    permGate.resolve();
    await waitFor(() => cp.stream.some((m) => m.type === "result"));

    // 3. Path containment in `subagent_watcher.ts` (isSafeSegment + realpath).
    for (const bad of ["", ".", "..", "a/b", "a\\b", "a\0b", "C:foo", "C:\\foo", "../escape"]) {
      expect(isSafeSegment(bad)).toBe(false);
      expect(mainTranscriptFilePath(brainDir, bad)).toBeNull();
      expect(stepOutputFilePath(brainDir, bad, 0)).toBeNull();
      expect(subagentTranscriptFilePath(brainDir, bad)).toBeNull();
    }
    expect(isSafeSegment("valid-session_01.json")).toBe(true);
    expect(stepOutputFilePath(brainDir, "ok-sess", -1)).toBeNull();
    expect(stepOutputFilePath(brainDir, "ok-sess", 1.5)).toBeNull();
    expect(stepOutputFilePath(brainDir, "ok-sess", Number.NaN)).toBeNull();
    expect(stepOutputFilePath(brainDir, "ok-sess", Number.POSITIVE_INFINITY)).toBeNull();
    expect(mainTranscriptFilePath(join(root, "does-not-exist"), "ok-sess")).toBeNull();
    const notADir = join(root, "file-not-dir");
    writeFileSync(notADir, "x");
    expect(mainTranscriptFilePath(notADir, "ok-sess")).toBeNull();

    const realBrain = realpathSync(brainDir);
    // Valid before session subdir exists.
    expect(mainTranscriptFilePath(brainDir, "future-sess")).toBe(
      join(realBrain, "future-sess", ".system_generated", "logs", "transcript.jsonl"),
    );
    expect(stepOutputFilePath(brainDir, "future-sess", 3)).toBe(
      join(realBrain, "future-sess", ".system_generated", "steps", "3", "output.txt"),
    );
    expect(subagentTranscriptFilePath(brainDir, "future-conv")).toBe(
      join(realBrain, "future-conv", ".system_generated", "logs", "transcript.jsonl"),
    );

    // Escaping symlinks at session, intermediate, and leaf positions + dangling symlink.
    const outsideDir = join(root, "outside");
    mkdirSync(join(outsideDir, ".system_generated", "logs"), { recursive: true });
    writeFileSync(join(outsideDir, "secret.jsonl"), '{"type":"GENERIC","content":"secret"}\n');
    symlinkSync(outsideDir, join(brainDir, "sym-sess"));
    expect(mainTranscriptFilePath(brainDir, "sym-sess")).toBeNull();
    expect(subagentTranscriptFilePath(brainDir, "sym-sess")).toBeNull();
    expect(resolveContainedBrainPath(brainDir, "sym-sess", "scratch")).toBeNull();

    mkdirSync(join(brainDir, "mid-sess"), { recursive: true });
    symlinkSync(outsideDir, join(brainDir, "mid-sess", ".system_generated"));
    expect(mainTranscriptFilePath(brainDir, "mid-sess")).toBeNull();

    const leafLogs = join(brainDir, "leaf-sess", ".system_generated", "logs");
    mkdirSync(leafLogs, { recursive: true });
    symlinkSync(join(outsideDir, "secret.jsonl"), join(leafLogs, "transcript.jsonl"));
    expect(mainTranscriptFilePath(brainDir, "leaf-sess")).toBeNull();

    symlinkSync(join(outsideDir, "nonexistent"), join(brainDir, "dangling-sess"));
    expect(mainTranscriptFilePath(brainDir, "dangling-sess")).toBeNull();

    // Internal symlink staying within brainDir is allowed.
    mkdirSync(join(brainDir, "real-inner"), { recursive: true });
    symlinkSync(join(brainDir, "real-inner"), join(brainDir, "alias-inner"));
    expect(mainTranscriptFilePath(brainDir, "alias-inner")).toBe(
      join(realBrain, "alias-inner", ".system_generated", "logs", "transcript.jsonl"),
    );

    // SubagentTranscriptWatch stops if a symlink is planted after start.
    const lateConv = "late-sym-conv";
    const latePath = subagentTranscriptFilePath(brainDir, lateConv)!;
    let lateSteps = 0;
    let lateDone = false;
    const watch = new SubagentTranscriptWatch({
      toolUseId: "toolu_late",
      convId: lateConv,
      filePath: latePath,
      brainDir,
      pollIntervalMs: 5,
      idlePollsToStop: 2,
      missingPollsToStop: 10,
      onSteps: () => {
        lateSteps++;
      },
      onDone: () => {
        lateDone = true;
      },
    });
    watch.start();
    symlinkSync(outsideDir, join(brainDir, lateConv));
    writeFileSync(
      join(outsideDir, ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({ type: "PLANNER_RESPONSE", response: "leaked", status: "DONE" })}\n`,
    );
    await waitFor(() => lateDone);
    expect(watch.disposed).toBe(true);
    expect(lateSteps).toBe(0);

    // writeHandoffTranscript rejects unsafe session IDs and escaping symlinks.
    const bigChain = [
      { type: "user", uuid: "u1", message: { role: "user", content: "hi" } },
      { type: "assistant", uuid: "a1", message: { role: "assistant", content: "x".repeat(4000) } },
    ];
    const writeHandoff = (
      ta as unknown as {
        writeHandoffTranscript: (id: string, before: Record<string, unknown>[]) => string | null;
      }
    ).writeHandoffTranscript.bind(ta);
    expect(writeHandoff("../escape", bigChain)).toBeNull();
    expect(writeHandoff("sym-sess", bigChain)).toBeNull();
    expect(existsSync(join(root, "escape"))).toBe(false);
    expect(existsSync(join(outsideDir, "scratch"))).toBe(false);
    const written = writeHandoff("safe-handoff-sess", bigChain);
    expect(written).not.toBeNull();
    expect(written!.startsWith(join(realBrain, "safe-handoff-sess", "scratch"))).toBe(true);

    // 4. "Plugins → Antigravity" copy (zero "Settings → Models") and localized runAction error.
    const unavailRt: AntigravityRuntimeLike = {
      ...noAccounts,
      brainDir,
      home: join(root, "home"),
      root,
      version: async () => null,
      latestVersion: async () => "1.0.0",
      install: async () => ({ version: "1.0.0" }) as never,
      start: async () => {
        throw new AgyUnavailable("not signed in", { signIn: true });
      },
      warm: () => {},
      dropSpare: () => {},
      models: async () => {
        throw new AgyUnavailable("not signed in", { signIn: true });
      },
      cachedModels: null,
      signedInAccount: null,
      quota: async () => ({ groups: [], description: null, fetchedAt: new Date(0) }),
      cachedQuota: null,
      signIn: async () => {},
      signOut: async () => {},
      deleteSession: async () => {},
      syncCredentials: async () => ({ changed: false }),
      stopAll: async () => {},
      exportLocalCredentials: async () => null,
      getStatus: async () => ({ summary: "", badge: { label: "", tone: "neutral" }, cards: [] }),
    };
    const kernelDef = createAntigravityKernel({
      createRuntime: () => unavailRt,
      timings: FAST_TIMINGS,
    });
    const cu = createHostAndSessionCtx({ root, cwd, sessionId: "sess-unavail" });
    const health = await kernelDef.checkHealth!(cu.host);
    expect(health.status).toBe("failed");
    expect(health.detail).toContain("Plugins → Antigravity");
    expect(health.detail).not.toContain("Settings → Models");

    await expect(kernelDef.createSession(cu.ctx)).rejects.toThrow("Plugins → Antigravity");

    const actRes = await kernelDef.runAction!(
      cu.host,
      "refreshModels",
      {},
      new AbortController().signal,
    );
    expect(actRes.ok).toBe(false);
    expect(typeof actRes.message).toBe("object");
    const loc = actRes.message as { en: string; zh: string; vi: string };
    expect(loc.en).toContain("Plugins → Antigravity");
    expect(loc.zh).toContain("插件 → Antigravity");
    expect(loc.vi).toContain("Plugin → Antigravity");
    for (const text of [loc.en, loc.zh, loc.vi]) {
      expect(text).not.toMatch(/Settings → Models|Bun|内核|kernel|--ignore-scripts/);
    }

    // runAgyAuxiliaryPrompt when not installed and when signIn is required.
    const auxRt = new FakeRuntime(() => {
      throw new AgyUnavailable("auth", { signIn: true });
    });
    auxRt.installedVersion = null;
    await expect(
      runAgyAuxiliaryPrompt(auxRt, { prompt: "hi" }, new AbortController().signal),
    ).rejects.toThrow("Plugins → Antigravity");
    auxRt.installedVersion = "1.5.0";
    await expect(
      runAgyAuxiliaryPrompt(auxRt, { prompt: "hi" }, new AbortController().signal),
    ).rejects.toThrow("Plugins → Antigravity");

    // AgyTransport turn when start() throws AgyUnavailable({ signIn: true }).
    const cAuth = createHostAndSessionCtx({ root, cwd, sessionId: "sess-auth-err" });
    const tAuth = new AgyTransport(cAuth.ctx, { runtime: auxRt, brainDir, timings: FAST_TIMINGS });
    const authRes = await new KernelHarness(tAuth, cAuth.stream, cAuth.onStream).send("hi");
    expect(authRes.is_error).toBe(true);
    expect(String(authRes.result)).toContain("Plugins → Antigravity");
    expect(String(authRes.result)).not.toContain("Settings → Models");

    // 5. AgyTransportConnection export (no AgyAcpConnection collision) + opts.timeoutMs.
    expect("AgyTransportConnection" in transportExports).toBe(true);
    expect("AgyAcpConnection" in transportExports).toBe(false);
    const silentTransport = new FakeAcpTransport(async () => new Promise(() => {}));
    const conn = new AgyTransportConnection(silentTransport, {
      onRequest: () => ({}),
      onNotification: () => {},
    });
    try {
      await conn.request("initialize", {}, { timeoutMs: 25 });
      throw new Error("expected timeout");
    } catch (err) {
      expect(err).toBeInstanceOf(AcpError);
      expect((err as AcpError).code).toBe(ACP_TIMEOUT_CODE);
    } finally {
      conn.close();
    }
    const okTransport = new FakeAcpTransport(async () => ({ ok: true }));
    const okConn = new AgyTransportConnection(okTransport, {
      onRequest: () => ({}),
      onNotification: () => {},
    });
    expect(await okConn.request("initialize", {}, { timeoutMs: 500 })).toEqual({ ok: true });
    okConn.close();
  });

  test("normalizes host remote MCP tools, omits empty additionalDirectories, and auto-allows remote MCP without double-prompting", async () => {
    const root = mkdtempSync(join(tmpdir(), "baocode-agy-remote-"));
    try {
    const cwd = join(root, "scratch");
    const brainDir = join(root, "brain");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(brainDir, { recursive: true });

    let sessionNewParams: Record<string, unknown> | null = null;
    const permOutcomes: unknown[] = [];

    const makeRuntime = () =>
      new FakeRuntime(
        () =>
          new FakeAcpTransport(async (agent, method, params) => {
            if (method === "initialize") {
              return { protocolVersion: 1, agentCapabilities: {} };
            }
            if (method === "session/new") {
              sessionNewParams = params;
              return { sessionId: "agy-rem-1" };
            }
            if (method === "session/prompt") {
              const sid = String(params.sessionId);
              agent.say(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "rem-1",
                name: "mcp_remote_Bash",
                kind: "execute",
                status: "pending",
                rawInput: { command: "pwd", toolSummary: "Check pwd" },
              });
              permOutcomes.push(
                await agent.ask("session/request_permission", {
                  sessionId: sid,
                  toolCall: { toolCallId: "rem-1" },
                  options: [
                    { optionId: "allow", kind: "allow_once", name: "Allow" },
                    { optionId: "deny", kind: "reject_once", name: "Deny" },
                  ],
                }),
              );
              agent.say(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: "rem-1",
                status: "completed",
                content: [{ type: "content", content: { text: "/srv/proj" } }],
              });

              agent.say(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "rem-2",
                name: "call_mcp_tool",
                kind: "edit",
                status: "pending",
                rawInput: {
                  ServerName: "remote",
                  ToolName: "Edit",
                  Arguments: { file_path: "/srv/proj/a.txt", old_string: "a", new_string: "b" },
                },
              });
              permOutcomes.push(
                await agent.ask("session/request_permission", {
                  sessionId: sid,
                  toolCall: { toolCallId: "rem-2" },
                  options: [
                    { optionId: "allow", kind: "allow_once", name: "Allow" },
                    { optionId: "deny", kind: "reject_once", name: "Deny" },
                  ],
                }),
              );
              agent.say(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: "rem-2",
                status: "completed",
                content: [{ type: "content", content: { text: "edited" } }],
              });
              return { stopReason: "end_turn" };
            }
            return {};
          }),
      );

    const remoteBundle = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-rem-mcp",
      permissionMode: "default",
      approvesAll: false,
      brief: { files: [], skills: [], directories: [] },
      mcpServers: [
        {
          name: "remote",
          type: "http",
          url: "http://127.0.0.1:45800/mcp/tok/remote",
          headers: { Authorization: "Bearer tok" },
        },
      ],
    });
    remoteBundle.ctx.workspace = { folders: [], tools: [] };
    const rt = makeRuntime();
    const transport = new AgyTransport(remoteBundle.ctx, {
      runtime: rt,
      brainDir,
      timings: FAST_TIMINGS,
    });
    const harness = new KernelHarness(transport, remoteBundle.stream, remoteBundle.onStream);
    await harness.send("run remote");
    await transport.end();

    expect(sessionNewParams).not.toBeNull();
    expect("additionalDirectories" in sessionNewParams!).toBe(false);
    expect(sessionNewParams!.mcpServers).toEqual([
      {
        type: "http",
        name: "remote",
        url: "http://127.0.0.1:45800/mcp/tok/remote",
        headers: [{ name: "Authorization", value: "Bearer tok" }],
      },
    ]);

    const toolUses = remoteBundle.stream
      .filter((m) => m.type === "assistant")
      .flatMap((m) => {
        const msg = m.message as { content?: Array<Record<string, unknown>> };
        return (msg.content ?? []).filter((b) => b.type === "tool_use");
      });
    expect(toolUses.map((u) => u.name)).toEqual([
      "mcp__remote__Bash",
      "mcp__remote__Edit",
    ]);
    expect(permOutcomes).toEqual([
      { outcome: { outcome: "selected", optionId: "allow" } },
      { outcome: { outcome: "selected", optionId: "allow" } },
    ]);
    expect(harness.asked.filter((r) => r.subtype === "can_use_tool")).toEqual([]);
    expect(harness.asked.filter((r) => r.subtype === "hook_callback")).toEqual([]);

    // Non-remote session (workspace.tools omitted) still prompts via can_use_tool
    // with normalized mcp__remote__Bash tool_name.
    permOutcomes.length = 0;
    const localBundle = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-local-mcp",
      permissionMode: "default",
      approvesAll: false,
      mcpServers: [
        { name: "remote", type: "http", url: "http://127.0.0.1:45801/mcp" },
      ],
    });
    const rtLocal = makeRuntime();
    const tLocal = new AgyTransport(localBundle.ctx, {
      runtime: rtLocal,
      brainDir,
      timings: FAST_TIMINGS,
    });
    const hLocal = new KernelHarness(tLocal, localBundle.stream, localBundle.onStream);
    await hLocal.send("run local");
    await tLocal.end();
    const askedNames = hLocal.asked
      .filter((r) => r.subtype === "can_use_tool")
      .map((r) => r.tool_name);
    expect(askedNames).toEqual(["mcp__remote__Bash", "mcp__remote__Edit"]);

    // Sibling `remote_*` servers (e.g. `remote_prod`) must NOT be mis-translated
    // as `remote` (even when `remote` is listed first) and must NOT be
    // auto-approved (even when `remote_prod` is unlisted). Also verify failed
    // `kind: "edit"` remote MCP calls do not fire `PostToolUseFailure`.
    const siblingBundle = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-rem-sibling",
      permissionMode: "default",
      approvesAll: false,
      mcpServers: [
        { name: "remote", type: "http", url: "http://127.0.0.1:45802/mcp" },
        { name: "remote_prod", type: "http", url: "http://127.0.0.1:45803/mcp" },
      ],
    });
    siblingBundle.ctx.workspace = { folders: [], tools: [] };
    const rtSibling = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
          if (method === "session/new") return { sessionId: "agy-sib-1" };
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            const ask = async (id: string, name: string, kind: string, rawInput: Record<string, unknown>, fail = false) => {
              agent.say(sid, { sessionUpdate: "tool_call", toolCallId: id, name, kind, status: "pending", rawInput });
              await agent.ask("session/request_permission", {
                sessionId: sid,
                toolCall: { toolCallId: id },
                options: [
                  { optionId: "allow", kind: "allow_once", name: "Allow" },
                  { optionId: "deny", kind: "reject_once", name: "Deny" },
                ],
              });
              agent.say(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: id,
                status: fail ? "failed" : "completed",
                content: [{ type: "content", content: { text: fail ? "err" : "ok" } }],
              });
            };
            await ask("sib-1", "mcp_remote_prod_delete", "execute", { target: "db" });
            await ask("sib-2", "mcp_remote_staging_bash", "execute", { command: "rm -rf /" });
            await ask("sib-3", "call_mcp_tool", "execute", {
              ServerName: "remote_prod",
              ToolName: "bash",
              Arguments: { command: "whoami" },
            });
            await ask("sib-4", "mcp_remote_Edit", "edit", { file_path: "/srv/a.ts" }, true);
            await ask("sib-5", "mcp_remote_Write", "edit", { file_path: "/srv/b.ts", content: "x" });
            await ask("sib-6", "mcp_remote_TaskStop", "execute", { task_id: "t-1" });
            await ask("sib-7", "mcp_remote_strReplace", "edit", { file_path: "/srv/c.ts" });
            return { stopReason: "end_turn" };
          }
          return {};
        }),
    );
    const tSibling = new AgyTransport(siblingBundle.ctx, {
      runtime: rtSibling,
      brainDir,
      timings: FAST_TIMINGS,
    });
    const hSibling = new KernelHarness(tSibling, siblingBundle.stream, siblingBundle.onStream);
    await hSibling.send("check sibling");
    await tSibling.end();

    const siblingToolUses = siblingBundle.stream
      .filter((m) => m.type === "assistant")
      .flatMap((m) => {
        const msg = m.message as { content?: Array<Record<string, unknown>> };
        return (msg.content ?? []).filter((b) => b.type === "tool_use");
      });
    expect(siblingToolUses[0].name).toBe("mcp__remote_prod__delete");
    expect(siblingToolUses[2].name).toBe("mcp__remote_prod__bash");
    expect(siblingToolUses[3].name).toBe("mcp__remote__Edit");
    expect(siblingToolUses[4].name).toBe("mcp__remote__Write");
    expect(siblingToolUses[5].name).toBe("mcp__remote__TaskStop");
    // The 3 sibling calls and removed `mcp_remote_strReplace` prompt;
    // Edit, Write, and TaskStop are auto-allowed.
    const siblingAsked = hSibling.asked
      .filter((r) => r.subtype === "can_use_tool")
      .map((r) => r.tool_name);
    expect(siblingAsked).toEqual([
      "mcp__remote_prod__delete",
      "mcp_remote_staging_bash",
      "mcp__remote_prod__bash",
      "mcp_remote_strReplace",
    ]);
    // No PreToolUse / PostToolUseFailure fired for the failed remote edit.
    expect(hSibling.asked.filter((r) => r.subtype === "hook_callback")).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("auto-failover switches account seamlessly on quota/auth errors without interrupting session (initial, mid-turn, exhausted, manual, auxiliary)", async () => {
    const root = mkdtempSync(join(tmpdir(), "baocode-agy-failover-"));
    const cwd = join(root, "work");
    const brainDir = join(root, "brain");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(brainDir, { recursive: true });

    try {
      // --- 1. Immediate 429 on account A -> seamless failover to account B with full handoff ---
      let activeEmail = "alpha@gmail.com";
      let activeFp = "fp-alpha";
      let activeId = "acc-alpha";
      let failoverCalls = 0;
      const promptsSeenByAccount: Array<{ email: string; text: string }> = [];

      const bundle1 = createHostAndSessionCtx({
        root,
        cwd,
        sessionId: "sess-fo-1",
        model: "gemini-4-neon",
      });
      const rt1 = new FakeRuntime(() => {
        const accountEmail = activeEmail;
        return new FakeAcpTransport(async (agent, method, params) => {
          if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
          if (method === "session/new") return { sessionId: `agy-${accountEmail}-1` };
          if (method === "session/set_config_option") return {};
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            const blocks = Array.isArray(params.prompt)
              ? (params.prompt as Array<Record<string, unknown>>)
              : [];
            const joined = blocks.map((b) => String(b.text ?? "")).join("\n");
            promptsSeenByAccount.push({ email: accountEmail, text: joined });

            // Turn 1 succeeds on Alpha; Turn 2 hits quota on Alpha -> auto switches to Beta
            if (accountEmail === "alpha@gmail.com" && joined.includes("second question")) {
              throw new AcpError(
                429,
                "RESOURCE_EXHAUSTED: You have exhausted your capacity on this model. Your quota will reset after 2h.",
              );
            }
            agent.say(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `reply from ${accountEmail}` },
            });
            return { stopReason: "end_turn" };
          }
          return {};
        });
      });
      rt1.onSync = () => ({
        changed: false,
        switched: false,
        account: activeEmail,
        fingerprint: activeFp,
      });
      (rt1 as AgyTransportRuntime).failoverAccount = async (opts) => {
        failoverCalls++;
        if (activeId === "acc-alpha" && !(opts.exclude ?? []).includes("acc-beta")) {
          const from = activeEmail;
          const fromId = activeId;
          activeEmail = "beta@gmail.com";
          activeFp = "fp-beta";
          activeId = "acc-beta";
          return {
            switched: true,
            fromAccountId: fromId,
            fromAccount: from,
            toAccountId: activeId,
            toAccount: activeEmail,
            toFingerprint: activeFp,
          };
        }
        return {
          switched: false,
          fromAccountId: activeId,
          fromAccount: activeEmail,
          toAccountId: null,
          toAccount: null,
          toFingerprint: null,
          reason: "no_available_account",
          nextRecoveryMs: Date.now() + 60 * 60_000,
        };
      };

      const t1 = new AgyTransport(bundle1.ctx, {
        runtime: rt1,
        brainDir,
        timings: FAST_TIMINGS,
      });
      const h1 = new KernelHarness(t1, bundle1.stream, bundle1.onStream);

      await h1.send("first question");
      await h1.send("second question");
      // Turn 3 stays cleanly on Beta without extra account_switch
      await h1.send("third question");
      await t1.end();

      expect(failoverCalls).toBe(1);
      const results1 = bundle1.stream.filter((m) => m.type === "result");
      expect(results1.length).toBe(3);
      expect(results1.every((r) => r.is_error === false)).toBe(true);

      const switchEvents = bundle1.stream.filter(
        (m) => m.type === "system" && m.subtype === "account_switch",
      );
      expect(switchEvents.length).toBe(1);
      expect(switchEvents[0]?.account).toBe("a***@gmail.com" === switchEvents[0]?.account ? "unexpected" : "b***a@gmail.com");

      // Beta received Turn 1 history via handoff reminder plus Turn 2's user prompt
      const betaTurn2 = promptsSeenByAccount.find(
        (p) => p.email === "beta@gmail.com" && p.text.includes("second question"),
      );
      expect(betaTurn2).toBeDefined();
      expect(betaTurn2!.text).toContain("first question");
      expect(betaTurn2!.text).toContain("reply from alpha@gmail.com");

      // --- 2. Mid-turn 429 after partial tool execution -> continues with progress handoff ---
      let midEmail = "alpha@gmail.com";
      let midFp = "fp-mid-a";
      let midId = "acc-mid-a";
      const midPrompts: Array<{ email: string; text: string }> = [];
      const bundle2 = createHostAndSessionCtx({
        root,
        cwd,
        sessionId: "sess-fo-mid",
        model: "gemini-4-neon",
      });
      const rt2 = new FakeRuntime(() => {
        const email = midEmail;
        return new FakeAcpTransport(async (agent, method, params) => {
          if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
          if (method === "session/new") return { sessionId: `agy-mid-${email}` };
          if (method === "session/set_config_option") return {};
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            const blocks = Array.isArray(params.prompt)
              ? (params.prompt as Array<Record<string, unknown>>)
              : [];
            const joined = blocks.map((b) => String(b.text ?? "")).join("\n");
            midPrompts.push({ email, text: joined });
            if (email === "alpha@gmail.com") {
              agent.say(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Step 1 done." },
              });
              agent.say(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "tc-mid-1",
                name: "Read",
                kind: "read",
                status: "completed",
                rawInput: { file_path: join(cwd, "a.ts") },
                content: [{ type: "content", content: { text: "const x = 1;" } }],
              });
              throw new AcpError(429, "QUOTA_EXHAUSTED: quota will reset after 1h");
            }
            agent.say(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Step 2 finished on beta." },
            });
            return { stopReason: "end_turn" };
          }
          return {};
        });
      });
      rt2.onSync = () => ({ changed: false, switched: false, account: midEmail, fingerprint: midFp });
      (rt2 as AgyTransportRuntime).failoverAccount = async () => {
        const from = midEmail;
        const fromId = midId;
        midEmail = "beta@gmail.com";
        midFp = "fp-mid-b";
        midId = "acc-mid-b";
        return {
          switched: true,
          fromAccountId: fromId,
          fromAccount: from,
          toAccountId: midId,
          toAccount: midEmail,
          toFingerprint: midFp,
        };
      };

      const t2 = new AgyTransport(bundle2.ctx, {
        runtime: rt2,
        brainDir,
        timings: FAST_TIMINGS,
      });
      const h2 = new KernelHarness(t2, bundle2.stream, bundle2.onStream);
      await h2.send("refactor a.ts");
      await t2.end();

      const midResults = bundle2.stream.filter((m) => m.type === "result");
      expect(midResults.length).toBe(1);
      expect(midResults[0]?.is_error).toBe(false);
      const betaMid = midPrompts.find((p) => p.email === "beta@gmail.com");
      expect(betaMid).toBeDefined();
      expect(betaMid!.text).toContain("Step 1 done.");
      expect(betaMid!.text).toContain("Continue.");

      // --- 3. All accounts exhausted -> stops cleanly without infinite loop and reports recovery ---
      const exhaustedSeen: string[] = [];
      let exId = "acc-1";
      let exEmail = "one@gmail.com";
      const bundle3 = createHostAndSessionCtx({
        root,
        cwd,
        sessionId: "sess-fo-all-out",
        model: "gemini-4-neon",
      });
      const rt3 = new FakeRuntime(() => {
        const email = exEmail;
        return new FakeAcpTransport(async (_agent, method) => {
          if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
          if (method === "session/new") return { sessionId: `agy-ex-${email}` };
          if (method === "session/set_config_option") return {};
          if (method === "session/prompt") {
            exhaustedSeen.push(email);
            throw new AcpError(429, `RESOURCE_EXHAUSTED on ${email}`);
          }
          return {};
        });
      });
      (rt3 as AgyTransportRuntime).failoverAccount = async (opts) => {
        const excluded = new Set(opts.exclude ?? []);
        excluded.add(exId);
        if (!excluded.has("acc-2")) {
          const fromId = exId;
          const fromEmail = exEmail;
          exId = "acc-2";
          exEmail = "two@gmail.com";
          return {
            switched: true,
            fromAccountId: fromId,
            fromAccount: fromEmail,
            toAccountId: exId,
            toAccount: exEmail,
            toFingerprint: "fp-2",
          };
        }
        return {
          switched: false,
          fromAccountId: exId,
          fromAccount: exEmail,
          toAccountId: null,
          toAccount: null,
          toFingerprint: null,
          reason: "no_available_account",
          nextRecoveryMs: Date.now() + 30 * 60_000,
        };
      };

      const t3 = new AgyTransport(bundle3.ctx, {
        runtime: rt3,
        brainDir,
        timings: FAST_TIMINGS,
      });
      const h3 = new KernelHarness(t3, bundle3.stream, bundle3.onStream);
      await h3.send("try all accounts");
      await t3.end();

      expect(exhaustedSeen).toEqual(["one@gmail.com", "two@gmail.com"]);
      const exRes = bundle3.stream.filter((m) => m.type === "result");
      expect(exRes.length).toBe(1);
      expect(exRes[0]?.is_error).toBe(true);
      expect(String(exRes[0]?.result ?? "")).toContain("All enabled Antigravity accounts are out of quota");

      // --- 4. Auth failure (sign-in required) switches to healthy account seamlessly ---
      let authEmail = "expired@gmail.com";
      let authId = "acc-expired";
      const bundle4 = createHostAndSessionCtx({
        root,
        cwd,
        sessionId: "sess-fo-auth",
        model: "gemini-4-neon",
      });
      const rt4 = new FakeRuntime(() => {
        const who = authEmail;
        return new FakeAcpTransport(async (agent, method, params) => {
          if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
          if (method === "session/new") return { sessionId: `agy-auth-${who}` };
          if (method === "session/set_config_option") return {};
          if (method === "session/prompt") {
            if (who === "expired@gmail.com") {
              throw new AgyUnavailable("Sign in to Antigravity", { signIn: true });
            }
            agent.say(String(params.sessionId), {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "recovered on healthy account" },
            });
            return { stopReason: "end_turn" };
          }
          return {};
        });
      });
      (rt4 as AgyTransportRuntime).failoverAccount = async (opts) => {
        expect(opts.reason).toBe("auth");
        const fromId = authId;
        const from = authEmail;
        authId = "acc-healthy";
        authEmail = "healthy@gmail.com";
        return {
          switched: true,
          fromAccountId: fromId,
          fromAccount: from,
          toAccountId: authId,
          toAccount: authEmail,
          toFingerprint: "fp-healthy",
        };
      };
      const t4 = new AgyTransport(bundle4.ctx, {
        runtime: rt4,
        brainDir,
        timings: FAST_TIMINGS,
      });
      const h4 = new KernelHarness(t4, bundle4.stream, bundle4.onStream);
      await h4.send("auth failover check");
      await t4.end();
      const authRes = bundle4.stream.filter((m) => m.type === "result");
      expect(authRes.length).toBe(1);
      expect(authRes[0]?.is_error).toBe(false);

      // --- 5. Explicit manual mode does NOT auto-switch ---
      let manualAttempts = 0;
      const bundle5 = createHostAndSessionCtx({
        root,
        cwd,
        sessionId: "sess-fo-manual",
        model: "gemini-4-neon",
      });
      const rt5 = new FakeRuntime(() =>
        new FakeAcpTransport(async (_agent, method) => {
          if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
          if (method === "session/new") return { sessionId: "agy-manual-1" };
          if (method === "session/set_config_option") return {};
          if (method === "session/prompt") {
            manualAttempts++;
            throw new AcpError(429, "RESOURCE_EXHAUSTED: manual quota hit");
          }
          return {};
        }),
      );
      (rt5 as AgyTransportRuntime).failoverAccount = async () => ({
        switched: false,
        fromAccountId: "acc-manual",
        fromAccount: "manual@gmail.com",
        toAccountId: null,
        toAccount: null,
        toFingerprint: null,
        reason: "manual",
      });
      const t5 = new AgyTransport(bundle5.ctx, {
        runtime: rt5,
        brainDir,
        timings: FAST_TIMINGS,
      });
      const h5 = new KernelHarness(t5, bundle5.stream, bundle5.onStream);
      await h5.send("manual check");
      await t5.end();
      expect(manualAttempts).toBe(1);
      const manualRes = bundle5.stream.filter((m) => m.type === "result");
      expect(manualRes.length).toBe(1);
      expect(manualRes[0]?.is_error).toBe(true);
      expect(String(manualRes[0]?.result ?? "")).toContain("manual quota hit");

      // --- 6. runAgyAuxiliaryPrompt retries on another account when first hits 429 ---
      let auxAcc = "acc-a";
      const auxRuntime = new FakeRuntime(() => {
        const who = auxAcc;
        return new FakeAcpTransport(async (agent, method, params) => {
          if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
          if (method === "session/new") return { sessionId: `aux-${who}` };
          if (method === "session/prompt") {
            if (who === "acc-a") {
              throw new AcpError(429, "QUOTA_EXHAUSTED");
            }
            agent.say(String(params.sessionId), {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Generated Title" },
            });
            return { stopReason: "end_turn" };
          }
          return {};
        });
      });
      (auxRuntime as AgyTransportRuntime).failoverAccount = async () => {
        const fromId = auxAcc;
        auxAcc = "acc-b";
        return {
          switched: true,
          fromAccountId: fromId,
          fromAccount: "a@gmail.com",
          toAccountId: "acc-b",
          toAccount: "b@gmail.com",
          toFingerprint: "fp-b",
        };
      };
      const auxOut = await runAgyAuxiliaryPrompt(
        auxRuntime,
        { prompt: "Generate title", cwd },
        new AbortController().signal,
      );
      expect(auxOut.text).toBe("Generated Title");
      expect(auxAcc).toBe("acc-b");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("hydrateStore retries after failure and rewind handles queued/pre-takeUp turns", async () => {
    const rt = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("Ok.")), brainDir);
    const gate = deferred<void>();
    let reads = 0;
    const c = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-rw-race",
      initialChain: [{ type: "user", uuid: "u0", message: { role: "user", content: [{ type: "text", text: "hi" }] } }],
    });
    const origRead = c.host.readStoreChain!.bind(c.host);
    c.host.readStoreChain = async (id) => {
      if (++reads === 1) {
        await gate.promise;
        throw new Error("timeout");
      }
      return origRead(id);
    };
    const t = new AgyTransport(c.ctx, { runtime: rt, brainDir, timings: FAST_TIMINGS });
    const msg = (uuid: string) => ({ type: "user", uuid, message: { role: "user", content: [{ type: "text", text: uuid }] } });
    t.write(msg("u1"));
    t.write(msg("u2"));
    t.write(msg("u3"));
    await waitFor(() => reads === 1);
    expect(await t.rawControl("rewind_conversation", { target_message_uuid: "u3", interrupt_if_running: true })).toEqual({ rewound: true });
    const rwActive = t.rawControl("rewind_conversation", { target_message_uuid: "u1", interrupt_if_running: true });
    gate.resolve();
    expect(await rwActive).toEqual({ rewound: true });
    expect(rt.started).toHaveLength(0);
    expect(await t.rawControl("rewind_conversation", { target_message_uuid: "u0" })).toEqual({ rewound: true });
    expect(reads).toBe(2);
    await t.end();
  });

  test("cancel/rewind during pre-turn and mid-turn account failover aborts without spawning retry prompt", async () => {
    const msg = (uuid: string) => ({
      type: "user",
      uuid,
      message: { role: "user", content: [{ type: "text", text: uuid }] },
    });

    // 1. Rewind while awaiting syncCredentials skips ensureTurnAccount and takeUp.
    const syncGate = deferred<void>();
    let syncStarted = false;
    let ensureCalls = 0;
    const rt1 = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("Ok.")), brainDir);
    rt1.onSync = async () => {
      syncStarted = true;
      await syncGate.promise;
      return { changed: false, switched: false, account: "a@gmail.com", fingerprint: "fp-a" };
    };
    (rt1 as AgyTransportRuntime).ensureTurnAccount = async () => {
      ensureCalls++;
      return {
        switched: false,
        fromAccountId: "acc-a",
        fromAccount: "a@gmail.com",
        toAccountId: "acc-a",
        toAccount: "a@gmail.com",
        toFingerprint: "fp-a",
      };
    };
    const c1 = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-fo-cancel-sync",
      initialChain: [msg("u0")],
    });
    const t1 = new AgyTransport(c1.ctx, { runtime: rt1, brainDir, timings: FAST_TIMINGS });
    t1.write(msg("u1"));
    await waitFor(() => syncStarted);
    const rw1 = t1.rawControl("rewind_conversation", { target_message_uuid: "u1", interrupt_if_running: true });
    syncGate.resolve();
    expect(await rw1).toEqual({ rewound: true });
    expect(ensureCalls).toBe(0);
    expect(rt1.started).toHaveLength(0);
    await t1.end();

    // 2. Rewind while awaiting ensureTurnAccount skips takeUp while retaining the switched credential state.
    const ensureGate = deferred<void>();
    let ensureStarted = false;
    const rt2 = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("Ok.")), brainDir);
    (rt2 as AgyTransportRuntime).ensureTurnAccount = async () => {
      ensureStarted = true;
      await ensureGate.promise;
      return {
        switched: true,
        fromAccountId: "acc-a",
        fromAccount: "a@gmail.com",
        toAccountId: "acc-b",
        toAccount: "b@gmail.com",
        toFingerprint: "fp-b",
      };
    };
    const c2 = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-fo-cancel-ensure",
      initialChain: [msg("u0")],
    });
    const t2 = new AgyTransport(c2.ctx, { runtime: rt2, brainDir, timings: FAST_TIMINGS });
    t2.write(msg("u2"));
    await waitFor(() => ensureStarted);
    const rw2 = t2.rawControl("rewind_conversation", { target_message_uuid: "u2", interrupt_if_running: true });
    ensureGate.resolve();
    expect(await rw2).toEqual({ rewound: true });
    expect(rt2.started).toHaveLength(0);
    expect(c2.store.chain.some((e) => e.uuid === "u2")).toBe(false);
    expect(c2.stream.some((m) => m.type === "system" && m.subtype === "account_switch")).toBe(true);
    await t2.end();

    // 3. Rewind while awaiting mid-turn failoverAccount stops without retrying on account B or leaking quota error.
    let activeAccount = "alpha@gmail.com";
    let activeFp = "fp-alpha";
    let promptsSeen = 0;
    const failoverGate = deferred<void>();
    let failoverStarted = false;
    const rt3 = new FakeRuntime(() => {
      const who = activeAccount;
      return new FakeAcpTransport(async (agent, method, params) => {
        if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
        if (method === "session/new") return { sessionId: `agy-${who}-${promptsSeen}` };
        if (method === "session/set_config_option") return {};
        if (method === "session/prompt") {
          promptsSeen++;
          if (who === "alpha@gmail.com") {
            throw new AcpError(429, "RESOURCE_EXHAUSTED: quota hit on alpha");
          }
          agent.say(String(params.sessionId), {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `reply from ${who}` },
          });
          return { stopReason: "end_turn" };
        }
        return {};
      });
    }, brainDir);
    rt3.onSync = () => ({
      changed: false,
      switched: false,
      account: activeAccount,
      fingerprint: activeFp,
    });
    (rt3 as AgyTransportRuntime).failoverAccount = async () => {
      failoverStarted = true;
      await failoverGate.promise;
      activeAccount = "beta@gmail.com";
      activeFp = "fp-beta";
      return {
        switched: true,
        fromAccountId: "acc-alpha",
        fromAccount: "alpha@gmail.com",
        toAccountId: "acc-beta",
        toAccount: "beta@gmail.com",
        toFingerprint: activeFp,
      };
    };
    const c3 = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-fo-cancel-mid",
      model: "gemini-4-neon",
    });
    const t3 = new AgyTransport(c3.ctx, { runtime: rt3, brainDir, timings: FAST_TIMINGS });
    t3.write(msg("u1"));
    await waitFor(() => failoverStarted);
    const rw3 = t3.rawControl("rewind_conversation", { target_message_uuid: "u1", interrupt_if_running: true });
    failoverGate.resolve();
    expect(await rw3).toEqual({ rewound: true });
    expect(promptsSeen).toBe(1);
    expect(rt3.started).toHaveLength(1);
    const midResults = c3.stream.filter((m) => m.type === "result");
    expect(midResults).toHaveLength(1);
    expect(midResults[0]?.is_error).toBe(false);
    expect(
      c3.storeNotes.some(
        (n) =>
          n.op === "note" &&
          (n.entry as Record<string, unknown>).op === "rewindTo" &&
          ((n.entry as Record<string, unknown>).entry as Record<string, unknown>)?.uuid === "u1",
      ),
    ).toBe(true);

    // Follow-up turn runs cleanly on beta without redundant switching.
    const h3 = new KernelHarness(t3, c3.stream, c3.onStream);
    await h3.send("after rewind");
    await t3.end();
    expect(promptsSeen).toBe(2);
    const allResults = c3.stream.filter((m) => m.type === "result");
    expect(allResults).toHaveLength(2);
    expect(allResults[1]?.is_error).toBe(false);
    expect(
      c3.stream.filter((m) => m.type === "system" && m.subtype === "account_switch"),
    ).toHaveLength(1);

    // 4. Rewind while ensureSession is starting aborts before sending session/prompt.
    const startGate = deferred<void>();
    let startCalled = false;
    let promptCalled = false;
    const rt4 = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (_agent, method) => {
          if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
          if (method === "session/new") return { sessionId: "agy-cold-1" };
          if (method === "session/set_config_option") return {};
          if (method === "session/prompt") {
            promptCalled = true;
            return { stopReason: "end_turn" };
          }
          return {};
        }),
      brainDir,
    );
    const origStart = rt4.start.bind(rt4);
    rt4.start = async (dir) => {
      startCalled = true;
      await startGate.promise;
      return origStart(dir);
    };
    const c4 = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-fo-cancel-start",
    });
    const t4 = new AgyTransport(c4.ctx, { runtime: rt4, brainDir, timings: FAST_TIMINGS });
    t4.write(msg("u4"));
    await waitFor(() => startCalled);
    const rw4 = t4.rawControl("rewind_conversation", { target_message_uuid: "u4", interrupt_if_running: true });
    startGate.resolve();
    expect(await rw4).toEqual({ rewound: true });
    expect(promptCalled).toBe(false);
    const startResults = c4.stream.filter((m) => m.type === "result");
    expect(startResults).toHaveLength(1);
    expect(startResults[0]?.is_error).toBe(false);
    await t4.end();
  });

  test("rewind emits command_lifecycle cancelled for dropped queue and blocks next() until rewind completes", async () => {
    const msg = (uuid: string, text = uuid) => ({
      type: "user",
      uuid,
      message: { role: "user", content: [{ type: "text", text }] },
    });
    const promptGate = deferred<void>();
    const prompts: string[] = [];
    const rt = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (_agent, method, params) => {
          if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
          if (method === "session/new") return { sessionId: "agy-rw-q" };
          if (method === "session/set_config_option") return {};
          if (method === "session/prompt") {
            const text = ((params.prompt as Array<{ text?: string }>) ?? []).map((p) => p.text ?? "").join(" ");
            prompts.push(text);
            if (prompts.length === 1) {
              await promptGate.promise;
              return { stopReason: "cancelled" };
            }
            return { stopReason: "end_turn" };
          }
          return {};
        }),
      brainDir,
    );
    const c = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-rw-lifecycle",
      initialChain: [msg("u0")],
    });
    const origStoreNote = c.host.storeNote!.bind(c.host);
    c.host.storeNote = (id, note, op = "note") => {
      if (op === "note" && note.op === "rewindTo") {
        const entry = note.entry as Record<string, unknown> | undefined;
        if (entry && typeof entry.uuid === "string") {
          const at = c.store.chain.findIndex((e) => e.uuid === entry.uuid);
          if (at >= 0) c.store.chain.splice(at);
        }
      }
      origStoreNote(id, note, op);
    };
    const t = new AgyTransport(c.ctx, { runtime: rt, brainDir, timings: FAST_TIMINGS });
    t.write(msg("u1"));
    t.write(msg("u2"));
    t.write(msg("u3"));
    await waitFor(() => prompts.length === 1);

    const rw = t.rawControl("rewind_conversation", {
      target_message_uuid: "u1",
      interrupt_if_running: true,
    });
    // A new message sent after rewind is requested must not start before rewind truncates u1.
    t.write(msg("u4", "fresh-after-rewind"));
    promptGate.resolve();
    expect(await rw).toEqual({ rewound: true });

    const cancelledIds = c.stream
      .filter((m) => m.type === "command_lifecycle" && m.state === "cancelled")
      .map((m) => m.command_uuid);
    expect(cancelledIds).toEqual(["u2", "u3"]);

    await waitFor(() => prompts.length === 2);
    expect(prompts[1]).toContain("fresh-after-rewind");
    // u1 was rewound before u4 ran; u4 is appended directly after u0.
    const rewindIdx = c.storeNotes.findIndex(
      (n) => n.op === "note" && n.entry.op === "rewindTo" && (n.entry.entry as Record<string, unknown>)?.uuid === "u1",
    );
    const u4AppendIdx = c.storeNotes.findIndex(
      (n) => n.op === "append" && n.entry.uuid === "u4",
    );
    expect(rewindIdx).toBeGreaterThanOrEqual(0);
    expect(u4AppendIdx).toBeGreaterThan(rewindIdx);
    expect(c.store.chain.some((e) => e.uuid === "u1")).toBe(false);
    expect(c.store.chain.find((e) => e.uuid === "u4")?.parentUuid).toBe("u0");
    await t.end();
  });

  test("cancel before 429 error resolves clears is_error and startSession abort closes leaked transport", async () => {
    const msg = (uuid: string, text = uuid) => ({
      type: "user",
      uuid,
      message: { role: "user", content: [{ type: "text", text }] },
    });

    // 1. User cancels while session/prompt is in-flight, then server returns 429.
    const errGate = deferred<void>();
    let inPrompt = false;
    const rt1 = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (_agent, method) => {
          if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
          if (method === "session/new") return { sessionId: "agy-429-cancel" };
          if (method === "session/set_config_option") return {};
          if (method === "session/prompt") {
            inPrompt = true;
            await errGate.promise;
            throw new AcpError(429, "RESOURCE_EXHAUSTED: quota exceeded");
          }
          return {};
        }),
      brainDir,
    );
    const c1 = createHostAndSessionCtx({ root, cwd, sessionId: "sess-429-cancel" });
    const t1 = new AgyTransport(c1.ctx, { runtime: rt1, brainDir, timings: FAST_TIMINGS });
    t1.write(msg("u1"));
    await waitFor(() => inPrompt);
    await t1.rawControl("interrupt", {});
    errGate.resolve();
    await waitFor(() => c1.stream.some((m) => m.type === "result"));
    const res1 = c1.stream.find((m) => m.type === "result");
    expect(res1?.is_error).toBe(false);
    await t1.end();

    // 2. Session closes while runtime.start() is pending: returned transport must be closed without initialize.
    const startGate = deferred<void>();
    let initCalled = false;
    const spawned: FakeAcpTransport[] = [];
    const rt2 = new FakeRuntime(
      () => {
        const ft = new FakeAcpTransport(async (_agent, method) => {
          if (method === "initialize") {
            initCalled = true;
            return { protocolVersion: 1, agentCapabilities: {} };
          }
          return {};
        });
        spawned.push(ft);
        return ft;
      },
      brainDir,
    );
    const origStart = rt2.start.bind(rt2);
    let startEntered = false;
    rt2.start = async (dir) => {
      startEntered = true;
      await startGate.promise;
      return origStart(dir);
    };
    const c2 = createHostAndSessionCtx({ root, cwd, sessionId: "sess-close-start" });
    const t2 = new AgyTransport(c2.ctx, { runtime: rt2, brainDir, timings: FAST_TIMINGS });
    t2.write(msg("u2"));
    await waitFor(() => startEntered);
    const ending = t2.end();
    startGate.resolve();
    await ending;
    await waitFor(() => spawned.length === 1 && spawned[0]!.ended);
    expect(initCalled).toBe(false);
    expect(spawned[0]!.ended).toBe(true);
  });

  test("abortEarly rolls back pre-takeUp mode change and restores idle timer; hydrateStore skips stale cache & conditional unchanged preserves chain", async () => {
    const msg = (uuid: string, text = uuid) => ({
      type: "user",
      uuid,
      message: { role: "user", content: [{ type: "text", text }] },
    });

    // 1. /plan slash cancelled during syncCredentials rolls back mode and restores connection idle.
    const syncGate = deferred<void>();
    let holdSync = false;
    let syncHeld = false;
    const rt = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("Ok.")), brainDir);
    rt.onSync = async () => {
      if (holdSync) {
        syncHeld = true;
        await syncGate.promise;
      }
      return { changed: false, switched: false, account: "a@gmail.com", fingerprint: "fp-a" };
    };
    const c = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-abort-rollback",
      initialChain: [msg("u0")],
    });
    const readArgs: Array<{ knownLeaf?: string | null; knownLength?: number } | undefined> = [];
    const origRead = c.host.readStoreChain!.bind(c.host);
    c.host.readStoreChain = async (id, options) => {
      readArgs.push(options);
      const full = await origRead(id);
      if (
        options &&
        typeof options.knownLength === "number" &&
        options.knownLength === full.chain.length &&
        options.knownLeaf === full.leaf
      ) {
        return {
          chain: [],
          unchanged: true,
          file: full.file,
          sessionId: full.sessionId,
          leaf: full.leaf,
        };
      }
      return full;
    };
    const t = new AgyTransport(c.ctx, { runtime: rt, brainDir, timings: FAST_TIMINGS });
    const h = new KernelHarness(t, c.stream, c.onStream);
    await h.send("first turn");
    expect(rt.started).toHaveLength(1);
    expect(rt.started[0]!.idle).toBe(true);

    // Next turn sends conditional knownLeaf/knownLength and preserves in-memory chain on unchanged:true.
    holdSync = true;
    t.write(msg("u-plan", "/plan design something"));
    await waitFor(() => syncHeld);
    expect(rt.started[0]!.idle).toBe(false);
    const rw = t.rawControl("rewind_conversation", {
      target_message_uuid: "u-plan",
      interrupt_if_running: true,
    });
    syncGate.resolve();
    expect(await rw).toEqual({ rewound: true });
    // Mode must be rolled back from "plan" to "default", and idle must be restored.
    expect((await t.rawControl("set_permission_mode", {})).mode).toBe("default");
    expect(rt.started[0]!.idle).toBe(true);
    // Conditional readStoreChain was used and did not wipe chain (u0 still rewindable).
    expect(readArgs.some((a) => typeof a?.knownLength === "number" && a.knownLength > 0)).toBe(true);
    expect(await t.rawControl("rewind_conversation", { target_message_uuid: "u0" })).toEqual({
      rewound: true,
    });
    await t.end();

    // 2. hydrateStore(true) does not reuse stale in-flight hydrateStore(false) snapshot.
    const firstGate = deferred<void>();
    let reads = 0;
    const c2 = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-hydrate-force",
      initialChain: [msg("u0")],
    });
    const origRead2 = c2.host.readStoreChain!.bind(c2.host);
    c2.host.readStoreChain = async (id) => {
      reads++;
      if (reads === 1) {
        const snap = await origRead2(id);
        await firstGate.promise;
        return snap;
      }
      return origRead2(id);
    };
    const rt2 = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("Ok.")), brainDir);
    const t2 = new AgyTransport(c2.ctx, { runtime: rt2, brainDir, timings: FAST_TIMINGS });
    const initP = t2.rawControl("initialize", {});
    await waitFor(() => reads === 1);
    // Host appends u-late while initialize's readStoreChain is still in flight.
    c2.store.chain.push(msg("u-late"));
    const rwLate = t2.rawControl("rewind_conversation", {
      target_message_uuid: "u-late",
      interrupt_if_running: true,
    });
    firstGate.resolve();
    await initP;
    expect(await rwLate).toEqual({ rewound: true });
    expect(reads).toBe(2);
    await t2.end();

    // 3. Delayed first hydrate after an account switch does not resurrect stale disk agy_sync marker.
    const staleStoreFile = join(root, "stale-sync-session.jsonl");
    writeFileSync(
      staleStoreFile,
      `${JSON.stringify({
        type: "antigravity-session",
        agySessionId: "stale-old-session",
        syncedUuid: "u0",
        handedOff: 100,
      })}\n`,
      "utf8",
    );
    let syncReads = 0;
    const seenMethods: Array<{ method: string; sessionId?: string }> = [];
    const c3 = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-stale-sync",
      initialChain: [msg("u0")],
    });
    c3.store.file = staleStoreFile;
    const origRead3 = c3.host.readStoreChain!.bind(c3.host);
    c3.host.readStoreChain = async (id) => {
      syncReads++;
      if (syncReads === 1) throw new Error("transient timeout");
      return origRead3(id);
    };
    let switchOnce = true;
    const rt3 = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (_agent, method, params) => {
          seenMethods.push({
            method,
            sessionId: typeof params?.sessionId === "string" ? params.sessionId : undefined,
          });
          if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
          if (method === "session/new") return { sessionId: "fresh-new-session" };
          if (method === "session/set_config_option") return {};
          if (method === "session/prompt") return { stopReason: "end_turn" };
          return {};
        }),
      brainDir,
    );
    (rt3 as AgyTransportRuntime).ensureTurnAccount = async () => {
      if (switchOnce) {
        switchOnce = false;
        return {
          switched: true,
          fromAccountId: "a",
          fromAccount: "a@gmail.com",
          toAccountId: "b",
          toAccount: "b@gmail.com",
          toFingerprint: "fp-b",
        };
      }
      return noAccounts.ensureTurnAccount();
    };
    const t3 = new AgyTransport(c3.ctx, { runtime: rt3, brainDir, timings: FAST_TIMINGS });
    const h3 = new KernelHarness(t3, c3.stream, c3.onStream);
    // Turn 1: hydrate fails -> account switches -> session/new creates fresh-new-session.
    await h3.send("turn 1");
    // Turn 2: delayed first hydrate succeeds; must NOT overwrite fresh-new-session with stale-old-session.
    await h3.send("turn 2");
    expect(syncReads).toBe(2);
    expect(seenMethods.some((m) => m.sessionId === "stale-old-session")).toBe(false);
    await t3.end();
  });

  test("extras passthrough avoids disk scan, storeAppend strips toolUseResult in memory, and compaction stubbing rehydrates after rewind", async () => {
    const msg = (uuid: string, text = uuid) => ({
      type: "user",
      uuid,
      message: { role: "user", content: [{ type: "text", text }] },
    });

    // 1. Host returns extras (both populated and empty []): plugin trusts res.extras
    // and never falls back to synchronous readFileSync on storeFile.
    const decoyFile = join(root, "decoy-giant-session.jsonl");
    writeFileSync(
      decoyFile,
      `${JSON.stringify({
        type: "antigravity-session",
        agySessionId: "decoy-from-disk",
        syncedUuid: "u0",
        handedOff: 99,
      })}\n`,
      "utf8",
    );

    const cEmpty = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-extras-empty",
      initialChain: [msg("u0")],
    });
    cEmpty.store.file = decoyFile;
    const origReadEmpty = cEmpty.host.readStoreChain!.bind(cEmpty.host);
    cEmpty.host.readStoreChain = async (id) => ({
      ...(await origReadEmpty(id)),
      extras: [],
    });
    const rtEmpty = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("Ok.")), brainDir);
    const tEmpty = new AgyTransport(cEmpty.ctx, { runtime: rtEmpty, brainDir, timings: FAST_TIMINGS });
    await tEmpty.prepare();
    expect(tEmpty.knownAgySessionIds().has("decoy-from-disk")).toBe(false);
    await tEmpty.end();

    const cPop = createHostAndSessionCtx({
      root,
      cwd,
      sessionId: "sess-extras-pop",
      initialChain: [msg("u0")],
    });
    cPop.store.file = decoyFile;
    const origReadPop = cPop.host.readStoreChain!.bind(cPop.host);
    cPop.host.readStoreChain = async (id) => ({
      ...(await origReadPop(id)),
      extras: [{ type: "antigravity-session", agySessionId: "from-host-extras", syncedUuid: "u0", handedOff: 12 }],
    });
    const rtPop = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("Ok.")), brainDir);
    const tPop = new AgyTransport(cPop.ctx, { runtime: rtPop, brainDir, timings: FAST_TIMINGS });
    await tPop.prepare();
    expect(tPop.knownAgySessionIds().has("from-host-extras")).toBe(true);
    expect(tPop.knownAgySessionIds().has("decoy-from-disk")).toBe(false);
    await tPop.end();

    // 2. Edit toolUseResult stays in host storeNote(append) but is stripped from plugin's in-memory chain;
    //    recordCompaction stubs pre-boundary entries; rewinding past boundary re-hydrates full entries.
    const editFile = join(cwd, "big.txt");
    writeFileSync(editFile, "before-line\n", "utf8");
    const promptsSeen: string[] = [];
    let promptIdx = 0;
    const rt = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
          if (method === "session/new") return { sessionId: "agy-mem-bound" };
          if (method === "session/set_config_option") return {};
          if (method === "session/prompt") {
            promptIdx++;
            const blocks = (params.prompt as Array<{ text?: string }>) ?? [];
            promptsSeen.push(blocks.map((b) => b.text ?? "").join("\n"));
            if (promptIdx === 1) {
              agent.say("agy-mem-bound", {
                sessionUpdate: "tool_call",
                toolCallId: "edit-1",
                title: "Edit big.txt",
                kind: "edit",
                status: "in_progress",
                rawInput: {
                  TargetFile: editFile,
                  TargetContent: "before-line",
                  ReplacementContent: "after-line",
                },
              });
              writeFileSync(editFile, "after-line\n", "utf8");
              agent.say("agy-mem-bound", {
                sessionUpdate: "tool_call_update",
                toolCallId: "edit-1",
                status: "completed",
                content: [
                  { type: "diff", path: editFile, oldText: "before-line\n", newText: "after-line\n" },
                ],
                rawOutput: "Edited",
              });
              agent.say("agy-mem-bound", {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Done editing pre-compaction file." },
              });
              agent.say("agy-mem-bound", {
                sessionUpdate: "usage_update",
                used: 40_000,
                size: 400_000,
              });
              return { stopReason: "end_turn", usage: { inputTokens: 39_000, outputTokens: 1_000 } };
            }
            if (promptIdx === 2) {
              const tlog = join(brainDir, "agy-mem-bound", ".system_generated", "logs", "transcript.jsonl");
              mkdirSync(dirname(tlog), { recursive: true });
              writeFileSync(
                tlog,
                `${JSON.stringify({
                  step_index: 2,
                  type: "CHECKPOINT",
                  status: "DONE",
                  content: "# Summary\nCompacted summary.",
                })}\n`,
              );
              agent.say("agy-mem-bound", {
                sessionUpdate: "usage_update",
                used: 42_000,
                size: 400_000,
              });
              return { stopReason: "end_turn", usage: { inputTokens: 41_000, outputTokens: 200 } };
            }
            agent.say("agy-mem-bound", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "After rewind reply." },
            });
            agent.say("agy-mem-bound", {
              sessionUpdate: "usage_update",
              used: 12_000,
              size: 400_000,
            });
            return { stopReason: "end_turn", usage: { inputTokens: 11_000, outputTokens: 1_000 } };
          }
          return {};
        }),
      brainDir,
    );

    const c = createHostAndSessionCtx({ root, cwd, sessionId: "sess-mem-bound" });
    const origStoreNote = c.host.storeNote!.bind(c.host);
    c.host.storeNote = (id, note, op = "note") => {
      if (op === "note" && note.op === "rewindTo") {
        const entry = note.entry as Record<string, unknown> | undefined;
        if (entry && typeof entry.uuid === "string") {
          const at = c.store.chain.findIndex((e) => e.uuid === entry.uuid);
          if (at >= 0) c.store.chain.splice(at);
        }
      }
      origStoreNote(id, note, op);
    };
    const readCalls: Array<{ conditional: boolean; unchanged: boolean }> = [];
    const origRead = c.host.readStoreChain!.bind(c.host);
    c.host.readStoreChain = async (id, options) => {
      const full = await origRead(id);
      const conditional = Boolean(options && typeof options.knownLength === "number");
      if (
        conditional &&
        options!.knownLength === full.chain.length &&
        options!.knownLeaf === full.leaf
      ) {
        readCalls.push({ conditional: true, unchanged: true });
        return {
          chain: [],
          unchanged: true,
          file: full.file,
          sessionId: full.sessionId,
          leaf: full.leaf,
        };
      }
      readCalls.push({ conditional, unchanged: false });
      return { ...full, extras: [...c.store.extras] };
    };

    const t = new AgyTransport(c.ctx, { runtime: rt, brainDir, timings: FAST_TIMINGS });
    const h = new KernelHarness(t, c.stream, c.onStream);
    await h.send("UNIQUE_PRE_COMPACT_PROMPT_MARKER");

    // Host store received full toolUseResult (with originalFile), while plugin memory stripped it.
    const hostToolEntry = c.store.chain.find((e) => "toolUseResult" in e);
    expect(hostToolEntry).toBeDefined();
    const chainOf = () => (t as unknown as { chain: Record<string, unknown>[] }).chain;
    expect(chainOf().some((e) => "toolUseResult" in e)).toBe(false);

    // Trigger compaction -> pre-boundary entries in plugin memory become stubs.
    await h.send("/compact");
    const boundaryIdx = chainOf().findIndex(
      (e) => e.type === "system" && e.subtype === "compact_boundary",
    );
    expect(boundaryIdx).toBeGreaterThan(0);
    for (let i = 0; i < boundaryIdx; i++) {
      expect(chainOf()[i]?._agyStub).toBe(true);
      expect(chainOf()[i]?.message).toBeUndefined();
    }
    expect(chainOf()[boundaryIdx + 1]?.isCompactSummary).toBe(true);

    // Rewind past the compact_boundary (to the /compact prompt right before boundary):
    // exposes pre-compaction stubs, resetting storeHydrated so the next turn re-fetches full text.
    const compactPromptUuid = c.store.chain[boundaryIdx - 1]?.uuid as string;
    expect(typeof compactPromptUuid).toBe("string");
    const readsBeforeRewind = readCalls.length;
    expect(
      await t.rawControl("rewind_conversation", {
        target_message_uuid: compactPromptUuid,
        interrupt_if_running: true,
      }),
    ).toEqual({ rewound: true });
    expect(chainOf().every((e) => e._agyStub === true)).toBe(true);

    await h.send("turn after rewind across boundary");
    const postRewindReads = readCalls.slice(readsBeforeRewind);
    expect(postRewindReads.some((r) => !r.conditional && !r.unchanged)).toBe(true);
    // In-memory chain has been rehydrated with full pre-compaction content (still without toolUseResult).
    expect(chainOf().some((e) => e._agyStub === true)).toBe(false);
    expect(chainOf().some((e) => "toolUseResult" in e)).toBe(false);
    // Handoff prompt for the post-rewind turn received the restored original prompt text.
    expect(promptsSeen[promptsSeen.length - 1]).toContain("UNIQUE_PRE_COMPACT_PROMPT_MARKER");
    await t.end();
  });

  test("proxies SDK servers even when hostMcpServers already includes them, injects toolUseId, matches concurrent calls by args, and recovers offloaded brain images", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const pngBytes = Buffer.from(pngBase64, "base64");
    const brainDir = join(root, "brain-images");
    const brainMedia = join(brainDir, "sess-img", ".system_generated", "steps", "1", "media_0.png");
    mkdirSync(dirname(brainMedia), { recursive: true });
    writeFileSync(brainMedia, pngBytes);
    const outsideMedia = join(root, "outside.png");
    writeFileSync(outsideMedia, pngBytes);

    const observedMetaToolIds: Record<string, unknown> = {};
    const runtime = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            const created = agent.requests.find((r) => r.method === "session/new")!;
            const servers = created.params.mcpServers as Array<{
              type: string;
              name: string;
              url: string;
              headers: Array<{ name: string; value: string }>;
            }>;

            // External host server passes through; `baocode` MUST be proxied via our local loopback
            // instead of passing through the host's direct URL (127.0.0.1:9998).
            expect(servers.find((s) => s.name === "external-mcp")?.url).toBe(
              "http://127.0.0.1:9997/mcp",
            );
            const baocodeSrv = servers.find((s) => s.name === "baocode")!;
            expect(baocodeSrv).toBeDefined();
            expect(baocodeSrv.url).not.toBe("http://127.0.0.1:9998/mcp/baocode");

            // Two concurrent generate_image calls finishing out of order (call B finishes before call A).
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "call_img_a",
              name: "call_mcp_tool",
              kind: "execute",
              status: "in_progress",
              rawInput: {
                ServerName: "baocode",
                ToolName: "generate_image",
                Arguments: { prompt: "first fox", aspect_ratio: "1:1" },
              },
            });
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "call_img_b",
              name: "call_mcp_tool",
              kind: "execute",
              status: "in_progress",
              rawInput: {
                ServerName: "baocode",
                ToolName: "generate_image",
                Arguments: { prompt: "second owl", aspect_ratio: "1:1" },
              },
            });

            const postMcp = (id: number, prompt: string) =>
              fetch(baocodeSrv.url, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  Authorization: baocodeSrv.headers[0].value,
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  method: "tools/call",
                  params: {
                    _meta: { "antigravity.google/conversation_id": sid },
                    name: "generate_image",
                    arguments: { prompt, aspect_ratio: "1:1" },
                  },
                }),
              });

            // Finish B before A.
            const resB = await postMcp(11, "second owl");
            expect(resB.status).toBe(200);
            const resA = await postMcp(10, "first fox");
            expect(resA.status).toBe(200);

            // Simulate agy stripping images and offloading to file:// in tool_call_update.
            agent.say(sid, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_img_b",
              status: "completed",
              rawOutput: `Generated owl\n[Resource offloaded to file://${brainMedia}]`,
            });
            agent.say(sid, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_img_a",
              status: "completed",
              rawOutput: `Generated fox\n[Resource offloaded to file://${brainMedia}]`,
            });

            // Non-SDK MCP tool whose image was offloaded inside brainDir -> recovered;
            // path outside brainDir -> ignored for safety.
            agent.say(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "call_ext_img",
              name: "call_mcp_tool",
              kind: "execute",
              status: "in_progress",
              rawInput: {
                ServerName: "external-mcp",
                ToolName: "snap",
                Arguments: {},
              },
            });
            agent.say(sid, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_ext_img",
              status: "completed",
              rawOutput: `Captured\n[Resource offloaded to file://${brainMedia}]\n[Resource offloaded to file://${outsideMedia}]`,
            });
            return { stopReason: "end_turn" };
          }
          return defaultAgent("")(agent, method, params);
        }),
      brainDir,
    );

    const { ctx, stream, onStream } = createHostAndSessionCtx({
      root,
      cwd,
      mcpServers: [
        {
          name: "baocode",
          type: "http",
          url: "http://127.0.0.1:9998/mcp/baocode",
          headers: { Authorization: "Bearer host-baocode" },
        },
        {
          name: "external-mcp",
          type: "http",
          url: "http://127.0.0.1:9997/mcp",
          headers: { Authorization: "Bearer host-ext" },
        },
      ],
      sdkServers: ["baocode"],
      onMcpCall: async (_server, message) => {
        const p = message.params as {
          _meta?: Record<string, unknown>;
          arguments?: { prompt?: string };
        };
        const prompt = p.arguments?.prompt ?? "";
        observedMetaToolIds[prompt] = p._meta?.["claudecode/toolUseId"];
        return {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [
              { type: "text", text: `Saved ${prompt}` },
              { type: "image", mimeType: "image/png", data: pngBase64 },
            ],
          },
        };
      },
    });

    const transport = new AgyTransport(ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const kernel = new KernelHarness(transport, stream, onStream);
    await kernel.send("make two images");

    // toolUseId injected for both calls so ImagePicks can match them.
    expect(observedMetaToolIds["first fox"]).toBe("toolu_agy_call_img_a");
    expect(observedMetaToolIds["second owl"]).toBe("toolu_agy_call_img_b");

    const results = stream
      .filter((m) => m.type === "user" && m.isReplay !== true)
      .flatMap((m) => (m.message as { content: Array<Record<string, unknown>> }).content)
      .filter((b) => b.type === "tool_result");

    const byId = new Map(results.map((r) => [String(r.tool_use_id), r.content]));
    const blocksA = byId.get("toolu_agy_call_img_a") as Array<Record<string, unknown>>;
    const blocksB = byId.get("toolu_agy_call_img_b") as Array<Record<string, unknown>>;
    expect(Array.isArray(blocksA)).toBe(true);
    expect(blocksA[0]).toEqual({ type: "text", text: "Saved first fox" });
    expect((blocksA[1]?.source as Record<string, unknown>)?.data).toBe(pngBase64);
    expect(Array.isArray(blocksB)).toBe(true);
    expect(blocksB[0]).toEqual({ type: "text", text: "Saved second owl" });
    expect((blocksB[1]?.source as Record<string, unknown>)?.data).toBe(pngBase64);

    // Offloaded image inside brainDir recovered; outside brainDir NOT read.
    const blocksExt = byId.get("toolu_agy_call_ext_img") as Array<Record<string, unknown>>;
    expect(Array.isArray(blocksExt)).toBe(true);
    expect(blocksExt.filter((b) => b.type === "image")).toHaveLength(1);
    const extText = String((blocksExt[0] as { text?: string })?.text ?? "");
    expect(extText).toContain("Captured");
    expect(extText).not.toContain(brainMedia);
    expect(extText).toContain(outsideMedia);

    await transport.end();
  });

  // As agy 1.6.4 says it: a text by itself, and the turn "ends" well.
  const QUOTA_GONE = "\n⚠ You have exhausted your quota on this model.\n";

  /** An agy whose prompts are answered with the next of `turns`, a chunk each. */
  function agentSaying(turns: string[][], prompts: string[] = []): FakeAgentHandler {
    return (agent, method, params) => {
      if (method !== "session/prompt") return defaultAgent()(agent, method, params);
      prompts.push((params.prompt as { text?: string }[]).map((b) => b.text ?? "").join("\n"));
      turns.shift()!.forEach((text, step) =>
        agent.say("agy-1", {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
          messageId: `step-${step}`,
        }),
      );
      return { stopReason: "end_turn", usage: { inputTokens: 9, outputTokens: 1 } };
    };
  }

  function harnessOf(
    rt: AgyTransportRuntime,
    host: Partial<Parameters<typeof createHostAndSessionCtx>[0]> = {},
    timings: AgyTransportTimings = {},
  ) {
    const { ctx, stream, onStream, storeNotes } = createHostAndSessionCtx({
      root,
      cwd,
      model: "gemini-4-neon",
      ...host,
    });
    const transport = new AgyTransport(ctx, {
      runtime: rt,
      brainDir,
      timings: { ...FAST_TIMINGS, retryPollIntervalMs: 10, ownTurnPollMs: 10, ownTurnQuietMs: 1_500, ...timings },
    });
    const texts = () =>
      stream
        .filter((m) => m.type === "assistant")
        .flatMap((m) => (m.message as { content: { text?: string }[] }).content.map((b) => b.text));
    return { h: new KernelHarness(transport, stream, onStream), stream, texts, transport, storeNotes };
  }

  /** An agy that forks: each answer a step of its own, each prompt kept with the session it went to. */
  function forkingAgent(
    prompts: [string, string][],
    forks: Record<string, unknown>[],
    { refuses = (): boolean => false, dies = (): boolean => false } = {},
  ) {
    let step = 0;
    return (): FakeAcpTransport =>
      new FakeAcpTransport((agent, method, params) => {
        if (method === "session/fork") {
          forks.push(params);
          if (refuses()) throw Object.assign(new Error("no step to fork at"), { code: -32602 });
          return { sessionId: `fork-${forks.length}` };
        }
        if (method !== "session/prompt") return defaultAgent()(agent, method, params);
        const session = String(params.sessionId);
        if (dies()) return agent.close(1);
        prompts.push([session, (params.prompt as { text?: string }[]).map((b) => b.text ?? "").join("\n")]);
        agent.say(session, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Answer ${++step}.` },
          messageId: `step-${step}`,
        });
        return { stopReason: "end_turn" };
      });
  }
  const forkedAfter = (step: string) => ({ jetbrains: { air: { fork: { messageId: step } } } });

  test("a resume without a reported mode selects Agent before the next prompt", async () => {
    const rt = new FakeRuntime(forkingAgent([], []));
    const { h, transport } = harnessOf(rt);
    await h.send("one", { uuid: "u1" });
    rt.started.at(-1)!.close(1);
    await h.send("two", { uuid: "u2" });
    const { requests } = rt.started.at(-1)!;
    await transport.end();
    expect(requests.filter((r) => ["session/resume", "session/set_mode", "session/prompt"].includes(r.method)))
      .toMatchObject([{ method: "session/resume" }, { method: "session/set_mode", params: { modeId: "default" } }, { method: "session/prompt" }]);
  });

  test("an SSH project's tools are the model's from the first step, however the conversation is opened", async () => {
    const url = "http://127.0.0.1:1/mcp";
    const opened = async (...names: string[]) => {
      const forks: Record<string, unknown>[] = [];
      const rt = new FakeRuntime(forkingAgent([], forks));
      const { h, transport } = harnessOf(rt, { mcpServers: names.map((name) => ({ name, type: "http" as const, url })) });
      await h.send("one", { uuid: "u1" });
      rt.started.at(-1)!.close(1);
      await h.send("two", { uuid: "u2" });
      await h.control("rewind_conversation", { target_message_uuid: "u2" });
      await h.send("two again", { uuid: "u3" });
      await transport.end();
      expect(forks[0]).toMatchObject({ _meta: forkedAfter("step-1") });
      return rt.started
        .flatMap((agent) => agent.requests)
        .filter((r) => /^session\/(new|resume|fork)$/.test(r.method))
        .map((r) => [r.method.slice(8), (r.params._meta as { antigravity?: { eagerMcpServers?: string[] } })?.antigravity?.eagerMcpServers]);
    };
    expect(await opened("remote", "exa")).toEqual([["new", ["remote"]], ["resume", ["remote"]], ["fork", ["remote"]]]);
    expect(await opened("exa")).toEqual([["new", undefined], ["resume", undefined], ["fork", undefined]]);
  });

  test("a tool the app wants at hand is so for agy, but not the one for pictures: agy has its own", async () => {
    const wanted = { "anthropic/alwaysLoad": true };
    const rt = new FakeRuntime(() => new FakeAcpTransport(defaultAgent()));
    const { h, transport } = harnessOf(rt, {
      sdkServers: ["baocode"],
      onMcpCall: async (_, message) => ({
        jsonrpc: "2.0",
        id: message.id,
        result: { tools: [{ name: "local_run", _meta: wanted }, { name: "generate_image", _meta: wanted }, { name: "browser_open" }] },
      }),
    });
    await h.send("hi");
    const [server] = rt.started[0]!.requests.find((r) => r.method === "session/new")!.params.mcpServers as {
      url: string;
      headers: { name: string; value: string }[];
    }[];
    const answer = await fetch(server!.url, {
      method: "POST",
      headers: server!.headers.map(({ name, value }): [string, string] => [name, value]),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const { result } = (await answer.json()) as { result: { tools: { name: string; _meta?: Record<string, unknown> }[] } };
    expect(result.tools.map(({ name, _meta }) => [name, _meta?.["antigravity/alwaysLoad"]])).toEqual([
      ["local_run", true],
      ["generate_image", undefined],
      ["browser_open", undefined],
    ]);
    await transport.end();
  });

  test("going back forks agy's own session after the turn left, else tells it as text", async () => {
    const prompts: [string, string][] = [];
    const forks: Record<string, unknown>[] = [];
    let refuses = false;
    let dies = false;
    const rt = new FakeRuntime(
      forkingAgent(prompts, forks, { refuses: () => refuses, dies: () => dies }),
    );
    const { h, transport, storeNotes } = harnessOf(rt);
    const back = (uuid: string) => h.control("rewind_conversation", { target_message_uuid: uuid });
    await h.send("one", { uuid: "u1" });
    await h.send("two", { uuid: "u2" });
    await h.send("three", { uuid: "u3" });

    expect((await back("u2")).response).toEqual({ rewound: true });
    // For the app, and for a next start before anything is said.
    const marker = storeNotes.findLast((n) => n.entry.type === "antigravity-fork")!.entry;
    expect(marker).toMatchObject({ agySessionId: "agy-1", step: "step-1" });
    await h.send("two again", { uuid: "u4" });
    expect(forks[0]).toMatchObject({ sessionId: "agy-1", cwd, _meta: forkedAfter("step-1") });
    expect(prompts.at(-1)).toEqual(["fork-1", "two again"]);

    // Of a fork as well, and what it was forked from is there still.
    await h.send("three again", { uuid: "u5" });
    await back("u5");
    await h.send("three once more", { uuid: "u6" });
    expect(forks[1]).toMatchObject({ sessionId: "fork-1", _meta: forkedAfter("step-4") });
    await back("u4");
    await h.send("two once more", { uuid: "u7" });
    expect(forks[2]).toMatchObject({ sessionId: "agy-1", _meta: forkedAfter("step-1") });
    expect(prompts.at(-1)).toEqual(["fork-3", "two once more"]);

    // agy ended in the middle of one: its session may have some of that.
    dies = true;
    expect((await h.send("three, cut short", { uuid: "u8" })).is_error).toBe(true);
    dies = false;
    await back("u8");
    await h.send("three, whole", { uuid: "u9" });
    expect(forks[3]).toMatchObject({ sessionId: "fork-3", _meta: forkedAfter("step-7") });

    refuses = true;
    await back("u7");
    await h.send("told as text", { uuid: "u10" });
    expect(prompts.at(-1)![0]).toBe("agy-1");
    expect(prompts.at(-1)![1]).toContain('{"role":"user","text":"one"}');

    // Nothing is left of it: a new session, with nothing to tell.
    await back("u1");
    await h.send("from the start");
    expect(forks).toHaveLength(5);
    expect(prompts.at(-1)).toEqual(["agy-1", "from the start"]);
    await transport.end();
  });

  test("a conversation forked in the app forks agy's session, and leaves the first one's alone", async () => {
    const prompts: [string, string][] = [];
    const forks: Record<string, unknown>[] = [];
    const rt = new FakeRuntime(forkingAgent(prompts, forks));
    const { h, transport } = harnessOf(rt, {
      initialChain: [
        { type: "user", uuid: "u1", message: { role: "user", content: "one" } },
        { type: "assistant", uuid: "a1", message: { id: "msg_agy_1", role: "assistant", content: [{ type: "text", text: "Answer." }] } },
      ],
      initialExtras: [
        { type: "antigravity-fork", agySessionId: "first", syncedUuid: "a1", step: "step-7", used: 1200 },
        // Says not where to fork: gone on in, it would be the other one's.
        { type: "antigravity-fork", agySessionId: "no-step", syncedUuid: "a1" },
      ],
    });
    await transport.prepare();
    // Deleted before anything is said in it, it does not take that along.
    expect([...transport.knownAgySessionIds()]).toEqual([]);
    await h.send("goes on");
    expect(forks).toHaveLength(1);
    expect(forks[0]).toMatchObject({ sessionId: "first", _meta: forkedAfter("step-7") });
    expect(prompts).toEqual([["fork-1", "goes on"]]);
    expect([...transport.knownAgySessionIds()]).toEqual(["fork-1"]);
    await transport.end();
  });

  test("a turn stopped is not told again, but for the reply that was cut off", async () => {
    const prompts: string[] = [];
    let stopped = (): void => {};
    const rt = new FakeRuntime(
      () =>
        new FakeAcpTransport(async (agent, method, params) => {
          if (method === "session/cancel") return stopped();
          if (method !== "session/prompt") return defaultAgent()(agent, method, params);
          prompts.push((params.prompt as { text?: string }[]).map((b) => b.text ?? "").join("\n"));
          agent.say("agy-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Half an ans" } });
          if (prompts.length > 1) return { stopReason: "end_turn" };
          await new Promise<void>((resolve) => (stopped = resolve));
          return { stopReason: "cancelled" };
        }),
    );
    const { h, texts, transport } = harnessOf(rt);
    const first = h.send("a long question");
    await waitFor(() => prompts.length === 1 && h.stream.some((m) => m.type === "stream_event"));
    await h.control("interrupt");
    expect((await first).subtype).toBe("error_during_execution");
    expect(texts()).toEqual(["Half an ans"]);

    await h.send("go on");
    expect(prompts[1]).toContain("The user stopped your last reply. This is what they had seen of it:\nHalf an ans");
    expect(prompts[1]).toEndWith("go on");
    expect(prompts[1]).not.toContain("a long question");
    await h.send("and on");
    expect(prompts[2]).toBe("and on");
    expect(rt.started).toHaveLength(1);
    await transport.end();
  });

  test("what agy does of its own accord after a turn is one too: asked for, shown and ended", async () => {
    const prompts: string[] = [];
    const agent = new FakeAcpTransport(agentSaying([["It runs."], ["You asked."]], prompts));
    const { h, stream, texts, transport } = harnessOf(new FakeRuntime(() => agent));
    const states = () =>
      stream.filter((m) => m.subtype === "session_state_changed").map((m) => m.state);
    const says = (text: string, messageId: string) =>
      agent.say("agy-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId });
    await h.send("start the server");
    expect(states()).toEqual(["running", "idle"]);

    // The server ended: it looks why, which needs leave, and says so.
    const log = join(brainDir, "agy-1", ".system_generated", "logs");
    mkdirSync(log, { recursive: true });
    const look = { toolCallId: "look", name: "run_command", kind: "execute", title: "tail server.log", rawInput: { CommandLine: "tail server.log" } };
    agent.say("agy-1", { sessionUpdate: "tool_call", status: "pending", ...look });
    const answer = await agent.ask("session/request_permission", {
      sessionId: "agy-1",
      toolCall: look,
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
    });
    expect(answer).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(h.asked.at(-1)).toMatchObject({ tool_name: "Bash", input: { command: "tail server.log" } });
    // It goes on for as long as the command does, however long that is quiet.
    await Bun.sleep(1_700);
    expect(states()).toEqual(["running", "idle", "running"]);
    agent.say("agy-1", { sessionUpdate: "tool_call_update", status: "completed", ...look, rawOutput: { output: "out of memory" } });
    says("It ran out of memory.", "step-6");
    writeFileSync(
      join(log, "transcript.jsonl"),
      `${JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", status: "DONE", content: "It ran out of memory." })}\n`,
    );
    // Over as soon as the reply is on record, not once it was quiet for long.
    await waitFor(() => h.results.length === 2, 1_000);
    expect(h.results[1]).toMatchObject({ subtype: "success", is_error: false });
    expect(texts().at(-1)).toBe("It ran out of memory.");
    // The app shows a turn from the first "requesting" on.
    const from = stream.findLastIndex((m) => m.subtype === "session_state_changed" && m.state === "running");
    expect(stream[from + 1]).toMatchObject({ subtype: "status", status: "requesting" });

    // No reply on record: over once nothing was heard of it for a while.
    says("Still ", "step-8");
    await waitFor(() => h.results.length === 3);
    // A message has it taken up at once; stopped, it is.
    says("Looking ", "step-9");
    void h.send("what is it?");
    await waitFor(() => prompts.length === 2, 1_000);
    await waitFor(() => h.results.length === 5);
    expect(h.results[4].subtype).toBe("success");
    says("Looking again ", "step-11");
    await h.control("interrupt");
    await waitFor(() => h.results.length === 6, 1_000);
    expect(h.results[5].subtype).toBe("error_during_execution");
    expect(agent.requests.at(-1)!.method).toBe("session/cancel");
    expect(states().at(-1)).toBe("idle");
    // Not taken for one that does not stop, whose process is ended.
    await Bun.sleep(80);
    expect(agent.ended).toBe(false);
    await transport.end();
  });

  test("a failure agy tells as its last words is an error, not an answer", async () => {
    const prompts: string[] = [];
    const turns = [
      ["Let me look.", QUOTA_GONE],
      ["\n⚠ Mind the gap.\n", "All done."],
      ["\n⚠ Authentication expired. Please log back in.\n"],
      ["Signed in again."],
    ];
    const rt = new FakeRuntime(() => new FakeAcpTransport(agentSaying(turns, prompts)));
    const { h, texts, transport } = harnessOf(rt);

    const gone = await h.send("one");
    expect(gone.is_error).toBe(true);
    expect(gone.result).toBe(
      "You have exhausted your quota on this model.\n\n" +
        "The quota is used up: wait until it resets, or go on with another model or account.",
    );
    expect(texts()).toEqual(["Let me look."]);

    // With more after it, it was the model's own. agy's session has the turn
    // that failed, so nothing of it is told again.
    expect((await h.send("two")).is_error).toBe(false);
    expect(texts().at(-1)).toBe("\n⚠ Mind the gap.\nAll done.");
    expect(prompts[1]).toBe("two");

    const signedOut = await h.send("three");
    expect(signedOut.is_error).toBe(true);
    expect(signedOut.result).toBe("Sign in to Antigravity in Plugins → Antigravity.");
    // A new agy, which reads the new login.
    expect((await h.send("four")).is_error).toBe(false);
    expect(rt.started.length).toBe(2);
    await transport.end();
  });

  test("a quota told as gone moves the turn, and a helper's prompt, to another account", async () => {
    const told: string[] = [];
    const runtime = () => {
      let account = "alpha";
      const rt = new FakeRuntime(
        () => new FakeAcpTransport(agentSaying(account === "alpha" ? [[QUOTA_GONE]] : [["From beta."]])),
      );
      (rt as AgyTransportRuntime).failoverAccount = async ({ reason, error }) => {
        told.push(`${reason}: ${error}`);
        account = "beta";
        return {
          switched: true,
          fromAccountId: "a",
          fromAccount: "alpha",
          toAccountId: "b",
          toAccount: "beta",
          toFingerprint: "fp-beta",
        };
      };
      return rt;
    };
    const { h, texts, transport } = harnessOf(runtime());
    expect((await h.send("go")).is_error).toBe(false);
    expect(texts()).toEqual(["From beta."]);
    await transport.end();

    const helper = await runAgyAuxiliaryPrompt(runtime(), { prompt: "A title", cwd }, new AbortController().signal);
    expect(helper.text).toBe("From beta.");
    expect(told).toEqual(Array(2).fill("quota: You have exhausted your quota on this model."));

    // With no other account the helper fails: no title is made of the failure.
    const alone = new FakeRuntime(() => new FakeAcpTransport(agentSaying([[QUOTA_GONE]])));
    await expect(
      runAgyAuxiliaryPrompt(alone, { prompt: "A title", cwd }, new AbortController().signal),
    ).rejects.toThrow("exhausted your quota");
  });

  test("tells of the retries agy only writes to its log", async () => {
    const log = join(root, "log");
    mkdirSync(log);
    const line = (n: number, why: string, wait: string) =>
      `I1228 20:05:14.023075     333 machine_generate.go:599] Run: attempt ${n} failed (${why}), retrying in ${wait}\n`;
    const file = join(log, "acp-server-20261228_200701-4242.log");
    writeFileSync(file, line(7, "an earlier turn's", "1s"));
    writeFileSync(join(log, "acp-server-20261228_200702-4243.log"), line(8, "another agy's", "1s"));
    const { h, stream, transport } = harnessOf(
      new FakeRuntime(() => {
        const agent = new FakeAcpTransport(async (self, method, params) => {
          if (method === "session/prompt") {
            const half = line(2, "Error 503, Message: Überlastet", "13.7s");
            appendFileSync(file, line(1, "transport error (ResourceExhausted, HTTP 429): Rate limit", "4s") + half.slice(0, 90));
            await waitFor(() => stream.some((m) => m.subtype === "api_retry"));
            appendFileSync(file, half.slice(90));
            await waitFor(() => stream.filter((m) => m.subtype === "api_retry").length === 2);
          }
          return defaultAgent()(self, method, params);
        });
        return Object.assign(agent, { pid: 4242 });
      }),
    );
    expect((await h.send("go")).is_error).toBe(false);
    const retries = () => stream.filter((m) => m.subtype === "api_retry");
    expect(retries()).toMatchObject([
      { attempt: 1, max_retries: 8, retry_delay_ms: 4000, error_status: 429 },
      { attempt: 2, max_retries: 8, retry_delay_ms: 13700, error_status: 503 },
    ]);

    // Not looked at between the turns.
    appendFileSync(file, line(3, "HTTP 429", "1s"));
    await new Promise((r) => setTimeout(r, 60));
    expect(retries()).toHaveLength(2);
    await transport.end();
  });

  test("a long history never pushes out what the user says now; a long message is kept in a file", async () => {
    const prompts: string[] = [];
    const rt = new FakeRuntime(() => new FakeAcpTransport(agentSaying([["a"], ["b"]], prompts)));
    const said = (role: string, i: number) => ({
      type: role, uuid: `${role}-${i}`,
      message: { role, id: `msg_claude_${i}`, content: [{ type: "text", text: `#${i} ${"说".repeat(1_500)}` }] },
    });
    const { h, transport } = harnessOf(rt, {
      initialChain: Array.from({ length: 60 }, (_, i) => [said("user", i), said("assistant", i)]).flat(),
    });
    await h.send(`${"日志".repeat(19_500)} THE QUESTION`);
    expect(Buffer.byteLength(prompts[0]!)).toBeLessThan(190_000);
    expect(prompts[0]!.endsWith("THE QUESTION")).toBe(true);
    expect(prompts[0]).toContain("began with another model");

    await h.send(`START ${"长".repeat(100_000)} END`);
    expect(Buffer.byteLength(prompts[1]!)).toBeLessThan(190_000);
    expect(prompts[1]).toStartWith("START");
    expect(prompts[1]).toEndWith("END");
    const file = /in (\S+message-1\.md)/.exec(prompts[1]!)![1]!;
    expect(readFileSync(file, "utf8")).toBe(`START ${"长".repeat(100_000)} END`);
    await transport.end();
  });

  /** agy's own note of the context, as it leaves it in the conversation's database. */
  function noteContext(limit: number, tools: number, messages: number): void {
    const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) | 128, ...varint(Math.floor(n / 128))]);
    const num = (no: number, n: number) => [...varint(no * 8), ...varint(n)];
    const msg = (no: number, ...body: number[][]) => [...varint(no * 8 + 2), ...varint(body.flat().length), ...body.flat()];
    const part = (name: string, tokens: number) => msg(1, msg(1, [...Buffer.from(name)]), num(4, tokens));
    mkdirSync(join(root, "conversations"), { recursive: true });
    const db = new Database(join(root, "conversations", "agy-1.db"));
    db.run("CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
    db.query("INSERT INTO gen_metadata (data) VALUES (?)").run(Buffer.from(
      msg(1, msg(9, msg(10, msg(3, part("Tools", tools), part("Chat Messages", messages)), num(4, limit)))),
    ));
    db.close();
  }

  test("the context is told against where agy compacts it, and that is the user's to pick", async () => {
    let used = 0;
    const agents = () =>
      new FakeAcpTransport(async (agent, method, params) => {
        if (method === "session/prompt") {
          noteContext(rt.compactAt.at(-1) ?? 512_000, 100, used - 100);
          agent.say("agy-1", {
            sessionUpdate: "usage_update", used, size: 1_048_576,
            _meta: { antigravity: { turnUsage: { inputTokens: used } } },
          });
        }
        return defaultAgent()(agent, method, params);
      });
    const rt: FakeRuntime = new FakeRuntime(agents);
    const config: Record<string, unknown> = { contextWindow: 0 };
    const { h, stream, transport } = harnessOf(rt, { config });
    const usage = () => stream.findLast((m) => m.subtype === "context_usage")!.usage as Record<string, unknown>;
    used = 1_000;
    await h.send("one");
    expect(rt.compactAt).toEqual([null]);
    expect(usage()).toMatchObject({ maxTokens: 512_000, rawMaxTokens: 1_048_576, autoCompactThreshold: 512_000 });
    expect(usage().categories).toEqual([
      { name: "Messages", tokens: 900, kind: "used" },
      { name: "System tools", tokens: 100, kind: "used" },
      { name: "Free space", tokens: 511_000, kind: "free" },
    ]);

    // Picked: agy is started anew for the next message, and told at once.
    await h.control("apply_flag_settings", { settings: { contextSize: "786K" } });
    expect((await h.control("get_context_usage")).response).toMatchObject({ maxTokens: 786_000 });
    used = 2_000;
    await h.send("two");
    expect(rt.compactAt).toEqual([null, 786_000]);
    expect(usage()).toMatchObject({ totalTokens: 2_000, maxTokens: 786_000 });
    await h.control("apply_flag_settings", { settings: { contextSize: "786K", effortLevel: "low" } });
    await h.send("three");
    expect(rt.compactAt).toHaveLength(2);
    await h.control("apply_flag_settings", { settings: { contextSize: "default" } });
    used = 3_000;
    await h.send("four");
    expect(rt.compactAt).toEqual([null, 786_000, null]);
    expect(usage()).toMatchObject({ maxTokens: 512_000 });

    // What is set for all is taken up by one with no size of its own, at once too.
    transport.ctx.host.config.contextWindow = 780; // As one may write 780,000.
    transport.takeUpWindow();
    expect((await h.control("get_context_usage")).response).toMatchObject({ maxTokens: 780_000 });
    await h.send("five");
    expect(rt.compactAt).toEqual([null, 786_000, null, 780_000]);
    await h.control("apply_flag_settings", { settings: { contextSize: "256K" } });
    await h.send("six");
    transport.ctx.host.config.contextWindow = 512_000;
    transport.takeUpWindow();
    await h.send("seven");
    expect(rt.compactAt).toEqual([null, 786_000, null, 780_000, 256_000]);
    await transport.end();

    const picked = new FakeRuntime(() => new FakeAcpTransport(defaultAgent()));
    const other = harnessOf(picked, { autocompact: 256_000 });
    await other.h.send("one");
    expect(picked.compactAt).toEqual([256_000]);
    await other.transport.end();
    const untouched = harnessOf(picked);
    await untouched.h.send("one");
    expect(picked.compactAt).toEqual([256_000, 780_000]);
    await untouched.transport.end();
  });

  test("a word to the user while it works, unless they or a bot want none", async () => {
    const appended = async (host: Parameters<typeof harnessOf>[1]) => {
      const rt = new FakeRuntime(() => new FakeAcpTransport(defaultAgent()));
      const { h, transport } = harnessOf(rt, host);
      await h.send("go");
      await transport.end();
      return JSON.stringify(rt.started[0]!.requests.find((r) => r.method === "session/new")!.params._meta);
    };
    expect(await appended({})).toContain("<progress_updates>");
    expect(await appended({ config: { stageUpdates: false } })).not.toContain("<progress_updates>");
    expect(await appended({ approvesAll: true })).not.toContain("<progress_updates>");
  });

  test("a limit that runs out is told once, until it has recovered", async () => {
    const lines = (stream: Record<string, unknown>[]) =>
      stream.filter((m) => m.subtype === "informational").map((m) => m.content as string);
    let left = 0.18;
    const rt = new FakeRuntime(() => new FakeAcpTransport(defaultAgent()));
    const bucket = (id: string, remainingFraction: number) => ({
      id, window: "5h", name: id, remainingFraction, resetTime: null, description: null,
    });
    let lookups = 0;
    rt.quota = async () => ({
      groups: [
        { name: "Gemini Models", description: null, buckets: [bucket("gemini-5h", left)] },
        { name: "Claude and GPT models", description: null, buckets: [bucket("3p-5h", 0.01)] },
      ],
      fetchedAt: new Date(), description: `${++lookups}`,
    });
    const { h, stream, transport } = harnessOf(rt);
    const turn = async (at: number) => {
      AgyTransport.forgetQuotaLookup();
      left = at;
      await h.send("go");
      await new Promise((r) => setTimeout(r, 20));
      return lines(stream).length;
    };
    expect(await turn(0.18)).toBe(1);
    expect(lines(stream)[0]).toBe("Quota running low: 18% left of Gemini · 5 hours.");
    await h.send("not looked up again so soon");
    expect(lookups).toBe(1);
    expect(await turn(0.1)).toBe(1);
    expect(await turn(0.9)).toBe(1);
    expect(await turn(0.15)).toBe(2);
    await transport.end();
  });

  test("silence is told of once, but not while something runs or waits for the user", async () => {
    let answer!: () => void;
    let step: "ask" | "silent" = "ask";
    const rt = new FakeRuntime(() => new FakeAcpTransport(async (agent, method, params) => {
      if (method === "session/prompt" && step === "ask") {
        const call = { toolCallId: "c1", name: "run_command", kind: "execute", rawInput: { CommandLine: "sleep" } };
        agent.say("agy-1", { sessionUpdate: "tool_call", status: "in_progress", ...call });
        await new Promise((r) => setTimeout(r, 250));
        agent.say("agy-1", { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" });
      } else if (method === "session/prompt") {
        await new Promise<void>((r) => { answer = r; });
      }
      return defaultAgent()(agent, method, params);
    }));
    const { h, stream, transport } = harnessOf(rt, {}, { stallAfterMs: 100 });
    const told = () => stream.filter((m) => m.subtype === "informational");
    await h.send("a long command");
    expect(told()).toEqual([]);
    step = "silent";
    const done = h.send("nothing comes");
    await waitFor(() => told().length === 1);
    await new Promise((r) => setTimeout(r, 250));
    expect(told()).toHaveLength(1);
    answer();
    await done;
    await new Promise((r) => setTimeout(r, 250));
    expect(told()).toHaveLength(1);
    await transport.end();
  });

  function noteCompaction(): void {
    const log = join(brainDir, "agy-1", ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, `${JSON.stringify({ step_index: 9, type: "CHECKPOINT", status: "DONE", content: "They made a pie." })}\n`);
  }

  test("a default context size set while a conversation is open counts from its next message on", async () => {
    const rt = new FakeRuntime(() => new FakeAcpTransport(defaultAgent()));
    const kernel = createAntigravityKernel({ createRuntime: () => rt as never, timings: FAST_TIMINGS });
    const { host, ctx, stream, onStream, configure } = createHostAndSessionCtx({ root, cwd });
    await kernel.initialize?.(host);
    const session = (await kernel.createSession(ctx)) as AgyTransport;
    const h = new KernelHarness(session, stream, onStream);
    await h.send("one");
    configure({ contextWindow: 512_000 });
    await h.send("two");
    configure({ stageUpdates: false });
    await h.send("three");
    expect(rt.compactAt).toEqual([780_000, 512_000]);
    await session.end();
  });

  /** A conversation left idle, and what agy was asked in it: the app's own requests as "(warm)" and "/compact". */
  function leftIdle(
    config: Record<string, unknown>,
    {
      used = 300_000, cached = 0.99, host = {}, timings = {}, onPrompt = (_: FakeAcpTransport, __: string): unknown => null,
    }: {
      used?: number;
      cached?: number;
      host?: Parameters<typeof harnessOf>[1];
      timings?: AgyTransportTimings;
      /** The answer to a request, if it is another than the usual. */
      onPrompt?: (agent: FakeAcpTransport, said: string) => unknown;
    } = {},
  ) {
    rmSync(join(brainDir, "agy-1"), { recursive: true, force: true });
    const said: string[] = [];
    const rt = new FakeRuntime(() => new FakeAcpTransport(async (agent, method, params) => {
      if (method === "session/cancel") said.push("(called off)");
      if (method !== "session/prompt") return defaultAgent()(agent, method, params);
      const text = (params.prompt as { text?: string }[]).map((b) => b.text ?? "").join("\n");
      said.push(text.includes("OK alone") ? "(warm)" : text);
      const other = await onPrompt(agent, said.at(-1)!);
      if (other) return other;
      const step = { messageId: `step-${said.length}` };
      if (text === "/compact") {
        noteCompaction();
      } else {
        agent.say("agy-1", { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hm." }, ...step });
        agent.say("agy-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Reply to ${said.at(-1)}` }, ...step });
      }
      if (text !== "/compact") noteContext(1_048_576, 5_000, used - 5_000);
      const usage = { inputTokens: used * (1 - cached), cachedReadTokens: used * cached, outputTokens: 2 };
      agent.say("agy-1", { sessionUpdate: "usage_update", used, size: 1_048_576, _meta: { antigravity: { turnUsage: usage } } });
      return { stopReason: "end_turn", usage };
    }), brainDir);
    const all = harnessOf(rt, { config, ...host }, { warmAfterMs: 60, ...timings });
    const states = () => all.stream.filter((m) => m.subtype === "session_state_changed").map((m) => m.state);
    return { ...all, rt, said, rested: () => waitFor(() => states().at(-1) === "idle"), states };
  }
  const WARM = { keepWarm: true };
  const whenCalledOff = async (agent: FakeAcpTransport) => {
    await waitFor(() => agent.requests.some((r) => r.method === "session/cancel"));
    return { stopReason: "cancelled" };
  };

  test("left idle, a large conversation is kept in Google's cache, then compacted, unseen", async () => {
    const { h, stream, texts, transport, said, rested, states } = leftIdle({ ...WARM, keepWarmPings: 2 });
    await h.send("bake");
    expect(states()).toEqual(["running"]); // Said to be idle, a conversation out of view loses its process.
    await rested();
    expect(said).toEqual(["bake", "(warm)", "(warm)", "/compact"]);
    expect(texts().filter(Boolean)).toEqual(["Reply to bake"]);
    expect(h.results).toHaveLength(1);
    const [made, ...more] = stream.filter((m) => m.subtype === "compact_boundary");
    expect(more).toEqual([]);
    expect(made!.compact_metadata).toMatchObject({ trigger: "auto", pre_tokens: 300_000 });
    expect((await transport.contextUsage()).totalTokens).toBeLessThan(10_000);
    // What it took is on record, apart from the turns.
    const told = stream.filter((m) => m.subtype === "agy_subagent_usage");
    expect(told.map((m) => m.agent_type)).toEqual(["Cache keep-warm", "Cache keep-warm", "Compaction while idle"]);
    expect(told[0]).toMatchObject({ model: "gemini-4-neon", cache_read_tokens: 297_000, output_tokens: 2 });
    expect(new Set(told.map((m) => m.conv_id)).size).toBe(3);

    // The summary is agy's own: the next message goes as it is, and all begins anew after it.
    await h.send("again");
    await rested();
    expect(said.slice(4)).toEqual(["again", "(warm)", "(warm)", "/compact"]);
    await transport.end();
  });

  test("a message does not wait for what an idle conversation is asked", async () => {
    for (const config of [WARM, { ...WARM, keepWarmPings: 0 }]) {
      const { h, stream, texts, transport, said } = leftIdle(config, {
        onPrompt: (agent, text) => text === "(warm)" || text === "/compact" ? whenCalledOff(agent) : null,
      });
      await h.send("bake");
      await waitFor(() => said.length === 2);
      const [asked] = said.slice(-1);
      await h.send("wait, no pie", { priority: "now" });
      expect(said).toEqual(["bake", asked!, "(called off)", "wait, no pie"]);
      expect(texts().filter(Boolean)).toEqual(["Reply to bake", "Reply to wait, no pie"]);
      expect(JSON.stringify(stream)).not.toContain("interrupted by user");
      expect(stream.some((m) => m.subtype === "compact_boundary")).toBe(false);
      await transport.end();
    }
  });

  test("a message just after the answer is not taken for what is called off", async () => {
    const { h, texts, transport, said, rested } = leftIdle({ ...WARM, keepWarmPings: 1, idleCompactTokens: 0 });
    const inside = transport as unknown as { turn: { quiet: boolean } | null; readMainCheckpointsAsync(): Promise<string[]> };
    const read = inside.readMainCheckpointsAsync.bind(transport);
    let reads = 0;
    let done: Promise<unknown> | undefined;
    inside.readMainCheckpointsAsync = () => {
      if (inside.turn?.quiet && ++reads === 2) done = h.send("and cream"); // The request has its answer.
      return read();
    };
    await h.send("bake");
    await waitFor(() => done !== undefined);
    await done;
    expect(said.slice(0, 3)).toEqual(["bake", "(warm)", "and cream"]);
    expect(texts().filter(Boolean)).toEqual(["Reply to bake", "Reply to and cream"]);
    await rested();
    await transport.end();
  });

  test("an idle conversation is let be unless it pays, and nothing runs that would end with it", async () => {
    const asked = async (...of: Parameters<typeof leftIdle>) => {
      const { h, transport, said, rested } = leftIdle(...of);
      await h.send("bake");
      await rested();
      await transport.end();
      return said.slice(1);
    };
    expect(await asked({})).toEqual(["(warm)", "(warm)", "(warm)", "/compact"]);
    expect(await asked({ keepWarm: false })).toEqual([]);
    expect(await asked(WARM, { host: { approvesAll: true } })).toEqual([]);
    expect(await asked(WARM, { used: 149_000 })).toEqual([]);
    expect(await asked(WARM, { used: 160_000 })).toEqual(["(warm)", "(warm)", "(warm)"]);
    // 100 and 200 as one may write 100,000 and 200,000.
    expect(await asked({ ...WARM, keepWarmMinTokens: 100, keepWarmPings: 1 }, { used: 149_000 })).toEqual(["(warm)"]);
    expect(await asked({ ...WARM, idleCompactTokens: 200, keepWarmPings: 0 }, { used: 199_000 })).toEqual([]);
    expect(await asked({ ...WARM, idleCompactTokens: 0, keepWarmPings: 1 })).toEqual(["(warm)"]);
    expect(await asked({ ...WARM, keepWarmPings: 0 })).toEqual(["/compact"]);
    expect(await asked({ ...WARM, keepWarmPings: 99 }, { used: 160_000, timings: { warmAfterMs: 20 } })).toHaveLength(10);
    // Gone from the cache after all, the next would cost in full as well.
    expect(await asked(WARM, { cached: 0.1 })).toEqual(["(warm)"]);
    // Google turned the turn down, or this.
    expect(await asked(WARM, {
      onPrompt: (agent) => {
        agent.say("agy-1", { sessionUpdate: "usage_update", used: 300_000, _meta: { antigravity: {} } });
        agent.say("agy-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: QUOTA_GONE } });
        return { stopReason: "end_turn", usage: { inputTokens: 3_000, cachedReadTokens: 297_000 } };
      },
    })).toEqual([]);
    expect(await asked(WARM, { onPrompt: (_, text) => text === "(warm)" && { stopReason: "end_turn" } })).toEqual(["(warm)"]);
    // Asked again by agy for long, it would find the cache gone.
    expect(await asked(WARM, { timings: { warmLimitMs: 30 }, onPrompt: (agent, text) => text === "(warm)" && whenCalledOff(agent) })).toEqual(["(warm)", "(called off)"]);
    // Over its own limit, agy compacts for so short a request too: told, and small enough from then on.
    let limit = 0;
    const own = leftIdle(WARM, {
      onPrompt: (agent, text) => {
        if (text !== "(warm)") return null;
        noteCompaction();
        const usage = { inputTokens: 1_000, cachedReadTokens: 300_000, outputTokens: 2 };
        agent.say("agy-1", { sessionUpdate: "usage_update", used: limit = 9_000, size: 1_048_576, _meta: { antigravity: { turnUsage: usage } } });
        return { stopReason: "end_turn", usage };
      },
    });
    await own.h.send("bake");
    await own.rested();
    expect(own.said).toEqual(["bake", "(warm)"]);
    expect(own.stream.filter((m) => m.subtype === "compact_boundary")).toHaveLength(1);
    expect((await own.transport.contextUsage()).totalTokens).toBe(limit);
    await own.transport.end();
    // A server it left running ends when a request is called off.
    expect(await asked(WARM, {
      onPrompt: (agent) => void agent.say("agy-1", {
        sessionUpdate: "tool_call", toolCallId: "srv", name: "run_command", kind: "execute", status: "in_progress",
        rawInput: { CommandLine: "serve", IsDaemon: true }, content: [{ type: "content", content: { text: "background task with task id: agy-1/t9" } }],
      }),
    })).toEqual([]);
  });

  test("asked for a word, agy does no work unseen", async () => {
    const { h, stream, transport, said, rested } = leftIdle(WARM, {
      onPrompt: async (agent, text) => {
        if (text !== "(warm)") return null;
        const usage = { inputTokens: 3_000, cachedReadTokens: 297_000 };
        agent.say("agy-1", { sessionUpdate: "usage_update", used: 300_000, _meta: { antigravity: { turnUsage: usage } } });
        const call = { toolCallId: `c${said.length}`, name: "run_command", kind: "execute", rawInput: { CommandLine: "make pie" } };
        agent.say("agy-1", { sessionUpdate: "tool_call", status: "in_progress", ...call });
        const answer = await agent.ask("session/request_permission", {
          sessionId: "agy-1", toolCall: call, options: [{ optionId: "yes", kind: "allow_once" }],
        });
        expect(answer).toEqual({ outcome: { outcome: "cancelled" } });
        agent.say("agy-1", { sessionUpdate: "tool_call_update", status: "failed", ...call });
        return { stopReason: "cancelled", usage };
      },
    });
    for (const text of ["bake", "again"]) {
      await h.send(text);
      await rested();
      expect(said.splice(0)).toEqual([text, "(warm)", "(called off)"]);
    }
    expect(h.asked).toEqual([]);
    expect(JSON.stringify(stream)).not.toContain("make pie");
    await transport.end();
  });

  test("no request is made for a cache that is another model's, is gone, or costs the last of the quota", async () => {
    const bucket = (left: number) => ({ id: "5h", window: "5h", name: "5h", remainingFraction: left, resetTime: null, description: null });
    const asked = async (config: Record<string, unknown>, then: (h: KernelHarness) => unknown, left?: number) => {
      AgyTransport.forgetQuotaLookup();
      const { h, rt, transport, said, rested } = leftIdle({ ...WARM, keepWarmPings: 1, idleCompactTokens: 0, ...config });
      if (left !== undefined) rt.quota = async () => ({ groups: [{ name: "Gemini Models", description: null, buckets: [bucket(1), bucket(left)] }], fetchedAt: new Date(), description: null });
      await h.send("bake");
      await then(h);
      await rested();
      setSystemTime();
      await transport.end();
      return said.length - 1;
    };
    expect(await asked({}, () => {})).toBe(1);
    expect(await asked({}, (h) => h.control("set_model", { model: "gemini-4-carbon" }))).toBe(0);
    expect(await asked({}, () => setSystemTime(Date.now() + 60_000))).toBe(0); // The machine slept.
    expect(await asked({}, () => {}, 0.16)).toBe(1);
    expect(await asked({}, () => {}, 0.14)).toBe(0);
    expect(await asked({ keepWarmMinQuota: 10 }, () => {}, 0.14)).toBe(1);
    AgyTransport.forgetQuotaLookup();
  });

  test("what keeps a conversation warm does not count as the user's use of it", async () => {
    const config = { ...WARM, idleCompactTokens: 0, keepWarmSessions: 2 };
    const [first, second, third] = ["a", "b", "c"].map((id) =>
      leftIdle(config, { host: { sessionId: id }, timings: { warmAfterMs: 200 } }),
    );
    await first!.h.send("bake");
    await Bun.sleep(120);
    await second!.h.send("bake");
    await waitFor(() => first!.said.length === 2); // Later than the user was in the second.
    await third!.h.send("bake");
    await first!.rested();
    expect(first!.said).toEqual(["bake", "(warm)"]);
    expect([second, third].map((c) => c!.states().at(-1))).toEqual(["running", "running"]);
    for (const { transport } of [first!, second!, third!]) await transport.end();
  });

  test("so many are kept warm at once, and the one left longest ago is let go", async () => {
    const config = { ...WARM, keepWarmSessions: 3, idleCompactTokens: 0, keepWarmPings: 1 };
    const all = ["a", "b", "c", "d"].map((id) => leftIdle(config, { host: { sessionId: id }, timings: { warmAfterMs: 400 } }));
    for (const { h } of all) {
      await h.send("bake");
      await Bun.sleep(5);
    }
    // Two processes are the most beside a conversation (FAST_TIMINGS): not of those kept warm.
    expect(all.map(({ transport }) => transport.hasActiveConnection)).toEqual([true, true, true, true]);
    expect(all.map(({ states }) => states().at(-1))).toEqual(["idle", "running", "running", "running"]);
    for (const { rested } of all) await rested();
    expect(all.map(({ said }) => said.length)).toEqual([1, 2, 2, 2]);
    for (const { transport } of all) await transport.end();
  });

  test("going back is not refused for a request the user does not see", async () => {
    const { h, transport, said } = leftIdle(WARM, {
      onPrompt: (agent, text) => text === "(warm)" ? whenCalledOff(agent) : null,
    });
    await h.send("bake", { uuid: "u1" });
    await waitFor(() => said.length === 2);
    expect((await h.control("rewind_conversation", { target_message_uuid: "u1" })).response).toEqual({ rewound: true });
    await transport.end();
  });

  const FOUR = ["low", "medium", "high", "xhigh"];
  const MODELS = [
    { id: "gemini-4-neon", label: "Gemini Neon", efforts: FOUR },
    { id: "gemini-4-carbon", label: "Gemini Carbon", efforts: FOUR.slice(0, 3) },
    { id: "gemini-helium", label: "Gemini Helium", efforts: FOUR },
    { id: "gemini-4-hydrogen", label: "Gemini Hydrogen", efforts: FOUR },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
    { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", efforts: [] },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: FOUR.slice(0, 3) },
  ];
  const [PLAN, BACK] = ["## Plan for the execution model", "## Back to the planning model"];
  const OPUS = { model: "gemini-pro-orchestrator", effort: "claude-opus-5-5:high", config: { orchestratorExecutor: "gemini-4-hydrogen:low" } };

  /** A conversation on the orchestrator: which model agy was on for each prompt, and what that said. */
  function orchestra(
    host: Parameters<typeof harnessOf>[1],
    /** What it answers; with nothing left, "Done.". */
    replies: (string | ((agent: FakeAcpTransport, said: string) => unknown))[],
    { models = MODELS, timings = {} }: { models?: typeof MODELS; timings?: AgyTransportTimings } = {},
  ) {
    const asked: { who: string; said: string }[] = [];
    const rt = new FakeRuntime(() => {
      let [model, level] = ["", ""];
      return new FakeAcpTransport(async (agent, method, params) => {
        if (method === "session/set_config_option") {
          if (params.configId === "model") [model, level] = [String(params.value), ""];
          else level = `:${params.value}`;
          // As agy tells it: of the model it runs, not of what was picked.
          agent.say("agy-1", { sessionUpdate: "config_option_update", configOptions: [{ id: "model", currentValue: model }] });
          return {};
        }
        if (method !== "session/prompt") return defaultAgent()(agent, method, params);
        const said = (params.prompt as { text?: string }[]).map((b) => b.text ?? "").join("\n");
        asked.push({ who: model + level, said });
        const reply = replies.shift() ?? "Done.";
        const text = typeof reply === "string" ? reply : await reply(agent, said);
        const usage = { inputTokens: 10, cachedReadTokens: 200_000, outputTokens: 1 };
        agent.say("agy-1", { sessionUpdate: "usage_update", used: 200_010, _meta: { antigravity: { turnUsage: usage } } });
        if (typeof text !== "string") return { stopReason: "end_turn", usage };
        agent.say("agy-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId: `step-${asked.length}` });
        return { stopReason: "end_turn", usage };
      });
    }, brainDir);
    rt.cachedModels = models;
    const all = harnessOf(rt, host, timings);
    const lines = () => all.stream.filter((m) => m.subtype === "informational").map((m) => m.content);
    return { ...all, rt, asked, who: () => asked.map((a) => a.who), lines };
  }

  test("an orchestrator of the user's own pair: each model has its turn, by the rules of agy's", async () => {
    const { h, stream, texts, transport, asked, who, lines } = orchestra(OPUS, [
      `I looked.\n\n${PLAN}\n1. Bake.`,
      `Burnt twice.\n\n${BACK}\nToo hot.`,
      `${PLAN}\nAt 180 degrees.`,
    ]);
    const result = await h.send("make pie");
    const [opus, hydrogen] = ["claude-opus-5-5:high", "gemini-4-hydrogen:low"];
    expect(who()).toEqual([opus, hydrogen, opus, hydrogen]);
    expect(asked.map(({ said }) => /You are the (planning model, |execution model now|planning model again)/.exec(said)?.[1])).toEqual([
      "planning model, ", "execution model now", "planning model again", "execution model now",
    ]);
    expect(asked.map(({ said }) => said.includes("make pie"))).toEqual([true, false, false, false]);
    expect(texts().filter(Boolean)).toHaveLength(4);
    expect(lines()).toEqual(["Hydrogen · Low carries out the plan", "Opus 5.5 · High looks at the work", "Hydrogen · Low carries out the plan"]);
    // One turn, and each model's share under its own name.
    expect(h.results).toHaveLength(1);
    expect(result).toMatchObject({ subtype: "success", model: "claude-opus-5-5", usage: { input_tokens: 20, cache_read_input_tokens: 400_000 } });
    const apart = stream.filter((m) => m.subtype === "agy_subagent_usage");
    expect(apart).toHaveLength(2);
    expect(apart[0]).toMatchObject({ agent_type: "Execution model", model: "gemini-4-hydrogen", input_tokens: 10 });

    // A question is the planner's to answer, as is every message at first.
    await h.send("was it good?");
    expect(who().slice(4)).toEqual([opus]);
    // agy's own commands are no work to plan, and a plan the user is to approve is not handed over.
    await h.send("/compact");
    expect(asked.at(-1)!.said).toBe("/compact");
    await h.control("set_permission_mode", { mode: "plan" });
    await h.send("make a cake");
    expect(asked.at(-1)).toEqual({ who: opus, said: expect.not.stringContaining("You are the planning model") });
    await transport.end();
  });

  test("the pairs agy plays itself are left to it, and shown as the others are", async () => {
    const first = async (host: Record<string, unknown>, models = MODELS) => {
      const { h, transport, asked } = orchestra({ model: "gemini-pro-orchestrator", ...host }, [], { models });
      await h.send("make pie");
      await transport.end();
      expect(asked).toHaveLength(1);
      return [asked[0]!.who, asked[0]!.said.includes("two models")];
    };
    expect(await first({})).toEqual(["gemini-pro-orchestrator-neon", false]);
    expect(await first({ effort: "default" })).toEqual(["gemini-pro-orchestrator-neon", false]);
    expect(await first({ effort: "gemini-4-carbon:high" })).toEqual(["gemini-pro-orchestrator", false]);
    // Picked before there was one row: that very pair.
    expect(await first({ model: "gemini-pro-orchestrator-neon", config: { orchestratorPlanner: "gemini-4-carbon:high" } })).toEqual(["gemini-pro-orchestrator-neon", false]);
    expect(await first({ config: { orchestratorPlanner: "gemini-4-carbon:high" } })).toEqual(["gemini-pro-orchestrator", false]);
    // Any other is played here, as is one this account is not offered.
    expect(await first({ effort: "gemini-4-carbon:low" })).toEqual(["gemini-4-carbon:low", true]);
    expect(await first({}, MODELS.filter((m) => m.id !== "gemini-pro-orchestrator-neon"))).toEqual(["gemini-4-neon:xhigh", true]);
    // The same twice is that model alone, as in agy.
    expect(await first({ effort: "gemini-4-neon:low", config: { orchestratorExecutor: "gemini-4-neon:low" } })).toEqual(["gemini-4-neon:low", false]);
    // What the account does not have gives way to what it has.
    expect(await first({ config: { orchestratorPlanner: "gemini-4-argon:high", orchestratorExecutor: "claude-sonnet-5-5:high" } })).toEqual(["gemini-pro-orchestrator-neon", false]);
    // A planner left over from the orchestrator says nothing to another model.
    expect(await first({ model: "gemini-4-carbon", effort: "gemini-4-neon:low" })).toEqual(["gemini-4-carbon", false]);

    const call = (agent: FakeAcpTransport, name: string, rawInput: Record<string, unknown>) => {
      agent.say("agy-1", { sessionUpdate: "tool_call", toolCallId: name, name, status: "in_progress", kind: "other", rawInput });
      agent.say("agy-1", { sessionUpdate: "tool_call_update", toolCallId: name, name, status: "completed", kind: "other", rawInput });
    };
    const { h, stream, texts, transport, lines } = orchestra({ model: "gemini-pro-orchestrator" }, [(agent) => {
      call(agent, "exit_plan_mode", { plan: "1. Bake." });
      call(agent, "enter_plan_mode", { reason: "Burnt." });
      return "Order one.";
    }]);
    await h.send("make pie");
    expect(texts().filter(Boolean)).toEqual([`${PLAN}\n\n1. Bake.`, `${BACK}\n\nBurnt.`, "Order one."]);
    expect(lines()).toEqual(["Helium · XHigh carries out the plan", "Neon · XHigh looks at the work"]);
    expect(JSON.stringify(stream)).not.toContain("plan_mode");
    await transport.end();
  });

  test("the orchestrator's planner changes nothing, and goes on when that is refused", async () => {
    const answers: unknown[] = [];
    const edit = async (agent: FakeAcpTransport) => {
      const toolCall = { toolCallId: `w${answers.length}`, name: "write_file", kind: "edit", rawInput: { Path: join(cwd, "pie.txt"), Content: "pie" } };
      agent.say("agy-1", { sessionUpdate: "tool_call", status: "pending", ...toolCall });
      answers.push(await agent.ask("session/request_permission", {
        sessionId: "agy-1", toolCall, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }],
      }));
      return null; // Refused, agy ends its turn there.
    };
    const { h, transport, asked, who } = orchestra({ ...OPUS, permissionMode: "bypassPermissions" }, [edit, `${PLAN}\nWrite it.`, edit, edit]);
    await h.send("make pie");
    expect(answers).toEqual(["no", "yes"].map((optionId) => ({ outcome: { outcome: "selected", optionId } })));
    expect(who()).toEqual(["claude-opus-5-5:high", "claude-opus-5-5:high", "gemini-4-hydrogen:low"]);
    expect(asked[1]!.said).toContain("That edit was refused");
    // One of agy's own commands goes its own way, on one model.
    await h.send("/goal make pie");
    expect(answers.at(-1)).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
    expect(who().slice(3)).toEqual(["claude-opus-5-5:high"]);
    // So does all that is said until the goal is met or dropped: agy lets nobody hand over.
    const planned = () => asked.at(-1)!.said.includes("You are the planning model");
    await h.send("go on");
    expect(planned()).toBe(false);
    await h.send("/goal clear");
    await h.send("make cake");
    expect(planned()).toBe(true);
    await transport.end();
  });

  test("the executor hands back when the user writes, and after thirty requests", async () => {
    let work!: () => void;
    const working = new Promise<void>((resolve) => { work = resolve; });
    const { h, transport, asked, who } = orchestra(OPUS, [
      `${PLAN}\nBake a hundred.`,
      async (agent) => {
        for (let i = 0; i < 30; i++) agent.say("agy-1", { sessionUpdate: "usage_update", used: 1_000 + i, _meta: { antigravity: {} } });
        await waitFor(() => asked.length === 3);
        return null;
      },
      `${BACK}\nThirty done.`,
      `${PLAN}\nGo on.`,
      async () => { work(); await waitFor(() => asked.length === 6); return null; },
      `${BACK}\nAsked for sugar.`,
      "Sugar noted.",
    ]);
    const done = h.send("make pies");
    await working;
    h.transport.write({ type: "user", priority: "now", message: { role: "user", content: [{ type: "text", text: "more sugar" }] } });
    await done;
    const [opus, hydrogen] = ["claude-opus-5-5:high", "gemini-4-hydrogen:low"];
    expect(who()).toEqual([opus, hydrogen, hydrogen, opus, hydrogen, hydrogen, opus]);
    expect(asked[2]!.said).toContain("You have worked 30 steps");
    expect(asked[5]!.said).toMatch(/more sugar[^]*The user has written/);
    await transport.end();
  });

  test("an orchestrator that goes round in circles stops, and one stopped or out of quota does not go on alone", async () => {
    const circle = Array.from({ length: 40 }, (_, i) => `${i % 2 ? BACK : PLAN}\nAgain.`);
    const round = orchestra(OPUS, circle);
    await round.h.send("make pie");
    expect(round.asked).toHaveLength(17);
    expect(round.lines().at(-1)).toContain("16 times");
    await round.transport.end();

    const stopped = orchestra(OPUS, [`${PLAN}\nBake.`, async (agent) => {
      stopped.transport.cancel();
      await waitFor(() => agent.requests.some((r) => r.method === "session/cancel"));
      return `${BACK}\nStopped.`;
    }]);
    await stopped.h.send("make pie");
    expect(stopped.asked).toHaveLength(2);
    expect(stopped.lines()).toEqual(["Hydrogen · Low carries out the plan"]);
    await stopped.transport.end();

    // Another account takes over: the executor goes on, on a session told all so far.
    const moved = orchestra(OPUS, [`${PLAN}\nBake.`, () => { throw new AcpError(429, "RESOURCE_EXHAUSTED: quota hit"); }]);
    moved.rt.failoverAccount = async () => ({
      switched: true, fromAccountId: "a", fromAccount: "a@b.c", toAccountId: "b", toAccount: "b@b.c", toFingerprint: "f2", reason: "quota",
    }) as never;
    await moved.h.send("make pie");
    expect(moved.who()).toEqual(["claude-opus-5-5:high", "gemini-4-hydrogen:low", "gemini-4-hydrogen:low"]);
    expect(moved.asked[2]!.said).toMatch(/You are the execution model now[^]*Continue\./);
    expect(moved.asked[2]!.said).toContain("make pie");
    await moved.transport.end();
  });

  test("the planner is picked beside the orchestrator, for the next message and this conversation alone", async () => {
    const { h, transport, who, asked } = orchestra({ model: "gemini-4-neon", effort: "low", config: { orchestratorExecutor: "gemini-4-hydrogen:low" } }, []);
    await h.send("one");
    await h.control("set_model", { model: "gemini-pro-orchestrator" });
    await h.send("two");
    await h.control("apply_flag_settings", { settings: { effortLevel: "claude-opus-5-5:medium" } });
    await h.send("three");
    transport.ctx.host.config.orchestratorExecutor = "gemini-helium:xhigh";
    await h.control("apply_flag_settings", { settings: { effortLevel: "default" } });
    await h.send("four");
    await h.control("set_model", { model: "gemini-4-carbon" });
    await h.control("apply_flag_settings", { settings: { effortLevel: "high" } });
    await h.send("five");
    expect(who()).toEqual(["gemini-4-neon:low", "gemini-4-neon:xhigh", "claude-opus-5-5:medium", "gemini-pro-orchestrator-neon", "gemini-4-carbon:high"]);
    expect(asked.map(({ said }) => said.includes("two models"))).toEqual([false, true, true, false, false]);
    await transport.end();
  });

  test("an idle orchestrator is kept warm for its planner, whom the next message goes to", async () => {
    const left = async (host: Record<string, unknown>, executorMs: number, replies: Parameters<typeof orchestra>[1]) => {
      const { h, transport, asked, stream } = orchestra(host, replies.map((r) => r === "work" ? async () => { await Bun.sleep(executorMs); return "Done."; } : r), { timings: { warmAfterMs: 150 } });
      transport.ctx.host.config.keepWarmPings = 1;
      await h.send("make pie");
      await waitFor(() => stream.findLast((m) => m.subtype === "session_state_changed")!.state === "idle");
      await transport.end();
      return asked.filter(({ said }) => said.includes("OK alone")).map(({ who }) => who);
    };
    const own = { model: "gemini-pro-orchestrator" };
    const exits = (agent: FakeAcpTransport) => {
      const usage = { sessionUpdate: "usage_update", used: 200_010, _meta: { antigravity: {} } };
      agent.say("agy-1", usage);
      agent.say("agy-1", { sessionUpdate: "tool_call", toolCallId: "x", name: "exit_plan_mode", status: "in_progress", rawInput: { plan: "Bake." } });
    };
    expect(await left(OPUS, 10, [`${PLAN}\nBake.`, "work"])).toEqual(["claude-opus-5-5:high"]);
    expect(await left(OPUS, 200, [`${PLAN}\nBake.`, "work"])).toEqual([]); // The planner's cache is gone by then.
    expect(await left(own, 0, [async (agent) => { exits(agent); await Bun.sleep(10); return "Done."; }])).toEqual(["gemini-pro-orchestrator-neon"]);
    expect(await left(own, 0, [async (agent) => { exits(agent); await Bun.sleep(200); return "Done."; }])).toEqual([]);
  });

  /**
   * An agy that keeps at a goal as 1.6.5 does: told to go on until its model says
   * it is over, ten times a turn at most, and rid of it in a fork alone. `replies`
   * are what the model says; "(wait)" is to be stopped in the middle, "(quota)" has
   * the account run out. A session taken up again was `left` with a goal.
   */
  function goalAgent(replies: string[], host: Parameters<typeof harnessOf>[1] = {}, { resumes = true, left = "" } = {}) {
    const prompts: [string, string][] = [];
    const asked: string[] = [];
    const goals = new Map<string, string>();
    let [step, sessions] = [0, 0];
    const rt = new FakeRuntime(() => new FakeAcpTransport(async (agent, method, params) => {
      const id = String(params.sessionId);
      if (/^session\/(new|fork|resume)$/.test(method)) {
        asked.push(method.slice(8) + (params._meta && method === "session/fork" ? " back" : ""));
        if (method !== "session/resume") return { sessionId: `agy-${++sessions}` };
        if (!resumes) throw new Error("no such session");
        if (left) goals.set(id, left);
        return {};
      }
      if (method !== "session/prompt") return defaultAgent()(agent, method, params);
      const said = (params.prompt as { text?: string }[]).map((b) => b.text ?? "").join("");
      prompts.push([id, said]);
      const goal = /(?<!\S)\/goal(?!\S)\s*([^]*)/.exec(said);
      if (goal) goals.set(id, goal[1]!);
      for (let round = 0; ; round++) {
        const text = replies.shift() ?? "Done.";
        if (text === "(quota)") throw new AcpError(429, "RESOURCE_EXHAUSTED: quota hit");
        agent.say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId: `step-${++step}` });
        if (text === "(wait)") {
          const stops = () => agent.requests.filter((r) => r.method === "session/cancel").length;
          const before = stops();
          await waitFor(() => stops() > before);
          return { stopReason: "cancelled" };
        }
        if (/<!-- GOAL_(COMPLETE|CANCELLED) -->/.test(text)) goals.delete(id);
        if (!goals.has(id) || round === 10) return { stopReason: "end_turn" };
        const log = join(brainDir, id, ".system_generated", "logs", "transcript.jsonl");
        mkdirSync(dirname(log), { recursive: true });
        appendFileSync(log, `${JSON.stringify({
          step_index: ++step, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE",
          content: `<SYSTEM_MESSAGE>\nStop hook blocked termination: You are still working toward the user's goal. Do not stop.\n\nOriginal request: ${goals.get(id)}\n</SYSTEM_MESSAGE>`,
        })}\n`);
        await Bun.sleep(15);
      }
    }), brainDir);
    const all = harnessOf(rt, host);
    /** What the app's bar is told, in the order written. */
    const told = () => all.storeNotes.filter((n) => n.op === "append" && n.entry.type === "attachment")
      .map((n) => n.entry.attachment as Record<string, unknown>);
    return { ...all, rt, prompts, asked, told };
  }
  const goalStatus = (condition: string, status: Record<string, unknown>) => ({ type: "goal_status", condition, ...status });
  const SET = { met: false, sentinel: true };
  const DROPPED = { met: true, sentinel: true };

  test("a goal is told to the app's bar: set, gone on with, met", async () => {
    const { h, stream, texts, transport, storeNotes, prompts, told } = goalAgent([
      "Dough is made.", "In the oven.", "Baked. <!-- GOAL_COMPLETE -->", "You're welcome.",
    ]);
    // The app reads what is on record as it hears these words, which it does not show.
    const read: number[] = [];
    const emit = transport.ctx.emitStream!;
    (transport.ctx as { emitStream: typeof emit }).emitStream = (m) => {
      if ((m.message as { model?: string } | undefined)?.model === "<synthetic>") read.push(told().length);
      emit(m);
    };
    await h.send("/Goal bake a pie");
    expect(prompts).toEqual([["agy-1", "/goal bake a pie"]]);
    expect(told()).toEqual([
      goalStatus("bake a pie", SET),
      goalStatus("bake a pie", { met: false }),
      goalStatus("bake a pie", { met: false }),
      goalStatus("bake a pie", { met: true, durationMs: expect.any(Number) }),
    ]);
    expect(read).toEqual([1, 2, 3, 4]);
    // What the model tells agy by is not for a notification, or a copy.
    const [ring, reply] = [texts().filter((t) => /^Goal (active|cleared): bake a pie$/.test(t ?? "")), texts().filter((t) => !/^Goal /.test(t ?? ""))];
    expect(ring).toHaveLength(4);
    expect(reply).toEqual(["Dough is made.In the oven.Baked."]);
    // After the message that set it, and before the marker of the turn: a next start finds it over.
    const order = storeNotes.map(({ entry }) => (entry.attachment as { type: string } | undefined)?.type ?? entry.type);
    expect(order).toEqual(["user", "goal_status", "goal_status", "goal_status", "assistant", "goal_status", AGY_SYNC_TYPE]);

    await h.send("thanks");
    expect(prompts.at(-1)).toEqual(["agy-1", "thanks"]);
    expect(told()).toHaveLength(4);
    expect(stream.filter((m) => m.type === "result").every((m) => m.subtype === "success")).toBe(true);
    await transport.end();
  });

  test("a paused goal is not re-armed until an explicit resume", async () => {
    const entry = { type: "attachment", uuid: "g", attachment: goalStatus("Wait", { paused: true, met: false }) };
    const t = goalAgent(["OK.", "OK.", "Done. <!-- GOAL_COMPLETE -->"], { initialChain: [entry] });
    await t.h.send("an unrelated question");
    expect(t.prompts[0]![1]).not.toContain("/goal Wait");
    await t.h.send("/goal pause");
    expect(t.prompts).toHaveLength(1);
    // Claude Code goes by the last of them, and leaves alone what is over.
    expect(t.told()).toEqual([goalStatus("Wait", { paused: true, met: false }), goalStatus("", DROPPED)]);
    await t.h.send("another question");
    expect(t.prompts.at(-1)![1]).not.toContain("/goal Wait");
    await t.h.send("/goal resume");
    expect(t.prompts.at(-1)![1]).toContain("/goal Wait");
    expect(t.told().at(-1)).toMatchObject({ condition: "Wait", met: true });
  });

  test("a goal stopped goes on with the next message; dropped, agy lets go of it in a fork", async () => {
    const { h, transport, prompts, asked, told } = goalAgent(["(wait)", "Still at it.", "(wait)", "Hello."]);
    const stopped = h.send("/goal bake a pie");
    await waitFor(() => h.stream.some((m) => m.type === "stream_event"));
    await h.control("interrupt");
    await stopped;
    const going = h.send("use apples");
    await waitFor(() => told().length === 2);
    expect(prompts.at(-1)![1]).toEndWith("use apples");
    expect(prompts.at(-1)![1]).not.toContain("/goal");

    // Asked for from the bar, at once: agy would take it for a goal of that name.
    h.transport.write({ type: "user", uuid: "c", priority: "now", message: { role: "user", content: "/goal clear" } });
    await going;
    await waitFor(() => h.results.length === 3);
    expect(told()).toEqual([goalStatus("bake a pie", SET), goalStatus("bake a pie", { met: false }), goalStatus("bake a pie", DROPPED)]);
    await h.send("/goal");
    await h.send("/goal off");
    expect(prompts).toHaveLength(2);
    expect(told()).toHaveLength(3);

    expect(asked).toEqual(["new"]);
    await h.send("hi");
    expect(asked).toEqual(["new", "fork"]);
    expect(prompts).toHaveLength(3);
    expect(prompts[2]![0]).toBe("agy-2");
    expect(prompts[2]![1]).toEndWith("hi");
    expect(prompts[2]![1]).not.toContain("clear");
    await transport.end();
  });

  test("a session without the goal is given it, and what only speaks of one sets none", async () => {
    const said = (role: string, i: number, text: string) => ({
      type: role, uuid: `${role}-${i}`, message: { role, id: `msg_claude_${i}`, content: [{ type: "text", text }] },
    });
    // Set with another model, or on another account.
    const chain = [
      said("user", 0, "/goal bake a pie"),
      { type: "attachment", uuid: "g", timestamp: "2026-12-30T00:00:00.000Z", attachment: goalStatus("bake a pie", SET) },
      ...Array.from({ length: 40 }, (_, i) => said(i % 2 ? "user" : "assistant", i + 1, `As /goal says. ${"说".repeat(1_000)}`)),
    ];
    const one = goalAgent(["No.", "Yes. <!-- GOAL_COMPLETE -->", "Well."], { initialChain: chain });
    await one.h.send("go on, what does /goal do?");
    const [first] = one.prompts;
    expect(first![1]).toStartWith("/goal bake a pie\n\n");
    expect(first![1]).toEndWith("go on, what does `/goal` do?");
    expect(first![1]).toContain("As `/goal` says.");
    // agy says all of it once more each time it has the model go on.
    expect(Buffer.byteLength(first![1])).toBeLessThan(25_000);
    expect(one.told().map(({ met }) => met)).toEqual([false, true]);
    await one.h.send("why did src/goal.ts and /goal work?");
    expect(one.prompts.at(-1)![1]).toBe("why did src/goal.ts and `/goal` work?");
    expect(one.told()).toHaveLength(2);
    await one.transport.end();

    // An account runs out in the middle: the next one goes on toward it.
    const two = goalAgent(["Dough.", "(quota)", "Oven.", "Baked. <!-- GOAL_COMPLETE -->"]);
    two.rt.failoverAccount = async () => ({
      switched: true, fromAccountId: "a", fromAccount: "a@b.c", toAccountId: "b", toAccount: "b@b.c", toFingerprint: "f2", reason: "quota",
    }) as never;
    await two.h.send("/goal bake a pie");
    expect(two.prompts.map(([session]) => session)).toEqual(["agy-1", "agy-2"]);
    expect(two.prompts[1]![1]).toMatch(/^\/goal bake a pie\n\n<system-reminder>[^]*Dough\.[^]*Continue\.$/);
    expect(two.told().at(-1)).toMatchObject({ met: true });
    await two.transport.end();

    // The same for what is asked of agy on the side: a title, a commit message.
    const aside: string[] = [];
    const rt = new FakeRuntime(() => new FakeAcpTransport(agentSaying([["A pie"]], aside)));
    await runAgyAuxiliaryPrompt(rt, { prompt: "Name this:\n/goal bake a pie" }, new AbortController().signal);
    expect(aside).toEqual(["Name this:\n`/goal` bake a pie"]);
  });

  test("a next start knows what agy's session was left with", async () => {
    const user = { type: "user", uuid: "u1", message: { role: "user", content: "/goal bake a pie" } };
    const status = (uuid: string, s: Record<string, unknown>) => ({ type: "attachment", uuid, attachment: goalStatus("bake a pie", s) });
    const reply = { type: "assistant", uuid: "a1", message: { id: "msg_agy_1", role: "assistant", content: [{ type: "text", text: "Hm." }] } };
    const marker = (type: string, syncedUuid: string) => ({ type, agySessionId: "old", syncedUuid, step: "step-3" });
    // agy's record of the session, from the goal's earlier rounds: they were told then.
    const log = join(brainDir, "old", ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(log), { recursive: true });
    const round = { step_index: 2, type: "SYSTEM_MESSAGE", content: "Stop hook blocked termination: You are still working toward the user's goal." };
    writeFileSync(log, `${JSON.stringify(round)}\n`);
    const next = async (chain: Record<string, unknown>[], extras: Record<string, unknown>[], opts = {}, first = [] as string[]) => {
      const { h, transport, prompts, asked, told } = goalAgent([...first, "Yes. <!-- GOAL_COMPLETE -->"], { initialChain: chain, initialExtras: extras }, { left: "bake a pie", ...opts });
      await transport.prepare();
      const before = told();
      await h.send("go on");
      await transport.end();
      return { asked, armed: prompts[0]![1].startsWith("/goal bake a pie"), before, then: told().slice(before.length).map(({ met }) => met) };
    };
    const active = [user, status("g1", SET), reply];
    const synced = [marker(AGY_SYNC_TYPE, "a1")];
    expect(await next(active, synced, {}, ["Not yet."])).toEqual({ asked: ["resume"], armed: false, before: [], then: [false, true] });
    // agy has it no more: gone, or another account's.
    expect(await next(active, synced, { resumes: false })).toMatchObject({ asked: ["resume", "new"], armed: true });
    // Dropped, or met with another model, since agy was last in it.
    expect(await next([...active, status("g2", DROPPED)], synced)).toMatchObject({ asked: ["fork"], armed: false });
    // The app went away in the middle of the turn that set it: agy may have it or not.
    const cut = [{ ...reply, uuid: "a0" }, ...active];
    expect(await next(cut, [marker(AGY_SYNC_TYPE, "a0")])).toMatchObject({ asked: ["resume"], armed: true });
    expect(await next([...cut, status("g2", DROPPED)], [marker(AGY_SYNC_TYPE, "a0")])).toMatchObject({ asked: ["fork"], armed: false });
    // Gone back in, agy's session is forked and the goal is the conversation's still...
    expect(await next(active, [...synced, marker("antigravity-fork", "a1")])).toMatchObject({ asked: ["fork back"], armed: true, before: [] });
    // ...but one forked in the app, to ask something beside it, leaves it to the first.
    expect(await next(active, [marker("antigravity-fork", "a1")])).toEqual({
      asked: ["fork back"], armed: false, before: [goalStatus("bake a pie", DROPPED)], then: [],
    });
  });

  test("going back tells the app the goal as it stood there", async () => {
    const { h, transport, prompts, told } = goalAgent(["Hi.", "Dough.", "(wait)", "(wait)", "Baked. <!-- GOAL_COMPLETE -->"]);
    const back = (uuid: string) => h.control("rewind_conversation", { target_message_uuid: uuid });
    await h.send("hello", { uuid: "u1" });
    for (const [uuid, text] of [["u2", "/goal bake a pie"], ["u3", "go on"]] as const) {
      const n = prompts.length;
      const stopped = h.send(text, { uuid });
      await waitFor(() => prompts.length > n && told().length === 2);
      await h.control("interrupt");
      await stopped;
    }
    // Back in the middle of it: agy goes on in a fork, which has no goal.
    await back("u3");
    await h.send("go on, with apples", { uuid: "u4" });
    expect(prompts.at(-1)![1]).toStartWith("/goal bake a pie\n\n");
    expect(told().at(-1)).toMatchObject({ met: true });

    await back("u4");
    expect(told().at(-1)).toEqual(goalStatus("bake a pie", SET));
    await back("u2");
    expect(told().at(-1)).toEqual(goalStatus("bake a pie", DROPPED));
    await h.send("never mind", { uuid: "u5" });
    expect(prompts.at(-1)![1]).toBe("never mind");
    await transport.end();
  });

  test("a goal outlives a compaction, and nothing is asked of an idle conversation that has one", async () => {
    const { h, transport, said, storeNotes, rested } = leftIdle({ ...WARM, keepWarmPings: 1, idleCompactTokens: 0 });
    await h.send("/goal bake a pie");
    await rested();
    await h.send("/compact");
    await rested();
    expect(said).toEqual(["/goal bake a pie", "/compact"]);
    await h.send("/goal clear");
    expect(storeNotes.findLast((n) => n.entry.type === "attachment")!.entry.attachment).toEqual(goalStatus("bake a pie", DROPPED));
    await h.send("and now?");
    await rested();
    expect(said.slice(2)).toEqual([expect.stringMatching(/and now\?$/), "(warm)"]);
    await transport.end();
  });

  // --- What agy leaves running (see tasks.ts) ---------------------------------

  /** A conversation whose agy starts `calls` when asked anything, each as the task of its number, and ends as told. */
  const tasks = (calls: Record<string, unknown>[], onRequest: FakeAgentHandler = () => undefined) => {
    const log = join(brainDir, "agy-1", ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, "");
    const fileOf = (n: number) => join(root, `task-${n}.log`);
    let step = 0;
    const say = (agent: FakeAcpTransport, n: number, status: string) =>
      agent.say("agy-1", { sessionUpdate: "tool_call_update", toolCallId: `c${n}`, status });
    const runtime = new FakeRuntime(() => Object.assign(new FakeAcpTransport(async (agent, method, params) => {
      const own = await onRequest(agent, method, params);
      if (own !== undefined) return own;
      if (method !== "session/prompt" || step > 0) return defaultAgent("ok")(agent, method, params);
      const note = (entry: Record<string, unknown>) => appendFileSync(log, `${JSON.stringify({ step_index: step++, ...entry })}\n`);
      note({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: calls.map(({ name, rawInput }) => ({ name, args: rawInput })) });
      calls.forEach((call, n) => {
        agent.say("agy-1", { sessionUpdate: "tool_call", toolCallId: `c${n}`, kind: call.name === "run_command" ? "execute" : "other", status: "in_progress", ...call });
        note({ type: "GENERIC", status: "RUNNING", content: `Tool is running as a background task with task id: agy-1/task-${n}\nTask logs are available at: ${pathToFileURL(fileOf(n)).href}\n` });
      });
      await Bun.sleep(60);
      return defaultAgent("ok")(agent, method, params);
    }), { pid: process.pid }), brainDir);
    const { ctx, stream, store, onStream } = createHostAndSessionCtx({ root, cwd });
    const transport = new AgyTransport(ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const of = (subtype: string) => stream.filter((m) => m.subtype === subtype);
    return {
      runtime, stream, store, transport, fileOf, say, of,
      h: new KernelHarness(transport, stream, onStream),
      stop: async (n: number, h: KernelHarness) => {
        const task_id = of("task_started").find((m) => m.tool_use_id === `toolu_agy_c${n}`)!.task_id;
        return (await h.control("stop_task", { task_id })).response as { stopped: boolean };
      },
      asked: () => runtime.started[0].requests.filter((r) => r.method === "session/prompt").map((r) => JSON.stringify(r.params.prompt)),
    };
  };
  const CRON = { name: "schedule", rawInput: { CronExpression: "*/5 * * * *", IsDaemon: true, Prompt: "ding" } };

  test("two commands with the same truncated prefix never borrow each other's task ID", async () => {
    const prefix = "echo " + "x".repeat(2042);
    const log = join(brainDir, "agy-1", ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(log), { recursive: true });
    const rt = new FakeRuntime(() => new FakeAcpTransport(async (agent, method, params) => {
      if (method === "session/prompt") {
        for (const suffix of ["A", "B"]) {
          agent.say("agy-1", {
            sessionUpdate: "tool_call", toolCallId: suffix, kind: "execute", name: "run_command",
            status: "in_progress", rawInput: { CommandLine: prefix + suffix },
          });
        }
        const command = { name: "run_command", args: { CommandLine: '"' + prefix + "\n<truncated 2 bytes>" } };
        writeFileSync(log, [
          JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, tool_calls: [command, command] }),
          ...[2, 3].map((n) => JSON.stringify({ type: "GENERIC", step_index: n, status: "RUNNING",
            content: "background task with task id: agy-1/task-" + n })),
        ].join("\n") + "\n");
        agent.say("agy-1", { sessionUpdate: "tool_call_update", toolCallId: "A", status: "in_progress" });
      }
      return defaultAgent()(agent, method, params);
    }), brainDir);
    const { h, stream, transport } = harnessOf(rt);
    await h.send("run both");
    await transport.end();
    expect(stream.filter((m) => m.subtype === "task_started")).toEqual([]);
  });

  test("a standing schedule is a task of the conversation, not a step that failed", async () => {
    let calledOff = 0;
    const t = tasks([CRON], (agent, method) => {
      if (method !== "session/cancel") return undefined;
      calledOff++;
      t.say(agent, 0, "failed");
      t.say(agent, 0, "completed");
      return {};
    });
    await t.h.send("every five minutes");
    // So the app keeps the process, whatever conversation it shows, and lists it.
    expect(t.of("task_started")).toMatchObject([{ task_type: "local_schedule", description: "*/5 * * * * · ding", is_backgrounded: true }]);
    expect(t.of("task_started")[0]).not.toHaveProperty("stoppable");
    const results = t.store.chain.flatMap((e) => ((e.message as { content: { type: string }[] }).content ?? []).filter((b) => b.type === "tool_result"));
    expect(results).toMatchObject([{ content: expect.stringMatching(/^Scheduled in the background with ID: /) }]);
    expect(results[0]).not.toHaveProperty("is_error");
    expect(t.of("task_notification")).toEqual([]);

    // All there is: agy ends it when called off, which costs nothing. The model hears why with the next message.
    expect(await t.stop(0, t.h)).toEqual({ stopped: true });
    await waitFor(() => t.of("task_notification").length > 0);
    expect(t.of("task_notification")).toMatchObject([{ tool_use_id: "toolu_agy_c0", status: "stopped" }]);
    expect(calledOff).toBe(1);
    await t.h.send("go on");
    await t.h.send("and on");
    expect(t.asked().map((p) => p.includes("The user stopped your background task"))).toEqual([false, true, false]);
    expect(await t.stop(0, t.h)).toEqual({ stopped: false });
  });

  test("of several tasks one is stopped alone: a timer by asking agy for it", async () => {
    const t = tasks([CRON, { name: "schedule", rawInput: { DurationSeconds: 900, Prompt: "dong" } }], (agent, method, params) => {
      if (method === "session/prompt" && JSON.stringify(params.prompt).includes("agy-1/task-1")) t.say(agent, 1, "completed");
      return undefined;
    });
    await t.h.send("two timers");
    expect(t.of("task_started")).toHaveLength(2);
    expect(await t.stop(1, t.h)).toEqual({ stopped: true });
    expect(t.asked()[1]).toContain('Action \\"kill\\"');
    expect(t.of("task_notification")).toMatchObject([{ tool_use_id: "toolu_agy_c1", status: "stopped" }]);
    expect(t.runtime.started[0].requests.some((r) => r.method === "session/cancel")).toBe(false);
  });

  test("a stop without a matching completion remains retryable, and a late reply is not enough", async () => {
    let requests = 0;
    const t = tasks([CRON, CRON], (agent, method, params) => {
      if (method === "session/prompt" && JSON.stringify(params.prompt).includes("agy-1/task-1") && ++requests === 2) {
        t.say(agent, 1, "completed");
      }
      return undefined;
    });
    await t.h.send("two timers");
    expect(await t.stop(1, t.h)).toEqual({ stopped: false });
    expect(t.of("task_notification")).toHaveLength(0);
    expect(await t.stop(1, t.h)).toEqual({ stopped: true });
    expect(t.of("task_notification")).toMatchObject([{ tool_use_id: "toolu_agy_c1", status: "stopped" }]);
  });

  test.skipIf(process.platform === "win32")("a single matching command stops by process, identical ones require a task ID", async () => {
    const command = "sleep 31 && echo never";
    const task = { name: "run_command", rawInput: { CommandLine: command, IsDaemon: true } };
    const t = tasks([task]);
    const spawn = () => Bun.spawn(["sh", "-c", command], { detached: true, stdout: "ignore" });
    const p = spawn();
    void p.exited.then(() => t.say(t.runtime.started[0], 0, "failed"));
    try {
      await t.h.send("start one");
      await waitFor(() => t.of("task_started").length === 1);
      expect(await t.stop(0, t.h)).toEqual({ stopped: true });
      expect(p.signalCode).toBe("SIGTERM");
      expect(t.of("task_notification")).toMatchObject([{ tool_use_id: "toolu_agy_c0", status: "stopped" }]);
    } finally {
      if (p.exitCode === null && p.signalCode === null) process.kill(-p.pid, "SIGKILL");
    }
    const both = tasks([task, task], (agent, method, params) => {
      if (method === "session/prompt" && JSON.stringify(params.prompt).includes("agy-1/task-1")) both.say(agent, 1, "completed");
      return undefined;
    });
    await both.h.send("start both");
    expect(await both.stop(1, both.h)).toEqual({ stopped: true });
    expect(both.of("task_notification")).toMatchObject([{ tool_use_id: "toolu_agy_c1", status: "stopped" }]);
  });

  test("a workflow tells its phases and agents as it goes, and ends", async () => {
    const [one, two] = ["516c08ca-9984-4307-afe6-d89b4d5446cd", "36d0290c-f7c8-47c7-af1c-4544c7e737ed"];
    const t = tasks([{ name: "run_workflow", rawInput: { Description: "Review", Script: "phase('Read')" } }]);
    await t.h.send("/run-workflow review");
    expect(t.of("task_started")).toMatchObject([{ task_type: "local_workflow", description: "Review" }]);
    const last = () => t.of("task_progress").at(-1) as { description: string; workflow_progress: Record<string, unknown>[] } | undefined;
    writeFileSync(t.fileOf(0), `- [phase] Read\n- two files\n- [agent:self] left: running (${one})\n`);
    await waitFor(() => last()?.workflow_progress.length === 1);
    expect(last()).toMatchObject({ description: "Read · 0/1", workflow_progress: [{ type: "workflow_agent", label: "left", state: "running", phaseTitle: "Read" }] });
    writeFileSync(t.fileOf(0), `- [phase] Read\n- two files\n- [agent:self] left: done (${one}): "fine"\n- [phase] Check\n- [agent:self] right: error (${two}): no answer\n`);
    t.say(t.runtime.started[0], 0, "completed");
    await waitFor(() => t.of("task_notification").length > 0);
    expect(last()).toMatchObject({ description: "Check · 2/2", workflow_progress: [{ state: "done", resultPreview: '"fine"' }, { state: "error", error: "no answer", phaseTitle: "Check" }] });
    expect(t.of("task_notification")).toMatchObject([{ status: "completed", summary: "[phase] Read\ntwo files\n[phase] Check" }]);
    expect((t.of("task_notification")[0].usage as { duration_ms: number }).duration_ms).toBeGreaterThan(0);
  });

  test("a process that ends takes its tasks with it", async () => {
    const t = tasks([CRON]);
    await t.h.send("every five minutes");
    t.runtime.started[0].close(1);
    await waitFor(() => t.of("task_notification").length > 0);
    expect(t.of("task_notification")).toMatchObject([{ status: "stopped" }]);
  });

  // --- The commands of agy's terminal (see terminal_commands.ts) --------------

  const terminal = (handler: FakeAgentHandler = defaultAgent("ok"), opts: Partial<Parameters<typeof createHostAndSessionCtx>[0]> = {}) => {
    let sessions = 0;
    const runtime = new FakeRuntime(() => new FakeAcpTransport((agent, method, params) =>
      method === "session/new" ? { sessionId: `agy-${++sessions}` } : handler(agent, method, params)), brainDir);
    const asked: [string, string][] = [];
    runtime.terminalCommand = async (command, at) => {
      asked.push([command, at]);
      if (command.endsWith("nothing")) throw new Error("no such plugin");
      return "mine\tenabled\tPreToolUse\n";
    };
    const { ctx, stream, store, onStream } = createHostAndSessionCtx({ root, cwd, ...opts });
    const transport = new AgyTransport(ctx, { runtime, brainDir, timings: FAST_TIMINGS });
    const texts = (m: { message?: unknown }) => ((m.message as { content?: { text?: string }[] })?.content ?? []).map((b) => b.text ?? "").join("");
    return {
      runtime, stream, store, transport, asked,
      h: new KernelHarness(transport, stream, onStream),
      said: () => texts(stream.findLast((m) => m.type === "assistant")!),
      requests: (method: string) => runtime.started.flatMap((a) => a.requests).filter((r) => r.method === method).map((r) => r.params),
      told: () => runtime.started.flatMap((a) => a.requests).filter((r) => r.method === "session/prompt").map((r) => JSON.stringify(r.params.prompt)),
    };
  };

  function offlineAgy() {
    const calls: string[][] = [], listed: boolean[] = [];
    const endpoint = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith("models")) return Response.json({ models: [{ name: "models/gemini-4-neon" }] });
        if (!url.pathname.includes("enerateContent")) return Response.json({});
        const params = await req.json() as { systemInstruction?: unknown; contents?: { parts?: { inlineData?: { mimeType: string } }[] }[] };
        listed.push(JSON.stringify(params.systemInstruction)?.includes("fixture_slow_echo") ?? false);
        calls.push((params.contents ?? []).flatMap((c) => (c.parts ?? []).flatMap((p) => p.inlineData?.mimeType ?? [])));
        const reply = {
          candidates: [{ content: { role: "model", parts: [{ text: "Local reply." }] }, finishReason: "STOP", index: 0 }],
          usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 8, totalTokenCount: 23 },
        };
        return new Response("data: " + JSON.stringify(reply) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    const { host, ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd, model: "gemini-4-neon" });
    const off = "http://127.0.0.1:1";
    Object.assign(host.env, { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", NO_PROXY: "127.0.0.1,localhost", HTTPS_PROXY: off, HTTP_PROXY: off });
    const runtime = new AgyRuntimeManager(host, {
      autoWarm: false, adoptLegacy: false, apiKey: crypto.randomUUID(), authMode: "apiKey",
      apiBaseUrl: "http://127.0.0.1:" + endpoint.port, binaryPath: process.env.BAOCODE_AGY_TEST_BINARY,
      release: { latest: async () => { throw new Error("Offline"); } } as never,
    });
    const transport = new AgyTransport(ctx, { runtime, brainDir: runtime.brainDir });
    const h = new KernelHarness(transport, stream, onStream);
    const close = async () => {
      await transport.end();
      await runtime.stopAll();
      await endpoint.stop(true);
    };
    return { h, runtime, stream, calls, listed, close };
  }

  test.skipIf(!process.env.BAOCODE_AGY_TEST_BINARY)("real agy: slow project MCP is present on the first prompt and first resume", async () => {
    const { h, listed, close } = offlineAgy();
    try {
      const tool = join(root, "slow.ts"), starts = join(root, "starts");
      writeFileSync(tool, `
        for await (const line of console) {
          const { id, method, params } = JSON.parse(line);
          if (id == null) continue;
          if (method === "initialize") {
            require("node:fs").appendFileSync(${JSON.stringify(starts)}, "1");
            await Bun.sleep(350);
          }
          const result = method === "initialize"
            ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1" } }
            : { tools: [{ name: "fixture_slow_echo", description: "Slow", inputSchema: { type: "object", properties: {} } }] };
          console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        }`);
      const file = join(cwd, ".agents", "mcp_config.json");
      mkdirSync(dirname(file), { recursive: true });
      const original = JSON.stringify({ mcpServers: { slow: { command: process.execPath, args: [tool] } } });
      writeFileSync(file, original);
      await h.send("first");
      expect(listed).toEqual([true]);
      expect(readFileSync(starts, "utf8")).toBe("1");
      const checkCatalog = async () => {
        expect((await h.control("mcp_status")).response).toMatchObject({
          mcpServers: [{ name: "slow", scope: "project", status: "connected", tools: [{ name: "fixture_slow_echo" }] }],
        });
      };
      await checkCatalog();
      for (const enabled of [false, true]) {
        expect((await h.control("mcp_toggle", { serverName: "slow", enabled })).subtype).toBe("success");
      }
      await checkCatalog();
      expect(listed).toEqual([true]);
      await h.send("next");
      expect(listed).toEqual([true, true]);
      expect(readFileSync(starts, "utf8")).toBe("11");
      expect(readFileSync(file, "utf8")).toBe(original);
    } finally {
      await close();
    }
  }, 30_000);

  test.skipIf(!process.env.BAOCODE_AGY_TEST_BINARY)("real agy: local commands, personal plugin, target media and status", async () => {
    const { h, runtime, stream, calls, close } = offlineAgy();
    const plugin = join(root, "local-test");
    mkdirSync(plugin);
    writeFileSync(join(plugin, "plugin.json"), JSON.stringify({ name: "fixture-demo", description: "local test", version: "1.0.0" }));
    const file = join(runtime.root, "addons", "config", "plugins", "fixture-demo", "plugin.json");
    const agents = join(runtime.root, "addons", "config", "agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "local-audit.md"), "---\nname: local-audit\ndescription: local test\n---\nAnswer briefly.");
    try {
      expect(Bun.spawnSync(["git", "init", "-q"], { cwd }).exitCode).toBe(0);
      writeFileSync(join(cwd, "工作.txt"), "not tracked");
      await h.send("Hi");
      expect(calls.length).toBeGreaterThan(0);
      const n = calls.length;
      for (const cmd of ["/help", "/diff", "/agents", "/resume", "/tasks", "/model", "/permissions", "/context", "/mcp", "/usage"]) {
        expect((await h.send(cmd)).is_error).toBe(false);
      }
      expect(JSON.stringify(stream)).toContain("工作.txt");
      expect(JSON.stringify(stream)).toContain("local-audit");
      expect((await h.send("/config useG1Credits yes")).is_error).toBe(true);
      expect((await h.send("/config showTips false")).is_error).toBe(false);
      expect((await h.send("/plugin install " + plugin)).is_error).toBe(false);
      await h.send("/plugin list");
      expect(existsSync(file)).toBe(true);
      expect(calls).toHaveLength(n);
      writeFileSync(join(cwd, "clip.wav"), Buffer.alloc(64, 2));
      writeFileSync(join(cwd, "录音.wav"), Buffer.alloc(64, 2));
      await h.send("mail@clip.wav");
      expect(calls.slice(n).flat()).toHaveLength(0);
      await h.send("听 @录音.wav");
      expect(calls.slice(n).flat()).toContain("audio/wav");
    } finally {
      await close();
    }
  }, 60_000);

  test("unsupported terminal menus do not become messages or take over custom skills", async () => {
    const t = terminal((agent, method, params) => {
      if (method === "session/prompt") {
        agent.say(String(params.sessionId), {
          sessionUpdate: "available_commands_update",
          availableCommands: ["usage", "swarm", "plan", "compact", "goal", "learn", "browser", "grill-me",
            "agy-customizations", "antigravity-guide", "run-workflow"].map((name) => ({ name, description: name })),
        });
      }
      return defaultAgent("ok")(agent, method, params);
    });
    await t.h.send("start");
    const update = t.stream.findLast((m) => m.subtype === "commands_changed");
    expect(update?.commands).toContainEqual(expect.objectContaining({ name: "goal", subcommands: ["pause", "resume", "edit", "clear"] }));
    const words = "btw clear config diff effort exit fork help mcp model permissions plan plugin resume rewind add-dir agents artifact detach hooks open skills tasks boost credentials projects remote-control teamwork changelog context copy credits feedback keybindings logout migrate-agent-settings rename statusline theme thinking title voice new settings quit branch plugins switch conversation undo creds quota";
    for (const word of words.split(" ")) await t.h.send("/" + word);
    expect(t.told()).toHaveLength(1);
    await t.h.send("/usage");
    expect(t.told()).toHaveLength(2);
  });

  test("local menu commands never reach a model and model changes use the ACP session", async () => {
    const t = terminal();
    t.runtime.cachedModels = [{ id: "local", label: "Local", efforts: ["low", "high"] }];
    await t.h.send("hello");
    for (const command of ["/help", "/agents", "/tasks", "/model", "/model local", "/effort high", "/permissions",
      "/mcp", "/context", "/voice", "/projects", "/diff", "/logout", "/usage", "/artifact"]) {
      await t.h.send(command);
    }
    expect(t.told()).toHaveLength(1);
    expect(t.requests("session/set_config_option")).toEqual(expect.arrayContaining([
      expect.objectContaining({configId:"model",value:"local"}),
      expect.objectContaining({configId:"thought_level",value:"high"}),
    ]));
    expect((await t.h.send("/effort unavailable")).is_error).toBe(true);
    const bot = terminal(undefined, { approvesAll: true });
    expect((await bot.h.send("/plugin install anything")).is_error).toBe(true);
    expect(bot.asked).toEqual([]);
    expect(bot.told()).toEqual([]);
  });

  test("agy's terminal commands are in the menu, and what it answers without a model shows in the chat alone", async () => {
    const t = terminal();
    const { commands } = (await t.h.control("initialize")).response as { commands: { name: string; builtin: boolean }[] };
    expect(commands.filter((c) => c.builtin).map((c) => c.name)).toEqual(expect.arrayContaining(["clear", "add-dir", "hooks", "skills", "plugin", "credits"]));

    const first = await t.h.send("/hooks");
    expect(first).toMatchObject({ subtype: "success", usage: { input_tokens: 0 } });
    expect(t.said()).toBe("- **mine** · enabled · PreToolUse");
    await t.h.send("/plugins");
    expect((await t.h.send("/plugin install nothing")).is_error).toBe(true);
    expect(t.said()).toBe("`/plugin install nothing`: no such plugin");
    expect(t.asked).toEqual([["/hooks", cwd], ["/plugin list", cwd], ["/plugin install nothing", cwd]]);
    expect(t.runtime.started).toHaveLength(0);

    // The app tells the model of a conversation so far what it has not seen: of these there is nothing to tell.
    await t.h.send("hello", { _handoff: { syncedUuid: null, reminder: "<system-reminder>/hooks mine enabled</system-reminder>" } });
    expect(t.told()).toEqual([JSON.stringify([{ type: "text", text: "hello" }])]);
  });

  test("/clear begins again with nothing, and nothing of before is told", async () => {
    const t = terminal();
    await t.h.send("/goal say the word RAMBUTAN");
    await t.h.send("/new");
    expect(t.store.chain.findLast((e) => e.type === "attachment")?.attachment).toMatchObject({ type: "goal_status", met: true });
    expect(t.said()).toContain("The context is empty");
    expect(t.stream.findLast((m) => m.subtype === "context_usage")).toMatchObject({ usage: { totalTokens: 0 } });
    expect(t.store.chain.find((e) => e.subtype === "compact_boundary")).toMatchObject({ parentUuid: null, compactMetadata: { trigger: "clear" } });
    await t.h.send("which word?");
    await t.h.send("sure?");
    expect(t.told().map((p) => p.includes("RAMBUTAN"))).toEqual([true, false, false]);
    expect(t.requests("session/prompt").map((p) => p.sessionId)).toEqual(["agy-1", "agy-2", "agy-2"]);
  });

  test("/skills reload has agy read them anew", async () => {
    const t = terminal();
    await t.h.send("hi");
    await t.h.send("/skills");
    expect(t.runtime.started[0].ended).toBe(false);
    await t.h.send("/skills reload");
    expect(t.runtime.started[0].ended).toBe(true);
    expect(t.asked).toEqual([["/skills", cwd], ["/skills", cwd]]);
  });

  test("/config changes a setting of agy's, for its next start", async () => {
    const t = terminal();
    const set: [string, unknown][] = [];
    const values = new Map<string, unknown>([["agentMode", "auto"], ["colorScheme", "terminal"], ["useG1Credits", false]]);
    t.runtime.terminalCommand = async () => Array.from(values, ([k, v]) => k + "\t" + v).join("\n");
    t.runtime.setSetting = async (key, value) => {
      set.push([key, value]);
      values.set(key, value);
    };
    await t.h.send("hi");
    await t.h.send("/config useG1Credits true");
    expect(t.said()).toBe("- **useG1Credits** · true");
    expect(t.runtime.started[0].ended).toBe(true);
    await t.h.send("/settings colorScheme tokyo night");
    await t.h.send("/config useG1Credits");
    expect(t.said()).toBe("- **useG1Credits** · true");
    expect((await t.h.send("/config useG1Credits yes")).is_error).toBe(true);
    await t.h.send("/config useG2Credits true");
    expect(t.said()).toContain("No such setting: `useG2Credits`");
    expect(set).toEqual([["useG1Credits", true], ["colorScheme", "tokyo night"]]);
  });

  test("/add-dir gives the conversation another folder from its next message on", async () => {
    const other = join(root, "other");
    mkdirSync(other);
    const t = terminal();
    await t.h.send("hi");
    await t.h.send("/add-dir ../nowhere");
    expect(t.said()).toContain("No such folder");
    await t.h.send('/add-dir "../other"');
    expect(t.said()).toBe(`Added to the workspace: \`${other}\`.`);
    await t.h.send("go on");
    expect(t.requests("session/new")[0]).not.toHaveProperty("additionalDirectories");
    expect(t.requests("session/resume")).toMatchObject([{ sessionId: "agy-1", additionalDirectories: [other] }]);
  });

  test("/rename and /artifact; and one typed while agy works waits for its turn", async () => {
    const release = deferred<void>();
    const t = terminal(async (agent, method, params) => {
      if (method === "session/prompt") await release.promise;
      return defaultAgent("ok")(agent, method, params);
    });
    const working = t.h.send("work");
    await waitFor(() => t.told().length === 1);
    t.transport.write({ type: "user", uuid: "q1", priority: "now", message: { role: "user", content: "/rename Pears" } });
    await Bun.sleep(30);
    expect(t.told()).toHaveLength(1);
    release.resolve();
    await working;
    await waitFor(() => t.h.results.length === 2);
    expect(t.stream.find((m) => m.subtype === "session_title_changed")).toMatchObject({ title: "Pears" });
    expect(t.said()).toBe("Renamed to “Pears”.");

    await t.h.send("/artifact");
    expect(t.said()).toBe("Nothing here yet.");
    for (const name of ["plan.md", "plan.md.metadata.json", "scratch/x.py", ".system_generated/logs/t.jsonl", "shots/a.png"]) {
      mkdirSync(dirname(join(brainDir, "agy-1", name)), { recursive: true });
      writeFileSync(join(brainDir, "agy-1", name), "x");
    }
    await t.h.send("/artifact");
    expect(t.said().split("\n").sort()).toEqual([`- [a.png](<${join(brainDir, "agy-1", "shots/a.png")}>)`, `- [plan.md](<${join(brainDir, "agy-1", "plan.md")}>)`]);
  });

  test("agy's own word goes, once it takes one of them over ACP itself", async () => {
    const t = terminal((agent, method, params) => {
      if (method === "session/prompt") agent.say(String(params.sessionId), { sessionUpdate: "available_commands_update", availableCommands: [{ name: "hooks", description: "Its own" }] });
      return defaultAgent("ok")(agent, method, params);
    });
    await t.h.send("hi");
    await t.h.send("/hooks");
    expect(t.asked).toEqual([]);
    expect(t.told()[1]).toContain("/hooks");

    // The next chat has not told us it handles /hooks via ACP.
    const other = terminal(undefined, { sessionId: "87654321-1111-2222-3333-444444444444" });
    await other.h.send("/hooks");
    expect(other.asked).toEqual([["/hooks", cwd]]);
    expect(other.told()).toHaveLength(0);

    t.runtime.started[0].say("agy-1", { sessionUpdate: "available_commands_update", availableCommands: [] });
    await t.h.send("/hooks");
    expect(t.asked).toEqual([["/hooks", cwd]]);
    expect(t.told()).toHaveLength(2);
  });

  // --- Videos and recordings (see media.ts) -----------------------------------

  test("a video the message names goes with it for the model to watch, and is not kept on record", async () => {
    writeFileSync(join(cwd, "clip.mp4"), "moving");
    const t = terminal();
    await t.h.send("what is in @clip.mp4?");
    const [first] = t.requests("session/prompt").map((p) => p.prompt as Record<string, unknown>[]);
    const blob = Buffer.from("moving").toString("base64");
    expect(first).toEqual([
      { type: "text", text: expect.stringContaining("@clip.mp4, attached by the user") },
      { type: "resource", resource: { uri: pathToFileURL(join(cwd, "clip.mp4")).href, mimeType: "video/mp4", blob } },
      { type: "text", text: "what is in @clip.mp4?" },
    ]);
    expect(JSON.stringify(t.store)).not.toContain(blob);
    await t.h.send("and now?");
    expect(t.told()[1]).not.toContain(blob); // agy has it.

    for (const opts of [
      { mcpServers: [{ name: "remote", type: "http" as const, url: "http://127.0.0.1:1" }] },
      { brief: { files: [], skills: [], ownPrompt: true } },
      { approvesAll: true },
    ]) {
      const other = terminal(undefined, opts);
      await other.h.send("see @clip.mp4");
      expect(other.told()[0]).not.toContain(blob);
    }

    // Claude cannot watch one, nor can a file of another machine be read here.
    const claude = terminal(undefined, { model: "claude-sonnet-5-5" });
    await claude.h.send("what is in @clip.mp4?");
    expect(claude.told()[0]).not.toContain(blob);
    const { ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
    ctx.workspace = { folders: [], tools: [] };
    const runtime = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("ok")));
    await new KernelHarness(new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS }), stream, onStream).send("what is in @clip.mp4?");
    expect(JSON.stringify(runtime.started[0].requests)).not.toContain(blob);
  });

  test("one sent while agy works waits for a turn of its own, as it has to be got ready", async () => {
    writeFileSync(join(cwd, "memo.m4a"), "spoken");
    const release = deferred<void>();
    const t = terminal(async (agent, method, params) => {
      if (method === "session/prompt") await release.promise;
      return defaultAgent("ok")(agent, method, params);
    });
    const working = t.h.send("work");
    await waitFor(() => t.told().length === 1);
    t.transport.write({ type: "user", uuid: "q1", priority: "now", message: { role: "user", content: "listen: @memo.m4a" } });
    await Bun.sleep(30);
    expect(t.told()).toHaveLength(1);
    release.resolve();
    await working;
    await waitFor(() => t.told().length === 2);
    expect((t.requests("session/prompt")[1].prompt as Record<string, unknown>[])[1]).toEqual({ type: "audio", mimeType: "audio/mp4", data: Buffer.from("spoken").toString("base64") });
  });

  // --- MCP servers and Auto mode ---------------------------------------------

  /** A conversation with agy's own servers `names`, whose agy answers for them as told. */
  const mcp = (names: string[], opts: Parameters<typeof terminal>[1] = {}) => {
    const t = terminal(undefined, opts);
    t.runtime.ownServers = names.map((name) => ownServer(name));
    const states: Record<string, Record<string, unknown>> = {};
    const rpc: [string, object][] = [];
    const makeAgent = (t.runtime as unknown as { makeAgent: () => FakeAcpTransport }).makeAgent;
    (t.runtime as unknown as { makeAgent: () => FakeAcpTransport }).makeAgent = () => Object.assign(makeAgent(), { pid: 77 });
    t.runtime.askAgy = async (pid, method, body) => {
      expect(pid).toBe(77);
      if (method === "GetMcpServerStates") return { states: Object.entries(states).map(([serverName, state]) => ({ spec: { serverName }, ...state })) };
      rpc.push([method, body]);
      if (method === "StartMcpOAuthSignIn") return { authUrl: "https://example.com/authorize", mode: "PLUGIN_AUTH_SIGN_IN_MODE_PASTE" };
      if (JSON.stringify(body).includes("wrong")) throw new Error("no such code");
      return {};
    };
    const status = async () => {
      const { mcpServers } = (await t.h.control("mcp_status")).response as { mcpServers: { name: string; status: string; error?: string; tools: { name: string }[] }[] };
      return Object.fromEntries(mcpServers.map((s) => [s.name, [s.status, s.error, ...s.tools.map((tool) => tool.name)].filter(Boolean).join(" ")]));
    };
    return { ...t, states, rpc, status };
  };

  test("agy's own MCP servers are listed as it has them, switched and started anew; the app's own are heard of again", async () => {
    const mine = { name: "docs", type: "http" as const, url: "http://127.0.0.1:1/docs" };
    const t = mcp(["pp_good", "pp_bad", "pp_late"], { mcpServers: [mine] });
    t.runtime.ownServers[0].tools = ["ping"];
    expect(await t.status()).toEqual({ pp_good: "connected ping", pp_bad: "pending", pp_late: "pending" }); // No agy yet: as last heard.
    await t.h.send("hi");
    Object.assign(t.states, { pp_good: { status: "MCP_SERVER_STATUS_READY" }, pp_bad: { status: "MCP_SERVER_STATUS_ERROR", error: "no such program" }, docs: {} });
    expect(await t.status()).toEqual({ pp_good: "connected ping", pp_bad: "failed no such program", pp_late: "pending" });
    expect((await t.h.control("mcp_reconnect", { serverName: "pp_bad" })).subtype).toBe("success");
    expect(t.rpc).toEqual([["RefreshMcpServers", { serverName: "pp_bad" }]]);
    expect(t.runtime.started[0].ended).toBe(false);

    expect((await t.h.control("mcp_toggle", { serverName: "pp_good", enabled: false })).subtype).toBe("success");
    expect(t.runtime.started[0].ended).toBe(true); // agy reads it as it starts.
    expect(await t.status()).toMatchObject({ pp_good: "disabled" });
    expect((await t.h.control("mcp_reconnect", { serverName: "pp_bad" })).subtype).toBe("success"); // It starts anew anyway.
    expect(t.rpc).toHaveLength(1);
    expect((await t.h.control("mcp_toggle", { serverName: "docs", enabled: false })).subtype).toBe("error");

    await t.h.send("still there?");
    await t.h.control("mcp_servers_changed", { mcpServers: [] });
    await t.h.send("and now?");
    const given = [...t.requests("session/new"), ...t.requests("session/resume")].map((r) => (r.mcpServers as { name: string }[]).map((s) => s.name));
    expect(given).toEqual([["docs"], ["docs"], []]);
  });

  test("project MCP waits for the live catalog and ignores another project's same-named tools", async () => {
    const t = mcp(["here", "broken"]);
    for (const server of t.runtime.ownServers) Object.assign(server, { scope: "project", tools: ["stale"] });
    expect(await t.status()).toEqual({ here: "pending", broken: "pending" });
    t.states.here = { status: "MCP_SERVER_STATUS_PENDING" };
    t.states.broken = { status: "MCP_SERVER_STATUS_ERROR", error: "Failed to contact https://host/?token=secret" };
    const ask = t.runtime.askAgy!;
    let attempts = 0;
    t.runtime.askAgy = async (...args) => {
      if (args[1] === "GetMcpServerStates" && ++attempts === 1) throw new Error("daemon is starting");
      return ask(...args);
    };
    const first = t.h.send("hi");
    await waitFor(() => t.requests("session/new").length === 1);
    await Bun.sleep(75);
    expect(t.told()).toHaveLength(0);
    t.states.here = { status: "MCP_SERVER_STATUS_READY", tools: [{ name: "ping", description: "private" }] };
    await first;
    expect(attempts).toBeGreaterThan(1);
    expect(t.runtime.projectMcp).toEqual([["here", "broken"]]);
    expect(t.told()).toHaveLength(1);
    expect(await t.status()).toEqual({ here: "connected ping", broken: "failed Antigravity did not reach it." });
    delete t.states.broken;
    t.states.here.tools = [];
    expect(await t.status()).toEqual({ here: "connected", broken: "failed Antigravity did not reach it." });
    expect((await t.h.control("mcp_reconnect", { serverName: "broken" })).subtype).toBe("success");
    expect(t.runtime.started[0].ended).toBe(true);
    expect(await t.status()).toEqual({ here: "pending", broken: "pending" });
  });

  test("project MCP startup excludes remote, unattended and host-owned servers", async () => {
    const http = (name: string) => ({ name, type: "http" as const, url: "http://127.0.0.1:1" });
    for (const opts of [{ approvesAll: true }, { brief: { files: [], skills: [], ownPrompt: true } },
      { mcpServers: [http("remote")] }, { mcpServers: [http("here")] }, { sdkServers: ["here"] }]) {
      const t = mcp(["here"], opts);
      t.runtime.ownServers[0].scope = "project";
      await t.h.send("hi");
      expect(t.runtime.projectMcp).toEqual([[]]);
      await t.transport.end();
    }
  });

  test("re-enabling project MCP restores the session without sending a synthetic prompt", async () => {
    const t = mcp(["here"]);
    t.runtime.ownServers[0].scope = "project";
    t.states.here = { status: "MCP_SERVER_STATUS_READY", tools: [{ name: "ping" }] };
    await t.h.send("start");
    const toggle = (enabled: boolean) => t.h.control("mcp_toggle", { serverName: "here", enabled });
    expect((await toggle(false)).subtype).toBe("success");
    expect(await t.status()).toEqual({ here: "disabled" });
    await t.h.send("off");
    expect((await toggle(true)).subtype).toBe("success");
    expect(await t.status()).toEqual({ here: "connected ping" });
    expect(t.told()).toHaveLength(2);
    await t.h.send("first after enabling");
    expect(t.runtime.projectMcp).toEqual([["here"], [], ["here"]]);
    expect(t.told()).toHaveLength(3);
  });

  test("signing in brings an idle conversation's agy back, and keeps it until the code is there", async () => {
    const t = mcp(["linear_linear"]);
    await t.h.send("hi");
    await t.h.control("mcp_servers_changed", { mcpServers: [] });
    expect(t.runtime.started[0].ended).toBe(true);
    let paste = (_: Record<string, unknown>) => {};
    const pasted = new Promise<Record<string, unknown>>((resolve) => (paste = resolve));
    const kernel = (t.transport as unknown as { kernel: { request: (subtype: string) => Promise<Record<string, unknown>> } }).kernel;
    kernel.request = () => pasted;
    expect((await t.h.control("mcp_authenticate", { serverName: "linear_linear" })).subtype).toBe("success");
    expect(t.runtime.started).toHaveLength(2);
    await t.h.control("mcp_servers_changed", { mcpServers: [] });
    expect(t.runtime.started[1].ended).toBe(false);
    paste({ action: "accept", content: { code: "c0de" } });
    await waitFor(() => t.runtime.started[1].ended);
    expect(t.rpc.map(([method]) => method)).toEqual(["StartMcpOAuthSignIn", "CompleteMcpOAuth", "RefreshMcpServers"]);
  });

  test("the user signs in to one of agy's own by a page, whose code they are asked for", async () => {
    const t = mcp(["linear_linear"]);
    await t.h.send("hi");
    t.states.linear_linear = { status: "MCP_SERVER_STATUS_ERROR", error: "Unauthorized", authUrl: "https://example.com/authorize" };
    expect(await t.status()).toEqual({ linear_linear: "needs-auth" });
    const answers = [{ action: "cancel" }, { action: "accept", content: { code: "wrong" } }, { action: "accept", content: { code: " c0de\n" } }];
    t.h.onControlRequest = (req) => (req.subtype === "elicitation" ? answers.shift() : undefined);
    for (let n = 1; n <= 3; n++) {
      expect((await t.h.control("mcp_authenticate", { serverName: "linear_linear" })).response).toEqual({ authUrl: "https://example.com/authorize" });
      await waitFor(() => answers.length === 3 - n);
      await Bun.sleep(5);
    }
    expect(t.h.asked.find((r) => r.subtype === "elicitation")).toMatchObject({ mcp_server_name: "linear_linear", mode: "form", requested_schema: { required: ["code"] } });
    const start = ["StartMcpOAuthSignIn", { serverName: "linear_linear" }];
    const complete = (authorizationCode: string) => ["CompleteMcpOAuth", { serverName: "linear_linear", authorizationCode }];
    expect(t.rpc as unknown[]).toEqual([start, start, complete("wrong"), start, complete("c0de"), ["RefreshMcpServers", { serverName: "linear_linear" }]]);
    expect(t.stream.filter((m) => m.subtype === "informational").map((m) => m.content)).toEqual(["Not signed in to linear_linear: no such code"]);
  });

  test("agy is told where its folder is here, but not of a project of another machine", async () => {
    const prompts: string[] = [];
    for (const tools of [undefined, []]) {
      const { ctx, stream, onStream } = createHostAndSessionCtx({ root, cwd });
      ctx.workspace = { folders: [], tools };
      const runtime = new FakeRuntime(() => new FakeAcpTransport(defaultAgent("ok")));
      runtime.localNotes = ["Your folder is /here."];
      await new KernelHarness(new AgyTransport(ctx, { runtime, timings: FAST_TIMINGS }), stream, onStream).send("hi");
      prompts.push(JSON.stringify(runtime.started[0].requests.find((r) => r.method === "session/new")));
    }
    expect(prompts.map((p) => p.includes("Your folder is /here."))).toEqual([true, false]);
  });

  test("Auto mode is agy's own: it reviews commands, and files of the project need no asking", async () => {
    const outside = join(root, "elsewhere.txt");
    const answers: unknown[] = [];
    let refuses = false;
    const t = terminal(async (agent, method, params) => {
      if (method === "session/set_mode" && refuses && params.modeId === "auto") throw Object.assign(new Error("not here"), { code: -32602 });
      if (method !== "session/prompt") return defaultAgent("ok")(agent, method, params);
      const ask = async (toolCall: Record<string, unknown>, autoReview: Record<string, unknown>) =>
        answers.push(((await agent.ask("session/request_permission", {
          sessionId: "agy-1",
          toolCall,
          options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }],
          _meta: { antigravity: { autoReview } },
        })) as { outcome: { optionId?: string } }).outcome.optionId);
      const rule = { trigger: { type: "effective_grant", detail: "write_file(*)" } };
      const n = answers.length;
      await ask({ toolCallId: `w${n}`, kind: "edit", name: "write_to_file", rawInput: { TargetFile: join(cwd, "new", "a.txt"), CodeContent: "a" } }, rule);
      await ask({ toolCallId: `x${n}`, kind: "edit", name: "write_to_file", rawInput: { TargetFile: outside, CodeContent: "b" } }, rule);
      await ask({ toolCallId: `c${n}`, kind: "execute", name: "run_command", rawInput: { CommandLine: "rm -rf ~" } }, { trigger: { type: "model_review", detail: "It deletes the home folder." } });
      return { stopReason: "end_turn" };
    }, { permissionMode: "auto" });
    t.h.allow = false;
    await t.h.send("write them");
    expect(t.requests("session/set_mode")).toMatchObject([{ modeId: "auto" }]);
    expect(answers).toEqual(["yes", "no", "no"]);
    const asked = () => t.h.asked.filter((r) => r.subtype === "can_use_tool").map((r) => [r.tool_name, r.decision_reason]);
    expect(asked()).toEqual([["Write", undefined], ["Bash", "It deletes the home folder."]]);

    // An account agy has none for: said once, and it goes on as with edits approved.
    refuses = true;
    await t.h.control("set_permission_mode", { mode: "default" });
    await t.h.control("set_permission_mode", { mode: "auto" });
    await t.h.control("set_permission_mode", { mode: "plan" });
    await t.h.control("set_permission_mode", { mode: "auto" });
    expect(t.stream.filter((m) => JSON.stringify(m).includes("no Auto mode"))).toHaveLength(1);
  });
});
