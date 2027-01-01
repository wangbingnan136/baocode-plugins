import {
  defineKernel,
  resolveLocalized,
  formatForeignBriefBody,
  formatForeignBriefReminder,
  splitPath,
  type McpActionParams,
  type CommandStatus,
  type FileChangeKind,
  type FileOriginal,
  type ForeignBrief,
  type ImageAttachment,
  type InteractionAnswer,
  type KernelCapability,
  type KernelCommand,
  type KernelHostContext,
  type KernelOption,
  type KernelSession,
  type KernelSessionContext,
  type KernelTurn,
  type KernelTask,
  type LocalizedText,
  type ModelSettingState,
  type ProjectRecord,
  type Question,
  type SessionEmitter,
  type SessionRecord,
  type ToolStatus,
  type TurnUsage,
} from "@baocode/kernel-sdk";
import {
  BINARY,
  INSTALL_COMMAND,
  LOGIN_HINT,
  checkCodexHealth,
  codexEnvironment,
  resolveCodexBinary,
  resolveExtraArgs,
  initializeCodex,
  openCodex,
  redactDiagnostics,
  resolveEffectiveCodexHome,
} from "./connection.ts";
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { workspaceDiff } from "./workspace_diff.ts";
import { fileDiff } from "./items.ts";
import { renderHistoryTurn, type ThreadResult, type HistoryTurn, type Row } from "./history.ts";
import { restoreSwarm, readSwarmTranscript } from "./swarm.ts";
import { CodexActivity } from "./activity.ts";
import { auxiliaryPrompt } from "./auxiliary.ts";
import { asyncQuestions, CodexInteractions } from "./interactions.ts";
import { CodexTerminals } from "./terminals.ts";
import { CodexMcpStatus } from "./mcp_status.ts";
import {
  DEFAULT_CONTEXTS,
  DEFAULT_EFFORTS,
  DEFAULT_FAST,
  DEFAULT_MODELS,
  getModelRetryDelaysMs,
  getModels,
  listModels,
  modelListMark,
  normalizeSpeed,
  readLastModels,
  saveLastModels,
} from "./models.ts";
import { resolveCodexHomeForAccount } from "./accounts.ts";
import { addonArgs, addonEnv, addonsForThread, threadAddons } from "./addons.ts";
import {
  answerCommand,
  COMMAND_NAMES,
  elsewhere,
  parseCommand,
  reviewTarget,
  sessionCommands,
} from "./commands.ts";
import { compatibility, mismatch } from "./compat.ts";
import { keepContext, keptContext } from "./context.ts";
import { listedHomes, separateArgs, sharedHookKey, threadsHome } from "./separate.ts";
import { codexStatusHooks, rateLimitWindows } from "./status.ts";
import { CodexClient, CodexRpcError } from "./client.ts";
import { codexServerName, prepareCodexMcpConfig, type CodexMcpConfig } from "./mcp.ts";
import { goalCheck, goalNote, keptGoal, NO_GOAL_ON_CLAUDE, parseGoalCommand, type CodexGoal } from "./goal.ts";
import {
  parseModelArgs, presetCard, presetName, presetProblem, PRESETS_USAGE, SLOTS, type Preset, type PresetPick, type Presets,
} from "./presets.ts";
import { approvalOf, deniedNotice } from "./reviews.ts";
import {
  buildSessionCommands,
  commandsSignature,
  dedupeCodexSkills,
  expandBriefCommand,
  expandBriefSkill,
  expandCodexSkillInline,
  findDollarSkillMentions,
  formatSkillsListNotice,
  normalizeSkillPathKey,
  parseSkillsListDetails,
  resolveSkillExtraRoots,
  resolveSlashSkillInvocation,
  scanLocalCodexSkills,
  type CodexSkillEntry,
  type ResolvedSkillCatalog,
} from "./skills.ts";

const DEFAULT_CONTEXT_WINDOW = 272_000;
const MAX_CATALOG_PAGES = 5;
const SLASH_COMMAND_PATTERN = /^\/[^\s/]+(?:\s|$)/;
const UNSUPPORTED_INSTRUCTIONS_PATTERN =
  /unknown field|unrecognized field|invalid param|baseInstructions|developerInstructions/i;
const UNSUPPORTED_CONFIG_PATTERN =
  /unknown field|unrecognized field|invalid param|\bconfig\b|model_context_window/i;
const SERVICE_TIER_FIELD_PATTERN = /serviceTier|service_tier/i;
const UNSUPPORTED_SERVICE_TIER_PATTERN =
  /unknown field|unrecognized field|invalid param|serviceTier|service_tier/i;
const UNSUPPORTED_SKILL_INPUT_PATTERN =
  /unknown variant|unknown field|invalid.*skill|unsupported.*skill|UserInput/i;
const APPROVAL_POLICY_FIELD_PATTERN =
  /approvalPolicy|approval_policy|granular|sandbox_approval|skill_approval|request_permissions|mcp_elicitations|AskForApproval/i;
const UNSUPPORTED_APPROVAL_POLICY_PATTERN =
  /unknown variant|unknown field|unrecognized field|invalid type|expected a string|invalid param|approvalPolicy|approval_policy|granular|AskForApproval/i;
const UNSUPPORTED_REMOTE_APPROVAL_MODE_PATTERN =
  /default_tools_approval_mode|unknown configuration field[^\n]*mcp_servers|unknown field[^\n]*mcp_servers/i;

function parseContextTokens(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
  }
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replaceAll("_", "").replaceAll(",", "");
  if (!normalized || normalized === "default") return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(normalized);
  if (!match) return undefined;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const unit = match[2];
  const mult = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
  const tokens = Math.round(num * mult);
  return tokens > 0 ? tokens : undefined;
}

function normalizeContextSelection(value: string | undefined): string {
  if (!value) return "default";
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "default") return "default";
  if (DEFAULT_CONTEXTS.some((o) => o.id === trimmed)) return trimmed;
  const tokens = parseContextTokens(trimmed);
  return tokens !== undefined ? String(tokens) : "default";
}

type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";
type ApprovalPolicy = "untrusted" | "on-request" | "never";
interface GranularApprovalPolicy {
  granular: {
    sandbox_approval: boolean;
    rules: boolean;
    skill_approval: boolean;
    request_permissions: boolean;
    mcp_elicitations: boolean;
  };
}
type CodexApprovalPolicy = ApprovalPolicy | GranularApprovalPolicy;

const GRANULAR_MCP_ONLY_APPROVAL: GranularApprovalPolicy = {
  granular: {
    sandbox_approval: false,
    rules: false,
    skill_approval: false,
    request_permissions: false,
    mcp_elicitations: true,
  },
};

function isGranularApprovalPolicy(value: unknown): value is GranularApprovalPolicy {
  return typeof value === "object" && value !== null && "granular" in value;
}

function asCodexRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyCodexString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function extractCodexImages(value: unknown, out: ImageAttachment[]): void {
  if (!value) return;
  if (Array.isArray(value)) {
    for (const entry of value) extractCodexImages(entry, out);
    return;
  }
  const rec = asCodexRecord(value);
  if (!rec || rec.type !== "image") return;
  const name = nonEmptyCodexString(rec.name);
  const flatData = nonEmptyCodexString(rec.data);
  if (flatData) {
    const mediaType =
      nonEmptyCodexString(rec.mediaType ?? rec.mimeType ?? rec.media_type) ?? "image/png";
    out.push({ data: flatData, mediaType, ...(name ? { name } : {}) });
    return;
  }
  const src = asCodexRecord(rec.source);
  if (!src) return;
  const srcType = nonEmptyCodexString(src.type);
  if (srcType && srcType !== "base64") return;
  const srcData = nonEmptyCodexString(src.data);
  if (!srcData) return;
  const mediaType =
    nonEmptyCodexString(
      src.media_type ?? src.mediaType ?? src.mimeType ?? rec.mediaType ?? rec.mimeType,
    ) ?? "image/png";
  out.push({ data: srcData, mediaType, ...(name ? { name } : {}) });
}

function extractCodexMcpContent(result: unknown): {
  output?: string;
  images: ImageAttachment[];
  isError: boolean;
} {
  const images: ImageAttachment[] = [];
  if (typeof result === "string") {
    return { output: result, images, isError: false };
  }
  const rec = asCodexRecord(result);
  if (!rec) {
    if (Array.isArray(result)) {
      extractCodexImages(result, images);
      const parts: string[] = [];
      for (const block of result) {
        if (typeof block === "string") parts.push(block);
        else {
          const b = asCodexRecord(block);
          if (b && typeof b.text === "string") parts.push(b.text);
        }
      }
      return {
        output: parts.length > 0 ? parts.join("\n") : undefined,
        images,
        isError: false,
      };
    }
    return { images, isError: false };
  }

  const isError = rec.isError === true;
  const parts: string[] = [];
  if (Array.isArray(rec.content)) {
    extractCodexImages(rec.content, images);
    for (const block of rec.content) {
      if (typeof block === "string") {
        parts.push(block);
        continue;
      }
      const b = asCodexRecord(block);
      if (!b) continue;
      if (typeof b.text === "string") {
        parts.push(b.text);
      } else if (b.type === "resource") {
        const resource = asCodexRecord(b.resource);
        if (resource && typeof resource.text === "string") {
          parts.push(resource.text);
        } else if (resource) {
          parts.push(JSON.stringify(resource));
        }
      }
    }
  }
  if (parts.length > 0) {
    return { output: parts.join("\n"), images, isError };
  }
  if (
    images.length === 0 &&
    rec.structuredContent !== undefined &&
    rec.structuredContent !== null
  ) {
    return {
      output:
        typeof rec.structuredContent === "string"
          ? rec.structuredContent
          : JSON.stringify(rec.structuredContent, null, 2),
      images,
      isError,
    };
  }
  return { images, isError };
}

interface CodexThreadEntry {
  id?: string;
  name?: string | null;
  preview?: string | null;
  cwd?: string;
  path?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

interface CodexCommandAction {
  type?: string;
  path?: string | null;
  query?: string | null;
  command?: string;
}

interface CodexFileUpdateChange {
  path?: string;
  diff?: string;
  kind?: { type?: string };
}

interface CodexTokenCounts {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
}

interface CodexTokenBreakdown {
  input: number;
  cachedInput: number;
  output: number;
  reasoningOutput: number;
  hasCached: boolean;
  hasReasoning: boolean;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseCodexBreakdown(counts: CodexTokenCounts | undefined): CodexTokenBreakdown | null {
  if (!counts || typeof counts !== "object") return null;
  const input = asFiniteNumber(counts.inputTokens);
  const cachedInput = asFiniteNumber(counts.cachedInputTokens);
  const output = asFiniteNumber(counts.outputTokens);
  const reasoningOutput = asFiniteNumber(counts.reasoningOutputTokens);
  if (
    input === undefined &&
    cachedInput === undefined &&
    output === undefined &&
    reasoningOutput === undefined
  ) {
    return null;
  }
  return {
    input: input ?? 0,
    cachedInput: cachedInput ?? 0,
    output: output ?? 0,
    reasoningOutput: reasoningOutput ?? 0,
    hasCached: cachedInput !== undefined,
    hasReasoning: reasoningOutput !== undefined,
  };
}

function zeroCodexBreakdown(): CodexTokenBreakdown {
  return {
    input: 0,
    cachedInput: 0,
    output: 0,
    reasoningOutput: 0,
    hasCached: false,
    hasReasoning: false,
  };
}

function diffCodexBreakdown(
  current: CodexTokenBreakdown,
  baseline: CodexTokenBreakdown,
): CodexTokenBreakdown | null {
  if (
    current.input < baseline.input ||
    current.cachedInput < baseline.cachedInput ||
    current.output < baseline.output ||
    current.reasoningOutput < baseline.reasoningOutput
  ) {
    return null;
  }
  return {
    input: current.input - baseline.input,
    cachedInput: current.cachedInput - baseline.cachedInput,
    output: current.output - baseline.output,
    reasoningOutput: current.reasoningOutput - baseline.reasoningOutput,
    hasCached: current.hasCached || baseline.hasCached,
    hasReasoning: current.hasReasoning || baseline.hasReasoning,
  };
}

function addCodexBreakdown(
  base: CodexTokenBreakdown | null,
  step: CodexTokenBreakdown,
): CodexTokenBreakdown {
  if (!base) return { ...step };
  return {
    input: base.input + step.input,
    cachedInput: base.cachedInput + step.cachedInput,
    output: base.output + step.output,
    reasoningOutput: base.reasoningOutput + step.reasoningOutput,
    hasCached: base.hasCached || step.hasCached,
    hasReasoning: base.hasReasoning || step.hasReasoning,
  };
}

function codexBreakdownKey(b: CodexTokenBreakdown, totalTokens?: number): string {
  return `${b.input}:${b.cachedInput}:${b.output}:${b.reasoningOutput}:${totalTokens ?? ""}`;
}

export const CODEX_CAPABILITIES = [
  "model",
  "mode",
  "permission",
  "autoApprove" as KernelCapability, // Optional capability added after the 0.11 SDK.
  "effort",
  "contextSize",
  "fast",
  "commands",
  "startPlans",
  "suggestFiles",
  "context",
  "usage",
  "backgroundTasks",
  "queue",
  "watchEdits",
  "rewind",
  "fork",
  "rename",
  "images",
  "loadHistory",
  "catalog",
  "mcp",
  "mcpServers",
  "subagents",
  "swarm",
  "quota",
  "auxiliary",
  "remote",
  "auth",
  "actions",
  "statusPanel",
] as const;

const MODES: KernelOption[] = [
  {
    id: "agent",
    label: "Agent",
    description: "Edit the workspace, ask before commands",
  },
  {
    id: "plan",
    label: "Plan",
    description: "Prepare a plan without modifying the workspace",
  },
  {
    id: "ask",
    label: "Ask",
    description: "Read-only: answer questions",
  },
];

const PERMISSIONS: KernelOption[] = [
  { id: "default", label: "Ask on request" },
  { id: "acceptEdits", label: "Allow workspace edits" },
  { id: "auto", label: "Approve for me", description: "Codex reviews what it would ask" },
  { id: "dontAsk", label: "Reject requests for extra access" },
  { id: "bypassPermissions", label: "Full access without prompts", caution: true },
];

interface DeferredAnswer {
  text: string;
  finish(delivered: boolean): void;
}

interface QueuedTurn {
  turn: KernelTurn;
  emit: SessionEmitter;
  resolve: () => void;
  reject: (err: unknown) => void;
}


function toSandboxPolicy(
  mode: SandboxMode,
  writableRoots: readonly string[] = [],
): Record<string, unknown> {
  if (mode === "read-only") {
    return { type: "readOnly", networkAccess: false };
  }
  if (mode === "danger-full-access") {
    return { type: "dangerFullAccess" };
  }
  return {
    type: "workspaceWrite",
    writableRoots: [...writableRoots],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

function toSessionRecord(thread: CodexThreadEntry): SessionRecord | null {
  if (!thread.id || !thread.cwd) return null;
  const firstLine = thread.preview?.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  const title = (thread.name?.trim() || firstLine || "Codex session").slice(0, 120);
  const seconds = thread.updatedAt ?? thread.createdAt ?? 0;
  return {
    id: thread.id,
    title,
    updatedAt: Math.round(seconds * 1000),
    cwd: thread.cwd,
    ...(thread.path ? { path: thread.path } : {}),
  };
}

async function listCodexThreads(ctx: KernelHostContext, cwd?: string): Promise<SessionRecord[]> {
  const lists = await Promise.all(listedHomes(ctx).map((home) => listThreadsIn(home, ctx, cwd)));
  return lists.flat().sort((a, b) => b.updatedAt - a.updatedAt);
}

async function listThreadsIn(
  codexHome: string | undefined,
  ctx: KernelHostContext,
  cwd?: string,
): Promise<SessionRecord[]> {
  let client: CodexClient | undefined;
  try {
    client = await openCodex(ctx, undefined, { codexHome });
    const records: SessionRecord[] = [];
    const cursors = new Set<string>();
    const ids = new Set<string>();
    let cursor: string | null | undefined = null;
    let supportsSortKey = true;
    for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
      const params: Record<string, unknown> = { archived: false, limit: 100 };
      if (supportsSortKey) params.sortKey = "updated_at";
      if (cwd) params.cwd = cwd;
      if (cursor) params.cursor = cursor;
      let response: {
        data?: CodexThreadEntry[];
        nextCursor?: string | null;
      };
      try {
        response =
          (await client.request<{
            data?: CodexThreadEntry[];
            nextCursor?: string | null;
          }>("thread/list", params)) ?? {};
      } catch (err) {
        if (supportsSortKey && err instanceof CodexRpcError && err.code === -32602) {
          supportsSortKey = false;
          delete params.sortKey;
          response =
            (await client.request<{
              data?: CodexThreadEntry[];
              nextCursor?: string | null;
            }>("thread/list", params)) ?? {};
        } else {
          throw err;
        }
      }
      for (const thread of response.data ?? []) {
        const record = toSessionRecord(thread);
        if (record && !ids.has(record.id)) {
          ids.add(record.id);
          records.push(record);
        }
      }
      if (!response.nextCursor || cursors.has(response.nextCursor)) break;
      cursors.add(response.nextCursor);
      cursor = response.nextCursor;
    }

    records.sort((a, b) => b.updatedAt - a.updatedAt);
    return records;
  } catch (err) {
    ctx.log("warn", "Failed to list Codex threads", {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  } finally {
    await client?.close();
  }
}

class CodexSession implements KernelSession {
  private readonly ctx: KernelSessionContext;
  private readonly rootCwd?: string;
  private readonly warnings: string[] = [];
  private importPreview?: { cwd: string; expires: number; items: Record<string, unknown>[] };
  private readonly pendingImports = new Set<string>();
  private voiceThread?: string;
  private resetAttempt?: { account: string; key: string; expires: number };
  private client: CodexClient | null = null;
  private pendingClient: CodexClient | null = null;
  private mcpConfig: CodexMcpConfig | null = null;
  private connectPromise: Promise<CodexClient> | null = null;
  private threadId: string | null = null;
  private resumeId?: string;
  private threadPromise: Promise<string> | null = null;
  private generation = 0;
  private readonly queue: QueuedTurn[] = [];
  private running = false;
  private turnIds = new Map<string, string>();
  private readonly extraTurnItems = new Map<string, string>();
  private historyMode?: string;
  private loadedHistory = false;
  private historyCursor?: string;
  private loadingHistory = false;
  private readonly finishedIds = new Set<string>();
  private agentTasks: KernelTask[] = [];
  private terminalTasks: KernelTask[] = [];
  private terminals?: CodexTerminals;
  private readonly activity = new CodexActivity(
    () => this.currentEmit,
    () => this.threadId,
    (tasks) => {
      this.agentTasks = tasks;
      this.publishTasks();
    },
  );
  private interactions?: CodexInteractions;
  private mcpStatus?: CodexMcpStatus;
  private readonly mcpOverrides = new Map<string, { enabled: boolean; host?: string }>();
  private changingMcp?: Promise<unknown>;
  private selectedPermission: string;
  private contextUsed = 0;
  private pendingPlan?: { id: string; text: string };
  private needsDefaultModeSync = false;
  private manualCompact = false;
  private hasServerModels = false;
  private modelRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private activeMode?: "agent" | "ask" | "plan";
  private activeSandbox?: SandboxMode;
  private compactReported = false;
  private readonly edits = new Map<string, Promise<void>>();
  private readonly editHooks = new Set<Promise<void>>();
  private disposed = false;
  private clientProxyKey: string | null = null;
  private clientThreadSettings?: string;
  private clientModelList?: string;
  private mismatchTold?: string;
  private pendingProxyRelease = false;
  private unsubConfig: (() => void) | null = null;
  private pendingBrief?: { text: string; remember?: () => void };
  private addonContext?: Record<string, { kind: string; value: string }>;

  private models: KernelOption[] = [...DEFAULT_MODELS];
  private selectedModel: string;
  private explicitModel: boolean;
  private selectedMode: "agent" | "ask" | "plan";
  private beforePlan: "agent" | "ask" = "agent";
  private selectedEffort: string;
  private effortByModel: Record<string, string> = {};
  private effortOptionsByModel: Record<string, KernelOption[]> = {};
  private selectedContext: string;
  private contextByModel: Record<string, string> = {};
  private selectedFast = "standard";
  private explicitFast = false;
  private fastByModel: Record<string, string> = {};
  private fastOptionsByModel: Record<string, KernelOption[]> = {};
  private fastWireTierByModel: Record<string, string> = {};
  private hasServerFastMetadata = false;
  private appliedServiceTier: string | null | undefined = undefined;
  private serverRejectsServiceTier = false;
  private serverRejectsGranularApproval = false;
  private serverRejectsRemoteApprovalMode = false;
  private appliedContextWindow: number | null = null;
  private threadHasRollout = false;
  private contextWindow = DEFAULT_CONTEXT_WINDOW;

  private activeTurnId: string | null = null;
  private serverTurnId: string | null = null;
  private turnStartedAt: number | null = null;
  private pendingInterrupt: Promise<void> | null = null;
  private subTurnResolver: ((interrupted: boolean) => void) | null = null;
  private lastTotalUsage: CodexTokenBreakdown | null = null;
  private turnBaselineTotal: CodexTokenBreakdown | null = null;
  private turnLatestTotal: CodexTokenBreakdown | null = null;
  private turnLastAccum: CodexTokenBreakdown | null = null;
  private turnPrevTotalKey: string | null = null;
  private readonly sentTurns = new Set<string>();
  private readonly cancelledTurns = new Set<string>();
  private readonly pendingCancelResolvers = new Map<string, () => void>();

  private localSkills: CodexSkillEntry[] = [];
  private serverSkills: CodexSkillEntry[] | null = null;
  private disabledSkillNames = new Set<string>();
  private disabledSkillPaths = new Set<string>();
  private lastCommandsSig = "";
  private skillsRefreshPromise: Promise<void> | null = null;
  private serverRejectsSkillInput = false;

  /** The goal of this conversation, as Codex last told. */
  private goal: CodexGoal | null = null;
  private goalSynced = false;
  /** It is one another agent was at: Codex hears of it once it is resumed. */
  private goalToSet = false;
  /** Codex was told to leave the goal, and has not answered yet. */
  private goalPausing = false;
  /** The goal as Codex called it met for the first time: it has yet to look again (see `turnsOver`). */
  private goalClaim: CodexGoal | null = null;
  private goalRechecked = false;
  /** What the automatic review turned down in this conversation. */
  private denied: Record<string, unknown>[] = [];
  private readonly usedApprovals = new Set<unknown>();
  /** Turns Codex has begun, its own toward a goal among them. */
  private turnsBegun = 0;
  /** How many that were as the last one ended: the next can be told in the same breath, before who waits hears of it. */
  private begunAtEnd = 0;
  /** In a turn, and Codex in none: before its next one toward a goal, or the user's answer. */
  private between = false;
  /** What there is still to tell the model for each question it did not wait on. */
  private readonly asked = new Set<Promise<DeferredAnswer | undefined>>();

  private readonly textLength = new Map<string, number>();
  private readonly reasoning = new Map<string, string>();
  private readonly reasoningStartedAt = new Map<string, number>();
  private readonly reasoningPart = new Map<string, number>();
  private readonly commandStartedAt = new Map<string, number>();
  private readonly commands = new Map<string, Record<string, unknown>>();
  private readonly commandOutput = new Map<string, string>();
  private readonly mcpToolCalls = new Map<string, Record<string, unknown>>();
  private readonly planText = new Map<string, string>();
  private readonly disablesBuiltinTools: boolean;
  private currentEmit: SessionEmitter;

  constructor(ctx: KernelSessionContext) {
    this.ctx = { ...ctx };
    this.rootCwd = ctx.cwd;
    this.currentEmit = ctx.emit;
    this.disablesBuiltinTools =
      Array.isArray(ctx.workspace?.tools) && ctx.workspace.tools.length === 0;
    const accountCodexHome = resolveCodexHomeForAccount(ctx.host, ctx.accountId);
    const cachedCatalog = readLastModels(ctx.host, {
      accountId: ctx.accountId,
      codexHome: accountCodexHome,
    });
    if (cachedCatalog) {
      this.models = cachedCatalog.models;
      this.effortOptionsByModel = cachedCatalog.effortsByModel;
      this.fastOptionsByModel = cachedCatalog.fastByModel;
      this.fastWireTierByModel = cachedCatalog.fastWireTierByModel;
      this.hasServerFastMetadata = Object.keys(cachedCatalog.fastByModel).length > 0;
    }
    const model = ctx.settings.model || ctx.model;
    this.explicitModel = !!model;
    this.selectedModel = model || cachedCatalog?.defaultModel || this.models[0]!.id;
    const mode = ctx.settings.mode;
    this.selectedMode = mode === "agent" || mode === "ask" || mode === "plan"
      ? mode : ctx.permissionMode === "plan" ? "plan" : "agent";
    const permission = ctx.settings.permission || ctx.permissionMode;
    this.selectedPermission = PERMISSIONS.find((opt) => opt.id === permission)?.id ?? "default";
    const rawEffort = ctx.settings.effort || ctx.effort;
    this.selectedEffort = rawEffort || "medium";
    if (rawEffort) this.effortByModel[this.selectedModel] = this.selectedEffort;
    if (cachedCatalog) {
      for (const { id } of cachedCatalog.models) {
        const choices = cachedCatalog.effortsByModel[id];
        if (choices && !choices.length) {
          delete this.effortByModel[id];
          continue;
        }
        const existing = this.effortByModel[id];
        if (!existing || (choices && !choices.some((item) => item.id === existing))) {
          const fallback = cachedCatalog.defaults[id] || choices?.[0]?.id;
          if (fallback) this.effortByModel[id] = fallback;
        }
      }
      this.selectedEffort = this.effortByModel[this.selectedModel] ?? this.selectedEffort;
    }
    const rawContext =
      nonEmptyCodexString(ctx.settings.context) ??
      (typeof ctx.autocompact === "number" && ctx.autocompact > 0
        ? String(Math.trunc(ctx.autocompact))
        : undefined);
    this.selectedContext = normalizeContextSelection(rawContext);
    if (rawContext) this.contextByModel[this.selectedModel] = this.selectedContext;
    const rawFast = nonEmptyCodexString(ctx.settings.fast) ?? nonEmptyCodexString(ctx.fast);
    if (rawFast !== undefined) {
      this.explicitFast = true;
      this.selectedFast = normalizeSpeed(rawFast);
      this.fastByModel[this.selectedModel] = this.selectedFast;
    }
    if (cachedCatalog) {
      this.selectedFast = this.speedOn(this.selectedModel, this.selectedFast);
      if (this.fastByModel[this.selectedModel]) {
        this.fastByModel[this.selectedModel] = this.selectedFast;
      }
    }
    this.contextWindow = this.resolveContextWindow() ?? DEFAULT_CONTEXT_WINDOW;
    this.resumeId = ctx.resume?.id;
    const kept = this.resumeId ? keptContext(ctx.host, this.resumeId) : undefined;
    if (kept) {
      this.contextUsed = kept.used;
      if (kept.asked === this.contextWindow) this.contextWindow = kept.window;
      // Before the state: the app takes a window told alone for an empty one.
      ctx.emit.usage({ window: this.contextWindow, used: kept.used });
    }
    this.localSkills = scanLocalCodexSkills({
      cwd: ctx.cwd,
      host: ctx.host,
      accountCodexHome,
    });
    this.emitInitialState(ctx.emit);
    if (typeof ctx.host.onConfigUpdated === "function") {
      this.unsubConfig = ctx.host.onConfigUpdated((update) => {
        if (this.disposed) return;
        const nextProxyKey = JSON.stringify(update.proxyEnv ?? {});
        if (this.clientProxyKey === null || nextProxyKey === this.clientProxyKey) {
          return;
        }
        if (!this.client && !this.connectPromise && !this.pendingClient) {
          this.clientProxyKey = null;
          return;
        }
        if (this.running || this.activeTurnId || this.queue.length > 0) {
          this.pendingProxyRelease = true;
          return;
        }
        this.pendingProxyRelease = false;
        void this.release()
          .then(() => {
            if (!this.disposed) this.currentEmit.health({ status: "idle" });
          })
          .catch(() => {});
      });
    }
  }

  private getSkillCatalog(): ResolvedSkillCatalog {
    const brief = this.resolveBrief();
    const allowBrief = Boolean(brief && brief.ownPrompt !== true);
    const briefCommands = allowBrief && Array.isArray(brief?.commands) ? brief.commands : [];
    const briefSkills =
      allowBrief && !Array.isArray(brief?.commands) && Array.isArray(brief?.skills)
        ? brief.skills
        : [];
    const enabledLocal = this.localSkills.filter(
      (s) =>
        !this.disabledSkillNames.has(s.name.toLowerCase()) &&
        !this.disabledSkillPaths.has(normalizeSkillPathKey(s.path)),
    );
    const codexSkills = this.serverSkills
      ? dedupeCodexSkills([...this.serverSkills, ...enabledLocal])
      : enabledLocal;
    return {
      codexSkills,
      briefCommands,
      briefSkills,
    };
  }

  private buildCommands(): KernelCommand[] {
    const own = sessionCommands(this.ctx.host.locale);
    return buildSessionCommands(own, this.getSkillCatalog(), this.resolveBrief());
  }

  private emitCommandsIfChanged(emit: SessionEmitter): void {
    const commands = this.buildCommands();
    const sig = commandsSignature(commands);
    if (sig === this.lastCommandsSig) return;
    this.lastCommandsSig = sig;
    emit.state({ commands });
  }

  private emitInitialState(emit: SessionEmitter): void {
    const commands = this.buildCommands();
    this.lastCommandsSig = commandsSignature(commands);
    emit.state({
      health: { status: "idle" },
      ...(this.ctx.resume?.id ? { sessionId: this.ctx.resume.id } : {}),
      model: { options: this.models, selected: this.selectedModel },
      mode: { options: MODES, selected: this.selectedMode },
      permission: { options: PERMISSIONS, selected: this.selectedPermission },
      canFork: false,
      effort: this.buildEffortState(),
      contextSize: this.buildContextState(),
      fast: this.buildFastState(),
      commands,
      contextWindow: this.contextWindow,
    });
  }

  private buildContextState(): ModelSettingState {
    const state: ModelSettingState = {
      options: DEFAULT_CONTEXTS,
      selected: this.selectedContext,
    };
    if (Object.keys(this.contextByModel).length > 0) {
      state.selectedByModel = { ...this.contextByModel };
    }
    return state;
  }

  private resolveContextWindow(): number | undefined {
    return (
      parseContextTokens(this.selectedContext) ??
      parseContextTokens(this.ctx.host.config.contextWindow)
    );
  }

  private buildFastState(): ModelSettingState {
    const state: ModelSettingState = {
      toggle: true,
      selected: this.selectedFast,
    };
    if (this.hasServerFastMetadata) {
      state.optionsByModel = { ...this.fastOptionsByModel };
    } else if (!this.hasServerModels) {
      state.options = DEFAULT_FAST;
    } else {
      state.options = [];
    }
    if (Object.keys(this.fastByModel).length > 0) {
      state.selectedByModel = { ...this.fastByModel };
    }
    return state;
  }

  /** `speed` where `model` has it, else the standard one. */
  private speedOn(model: string, speed = "standard"): string {
    // With no list from Codex yet, as it was picked.
    if (!this.hasServerFastMetadata && !this.hasServerModels) return speed;
    return this.fastOptionsByModel[model]?.some(({ id }) => id === speed) ? speed : "standard";
  }

  private resolveServiceTierForRequest(): string | null | undefined {
    if (this.serverRejectsServiceTier) return undefined;
    const model = this.selectedModel;
    const speed = this.speedOn(model, this.fastByModel[model] ?? this.selectedFast);
    if (speed !== "standard") {
      return speed === "fast" ? (this.fastWireTierByModel[model] ?? "fast") : speed;
    }
    if (this.explicitFast || this.appliedServiceTier != null) {
      return null;
    }
    return undefined;
  }

  private buildEffortState(): ModelSettingState {
    const state: ModelSettingState = {
      options: DEFAULT_EFFORTS,
      selected: this.selectedEffort,
    };
    if (Object.keys(this.effortOptionsByModel).length > 0) {
      state.optionsByModel = { ...this.effortOptionsByModel };
    }
    if (Object.keys(this.effortByModel).length > 0) {
      state.selectedByModel = { ...this.effortByModel };
    }
    return state;
  }

  async prepare(emit: SessionEmitter): Promise<void> {
    this.currentEmit = emit;
    try {
      await this.ensureConnected(emit);
      if (this.resumeId && !this.threadId) {
        await this.ensureThread(emit);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      emit.health({ status: "failed", message });
    }
  }

  private requestModel(): string | undefined {
    // Fallback picker entries are suggestions. Let the CLI choose its default
    // if it could not give us a catalog and the user has not selected one.
    return this.explicitModel || this.hasServerModels ? this.selectedModel : undefined;
  }

  private policy(): {
    sandbox: SandboxMode;
    approvalPolicy: CodexApprovalPolicy;
  } {
    const sandbox: SandboxMode =
      this.selectedMode !== "agent" || this.disablesBuiltinTools
        ? "read-only"
        : this.selectedPermission === "bypassPermissions"
          ? "danger-full-access"
          : "workspace-write";
    if (this.selectedPermission === "dontAsk") {
      return { sandbox, approvalPolicy: "never" };
    }
    const needsGranularMcp =
      this.disablesBuiltinTools || (this.selectedMode === "agent" && this.selectedPermission === "bypassPermissions");
    if (needsGranularMcp) {
      return {
        sandbox,
        approvalPolicy: this.serverRejectsGranularApproval ? "never" : GRANULAR_MCP_ONLY_APPROVAL,
      };
    }
    const approvalPolicy: CodexApprovalPolicy =
      sandbox === "read-only" || this.selectedPermission === "bypassPermissions"
        ? "never"
        : "on-request";
    return { sandbox, approvalPolicy };
  }

  async send(turn: KernelTurn, emit: SessionEmitter): Promise<void> {
    if (this.changingMcp) await this.changingMcp;
    if (this.disposed || this.sentTurns.has(turn.id)) return;
    this.sentTurns.add(turn.id);
    if (this.sentTurns.size > 2048) this.sentTurns.delete(this.sentTurns.values().next().value!);
    return new Promise<void>((resolve, reject) => {
      if (this.running) {
        emit.itemUpserted(turn.id, {
          t: "user",
          text: turn.text,
          images: turn.images,
          queued: true,
        });
      }
      this.queue.push({ turn, emit, resolve, reject });
      if (this.running && turn.now) void this.sendQueuedNow(turn.id);
      else void this.drainQueue();
    });
  }

  private async drainQueue(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (!this.disposed && this.queue.length) {
        const entry = this.queue.shift()!;
        try {
          await this.runTurn(entry.turn, entry.emit);
          await Promise.allSettled([...this.editHooks]);
          entry.resolve();
        } catch (e) {
          entry.reject(e);
        }
      }
    } finally {
      this.running = false;
      if (this.pendingProxyRelease && !this.disposed && this.queue.length === 0) {
        this.pendingProxyRelease = false;
        void this.release()
          .then(() => {
            if (!this.disposed) this.currentEmit.health({ status: "idle" });
          })
          .catch(() => {});
      }
    }
  }

  cancelQueued(turnId: string): boolean {
    const idx = this.queue.findIndex((e) => e.turn.id === turnId);
    if (idx < 0) return false;
    const [entry] = this.queue.splice(idx, 1);
    entry.emit.itemRemoved(turnId);
    entry.resolve();
    return true;
  }

  moveQueued(turnId: string, index: number): void {
    const idx = this.queue.findIndex((e) => e.turn.id === turnId);
    if (idx < 0) return;
    const [entry] = this.queue.splice(idx, 1);
    this.queue.splice(Math.max(0, index), 0, entry);
    entry.emit.queueReordered(this.queue.map((e) => e.turn.id));
  }

  private requiresOwnTurn(text: string): boolean {
    const typed = text.trimStart();
    return SLASH_COMMAND_PATTERN.test(typed) || (this.runsShell && /^!(?!!)\s*\S/.test(typed));
  }

  private canSteer(): boolean {
    return this.activeMode === this.selectedMode && this.activeSandbox === this.policy().sandbox;
  }

  private matchesMcpCall(request: Record<string, unknown>): boolean {
    const { threadId, turnId, environmentId, serverName } = request;
    if (!this.threadId || !this.serverTurnId || threadId !== this.threadId || turnId !== this.serverTurnId ||
        !nonEmptyCodexString(serverName) || (environmentId !== null && !nonEmptyCodexString(environmentId))) return false;
    const meta = asCodexRecord(request._meta);
    const itemId = meta?.item_id ?? meta?.itemId ?? request.itemId;
    const tool = meta?.tool_name ?? meta?.toolName ?? meta?.tool ?? request.tool ?? request.toolName;
    for (const call of this.mcpToolCalls.values()) {
      if (itemId !== undefined && call.id !== itemId) continue;
      if (call.threadId === threadId && call.turnId === turnId && call.environmentId === environmentId &&
          call.server === serverName && (tool === undefined || call.tool === tool)) return true;
    }
    return false;
  }

  /** Has the turn under way take up a message; false where that has to wait for its end. */
  async steer(turn: KernelTurn): Promise<boolean> {
    if (this.requiresOwnTurn(turn.text)) return false;
    // Just begun, it is on its way to Codex yet. While a question is open nothing more comes.
    const { activeTurnId } = this;
    for (let waited = 0; waited < 10_000; waited += 50) {
      if (this.serverTurnId || !activeTurnId || this.activeTurnId !== activeTurnId || this.asked.size) break;
      await Bun.sleep(50);
    }
    const { client, threadId, serverTurnId } = this;
    if (!client || !threadId || !serverTurnId || this.manualCompact || !this.canSteer()) return false;
    try {
      await client.request("turn/steer", {
        threadId,
        expectedTurnId: serverTurnId,
        clientUserMessageId: turn.id,
        input: this.buildTurnInput(turn).input,
      });
    } catch (error) {
      // Over by now, or one that takes nothing in (a review).
      if (error instanceof CodexRpcError) return false;
      throw error;
    }
    this.extraTurnItems.set(turn.id, serverTurnId);
    return true;
  }

  async sendQueuedNow(turnId: string): Promise<void> {
    const index = this.queue.findIndex((e) => e.turn.id === turnId);
    if (index < 0) return;
    const entry = this.queue[index];
    const trimmed = entry.turn.text.trimStart();
    const isGoalCommand = parseGoalCommand(trimmed) !== null;
    if (
      !this.threadId ||
      !this.client ||
      !this.serverTurnId ||
      this.manualCompact ||
      this.requiresOwnTurn(trimmed)
    ) {
      this.moveQueued(turnId, 0);
      if (isGoalCommand) {
        void this.cancel();
      }
      return;
    }
    if (!this.canSteer()) {
      this.moveQueued(turnId, 0);
      await this.cancel();
      return;
    }
    this.queue.splice(index, 1);
    const generation = this.generation;
    try {
      const built = this.buildTurnInput(entry.turn);
      const steeredTurnId = this.serverTurnId;
      await this.client.request("turn/steer", {
        threadId: this.threadId,
        expectedTurnId: steeredTurnId,
        clientUserMessageId: turnId,
        input: built.input,
      });
      if (steeredTurnId) this.extraTurnItems.set(turnId, steeredTurnId);
      entry.emit.userMessage(turnId, entry.turn);
      entry.resolve();
    } catch (error) {
      if (this.disposed || this.generation !== generation) {
        entry.emit.itemRemoved(turnId);
        entry.resolve();
      } else if (error instanceof CodexRpcError) {
        // A racing completion or older server rejected steering. Send next.
        this.queue.unshift(entry);
        void this.drainQueue();
      } else {
        // A timeout has unknown delivery status. Never resend automatically.
        entry.emit.notice(turnId + ":steer", "error", "Could not confirm delivery to Codex.");
        entry.emit.itemRemoved(turnId);
        entry.reject(error);
      }
    }
  }

  private buildTurnInput(
    turn: KernelTurn,
    opts?: {
      reminder?: string | null;
      overrideText?: string;
      includeAttachments?: boolean;
      allowSkillResolve?: boolean;
    },
  ): { input: Array<Record<string, unknown>>; fallbackInput?: Array<Record<string, unknown>> } {
    const rawText = opts?.overrideText ?? turn.text;
    const command = rawText.trim();
    const isRemote = this.remoteWorkspace;
    const includeAttachments = opts?.includeAttachments !== false;
    const allowSkillResolve = opts?.allowSkillResolve !== false;
    const notes = includeAttachments ? (turn.notes ?? []) : [];
    const imageItems = includeAttachments
      ? (turn.images ?? []).map((image) => ({
          type: "image",
          url: `data:${image.mediaType || "image/png"};base64,${image.data}`,
        }))
      : [];

    const makeTextItems = (primary: string, extraTexts: string[] = []): Array<Record<string, unknown>> => {
      const texts = [primary, ...extraTexts];
      if (opts?.reminder) {
        if (SLASH_COMMAND_PATTERN.test(command)) texts.push(opts.reminder);
        else texts.unshift(opts.reminder);
      }
      return [
        ...[...texts, ...notes].map((text) => ({
          type: "text",
          text,
          text_elements: [],
        })),
        ...imageItems,
      ];
    };

    if (command === "/init") {
      return {
        input: makeTextItems(
          "Inspect this project and create or update AGENTS.md with concise repository-specific instructions.",
        ),
      };
    }
    if (allowSkillResolve) {
      const catalog = this.getSkillCatalog();
      const slash = resolveSlashSkillInvocation(rawText, catalog, COMMAND_NAMES);
      if (slash?.kind === "invoke") {
        if (slash.target.kind === "codex") {
          const { skill } = slash.target;
          const promptText = slash.args
            ? `Use $${skill.name}\n\n${slash.args}`
            : (skill.defaultPrompt ?? `Use $${skill.name}.`);
          const fallbackText = expandCodexSkillInline(skill, slash.args, !isRemote);
          const fallbackInput = makeTextItems(fallbackText);
          if (this.serverRejectsSkillInput) {
            return { input: fallbackInput };
          }
          return {
            input: [
              ...makeTextItems(promptText),
              { type: "skill", name: skill.name, path: skill.path },
            ],
            fallbackInput,
          };
        }
        if (slash.target.kind === "briefCommand") {
          const expanded = expandBriefCommand(
            slash.target.command,
            slash.args,
            this.ctx.sessionId ?? this.threadId ?? "",
            !isRemote,
          );
          return { input: makeTextItems(expanded) };
        }
        const expanded = expandBriefSkill(slash.target.skill, slash.args);
        return { input: makeTextItems(expanded) };
      }

      const mentions = findDollarSkillMentions(rawText, catalog.codexSkills);
      if (mentions.length > 0) {
        const inlineExtras = mentions.map((s) => expandCodexSkillInline(s, "", !isRemote));
        const fallbackInput = makeTextItems(rawText, inlineExtras);
        if (this.serverRejectsSkillInput) {
          return { input: fallbackInput };
        }
        return {
          input: [
            ...makeTextItems(rawText),
            ...mentions.map((s) => ({ type: "skill", name: s.name, path: s.path })),
          ],
          fallbackInput,
        };
      }
    }

    return { input: makeTextItems(rawText) };
  }

  private async startCodexSubTurn(
    client: CodexClient,
    params: Record<string, unknown>,
    fallbackInput?: Array<Record<string, unknown>>,
  ): Promise<{ turn?: { id?: string } }> {
    let usedFallbackInput = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return (await client.request<{ turn?: { id?: string } }>("turn/start", params)) ?? {};
      } catch (err) {
        if (this.disposed || client.isClosed || this.client !== client) throw err;
        const hasFallbackInput = Boolean(fallbackInput && !usedFallbackInput);
        const hasGranularApproval = isGranularApprovalPolicy(params.approvalPolicy);
        if (
          params.serviceTier !== undefined &&
          this.isUnsupportedServiceTierError(err, hasFallbackInput || hasGranularApproval)
        ) {
          this.serverRejectsServiceTier = true;
          this.ctx.host.log(
            "warn",
            "Codex turn/start rejected serviceTier; retrying without fast service tier",
            { error: err instanceof Error ? err.message : String(err) },
          );
          delete params.serviceTier;
          continue;
        }
        if (
          hasGranularApproval &&
          this.isUnsupportedGranularApprovalError(err, hasFallbackInput)
        ) {
          this.serverRejectsGranularApproval = true;
          this.ctx.host.log(
            "warn",
            "Codex turn/start rejected granular approvalPolicy; falling back to never",
            { error: err instanceof Error ? err.message : String(err) },
          );
          params.approvalPolicy = "never";
          continue;
        }
        if (
          fallbackInput &&
          !usedFallbackInput &&
          this.isUnsupportedSkillInputError(err)
        ) {
          this.serverRejectsSkillInput = true;
          usedFallbackInput = true;
          this.ctx.host.log(
            "warn",
            "Codex turn/start rejected native skill input; falling back to inline skill expansion",
            { error: err instanceof Error ? err.message : String(err) },
          );
          params.input = fallbackInput;
          continue;
        }
        if (hasGranularApproval && this.isUnsupportedGranularApprovalError(err)) {
          this.serverRejectsGranularApproval = true;
          this.ctx.host.log(
            "warn",
            "Codex turn/start rejected granular approvalPolicy; falling back to never",
            { error: err instanceof Error ? err.message : String(err) },
          );
          params.approvalPolicy = "never";
          continue;
        }
        if (params.serviceTier !== undefined && this.isUnsupportedServiceTierError(err)) {
          this.serverRejectsServiceTier = true;
          this.ctx.host.log(
            "warn",
            "Codex turn/start rejected serviceTier; retrying without fast service tier",
            { error: err instanceof Error ? err.message : String(err) },
          );
          delete params.serviceTier;
          continue;
        }
        throw err;
      }
    }
    return {};
  }

  private async runTurn(turn: KernelTurn, emit: SessionEmitter): Promise<void> {
    this.currentEmit = emit;
    this.activeTurnId = turn.id;
    this.pendingPlan = undefined;
    this.serverTurnId = null;
    this.turnStartedAt = Date.now();
    this.manualCompact = false;
    this.activeMode = this.selectedMode;
    this.activeSandbox = this.policy().sandbox;
    this.compactReported = false;

    emit.turnStarted(turn.id);
    emit.userMessage(turn.id, turn);
    let followUps: DeferredAnswer[] = [];

    try {
      let command = turn.text.trim();
      const asked = parseCommand(command);
      if (asked?.name === "presets" && this.runsShell) {
        const client = await this.ensureConnected(emit);
        if (this.activeTurnId !== turn.id) return;
        const answer = await this.presets(client, asked.args);
        if (this.activeTurnId !== turn.id) return;
        emit.notice(`${turn.id}:presets`, "command", "run" in answer ? `▶ ${answer.run}` : answer.said);
        if ("said" in answer) {
          this.endTurn(turn.id, false);
          return;
        }
        command = answer.run;
        turn = { ...turn, text: answer.run };
      }
      const typed = parseCommand(command);
      if (this.voiceThread && typed?.name !== "voice") {
        throw new Error("Stop the voice session before sending a new chat turn.");
      }
      if (typed?.name === "new") {
        if (typed.args) emit.sessionRenamed(typed.args);
        this.goalChanged(null);
        this.resetThread();
        this.mismatchTold = undefined;
        emit.state({ sessionId: null });
        emit.notice(turn.id + ":new", "command", "Started a new Codex conversation.");
        this.endTurn(turn.id, false);
        // The home and add-on hooks are fixed when app-server starts.
        if (this.client && this.clientThreadSettings !== this.threadSettings(threadsHome(this.ctx.host))) {
          await this.recycleHungClient(this.client);
        }
        return;
      }

      const goalCmd = parseGoalCommand(command);
      const allowSkillResolve = !goalCmd;

      if (allowSkillResolve && /^\/(?:skills?)(?:\s|$)/i.test(command)) {
        if (this.skillsRefreshPromise) {
          await Promise.race([this.skillsRefreshPromise, Bun.sleep(2_500)]);
          if (this.activeTurnId !== turn.id) return;
        }
        const parsedSkill = resolveSlashSkillInvocation(
          command,
          this.getSkillCatalog(),
          COMMAND_NAMES,
        );
        if (parsedSkill?.kind === "listSkills") {
          emit.notice(`${turn.id}:skills`, "command", formatSkillsListNotice(this.getSkillCatalog()));
          this.endTurn(turn.id, false);
          return;
        }
        if (parsedSkill?.kind === "unknownSkill") {
          // If not yet connected, connect once and refresh server skills before giving up.
          if (!this.client) {
            await this.ensureConnected(emit);
            if (this.activeTurnId !== turn.id) return;
          }
          if (this.skillsRefreshPromise) {
            await Promise.race([this.skillsRefreshPromise, Bun.sleep(2_500)]);
            if (this.activeTurnId !== turn.id) return;
          }
          const retryParsed = resolveSlashSkillInvocation(
            command,
            this.getSkillCatalog(),
            COMMAND_NAMES,
          );
          if (!retryParsed || retryParsed.kind === "unknownSkill") {
            emit.notice(
              `${turn.id}:skills`,
              "command",
              `Unknown skill: ${parsedSkill.name}.\n\n${formatSkillsListNotice(this.getSkillCatalog())}`,
            );
            this.endTurn(turn.id, false);
            return;
          }
        }
      }

      if (this.pendingInterrupt) {
        await this.pendingInterrupt;
        if (this.activeTurnId !== turn.id) return;
      }

      // Codex reads the user's list of models once, as it starts, and refuses a subagent
      // on one added since: a new one takes the conversation up, where that loses nothing.
      const list = this.client && this.modelList();
      if (list && list !== this.clientModelList && this.ctx.persist !== false &&
          (!this.threadId || this.threadHasRollout) && !this.terminalTasks.length) {
        await this.release(true);
        if (this.activeTurnId !== turn.id) return;
      }

      const client = await this.ensureConnected(emit);
      const unfit = await mismatch(this.ctx.host, client.version, client.executable);
      if (this.activeTurnId !== turn.id) return;
      if (unfit && unfit !== this.mismatchTold) {
        this.mismatchTold = unfit;
        emit.notice("codex:mismatch", "warning", unfit);
      }
      const threadId = await this.ensureThread(emit);
      if (this.activeTurnId !== turn.id) return;
      this.turnBaselineTotal = this.lastTotalUsage ? { ...this.lastTotalUsage } : null;
      this.turnLatestTotal = null;
      this.turnLastAccum = null;
      this.turnPrevTotalKey = null;
      emit.output({ tokens: 0 });

      if (goalCmd?.action === "status" && /^\/goal\s+edit$/i.test(command) && this.goal && this.personalSession) {
        const next = await this.ctx.host.promptInput?.({
          title: { en: "Edit the goal", zh: "编辑目标" }, defaultValue: this.goal.objective,
        });
        if (this.activeTurnId !== turn.id) return;
        if (next?.trim() && this.goal && next.trim() !== this.goal.objective) {
          const { goal } = await client.request<{ goal: CodexGoal }>("thread/goal/set", {
            threadId, objective: next.trim(), origin: "user", status: "paused", tokenBudget: this.goal.tokenBudget,
          });
          this.goalToSet = false;
          this.goalChanged(goal);
        }
      }
      // Else a question asked after switching agents sets Codex to work on it, turn after turn.
      if (this.goalToSet && this.goal?.status === "active" && !goalCmd) {
        this.goalChanged({ ...this.goal, status: "paused" }, {
          en: "It was set before the switch to Codex, so it does not start by itself. ",
          zh: "它是换到 Codex 之前设的，所以不会自己开跑。",
        });
      }
      const resumesGoal = goalCmd?.action === "resume" && this.goal !== null && this.goal.status !== "complete";
      const objective = goalCmd?.action === "set" ? goalCmd.objective
        : this.goalToSet && resumesGoal ? this.goal?.objective : undefined;
      if (goalCmd?.action === "invalid") throw new Error("Use /goal budget <positive number | off> or /goal --budget <tokens> <objective>.");
      if (goalCmd?.action === "budget" && this.goal) {
        const { goal } = await client.request<{ goal: CodexGoal }>("thread/goal/set", {
          threadId, tokenBudget: goalCmd.tokenBudget, origin: "user",
          ...(this.goalToSet ? { objective: this.goal.objective, status: "paused" } : {}),
        });
        this.goalToSet = false;
        this.goalChanged(goal);
      }
      if (goalCmd && goalCmd.action !== "set" && !resumesGoal) {
        await this.manageGoal(client, threadId, goalCmd.action);
        this.endTurn(turn.id, false);
        return;
      }

      const shell = /^!(?!!)\s*(\S[\s\S]*)$/.exec(command)?.[1];
      if (shell && this.runsShell) {
        const over = this.nextSubTurn();
        const before = this.turnsBegun;
        await client.request("thread/shellCommand", { threadId, command: shell });
        // An acknowledgement alone is not a successful shell turn. Do not retry an ambiguous delivery.
        for (let n = 0; this.turnsBegun === before && this.activeTurnId === turn.id && n < 100; n++) await Bun.sleep(20);
        if (this.turnsBegun === before) throw new Error("Codex did not confirm starting the shell command.");
        this.threadHasRollout = true;
        const interrupted = await this.turnsOver(turn.id, over);
        if (this.activeTurnId === turn.id) this.endTurn(turn.id, interrupted);
        return;
      }
      // Codex tells the model of it; the turn below has it try again.
      let approval = 0;
      if (typed?.name === "approve" && this.runsShell) {
        if (!typed.args) approval = this.denied.length;
        else if (/^[1-9]\d*$/.test(typed.args)) approval = Number(typed.args);
      }
      const candidate = this.denied[approval - 1];
      const denied = candidate && !this.usedApprovals.has(candidate.reviewId) ? candidate : undefined;
      if (denied) {
        if (denied.threadId !== threadId) throw new Error("The approval belongs to a different thread.");
        await client.request("thread/approveGuardianDeniedAction", approvalOf(denied));
        this.usedApprovals.add(denied.reviewId);
      }
      const answer = typed && !denied && (await this.answerTyped(client, threadId, typed));
      if (this.activeTurnId !== turn.id) return;
      if (answer) {
        emit.notice(`${turn.id}:command`, "command", answer);
        this.sendInterrupt(); // As in `manageGoal`.
        this.endTurn(turn.id, false);
        return;
      }

      const review = typed?.name === "review";
      if (typed?.name === "compact" || review) {
        if (review && (this.policy().sandbox === "read-only" || this.selectedMode !== "agent")) {
          throw new Error("Switch to Agent mode to run a native review.");
        }
        this.manualCompact = !review;
        if (this.manualCompact) emit.activity("compacting");
        const subTurnDone = this.nextSubTurn();
        const result = review
          ? await client.request<{ turn?: { id?: string } }>("review/start", {
              threadId,
              delivery: "inline",
              target: reviewTarget(typed!.args),
            })
          : await client.request<{ turn?: { id?: string } }>("thread/compact/start", { threadId });
        this.acceptTurnId(turn.id, result.turn?.id);
        const subInterrupted = await subTurnDone;
        if (this.activeTurnId === turn.id) this.endTurn(turn.id, subInterrupted);
        return;
      }

      // If this turn looks like a skill invocation and server skills are still
      // loading, wait briefly so system/remote skills can resolve cleanly.
      if (
        allowSkillResolve &&
        this.skillsRefreshPromise &&
        (command.startsWith("/") || command.includes("$"))
      ) {
        await Promise.race([this.skillsRefreshPromise, Bun.sleep(2_500)]);
        if (this.activeTurnId !== turn.id) return;
      }

      const pending = this.pendingBrief;
      const fallbackReminder = pending && formatForeignBriefReminder({
        files: [], skills: [], instructions: pending.text,
      });

      let said = goalCmd ? (resumesGoal ? "Go on with the goal." : objective)
        : denied ? "I approve what the automatic review did not allow. Do it now."
        : typed?.name === "plan" ? typed.args : undefined;
      for (let part = 0; ; part++) {
        const built = this.buildTurnInput(turn, {
          reminder: part === 0 ? fallbackReminder : null,
          overrideText: said,
          includeAttachments: part === 0,
          allowSkillResolve: part === 0 && allowSkillResolve,
        });

        const params: Record<string, unknown> = {
          threadId,
          input: built.input,
          ...(this.addonContext && { additionalContext: this.addonContext }),
          clientUserMessageId: part === 0 ? turn.id : `${turn.id}:${part}`,
          ...this.turnSettings(),
        };

        const subTurnDone = this.nextSubTurn();
        this.activeMode = this.selectedMode;
        this.activeSandbox = this.policy().sandbox;
        // The selection can change while Codex is acknowledging the previous mode.
        const sentPlan = this.activeMode === "plan";
        const started = await this.startCodexSubTurn(client, params, built.fallbackInput);
        for (const answer of followUps) answer.finish(this.activeTurnId === turn.id);
        followUps = [];
        if (pending && this.pendingBrief === pending) {
          pending.remember?.();
          this.pendingBrief = undefined;
        }
        if (params.serviceTier !== undefined) {
          this.appliedServiceTier =
            typeof params.serviceTier === "string" ? params.serviceTier : null;
        }
        this.threadHasRollout = true;
        if (params.collaborationMode) this.needsDefaultModeSync = sentPlan;
        this.acceptTurnId(turn.id, started.turn?.id);
        if (part === 0 && (objective || resumesGoal)) {
          await this.setGoal(client, threadId, objective, goalCmd?.action === "set" ? goalCmd.tokenBudget : this.goal?.tokenBudget);
        }
        const interrupted = await this.turnsOver(turn.id, subTurnDone);
        if (this.activeTurnId !== turn.id) return;
        // What the model asked and went on without: the answers are its next message.
        followUps = interrupted ? [] : await this.answers();
        said = followUps.map((entry) => entry.text).join("\n\n");
        if (this.activeTurnId !== turn.id) return;
        if (!said || this.disposed || this.client !== client) {
          this.endTurn(turn.id, interrupted);
          return;
        }
      }
    } catch (err) {
      if (this.activeTurnId !== turn.id) return;
      const message = err instanceof Error ? err.message : String(err);
      const reason = err instanceof CodexRpcError && err.code === -32601
        ? resolveLocalized({ en: "This Codex CLI does not support this command.", zh: "当前 Codex CLI 不支持此命令。" }, this.ctx.host.locale)
        : redactDiagnostics(message);
      emit.notice(`${turn.id}:error`, "error", reason);
      if (this.activeTurnId === turn.id) {
        this.sendInterrupt(); // One of Codex's own may be under way.
        this.endTurn(turn.id, true);
      }
      return;
    } finally {
      for (const answer of followUps) answer.finish(false);
    }
  }

  /** What the user has picked, for the next turn and those after it. */
  private turnSettings(): Record<string, unknown> {
    const { sandbox, approvalPolicy } = this.policy();
    const effort =
      this.effortOptionsByModel[this.selectedModel]?.length === 0
        ? undefined
        : (this.effortByModel[this.selectedModel] ?? this.selectedEffort);
    const requestedModel = this.requestModel();
    const writableRoots = [
      ...(this.resolveBrief()?.directories ?? []),
      ...(this.ctx.workspace?.folders ?? []),
      ...(this.ctx.workspace?.reaches ?? []),
    ].filter((d, i, arr) => d.length > 0 && arr.indexOf(d) === i);
    const settings: Record<string, unknown> = {
      model: requestedModel,
      approvalPolicy,
      // Codex keeps the last one to a thread, and with some accounts takes auto_review by itself.
      approvalsReviewer: this.selectedPermission === "auto" ? "auto_review" : "user",
      sandboxPolicy: toSandboxPolicy(sandbox, writableRoots),
    };
    if (this.ctx.cwd) settings.cwd = this.ctx.cwd;
    if (effort && (requestedModel || this.ctx.settings.effort || this.ctx.effort))
      settings.effort = effort;
    const desiredServiceTier = this.resolveServiceTierForRequest();
    if (desiredServiceTier !== undefined) settings.serviceTier = desiredServiceTier;
    const plan = this.selectedMode === "plan";
    if ((plan || this.needsDefaultModeSync) && requestedModel) {
      settings.collaborationMode = {
        mode: plan ? "plan" : "default",
        settings: {
          model: requestedModel,
          reasoning_effort: effort ?? null,
          developer_instructions: null,
        },
      };
    }
    return settings;
  }

  private get remoteWorkspace(): boolean {
    return this.disablesBuiltinTools || !!this.ctx.hostInfo?.isRemote || !!this.ctx.host.hostInfo?.isRemote ||
      !!this.ctx.mcpServers?.some((server) => server.name === "remote");
  }

  private get personalSession(): boolean {
    return !this.ctx.approvesAll && !this.ctx.workspace?.approvesAll &&
      !this.ctx.workspace?.ownPrompt && !this.resolveBrief()?.ownPrompt;
  }

  // thread/shellCommand runs outside the sandbox.
  private get runsShell(): boolean {
    return this.personalSession && !this.remoteWorkspace;
  }

  private async readPresets(client: CodexClient, includeLegacy = true): Promise<Presets> {
    const { config } = await client.request<{ config?: { tui?: { presets?: Presets } } }>("config/read", { includeLayers: false });
    const presets = { ...config?.tui?.presets };
    if (!includeLegacy) return presets;
    // 0.2.19 kept plain prompts in files of its own.
    for (const slot of SLOTS) {
      if (presets[slot]) continue;
      const input = await readFile(this.oldPreset(slot), "utf8").catch(() => "");
      if (!presetProblem(input)) presets[slot] = { input };
    }
    return presets;
  }

  private oldPreset(slot: string): string {
    return join(this.ctx.host.pluginDataDir, "presets", slot + ".txt");
  }

  /** Puts `preset` in the slot, or empties it. Kept only if Codex can read it back: with one it cannot, it does not start. */
  private async writePreset(client: CodexClient, slot: string, preset: Preset | null, before: Presets): Promise<void> {
    const current = (await this.readPresets(client))[slot];
    if (current?.input !== before[slot]?.input || current?.label !== before[slot]?.label) {
      throw new Error(resolveLocalized({
        en: "This preset changed while the card was open. Reopen /presets and try again.",
        zh: "这条预设刚刚被改过，请重新打开 /presets 再试。",
      }, this.ctx.host.locale));
    }
    const write = (value: Preset | null) => client.request("config/batchWrite", {
      edits: [{
        keyPath: `tui.presets.${slot}`, value: value && { input: value.input, label: value.label ?? "" }, mergeStrategy: "replace",
      }],
    });
    await write(preset);
    const now = await this.readPresets(client, false).catch(() => null);
    if (now && now[slot]?.input === preset?.input) {
      await rm(this.oldPreset(slot), { force: true });
      return;
    }
    await write(before[slot] ?? null);
    throw new Error(resolveLocalized({
      en: "Codex could not read that back, so its settings were left as they were.",
      zh: "Codex 读不回这一条，已经把它的设置恢复原样。",
    }, this.ctx.host.locale));
  }

  /** `/presets`: the text to run, or else what to say. */
  private async presets(client: CodexClient, args: string): Promise<{ run: string } | { said: string }> {
    const { locale = "en" } = this.ctx.host;
    const say = (en: string, zh: string) => ({ said: resolveLocalized({ en, zh }, locale) });
    const saved = await this.readPresets(client);
    const keep = async (text: string, slot?: string, label?: string | null) => {
      const input = text.replace(/\r\n?/g, "\n").trim();
      const problem = presetProblem(input);
      if (problem) return say("Not saved. " + problem.en, "没有保存。" + problem.zh);
      // The terminal may have saved one while the card was up.
      const now = slot ? saved : await this.readPresets(client);
      slot ??= SLOTS.find((free) => !now[free]);
      if (!slot) return say("All ten are taken. Delete one first.", "10 个位置都满了，先删掉一条。");
      await this.writePreset(client, slot, { input, label }, now);
      const name = presetName({ input, label });
      return say(`Saved: ${name}\n\nIt is on the \`/presets\` card, and \`/presets ${slot}\` runs it at once.`,
        `已保存：${name}\n\n发 \`/presets\` 点它就行，或者直接发 \`/presets ${slot}\`。`);
    };
    let pick: PresetPick | undefined;
    if (args) {
      const [, verb, slot, text] = /^(?:(run|set|remove)\s+)?(\d)(?:\s+([^]+))?$/.exec(args) ?? [];
      if (!slot || (verb === "set") !== (text !== undefined)) return { said: PRESETS_USAGE };
      if (verb === "set") return keep(text!, slot);
      if (!saved[slot]) return say(`Preset ${slot} is empty.`, `${slot} 号还没有存东西。`);
      pick = verb === "remove" ? { remove: slot } : { run: slot };
    } else {
      const { model, effort, fast } = this.modelInUse();
      const command = `/model ${model}${effort ? ` --reasoning=${effort}` : ""} --speed=${fast}`;
      pick = await this.choose(presetCard(saved, command, locale));
      if (pick === "edit" || pick === "remove") pick = await this.choose(presetCard(saved, command, locale, pick));
    }
    const write = (title: LocalizedText, defaultValue?: string) => this.ctx.host.promptInput?.({
      title, defaultValue, placeholder: { en: "A prompt, or a command like /compact", zh: "写提示词，或 /compact 这样的命令" },
    });
    if (pick === "new") {
      const text = await write({ en: "New preset", zh: "新建常用提示词" });
      pick = text?.trim() ? { save: text } : undefined;
    }
    if (!pick || typeof pick === "string") return say("Nothing changed.", "没有改动。");
    if ("run" in pick) return { run: saved[pick.run]!.input.trim() };
    if ("remove" in pick) {
      await this.writePreset(client, pick.remove, null, saved);
      const name = presetName(saved[pick.remove]!);
      return say(`Deleted: ${name}`, `已删除：${name}`);
    }
    if ("save" in pick) return keep(pick.save);
    const { input, label } = saved[pick.edit]!;
    // shortcut: the app's text box has one line and would join these, until it takes several.
    if (input.includes("\n")) {
      return say(`It has several lines. Send \`/presets set ${pick.edit} <the new text>\`.`,
        `这条有好几行，请发 \`/presets set ${pick.edit} 新的内容\` 来改。`);
    }
    const next = await write({ en: "Edit the preset", zh: "修改常用提示词" }, input);
    return next == null || next.trim() === input.trim() ? say("Nothing changed.", "没有改动。") : keep(next, pick.edit, label);
  }

  /** Puts up a card of ours; nothing once it is dismissed, or the turn is stopped. */
  private choose({ question, pick }: ReturnType<typeof presetCard>): Promise<PresetPick | undefined> {
    return new Promise((done) => this.interactions!.ask([question], (said) => done(said && pick(said[0]!))));
  }

  private modelInUse(): { model: string; effort?: string; fast: string } {
    const model = this.selectedModel;
    return {
      model,
      ...(this.effortOptionsByModel[model]?.length === 0 ? {} : { effort: this.effortByModel[model] ?? this.selectedEffort }),
      fast: this.speedOn(model, this.fastByModel[model] ?? this.selectedFast),
    };
  }

  /** What the CLI answers by itself; nothing for a message, a skill or another command. */
  private async answerTyped(
    client: CodexClient,
    threadId: string,
    { name, args }: { name: string; args: string },
  ): Promise<string | undefined> {
    const { locale = "en" } = this.ctx.host;
    if (!COMMAND_NAMES.has(name)) {
      const known = resolveSlashSkillInvocation(`/${name}`, this.getSkillCatalog(), COMMAND_NAMES);
      return known ? undefined : elsewhere(name, locale);
    }
    const zh = locale.toLowerCase().startsWith("zh");
    const say = (en: string, cn: string) => zh ? cn : en;
    if (!this.personalSession && !["help", "plan", "skill", "compact", "init", "review"].includes(name)) {
      return say("Run this command in a personal local chat.", "请在本机个人会话中运行此命令。");
    }
    if (this.remoteWorkspace && (["diff", "cd", "export", "mention", "import", "presets", "worktree"].includes(name) ||
      (args && ["hooks", "plugins", "memories", "usage", "experimental", "mcp", "voice"].includes(name)))) {
      return say("Use the workspace host or a personal local chat for this command.", "请在对应主机或本机个人会话中执行。");
    }
    if ((name === "recap" || name === "btw") && !this.threadHasRollout && !this.resumeId) {
      return say("Nothing to recap yet.", "还没有可回顾的内容。");
    }
    if (name === "plan") {
      if (args === "off" && this.selectedMode !== "plan") return say("Plan mode is already off.", "当前已退出计划模式。");
      this.pick("mode", args === "off" ? this.beforePlan : "plan");
      return args && args !== "off" ? undefined : say("Mode", "当前模式") + " · " + this.selectedMode;
    }
    if (name === "permissions") {
      return [`${this.selectedMode} · ${this.selectedPermission} · ${this.policy().sandbox}`,
        say("Change permissions below the composer.", "请在输入框下方更改权限。")].join("\n\n");
    }
    if (name === "model" || name === "effort" || name === "fast") {
      const picks = name === "model" ? parseModelArgs(args)
        : name === "fast" ? { fast: args === "on" || !args ? "fast" : args === "off" ? "standard" : args }
        : args ? { effort: args } : {};
      if (!picks) return "`/model <id> --reasoning=<level> --speed=<tier>`";
      if (picks.fast) picks.fast = normalizeSpeed(picks.fast);
      const model = picks.model ?? this.selectedModel;
      const options = {
        model: this.models,
        effort: this.effortOptionsByModel[model] ?? DEFAULT_EFFORTS,
        fast: [{ id: "standard" }, ...(this.fastOptionsByModel[model] ?? [])],
      };
      const ids = (kind: keyof typeof options) => options[kind].map((opt) => opt.id);
      const wanted = (["model", "effort", "fast"] as const).filter((kind) => picks[kind]);
      const missing = wanted.find((kind) => !ids(kind).includes(picks[kind]!));
      if (missing) return say("Unavailable. Choose from ", "不可用，请选择 ") + ids(missing).join(", ");
      for (const kind of wanted) this.pick(kind, picks[kind]!);
      const now = this.modelInUse();
      return wanted.length > 1 ? `**${[now.model, now.effort, now.fast].filter(Boolean).join(" · ")}**`
        : `**${name === "model" ? now.model : name === "effort" ? this.selectedEffort : this.selectedFast}**\n\n` + ids(name).join(" · ");
    }
    if (name === "diff") return this.ctx.cwd ? workspaceDiff(this.ctx.cwd, args, zh) : say("No workspace.", "尚未打开工作区。");
    if (name === "cd") {
      if (!args || !this.ctx.cwd || !this.rootCwd) return "`/cd <folder>`";
      const cwd = await realpath(resolve(this.ctx.cwd, args.replace(/^(["'])(.*)\1$/, "$2")));
      const rel = relative(await realpath(this.rootCwd), cwd);
      if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || !(await stat(cwd)).isDirectory()) {
        return say("Choose a directory in the current project.", "请选择当前项目内的目录。");
      }
      await client.request("thread/settings/update", { threadId, cwd });
      this.ctx.cwd = cwd;
      this.kickoffSkillsRefresh(client, this.currentEmit, true);
      return `\`${cwd}\``;
    }
    if (name === "fork") {
      const record = await this.forkConversation({ title: args });
      return record ? say("Fork created", "已创建会话分支") + " · " + record.id : say("Send a message first.", "请先发送一条消息。");
    }
    if (name === "mention") {
      if (!args) return say("Type @ or use /mention <file name>.", "输入 @ 或使用 /mention <文件名>。");
      return (await this.suggestFiles(args)).slice(0, 50).map((file) => `- \`@"${file.replaceAll("`", "'")}"\``).join("\n") || say("No files found.", "没有匹配文件。");
    }
    if (name === "mcp") {
      const servers = await this.mcpStatus?.refresh() ?? [];
      if (args && args !== "list") {
        const [, verb, server] = /^(login|reconnect|enable|disable)\s+(\S+)$/.exec(args) ?? [];
        if (!server || !servers.some((s) => s.name === server)) return "`/mcp login | reconnect | enable | disable <server>`";
        if (verb === "enable" || verb === "disable") {
          const key = this.mcpStatus?.localKey(server);
          if (!key || this.terminalTasks.length || this.agentTasks.some((task) => task.status === "running") ||
              !this.threadHasRollout || this.ctx.persist === false || this.changingMcp) {
            return say("Use the MCP panel when the session is idle.", "请在会话空闲时通过 MCP 面板切换。");
          }
          const change = this.changeMcp(key, verb === "enable", true);
          this.changingMcp = change;
          try {
            if (!(await change).ok) throw new Error(say("Could not update MCP.", "MCP 切换失败。"));
          } finally {
            this.changingMcp = undefined;
          }
        } else {
          const result = await this.mcpStatus?.action({ action: verb === "login" ? "authenticate" : "reconnect", name: server });
          if (!result || result.ok === false || (result.url && !await this.ctx.host.openUrl(result.url))) {
            throw new Error(say("MCP action failed.", "MCP 操作失败。"));
          }
          if (result.url) return say("Complete sign-in in your browser.", "请在浏览器中完成登录。");
        }
        return say("MCP settings reloaded.", "MCP 配置已重新加载。");
      }
      return servers.map((s) => `- **${s.name}** · ${s.status} · ${s.tools?.join(", ") ?? ""}`).join("\n") ||
        say("No MCP servers.", "当前没有 MCP 服务。");
    }
    if (name === "voice" && args === "stop" && this.voiceThread) {
      await this.rawControl("voice/stop", { threadId });
      return say("Voice stopped.", "语音已停止。");
    }
    if (name === "presets") return PRESETS_USAGE; // One preset that names another.
    if (name === "worktree") {
      if (!this.ctx.cwd) return say("No workspace.", "当前没有工作区。");
      const create = args === "new confirm";
      if (args && args !== "list" && !create) {
        return say("Create a detached checkout of HEAD with /worktree new confirm.", "确认创建 HEAD 独立副本请发送 /worktree new confirm。");
      }
      const dir = join(this.ctx.host.pluginDataDir, "worktrees");
      const dest = join(dir, crypto.randomUUID());
      if (create) {
        if (this.selectedMode !== "agent") throw new Error("Use Agent mode to create a worktree.");
        await mkdir(dir, { recursive: true, mode: 0o700 });
      }
      const worktree = Bun.spawn(["git", "-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
        "worktree", ...(create ? ["add", "--detach", dest, "HEAD"] : ["list", "--porcelain"])],
        { cwd: this.ctx.cwd, stdin: "ignore", stderr: "ignore", stdout: "pipe", timeout: 30_000 });
      const listing = await new Response(worktree.stdout).text();
      if (await worktree.exited !== 0) throw new Error(say("Git worktree operation failed.", "Git 工作树操作失败。"));
      if (create) return say("Open this checkout as a new project", "请将这个副本作为新项目打开") + ` · \`${dest}\``;
      return listing.split("\n").filter((line) => line.startsWith("worktree ")).map((line) => "- " + line.slice(9)).join("\n") ||
        say("No worktrees.", "没有工作树。");
    }
    if (name === "import") {
      if (!this.ctx.cwd) throw new Error("No workspace.");
      if (!args) {
        const { items } = await client.request<{ items: Record<string, unknown>[] }>("externalAgentConfig/detect", {
          includeHome: false, cwds: [this.ctx.cwd], maxSessions: 20,
        });
        this.importPreview = { items, cwd: this.ctx.cwd, expires: Date.now() + 60_000 };
        return items.length ? items.map((item, i) => `${i + 1}. ${item.itemType} · ${String(item.description).slice(0, 140)}`).join("\n") +
          "\n\n`/import confirm <number>`" : say("Nothing to import.", "没有可导入的项目。");
      }
      const match = /^confirm ([1-9]\d*)$/.exec(args);
      const preview = this.importPreview;
      const item = match && preview?.items[Number(match[1]) - 1];
      if (!item || !preview || preview.cwd !== this.ctx.cwd || preview.expires < Date.now()) return say("Run /import to preview first.", "先用 /import 预览。");
      this.importPreview = undefined;
      const { importId } = await client.request<{ importId: string }>("externalAgentConfig/import", { migrationItems: [item] });
      this.pendingImports.add(importId);
      return say("Import started", "已发起导入") + " · " + importId;
    }
    if (name === "warnings") return this.warnings.join("\n\n") || say("No warnings.", "暂无警告。");
    if (name === "export") {
      if (this.ctx.persist === false || !this.ctx.host.pluginDataDir) return say("No persistent history.", "没有持久化记录。");
      const dir = join(this.ctx.host.pluginDataDir, "exports");
      const file = join(dir, `codex-${crypto.randomUUID()}.md`);
      const lines: string[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const page: { data: HistoryTurn[]; nextCursor?: string } = await client.request("thread/turns/list", {
          threadId, cursor, limit: 50, itemsView: "full", sortDirection: "asc", deferImages: true,
        });
        const rows: Row[] = [];
        for (const turn of page.data) renderHistoryTurn(turn, rows);
        for (const { item } of rows) {
          if (item.t === "user" || item.t === "text") lines.push(`## ${item.t === "user" ? "User" : "Codex"}\n\n${item.text}\n`);
        }
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) throw new Error("Codex repeated a history page.");
        if (cursor) seen.add(cursor);
      } while (cursor);
      if (!lines.length) return say("No messages to export.", "没有可导出的消息。");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(file, lines.join("\n"), { flag: "wx", mode: 0o600 });
      return say("Conversation text saved to ", "对话文本已保存到 ") + `[${file}](<${file}>)`;
    }
    const said = await answerCommand(name, args, {
      request: (method, params) => client.request(method, params, 60_000),
      threadId,
      cwd: this.ctx.cwd,
      locale,
      resetCredit: (account, confirm) => {
        if (!confirm) {
          this.resetAttempt = { account, key: crypto.randomUUID(), expires: Date.now() + 60_000 };
          return null;
        }
        const attempt = this.resetAttempt;
        this.resetAttempt = undefined;
        return attempt && account === attempt.account && Date.now() <= attempt.expires ? attempt.key : null;
      },
      status: () => this.statusLines(client, threadId),
      hookKey: (key) => sharedHookKey(this.ctx.host, key),
    });
    if (name === "rename" && args) this.currentEmit.sessionRenamed(args);
    return said;
  }

  private statusLines(client: CodexClient, threadId: string): [LocalizedText, string][] {
    const count = (n: number) => n.toLocaleString("en-US");
    const effort = this.effortByModel[this.selectedModel] ?? this.selectedEffort;
    const fast = this.fastByModel[this.selectedModel] ?? this.selectedFast;
    const { sandbox } = this.policy();
    const total = this.lastTotalUsage;
    return [
      ["Codex", client.version ?? "?"],
      [
        { en: "Model", zh: "模型" },
        [`\`${this.selectedModel}\``, effort, fast === "standard" ? "" : fast].filter(Boolean).join(" · "),
      ],
      [{ en: "Mode", zh: "模式" }, `${this.selectedMode} · ${this.selectedPermission} · ${sandbox}`],
      [{ en: "Folder", zh: "目录" }, `\`${this.ctx.cwd ?? "?"}\``],
      [{ en: "Context", zh: "上下文" }, `${count(this.contextUsed)} / ${count(this.contextWindow)}`],
      ...(total
        ? [[{ en: "Tokens", zh: "已用 token" }, `${count(total.input)} → ${count(total.output)}`] as [LocalizedText, string]]
        : []),
      ...(this.goal
        ? [[{ en: "Goal", zh: "目标" }, `${this.goal.objective} (${this.goal.status})`] as [LocalizedText, string]]
        : []),
      [{ en: "Conversation", zh: "对话" }, `\`${threadId}\``],
    ];
  }

  private nextSubTurn(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      this.subTurnResolver = resolve;
    });
  }

  /**
   * Waits out Codex's turn and those it goes on with by itself toward a goal:
   * one turn here. Whether the last was cut short.
   */
  private async turnsOver(turnId: string, over: Promise<boolean>): Promise<boolean> {
    for (let round = 1; ; round++) {
      const interrupted = await over;
      // In plan mode it does not go on by itself.
      const goesOn = () =>
        this.activeTurnId === turnId &&
        this.goal?.status === "active" &&
        this.selectedMode !== "plan";
      if (interrupted || !goesOn()) return interrupted;
      over = this.nextSubTurn();
      const begun = this.begunAtEnd;
      this.between = true;
      const claimed = this.goalClaim !== null;
      if (claimed && !(await this.recheckGoal())) {
        this.between = false;
        return false;
      }
      // Its next one begins within milliseconds, or not at all.
      for (let waited = 0; waited < 2_000 && goesOn() && this.turnsBegun === begun; waited += 20) {
        await Bun.sleep(20);
      }
      this.between = false;
      if (this.turnsBegun === begun) return false;
      if (!claimed) this.goalGoesOn(round);
    }
  }

  // --- Goal ------------------------------------------------------------------

  /** `/goal` alone, `clear` and `pause`: nothing in it for the model. */
  private async manageGoal(client: CodexClient, threadId: string, action: string): Promise<void> {
    const params = { threadId, origin: "user" };
    if (this.goal && action === "clear") {
      if (!this.goalToSet) await client.request("thread/goal/clear", params);
      this.goalToSet = false;
      this.goalChanged(null);
    } else if (this.goal && action === "pause") {
      const status = "paused";
      const objective = this.goalToSet ? this.goal.objective : undefined;
      await client.request("thread/goal/set", { ...params, objective, status });
      this.goalToSet = false;
      this.goalChanged({ ...this.goal, status });
    } else {
      this.currentEmit.notice(
        `goal:${Date.now()}`,
        "command",
        this.goal ? `Goal ${this.goal.status}: ${this.goal.objective}` +
          (this.goal.tokenBudget != null ? ` (${this.goal.tokensUsed ?? 0}/${this.goal.tokenBudget} tokens)` : "") : "No goal set",
      );
    }
    // With the conversation Codex took the goal up again too, and nothing shows it.
    this.sendInterrupt();
  }

  /** Codex goes on toward `objective` from here, or toward the goal it has. */
  private async setGoal(client: CodexClient, threadId: string, objective?: string, tokenBudget?: number | null): Promise<void> {
    const params = { threadId, origin: "user" };
    try {
      // One that is met would hand the next its count of tokens and time.
      if (objective && this.goal?.status === "complete") {
        await client.request("thread/goal/clear", params);
      }
      const set = { objective, status: "active", tokenBudget };
      const { goal } = await client.request<{ goal: CodexGoal }>("thread/goal/set", { ...params, ...set });
      this.goalChanged(goal);
    } catch (err) {
      if (this.disposed || client.isClosed) throw err;
      if (this.goalToSet) this.goal = null;
      const message = err instanceof Error ? err.message : String(err);
      this.currentEmit.notice(`goal:${Date.now()}`, "error", `Codex did not take the goal: ${message}`);
    }
    this.goalToSet = false;
  }

  /** Keeps how the goal stands beside the conversation, where the app's goal panel reads it. */
  private goalChanged(goal: CodexGoal | null, why = { en: "", zh: "" }): void {
    const before = this.goal;
    this.goal = goal;
    this.goalClaim = null;
    if (before?.status === goal?.status && before?.objective === goal?.objective && before?.tokenBudget === goal?.tokenBudget) return;
    if (!goal && before!.status === "complete") return; // Made way for the next.
    if (goal?.status === "active") this.goalRechecked = false;
    const { objective } = goal ?? before!;
    const { locale } = this.ctx.host;
    this.recordGoal(goalNote(objective, goal, locale), objective, !goal ? "cleared" : goal.status === "active" ? "set" : "active");
    if (goal?.status === "paused") {
      this.ctx.host.storeNote?.(this.ctx.instanceId, NO_GOAL_ON_CLAUDE, "append");
      this.currentEmit.notice(`goal-paused:${Date.now()}`, "command", resolveLocalized({
        en: `Goal paused: ${objective}\n\n${why.en}Resume or clear it in the goal bar above the message box.`,
        zh: `目标已暂停：${objective}\n\n${why.zh}要接着做，点输入框上方目标栏的 ▶；不做了，展开它点「清除目标」。`,
      }, locale));
    }
  }

  /** The app reads the record again as it hears "Goal set/active/cleared: …", which it shows nowhere. */
  private recordGoal(note: Record<string, unknown>, objective: string, word: "set" | "active" | "cleared"): void {
    this.ctx.host.storeNote?.(this.ctx.instanceId, note, "append");
    this.currentEmit.notice(`goal:${Date.now()}`, "command", `Goal ${word}: ${objective}`);
  }

  /**
   * Codex calls the goal met: set going once more, it begins a round of its own that is told to take
   * that as unproven and to check all of the goal against what is there. Met again, it is over.
   */
  private async recheckGoal(): Promise<boolean> {
    const claim = this.goalClaim;
    this.goalClaim = null;
    this.goalRechecked = true;
    try {
      await this.client!.request("thread/goal/set", { threadId: this.threadId, origin: "user", status: "active" }, 5_000);
      this.goalGoesOn();
      return true;
    } catch {
      this.goalClaim = claim;
      return false;
    }
  }

  /** Has the goal panel say why work goes on after an answer: after `round`, or for the second look. */
  private goalGoesOn(round?: number): void {
    // Stopped or met just now: that is the last word on record.
    if (this.goal?.status !== "active") return;
    this.recordGoal(goalCheck(this.goal.objective, this.ctx.host.locale, round), this.goal.objective, "active");
  }

  /** Stopped, Codex leaves its goal until it is resumed, as in the terminal: else the next message sets it going again. */
  private pauseStoppedGoal(): void {
    const { client, threadId, goal } = this;
    if (goal?.status !== "active" || this.goalClaim || !client || !threadId) return;
    if (!this.goalToSet) {
      this.goalPausing = true;
      this.trackPendingInterrupt(
        client.request("thread/goal/set", { threadId, origin: "user", status: "paused" }, 5_000).then(
          () => {},
          (err) => this.ctx.host.log("warn", "Codex did not pause its goal", { error: String(err) }),
        ).finally(() => { this.goalPausing = false; }),
      );
    }
    this.goalChanged({ ...goal, status: "paused" });
  }

  /** Another agent may have had the conversation since: its record and Codex's goal are made one. */
  private async syncGoal(client: CodexClient, threadId: string, resumed: boolean): Promise<void> {
    const store = await this.ctx.host.readStoreChain?.(this.ctx.instanceId).catch(() => null);
    const kept = keptGoal(Array.isArray(store?.chain) ? store.chain : []);
    const own =
      (resumed
        ? await client
            .request<{ goal?: CodexGoal | null }>("thread/goal/get", { threadId }, 3_000)
            .catch(() => null)
        : null
      )?.goal ?? null;
    const live = own?.status === "active" || own?.status === "paused";
    const same = kept?.objective === own?.objective;
    const updated = own?.updatedAt && own.updatedAt < 1e12 ? own.updatedAt * 1000 : own?.updatedAt;
    const newerNative = kept?.at && updated && updated > kept.at;
    this.goalToSet = false;
    this.goal = own;
    if (kept && !newerNative && (kept.over || !same)) {
      // An old native goal can restart itself as soon as the thread resumes.
      if (own && (live || !same)) await client.request("thread/goal/clear", { threadId, origin: "user" });
      this.goalToSet = !kept.over;
      this.goal = kept.over ? null : {
        objective: kept.objective, status: kept.paused ? "paused" : "active", tokenBudget: kept.tokenBudget,
      };
    } else if (kept?.paused && !newerNative && own?.status === "active") {
      await client.request("thread/goal/set", { threadId, origin: "user", status: "paused" });
      this.goal = { ...own, status: "paused" };
    } else if (own && (!same || (same && !kept?.over && !live) || (own.status === "paused" && !kept?.paused))) {
      this.goal = null;
      this.goalChanged(own);
    }
    this.goalSynced = true;
  }

  // --- Questions the model does not wait on -----------------------------------

  /** Answered while the model works on, it hears at once; later, as its next message. */
  private askUser(id: string, questions: Question[]): void {
    const emit = this.currentEmit;
    const row = (status: ToolStatus, output?: string) =>
      emit.tool(id, {
        kind: "question",
        tool: "AskUserQuestion",
        target: questions.map((q) => q.prompt).join(" · "),
        input: { questions: questions.map((q) => ({ question: q.prompt, options: q.options })) },
        status,
        output,
      });
    row("running");
    const told = new Promise<DeferredAnswer | undefined>((resolve) => {
      this.interactions!.ask(questions, (answers) => {
        if (!answers) {
          row("denied", "The user skipped the questions.");
          return resolve(undefined);
        }
        const said = questions.flatMap((q, i) => (answers[i] ? [[q.prompt, answers[i]]] : []));
        // As Claude Code words it: the app reads the answers from this.
        const quoted = said.map((pair) => pair.map((s) => `"${s.replace(/[\\"]/g, "\\$&")}"`).join("="));
        const text = said.map((pair) => pair.join("\n")).join("\n\n");
        const finish = (delivered: boolean) => delivered
          ? row("succeeded", `User has answered your questions: ${quoted.join(", ")}.`)
          : row("failed", "Could not confirm delivery of the answer. Check before resending.");
        void this.hear(text).then((heard) => {
          if (heard) finish(true);
          resolve(heard ? undefined : { text, finish });
        }, () => {
          finish(false);
          resolve(undefined);
        });
      });
    });
    this.asked.add(told);
    void told.then((pending) => { if (!pending) this.asked.delete(told); });
  }

  /** Says `text` in Codex's running turn; whether there was one. */
  private async hear(text: string): Promise<boolean> {
    const { client, threadId, serverTurnId } = this;
    if (!client || !threadId || !serverTurnId || !this.canSteer()) return false;
    const input = [{ type: "text", text, text_elements: [] }];
    return client
      .request("turn/steer", { threadId, expectedTurnId: serverTurnId, input })
      .then(() => true, (error) => {
        if (error instanceof CodexRpcError) return false;
        throw error;
      });
  }

  /** The answers to the questions still open once the model is done: none it was told, none skipped. */
  private async answers(): Promise<DeferredAnswer[]> {
    this.between = true;
    const pending = [...this.asked];
    const said = await Promise.all(pending);
    for (const answer of pending) this.asked.delete(answer);
    this.between = false;
    return said.filter((entry): entry is DeferredAnswer => entry !== undefined);
  }

  private acceptTurnId(id: string, serverId?: string): void {
    if (!serverId) return;
    if (this.activeTurnId !== id) {
      if (this.cancelledTurns.delete(id)) {
        const settlePending = this.pendingCancelResolvers.get(id);
        this.pendingCancelResolvers.delete(id);
        settlePending?.();
        // A late turn/started notification may already have stopped this same turn.
        if (!this.finishedIds.has(serverId)) this.sendInterrupt(serverId);
      }
      this.recordFinishedServerTurn(serverId);
      return;
    }
    if (this.ctx.persist !== false && !this.turnIds.has(id)) {
      this.turnIds.set(id, serverId);
      if (this.turnIds.size === 1) this.currentEmit.state({ canFork: true });
    }
    if (this.finishedIds.has(serverId)) return;
    this.serverTurnId = serverId;
  }

  async cancel(): Promise<void> {
    const turnId = this.activeTurnId;
    if (!turnId) return;
    const client = this.client;
    const serverTurnId = this.serverTurnId;
    if (!serverTurnId) {
      if (!this.between) {
        this.cancelledTurns.add(turnId);
        if (this.cancelledTurns.size > 32) {
          const oldest = this.cancelledTurns.values().next().value!;
          this.cancelledTurns.delete(oldest);
          const settleOldest = this.pendingCancelResolvers.get(oldest);
          this.pendingCancelResolvers.delete(oldest);
          settleOldest?.();
        }
        if (client && !client.isClosed) {
          const graceMs = activeCodexSessionTimings.cancelGraceMs;
          if (graceMs > 0) {
            this.trackPendingInterrupt(
              new Promise<void>((resolve) => {
                let settled = false;
                const finish = (): void => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  this.pendingCancelResolvers.delete(turnId);
                  resolve();
                };
                const timer = setTimeout(() => {
                  this.pendingCancelResolvers.delete(turnId);
                  if (
                    this.cancelledTurns.has(turnId) &&
                    this.client === client &&
                    !this.disposed
                  ) {
                    this.cancelledTurns.delete(turnId);
                    void this.recycleHungClient(client).finally(() => {
                      if (!settled) {
                        settled = true;
                        resolve();
                      }
                    });
                    return;
                  }
                  finish();
                }, graceMs);
                timer.unref?.();
                this.pendingCancelResolvers.set(turnId, finish);
              }),
            );
          }
        }
      }
    } else {
      this.sendInterrupt(serverTurnId);
    }
    this.pauseStoppedGoal();
    this.endTurn(turnId, true);
  }

  async answer(requestId: string, answer: InteractionAnswer): Promise<void> {
    await this.interactions?.answer(requestId, answer);
  }

  async mcp(params: McpActionParams): Promise<unknown> {
    if (this.changingMcp) await this.changingMcp;
    if (this.voiceThread && params.action === "setEnabled") return { ok: false };
    await this.ensureConnected(this.currentEmit);
    if (params.action !== "setEnabled") return this.mcpStatus?.action(params);
    const key = params.name && this.mcpStatus?.localKey(params.name, this.personalSession && !this.remoteWorkspace);
    if (
      !key ||
      typeof params.enabled !== "boolean" ||
      this.running ||
      this.changingMcp ||
      this.threadPromise ||
      this.loadingHistory ||
      this.terminalTasks.length ||
      this.agentTasks.some((task) => task.status === "running") ||
      (this.threadId && this.ctx.persist === false)
    )
      return { ok: false };
    const change = this.changeMcp(key, params.enabled);
    this.changingMcp = change;
    try {
      return await change;
    } finally {
      this.changingMcp = undefined;
    }
  }

  private async withMcpTimeout<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(label)), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async changeMcp(key: string, enabled: boolean, localCommand = false) {
    // Restart only this session. A config/value/write would also change every
    // terminal using the same CODEX_HOME. Retain the previous value on failure.
    const old = this.mcpOverrides.get(key);
    const reopen = async () => {
      await this.release(localCommand);
      await this.ensureConnected(this.currentEmit);
      if (this.resumeId) await this.ensureThread(this.currentEmit);
      return this.mcpStatus!.refresh();
    };
    const host = this.mcpStatus?.hostName(key);
    this.mcpOverrides.set(key, { enabled, host });
    try {
      const servers = await this.withMcpTimeout(reopen(), 25_000, "MCP restart timed out");
      if (this.mcpStatus?.hostName(key) !== host) {
        this.mcpOverrides.delete(key);
        return { ok: false, servers };
      }
      return { ok: true, servers };
    } catch (err) {
      if (old === undefined) this.mcpOverrides.delete(key);
      else this.mcpOverrides.set(key, old);
      if (!this.disposed) {
        await this.withMcpTimeout(reopen(), 12_000, "MCP rollback timed out").catch(() => {});
      }
      return {
        ok: false,
        error: redactDiagnostics(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async contextUsage(): Promise<Record<string, unknown>> {
    return { maxTokens: this.contextWindow, totalTokens: this.contextUsed, categories: [] };
  }

  private publishTasks(): void {
    this.currentEmit.tasks([...this.terminalTasks, ...this.agentTasks]);
  }

  async stopTask(taskId: string): Promise<void> {
    const agent = this.activity.turnOf(taskId);
    if (agent) await this.client?.request("turn/interrupt", agent);
    else await this.terminals?.stop(taskId);
  }

  private dropTerminals(): void {
    this.terminals?.dispose();
    this.terminals = undefined;
    if (this.terminalTasks.length) {
      this.terminalTasks = [];
      this.publishTasks();
    }
  }

  private updateLimits(snapshot: unknown): void {
    const limits = rateLimitWindows(snapshot);
    this.currentEmit.state({ accountLimits: limits });
    this.currentEmit.stats({ limits, limitsState: limits.length ? "idle" : "unavailable" });
  }

  async refreshUsage(): Promise<void> {
    const client = await this.ensureConnected(this.currentEmit);
    try {
      const result = await client.request("account/rateLimits/read", undefined, 5000);
      if (this.client === client) this.updateLimits(result.rateLimits);
    } catch {
      if (this.client === client) this.currentEmit.stats({ limitsState: "unavailable" });
    }
  }

  async suggestFiles(query: string): Promise<string[]> {
    if (!this.ctx.cwd || this.disablesBuiltinTools) return [];
    const client = await this.ensureConnected(this.currentEmit);
    const result = await client.request<{ files?: { path: string }[] }>(
      "fuzzyFileSearch",
      {
        query,
        roots: [this.ctx.cwd],
        cancellationToken: null,
      },
      3000,
    );
    return (result.files ?? []).map((item) => item.path).filter(Boolean);
  }

  private prependHistory(turns: HistoryTurn[], cursor?: string | null) {
    const rows: Row[] = [];
    const ids = new Map<string, string>();
    for (const turn of turns) {
      const ref = renderHistoryTurn(turn, rows);
      if (ref) {
        ids.set(ref.itemId, ref.turnId);
        for (const extraId of ref.userItemIds) {
          if (extraId !== ref.itemId) this.extraTurnItems.set(extraId, ref.turnId);
        }
      }
    }
    // Preserve existing chronological order if a paginated fetch overlaps live turns.
    const merged = new Map<string, string>();
    for (const [key, value] of ids) {
      if (!this.turnIds.has(key)) merged.set(key, value);
    }
    for (const [key, value] of this.turnIds) {
      merged.set(key, value);
    }
    this.turnIds = merged;
    this.historyCursor = cursor ?? undefined;
    if (rows.length && (this.loadedHistory || this.ctx.settings.historyAlreadyShown !== "true"))
      this.currentEmit.historyPrepended(rows);
    this.loadedHistory = true;
    this.currentEmit.state({
      canFork: !!this.turnIds.size,
      hasEarlierHistory: !!this.historyCursor,
    });
  }

  async loadEarlier(): Promise<void> {
    const { client, threadId, historyCursor: cursor } = this;
    if (!client || !threadId || this.loadingHistory || (!cursor && this.loadedHistory)) return;
    this.loadingHistory = true;
    this.currentEmit.state(
      this.loadedHistory ? { loadingEarlier: true } : { loadingHistory: true },
    );
    try {
      const page = await client.request<{ data: HistoryTurn[]; nextCursor?: string }>(
        "thread/turns/list",
        {
          threadId,
          cursor,
          limit: 30,
          sortDirection: "desc",
          itemsView: "full",
        },
        10000,
      );
      if (this.client !== client || threadId !== this.threadId) return;
      this.prependHistory(
        page.data.slice().reverse(),
        page.nextCursor === cursor ? null : page.nextCursor,
      );
    } catch (err) {
      if (this.client === client && threadId === this.threadId) {
        this.currentEmit.notice("codex:history", "warning", redactDiagnostics(String(err)));
        this.currentEmit.state({ hasEarlierHistory: true });
      }
    } finally {
      if (this.client === client && threadId === this.threadId) {
        this.loadingHistory = false;
        this.currentEmit.state({ loadingHistory: false, loadingEarlier: false });
      }
    }
  }

  async rename(title: string): Promise<void> {
    if (!title.trim()) return;
    const threadId = await this.ensureThread(this.currentEmit);
    await this.client!.request("thread/name/set", { threadId, name: title.trim() });
  }

  async fork(options: { before?: string; title: string }): Promise<SessionRecord | null> {
    if (this.activeTurnId) return null;
    return this.forkConversation(options);
  }

  private async forkConversation({ before, title }: { before?: string; title: string }): Promise<SessionRecord | null> {
    if (
      this.ctx.persist === false ||
      (!this.resumeId && !this.threadHasRollout)
    )
      return null;
    const threadId = await this.ensureThread(this.currentEmit);
    const beforeTurnId = before ? this.turnIds.get(before) : undefined;
    if (before && !beforeTurnId) return null;
    const client = this.client!;
    const { thread } = await client.request<{ thread: CodexThreadEntry }>("thread/fork", {
      threadId,
      beforeTurnId,
      ...(this.goal ? { deferGoalContinuation: true } : {}),
      ...this.policy(),
    });
    if (!thread?.id || thread.id === threadId) return null;
    if (title.trim())
      await client.request("thread/name/set", { threadId: thread.id, name: title.trim() });
    return toSessionRecord({
      ...thread,
      cwd: thread.cwd || this.ctx.cwd,
      name: title.trim() || thread.name,
    });
  }

  async startBuilding(): Promise<void> {
    if (!this.pendingPlan || this.activeTurnId) return;
    const plan = this.pendingPlan;
    this.pendingPlan = undefined;
    this.currentEmit.plan(plan.id, {
      path: "",
      text: plan.text,
      status: "approved",
    });
    await this.select("mode", "agent");
    await this.send(
      { id: crypto.randomUUID(), text: "Implement the approved plan:\n" + plan.text },
      this.currentEmit,
    );
  }

  async select(kind: string, id: string, model?: string): Promise<void> {
    this.pick(kind, id, model);
    // Codex goes on toward a goal with no message to bring the change: its next turn has it.
    if (this.activeTurnId && this.threadId && this.goal?.status === "active") {
      const settings = { threadId: this.threadId, ...this.turnSettings() };
      void this.client?.request("thread/settings/update", settings).catch(() => {});
    }
  }

  private pick(kind: string, id: string, model?: string): void {
    if (kind === "model") {
      this.explicitModel = true;
      this.selectedModel = id;
      const patchEffort = this.effortByModel[id];
      if (patchEffort) this.selectedEffort = patchEffort;
      const patchContext = this.contextByModel[id];
      if (patchContext) {
        this.selectedContext = patchContext;
        this.contextWindow = this.resolveContextWindow() ?? DEFAULT_CONTEXT_WINDOW;
      }
      const nextFast = this.speedOn(id, this.fastByModel[id]);
      const fastChanged = nextFast !== this.selectedFast;
      this.selectedFast = nextFast;
      this.currentEmit.state({
        model: { selected: id },
        ...(patchEffort ? { effort: { selected: patchEffort } } : {}),
        ...(patchContext
          ? {
              contextSize: this.buildContextState(),
              contextWindow: this.contextWindow,
            }
          : {}),
        ...(fastChanged ? { fast: this.buildFastState() } : {}),
      });
      return;
    }
    if (kind === "mode") {
      if (id !== "agent" && id !== "ask" && id !== "plan") return;
      if (id === "plan" && this.selectedMode !== "plan") this.beforePlan = this.selectedMode;
      this.selectedMode = id;
      this.currentEmit.state({ mode: { selected: this.selectedMode } });
      return;
    }
    if (kind === "permission" && PERMISSIONS.some((p) => p.id === id)) {
      this.selectedPermission = id;
      this.currentEmit.state({ permission: { selected: id } });
      return;
    }
    if (kind === "effort") {
      if (!model || model === this.selectedModel) this.selectedEffort = id;
      const targetModel = model ?? this.selectedModel;
      if (targetModel) {
        this.effortByModel[targetModel] = id;
      }
      this.currentEmit.state({ effort: this.buildEffortState() });
      return;
    }
    if (kind === "context" || kind === "contextSize") {
      const normalized = normalizeContextSelection(id);
      if (!model || model === this.selectedModel) {
        this.selectedContext = normalized;
        this.contextWindow = this.resolveContextWindow() ?? DEFAULT_CONTEXT_WINDOW;
      }
      const targetModel = model ?? this.selectedModel;
      if (targetModel) {
        this.contextByModel[targetModel] = normalized;
      }
      this.currentEmit.state({
        contextSize: this.buildContextState(),
        contextWindow: this.contextWindow,
      });
      return;
    }
    if (kind === "fast") {
      const targetModel = model ?? this.selectedModel;
      const effective = this.speedOn(targetModel, normalizeSpeed(id));
      this.explicitFast = true;
      if (!model || model === this.selectedModel) {
        this.selectedFast = effective;
      }
      if (targetModel) {
        this.fastByModel[targetModel] = effective;
      }
      this.currentEmit.state({ fast: this.buildFastState() });
    }
  }

  async rewind(params: {
    itemId: string;
    index: number;
    turns: number;
    lastSeen?: string;
  }): Promise<boolean> {
    if (
      this.activeTurnId ||
      this.loadingHistory ||
      this.ctx.persist === false ||
      !Number.isInteger(params.turns) ||
      params.turns < 1 ||
      (!this.threadId && !this.resumeId)
    )
      return false;
    try {
      const threadId = await this.ensureThread(this.currentEmit);
      const keys = [...this.turnIds.keys()];
      const beforeTurnId = this.turnIds.get(params.itemId);
      const index = keys.indexOf(params.itemId);
      const lastKey = keys.at(-1);
      const lastServerTurnId = lastKey ? this.turnIds.get(lastKey) : undefined;
      const lastSeenMatches =
        !params.lastSeen ||
        params.lastSeen === lastKey ||
        (lastServerTurnId !== undefined &&
          this.extraTurnItems.get(params.lastSeen) === lastServerTurnId);
      if (!beforeTurnId || !lastSeenMatches) return false;
      // Paginated Codex sessions use a stable native turn boundary. Only
      // legacy servers understand count-based rollback. Never retry a failed
      // mutation after an ambiguous result or timeout.
      if (this.historyMode === "paginated") {
        await this.client!.request("thread/revert", { threadId, beforeTurnId });
      } else {
        if (keys.length - index !== params.turns) return false;
        await this.client!.request("thread/rollback", { threadId, numTurns: params.turns });
      }
      this.lastTotalUsage = null;
      this.contextUsed = 0;
      this.pendingPlan = undefined;
      const removedServerTurnIds = new Set<string>();
      for (const id of keys.slice(index)) {
        const serverId = this.turnIds.get(id);
        if (serverId) removedServerTurnIds.add(serverId);
        this.turnIds.delete(id);
      }
      for (const [extraId, serverId] of this.extraTurnItems) {
        if (removedServerTurnIds.has(serverId)) this.extraTurnItems.delete(extraId);
      }
      this.currentEmit.state({ canFork: !!this.turnIds.size });
    } catch (err) {
      this.ctx.host.log("warn", "Codex rewind failed", { error: redactDiagnostics(String(err)) });
      return false;
    }
    this.currentEmit.rewound({ itemId: params.itemId, index: params.index });
    return true;
  }

  private resetThread(): void {
    this.interactions?.clear();
    this.threadId = null;
    this.appliedContextWindow = null;
    this.threadHasRollout = false;
    void this.terminals?.refresh();
    this.resumeId = undefined;
    this.threadPromise = null;
    this.lastTotalUsage = null;
    this.contextUsed = 0;
    this.needsDefaultModeSync = false;
    this.pendingPlan = undefined;
    this.turnIds.clear();
    this.extraTurnItems.clear();
    this.historyMode = undefined;
    this.historyCursor = undefined;
    this.loadedHistory = false;
    if (this.loadingHistory) {
      this.loadingHistory = false;
      this.currentEmit.state({ loadingHistory: false, loadingEarlier: false });
    }
    this.currentEmit.state({ canFork: false, hasEarlierHistory: false });
    this.pendingBrief = undefined;
    this.addonContext = undefined;
    this.goal = null;
    this.goalToSet = false;
    this.goalClaim = null;
    this.denied = [];
    this.usedApprovals.clear();
    this.warnings.length = 0;
    this.resetAttempt = undefined;
    this.importPreview = undefined;
    this.pendingImports.clear();
  }

  // Only the host can collect microphone consent and supply audio. Do not start from chat text.
  async rawControl(subtype: string, request: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.runsShell || !this.ctx.emitStream || this.disposed) throw new Error("A personal local voice session is required.");
    if (subtype === "voice/start") {
      if (request.consent !== true || this.running || this.voiceThread) throw new Error("Voice requires explicit consent and an idle session.");
      const client = await this.ensureConnected(this.currentEmit);
      const threadId = await this.ensureThread(this.currentEmit);
      if (this.voiceThread || this.running || client !== this.client) throw new Error("Session changed.");
      this.voiceThread = threadId;
      try {
        await client.request("thread/realtime/start", {
          threadId, outputModality: request.outputModality === "text" ? "text" : "audio",
          transport: { type: "websocket" },
        });
      } catch (error) {
        this.voiceThread = undefined;
        throw error;
      }
      return { threadId };
    }
    const threadId = this.voiceThread;
    if (!this.client || !threadId || this.threadId !== threadId || request.threadId !== threadId) {
      throw new Error("No matching voice session.");
    }
    if (subtype === "voice/audio") {
      const { data, sampleRate, numChannels } = request;
      if (typeof data !== "string" || !data.length || data.length > 1_048_576 || data.length % 4 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || typeof sampleRate !== "number" ||
          !Number.isInteger(sampleRate) || sampleRate < 8_000 || sampleRate > 96_000 ||
          (numChannels !== 1 && numChannels !== 2)) throw new Error("Invalid audio frame.");
      await this.client.request("thread/realtime/appendAudio", { threadId, audio: { data, sampleRate, numChannels } });
    } else if (subtype === "voice/text" && typeof request.text === "string" && request.text.trim() && request.text.length <= 32_768) {
      await this.client.request("thread/realtime/appendText", { threadId, text: request.text, role: "user" });
    } else if (subtype === "voice/stop") {
      await this.client.request("thread/realtime/stop", { threadId });
      this.voiceThread = undefined;
    } else {
      throw new Error("Unsupported voice request.");
    }
    return { ok: true };
  }

  async release(keepCommand = false): Promise<void> {
    this.resumeId = this.ctx.persist === false ? undefined : (this.threadId ?? this.resumeId);
    if (this.loadingHistory) {
      this.loadingHistory = false;
      this.currentEmit.state({ loadingHistory: false, loadingEarlier: false });
    }
    await this.stopClient(keepCommand);
    this.threadId = null;
    this.appliedContextWindow = null;
    this.threadHasRollout = this.resumeId !== undefined;
    this.lastTotalUsage = null;
  }

  async restart(): Promise<void> {
    await this.release();
    this.currentEmit.health({ status: "idle" });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.unsubConfig?.();
    this.unsubConfig = null;
    this.clearModelRetry();
    await this.stopClient();
  }

  private resolveBrief(): ForeignBrief | null {
    const brief = this.ctx.brief;
    if (!brief) return null;
    const ownPrompt = brief.ownPrompt ?? this.ctx.workspace?.ownPrompt;
    // Codex calls the host's server by an alias where the user has a `remote`.
    const remote = this.mcpConfig?.serverKeys.get("remote");
    if (remote && remote !== "remote" && this.disablesBuiltinTools) {
      const rename = (s?: string) => s?.replaceAll("`remote` MCP", `\`${remote}\` MCP`);
      return { ...brief, ownPrompt, systemPrompt: rename(brief.systemPrompt), instructions: rename(brief.instructions) };
    }
    return ownPrompt === brief.ownPrompt ? brief : { ...brief, ownPrompt };
  }

  private mcpServerName(value: unknown): string | undefined {
    const key = nonEmptyCodexString(value);
    return key && codexServerName(this.mcpConfig?.serverKeys, key);
  }

  private async closeMcpConfig(expected?: CodexMcpConfig): Promise<void> {
    const target = expected ?? this.mcpConfig;
    if (!target) return;
    if (this.mcpConfig === target) {
      this.mcpConfig = null;
    }
    await target.close();
  }

  private clearPendingCancelResolvers(): void {
    for (const settle of [...this.pendingCancelResolvers.values()]) {
      settle();
    }
    this.pendingCancelResolvers.clear();
  }

  private async stopClient(keepCommand = false): Promise<void> {
    ++this.generation;
    const voice = this.voiceThread;
    this.voiceThread = undefined;
    if (voice) await this.client?.request("thread/realtime/stop", { threadId: voice }, 2_000).catch(() => {});
    this.clearModelRetry();
    this.clearPendingCancelResolvers();
    this.finishedIds.clear();
    this.pendingInterrupt = null;
    this.threadPromise = null;
    this.skillsRefreshPromise = null;
    this.serverRejectsSkillInput = false;
    if (!keepCommand) for (const { turn } of [...this.queue]) this.cancelQueued(turn.id);
    this.dropTerminals();
    this.mcpStatus?.dispose();
    this.mcpStatus = undefined;
    this.interactions?.clear();
    this.interactions = undefined;
    if (this.activeTurnId && !keepCommand) this.endTurn(this.activeTurnId, true);
    this.connectPromise = null;
    this.clientProxyKey = null;
    const client = this.client;
    const pending = this.pendingClient;
    this.client = null;
    this.pendingClient = null;
    try {
      if (client) {
        await client.close();
      }
      if (pending && pending !== client) {
        await pending.close();
      }
    } finally {
      await this.closeMcpConfig();
    }
  }

  private threadSettings(home?: string): string {
    return JSON.stringify([home, this.ctx.host.config.addons]);
  }

  private modelList(): string | undefined {
    const home = resolveCodexHomeForAccount(this.ctx.host, this.ctx.accountId);
    return modelListMark(resolveEffectiveCodexHome(this.ctx.host, home));
  }

  private async ensureConnected(emit: SessionEmitter): Promise<CodexClient> {
    if (this.disposed) throw new Error("Codex session disposed");
    if (this.connectPromise) return this.connectPromise;
    if (this.client && !this.client.isClosed) return this.client;

    const generation = this.generation;
    const promise = (async () => {
      const executable = resolveCodexBinary(this.ctx.host);
      if (!executable) {
        const message = `${BINARY} not found. Install with: ${INSTALL_COMMAND}`;
        emit.health({ status: "failed", message, detail: LOGIN_HINT });
        throw new Error(message);
      }

      const ownHome = threadsHome(this.ctx.host, this.resumeId);
      emit.health({ status: "starting" });
      await this.closeMcpConfig();
      if (this.disposed || this.generation !== generation) {
        throw new Error("Codex session disposed");
      }
      const accountCodexHome = resolveCodexHomeForAccount(
        this.ctx.host,
        this.ctx.accountId,
      );
      if (this.ctx.accountId && !accountCodexHome) {
        const message = "The selected Codex account is unavailable. Select an account and retry.";
        emit.health({ status: "failed", message });
        throw new Error(message);
      }
      const launchProxyKey = JSON.stringify(this.ctx.host.proxyEnv ?? {});
      this.clientProxyKey = launchProxyKey;
      let client!: CodexClient;
      let mcpConfig!: CodexMcpConfig;
      const overrides = new Map<string, boolean>();
      for (let attempt = 0; attempt < 2; attempt++) {
        const approveRemoteTools =
          this.disablesBuiltinTools && !this.serverRejectsRemoteApprovalMode;
        const attemptMcpConfig = prepareCodexMcpConfig(this.ctx, {
          approveRemoteTools,
          codexHome: accountCodexHome,
        });
        // A different CODEX_HOME can turn a bridge alias into a native server or vice versa.
        const hosts = new Map([...attemptMcpConfig.serverKeys].map(([name, key]) => [key, name]));
        overrides.clear();
        for (const [key, { enabled, host }] of this.mcpOverrides) {
          if (hosts.get(key) === host) overrides.set(key, enabled);
        }
        let initializing = true;
        let attemptClient: CodexClient;
        try {
          this.clientThreadSettings = this.threadSettings(ownHome);
          this.clientModelList = this.modelList();
          attemptClient = new CodexClient({
            executable,
            // Keep all `-c` overrides after `app-server --stdio` (alongside user
            // extraArgs) so Codex's clap parser never drops pre-subcommand `-c`.
            extraArgs: [
              ...separateArgs(this.ctx.host, ownHome),
              ...addonArgs(this.ctx.host, !this.disablesBuiltinTools),
              ...attemptMcpConfig.args,
              ...resolveExtraArgs(this.ctx.host),
              ...[...overrides].flatMap(([name, enabled]) => [
                "-c",
                `mcp_servers.${name}.enabled=${enabled}`,
              ]),
            ],
            cwd: this.ctx.cwd,
            env: {
              ...codexEnvironment(this.ctx.host, ownHome ?? accountCodexHome),
              ...addonEnv(this.ctx.host, !this.disablesBuiltinTools, this.ctx.host.env),
              ...attemptMcpConfig.env,
            },
            onNotification: (method, params) => {
              if (this.client === attemptClient) this.handleNotification(method, params);
            },
            onRequest: (id, method, params) => {
              if (this.client !== attemptClient) {
                attemptClient.respondError(id, -32601, "No active Codex turn");
                return;
              }
              const reqTurnId =
                nonEmptyCodexString(params.turnId) ?? nonEmptyCodexString(params.turn_id);
              if (reqTurnId && this.finishedIds.has(reqTurnId)) {
                // Of a turn the user stopped: not to be asked in the next one.
                attemptClient.respondError(id, -32600, "Turn is no longer active");
                return;
              }
              if (this.interactions && this.activeTurnId) {
                this.interactions.request(id, method, params);
              } else {
                attemptClient.respondError(id, -32601, "No active Codex turn");
              }
            },
            onExit: (code, stderrTail) => {
              if (initializing) return;
              this.handleProcessExit(attemptClient, code, stderrTail);
            },
            onLog: (line) => this.ctx.host.log?.("debug", redactDiagnostics(line)),
          });
        } catch (err) {
          await attemptMcpConfig.close();
          if (!this.disposed) {
            const message = err instanceof Error ? err.message : String(err);
            emit.health({ status: "failed", message });
          }
          throw err;
        }
        if (this.disposed) {
          await attemptClient.close();
          await attemptMcpConfig.close();
          throw new Error("Codex session disposed");
        }
        this.pendingClient = attemptClient;
        this.mcpConfig = attemptMcpConfig;

        try {
          await initializeCodex(attemptClient, this.ctx.host);
          if (this.disposed || this.pendingClient !== attemptClient) {
            throw new Error("Codex session disposed");
          }
          initializing = false;
          client = attemptClient;
          mcpConfig = attemptMcpConfig;
          break;
        } catch (err) {
          initializing = false;
          const stderrTail = attemptClient.stderrTail;
          const diag = `${err instanceof Error ? err.message : String(err)}\n${stderrTail}`;
          if (this.pendingClient === attemptClient) this.pendingClient = null;
          if (this.client === attemptClient) this.client = null;
          await attemptClient.close();
          await this.closeMcpConfig(attemptMcpConfig);
          if (
            approveRemoteTools &&
            !this.disposed &&
            this.generation === generation &&
            UNSUPPORTED_REMOTE_APPROVAL_MODE_PATTERN.test(diag)
          ) {
            this.serverRejectsRemoteApprovalMode = true;
            this.ctx.host.log?.(
              "warn",
              "Codex CLI rejected default_tools_approval_mode on remote MCP server; retrying without it",
              {
                error: redactDiagnostics(diag).slice(-500),
              },
            );
            continue;
          }
          if (!this.disposed) {
            const message = err instanceof Error ? err.message : String(err);
            if (stderrTail) {
              this.ctx.host.log?.("warn", "Codex app-server failed to initialize", {
                stderr: redactDiagnostics(stderrTail).slice(-2000),
              });
            }
            emit.health({ status: "failed", message });
          }
          throw err;
        }
      }

      this.pendingClient = null;
      // Callbacks are already scoped to client identity. A restarted CLI may
      // reuse a turn ID from a previous process.
      this.finishedIds.clear();
      this.client = client;
      this.terminals = new CodexTerminals(
        client,
        () => this.threadId,
        (tasks) => {
          if (this.client !== client) return;
          this.terminalTasks = tasks;
          this.publishTasks();
        },
      );
      this.interactions = new CodexInteractions(
        client,
        () => this.currentEmit,
        () =>
          this.activeSandbox !== "read-only" &&
          this.policy().sandbox !== "read-only" &&
          this.selectedPermission !== "dontAsk",
        (url) => this.ctx.host.openUrl(url),
        (elicitation) =>
          this.activeMode === "agent" && this.canSteer() &&
          this.selectedPermission === "bypassPermissions" &&
          (!elicitation || this.matchesMcpCall(elicitation)),
        mcpConfig.serverKeys,
        this.ctx.host.locale,
      );
      this.mcpStatus = new CodexMcpStatus(
        this.ctx,
        client,
        mcpConfig,
        () => this.threadId,
        () => this.currentEmit,
        overrides,
      );
      void this.mcpStatus.refresh();
      await this.refreshModels(client, emit);
      if (this.disposed || this.client !== client) {
        if (this.client === client) this.client = null;
        await client.close();
        await this.closeMcpConfig(mcpConfig);
        throw new Error("Codex session disposed");
      }
      this.kickoffSkillsRefresh(client, emit, false, accountCodexHome);
      emit.health({ status: "ready" });
      return client;
    })().finally(() => {
      if (this.connectPromise === promise) {
        this.connectPromise = null;
      }
    });

    this.connectPromise = promise;
    return promise;
  }

  private kickoffSkillsRefresh(
    client: CodexClient,
    emit: SessionEmitter,
    forceReload = false,
    accountCodexHome?: string,
  ): void {
    const resolvedHome =
      accountCodexHome ?? resolveCodexHomeForAccount(this.ctx.host, this.ctx.accountId);
    const promise = this.refreshSkills(client, emit, forceReload, resolvedHome).finally(() => {
      if (this.skillsRefreshPromise === promise) this.skillsRefreshPromise = null;
    });
    this.skillsRefreshPromise = promise;
  }

  private async refreshSkills(
    client: CodexClient,
    emit: SessionEmitter,
    forceReload: boolean,
    accountCodexHome: string | undefined,
  ): Promise<void> {
    try {
      if (!forceReload) {
        const extraRoots = resolveSkillExtraRoots(
          this.ctx.host,
          accountCodexHome,
          this.resolveBrief(),
        );
        if (extraRoots.length > 0 && this.client === client && !client.isClosed) {
          await client.request("skills/extraRoots/set", { extraRoots }, 5_000).catch(() => {});
        }
      }
      if (this.client !== client || client.isClosed) return;
      const params: Record<string, unknown> = {};
      if (this.ctx.cwd) params.cwds = [this.ctx.cwd];
      if (forceReload) params.forceReload = true;
      const res = await client.request("skills/list", params, 5_000);
      if (this.client !== client || this.disposed) return;
      const parsed = parseSkillsListDetails(res);
      this.serverSkills = parsed.skills;
      this.disabledSkillNames = parsed.disabledNames;
      this.disabledSkillPaths = parsed.disabledPaths;
      if (forceReload) {
        this.localSkills = scanLocalCodexSkills({
          cwd: this.ctx.cwd,
          host: this.ctx.host,
          accountCodexHome,
        });
      }
      this.emitCommandsIfChanged(emit);
    } catch {
      // Older Codex CLIs or test fixtures may not support skills/list; keep local + brief skills.
    }
  }

  private clearModelRetry(): void {
    if (this.modelRetryTimer !== null) {
      clearTimeout(this.modelRetryTimer);
      this.modelRetryTimer = null;
    }
  }

  private async refreshModels(
    client: CodexClient,
    emit: SessionEmitter,
    attempt = 0,
  ): Promise<void> {
    this.clearModelRetry();
    try {
      const catalog = await listModels(client);
      if (this.client !== client || this.disposed) return;
      if (!catalog.models.length) {
        if (this.hasServerModels) return;
        throw new Error("Codex model/list returned an empty catalog");
      }
      const { models, effortsByModel, fastByModel, fastWireTierByModel, defaults, defaultModel } =
        catalog;
      saveLastModels(this.ctx.host, catalog, {
        accountId: this.ctx.accountId,
        codexHome: resolveCodexHomeForAccount(this.ctx.host, this.ctx.accountId),
      });
      // A thread opened before a retry succeeded already runs on its own model.
      const keepSelected = this.explicitModel || (attempt > 0 && this.hasServerModels);
      const nextModels = [...models];
      if (
        keepSelected &&
        this.selectedModel &&
        !nextModels.some((option) => option.id === this.selectedModel)
      ) {
        const preserved = this.models.find((option) => option.id === this.selectedModel) ?? {
          id: this.selectedModel,
          label: this.selectedModel,
          brand: "openai",
        };
        nextModels.push(preserved);
      }
      this.hasServerModels = true;
      this.models = nextModels;
      this.effortOptionsByModel = effortsByModel;
      this.fastOptionsByModel = fastByModel;
      this.fastWireTierByModel = fastWireTierByModel;
      this.hasServerFastMetadata = Object.keys(fastByModel).length > 0;
      if (!keepSelected) this.selectedModel = defaultModel ?? nextModels[0]!.id;
      const requested = this.ctx.settings.effort || this.ctx.effort;
      if (requested && !this.effortByModel[this.selectedModel]) {
        this.effortByModel[this.selectedModel] = requested;
      }
      for (const { id } of nextModels) {
        if (this.fastByModel[id]) this.fastByModel[id] = this.speedOn(id, this.fastByModel[id]);
        const choices = effortsByModel[id];
        if (choices && !choices.length) {
          delete this.effortByModel[id];
          continue;
        }
        const cached = this.effortByModel[id];
        if (!cached || (choices && !choices.some((item) => item.id === cached))) {
          const fallback = defaults[id] || choices?.[0]?.id;
          if (fallback) this.effortByModel[id] = fallback;
        }
      }
      this.selectedEffort = this.effortByModel[this.selectedModel] ?? this.selectedEffort;
      this.selectedFast = this.speedOn(
        this.selectedModel,
        this.fastByModel[this.selectedModel] ?? this.selectedFast,
      );
      emit.state({
        model: { options: this.models, selected: this.selectedModel },
        effort: this.buildEffortState(),
        fast: this.buildFastState(),
      });
    } catch (error) {
      if (this.client !== client || this.disposed) return;
      // Older CLIs have no model/list: keep the current options, asking again won't help.
      if (error instanceof CodexRpcError && error.code === -32601) return;
      const delay = getModelRetryDelaysMs()[attempt];
      this.ctx.host.log?.("warn", "Codex session could not load models", {
        error: redactDiagnostics(error instanceof Error ? error.message : String(error)),
        attempt: attempt + 1,
        ...(delay !== undefined ? { retryInMs: delay } : {}),
      });
      if (delay === undefined || client.isClosed) return;
      this.modelRetryTimer = setTimeout(() => {
        this.modelRetryTimer = null;
        if (this.client !== client || this.disposed || client.isClosed) return;
        void this.refreshModels(client, this.currentEmit, attempt + 1);
      }, delay);
      this.modelRetryTimer.unref?.();
    }
  }

  private async ensureThread(emit: SessionEmitter): Promise<string> {
    const desiredContextWindow = this.resolveContextWindow() ?? null;
    if (
      this.threadId &&
      !this.serverTurnId &&
      this.ctx.persist !== false &&
      desiredContextWindow !== this.appliedContextWindow
    ) {
      await this.reloadThreadForContext();
    }
    if (this.threadPromise) return this.threadPromise;
    if (this.threadId) return this.threadId;
    const promise = this.openThread(emit).finally(() => {
      if (this.threadPromise === promise) this.threadPromise = null;
    });
    this.threadPromise = promise;
    return promise;
  }

  private async reloadThreadForContext(): Promise<void> {
    const currentId = this.threadId;
    const client = this.client;
    if (!currentId || !client || client.isClosed) return;
    try {
      await client.request("thread/unsubscribe", { threadId: currentId });
    } catch {
      // Older servers may not support thread/unsubscribe; keep the active thread intact.
      this.appliedContextWindow = this.resolveContextWindow() ?? null;
      return;
    }
    if (this.client !== client || this.threadId !== currentId) return;
    this.threadId = null;
    this.threadPromise = null;
    this.appliedContextWindow = null;
    this.resumeId = this.threadHasRollout ? currentId : undefined;
  }

  private isUnsupportedConfigError(err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    if (SERVICE_TIER_FIELD_PATTERN.test(message) || APPROVAL_POLICY_FIELD_PATTERN.test(message)) {
      return false;
    }
    if (err instanceof CodexRpcError && err.code === -32602) return true;
    return UNSUPPORTED_CONFIG_PATTERN.test(message);
  }

  private isUnsupportedServiceTierError(err: unknown, strict = false): boolean {
    const message = err instanceof Error ? err.message : String(err);
    if (SERVICE_TIER_FIELD_PATTERN.test(message)) return true;
    if (strict || APPROVAL_POLICY_FIELD_PATTERN.test(message)) return false;
    if (err instanceof CodexRpcError && err.code === -32602) return true;
    return UNSUPPORTED_SERVICE_TIER_PATTERN.test(message);
  }

  private isUnsupportedGranularApprovalError(err: unknown, strict = false): boolean {
    const message = err instanceof Error ? err.message : String(err);
    if (SERVICE_TIER_FIELD_PATTERN.test(message)) return false;
    if (APPROVAL_POLICY_FIELD_PATTERN.test(message)) return true;
    if (strict) return false;
    if (err instanceof CodexRpcError && err.code === -32602) return true;
    return UNSUPPORTED_APPROVAL_POLICY_PATTERN.test(message);
  }

  private isUnsupportedSkillInputError(err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    if (SERVICE_TIER_FIELD_PATTERN.test(message) || APPROVAL_POLICY_FIELD_PATTERN.test(message)) {
      return false;
    }
    if (err instanceof CodexRpcError && err.code === -32602) return true;
    return UNSUPPORTED_SKILL_INPUT_PATTERN.test(message);
  }

  private captureNativeServiceTier(
    tier: unknown,
    emit: SessionEmitter,
    { syncSelection = false }: { syncSelection?: boolean } = {},
  ): void {
    const speed = typeof tier === "string" ? normalizeSpeed(tier) : "standard";
    const offered = this.speedOn(this.selectedModel, speed);
    // One that is no speed to pick here (flex, from config.toml) is left alone.
    this.appliedServiceTier = speed === "fast" || offered !== "standard" ? String(tier) : null;
    if (syncSelection && !this.explicitFast && offered !== "standard") {
      this.selectedFast = this.fastByModel[this.selectedModel] = offered;
      emit.state({ fast: this.buildFastState() });
    }
  }

  private captureNativeModel(model: string | undefined, emit: SessionEmitter): void {
    if (!model || this.requestModel()) return;
    this.selectedModel = model;
    this.hasServerModels = true;
    if (!this.models.some((m) => m.id === model))
      this.models = [{ id: model, label: model, brand: "openai" }];
    emit.state({ model: { options: this.models, selected: model } });
  }

  private async openThread(emit: SessionEmitter): Promise<string> {
    const client = await this.ensureConnected(emit);
    const { approvalPolicy, sandbox } = this.policy();
    const targetContextWindow = this.resolveContextWindow();
    const targetServiceTier = this.resolveServiceTierForRequest();
    const addons = await addonsForThread(
      this.ctx.host,
      !this.disablesBuiltinTools,
      client,
      this.ctx.cwd,
    );
    const brief = this.resolveBrief();
    const rules = brief?.ownPrompt ? [] : addons.instructions;
    const native = rules.length > 0 &&
      (await compatibility(this.ctx.host, client.version, client.executable)).additionalContext;
    if (client !== this.client) throw Error("Codex session released");
    const context = native ? Object.fromEntries(rules.map((value, i) =>
      [`diocode.addon.${i}`, { kind: "application", value }])) : undefined;
    const legacy = native ? [] : rules;
    const resumeId = this.resumeId;
    this.goalSynced = false;
    if (resumeId) {
      const params: Record<string, unknown> = {
        threadId: resumeId,
        // The catalog default need not be the model used by this thread.
        model: this.explicitModel ? this.selectedModel : undefined,
        ...(this.ctx.sessionId || this.loadedHistory ? { excludeTurns: true } : {}),
        approvalPolicy,
        sandbox,
      };
      if (this.ctx.cwd) params.cwd = this.ctx.cwd;
      if (targetContextWindow !== undefined) {
        params.config = { model_context_window: targetContextWindow };
      }
      if (addons.config["hooks.state"]) params.config = { ...(params.config ?? {}), ...addons.config };
      if (targetServiceTier !== undefined) {
        params.serviceTier = targetServiceTier;
      }
      try {
        let res: ThreadResult = {};
        for (let attempt = 0; attempt < 6; attempt++) {
          try {
            res = (await client.request<ThreadResult>("thread/resume", params)) ?? {};
            break;
          } catch (err) {
            if (this.disposed || client.isClosed || this.client !== client) throw err;
            const message = err instanceof Error ? err.message : String(err);
            const hasGranularApproval = isGranularApprovalPolicy(params.approvalPolicy);
            if (
              params.excludeTurns &&
              err instanceof CodexRpcError &&
              err.code === -32602 &&
              /excludeTurns|exclude_turns|unknown field|unexpected field/i.test(message)
            ) {
              this.ctx.host.log(
                "warn",
                "Codex thread/resume rejected excludeTurns; retrying without it",
                { error: message },
              );
              delete params.excludeTurns;
              continue;
            }
            if (
              params.serviceTier !== undefined &&
              this.isUnsupportedServiceTierError(
                err,
                params.config !== undefined || hasGranularApproval,
              )
            ) {
              this.serverRejectsServiceTier = true;
              this.ctx.host.log(
                "warn",
                "Codex thread/resume rejected serviceTier; retrying without fast service tier",
                { error: message },
              );
              delete params.serviceTier;
              continue;
            }
            if (
              hasGranularApproval &&
              this.isUnsupportedGranularApprovalError(err, params.config !== undefined)
            ) {
              this.serverRejectsGranularApproval = true;
              this.ctx.host.log(
                "warn",
                "Codex thread/resume rejected granular approvalPolicy; falling back to never",
                { error: message },
              );
              params.approvalPolicy = "never";
              continue;
            }
            if (params.config && this.isUnsupportedConfigError(err)) {
              this.ctx.host.log(
                "warn",
                "Codex thread/resume rejected config override; retrying without model_context_window",
                { error: message },
              );
              delete params.config;
              continue;
            }
            if (hasGranularApproval && this.isUnsupportedGranularApprovalError(err)) {
              this.serverRejectsGranularApproval = true;
              this.ctx.host.log(
                "warn",
                "Codex thread/resume rejected granular approvalPolicy; falling back to never",
                { error: message },
              );
              params.approvalPolicy = "never";
              continue;
            }
            if (params.serviceTier !== undefined && this.isUnsupportedServiceTierError(err)) {
              this.serverRejectsServiceTier = true;
              this.ctx.host.log(
                "warn",
                "Codex thread/resume rejected serviceTier; retrying without fast service tier",
                { error: message },
              );
              delete params.serviceTier;
              continue;
            }
            if (params.excludeTurns && err instanceof CodexRpcError && err.code === -32602) {
              delete params.excludeTurns;
              continue;
            }
            throw err;
          }
        }
        if (this.client !== client) throw new Error("Codex session released");
        if (!this.explicitModel && res.model) {
          this.selectedModel = res.model;
          this.hasServerModels = true;
          const effort =
            this.ctx.settings.effort ||
            this.ctx.effort ||
            res.reasoningEffort ||
            this.effortByModel[res.model];
          if (effort) this.effortByModel[res.model] = this.selectedEffort = effort;
          if (!this.models.some((m) => m.id === res.model))
            this.models.push({ id: res.model, label: res.model, brand: "openai" });
          emit.state({
            model: { options: this.models, selected: this.selectedModel },
            effort: this.buildEffortState(),
          });
        }
        this.captureNativeServiceTier(
          res.serviceTier !== undefined ? res.serviceTier : params.serviceTier,
          emit,
          { syncSelection: true },
        );
        this.threadId = res.thread?.id ?? resumeId;
        await this.syncGoal(client, this.threadId, true);
        // Codex can retain Plan across processes. Older servers may omit the
        // mode on resume, so explicitly sync it on the next turn either way.
        this.needsDefaultModeSync = true;
        this.historyMode = res.thread?.historyMode;
        // The shared chat replays BaoCode's SessionStore itself. Direct
        // catalog sessions need the persisted Codex history, exactly once.
        if (!this.ctx.sessionId && !this.loadedHistory) {
          this.historyCursor = res.turnsBackwardsCursor ?? undefined;
          if (res.thread?.turns?.length) this.prependHistory(res.thread.turns, this.historyCursor);
          else if (this.historyMode === "paginated" || this.historyCursor) await this.loadEarlier();
          if (client !== this.client) throw Error("Codex session released");
        }
        this.appliedContextWindow = targetContextWindow ?? null;
        this.threadHasRollout = true;
        void this.terminals?.refresh();
        void this.mcpStatus?.refresh();
        this.addonContext = context;
        // Older clients replay the original instructions even when new ones are supplied.
        if (legacy.length) {
          const { missing, remember } = threadAddons(this.ctx.host, this.threadId, legacy);
          if (missing.length) this.pendingBrief = { text: missing.join("\n\n"), remember };
        }
        emit.state({ sessionId: this.threadId });
        return this.threadId;
      } catch (err) {
        if (this.disposed || client.isClosed || this.client !== client) throw err;
        // A temporary RPC failure must not silently fork the user's conversation.
        if (
          !(err instanceof CodexRpcError && err.code === -32004) &&
          !/thread .*not found|no rollout found|unknown thread/i.test(String(err))
        )
          throw err;
        this.resetThread();
        emit.notice(
          "codex:resume",
          "warning",
          "Codex could not find the saved thread. Starting a new conversation.",
        );
        this.ctx.host.log("warn", "Codex thread/resume failed; starting a new thread", {
          threadId: resumeId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const params: Record<string, unknown> = {
      model: this.requestModel(),
      approvalPolicy,
      sandbox,
    };
    if (this.ctx.cwd) params.cwd = this.ctx.cwd;
    if (targetContextWindow !== undefined) {
      params.config = { model_context_window: targetContextWindow };
    }
    if (addons.config["hooks.state"]) params.config = { ...(params.config ?? {}), ...addons.config };
    if (targetServiceTier !== undefined) {
      params.serviceTier = targetServiceTier;
    }

    if (this.ctx.persist === false) params.ephemeral = true;
    const briefText = brief ? formatForeignBriefBody(brief) : null;
    const briefBody = [briefText, ...legacy].filter(Boolean).join("\n\n") || null;
    let usedNativeBrief = false;
    if (briefBody) {
      if (brief?.ownPrompt === true) {
        params.baseInstructions = briefBody;
      } else {
        params.developerInstructions = briefBody;
      }
      usedNativeBrief = true;
    }

    let started: ThreadResult = {};
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        started = (await client.request<ThreadResult>("thread/start", params)) ?? {};
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (this.disposed || client.isClosed) throw err;
        const hasGranularApproval = isGranularApprovalPolicy(params.approvalPolicy);
        if (
          params.serviceTier !== undefined &&
          this.isUnsupportedServiceTierError(
            err,
            usedNativeBrief || params.config !== undefined || hasGranularApproval,
          )
        ) {
          this.serverRejectsServiceTier = true;
          this.ctx.host.log(
            "warn",
            "Codex thread/start rejected serviceTier; retrying without fast service tier",
            { error: message },
          );
          delete params.serviceTier;
          continue;
        }
        if (
          hasGranularApproval &&
          this.isUnsupportedGranularApprovalError(
            err,
            usedNativeBrief || params.config !== undefined,
          )
        ) {
          this.serverRejectsGranularApproval = true;
          this.ctx.host.log(
            "warn",
            "Codex thread/start rejected granular approvalPolicy; falling back to never",
            { error: message },
          );
          params.approvalPolicy = "never";
          continue;
        }
        if (usedNativeBrief && UNSUPPORTED_INSTRUCTIONS_PATTERN.test(message)) {
          this.ctx.host.log(
            "warn",
            "Codex thread/start rejected instructions field; falling back to first-turn reminder",
            { error: message },
          );
          delete params.baseInstructions;
          delete params.developerInstructions;
          usedNativeBrief = false;
          continue;
        }
        if (params.config && this.isUnsupportedConfigError(err)) {
          this.ctx.host.log(
            "warn",
            "Codex thread/start rejected config override; retrying without model_context_window",
            { error: message },
          );
          delete params.config;
          continue;
        }
        if (hasGranularApproval && this.isUnsupportedGranularApprovalError(err)) {
          this.serverRejectsGranularApproval = true;
          this.ctx.host.log(
            "warn",
            "Codex thread/start rejected granular approvalPolicy; falling back to never",
            { error: message },
          );
          params.approvalPolicy = "never";
          continue;
        }
        if (params.serviceTier !== undefined && this.isUnsupportedServiceTierError(err)) {
          this.serverRejectsServiceTier = true;
          this.ctx.host.log(
            "warn",
            "Codex thread/start rejected serviceTier; retrying without fast service tier",
            { error: message },
          );
          delete params.serviceTier;
          continue;
        }
        throw err;
      }
    }

    const id = started.thread?.id;
    if (!id) {
      throw new Error("Codex thread/start did not return a thread id");
    }
    if (this.client !== client) throw new Error("Codex session released");
    this.captureNativeModel(started.model, emit);
    this.captureNativeServiceTier(
      started.serviceTier !== undefined ? started.serviceTier : params.serviceTier,
      emit,
    );
    this.threadId = id;
    await this.syncGoal(client, id, false);
    this.needsDefaultModeSync = false;
    this.historyMode = started.thread?.historyMode;
    this.loadedHistory = true;
    this.appliedContextWindow = targetContextWindow ?? null;
    this.threadHasRollout = false;
    this.resumeId = this.ctx.persist === false ? undefined : id;
    void this.mcpStatus?.refresh();
    this.lastTotalUsage = zeroCodexBreakdown();
    this.addonContext = context;
    const record = legacy.length && this.ctx.persist !== false
      ? threadAddons(this.ctx.host, id, legacy) : undefined;
    if (usedNativeBrief) record?.remember();
    else if (briefBody) {
      this.pendingBrief = { text: briefBody, remember: record?.remember };
    }
    emit.state({ sessionId: id });
    return id;
  }

  private trackPendingInterrupt(promise: Promise<void>): void {
    const prev = this.pendingInterrupt;
    const chained = (prev ? prev.then(() => promise, () => promise) : promise).finally(() => {
      if (this.pendingInterrupt === chained) {
        this.pendingInterrupt = null;
      }
    });
    this.pendingInterrupt = chained;
  }

  private async recycleHungClient(target: CodexClient): Promise<void> {
    if (this.client !== target) return;
    ++this.generation;
    this.clearModelRetry();
    this.threadId = null;
    this.threadPromise = null;
    this.connectPromise = null;
    this.skillsRefreshPromise = null;
    this.serverRejectsServiceTier = false;
    this.serverRejectsGranularApproval = false;
    this.serverRejectsSkillInput = false;
    this.appliedContextWindow = null;
    this.appliedServiceTier = undefined;
    this.lastTotalUsage = null;
    this.dropTerminals();
    this.mcpStatus?.dispose();
    this.mcpStatus = undefined;
    this.interactions?.clear();
    this.interactions = undefined;
    this.client = null;
    try {
      await target.close();
    } finally {
      await this.closeMcpConfig();
    }
  }

  private sendInterrupt(turnId = this.serverTurnId, threadId = this.threadId): void {
    const client = this.client;
    if (!turnId || !threadId || !client) return;
    const graceMs = activeCodexSessionTimings.cancelGraceMs;
    const task = client
      .request(
        "turn/interrupt",
        {
          threadId,
          turnId,
        },
        graceMs > 0 ? graceMs : undefined,
      )
      .then(
        () => undefined,
        async (err) => {
          // A live server returning a JSON-RPC error (e.g. turn already finished)
          // is still responsive; only recycle when the transport/timeout fails.
          if (err instanceof CodexRpcError) return;
          if (this.disposed || this.client !== client) return;
          await this.recycleHungClient(client);
        },
      );
    this.trackPendingInterrupt(task);
  }

  private handleProcessExit(client: CodexClient, code: number | null, stderrTail: string): void {
    if (client !== this.pendingClient && client !== this.client) return;
    if (this.pendingClient === client) {
      this.pendingClient = null;
    }
    if (this.client === client) {
      this.clearModelRetry();
      this.dropTerminals();
      this.mcpStatus?.dispose();
      this.mcpStatus = undefined;
      this.interactions?.clear();
      this.interactions = undefined;
      this.voiceThread = undefined;
      this.threadId = null;
      this.appliedContextWindow = null;
      this.appliedServiceTier = undefined;
      this.serverRejectsServiceTier = false;
      this.serverRejectsGranularApproval = false;
      this.serverRejectsSkillInput = false;
      this.skillsRefreshPromise = null;
      this.client = null;
      this.lastTotalUsage = null;
      void this.closeMcpConfig();
    }

    this.ctx.host.log?.("warn", "Codex app-server exited", {
      code,
      ...(stderrTail ? { stderr: redactDiagnostics(stderrTail).slice(-2000) } : {}),
    });
    this.currentEmit.health({
      status: "failed",
      message: `Codex app-server exited (code ${code ?? "null"})`,
    });
    if (this.activeTurnId) {
      this.currentEmit.notice(
        `${this.activeTurnId}:exit`,
        "error",
        `Codex app-server exited unexpectedly (code ${code ?? "null"})`,
      );
      this.endTurn(this.activeTurnId, true);
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method === "externalAgentConfig/import/completed") {
      const id = String(params.importId);
      if (this.pendingImports.delete(id) && Array.isArray(params.itemTypeResults)) {
        const failed = params.itemTypeResults.some((r) => r.failures?.length);
        this.currentEmit.notice("import:" + id, failed ? "error" : "info", failed ? "Codex import reported errors." : "Codex import completed.");
      }
      return;
    }
    if (method.startsWith("thread/realtime/")) {
      if (!this.voiceThread || params.threadId !== this.voiceThread) return;
      const event = method.slice("thread/realtime/".length);
      if (["started", "outputAudio/delta", "transcript/delta", "transcript/done", "error", "closed"].includes(event)) {
        this.ctx.emitStream({ ...params, type: "codex_voice", event });
      }
      if (event === "closed") this.voiceThread = undefined;
      return;
    }
    if (method === "serverRequest/resolved") {
      const id = params.requestId;
      if (typeof id === "number" || typeof id === "string") this.interactions?.resolved(id);
      return;
    }
    if (method === "account/rateLimits/updated") {
      this.updateLimits(params.rateLimits);
      return;
    }
    if (method === "skills/changed") {
      if (this.client) this.kickoffSkillsRefresh(this.client, this.currentEmit, true);
      return;
    }
    if (this.mcpStatus?.notification(method, params)) return;
    if (["warning", "configWarning", "guardianWarning"].includes(method) &&
        (!params.threadId || !this.threadId || params.threadId === this.threadId)) {
      const message = nonEmptyCodexString(params.message ?? params.summary);
      if (message) {
        this.warnings.push(redactDiagnostics(message).slice(0, 1024));
        if (this.warnings.length > 30) this.warnings.shift();
      }
    }
    const itemRec = asCodexRecord(params.item);
    const eventThreadId =
      nonEmptyCodexString(params.threadId) ??
      nonEmptyCodexString(params.thread_id) ??
      nonEmptyCodexString(asCodexRecord(params.thread)?.id) ??
      nonEmptyCodexString(itemRec?.threadId) ??
      nonEmptyCodexString(itemRec?.thread_id);
    // The thread being taken up again counts: Codex may go on toward its goal at once.
    const ours = !eventThreadId || eventThreadId === (this.threadId ?? this.resumeId);
    if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
      const goal = (params.goal as CodexGoal | undefined) ?? null;
      // One that was on its way as the stop was pressed.
      if (this.goalPausing && goal?.status === "active") return;
      // Clearing the old native goal can notify us after syncGoal staged its replacement.
      if (!ours || !this.goalSynced || this.goalToSet) return;
      const claims = goal?.status === "complete" && this.goal?.status === "active" && !this.goalRechecked;
      // With its budget used up it could not look again.
      const canLook = this.activeTurnId && !(goal?.tokenBudget && goal.tokensUsed! >= goal.tokenBudget);
      if (claims && canLook) this.goalClaim = goal;
      else this.goalChanged(goal);
      return;
    }
    const starts = method === "turn/started" && ours;
    // Taking a thread up again, Codex says at once how full its context is, before any turn begins.
    const resumed = method === "thread/tokenUsage/updated" && ours && !this.serverTurnId;
    const external = !starts && !resumed && Boolean(eventThreadId && eventThreadId !== this.threadId);
    const serverId =
      nonEmptyCodexString(params.turnId) ??
      nonEmptyCodexString(params.turn_id) ??
      nonEmptyCodexString(asCodexRecord(params.turn)?.id);
    if (
      !external &&
      serverId &&
      (this.finishedIds.has(serverId) || (this.serverTurnId && this.serverTurnId !== serverId))
    )
      return;
    if (starts && !this.activeTurnId && serverId) {
      // A goal can start unattended, or the user can cancel before turn/start replies.
      this.recordFinishedServerTurn(serverId);
      this.sendInterrupt(serverId, eventThreadId ?? this.threadId ?? this.resumeId);
      return;
    }
    if (!this.activeTurnId && !resumed && method !== "thread/name/updated") return;
    if (method === "item/autoApprovalReview/completed") {
      if (!ours || params.threadId !== this.threadId || asCodexRecord(params.review)?.status !== "denied") return;
      if (!nonEmptyCodexString(params.reviewId) || this.denied.some((entry) => entry.reviewId === params.reviewId)) return;
      const number = this.denied.push(params);
      const said = deniedNotice(params, number, this.ctx.host.locale);
      this.currentEmit.notice(`denied:${params.reviewId}`, "warning", said);
      return;
    }
    if (this.activity.notification(method, params) || external) return;
    switch (method) {
      case "turn/started": {
        const turn = params.turn as { id?: string } | undefined;
        this.turnsBegun++;
        if (turn?.id && this.activeTurnId) this.acceptTurnId(this.activeTurnId, turn.id);
        return;
      }
      case "turn/completed": {
        const turn = params.turn as
          | { id?: string; status?: string; error?: { message?: string } | null }
          | undefined;
        if (turn?.id && this.serverTurnId && turn.id !== this.serverTurnId) return;
        if (turn?.id && this.activeTurnId) this.acceptTurnId(this.activeTurnId, turn.id);
        if (turn?.status === "failed" && turn.error?.message) {
          this.currentEmit.notice(
            `${this.activeTurnId ?? "turn"}:error`,
            "error",
            turn.error.message,
          );
        }
        if (this.activeTurnId) {
          const interrupted = turn?.status === "interrupted" || turn?.status === "failed";
          if (this.subTurnResolver) {
            this.completeSubTurn(interrupted);
          } else {
            this.endTurn(this.activeTurnId, interrupted);
          }
        }
        return;
      }
      case "thread/compacted":
        this.recordCompaction();
        return;
      case "model/rerouted": {
        const model = nonEmptyCodexString(params.toModel);
        if (model) {
          this.currentEmit.notice("codex:reroute", "info", "Codex switched this turn to " + model);
          this.currentEmit.state({ fallbackModel: model });
        }
        return;
      }
      case "item/fileChange/patchUpdated":
        this.trackChanges(String(params.itemId), params.changes);
        return;
      case "item/started": {
        const item = params.item as Record<string, unknown> | undefined;
        if (item) this.handleItemStarted(item.type === "mcpToolCall"
          ? { ...item, threadId: eventThreadId, turnId: serverId } : item);
        return;
      }
      case "item/updated": {
        const item = params.item as Record<string, unknown> | undefined;
        if (item) this.handleItemUpdated(item);
        return;
      }
      case "item/completed": {
        const item = params.item as Record<string, unknown> | undefined;
        if (item) this.handleItemCompleted(item);
        return;
      }
      case "item/mcpToolCall/progress": {
        const id = nonEmptyCodexString(params.itemId);
        const message = typeof params.message === "string" ? params.message : undefined;
        if (!id || message === undefined) return;
        const existing = this.mcpToolCalls.get(id);
        if (!existing) return;
        const updated = { ...existing, progressMessage: message };
        this.mcpToolCalls.set(id, updated);
        this.emitMcpToolCallItem(id, updated, false);
        return;
      }
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const id = typeof params.itemId === "string" ? params.itemId : undefined;
        const rawDelta = typeof params.delta === "string" ? params.delta : undefined;
        if (!id || rawDelta === undefined) return;
        let current = this.reasoning.get(id);
        if (current === undefined) {
          current = "";
          this.reasoning.set(id, current);
          this.reasoningStartedAt.set(id, Date.now());
          this.currentEmit.thinkingStart(id);
        }
        const part = typeof params.summaryIndex === "number" ? params.summaryIndex : undefined;
        const separate =
          part !== undefined &&
          current.length > 0 &&
          this.reasoningPart.get(id) !== undefined &&
          this.reasoningPart.get(id) !== part;
        if (part !== undefined) this.reasoningPart.set(id, part);
        const delta = `${separate ? "\n\n" : ""}${rawDelta}`;
        const offset = current.length;
        const next = current + delta;
        this.reasoning.set(id, next);
        this.currentEmit.textDelta(id, offset, delta, next.length);
        return;
      }
      case "item/agentMessage/delta": {
        const id = typeof params.itemId === "string" ? params.itemId : undefined;
        const delta = typeof params.delta === "string" ? params.delta : undefined;
        if (!id || delta === undefined) return;
        let offset = this.textLength.get(id);
        if (offset === undefined) {
          offset = 0;
          this.textLength.set(id, 0);
          this.currentEmit.assistantStart(id);
        }
        this.textLength.set(id, offset + delta.length);
        this.currentEmit.textDelta(id, offset, delta);
        return;
      }
      case "item/commandExecution/outputDelta": {
        const id = typeof params.itemId === "string" ? params.itemId : undefined;
        const delta = typeof params.delta === "string" ? params.delta : undefined;
        if (!id || delta === undefined) return;
        // Keep long-running tools from retaining or repeatedly serializing
        // an unlimited transcript. The final server result is still authoritative.
        const nextOutput = ((this.commandOutput.get(id) ?? "") + delta).slice(-128 * 1024);
        this.commandOutput.set(id, nextOutput);
        const cmd = this.commands.get(id);
        if (cmd) {
          const updated = { ...cmd, aggregatedOutput: nextOutput };
          this.commands.set(id, updated);
          this.emitCommandItem(id, updated);
        }
        return;
      }
      case "item/plan/delta": {
        const id = typeof params.itemId === "string" ? params.itemId : undefined;
        const delta = typeof params.delta === "string" ? params.delta : undefined;
        if (!id || delta === undefined) return;
        const nextText = (this.planText.get(id) ?? "") + delta;
        this.planText.set(id, nextText);
        this.currentEmit.plan(id, {
          path: "",
          text: nextText,
          status: "drafting",
        });
        return;
      }
      case "thread/tokenUsage/updated": {
        const tokenUsage = params.tokenUsage as
          | {
              modelContextWindow?: number | null;
              last?: CodexTokenCounts;
              total?: CodexTokenCounts;
            }
          | undefined;
        const used = tokenUsage?.last?.totalTokens;
        if (typeof used === "number") {
          const window =
            typeof tokenUsage?.modelContextWindow === "number" && tokenUsage.modelContextWindow > 0
              ? tokenUsage.modelContextWindow
              : this.contextWindow;
          this.contextUsed = used;
          if (this.contextWindow !== window) this.currentEmit.state({ contextWindow: window });
          this.contextWindow = window;
          this.currentEmit.usage({ window, used });
          const thread = this.threadId ?? this.resumeId;
          if (thread && this.ctx.persist !== false) {
            const asked = this.resolveContextWindow() ?? DEFAULT_CONTEXT_WINDOW;
            keepContext(this.ctx.host, thread, { used, window, asked });
          }
        }
        const totalBreakdown = parseCodexBreakdown(tokenUsage?.total);
        const lastBreakdown = parseCodexBreakdown(tokenUsage?.last);
        const totalKey = totalBreakdown
          ? codexBreakdownKey(totalBreakdown, tokenUsage?.total?.totalTokens)
          : null;
        if (totalBreakdown) {
          this.lastTotalUsage = totalBreakdown;
        }
        const eventTurnId = typeof params.turnId === "string" ? params.turnId : undefined;
        const matchesActiveTurn =
          this.activeTurnId !== null &&
          (!eventTurnId || !this.serverTurnId || eventTurnId === this.serverTurnId);
        if (matchesActiveTurn) {
          if (totalBreakdown) {
            this.turnLatestTotal = totalBreakdown;
          }
          if (lastBreakdown && (totalKey === null || totalKey !== this.turnPrevTotalKey)) {
            this.turnLastAccum = addCodexBreakdown(this.turnLastAccum, lastBreakdown);
          }
          if (totalKey !== null) {
            this.turnPrevTotalKey = totalKey;
          }
          // Told as each request ends, thoughts and calls included: the app times the model by it.
          const taken = this.turnTokens();
          if (taken) this.currentEmit.output({ tokens: taken.output });
        }
        return;
      }
      case "thread/name/updated": {
        const name = typeof params.threadName === "string" ? params.threadName.trim() : "";
        if (name.length > 0) {
          this.currentEmit.sessionRenamed(name, true);
        }
        return;
      }
      case "error": {
        if (params.willRetry === true) {
          this.currentEmit.notice("codex:retry", "retry", "Codex is retrying the request.");
          return;
        }
        const errorObj = params.error as { message?: string } | undefined;
        if (errorObj?.message) {
          this.currentEmit.notice(`error:${Date.now()}`, "error", errorObj.message);
        }
      }
    }
  }

  private recordCompaction(): void {
    if (this.compactReported) return;
    this.compactReported = true;
    this.currentEmit.compactionRecorded({
      trigger: this.manualCompact ? "manual" : "auto",
      beforeUsed: this.contextUsed,
    });
    this.currentEmit.notice("compact:" + this.activeTurnId, "compaction", "Context compacted.");
    this.currentEmit.activity(null);
  }

  private trackChanges(id: string, changes: unknown): void {
    this.interactions?.trackChanges(id, changes);
    if (!Array.isArray(changes)) return;
    for (const change of changes) {
      const path = nonEmptyCodexString(change?.path);
      if (!path || this.edits.has(path)) continue;
      const before = this.ctx.beforeEdit(path).catch(() => {});
      this.edits.set(path, before);
    }
  }

  private handleItemStarted(item: Record<string, unknown>): void {
    const id = typeof item.id === "string" ? item.id : undefined;
    if (!id) return;
    switch (item.type) {
      case "contextCompaction":
        this.currentEmit.activity("compacting");
        return;
      case "fileChange":
        this.trackChanges(id, item.changes);
        return;
      case "reasoning":
        this.reasoning.set(id, "");
        this.reasoningStartedAt.set(id, Date.now());
        this.currentEmit.thinkingStart(id);
        return;
      case "agentMessage":
        if (asyncQuestions(item).length) return;
        this.textLength.set(id, 0);
        this.currentEmit.assistantStart(id);
        return;
      case "commandExecution":
        this.terminals?.observe(item);
        this.commandStartedAt.set(id, Date.now());
        this.commands.set(id, { ...item });
        this.commandOutput.set(
          id,
          typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "",
        );
        this.emitCommandItem(id, item);
        return;
      case "mcpToolCall": {
        const merged = { ...(this.mcpToolCalls.get(id) ?? {}), ...item };
        this.mcpToolCalls.set(id, merged);
        this.emitMcpToolCallItem(id, merged, false);
        return;
      }
      case "plan": {
        const text = typeof item.text === "string" ? item.text : "";
        this.planText.set(id, text);
        this.currentEmit.plan(id, { path: "", text, status: "drafting" });
      }
    }
  }

  private handleItemUpdated(item: Record<string, unknown>): void {
    const id = typeof item.id === "string" ? item.id : undefined;
    if (!id) return;
    if (item.type === "commandExecution") {
      const update = { ...this.commands.get(id), ...item };
      this.commands.set(id, update);
      this.terminals?.observe(update);
      this.emitCommandItem(id, update);
    }
    if (item.type === "fileChange") this.trackChanges(id, item.changes);
    if (item.type === "mcpToolCall") {
      const merged = { ...(this.mcpToolCalls.get(id) ?? {}), ...item };
      this.mcpToolCalls.set(id, merged);
      this.emitMcpToolCallItem(id, merged, false);
    }
  }

  private handleItemCompleted(item: Record<string, unknown>): void {
    const id = typeof item.id === "string" ? item.id : undefined;
    if (!id) return;
    switch (item.type) {
      case "reasoning": {
        const buffered = this.reasoning.get(id);
        this.reasoning.delete(id);
        const startedAt = this.reasoningStartedAt.get(id);
        this.reasoningStartedAt.delete(id);
        this.reasoningPart.delete(id);
        const summary = Array.isArray(item.summary) ? item.summary.join("\n\n") : "";
        const content = Array.isArray(item.content) ? item.content.join("\n\n") : "";
        const text = buffered && buffered.length > 0 ? buffered : summary || content;
        const seconds = Math.max(
          1,
          Math.round(((startedAt ? Date.now() - startedAt : 0) || 0) / 1000),
        );
        this.currentEmit.thinkingDone(id, text, seconds);
        return;
      }
      case "agentMessage": {
        this.textLength.delete(id);
        const moderationDisplay = asCodexRecord(asCodexRecord(item.moderation)?.display);
        const mode = nonEmptyCodexString(moderationDisplay?.mode);
        if (mode === "hide" || mode === "block") {
          this.currentEmit.itemRemoved(id);
          return;
        }
        const questions = asyncQuestions(item);
        if (questions.length && this.interactions) {
          this.askUser(id, questions);
          return;
        }
        const text = typeof item.text === "string" ? item.text : undefined;
        if (text && text === this.activity.review) {
          this.currentEmit.itemRemoved(id);
          return;
        }
        this.currentEmit.assistantDone(id, text, { at: Date.now() });
        return;
      }
      case "commandExecution": {
        const accumulated = this.commandOutput.get(id);
        const merged: Record<string, unknown> = {
          ...(this.commands.get(id) ?? {}),
          ...item,
          aggregatedOutput:
            typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : (accumulated ?? ""),
        };
        this.terminals?.observe(merged);
        this.emitCommandItem(id, merged);
        this.commandStartedAt.delete(id);
        this.commands.delete(id);
        this.commandOutput.delete(id);
        return;
      }
      case "contextCompaction":
        this.recordCompaction();
        return;
      case "fileChange": {
        if (item.status === "failed" || item.status === "declined") {
          this.currentEmit.notice(id, "warning", "File changes " + item.status + ".");
          return;
        }
        const changes = Array.isArray(item.changes)
          ? (item.changes as CodexFileUpdateChange[])
          : [];
        for (let index = 0; index < changes.length; index++) {
          const change = changes[index];
          if (!change?.path) continue;
          const path = change.path;
          const before = this.edits.get(path) ?? Promise.resolve();
          this.edits.delete(path);
          const hook = before.then(() => this.ctx.afterEdit(path)).catch(() => {});
          this.editHooks.add(hook);
          void hook.finally(() => this.editHooks.delete(hook));
          this.emitFileChange(
            `${id}:${index}`,
            change.path,
            typeof change.diff === "string" ? change.diff : "",
            change.kind?.type,
          );
        }
        return;
      }
      case "mcpToolCall": {
        const merged = { ...(this.mcpToolCalls.get(id) ?? {}), ...item };
        this.emitMcpToolCallItem(id, merged, true);
        this.mcpToolCalls.delete(id);
        return;
      }
      case "plan": {
        const text = typeof item.text === "string" ? item.text : (this.planText.get(id) ?? "");
        this.planText.delete(id);
        this.pendingPlan = text.trim() ? { id, text } : undefined;
        // Wait for turn/completed. A finished item may still be followed
        // by an interrupted turn, which must not offer a runnable plan.
        if (!this.pendingPlan) this.currentEmit.itemRemoved(id);
      }
    }
  }

  private emitCommandItem(id: string, item: Record<string, unknown>): void {
    const actions = Array.isArray(item.commandActions)
      ? (item.commandActions as CodexCommandAction[])
      : [];
    const output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
    const statusRaw = typeof item.status === "string" ? item.status : undefined;
    const done = statusRaw === "completed" || statusRaw === "failed" || statusRaw === "declined";

    if (actions.length > 0 && actions.every((a) => a.type === "read" && a.path)) {
      const filePath = actions[0].path!;
      const { fileName } = splitPath(filePath);
      this.currentEmit.tool(id, {
        kind: "read",
        target: fileName || filePath,
        path: filePath,
        status: !done
          ? "running"
          : statusRaw === "declined"
            ? "denied"
            : item.exitCode === 0
              ? "succeeded"
              : "failed",
      });
      return;
    }

    if (actions.length > 0 && actions.every((a) => a.type === "search" && a.query)) {
      const matches = output
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => line.split(":").slice(0, 2).join(":"));
      this.currentEmit.tool(id, {
        kind: "grep",
        target: actions[0].query!,
        ...(done ? { detail: `${matches.length} results` } : {}),
        results: matches,
        status: !done
          ? "running"
          : statusRaw === "declined"
            ? "denied"
            : item.exitCode === 0
              ? "succeeded"
              : "failed",
      });
      return;
    }

    const status: CommandStatus = !done
      ? "running"
      : item.exitCode === 0 && statusRaw === "completed"
        ? "succeeded"
        : "failed";
    this.currentEmit.terminal(id, {
      command: typeof item.command === "string" ? item.command : "",
      output,
      status,
      ...(this.commandStartedAt.has(id) ? { startedAt: this.commandStartedAt.get(id) } : {}),
    });
  }

  private emitMcpToolCallItem(id: string, item: Record<string, unknown>, completed: boolean): void {
    const server = this.mcpServerName(item.server) ?? "mcp";
    const tool = nonEmptyCodexString(item.tool) ?? "tool";
    const fullName = `mcp__${server}__${tool}`;
    const rawArgs = item.arguments;
    const argRec = asCodexRecord(rawArgs);
    const input =
      argRec && Object.keys(argRec).length > 0
        ? argRec
        : rawArgs !== undefined && rawArgs !== null && !argRec
          ? { value: rawArgs }
          : undefined;
    const statusRaw = nonEmptyCodexString(item.status);
    const errRec = asCodexRecord(item.error);
    const errorMessage =
      typeof item.error === "string"
        ? item.error
        : typeof errRec?.message === "string"
          ? errRec.message
          : undefined;
    const {
      output: resultOutput,
      images,
      isError: resultIsError,
    } = extractCodexMcpContent(item.result);
    const hasError = (item.error !== undefined && item.error !== null) || resultIsError;
    let status: ToolStatus;
    if (statusRaw === "failed" || hasError) {
      status = "failed";
    } else if (statusRaw === "declined") {
      status = "denied";
    } else if (statusRaw === "completed" || completed) {
      status = "succeeded";
    } else {
      status = "running";
    }

    const progressMessage =
      typeof item.progressMessage === "string" ? item.progressMessage : undefined;
    const output =
      errorMessage ?? resultOutput ?? (status === "running" ? progressMessage : undefined);
    const filePath = input
      ? nonEmptyCodexString(input.file_path ?? input.filePath ?? input.path)
      : undefined;

    this.currentEmit.tool(id, {
      kind: "mcp",
      target: fullName,
      tool: fullName,
      callId: id,
      status,
      ...(filePath ? { path: filePath } : {}),
      ...(input ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(images.length > 0 ? { images } : {}),
    });
  }

  private emitFileChange(id: string, filePath: string, diff: string, kind?: string): void {
    const { lines, added, removed } = fileDiff(diff, kind);
    const { fileName, directory } = splitPath(filePath);
    this.currentEmit.diff(id, {
      fileName,
      directory,
      lines,
      added,
      removed,
    });

    let original: FileOriginal;
    let fileKind: FileChangeKind;
    if (kind === "add") {
      original = { type: "text", text: null };
      fileKind = "added";
    } else if (kind === "delete") {
      original = { type: "text", text: diff };
      fileKind = "deleted";
    } else {
      original = { type: "patch", diff };
      fileKind = "modified";
    }

    this.currentEmit.fileEdited(
      { path: filePath, added, removed, kind: fileKind },
      {
        ...(this.activeTurnId ? { turnId: this.activeTurnId } : {}),
        original,
      },
    );
  }

  private flushSubTurnItems(interrupted: boolean): void {
    this.edits.clear();
    this.activity.endTurn(interrupted);
    if (this.threadId) void this.terminals?.refresh();
    if (this.manualCompact && !this.compactReported) this.currentEmit.activity(null);

    for (const id of [...this.reasoning.keys()]) {
      this.handleItemCompleted({ type: "reasoning", id });
    }
    for (const id of [...this.textLength.keys()]) {
      this.textLength.delete(id);
      this.currentEmit.itemCompleted(id);
    }
    for (const item of [...this.commands.values()]) {
      // Left running as the turn ends, it goes on among the background terminals.
      const goesOn = !interrupted && typeof item.processId === "string";
      const end = goesOn ? { status: "completed", exitCode: 0 } : { status: "failed" };
      this.handleItemCompleted({ ...item, ...end });
    }
    for (const item of [...this.mcpToolCalls.values()]) {
      this.handleItemCompleted({ ...item, status: "failed" });
    }
    if (interrupted) {
      // An interrupted draft must never be promoted to a runnable plan.
      for (const id of this.planText.keys()) this.currentEmit.itemRemoved(id);
      this.planText.clear();
      if (this.pendingPlan) {
        const { id, text } = this.pendingPlan;
        this.currentEmit.plan(id, { path: "", text, status: "sentBack" });
        this.pendingPlan = undefined;
      }
    } else {
      for (const id of [...this.planText.keys()]) {
        this.handleItemCompleted({ type: "plan", id });
      }
      if (this.pendingPlan) {
        const { id, text } = this.pendingPlan;
        this.currentEmit.plan(id, { path: "", text, status: "awaiting" });
        // Older shared-chat adapters render only assistant text.
        if (this.ctx.switches?.planCards !== true) {
          this.currentEmit.assistantDone(id + ":body", text, { at: Date.now() });
        }
      }
    }
  }

  private recordFinishedServerTurn(serverId = this.serverTurnId): void {
    if (!serverId) return;
    if (this.serverTurnId === serverId) this.serverTurnId = null;
    this.finishedIds.add(serverId);
    if (this.finishedIds.size > 128) {
      this.finishedIds.delete(this.finishedIds.values().next().value!);
    }
  }

  private completeSubTurn(interrupted: boolean): void {
    this.begunAtEnd = this.turnsBegun;
    this.recordFinishedServerTurn();
    this.flushSubTurnItems(interrupted);
    this.interactions?.clear(!interrupted);
    const resolve = this.subTurnResolver;
    this.subTurnResolver = null;
    resolve?.(interrupted);
  }

  private endTurn(turnId: string, interrupted: boolean): void {
    if (this.activeTurnId !== turnId) return;
    this.recordFinishedServerTurn();
    this.activeTurnId = null;
    this.flushSubTurnItems(interrupted);
    // Stopped before the second look, or that could not begin: Codex's word stands.
    if (this.goalClaim) this.goalChanged(this.goalClaim);
    this.interactions?.clear();
    if (interrupted) {
      for (const request of this.asked) void request.then((pending) => pending?.finish(false));
    }
    this.asked.clear();

    const usage = this.consumeTurnUsage();
    const finishedAt = Date.now();
    this.currentEmit.turnEnded(turnId, {
      interrupted,
      ...(this.turnStartedAt !== null ? { workedMs: finishedAt - this.turnStartedAt } : {}),
      ...(usage ? { usage } : {}),
      finishedAt,
    });
    this.turnStartedAt = null;

    const resolve = this.subTurnResolver;
    this.subTurnResolver = null;
    resolve?.(interrupted);
  }

  /** What the turn under way has taken so far. */
  private turnTokens(): CodexTokenBreakdown | null {
    const { turnBaselineTotal: baseline, turnLatestTotal: latest } = this;
    return (latest && baseline && diffCodexBreakdown(latest, baseline)) || this.turnLastAccum;
  }

  private consumeTurnUsage(): TurnUsage | undefined {
    const delta = this.turnTokens();
    this.turnBaselineTotal = null;
    this.turnLatestTotal = null;
    this.turnLastAccum = null;
    this.turnPrevTotalKey = null;

    if (
      !delta ||
      (delta.input === 0 &&
        delta.cachedInput === 0 &&
        delta.output === 0 &&
        delta.reasoningOutput === 0)
    ) {
      return undefined;
    }

    const usage: TurnUsage = {
      inputTokens: Math.max(0, delta.input - delta.cachedInput),
      outputTokens: delta.output,
    };
    if (delta.hasCached) usage.cacheReadTokens = delta.cachedInput;
    if (delta.hasReasoning) usage.reasoningTokens = delta.reasoningOutput;
    const model = this.selectedModel.trim();
    if (model && model !== "<synthetic>" && model !== "default") {
      usage.model = model;
    }
    return usage;
  }
}

export interface CodexSessionTimings {
  /** Grace window (ms) for `turn/interrupt` before recycling a hung app-server. */
  cancelGraceMs?: number;
}

export const DEFAULT_CODEX_SESSION_TIMINGS: Required<CodexSessionTimings> = Object.freeze({
  cancelGraceMs: 8_000,
});

let activeCodexSessionTimings: Required<CodexSessionTimings> = {
  ...DEFAULT_CODEX_SESSION_TIMINGS,
};

/** Test hook to override Codex cancel grace timings. */
export function setCodexSessionTimingsForTest(overrides?: CodexSessionTimings): void {
  activeCodexSessionTimings = overrides
    ? { ...DEFAULT_CODEX_SESSION_TIMINGS, ...overrides }
    : { ...DEFAULT_CODEX_SESSION_TIMINGS };
}

export default defineKernel({
  capabilities: [...CODEX_CAPABILITIES],
  checkHealth: checkCodexHealth,
  ...codexStatusHooks,
  // No `accounts`: the host asks for them as the first session starts, and
  // accounts.ts then moves the user off ~/.codex to a copy of its login and
  // config.toml, away from their threads.
  getModels,
  auxiliaryPrompt,
  restoreSwarm,
  readSwarmTranscript,
  catalog: {
    async delete(id: string, ctx: KernelHostContext): Promise<void> {
      // Kept apart, one of the Codex app's is not to go there for being removed here.
      const codexHome = threadsHome(ctx) ?? threadsHome(ctx, id);
      const client = await openCodex(ctx, undefined, { codexHome });
      try {
        await client.request("thread/archive", { threadId: id });
      } finally {
        await client.close();
      }
    },
    async projects(ctx: KernelHostContext): Promise<ProjectRecord[]> {
      const sessions = await listCodexThreads(ctx);
      const grouped = new Map<string, SessionRecord[]>();
      for (const session of sessions) {
        const list = grouped.get(session.cwd);
        if (list) list.push(session);
        else grouped.set(session.cwd, [session]);
      }
      return [...grouped.entries()].map(([path, list]) => ({
        path,
        sessions: list,
      }));
    },
    async sessionsIn(cwd: string, ctx: KernelHostContext): Promise<SessionRecord[]> {
      return listCodexThreads(ctx, cwd);
    },
  },
  createSession(ctx: KernelSessionContext): KernelSession {
    return new CodexSession(ctx);
  },
});
