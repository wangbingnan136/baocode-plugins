import {
  defineKernel,
  type HealthCheckResult,
  type KernelDefinition,
  type KernelHostContext,
  type KernelSessionContext,
  type ModelListResult,
  type PluginActionResult,
  type PluginQuotaSnapshot,
  type PluginStatusPanel,
} from "@baocode/kernel-sdk";
import {
  agyHistory, agySession, ANTIGRAVITY_CAPABILITIES, ManagedAgy, runAgyAuxiliaryPrompt,
} from "../vendor/agy-engine.mjs";
import { studioHome, type AgyModelsMap, type AgyVersionProbeResult, type ResolvedAgyBinary } from "./agy-cli.ts";
import { StudioEngine } from "./engine.ts";
import { buildAiStudioQuotaSnapshot, buildAiStudioStatusPanel } from "./status.ts";
import { StudioBackendManager, type StudioBackendOptions, type StudioBackendSnapshot } from "./studio-backend.ts";

// Account selection belongs to AIStudio2API, not agy's OAuth account store.
export const AI_STUDIO_CAPABILITIES = ANTIGRAVITY_CAPABILITIES.filter(c => c !== "accounts");

export interface CreateAiStudioKernelOptions {
  backendOptions?: StudioBackendOptions;
  probeVersion?: (
    executable: string,
    env: Record<string, string | undefined>,
    timeoutMs?: number,
  ) => Promise<AgyVersionProbeResult>;
  probeModels?: (opts: {
    executable: string;
    apiKey: string;
    apiBaseUrl: string;
    env: Record<string, string | undefined>;
    timeoutMs?: number;
  }) => Promise<AgyModelsMap | null>;
  resolveBinary?: (ctx: KernelHostContext) => ResolvedAgyBinary;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createAiStudioKernel(
  options: CreateAiStudioKernelOptions = {},
): KernelDefinition {
  const backend = new StudioBackendManager(options.backendOptions);
  const engine = new StudioEngine(backend, options);
  let unsubConfig: (() => void) | null = null;

  async function inspectStatus(
    ctx: KernelHostContext,
    opts?: { signal?: AbortSignal; refresh?: boolean },
  ): Promise<{
    snapshot: StudioBackendSnapshot;
    agy: ResolvedAgyBinary;
    agyVersion: string | null;
    agyError: string | null;
  }> {
    const agy = engine.binary(ctx);
    const [snapshot, versionProbe] = await Promise.all([
      backend.getSnapshot(ctx, opts),
      agy.path
        ? engine.version(ctx, agy.path)
        : Promise.resolve<AgyVersionProbeResult>({ version: null }),
    ]);

    return {
      snapshot,
      agy,
      agyVersion: versionProbe.version,
      agyError: versionProbe.error ?? null,
    };
  }

  return defineKernel({
    capabilities: [...AI_STUDIO_CAPABILITIES],

    initialize(ctx: KernelHostContext): void {
      void backend.syncAutoUpdateSetting(ctx);
      if (typeof ctx.onConfigUpdated === "function") {
        unsubConfig?.();
        unsubConfig = ctx.onConfigUpdated((update) => {
          const next = {...ctx, ...update};
          engine.configChanged(next);
          void backend.syncAutoUpdateSetting(next);
        });
      }
    },

    async shutdown(): Promise<void> {
      unsubConfig?.();
      unsubConfig = null;
      await engine.shutdown();
      backend.closeAll();
    },

    async checkHealth(ctx: KernelHostContext): Promise<HealthCheckResult> {
      const { snapshot, agy, agyVersion, agyError } = await inspectStatus(ctx);

      if (!agy.path) {
        return {
          status: "failed",
          message: "agy CLI was not found.",
          detail:
            "Set `agy CLI path` in Plugins → AI Studio, or install agy in ~/.local/bin.",
        };
      }
      if (agyError) {
        return {
          status: "failed",
          message: `agy CLI check failed: ${agyError}`,
        };
      }
      if (snapshot.state === "error" || snapshot.error) {
        return {
          status: "failed",
          message: snapshot.error ?? "AI Studio backend reported an error.",
        };
      }
      if (snapshot.accountsReadError) {
        return {
          status: "failed",
          message: `Failed to read Google AI Studio accounts: ${snapshot.accountsReadError}`,
        };
      }
      if (snapshot.state === "not_installed") {
        return {
          status: "failed",
          message: "AIStudio2API is not installed yet.",
          detail: "Click 'Install AIStudio2API' in Plugins → AI Studio.",
        };
      }
      if (snapshot.state === "stopped") {
        return {
          status: "ready",
          ...(agyVersion ? { version: agyVersion } : {}),
          message:
            "agy CLI ready; AIStudio2API will auto-start on first message.",
        };
      }
      if (
        snapshot.mode === "managed" &&
        (snapshot.accounts.length === 0 || Boolean(snapshot.accountError))
      ) {
        return {
          status: "failed",
          ...(snapshot.version || agyVersion
            ? { version: snapshot.version ?? agyVersion ?? undefined }
            : {}),
          message:
            snapshot.accountError ??
            "No Google AI Studio account signed in yet.",
          detail:
            "Open Plugins → AI Studio and click 'Open Account Admin' or 'Paste Cookie Sign-In'.",
        };
      }
      return {
        status: "ready",
        ...(snapshot.version || agyVersion
          ? { version: snapshot.version ?? agyVersion ?? undefined }
          : {}),
        message: snapshot.origin
          ? `Connected to ${snapshot.origin}`
          : "AI Studio is ready.",
      };
    },

    async getStatus(ctx: KernelHostContext, opts): Promise<PluginStatusPanel> {
      const { snapshot, agy, agyVersion, agyError } = await inspectStatus(ctx, opts);
      return buildAiStudioStatusPanel({
        backend: snapshot,
        agy,
        agyVersion,
        agyError,
        modelsCount: snapshot.state === "running" ? engine.count(ctx) : 0,
      });
    },

    async getModels(
      ctx: KernelHostContext,
      opts?: { refresh?: boolean },
    ): Promise<ModelListResult> {
      return engine.models(ctx, opts?.refresh);
    },

    async getQuota(ctx: KernelHostContext, opts): Promise<PluginQuotaSnapshot> {
      const snapshot = await backend.getSnapshot(ctx, opts);
      return buildAiStudioQuotaSnapshot(snapshot);
    },

    async runAction(
      ctx: KernelHostContext,
      actionId: string,
      _params: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<PluginActionResult> {
      try {
        if (actionId.startsWith("updateAddon:")) {
          const runtime = await engine.runtime(ctx);
          const version = await runtime.updateAddon(actionId.slice("updateAddon:".length));
          return {ok: true, message: "Updated to " + version, refreshStatus: true};
        }
        switch (actionId) {
          case "startBackend": {
            ctx.reportActionProgress(actionId, null, {
              en: "Starting AIStudio2API…",
              zh: "正在启动 AIStudio2API…",
            });
            const conn = await backend.ensureReady(ctx, {
              managementOnly: true,
            });
            engine.invalidate();
            return {
              ok: true,
              message: {
                en: `AIStudio2API is running at ${conn.origin}.`,
                zh: `AIStudio2API 已在 ${conn.origin} 启动。`,
              },
              refreshStatus: true,
              refreshModels: true,
              refreshQuota: true,
            };
          }

          case "restartBackend": {
            ctx.reportActionProgress(actionId, null, {
              en: "Restarting AIStudio2API…",
              zh: "正在重启 AIStudio2API…",
            });
            const conn = await backend.maintain(() => backend.restart(ctx), ctx);
            engine.invalidate();
            return {
              ok: true,
              message: {
                en: `AIStudio2API restarted at ${conn.origin}.`,
                zh: `AIStudio2API 已重启（${conn.origin}）。`,
              },
              refreshStatus: true,
              refreshModels: true,
              refreshQuota: true,
            };
          }

          case "stopBackend": {
            ctx.reportActionProgress(actionId, null, {
              en: "Stopping AIStudio2API…",
              zh: "正在停止 AIStudio2API…",
            });
            await backend.maintain(() => backend.stop(ctx), ctx);
            engine.invalidate();
            return {
              ok: true,
              message: {
                en: "AIStudio2API stopped.",
                zh: "AIStudio2API 已停止。",
              },
              refreshStatus: true,
              refreshQuota: true,
            };
          }

          case "installOrUpdateBackend": {
            ctx.reportActionProgress(actionId, null, {
              en: "Installing/updating official AIStudio2API…",
              zh: "正在下载/更新官方 AIStudio2API…",
            });
            const conn = await backend.maintain(() => backend.installOrUpdate(ctx), ctx);
            engine.invalidate();
            return {
              ok: true,
              message: {
                en: `AIStudio2API is installed and running at ${conn.origin}.`,
                zh: `AIStudio2API 已安装并运行于 ${conn.origin}。`,
              },
              refreshStatus: true,
              refreshModels: true,
              refreshQuota: true,
            };
          }

          case "openAdmin": {
            ctx.reportActionProgress(actionId, null, {
              en: "Opening authenticated AIStudio2API admin page…",
              zh: "正在打开已认证的 AIStudio2API 账号管理页…",
            });
            const url = await backend.createAuthenticatedAdminUrl(ctx);
            return {
              ok: true,
              openUrl: url,
              message: {
                en: "Opened AIStudio2API admin page in your browser.",
                zh: "已在浏览器打开 AIStudio2API 账号管理页。",
              },
              refreshStatus: true,
            };
          }

          case "importCookie": {
            const cookie = await ctx.promptInput({
              title: {
                en: "Sign in with Google AI Studio Cookie",
                zh: "粘贴 Google AI Studio Cookie 登录",
              },
              message: {
                en: "Copy the full `cookie` request header from aistudio.google.com (DevTools → Network) or Cookie-Editor JSON export.",
                zh: "从浏览器打开 aistudio.google.com，在开发者工具 Network 中复制请求头里的完整 cookie 值（或 Cookie-Editor 导出的 JSON）粘贴到下方。",
              },
              placeholder: {
                en: "__Secure-1PSID=...; SAPISID=...",
                zh: "__Secure-1PSID=...; SAPISID=...",
              },
              secret: true,
              confirmLabel: { en: "Import", zh: "导入账号" },
            });
            if (!cookie || !cookie.trim()) {
              return {
                ok: false,
                message: { en: "Cancelled.", zh: "已取消。" },
              };
            }
            ctx.reportActionProgress(actionId, null, {
              en: "Importing Cookie into AIStudio2API…",
              zh: "正在导入 Cookie 到 AIStudio2API…",
            });
            await backend.importCookie(ctx, cookie, { signal });
            engine.invalidate();
            return {
              ok: true,
              message: {
                en: "Google AI Studio account imported successfully.",
                zh: "Google AI Studio 账号导入成功。",
              },
              refreshStatus: true,
              refreshModels: true,
              refreshQuota: true,
            };
          }

          case "refresh": {
            engine.invalidate();
            return {
              ok: true,
              refreshStatus: true,
              refreshModels: true,
              refreshQuota: true,
            };
          }

          default:
            return {
              ok: false,
              message: {
                en: `Unknown action: ${actionId}`,
                zh: `未知操作：${actionId}`,
              },
            };
        }
      } catch (err) {
        return {
          ok: false,
          message: errorText(err),
          refreshStatus: true,
        };
      }
    },

    ...agyHistory(ctx => new ManagedAgy(ctx.pluginDataDir, {home: studioHome(ctx.pluginDataDir)}),
      ctx => new ManagedAgy(ctx.pluginDataDir, {home: studioHome(ctx.pluginDataDir, true)})),

    async warm(ctx) {
      if (ctx.config.autoWarm === false) return;
      try {
        const runtime = await engine.runtime(ctx);
        runtime.warm();
      } catch {
        // The next explicit request surfaces any configuration error.
      }
    },

    async auxiliaryPrompt(ctx, params, signal) {
      return engine.withAuxiliary(async () => {
        const runtime = await engine.runtime(ctx);
        const choice = runtime.select(params.model, params.effort);
        return runAgyAuxiliaryPrompt(runtime, {...params, ...choice}, signal);
      });
    },

    async createSession(ctx: KernelSessionContext) {
      const remoteOnly = ctx.workspace?.tools?.length === 0 || ctx.mcpServers.some(m => m.name === "remote");
      const runtime = await engine.runtime(ctx.host, remoteOnly, ctx.model ?? ctx.settings.model);
      const choice = runtime.select(ctx.model ?? ctx.settings.model, ctx.effort ?? ctx.settings.effort);
      const host = {...ctx.host, config: runtime.config};
      const settings = {...ctx.settings};
      delete settings.effort;
      return engine.track(await agySession({...ctx, ...choice, settings, host}, runtime), runtime);
    },
  });
}

export default createAiStudioKernel();
