import type {
  LocalizedText,
  PluginActionSpec,
  PluginQuotaBucket,
  PluginQuotaGroup,
  PluginQuotaSnapshot,
  PluginStatusBadge,
  PluginStatusCard,
  PluginStatusPanel,
  PluginStatusRow,
} from "@baocode/kernel-sdk";
import type { ResolvedAgyBinary } from "./agy-cli.ts";
import type {
  StudioAccountRecord,
  StudioBackendSnapshot,
  StudioCooldownRecord,
} from "./studio-backend.ts";

const READY_STATES = new Set([
  "ready",
  "busy",
  "cooldown",
  "active",
  "idle",
  "serving",
]);

function t(en: string, zh: string): LocalizedText {
  return { en, zh };
}

function accountLabel(acc: StudioAccountRecord): string {
  return (
    acc.label?.trim() ||
    acc.email?.trim() ||
    acc.name?.trim() ||
    acc.id ||
    "Unknown"
  );
}

function accountBadge(state: string | undefined): PluginStatusBadge {
  switch (state) {
    case "ready":
    case "active":
    case "idle":
    case "serving":
      return { label: t("Ready", "账号就绪"), tone: "success" };
    case "busy":
      return { label: t("In use", "使用中"), tone: "accent" };
    case "cooldown":
    case "rate_limited":
      return { label: t("Cooling down", "冷却中"), tone: "warning" };
    case "auth_required":
    case "expired":
      return { label: t("Re-login needed", "需重新登录"), tone: "error" };
    case "restricted":
      return { label: t("Restricted", "服务受限"), tone: "error" };
    case "unavailable":
      return { label: t("Unavailable", "暂时不可用"), tone: "warning" };
    case "disabled":
      return { label: t("Disabled", "已停用"), tone: "neutral" };
    default:
      return {
        label: state ? state : t("Unknown", "未知"),
        tone: "neutral",
      };
  }
}

function parseCooldownUntilMs(record: StudioCooldownRecord): number | null {
  const raw = record.until ?? record.cooldown_until ?? record.expires_at;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export interface BuildStatusInput {
  backend: StudioBackendSnapshot;
  agy: ResolvedAgyBinary;
  agyVersion: string | null;
  agyError?: string | null;
  modelsCount?: number;
  now?: number;
}

export function buildAiStudioStatusPanel(
  input: BuildStatusInput,
): PluginStatusPanel {
  const { backend, agy, agyVersion, agyError, modelsCount } = input;
  const now = input.now ?? Date.now();
  const cards: PluginStatusCard[] = [];

  // 1. AI Studio Backend card
  const backendBadge: PluginStatusBadge =
    backend.state === "running"
      ? { label: t("Running", "运行中"), tone: "success" }
      : backend.state === "stopped"
        ? { label: t("Stopped", "已停止"), tone: "warning" }
        : backend.state === "not_installed"
          ? { label: t("Not installed", "未安装"), tone: "warning" }
          : { label: t("Error", "异常"), tone: "error" };

  const backendRows: PluginStatusRow[] = [];
  if (backend.origin) {
    backendRows.push({
      label: t("Endpoint", "服务地址"),
      value: backend.origin,
      monospace: true,
      copyValue: backend.origin,
    });
  }
  if (backend.version) {
    backendRows.push({
      label: t("Backend version", "后端版本"),
      value: backend.version,
      monospace: true,
    });
  }
  if (backend.dataDir) {
    backendRows.push({
      label: t("Data folder", "数据目录"),
      value: backend.dataDir,
      monospace: true,
      copyValue: backend.dataDir,
    });
  }
  if (backend.proxySummary) {
    backendRows.push({
      label: t("Proxy exit", "代理出口"),
      value: backend.proxySummary,
    });
  }
  if (
    backend.state === "running" &&
    typeof modelsCount === "number" &&
    modelsCount > 0
  ) {
    backendRows.push({
      label: t("Available models", "可用模型"),
      value: t(`${modelsCount} models`, `${modelsCount} 个模型`),
    });
  }
  if (backend.dailyUsageSummary) {
    backendRows.push({
      label: t("Today (local)", "今日用量（本地）"),
      value: backend.dailyUsageSummary,
    });
  }

  const backendActions: PluginActionSpec[] = [];
  if (backend.mode === "managed") {
    if (backend.state === "not_installed") {
      backendActions.push({
        id: "installOrUpdateBackend",
        label: t("Install AIStudio2API", "安装 AIStudio2API"),
        style: "primary",
        busyLabel: t("Installing…", "正在安装…"),
      });
    } else if (backend.state === "running") {
      backendActions.push(
        {
          id: "restartBackend",
          label: t("Restart", "重启服务"),
          busyLabel: t("Restarting…", "正在重启…"),
        },
        {
          id: "stopBackend",
          label: t("Stop", "停止服务"),
          style: "danger",
          busyLabel: t("Stopping…", "正在停止…"),
        },
        {
          id: "installOrUpdateBackend",
          label: t("Update backend", "更新后端"),
          busyLabel: t("Updating…", "正在更新…"),
        },
      );
    } else {
      backendActions.push(
        {
          id: "startBackend",
          label: t("Start backend", "启动服务"),
          style: "primary",
          busyLabel: t("Starting…", "正在启动…"),
        },
        {
          id: "installOrUpdateBackend",
          label: t("Reinstall / Update", "重装 / 更新"),
          busyLabel: t("Updating…", "正在更新…"),
        },
      );
    }
  }
  backendActions.push({
    id: "refresh",
    label: t("Refresh", "刷新"),
    busyLabel: t("Refreshing…", "刷新中…"),
  });

  cards.push({
    id: "backend",
    title: t(
      "AI Studio Backend (AIStudio2API)",
      "AI Studio 后端（AIStudio2API）",
    ),
    subtitle:
      backend.mode === "external"
        ? t("Connected to external AIStudio2API", "已连接独立 AIStudio2API 服务")
        : backend.autoUpdates
          ? t(
              "Managed locally · auto-updates enabled",
              "本机自动托管 · 自动跟随官方更新",
            )
          : t("Managed locally · manual updates", "本机自动托管 · 手动更新"),
    badge: backendBadge,
    rows: backendRows,
    actions: backendActions,
    ...(backend.error
      ? {
          banner: {
            tone: "error",
            title: t("Backend error", "后端异常"),
            message: backend.error,
          },
        }
      : {}),
  });

  // 2. Google Accounts card (managed mode)
  if (backend.mode === "managed") {
    const activeCooldowns = backend.cooldowns.filter((c) => {
      const until = parseCooldownUntilMs(c);
      return until !== null && until > now;
    });

    const accountRows: PluginStatusRow[] = backend.accounts.map((acc) => {
      const detail =
        acc.message || acc.catalog_error || acc.reason || acc.error || "";
      return {
        label: accountLabel(acc),
        value: detail || (acc.state ?? "unknown"),
        badge: accountBadge(acc.state),
      };
    });

    if (
      accountRows.length === 0 &&
      backend.state === "running" &&
      !backend.accountsReadError
    ) {
      accountRows.push({
        label: t("Accounts", "账号"),
        value: t(
          "No Google account added yet. Use Admin Page or Paste Cookie below.",
          "还没有导入 Google 账号，请点下方「打开账号管理页」或「粘贴 Cookie 登录」。",
        ),
      });
    }

    for (const c of activeCooldowns.slice(0, 6)) {
      const until = parseCooldownUntilMs(c)!;
      const minsLeft = Math.max(1, Math.ceil((until - now) / 60_000));
      accountRows.push({
        label: c.model_id
          ? t(`Cooldown: ${c.model_id}`, `冷却：${c.model_id}`)
          : t("Cooldown", "模型冷却"),
        value: t(`~${minsLeft} min remaining`, `约剩 ${minsLeft} 分钟`),
        badge: { label: t("Cooling down", "冷却中"), tone: "warning" },
      });
    }

    const accountActions: PluginActionSpec[] = [
      {
        id: "openAdmin",
        label: t("Open Account Admin", "打开账号管理页"),
        style: "primary",
        busyLabel: t("Opening…", "正在打开…"),
      },
      {
        id: "importCookie",
        label: t("Paste Cookie Sign-In", "粘贴 Cookie 登录"),
        busyLabel: t("Importing…", "正在导入…"),
      },
    ];

    const hasUsableAccount =
      backend.accounts.length > 0 &&
      !backend.accountError &&
      !backend.accountsReadError;

    const accountsBadge: PluginStatusBadge = backend.accountsReadError
      ? { label: t("Read failed", "读取失败"), tone: "error" }
      : backend.state !== "running"
        ? { label: t("Backend offline", "后端未启动"), tone: "neutral" }
        : hasUsableAccount
          ? {
              label: t(
                `${backend.accounts.length} ready`,
                `${backend.accounts.length} 个账号`,
              ),
              tone: activeCooldowns.length > 0 ? "warning" : "success",
            }
          : { label: t("Sign-in required", "需要登录"), tone: "warning" };

    cards.push({
      id: "accounts",
      title: t("Google AI Studio Accounts", "Google AI Studio 账号"),
      badge: accountsBadge,
      rows: accountRows,
      actions: accountActions,
      ...(backend.accountsReadError
        ? {
            banner: {
              tone: "error",
              title: t("Failed to read accounts", "读取账号列表失败"),
              message: backend.accountsReadError,
            },
          }
        : backend.accountError
          ? {
              banner: {
                tone: "warning",
                title: t("Account attention needed", "账号状态提醒"),
                message: backend.accountError,
              },
            }
          : {}),
    });
  }

  // 3. agy CLI Engine card
  const sourceLabel: LocalizedText =
    agy.source === "custom"
      ? t("Custom path", "自定义路径")
      : agy.source === "system"
        ? t("System agy CLI", "本机 agy CLI")
        : agy.source === "managed-antigravity"
          ? t("DioCode Antigravity CLI", "DioCode 托管 Antigravity CLI")
          : t("Not found", "未找到");

  const agyRows: PluginStatusRow[] = [];
  if (agy.path) {
    agyRows.push({
      label: t("Executable", "可执行文件"),
      value: agy.path,
      monospace: true,
      copyValue: agy.path,
    });
  }
  agyRows.push({
    label: t("Source", "来源"),
    value: sourceLabel,
  });
  if (agyVersion) {
    agyRows.push({
      label: t("Version", "版本"),
      value: agyVersion,
      monospace: true,
    });
  }

  cards.push({
    id: "agy-cli",
    title: t("Agent Engine (agy CLI)", "执行引擎（agy CLI）"),
    subtitle: t(
      "Reuses your custom agy CLI with an isolated Gemini provider config",
      "复用你的魔改 agy CLI，并使用独立隔离配置目录（不干扰原版 Antigravity 插件）",
    ),
    badge:
      agy.path && !agyError
        ? { label: t("Ready", "就绪"), tone: "success" }
        : { label: t("Missing", "未就绪"), tone: "error" },
    rows: agyRows,
    ...(agyError || !agy.path
      ? {
          banner: {
            tone: "error",
            title: t("agy CLI not ready", "agy CLI 未就绪"),
            message:
              agyError ||
              t(
                "Could not find `agy` in ~/.local/bin, PATH, or DioCode's Antigravity folder. Set `agy CLI path` in plugin settings.",
                "在 ~/.local/bin、PATH 和 DioCode Antigravity 目录中均未找到 `agy`。请在插件设置中填写「agy CLI 路径」。",
              ),
          },
        }
      : {}),
  });

  // Determine overall setup stage
  let setupStage: PluginStatusPanel["setupStage"] = "ready";
  let setupMessage: LocalizedText | undefined;

  if (!agy.path || agyError) {
    setupStage = "error";
    setupMessage = agyError
      ? agyError
      : t("agy CLI was not found.", "未找到 agy CLI 可执行文件。");
  } else if (backend.state === "not_installed") {
    setupStage = "needsInstall";
    setupMessage = t(
      "Install AIStudio2API to use Google AI Studio.",
      "请先安装本地 AIStudio2API 后端。",
    );
  } else if (backend.state === "error" || backend.error) {
    setupStage = "error";
    setupMessage =
      backend.error ?? t("AIStudio2API error.", "AIStudio2API 后端异常。");
  } else if (backend.accountsReadError) {
    setupStage = "error";
    setupMessage = backend.accountsReadError;
  } else if (backend.state === "stopped") {
    setupStage = "idle";
    setupMessage = t(
      "Backend is stopped and will auto-start on the next message.",
      "本地后端当前未启动，发送消息时会自动启动（也可以点击「启动服务」）。",
    );
  } else if (
    backend.mode === "managed" &&
    (backend.accounts.length === 0 || Boolean(backend.accountError))
  ) {
    setupStage = "needsSignIn";
    setupMessage =
      backend.accountError ??
      t(
        "Add a Google account in AIStudio2API to start chatting.",
        "请在 AIStudio2API 中导入 Google 账号后再开始对话。",
      );
  }

  return {
    setupStage,
    ...(setupMessage ? { setupMessage } : {}),
    cards,
    account: backend.poolUserLabel,
    version: backend.version ?? agyVersion,
  };
}

export function buildAiStudioQuotaSnapshot(
  backend: StudioBackendSnapshot,
  now = Date.now(),
): PluginQuotaSnapshot {
  if (backend.state !== "running") {
    return {
      account: null,
      updatedAt: now,
      groups: [],
    };
  }

  const groups: PluginQuotaGroup[] = [];
  const cooldownBuckets: PluginQuotaBucket[] = [];

  for (const c of backend.cooldowns) {
    const until = parseCooldownUntilMs(c);
    if (until === null || until <= now) continue;
    const modelName = c.model_id?.trim() || "All models";
    cooldownBuckets.push({
      id: `${c.account_id ?? "pool"}:${modelName}`,
      window: "cooldown",
      name: modelName,
      remainingFraction: 0,
      resetTime: new Date(until).toISOString(),
      description: c.reason?.trim()
        ? t(`Cooling down: ${c.reason.trim()}`, `冷却中：${c.reason.trim()}`)
        : t("Cooling down", "冷却中"),
    });
  }

  if (cooldownBuckets.length > 0) {
    groups.push({
      name: t("Model Cooldowns", "模型冷却"),
      buckets: cooldownBuckets,
    });
  }

  if (backend.mode === "managed" && backend.accounts.length > 0) {
    const readyCount = backend.accounts.filter(
      (a) =>
        a.enabled !== false &&
        typeof a.state === "string" &&
        READY_STATES.has(a.state),
    ).length;
    const fraction = Math.max(
      0,
      Math.min(1, readyCount / backend.accounts.length),
    );
    groups.push({
      name: t("AI Studio Pool", "AI Studio 账号池"),
      description: backend.dailyUsageSummary ?? undefined,
      buckets: [
        {
          id: "pool-ready",
          window: "pool",
          name: t(
            `${readyCount}/${backend.accounts.length} accounts available`,
            `${readyCount}/${backend.accounts.length} 个账号可用`,
          ),
          remainingFraction: fraction,
        },
      ],
    });
  }

  return {
    account: backend.poolUserLabel,
    updatedAt: now,
    groups,
  };
}
