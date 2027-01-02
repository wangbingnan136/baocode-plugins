import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { findExecutable, type KernelHostContext } from "@baocode/kernel-sdk";

export type AgyBinarySource =
  | "custom"
  | "system"
  | "managed-antigravity"
  | "none";

export interface ResolvedAgyBinary {
  path: string | null;
  source: AgyBinarySource;
}

export interface AgyVersionProbeResult {
  version: string | null;
  error?: string;
}

export interface AgySupportedModel {
  id: string;
  label: string;
  efforts: string[];
}

export type AgyModelsMap = Map<string, AgySupportedModel>;

function isExecutableFile(filePath: string, isWindows: boolean): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (isWindows) return true;
    return (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function isWindowsPlatform(platform: string | undefined): boolean {
  return platform === "windows" || platform === "win32";
}

export function toNodePlatform(platform: string | undefined): NodeJS.Platform {
  if (platform === "windows" || platform === "win32") return "win32";
  if (platform === "macos" || platform === "darwin") return "darwin";
  return "linux";
}

export function expandTilde(rawPath: string, homeDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

export function resolveUserHome(ctx: KernelHostContext): string {
  const isWin = isWindowsPlatform(ctx.platform);
  const envHome = isWin
    ? (ctx.env.USERPROFILE ?? ctx.env.HOME)
    : ctx.env.HOME;
  return (envHome && envHome.trim()) || homedir();
}

function findManagedAntigravityBinary(ctx: KernelHostContext): string | null {
  const dataDir = ctx.dataDir?.trim();
  if (!dataDir) return null;
  const isWin = isWindowsPlatform(ctx.platform);
  const exeName = isWin ? "antigravity.exe" : "antigravity";
  const binDir = path.join(dataDir, "antigravity", "bin");
  const currentFile = path.join(binDir, "current");
  try {
    if (existsSync(currentFile)) {
      const version = readFileSync(currentFile, "utf8").trim();
      if (
        version &&
        !version.includes("/") &&
        !version.includes("\\") &&
        !version.includes("..")
      ) {
        const candidate = path.join(binDir, version, exeName);
        if (isExecutableFile(candidate, isWin)) return candidate;
      }
    }
  } catch {
    // Best-effort fallback to managed Antigravity CLI.
  }
  return null;
}

/**
 * Resolves the user's agy CLI executable in priority order:
 * 1. Explicit `config.binaryPath` (never silently falls back to system `agy`)
 * 2. System `agy` / `antigravity` in `~/.local/bin`, PATH, or Homebrew dirs
 * 3. DioCode's managed Antigravity plugin binary as a fallback
 */
export function resolveAgyBinary(ctx: KernelHostContext): ResolvedAgyBinary {
  const isWin = isWindowsPlatform(ctx.platform);
  const nodePlatform = toNodePlatform(ctx.platform);
  const home = resolveUserHome(ctx);
  const configuredRaw =
    typeof ctx.config.binaryPath === "string"
      ? ctx.config.binaryPath.trim()
      : "";

  if (configuredRaw) {
    const expanded = expandTilde(configuredRaw, home);
    // Pass `expanded` as the binary name too so an invalid bare command name
    // does not silently fall back to a system `agy` binary.
    const found = findExecutable(expanded, {
      configuredPath: expanded,
      env: ctx.env,
      platform: nodePlatform,
      homeDir: home,
    });
    return { path: found, source: found ? "custom" : "none" };
  }

  const extraDirs = isWin
    ? [path.join(home, ".local", "bin")]
    : [
        path.join(home, ".local", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
      ];

  const systemFound = findExecutable("agy", {
    alternates: ["antigravity"],
    env: ctx.env,
    extraDirs,
    platform: nodePlatform,
    homeDir: home,
  });
  if (systemFound) {
    return { path: systemFound, source: "system" };
  }

  const managed = findManagedAntigravityBinary(ctx);
  if (managed) {
    return { path: managed, source: "managed-antigravity" };
  }

  return { path: null, source: "none" };
}

/**
 * Creates/updates an isolated `--gemini-dir` under `ctx.pluginDataDir` with
 * `modelProvider: "gemini"` so agy talks to AIStudio2API without modifying
 * the user's `~/.gemini` or DioCode's own Antigravity plugin state.
 */
export function studioHome(pluginDataDir: string, remoteOnly = false): string {
  if (!pluginDataDir?.trim() || !path.isAbsolute(pluginDataDir)) {
    throw new Error("AI Studio plugin data directory is unavailable.");
  }
  return path.join(pluginDataDir, remoteOnly ? "agy-remote" : "agy-gemini");
}

export function ensureIsolatedGeminiDir(pluginDataDir: string, remoteOnly = false): string {
  const geminiDir = studioHome(pluginDataDir, remoteOnly);
  const cliDir = path.join(geminiDir, "antigravity-cli");
  mkdirSync(cliDir, { recursive: true, mode: 0o700 });
  const settingsPath = path.join(cliDir, "settings.json");

  let current: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      current = parsed;
    } catch {
      throw new Error("Cannot read agy settings, leaving the original file unchanged: " + settingsPath);
    }
  }

  const next = { ...current, modelProvider: "gemini" } as Record<string, unknown>;
  if (remoteOnly) {
    // agy can read local files without asking ACP. Only the remote MCP may access the workspace.
    const deny = ["read_file(*)", "write_file(*)", "command(*)"];
    const {permissions} = current;
    if (permissions != null && (typeof permissions !== "object" || Array.isArray(permissions))) throw new Error("Invalid agy permissions.");
    const rules = (permissions ?? {}) as Record<string, unknown>;
    if (rules.deny != null && !Array.isArray(rules.deny)) throw new Error("Invalid agy deny list.");
    next.permissions = {...rules, deny: [...new Set([...(rules.deny ?? []), ...deny])]};
  }
  if (JSON.stringify(current) !== JSON.stringify(next)) {
    const tmp = settingsPath + ".tmp." + crypto.randomUUID();
    try {
      writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(tmp, settingsPath);
    } finally {
      rmSync(tmp, {force: true});
    }
  }
  return geminiDir;
}

async function execWithTreeTimeout(
  argv: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}> {
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") cleanEnv[k] = v;
  }
  // The updater otherwise survives the probe and recreates its deleted temporary home.
  cleanEnv.AGY_CLI_DISABLE_AUTO_UPDATE = "true";

  const detached = process.platform !== "win32";
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: cleanEnv,
      ...(detached ? { detached: true } : {}),
    });
  } catch (err) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      spawnError: err instanceof Error ? err.message : String(err),
    };
  }

  let timedOut = false;
  const killTree = () => {
    try {
      if (detached && proc.pid) {
        process.kill(-proc.pid, "SIGKILL");
      } else {
        proc.kill("SIGKILL");
      }
    } catch {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    killTree();
  }, timeoutMs);
  timer.unref?.();

  const readWithCap = async (
    stream: ReadableStream<Uint8Array> | null,
    capMs: number,
    maxBytes = 64_000,
  ): Promise<string> => {
    if (!stream) return "";
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let out = "";
    let drainTimedOut = false;
    const drainTimer = setTimeout(() => {
      drainTimedOut = true;
      killTree();
      void reader.cancel().catch(() => {});
    }, capMs);
    drainTimer.unref?.();
    try {
      while (!drainTimedOut) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) out += decoder.decode(value, { stream: true });
        if (out.length > maxBytes) break;
      }
    } catch {
      // Cancelled or closed.
    } finally {
      clearTimeout(drainTimer);
      reader.releaseLock();
    }
    if (drainTimedOut) timedOut = true;
    return out;
  };

  try {
    const exitCode = await proc.exited;
    clearTimeout(timer);
    if (timedOut) {
      return { exitCode, stdout: "", stderr: "", timedOut: true };
    }
    const drainCap = Math.min(timeoutMs, 1_500);
    const [stdout, stderr] = await Promise.all([
      readWithCap(proc.stdout as ReadableStream<Uint8Array> | null, drainCap),
      readWithCap(proc.stderr as ReadableStream<Uint8Array> | null, drainCap),
    ]);
    return { exitCode, stdout, stderr, timedOut };
  } catch (err) {
    clearTimeout(timer);
    killTree();
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut,
      spawnError: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Runs `<executable> --version` with a strict timeout and process-group reaping
 * so hung children cannot block plugin health checks.
 */
export async function probeAgyVersion(
  executable: string,
  env: Record<string, string | undefined>,
  timeoutMs = 5_000,
): Promise<AgyVersionProbeResult> {
  const res = await execWithTreeTimeout([executable, "--version"], env, timeoutMs);
  if (res.spawnError) {
    return { version: null, error: res.spawnError };
  }
  if (res.timedOut) {
    return { version: null, error: "Version check timed out." };
  }
  const firstStdoutLine = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const firstStderrLine = res.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);

  if (res.exitCode !== 0) {
    return {
      version: null,
      error:
        firstStderrLine ||
        firstStdoutLine ||
        `agy --version exited with code ${res.exitCode}.`,
    };
  }
  return { version: firstStdoutLine ?? firstStderrLine ?? null };
}

const EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh)$/i;
const EFFORT_LABEL_SUFFIX_RE = /\s*\((?:Minimal|Low|Medium|High|XHigh|Extra(?:\s+High)?)\)\s*$/i;
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh"];

export function parseAgyModelsOutput(stdout: string): AgyModelsMap {
  const map: AgyModelsMap = new Map();
  const effortsMap = new Map<string, Set<string>>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\t+/);
    const fullId = parts[0]?.trim();
    if (!fullId || /\s/.test(fullId)) continue;
    const rawLabel = parts[1]?.trim() || fullId;

    const match = EFFORT_SUFFIX_RE.exec(fullId);
    const baseId = match ? match[1] : fullId;
    const effort = match ? match[2].toLowerCase() : null;
    const baseLabel = rawLabel.replace(EFFORT_LABEL_SUFFIX_RE, "").trim() || baseId;

    if (!map.has(baseId)) {
      map.set(baseId, { id: baseId, label: baseLabel, efforts: [] });
      effortsMap.set(baseId, new Set());
    }
    if (effort) {
      effortsMap.get(baseId)!.add(effort);
    }
  }

  for (const [baseId, entry] of map.entries()) {
    const set = effortsMap.get(baseId)!;
    entry.efforts = EFFORT_ORDER.filter((e) => set.has(e));
  }
  return map;
}

/**
 * Probes `<executable> models` in a throwaway isolated HOME configured with
 * `modelProvider: "gemini"` to discover the exact base models and effort levels
 * accepted by the user's agy CLI in Gemini provider mode.
 */
export async function probeAgyModels(opts: {
  executable: string;
  apiKey: string;
  apiBaseUrl: string;
  env: Record<string, string | undefined>;
  timeoutMs?: number;
}): Promise<AgyModelsMap | null> {
  const tempHome = mkdtempSync(path.join(tmpdir(), "diocode-ai-studio-models-"));
  try {
    const cliDir = path.join(tempHome, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(cliDir, "settings.json"),
      JSON.stringify({ modelProvider: "gemini" }) + "\n",
      { encoding: "utf8", mode: 0o600 },
    );

    const res = await execWithTreeTimeout(
      [opts.executable, "models"],
      {
        ...opts.env,
        HOME: tempHome,
        USERPROFILE: tempHome,
        GEMINI_API_KEY: opts.apiKey,
        GOOGLE_GEMINI_BASE_URL: opts.apiBaseUrl,
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      },
      opts.timeoutMs ?? 15_000,
    );
    if (res.spawnError || res.timedOut || res.exitCode !== 0) {
      return null;
    }
    const parsed = parseAgyModelsOutput(res.stdout);
    return parsed.size > 0 ? parsed : null;
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
}
