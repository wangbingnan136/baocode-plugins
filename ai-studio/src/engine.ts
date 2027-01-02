import { parseCliArgs, type KernelHostContext, type ModelListResult } from "@baocode/kernel-sdk";
import {
  AgyRuntimeManager, AgyTransport, ORCHESTRATOR, PLANNERS, EXECUTORS,
  toModelListResult, plannerOptions,
} from "../vendor/agy-engine.mjs";
import {
  ensureIsolatedGeminiDir, probeAgyModels, probeAgyVersion, resolveAgyBinary,
  type AgyModelsMap, type AgyVersionProbeResult,
} from "./agy-cli.ts";
import { buildStudioModelList, filterAcpConfigOptions, stripEffortSuffix } from "./models.ts";
import { executableId, fingerprint, Probes } from "./probes.ts";
import { acquireStudioUse } from "../vendor/magpie-studio/studio-updates.mjs";
import type { StudioBackendManager, StudioConnection } from "./studio-backend.ts";
import type { CreateAiStudioKernelOptions } from "./index.ts";

function engineConfig(ctx: KernelHostContext, remoteOnly = false): Record<string, unknown> & {
  orchestratorPlanner: string;
  orchestratorExecutor: string;
} {
  return {
    ...ctx.config,
    ...(remoteOnly ? {addons: {}, autoWarm: false, agent: ""} : {}),
    keepWarm: ctx.config.keepWarm === true,
    orchestratorPlanner: String(ctx.config.orchestratorPlanner || "gemini-4-neon:xhigh"),
    orchestratorExecutor: String(ctx.config.orchestratorExecutor || "gemini-4-neon:high"),
  };
}

function extraArgs(ctx: KernelHostContext): string[] {
  const args = parseCliArgs(typeof ctx.config.extraArgs === "string" ? ctx.config.extraArgs : "");
  for (const arg of args) {
    if (/^--?(?:gemini-dir|app-data-dir|cli-dir-name|cloud-code-endpoint|settings|model|dangerously-skip-permissions|disable-telemetry|sandbox=false|login|use-stubby-auth)(?:=|$)/i.test(arg.replaceAll("_", "-"))) {
      throw new Error("This agy argument conflicts with plugin isolation or permissions: " + arg.split("=")[0]);
    }
  }
  return args;
}

function asModels(list: ModelListResult) {
  return list.models.map(({id, label}) => ({
    id, label: typeof label === "string" ? label : id,
    efforts: list.effortsByModel?.[id]?.map(o => o.id) ?? [],
  }));
}

function supports(list: ModelListResult, model: string, effort?: string | null) {
  return list.models.some(m => m.id === model) &&
    (!effort || !!list.effortsByModel?.[model]?.some(o => o.id === effort));
}

function checkPair(list: ModelListResult, config: ReturnType<typeof engineConfig>, effort: string | null) {
  for (const [name, roles] of [[effort || config.orchestratorPlanner, PLANNERS], [config.orchestratorExecutor, EXECUTORS]] as const) {
    const [id, level, extra] = name.split(":");
    if (extra !== undefined || !level || !roles.includes(id) || !supports(list, id, level)) {
      throw new Error("AI Studio cannot run this Orchestrator selection: " + name);
    }
  }
}

function picker(ctx: KernelHostContext, list: ModelListResult) {
  const models = asModels(list);
  const result: ModelListResult = {...list, defaultContexts: toModelListResult(models).defaultContexts};
  try {
    checkPair(list, engineConfig(ctx), null);
    result.models = [...list.models, {id: ORCHESTRATOR, label: "Orchestrator"}];
    result.effortsByModel = {...list.effortsByModel, [ORCHESTRATOR]: plannerOptions(models, ctx.locale)};
  } catch { /* A backend may only serve one role. */ }
  return result;
}

export class StudioRuntime extends AgyRuntimeManager {
  private readonly args: string[];
  private choices: ModelListResult = {models: []};
  readonly config: ReturnType<typeof engineConfig>;
  readonly provider = {
    id: "ai-studio",
    remoteOnly: false,
    localTitle: false,
    assignTitle: async (pid: number | undefined, sessionId: string, existing?: string, text = "") => {
      const first = text.split(/[\r\n]/, 1)[0].trim();
      const sensitive = /authorization|bearer|cookie|passw(?:or)?d|api[_ -]?key|token|secret|密钥|密码|[a-z0-9_-]{32,}/i.test(first);
      const title = existing || (first && !sensitive ? [...first.slice(0, 100)].slice(0, 48).join("") : "AI Studio");
      // Some CLI builds have no local service. A missing title must never block the prompt.
      if (pid) await this.askAgy(pid, "UpdateConversationAnnotations", {
        cascadeId: sessionId, annotations: {title}, mergeAnnotations: true,
      }, 100).catch(() => {});
      return title;
    },
    select: (model?: string, level?: string) => this.select(model, level),
    available: (raw: unknown) => {
      const models = this.cachedModels;
      const allowed = new Set(models.map(m => m.id));
      const options = filterAcpConfigOptions(raw, allowed, false).model?.options;
      return options?.map(o => ({id:o.id, label:String(o.label)})) ?? models;
    },
    check: (model: string | null, effort: string | null) => {
      if (model === ORCHESTRATOR) return checkPair(this.choices, this.config, effort);
      if (!model || !supports(this.choices, model, effort)) {
        throw new Error("AI Studio and agy do not both support " + [model, effort].filter(Boolean).join(" / ") + ".");
      }
    },
    ready: async () => {
      const {list, localTitle} = await this.directory();
      this.choices = list;
      this.provider.localTitle = localTitle;
    },
    acquire: (signal?: AbortSignal) => this.useBackend(signal),
    onClose: (session: AgyTransport) => this.release(session),
  };

  constructor(
    host: KernelHostContext, file: string, conn: StudioConnection, private readonly remoteOnly: boolean,
    private readonly probe: () => Promise<AgyVersionProbeResult>,
    private readonly directory: () => Promise<{list: ModelListResult; localTitle: boolean}>,
    private readonly release: (session: AgyTransport) => void,
  ) {
    const config = engineConfig(host, remoteOnly);
    super({...host, config, reportStatusUpdated() {}, reportQuotaUpdated() {}, reportModelsUpdated() {}}, {
      root: host.pluginDataDir, home: ensureIsolatedGeminiDir(host.pluginDataDir, remoteOnly),
      binaryPath: file, authMode: "apiKey", apiBaseUrl: conn.origin, apiKey: conn.apiKey,
      forceFileTokenStorage: true, adoptLegacy: false,
      inUse: () => AgyTransport.running.size > 0,
    });
    this.config = config;
    this.provider.remoteOnly = remoteOnly;
    this.useBackend = conn.dataDir
      ? signal => acquireStudioUse({dataDir: conn.dataDir!, timeoutMs: 5_000, signal})
      : () => undefined;
    this.args = remoteOnly ? [] : extraArgs(host);
  }

  private readonly useBackend: (signal?: AbortSignal) => Promise<() => void> | undefined;

  override async version() {
    const result = await this.probe();
    if (!result.version || result.error) throw new Error(result.error || "Unable to identify agy CLI.");
    return result.version;
  }

  override get cachedModels() { return asModels(this.choices); }

  update(ctx: KernelHostContext) {
    const previous = this.config.addons;
    for (const key of Object.keys(this.config)) delete this.config[key];
    Object.assign(this.config, engineConfig(ctx, this.remoteOnly));
    this.dropSpare();
    if (JSON.stringify(previous) !== JSON.stringify(this.config.addons)) void this.handleAddonsChanged();
  }

  override acpArgumentsFor(dir: string, addons = false, addonsDir?: string) {
    return [...super.acpArgumentsFor(dir, addons, addonsDir), ...this.args];
  }

  select(raw?: string, level?: string) {
    const requested = raw && raw !== "default" ? raw : this.choices.models[0]?.id;
    if (!requested) throw new Error("No compatible AI Studio models.");
    const model = stripEffortSuffix(requested);
    const suffix = requested !== model ? requested.slice(model.length + 1) : null;
    const offered = this.choices.effortsByModel?.[model] ?? [];
    const preferred = offered.find(o => o.id === "high") ?? offered[0];
    let effort = level && level !== "default" ? level : suffix ?? preferred?.id ?? null;
    if (model === ORCHESTRATOR && effort && !effort.includes(":")) {
      effort = this.config.orchestratorPlanner.split(":")[0] + ":" + effort;
    }
    if (suffix && suffix !== effort) throw new Error("Conflicting agy thinking levels.");
    this.provider.check(model, effort);
    return {model, effort: effort ?? undefined};
  }
}

export class StudioEngine {
  private readonly versions = new Probes<AgyVersionProbeResult>(300_000, v => !!v.version && !v.error);
  private readonly cliModels = new Probes<AgyModelsMap>(300_000);
  private readonly connections = new Probes<StudioConnection>(5_000);
  private readonly runtimes = new Map<string, StudioRuntime>();
  private readonly counts = new Map<string, number>();
  private readonly sessions = new Map<AgyTransport, StudioRuntime>();
  private readonly retiring = new Set<StudioRuntime>();
  private lastProfile?: string;
  private generation = 0;
  private auxiliary = 0;
  private closed = false;

  constructor(private readonly backend: StudioBackendManager, private readonly options: CreateAiStudioKernelOptions) {
    backend.isBusy = () => this.auxiliary > 0 || [...this.sessions.keys()].some(t => t.busy);
  }

  private key(ctx: KernelHostContext) {
    const {binaryPath, extraArgs, proxy, externalBaseUrl, terminalSandbox, agent} = ctx.config;
    return fingerprint(ctx.pluginDataDir, this.backend.resolveDataDir(ctx), binaryPath, extraArgs,
      proxy, externalBaseUrl, terminalSandbox, agent, ctx.secrets.externalApiKey, ctx.proxyEnv);
  }

  binary(ctx: KernelHostContext) { return (this.options.resolveBinary ?? resolveAgyBinary)(ctx); }

  version(ctx: KernelHostContext, file: string) {
    return this.versions.get(executableId(file), () => (this.options.probeVersion ?? probeAgyVersion)(file, ctx.env, 5_000));
  }

  count(ctx: KernelHostContext) { return this.counts.get(this.key(ctx)) ?? 0; }

  private checkProfile(ctx: KernelHostContext, profile: string, generation: number) {
    if (this.closed || generation !== this.generation || this.key(ctx) !== profile) {
      throw new Error("AI Studio configuration changed. Reopen the conversation to use the new settings.");
    }
  }

  private async connect(ctx: KernelHostContext, refresh = false) {
    if (this.closed) throw new Error("AI Studio is shutting down.");
    await this.backend.idleBackend();
    return this.connections.get(this.key(ctx), () => this.backend.ensureReady(ctx), refresh);
  }

  private async catalog(ctx: KernelHostContext, file: string, conn: StudioConnection, refresh = false, display = false) {
    const id = fingerprint(executableId(file), conn.origin, conn.apiKey, conn.dataDir);
    const probe = () => this.cliModels.get(id, async () => {
      const models = await (this.options.probeModels ?? probeAgyModels)({
        executable: file, apiKey: conn.apiKey, apiBaseUrl: conn.origin, env: ctx.env,
      });
      if (!models?.size) throw new Error("Cannot verify models with agy. Check the configured CLI.");
      return models;
    }, refresh);
    // Cold conversations get an authoritative confirmation from the sending ACP session.
    const [studioModels, cached] = await Promise.all([
      this.backend.listModels(conn, undefined, refresh), display ? probe() : this.cliModels.peek(id),
    ]);
    const agyModels = cached ?? (studioModels.some(m => !m.thinkingLevels.length) ? await probe() : undefined);
    const list = buildStudioModelList({studioModels, agyModels,
      showAllAgyModels: display && ctx.config.showAllAgyModels === true});
    if (!list.models.length) throw new Error("No compatible models or thinking levels between AI Studio and agy.");
    // agy 1.6.7 requests Flash Lite separately even when the gateway has no such model.
    return {list, localTitle: !studioModels.some(m => m.id === "gemini-3.1-flash-lite")};
  }

  async models(ctx: KernelHostContext, refresh = false) {
    const generation = this.generation, profile = this.key(ctx);
    const file = this.binary(ctx).path;
    if (!file) throw new Error("Set the agy CLI path in Plugins → AI Studio.");
    const conn = await this.connect(ctx, refresh);
    this.checkProfile(ctx,profile,generation);
    const [{list}, snapshot] = await Promise.all([
      this.catalog(ctx, file, conn, refresh, true),
      this.backend.getSnapshot(ctx, {refresh}),
    ]);
    this.checkProfile(ctx,profile,generation);
    this.counts.set(profile, list.models.length);
    if (this.counts.size > 8) this.counts.delete(this.counts.keys().next().value!);
    return picker(ctx, {...list, account: snapshot.poolUserLabel});
  }

  async runtime(ctx: KernelHostContext, remoteOnly = false, explicitModel?: string) {
    const generation = this.generation;
    const file = this.binary(ctx).path;
    if (!file) throw new Error("Set the agy CLI path in Plugins → AI Studio.");
    const profile = this.key(ctx);
    this.lastProfile = profile;
    const conn = await this.connect(ctx);
    const id = fingerprint(profile, executableId(file), conn.origin, conn.apiKey, remoteOnly);
    const check = () => this.checkProfile(ctx,profile,generation);
    check();
    let runtime = this.runtimes.get(id);
    if (!runtime) {
      runtime = new StudioRuntime(ctx, file, conn, remoteOnly, () => this.version(ctx, file), async () => {
        check();
        const current = await this.connect(ctx);
        if (current.apiKey !== conn.apiKey || current.origin !== conn.origin) {
          throw new Error("AI Studio backend changed. Reopen the conversation to reconnect.");
        }
        const list = await this.catalog(ctx, file, conn);
        check();
        return list;
      }, session => {
        this.sessions.delete(session);
        this.retireUnused();
      });
      this.runtimes.set(id, runtime);
      if (this.runtimes.size > 4) {
        const [oldKey, old] = this.runtimes.entries().next().value!;
        this.runtimes.delete(oldKey);
        old.dropSpare();
        this.retiring.add(old);
        this.retireUnused();
      }
    }
    // A default or virtual pair has to be chosen from both catalogs before startup.
    if (!explicitModel || explicitModel === "default" || explicitModel === ORCHESTRATOR) {
      await this.catalog(ctx, file, conn, false, true);
    }
    await runtime.provider.ready();
    return runtime;
  }

  private retireUnused() {
    if (this.auxiliary) return;
    const live = new Set(this.sessions.values());
    for (const rt of this.retiring) {
      if (live.has(rt)) continue;
      this.retiring.delete(rt);
      void rt.stopAll();
    }
  }

  track(session: AgyTransport, runtime: StudioRuntime) {
    if (this.closed || this.retiring.has(runtime)) {
      session.close();
      throw new Error("AI Studio configuration changed during session setup.");
    }
    this.sessions.set(session, runtime);
    return session;
  }

  async withAuxiliary<T>(work: () => Promise<T>) {
    this.auxiliary++;
    try { return await work(); } finally { this.auxiliary--; this.retireUnused(); }
  }

  invalidate() {
    this.backend.invalidate();
    this.connections.clear();
    this.cliModels.clear();
    this.counts.clear();
  }

  configChanged(ctx: KernelHostContext) {
    this.invalidate();
    const profile = this.key(ctx);
    if (profile === this.lastProfile) {
      for (const runtime of this.runtimes.values()) runtime.update(ctx);
      for (const session of this.sessions.keys()) session.takeUpWindow();
      return;
    }
    this.generation++;
    this.lastProfile = profile;
    for (const runtime of this.runtimes.values()) {
      runtime.dropSpare();
      this.retiring.add(runtime);
    }
    this.runtimes.clear();
    for (const session of this.sessions.keys()) session.recycleForProxyChange();
    this.retireUnused();
  }

  async shutdown() {
    this.closed = true;
    const all = [...this.runtimes.values(), ...this.retiring];
    this.retiring.clear();
    await Promise.allSettled([...this.sessions.keys()].map(session => session.end()));
    await Promise.allSettled(all.map(rt => rt.stopAll()));
    this.runtimes.clear();
    this.versions.clear();
    this.invalidate();
  }
}
