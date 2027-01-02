import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import type { KernelHostContext } from "@baocode/kernel-sdk";
import {
  expandTilde,
  resolveUserHome,
  toNodePlatform,
} from "./agy-cli.ts";
import {
  ensureStudio,
  installStudio,
  localStudio,
  setStudioAutoUpdate,
  stopStudio,
  studioAccounts,
  studioAdmin,
  studioAutoUpdates,
  studioBrowserSession,
  studioImportCookie,
  studioProxy,
  studioStatus,
  validateProxy,
} from "../vendor/magpie-studio/studio-native.mjs";
import { fingerprint, Probes } from "./probes.ts";
import { dailyUsageWindows } from "../vendor/magpie-studio/studio/usage.mjs";
import {
  SERVING_STATES,
  accountProblemDetail,
  labelOf,
} from "../vendor/magpie-studio/studio/account-state.mjs";
import { beginMaintenance, updateStudioAutomatically } from "../vendor/magpie-studio/studio-updates.mjs";
import { withLocale } from "../vendor/magpie-studio/i18n.mjs";

export interface StudioConnection {
  mode: "managed" | "external";
  /** Origin without `/v1` suffix, suitable for `GOOGLE_GEMINI_BASE_URL`. */
  origin: string;
  /** OpenAI-compatible base URL ending in `/v1`. */
  baseURL: string;
  apiKey: string;
  dataDir: string | null;
  port: number | null;
  local: ManagedLocalStudio | null;
}

export interface ManagedLocalStudio {
  port: number;
  origin: string;
  baseURL: string;
  apiKey: string;
  dataDir: string;
  adminUsername: string;
  adminPassword: string;
  backendMode?: string;
  binaryPath?: string;
}

export interface StudioAccountRecord {
  id: string;
  label?: string;
  email?: string;
  name?: string;
  state?: string;
  enabled?: boolean;
  message?: string;
  catalog_error?: string;
  verification_required?: boolean;
  reason?: string;
  error?: string;
}

export interface StudioCooldownRecord {
  account_id?: string;
  model_id?: string;
  reason?: string;
  until?: string | number;
  cooldown_until?: string | number;
  expires_at?: string | number;
}

export interface StudioRawModelInfo {
  id: string;
  name: string;
  reasoning: boolean;
  thinkingLevels: string[];
  contextLimit: number;
  outputLimit: number;
  imageInput: boolean;
  videoInput: boolean;
  imageOutput: boolean;
  toolcall: boolean;
}

export interface StudioBackendSnapshot {
  mode: "managed" | "external";
  state: "running" | "stopped" | "not_installed" | "error";
  origin: string | null;
  baseURL: string | null;
  dataDir: string | null;
  version: string | null;
  autoUpdates: boolean;
  proxySummary: string | null;
  accounts: StudioAccountRecord[];
  accountsReadError: string | null;
  cooldowns: StudioCooldownRecord[];
  dailyUsageSummary: string | null;
  accountError: string | null;
  poolUserLabel: string | null;
  error: string | null;
}

export interface StudioBackendOptions {
  fetchFn?: typeof fetch;
  /** Disable background update polling (defaults to disabled when testHooks are passed). */
  enableAutoUpdateWatcher?: boolean;
  autoUpdateIntervalMs?: number;
  /** Override managed backend modules in unit tests. */
  testHooks?: {
    ensureStudio?: (opts: Record<string, unknown>) => Promise<ManagedLocalStudio>;
    stopStudio?: (opts: Record<string, unknown>) => Promise<unknown>;
    installStudio?: (opts: Record<string, unknown>) => Promise<unknown>;
    setStudioAutoUpdate?: (
      enabled: boolean,
      opts?: Record<string, unknown>,
    ) => Promise<boolean>;
    updateStudioAutomatically?: (opts?: Record<string, unknown>) => Promise<unknown>;
    studioStatus?: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
    studioAccounts?: (opts: Record<string, unknown>) => Promise<StudioAccountRecord[]>;
    studioAdmin?: (
      local: ManagedLocalStudio,
      method: string,
      pathname: string,
      body?: unknown,
      opts?: Record<string, unknown>,
    ) => Promise<any>;
    studioBrowserSession?: (
      local: ManagedLocalStudio,
      opts?: Record<string, unknown>,
    ) => Promise<string>;
    studioImportCookie?: (
      local: ManagedLocalStudio,
      cookies: string,
      opts?: Record<string, unknown>,
    ) => Promise<unknown>;
    localStudio?: (opts: Record<string, unknown>) => ManagedLocalStudio | null;
    studioProxy?: (
      local: ManagedLocalStudio,
      opts?: Record<string, unknown>,
    ) => Promise<any>;
    dailyUsageWindows?: (
      local: ManagedLocalStudio,
      accounts: StudioAccountRecord[],
      now?: Date,
      opts?: Record<string, unknown>,
    ) => Promise<Array<{ name: string; display: string }>>;
  };
}

function normalizeOriginAndBaseUrl(rawUrl: string): {
  origin: string;
  baseURL: string;
} {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid AIStudio2API URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("AIStudio2API URL must use http:// or https://");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Use a backend URL without credentials, query or fragment.");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const withoutV1 = cleanPath.replace(/\/v1(?:beta)?$/i, "");
  const origin = `${parsed.origin}${withoutV1}`;
  const baseURL = `${origin}/v1`;
  return { origin, baseURL };
}

function isZhLocale(locale: string | undefined): boolean {
  return /^zh\b/i.test((locale ?? "").trim().replace(/_/g, "-"));
}

export function sanitizeVendorError(err: unknown, locale?: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const zh = isZhLocale(locale);
  if (
    /In Magpie|请在\s*Magpie|scripts\/studio\.mjs|studio\.proxy/i.test(raw)
  ) {
    if (/sign in again|重新登录|auth_required/i.test(raw)) {
      return new Error(
        zh
          ? "AI Studio 账号需要重新登录：请在「插件 → AI Studio」中点击「打开账号管理页」或「粘贴 Cookie 登录」。"
          : "Google AI Studio account needs to sign in again: open Plugins → AI Studio and click 'Open Account Admin' or 'Paste Cookie Sign-In'.",
      );
    }
    const uiRef = zh ? "「插件 → AI Studio」" : "Plugins → AI Studio";
    const studioCmdPattern =
      "node\\s+[\"'][^\"']*studio\\.mjs[\"'](?:\\s+[a-z][a-z-]*)*(?:\\s+--data-dir\\s+(?:'[^']*'|\"[^\"]*\"))?";
    const cleaned = raw
      .replace(new RegExp(`,?\\s*or run:\\s*${studioCmdPattern}`, "gi"), "")
      .replace(new RegExp(`，?或运行：\\s*${studioCmdPattern}`, "gi"), "")
      .replace(
        new RegExp(`\\b(?:run|retry):\\s*${studioCmdPattern}`, "gi"),
        zh ? `请在 ${uiRef} 中操作` : `use the controls in ${uiRef}`,
      )
      .replace(
        new RegExp(`:\\s*${studioCmdPattern}`, "gi"),
        zh ? `（请在 ${uiRef} 中操作）` : ` (use ${uiRef})`,
      )
      .replace(new RegExp(studioCmdPattern, "gi"), uiRef)
      .replace(/\bIn Magpie\b/gi, "In Plugins → AI Studio")
      .replace(/在\s*Magpie\s*里?/g, "在「插件 → AI Studio」中")
      .replace(/\bstudio\.proxy\b/g, "Google proxy URL");
    return new Error(cleaned.trim());
  }
  return err instanceof Error ? err : new Error(raw);
}

export function parseConfigProxy(ctx: KernelHostContext): {
  proxy?: string;
  explicit: boolean;
  error?: string;
} {
  const configured =
    typeof ctx.config.proxy === "string" ? ctx.config.proxy.trim() : "";
  if (configured) {
    try {
      return { proxy: validateProxy(configured), explicit: true };
    } catch (err) {
      return {
        explicit: true,
        error: `Invalid Google proxy URL: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }
  return { explicit: false };
}

function formatProxySummary(
  proxy: Record<string, any> | null | undefined,
  locale: string | undefined,
): string | null {
  if (!proxy || typeof proxy !== "object") return null;
  const zh = isZhLocale(locale);
  // Admin APIs can return proxy URLs with userinfo, including account names.
  const safe = (value: unknown) => typeof value === "string"
    ? value.trim().replace(/(\w+:\/\/)[^/\s,]*@/g, "$1") : "";
  const active = safe(proxy.active);
  const wanted = safe(proxy.wanted);
  const pending = typeof proxy.pending === "string" ? proxy.pending : null;
  const source = typeof proxy.source === "string" ? proxy.source : "";

  const sourceLabels: Record<string, [string, string]> = {
    direct: ["direct", "直连"],
    saved: ["admin page", "管理页配置"],
    option: ["plugin setting", "插件设置"],
    env: ["environment", "环境变量"],
    system: ["system proxy", "系统代理"],
    startup: ["startup env", "启动时配置"],
    legacy: ["startup env", "启动时配置"],
    unknown: ["unapplied change", "待重启生效"],
  };

  const labelPair = sourceLabels[source];
  const sourceText = labelPair ? (zh ? labelPair[1] : labelPair[0]) : source;
  const activeText = active || (zh ? "不走代理" : "No proxy");
  let summary = sourceText
    ? zh
      ? `${activeText}（${sourceText}）`
      : `${activeText} (${sourceText})`
    : activeText;

  if (pending === "restart") {
    const wantText = wanted || (zh ? "不走代理" : "no proxy");
    summary += zh
      ? `；新代理 ${wantText} 需重启后端后生效`
      : `; pending proxy ${wantText} applies after backend restart`;
  } else if (pending === "generation") {
    summary += zh
      ? "；管理页代理改动需重启后端后生效"
      : "; admin page proxy change applies after backend restart";
  }

  return summary;
}

export class StudioBackendManager {
  private readonly fetchFn: typeof fetch;
  private readonly hooks: NonNullable<StudioBackendOptions["testHooks"]>;
  private readonly enableAutoUpdateWatcher: boolean;
  private readonly autoUpdateIntervalMs: number;
  private readonly adminBridges = new Set<http.Server>();
  private autoUpdateTimer: ReturnType<typeof setInterval> | null = null;
  private readonly catalogs = new Probes<StudioRawModelInfo[]>(60_000);
  private readonly snapshots = new Probes<StudioBackendSnapshot>(2_000, s => !s.error && !s.accountsReadError);
  private maintenance: Promise<unknown> | null = null;
  private checkingUpdate = false;
  private watcherGeneration = 0;
  isBusy = () => false;

  invalidate(): void {
    this.catalogs.clear();
    this.snapshots.clear();
  }

  async maintain<T>(work: () => Promise<T>, ctx?: KernelHostContext): Promise<T> {
    if (this.maintenance || this.checkingUpdate || this.isBusy()) {
      throw new Error("AI Studio is busy. Wait for the active task to finish.");
    }
    const release = ctx && !this.isExternalMode(ctx) ? beginMaintenance(this.resolveDataDir(ctx)) : undefined;
    if (release === null) throw new Error("AI Studio is busy in another window. Try again when it finishes.");
    this.maintenance = Promise.resolve().then(work);
    try {
      return await this.maintenance as T;
    } finally {
      release?.();
      this.maintenance = null;
      this.invalidate();
    }
  }

  async idleBackend(): Promise<void> {
    if (this.maintenance) await this.maintenance;
  }

  constructor(options: StudioBackendOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.hooks = options.testHooks ?? {};
    this.enableAutoUpdateWatcher =
      options.enableAutoUpdateWatcher ?? !options.testHooks;
    this.autoUpdateIntervalMs = options.autoUpdateIntervalMs ?? 60_000;
  }

  private runInLocale<T>(ctx: KernelHostContext, fn: () => T): T {
    return withLocale(ctx.locale || "en", fn) as T;
  }

  resolveDataDir(ctx: KernelHostContext): string {
    const home = resolveUserHome(ctx);
    const raw =
      typeof ctx.config.dataDir === "string" ? ctx.config.dataDir.trim() : "";
    if (raw) {
      return path.resolve(expandTilde(raw, home));
    }
    const envDir = ctx.env.AI_STUDIO_DATA_DIR?.trim();
    if (envDir) {
      return path.resolve(expandTilde(envDir, home));
    }
    return path.resolve(path.join(home, ".local", "share", "magpie-ai-studio"));
  }

  isExternalMode(ctx: KernelHostContext): boolean {
    const raw =
      typeof ctx.config.externalBaseUrl === "string"
        ? ctx.config.externalBaseUrl.trim()
        : "";
    return raw.length > 0;
  }

  getExternalConnection(ctx: KernelHostContext): StudioConnection | null {
    const rawUrl =
      typeof ctx.config.externalBaseUrl === "string"
        ? ctx.config.externalBaseUrl.trim()
        : "";
    if (!rawUrl) return null;
    const apiKey =
      typeof ctx.secrets.externalApiKey === "string"
        ? ctx.secrets.externalApiKey.trim()
        : "";
    if (!apiKey) {
      throw new Error(
        "External AIStudio2API URL is configured, but External AIStudio2API Key is missing.",
      );
    }
    const { origin, baseURL } = normalizeOriginAndBaseUrl(rawUrl);
    return {
      mode: "external",
      origin,
      baseURL,
      apiKey,
      dataDir: null,
      port: null,
      local: null,
    };
  }

  getManagedLocal(ctx: KernelHostContext): ManagedLocalStudio | null {
    const fn = this.hooks.localStudio ?? localStudio;
    return fn({
      dataDir: this.resolveDataDir(ctx),
      platform: toNodePlatform(ctx.platform),
    }) as ManagedLocalStudio | null;
  }

  async ensureReady(
    ctx: KernelHostContext,
    opts?: { managementOnly?: boolean },
  ): Promise<StudioConnection> {
    return this.runInLocale(ctx, async () => {
      if (this.isExternalMode(ctx)) {
        return this.getExternalConnection(ctx)!;
      }

      const proxyParsed = parseConfigProxy(ctx);
      if (proxyParsed.error) {
        throw new Error(proxyParsed.error);
      }

      const dataDir = this.resolveDataDir(ctx);
      const platform = toNodePlatform(ctx.platform);
      const fn = this.hooks.ensureStudio ?? ensureStudio;
      let local: ManagedLocalStudio;
      try {
        local = (await fn({
          dataDir,
          platform,
          ...(proxyParsed.proxy ? { proxy: proxyParsed.proxy } : {}),
          ...(opts?.managementOnly ? { managementOnly: true } : {}),
          fetchFn: this.fetchFn,
        })) as ManagedLocalStudio;
      } catch (err) {
        throw sanitizeVendorError(err, ctx.locale);
      }

      return {
        mode: "managed",
        origin: local.origin,
        baseURL: local.baseURL,
        apiKey: local.apiKey,
        dataDir: local.dataDir,
        port: local.port,
        local,
      };
    });
  }

  async stop(ctx: KernelHostContext): Promise<void> {
    if (this.isExternalMode(ctx)) return;
    const fn = this.hooks.stopStudio ?? stopStudio;
    const res = (await fn({
      dataDir: this.resolveDataDir(ctx),
      platform: toNodePlatform(ctx.platform),
    })) as { stopped?: boolean; reported?: string } | undefined;
    if (res && typeof res === "object" && res.stopped === false) {
      throw sanitizeVendorError(
        new Error(res.reported || "Failed to stop AIStudio2API."),
        ctx.locale,
      );
    }
  }

  async restart(ctx: KernelHostContext): Promise<StudioConnection> {
    if (!this.isExternalMode(ctx)) {
      await this.stop(ctx);
    }
    return this.ensureReady(ctx, { managementOnly: true });
  }

  async installOrUpdate(ctx: KernelHostContext): Promise<StudioConnection> {
    if (this.isExternalMode(ctx)) {
      return this.ensureReady(ctx);
    }
    const proxyParsed = parseConfigProxy(ctx);
    if (proxyParsed.error) {
      throw new Error(proxyParsed.error);
    }

    const dataDir = this.resolveDataDir(ctx);
    const platform = toNodePlatform(ctx.platform);
    const statusFn = this.hooks.studioStatus ?? studioStatus;
    let wasRunning = false;
    try {
      const before = (await statusFn({
        dataDir,
        platform,
        fetchFn: this.fetchFn,
      })) as Record<string, unknown>;
      wasRunning = before?.status === "running";
    } catch {
      wasRunning = false;
    }

    if (wasRunning) {
      await this.stop(ctx);
    }

    const installFn = this.hooks.installStudio ?? installStudio;
    try {
      await installFn({
        dataDir,
        platform,
        ...(proxyParsed.proxy ? { proxy: proxyParsed.proxy } : {}),
      });
    } catch (err) {
      if (wasRunning) {
        // Restore the previously working backend so a failed/offline update
        // does not leave the service dead.
        await this.ensureReady(ctx, { managementOnly: true }).catch(() => {});
      }
      throw sanitizeVendorError(err, ctx.locale);
    }

    return this.ensureReady(ctx, { managementOnly: true });
  }

  stopAutoUpdateWatcher(): void {
    this.watcherGeneration++;
    if (this.autoUpdateTimer) {
      clearInterval(this.autoUpdateTimer);
      this.autoUpdateTimer = null;
    }
  }

  startAutoUpdateWatcher(ctx: KernelHostContext): void {
    this.stopAutoUpdateWatcher();
    if (!this.enableAutoUpdateWatcher || this.isExternalMode(ctx)) return;
    if (ctx.config.autoUpdate === false) return;

    const dataDir = this.resolveDataDir(ctx);
    const platform = toNodePlatform(ctx.platform);
    const updateFn =
      this.hooks.updateStudioAutomatically ?? updateStudioAutomatically;

    const tick = async () => {
      if (this.checkingUpdate || this.maintenance || this.isBusy()) return;
      this.checkingUpdate = true;
      try {
        const local = this.getManagedLocal(ctx);
        if (!local || local.backendMode === "user") return;
        if (!studioAutoUpdates(local.dataDir)) return;
        const proxyParsed = parseConfigProxy(ctx);
        if (proxyParsed.error) return;
        // The updater takes the shared maintenance gate itself, only at replacement.
        const result = await updateFn({
          dataDir, platform,
          ...(proxyParsed.proxy ? { proxy: proxyParsed.proxy } : {}),
          fetchFn: this.fetchFn,
        });
        if (result?.state === "updated") this.invalidate();
      } catch {
        // Background check must never crash the plugin host.
      } finally {
        this.checkingUpdate = false;
      }
    };

    this.autoUpdateTimer = setInterval(tick, this.autoUpdateIntervalMs);
    this.autoUpdateTimer.unref?.();
  }

  async syncAutoUpdateSetting(ctx: KernelHostContext): Promise<void> {
    this.stopAutoUpdateWatcher();
    if (this.isExternalMode(ctx)) return;
    const generation = this.watcherGeneration;
    if (typeof ctx.config.autoUpdate === "boolean") {
      try {
        const local = this.getManagedLocal(ctx);
        if (local && local.backendMode !== "user") {
          const fn = this.hooks.setStudioAutoUpdate ?? setStudioAutoUpdate;
          // Re-enabling resets the vendor's failed-update cooldown. Skip unchanged settings.
          if (studioAutoUpdates(local.dataDir) !== ctx.config.autoUpdate) {
            await fn(ctx.config.autoUpdate, { dataDir: local.dataDir });
          }
        }
      } catch (err) {
        ctx.log(
          "warn",
          `Failed to persist AI Studio autoUpdate preference: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    if (generation === this.watcherGeneration && ctx.config.autoUpdate !== false) {
      this.startAutoUpdateWatcher(ctx);
    }
  }

  async importCookie(
    ctx: KernelHostContext,
    rawCookie: string,
    opts?: { authuser?: number | string; signal?: AbortSignal },
  ): Promise<unknown> {
    return this.runInLocale(ctx, async () => {
      if (opts?.signal?.aborted) {
        throw (
          opts.signal.reason ??
          new DOMException("The operation was aborted", "AbortError")
        );
      }
      const proxyParsed = parseConfigProxy(ctx);
      if (proxyParsed.error) {
        throw new Error(proxyParsed.error);
      }
      const conn = await this.ensureReady(ctx, { managementOnly: true });
      if (opts?.signal?.aborted) {
        throw (
          opts.signal.reason ??
          new DOMException("The operation was aborted", "AbortError")
        );
      }
      if (conn.mode !== "managed" || !conn.local) {
        throw new Error(
          "Cookie import is only available for the local managed AIStudio2API backend.",
        );
      }
      const fn = this.hooks.studioImportCookie ?? studioImportCookie;
      try {
        return await fn(conn.local, rawCookie, {
          ...(proxyParsed.proxy ? { proxy: proxyParsed.proxy } : {}),
          ...(opts?.authuser !== undefined ? { authuser: opts.authuser } : {}),
          ...(opts?.signal ? { signal: opts.signal } : {}),
          fetchFn: this.fetchFn,
        });
      } catch (err) {
        throw sanitizeVendorError(err, ctx.locale);
      }
    });
  }

  /**
   * Opens a strictly single-use loopback redirect on 127.0.0.1 that sets the
   * authenticated `aistudio_admin` cookie on `127.0.0.1` and redirects straight
   * into AIStudio2API's admin page without asking the user for a password.
   */
  async createAuthenticatedAdminUrl(ctx: KernelHostContext): Promise<string> {
    const conn = await this.ensureReady(ctx, { managementOnly: true });
    if (conn.mode !== "managed" || !conn.local) {
      return conn.origin;
    }

    const sessionFn = this.hooks.studioBrowserSession ?? studioBrowserSession;
    let cookie: string | null = null;
    try {
      cookie =
        (await sessionFn(conn.local, { fetchFn: this.fetchFn })) || null;
    } catch {
      return conn.origin;
    }
    if (!cookie) return conn.origin;

    const token = crypto.randomBytes(18).toString("hex");
    const targetOrigin = conn.local.origin;

    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      let consumed = false;

      const closeBridge = () => {
        if (!this.adminBridges.has(server)) return;
        this.adminBridges.delete(server);
        clearTimeout(expireTimer);
        try {
          server.closeAllConnections?.();
          server.close();
        } catch {
          // Ignore close errors.
        }
      };

      const server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
        if (reqUrl.pathname !== `/open/${token}`) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Not found");
          return;
        }
        if (req.method !== "GET") {
          res.writeHead(405, { "Content-Type": "text/plain" });
          res.end("Method not allowed");
          return;
        }
        if (consumed) {
          res.writeHead(410, {
            "Content-Type": "text/plain",
            "Cache-Control": "no-store",
          });
          res.end("Gone");
          return;
        }
        consumed = true;
        res.writeHead(302, {
          Location: `${targetOrigin}/`,
          "Set-Cookie": `${cookie}; Path=/; HttpOnly; SameSite=Lax`,
          "Cache-Control": "no-store",
        });
        res.end(() => closeBridge());
      });

      const expireTimer = setTimeout(() => closeBridge(), 60_000);
      expireTimer.unref?.();

      server.on("error", (err) => {
        closeBridge();
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      server.listen(0, "127.0.0.1", () => {
        this.adminBridges.add(server);
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        if (!settled) {
          settled = true;
          resolve(`http://127.0.0.1:${port}/open/${token}`);
        }
      });
    });
  }

  async getSnapshot(
    ctx: KernelHostContext,
    opts?: { signal?: AbortSignal; refresh?: boolean },
  ): Promise<StudioBackendSnapshot> {
    const run = () => this.runInLocale(ctx, () => this.getSnapshotInner(ctx, opts));
    if (opts?.signal) return run();
    const key = fingerprint(ctx.locale, this.resolveDataDir(ctx), ctx.config, ctx.secrets.externalApiKey, ctx.proxyEnv);
    return this.snapshots.get(key, run, opts?.refresh);
  }

  private async getSnapshotInner(
    ctx: KernelHostContext,
    opts?: { signal?: AbortSignal; refresh?: boolean },
  ): Promise<StudioBackendSnapshot> {
    const proxyParsed = parseConfigProxy(ctx);

    if (this.isExternalMode(ctx)) {
      let ext: StudioConnection;
      try {
        ext = this.getExternalConnection(ctx)!;
      } catch (err) {
        return {
          mode: "external",
          state: "error",
          origin: null,
          baseURL: null,
          dataDir: null,
          version: null,
          autoUpdates: false,
          proxySummary: null,
          accounts: [],
          accountsReadError: null,
          cooldowns: [],
          dailyUsageSummary: null,
          accountError: null,
          poolUserLabel: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      try {
        await this.listModels(ext, opts?.signal, opts?.refresh);
        return {
          mode: "external",
          state: "running",
          origin: ext.origin,
          baseURL: ext.baseURL,
          dataDir: null,
          version: null,
          autoUpdates: false,
          proxySummary: null,
          accounts: [],
          accountsReadError: null,
          cooldowns: [],
          dailyUsageSummary: null,
          accountError: null,
          poolUserLabel: ext.origin,
          error: null,
        };
      } catch (err) {
        return {
          mode: "external",
          state: "error",
          origin: ext.origin,
          baseURL: ext.baseURL,
          dataDir: null,
          version: null,
          autoUpdates: false,
          proxySummary: null,
          accounts: [],
          accountsReadError: null,
          cooldowns: [],
          dailyUsageSummary: null,
          accountError: null,
          poolUserLabel: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const dataDir = this.resolveDataDir(ctx);
    const platform = toNodePlatform(ctx.platform);
    const statusFn = this.hooks.studioStatus ?? studioStatus;
    let rawStatus: Record<string, any>;
    try {
      rawStatus = (await statusFn({
        dataDir,
        platform,
        fetchFn: this.fetchFn,
      })) as Record<string, any>;
    } catch (err) {
      return {
        mode: "managed",
        state: "error",
        origin: null,
        baseURL: null,
        dataDir,
        version: null,
        autoUpdates: ctx.config.autoUpdate !== false,
        proxySummary: null,
        accounts: [],
        accountsReadError: null,
        cooldowns: [],
        dailyUsageSummary: null,
        accountError: null,
        poolUserLabel: null,
        error: sanitizeVendorError(err, ctx.locale).message,
      };
    }

    const local = this.getManagedLocal(ctx);
    let autoUpdates = Boolean(ctx.config.autoUpdate !== false);
    if (local) {
      if (local.backendMode === "user") {
        autoUpdates = false;
      } else {
        try {
          autoUpdates = Boolean(studioAutoUpdates(local.dataDir));
        } catch {
          autoUpdates = Boolean(ctx.config.autoUpdate !== false);
        }
      }
    }

    if (rawStatus.status === "not_installed") {
      return {
        mode: "managed",
        state: proxyParsed.error ? "error" : "not_installed",
        origin: null,
        baseURL: null,
        dataDir,
        version: null,
        autoUpdates,
        proxySummary: null,
        accounts: [],
        accountsReadError: null,
        cooldowns: [],
        dailyUsageSummary: null,
        accountError: null,
        poolUserLabel: null,
        error: proxyParsed.error ?? null,
      };
    }

    if (rawStatus.status !== "running" || !local) {
      const baseError =
        rawStatus.status === "stopped"
          ? null
          : typeof rawStatus.reason === "string"
            ? rawStatus.reason
            : `Backend state: ${String(rawStatus.status)}`;
      const combinedError = proxyParsed.error ?? baseError;
      return {
        mode: "managed",
        state: combinedError ? "error" : "stopped",
        origin: local?.origin ?? null,
        baseURL: local?.baseURL ?? null,
        dataDir,
        version: typeof rawStatus.version === "string" ? rawStatus.version : null,
        autoUpdates,
        proxySummary: null,
        accounts: [],
        accountsReadError: null,
        cooldowns: [],
        dailyUsageSummary: null,
        accountError: null,
        poolUserLabel: null,
        error: combinedError,
      };
    }

    const adminFn = this.hooks.studioAdmin ?? studioAdmin;
    const accountsFn = this.hooks.studioAccounts ?? studioAccounts;
    const proxyFn = this.hooks.studioProxy ?? studioProxy;
    const usageFn = this.hooks.dailyUsageWindows ?? dailyUsageWindows;

    const [accountsRes, cooldownsRes, proxyRes] = await Promise.allSettled([
      accountsFn({ local, fetchFn: this.fetchFn, signal: opts?.signal }),
      adminFn(local, "GET", "/api/cooldowns", null, {
        fetchFn: this.fetchFn,
        timeoutMs: 3_000,
        signal: opts?.signal,
      }),
      proxyParsed.error
        ? Promise.resolve(null)
        : proxyFn(local, {
            standalone: !proxyParsed.explicit,
            ...(proxyParsed.proxy ? { proxy: proxyParsed.proxy } : {}),
            fetchFn: this.fetchFn,
            signal: opts?.signal,
          }),
    ]);

    const accountsReadError =
      accountsRes.status === "rejected"
        ? sanitizeVendorError(accountsRes.reason, ctx.locale).message
        : null;
    const accounts: StudioAccountRecord[] =
      accountsRes.status === "fulfilled" && Array.isArray(accountsRes.value)
        ? accountsRes.value
        : [];
    const cooldownsRaw =
      cooldownsRes.status === "fulfilled" ? cooldownsRes.value : null;
    const cooldowns: StudioCooldownRecord[] = Array.isArray(cooldownsRaw?.cooldowns)
      ? cooldownsRaw.cooldowns
      : Array.isArray(cooldownsRaw)
        ? cooldownsRaw
        : [];

    const proxySummary =
      proxyRes.status === "fulfilled" && proxyRes.value
        ? formatProxySummary(proxyRes.value, ctx.locale)
        : null;

    let dailyUsageSummary: string | null = null;
    if (accounts.length > 0) {
      try {
        const wins = await usageFn(local, accounts, new Date(), {
          signal: opts?.signal,
        });
        if (Array.isArray(wins) && wins[0]?.display) {
          dailyUsageSummary = String(wins[0].display);
        }
      } catch {
        // Optional telemetry; ignore failures.
      }
    }

    let poolUserLabel: string | null = null;
    let accountError: string | null = null;
    if (accounts.length > 0) {
      const firstLabel = String(
        labelOf(accounts[0]) || accounts[0].email || accounts[0].id,
      );
      poolUserLabel =
        accounts.length > 1
          ? `${firstLabel} +${accounts.length - 1}`
          : firstLabel;
      const hasServing = accounts.some(
        (a) =>
          a.enabled !== false &&
          typeof a.state === "string" &&
          SERVING_STATES.has(a.state),
      );
      if (!hasServing) {
        const expiredCount = accounts.filter(
          (a) => a.state === "auth_required",
        ).length;
        const details = accounts
          .map((a) => {
            const d = accountProblemDetail(a) || a.reason || a.error || "";
            return d ? `${labelOf(a)}: ${d}` : "";
          })
          .filter(Boolean);
        if (details.length > 0) {
          accountError = details.join("; ");
        } else if (expiredCount > 0) {
          accountError = isZhLocale(ctx.locale)
            ? `${expiredCount} 个 Google 账号需要重新登录：请点击「打开账号管理页」或「粘贴 Cookie 登录」。`
            : `${expiredCount} Google account(s) need to sign in again. Open Account Admin or use Paste Cookie Sign-In.`;
        } else {
          accountError = isZhLocale(ctx.locale)
            ? "AIStudio2API 中没有可用的 Google 账号。"
            : "No enabled Google account on AIStudio2API is ready to serve requests.";
        }
      }
    }

    const version =
      typeof rawStatus.version === "string"
        ? rawStatus.version
        : typeof rawStatus.app_version === "string"
          ? rawStatus.app_version
          : null;

    return {
      mode: "managed",
      state: "running",
      origin: local.origin,
      baseURL: local.baseURL,
      dataDir: local.dataDir,
      version,
      autoUpdates,
      proxySummary,
      accounts,
      accountsReadError,
      cooldowns,
      dailyUsageSummary,
      accountError,
      poolUserLabel,
      error: proxyParsed.error ?? null,
    };
  }

  listModels(conn: StudioConnection, signal?: AbortSignal, refresh = false): Promise<StudioRawModelInfo[]> {
    const load = () => this.fetchCatalog(conn, signal);
    if (signal) return load();
    return this.catalogs.get(fingerprint(conn.origin, conn.dataDir, conn.apiKey), load, refresh);
  }

  private async fetchCatalog(conn: StudioConnection, signal?: AbortSignal): Promise<StudioRawModelInfo[]> {
    // The native endpoint is the one agy actually uses. It also reports thinkingLevels.
    const res = await this.fetchFn(conn.origin + "/v1beta/models", {
      headers: { "x-goog-api-key": conn.apiKey, Accept: "application/json" },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error("AIStudio2API /v1beta/models returned HTTP " + res.status + ".");
    }
    const body = await res.json() as { models?: Record<string, any>[] };
    if (!Array.isArray(body?.models)) throw new Error("AIStudio2API returned an invalid model catalog.");
    const channels = body.models.some(row => Array.isArray(row?.channels));
    const items: StudioRawModelInfo[] = [];
    for (const row of body.models) {
      const id = /^models\/(gemini-[a-z0-9.-]+)$/i.exec(row?.name)?.[1];
      const caps = row?.capabilities ?? {};
      if (!id || /-build$/i.test(id) || caps.assistant_route || caps.image_route ||
          caps.chat_model === false || caps.function_declarations === false ||
          (channels && !row.channels?.length) ||
          (Array.isArray(row.supportedGenerationMethods) && !row.supportedGenerationMethods.includes("generateContent"))) continue;
      const levels = row.thinkingLevels ?? row.thinking_levels;
      if (levels != null && (!Array.isArray(levels) || !levels.every(v => typeof v === "string"))) continue;
      items.push({
        id, name: typeof row.displayName === "string" ? row.displayName : id,
        reasoning: !!(row.thinking || levels?.length), thinkingLevels: levels ?? [],
        contextLimit: Number(row.inputTokenLimit) || 0, outputLimit: Number(row.outputTokenLimit) || 0,
        imageInput: !!caps.image_input, videoInput: !!caps.video_input, imageOutput: false, toolcall: true,
      });
    }
    return items;
  }

  closeAll(): void {
    this.invalidate();
    this.stopAutoUpdateWatcher();
    for (const server of this.adminBridges) {
      try {
        server.closeAllConnections?.();
        server.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.adminBridges.clear();
  }
}
