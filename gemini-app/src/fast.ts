import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface FastOptions {
  beforeEdit?: (path: string) => Promise<void>;
  afterEdit?: (path: string) => Promise<void>;
  root: string;
  /** 独立受信安装的 mcp-server.mjs 绝对路径（不可为符号链接）。 */
  server: string;
  signal: AbortSignal;
  /** 每次执行写操作或命令前调用；返回 true 仅授权 detail 描述的这一次操作。 */
  approve: (title: string, detail: string) => Promise<boolean>;
  /** 可选：只读 MCP 调用超时上限（毫秒），默认 60000。 */
  callTimeoutMs?: number;
  /** 可选：单次人工审批最长等待毫秒数，默认 300000（5 分钟）；超时按未批准处理。 */
  approveTimeoutMs?: number;
}

export type FastErrorCode =
  | "INVALID_ARGUMENT"
  | "OUT_OF_ROOT"
  | "DENIED"
  | "ABORTED"
  | "TIMEOUT"
  | "CHECKS_FAILED"
  | "PARTIAL_OR_FAILED"
  | "CONFLICT"
  | "PROTOCOL";

type JsonObject = Record<string, unknown>;
type CallResult = { text: string; isError: boolean };

const TOOLS = ["batch_search", "quick_outline", "read_slices", "run_checks", "apply_edits"] as const;
type ToolName = (typeof TOOLS)[number];
const READ_TOOLS = new Set<ToolName>(["batch_search", "quick_outline", "read_slices"]);
const PROTOCOL_VERSION = "2024-11-05";
const MAX_MCP_FRAME = 64 * 1024 * 1024;

const READONLY_GIT = new Set([
  "status", "diff", "log", "show", "branch", "rev-parse", "ls-files", "ls-tree", "blame",
  "shortlog", "describe", "tag", "remote", "grep", "rev-list", "cat-file",
]);
const GIT_FLAGS_BANNED = new Set([
  "-c", "--config", "--config-env", "--exec-path", "--ext-diff", "--textconv",
  "--output", "--exec", "--upload-pack", "--git-dir", "--work-tree", "--namespace", "--paginate",
  "--no-index", "--open-files-in-pager", "--exec-path", "--literal-pathspecs",
]);
const GIT_BRANCH_WRITE = new Set([
  "-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy", "--edit-description", "--set-upstream-to", "--unset-upstream",
]);
const GIT_TAG_WRITE = new Set(["-a", "-s", "-u", "-m", "-F", "-d", "--annotate", "--sign", "--local-user", "--message", "--file", "--delete"]);
const GIT_REMOTE_READONLY = new Set(["-v", "--verbose", "get-url", "show"]);

class FastFailure extends Error {
  readonly code: FastErrorCode;
  constructor(message: string, code: FastErrorCode = "PARTIAL_OR_FAILED") {
    super(message);
    this.name = "FastFailure";
    this.code = code;
  }
}

function fail(message: string, code: FastErrorCode = "INVALID_ARGUMENT"): never {
  throw new FastFailure(message, code);
}

function throwIfAborted(signal: AbortSignal) {
  if (signal.aborted) fail("操作已取消（cancelled / abort）。已终止相关进程，未完成的操作不视为成功。", "ABORTED");
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectObject(value: unknown, label: string): JsonObject {
  if (!isRecord(value)) fail(`参数错误：${label} 必须是 JSON 对象（不接受数组、字符串或自然语言文本指令）。`);
  return value;
}

function checkKeys(obj: JsonObject, allowed: readonly string[], label: string) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`参数错误：${label} 包含未知字段 "${key}"（只接受工具 schema 声明的字段，防误执行）。`);
  }
}

function optionalString(obj: JsonObject, key: string, label: string): string | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") fail(`参数错误：${label}.${key} 必须是字符串。`);
  if (value.includes("\0")) fail(`参数错误：${label}.${key} 包含非法 NUL 字符。`);
  return value;
}

function requiredString(obj: JsonObject, key: string, label: string): string {
  const value = optionalString(obj, key, label);
  if (value === undefined || !value.trim()) fail(`参数错误：${label}.${key} 必须是非空字符串。`);
  return value;
}

function optionalBool(obj: JsonObject, key: string, label: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") fail(`参数错误：${label}.${key} 必须是布尔值。`);
  return value;
}

function optionalInt(obj: JsonObject, key: string, min: number, max: number, label: string): number | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    fail(`参数错误：${label}.${key} 必须是 ${min}..${max} 之间的整数。`);
  }
  return value;
}

function stringList(value: unknown, label: string, min: number, max: number): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    fail(`参数错误：${label} 必须是包含 ${min}..${max} 项的字符串数组。`);
  }
  return value.map((item, index) => {
    if (typeof item !== "string" || !item.trim() || item.includes("\0")) {
      fail(`参数错误：${label}[${index}] 必须是非空字符串。`);
    }
    return item;
  });
}

function within(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
  return value;
}

/** Resolves real paths (following symlinks) and rejects dangling links or loops even for non-existent targets. */
function resolvePhysical(path: string): { real: string; missing: boolean } {
  const abs = resolve(path);
  try {
    return { real: realpathSync(abs), missing: false };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") fail(`路径包含循环符号链接（symlink loop）：${abs}`);
    if (code !== "ENOENT" && code !== "ENOTDIR") fail(`无法解析路径 "${abs}"：${code ?? String(error)}`);
  }
  const missingParts: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const lst = lstatSync(cur);
      if (lst.isSymbolicLink()) fail(`路径 "${cur}" 是悬空或不可解析的符号链接（dangling symlink），拒绝操作。`);
      return { real: resolve(realpathSync(cur), ...missingParts), missing: true };
    } catch (error) {
      if (error instanceof FastFailure) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") fail(`无法检查路径 "${cur}"：${code ?? "error"}`);
      const parent = dirname(cur);
      if (parent === cur) return { real: abs, missing: true };
      missingParts.unshift(basename(cur));
      cur = parent;
    }
  }
}

function assertInside(rootReal: string, target: string, label: string, kind: "read" | "write" | "cwd") {
  if (!within(rootReal, target)) {
    fail(`路径越界（拒绝）：${label} "${target}" 不在授权工作目录 root "${rootReal}" 内。`, "OUT_OF_ROOT");
  }
  const segs = relative(rootReal, target).split(sep).filter(Boolean);
  if (kind !== "cwd" && segs.some((part) => part.toLowerCase() === ".git")) {
    fail(`拒绝访问或修改 Git 元数据目录 .git：${label}`);
  }
}

function rejectSensitivePath(abs: string, label: string) {
  for (const part of abs.split(sep).filter(Boolean)) {
    if (
      /^(?:id_rsa|id_ed25519|id_ecdsa|credentials|\.env(?:\..*)?)$/i.test(part) ||
      /\.(?:pem|key|p12|pfx|kdbx)$/i.test(part)
    ) {
      fail(`出于凭据/密钥保护，拒绝访问敏感文件：${label} (${part})`);
    }
  }
}

/** Resolves a caller-supplied path against baseDir, enforcing root containment and symlink rules. */
function resolveCallerPath(
  raw: string,
  baseDir: string,
  rootReal: string,
  label: string,
  kind: "read" | "write" | "cwd",
  mustExist: boolean,
): string {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) fail(`参数错误：${label} 路径无效。`);
  const trimmed = raw.trim();
  if (/^file:/i.test(trimmed)) {
    try {
      return resolveCallerPath(fileURLToPath(trimmed), baseDir, rootReal, label, kind, mustExist);
    } catch (error) {
      if (error instanceof FastFailure) throw error;
      fail(`参数错误：${label} 不是合法的 file:// URL。`);
    }
  }
  if (kind === "write") {
    const lexical = resolve(baseDir, expandHome(trimmed));
    assertInside(rootReal, lexical, label, "write");
    // Reject symlinks in the target or any parent component, plus dangling links and hard links.
    let cur = lexical;
    while (within(rootReal, cur) && cur !== rootReal) {
      const lst = lstatSync(cur, { throwIfNoEntry: false });
      if (lst) {
        if (lst.isSymbolicLink()) fail(`拒绝写入符号链接（symlink）：${label} "${cur}"，请改用真实目标文件相对路径。`);
        try {
          realpathSync(cur);
        } catch {
          fail(`写入路径含有不可解析组件：${cur}`);
        }
      }
      cur = dirname(cur);
    }
  }
  const target = resolvePhysical(resolve(baseDir, expandHome(trimmed)));
  if (mustExist && target.missing) fail(`路径不存在：${label} "${trimmed}"`);
  assertInside(rootReal, target.real, label, kind);
  const st = statSync(target.real, { throwIfNoEntry: false });
  if (st && kind === "cwd" && !st.isDirectory()) fail(`参数错误：${label} 必须是目录：${target.real}`);
  if (st && kind === "write") {
    if (!st.isFile()) fail(`拒绝写入非普通文件：${label} (${target.real})`);
    if (st.nlink !== 1) fail(`拒绝写入具有多个硬链接（nlink=${st.nlink}）的文件，避免越界修改：${label}`);
  }
  return target.real;
}

function tokenizeGit(input: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let escape = false;
  for (const ch of input.trim()) {
    if (escape) { cur += ch; escape = false; continue; }
    if (ch === "\\" && quote !== "'") { escape = true; continue; }
    if (quote) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (/\s/.test(ch)) { if (cur) { tokens.push(cur); cur = ""; } continue; }
    cur += ch;
  }
  if (quote || escape) fail(`git 查询引号/转义不完整："${input}"`);
  if (cur) tokens.push(cur);
  return tokens;
}

function validateGitQuery(pattern: string, cwd: string, rootReal: string) {
  if (/[;<>`]|\$\(/.test(pattern)) {
    fail(`git 只读查询禁止包含 shell 控制符（; < > \` $()）："${pattern}"`);
  }
  const tokens = tokenizeGit(pattern);
  const args = tokens[0] === "git" ? tokens.slice(1) : tokens;
  if (!args.length || !READONLY_GIT.has(args[0]!)) {
    fail(`batch_search 的 git 查询仅允许只读子命令（status, diff, log, show, grep, ls-files 等），收到："${pattern}"`);
  }
  const sub = args[0]!;
  const rest = args.slice(1);
  let afterDashDash = false;
  if (sub === "remote") {
    if (rest.length === 0) return;
    if (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--verbose")) return;
    if (rest[0] === "get-url" || (rest[0] === "show" && rest.includes("-n") && !rest.some((t) => !GIT_REMOTE_READONLY.has(t) && t !== "-n" && t.startsWith("-")))) {
      // fall through to common token checks below
    } else {
      fail(`git remote 查询仅允许只读形式（remote、remote -v、remote get-url、remote show -n），收到："${pattern}"`);
    }
  }
  if (sub === "branch" || sub === "tag") {
    for (const arg of rest) {
      const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if (flag.startsWith("-") && (sub === "branch" ? GIT_BRANCH_WRITE.has(flag) : GIT_TAG_WRITE.has(flag))) {
        fail(`git ${sub} 禁止修改仓库的写参数 "${arg}"。`);
      }
    }
  }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") { afterDashDash = true; continue; }
    if (arg === "&&" || arg === "||" || arg === "|" || arg === "--" + "no-index") {
      fail(`git 只读查询禁止管道或危险参数 "${arg}"。`);
    }
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (
      GIT_FLAGS_BANNED.has(flag) ||
      (arg.startsWith("-c") && arg.length > 2) ||
      (arg.startsWith("--config") || arg.startsWith("--exec") || arg.startsWith("--output") || arg.startsWith("--upload-pack")) ||
      (arg.startsWith("-O") && arg.length >= 2) ||
      arg.startsWith("--open-files-in-pager") ||
      (sub === "cat-file" && arg.startsWith("--batch"))
    ) {
      fail(`git 只读查询禁止危险或越界参数 "${arg}"（禁止 --no-index 读取仓库外文件、-c/--output/--exec/分页器覆盖等）。`);
    }
    // Positional path arguments must stay inside rootReal (or be pure git refs without path traversal).
    if (!arg.startsWith("-")) {
      if (afterDashDash) {
        assertGitPathInside(arg, cwd, rootReal);
      } else if (sub === "blame" || sub === "ls-files" || sub === "diff" || sub === "grep") {
        // These subcommands treat non-option args as paths or revs; check filesystem-looking ones.
        if (arg.startsWith("/") || arg.startsWith("~") || arg.includes("/") && arg.split("/").includes("..")) {
          assertGitPathInside(arg, cwd, rootReal);
        }
      } else if (sub === "show" || sub === "rev-parse") {
        const colon = arg.indexOf(":");
        if (colon > 0 && arg.slice(colon + 1).startsWith("/")) {
          fail(`git 查询禁止读取仓库根之外的绝对路径对象："${arg}"`);
        }
        if (arg.startsWith("/")) assertGitPathInside(arg, cwd, rootReal);
      }
    }
  }
}

function assertGitPathInside(pathToken: string, cwd: string, rootReal: string) {
  const raw = pathToken.trim();
  if (!raw) return;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) fail(`git 查询路径不能指向用户主目录（越界）：${raw}`);
  const lexical = resolve(cwd, expandHome(raw));
  if (!within(rootReal, lexical)) {
    fail(`git 查询路径越界（拒绝）："${raw}" 不在 root "${rootReal}" 内。`);
  }
}

function slicePathFromSpec(item: unknown, kind: "outlines" | "slices" | "lineRanges" | "symbols", index: number): string {
  const label = `${kind}[${index}]`;
  if (kind === "slices") {
    if (typeof item === "string") {
      const m = /^(.+):(\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*)$/.exec(item.trim());
      if (!m || !m[1]!.trim()) fail(`参数错误：${label} 必须使用 'path:start-end' 格式，收到 ${JSON.stringify(item)}。`);
      return m[1]!.trim();
    }
    const obj = expectObject(item, label);
    checkKeys(obj, ["path", "ranges"], label);
    if (!Array.isArray(obj.ranges) || !obj.ranges.length) fail(`参数错误：${label}.ranges 必须是非空数组。`);
    for (const r of obj.ranges) {
      if (!Array.isArray(r) || r.length !== 2 || !r.every((n) => Number.isInteger(n) && n >= 1)) {
        fail(`参数错误：${label}.ranges 的每项必须是 [起始行, 结束行]（>=1 的整数对）。`);
      }
    }
    return requiredString(obj, "path", label);
  }
  if (typeof item !== "string") fail(`参数错误：${label} 必须是字符串。`);
  const text = item.trim();
  if (kind === "lineRanges") {
    const m = /^(.+):(\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*)$/.exec(text);
    if (!m || !m[1]!.trim()) fail(`参数错误：${label} 必须使用 'path:start-end' 格式，收到 ${JSON.stringify(text)}。`);
    return m[1]!.trim();
  }
  if (kind === "symbols") {
    const at = text.indexOf("::") > 0 ? text.indexOf("::") : text.lastIndexOf("#");
    if (at <= 0) fail(`参数错误：${label} 必须使用 'path::sym1,sym2' 或 'path#sym' 格式。`);
    return text.slice(0, at).trim();
  }
  return text;
}

interface Prepared {
  args: JsonObject;
  cwd: string;
  rootReal: string;
}

function validateAndPrepare(tool: ToolName, rawArgs: unknown, rootInput: string): Prepared {
  const obj = expectObject(rawArgs, `${tool} 的 args`);
  if (typeof rootInput !== "string" || !isAbsolute(rootInput)) fail(`root 必须是已存在目录的绝对路径，收到：${String(rootInput)}`);
  const rootInfo = resolvePhysical(rootInput);
  const rootStat = statSync(rootInfo.real, { throwIfNoEntry: false });
  if (rootInfo.missing || !rootStat?.isDirectory()) fail(`root 目录不存在或不是目录：${rootInput}`);
  const rootReal = rootInfo.real;

  const cwd = obj.cwd === undefined || obj.cwd === null || obj.cwd === ""
    ? rootReal
    : resolveCallerPath(requiredString(obj, "cwd", tool), rootReal, rootReal, `${tool}.cwd`, "cwd", true);

  switch (tool) {
    case "batch_search": {
      checkKeys(obj, ["cwd", "queries", "maxChars"], tool);
      if (!Array.isArray(obj.queries) || !obj.queries.length || obj.queries.length > 20) {
        fail("参数错误：batch_search.queries 必须是 1..20 项的数组。");
      }
      optionalInt(obj, "maxChars", 500, 8800, tool);
      const queries = obj.queries.map((raw, i) => {
        const q = { ...expectObject(raw, `queries[${i}]`) };
        checkKeys(q, ["type", "pattern", "path", "cwd", "glob", "multiline", "outputMode", "fileType", "sortBy", "caseSensitive", "contextLines", "maxResults", "enclosing"], `queries[${i}]`);
        const type = requiredString(q, "type", `queries[${i}]`);
        if (!["text", "regex", "glob", "fuzzy", "git", "symbol", "related"].includes(type)) {
          fail(`参数错误：queries[${i}].type 不受支持：${type}`);
        }
        const pattern = requiredString(q, "pattern", `queries[${i}]`);
        if (q.path !== undefined && q.cwd !== undefined && q.path !== q.cwd) {
          fail(`参数错误：queries[${i}] 同时给出冲突的 path 和 cwd。`);
        }
        const scope = q.path ?? q.cwd;
        const resolvedScope = scope !== undefined
          ? resolveCallerPath(requiredString(q, q.path !== undefined ? "path" : "cwd", `queries[${i}]`), cwd, rootReal, `queries[${i}] 范围`, type === "git" ? "cwd" : "read", true)
          : cwd;
        if (type !== "git") rejectSensitivePath(resolvedScope, `queries[${i}]`);
        q.path = resolvedScope;
        delete q.cwd;
        if (type === "git") {
          const scopeStat = statSync(resolvedScope, { throwIfNoEntry: false });
          const gitCwd = scopeStat?.isFile() ? dirname(resolvedScope) : resolvedScope;
          validateGitQuery(pattern, gitCwd, rootReal);
        }
        if (type === "glob" && typeof q.glob === "string") {
          if (/^(?:\/|[A-Za-z]:[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(q.glob)) {
            fail(`参数错误：queries[${i}].glob 不能指向工作目录之外的绝对路径或 .. 路径。`);
          }
        }
        if (q.glob !== undefined && typeof q.glob !== "string") fail(`参数错误：queries[${i}].glob 必须是字符串。`);
        if (q.fileType !== undefined && typeof q.fileType !== "string") fail(`参数错误：queries[${i}].fileType 必须是字符串。`);
        if (q.sortBy !== undefined && !["path", "mtime"].includes(String(q.sortBy))) fail(`参数错误：queries[${i}].sortBy 只能是 path 或 mtime。`);
        if (q.outputMode !== undefined && !["content", "files_with_matches", "count"].includes(String(q.outputMode))) {
          fail(`参数错误：queries[${i}].outputMode 只能是 content、files_with_matches 或 count。`);
        }
        optionalBool(q, "multiline", `queries[${i}]`);
        optionalBool(q, "caseSensitive", `queries[${i}]`);
        optionalBool(q, "enclosing", `queries[${i}]`);
        optionalInt(q, "contextLines", 0, 20, `queries[${i}]`);
        optionalInt(q, "maxResults", 1, 200, `queries[${i}]`);
        return q;
      });
      return { args: { ...obj, cwd, queries }, cwd, rootReal };
    }
    case "quick_outline": {
      checkKeys(obj, ["cwd", "paths", "mode", "maxChars"], tool);
      const paths = stringList(obj.paths, "quick_outline.paths", 1, 40).map((p, i) => {
        const abs = resolveCallerPath(p, cwd, rootReal, `paths[${i}]`, "read", false);
        rejectSensitivePath(abs, `paths[${i}]`);
        return abs;
      });
      if (obj.mode !== undefined && obj.mode !== null && !["outline", "skeleton"].includes(String(obj.mode))) {
        fail("参数错误：quick_outline.mode 只能是 outline 或 skeleton。");
      }
      optionalInt(obj, "maxChars", 1000, 8800, tool);
      return { args: { ...obj, cwd, paths }, cwd, rootReal };
    }
    case "read_slices": {
      checkKeys(obj, ["cwd", "outlines", "symbols", "slices", "lineRanges", "maxChars"], tool);
      const next: JsonObject = { ...obj, cwd };
      let total = 0;
      const clean = (key: "outlines" | "slices" | "lineRanges" | "symbols", max: number) => {
        const raw = obj[key];
        if (raw === undefined || raw === null) { delete next[key]; return; }
        if (!Array.isArray(raw) || raw.length > max) fail(`参数错误：read_slices.${key} 必须是最多 ${max} 项的数组。`);
        total += raw.length;
        next[key] = raw.map((item, i) => {
          const rawPath = slicePathFromSpec(item, key, i);
          const abs = resolveCallerPath(rawPath, cwd, rootReal, `${key}[${i}]`, "read", false);
          rejectSensitivePath(abs, `${key}[${i}]`);
          if (isRecord(item)) return { path: abs, ranges: item.ranges };
          if (key === "outlines") return abs;
          if (key === "lineRanges") return `${abs}:${item.trim().slice(item.lastIndexOf(":") + 1)}`;
          if (key === "slices") {
            const str = item as string;
            const suffix = str.trim().slice(str.trim().lastIndexOf(":") + 1);
            const ranges = suffix.split(",").map((part: string) => {
              const [a, b] = part.trim().split("-");
              return [Number(a), Number(b ?? a)];
            });
            return { path: abs, ranges };
          }
          const text = (item as string).trim();
          const at = text.includes("::") ? text.indexOf("::") : text.lastIndexOf("#");
          const names = text.slice(at + (text.includes("::") ? 2 : 1)).split(",").map((s: string) => s.trim()).filter(Boolean);
          return `${abs}::${names.join(",")}`;
        });
      };
      clean("outlines", 40);
      clean("slices", 30);
      clean("lineRanges", 30);
      clean("symbols", 30);
      if (!total) fail("参数错误：read_slices 需要至少提供 outlines、symbols、slices、lineRanges 中的一项。");
      optionalInt(obj, "maxChars", 1000, 8800, tool);
      return { args: next, cwd, rootReal };
    }
    case "run_checks": {
      checkKeys(obj, ["cwd", "commands", "concurrency", "timeoutSec", "outputMode", "failFast", "maxChars"], tool);
      if (!Array.isArray(obj.commands) || !obj.commands.length || obj.commands.length > 12) {
        fail("参数错误：run_checks.commands 必须是包含 1..12 条命令对象的非空数组。");
      }
      const commands = obj.commands.map((raw, i) => {
        if (typeof raw === "string") fail(`参数错误：commands[${i}] 必须是 { command, name?, cwd?, timeoutSec? } 对象，不接受裸字符串。`);
        const cmd = expectObject(raw, `commands[${i}]`);
        checkKeys(cmd, ["name", "command", "cwd", "timeoutSec"], `commands[${i}]`);
        const text = requiredString(cmd, "command", `commands[${i}]`);
        if (text.length > 32_768) fail(`参数错误：commands[${i}].command 过长。`);
        const name = optionalString(cmd, "name", `commands[${i}]`);
        const timeoutSec = optionalInt(cmd, "timeoutSec", 1, 150, `commands[${i}]`);
        const cmdCwd = cmd.cwd === undefined || cmd.cwd === null || cmd.cwd === ""
          ? cwd
          : resolveCallerPath(requiredString(cmd, "cwd", `commands[${i}]`), cwd, rootReal, `commands[${i}].cwd`, "cwd", true);
        return {
          name: name && name.trim() ? name.trim().slice(0, 200) : `check-${i + 1}`,
          command: text,
          cwd: cmdCwd,
          ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        };
      });
      optionalInt(obj, "concurrency", 1, 8, tool);
      optionalInt(obj, "timeoutSec", 1, 150, tool);
      optionalInt(obj, "maxChars", 500, 8800, tool);
      optionalBool(obj, "failFast", tool);
      if (obj.outputMode !== undefined && obj.outputMode !== null && !["compact", "full"].includes(String(obj.outputMode))) {
        fail("参数错误：run_checks.outputMode 只能是 compact 或 full。");
      }
      return { args: { ...obj, cwd, commands }, cwd, rootReal };
    }
    case "apply_edits": {
      checkKeys(obj, ["cwd", "edits", "dryRun", "bestEffort", "diff", "verify", "verifyTimeoutSec", "maxVerifyChars"], tool);
      if (!Array.isArray(obj.edits) || !obj.edits.length || obj.edits.length > 50) {
        fail("参数错误：apply_edits.edits 必须是 1..50 个文件修改项的数组。");
      }
      const seen = new Set<string>();
      const edits = obj.edits.map((raw, i) => {
        const entry = expectObject(raw, `edits[${i}]`);
        checkKeys(entry, ["path", "hunks", "create", "overwrite"], `edits[${i}]`);
        const abs = resolveCallerPath(requiredString(entry, "path", `edits[${i}]`), cwd, rootReal, `edits[${i}].path`, "write", false);
        if (seen.has(abs)) fail(`参数错误：apply_edits 包含重复目标文件 "${entry.path}"。`);
        seen.add(abs);
        const hasCreate = typeof entry.create === "string";
        const hasHunks = Array.isArray(entry.hunks) && entry.hunks.length > 0;
        if (hasCreate === hasHunks) fail(`参数错误：edits[${i}] 必须且只能指定 hunks（非空数组）或 create（字符串）之一。`);
        optionalBool(entry, "overwrite", `edits[${i}]`);
        const cleanEntry: JsonObject = { path: abs };
        if (hasCreate) {
          cleanEntry.create = entry.create;
          if (entry.overwrite !== undefined) cleanEntry.overwrite = entry.overwrite;
        } else {
          cleanEntry.hunks = (entry.hunks as unknown[]).map((h, j) => {
            const hunk = expectObject(h, `edits[${i}].hunks[${j}]`);
            checkKeys(hunk, ["target", "replacement", "startLine", "endLine", "replaceAll"], `edits[${i}].hunks[${j}]`);
            requiredString(hunk, "target", `edits[${i}].hunks[${j}]`);
            if (typeof hunk.replacement !== "string") fail(`参数错误：edits[${i}].hunks[${j}].replacement 必须是字符串。`);
            optionalInt(hunk, "startLine", 1, Number.MAX_SAFE_INTEGER, `edits[${i}].hunks[${j}]`);
            optionalInt(hunk, "endLine", 1, Number.MAX_SAFE_INTEGER, `edits[${i}].hunks[${j}]`);
            optionalBool(hunk, "replaceAll", `edits[${i}].hunks[${j}]`);
            return hunk;
          });
        }
        return cleanEntry;
      });
      optionalBool(obj, "dryRun", tool);
      optionalBool(obj, "bestEffort", tool);
      optionalBool(obj, "diff", tool);
      optionalInt(obj, "verifyTimeoutSec", 1, 150, tool);
      optionalInt(obj, "maxVerifyChars", 300, 7500, tool);
      let verify: string | JsonObject | undefined;
      if (obj.verify !== undefined && obj.verify !== null && obj.verify !== "") {
        if (typeof obj.verify === "string") {
          if (!obj.verify.trim()) fail("参数错误：verify 不能为空字符串。");
          verify = obj.verify;
        } else if (isRecord(obj.verify)) {
          checkKeys(obj.verify, ["command", "cwd", "timeoutSec"], "verify");
          requiredString(obj.verify, "command", "verify");
          optionalInt(obj.verify, "timeoutSec", 1, 150, "verify");
          const vCwd = obj.verify.cwd === undefined || obj.verify.cwd === null
            ? cwd
            : resolveCallerPath(requiredString(obj.verify, "cwd", "verify"), cwd, rootReal, "verify.cwd", "cwd", true);
          verify = { ...obj.verify, cwd: vCwd };
        } else {
          fail("参数错误：verify 只能是命令字符串或 { command, cwd?, timeoutSec? } 对象。");
        }
      }
      const next: JsonObject = { ...obj, cwd, edits };
      if (verify !== undefined) next.verify = verify;
      else delete next.verify;
      return { args: next, cwd, rootReal };
    }
  }
}

interface FileSnapshot {
  existed: boolean;
  hash: string | null;
  nlink: number | null;
}

function snapshotFiles(edits: unknown[], cwd: string, rootReal: string): Map<string, FileSnapshot> {
  const out = new Map<string, FileSnapshot>();
  for (const e of edits) {
    const p = (e as JsonObject).path as string;
    const lst = lstatSync(p, { throwIfNoEntry: false });
    if (!lst) {
      resolveCallerPath(p, cwd, rootReal, "apply_edits.path", "write", false);
      out.set(p, { existed: false, hash: null, nlink: null });
      continue;
    }
    if (lst.isSymbolicLink()) fail(`写入前检查发现符号链接（symlink），已停止：${p}`);
    const real = realpathSync(p);
    assertInside(rootReal, real, p, "write");
    if (lst.nlink !== 1 && lst.isFile()) fail(`写入前检查发现硬链接文件（nlink=${lst.nlink}），已停止：${p}`);
    const hash = lst.isFile() ? createHash("sha256").update(readFileSync(p)).digest("hex") : null;
    out.set(p, { existed: true, hash, nlink: lst.nlink });
  }
  return out;
}

function diffSnapshot(before: Map<string, FileSnapshot>, after: Map<string, FileSnapshot>) {
  const modified: string[] = [];
  const created: string[] = [];
  const missing: string[] = [];
  for (const [file, prev] of before) {
    const now = after.get(file)!;
    if (!now.existed && prev.existed) { missing.push(file); continue; }
    if (!prev.existed && now.existed) { created.push(file); continue; }
    if (prev.existed && now.existed && prev.hash !== now.hash) modified.push(file);
  }
  return { modified, created, missing };
}

async function askApproval(options: FastOptions, title: string, detail: string): Promise<void> {
  throwIfAborted(options.signal);
  let approved = false;
  const timeoutMs = options.approveTimeoutMs ?? 300_000;
  try {
    const promise = options.approve(title, detail);
    approved = await new Promise<boolean>((resolveP, rejectP) => {
      const onAbort = () => {
        cleanup();
        rejectP(new FastFailure("操作在审批期间被取消（cancelled / abort），未执行。", "ABORTED"));
      };
      const timer = setTimeout(() => {
        cleanup();
        rejectP(new FastFailure(`审批超时（等待 ${Math.round(timeoutMs / 1000)} 秒未获答复），按未批准处理，未执行：${title}`, "TIMEOUT"));
      }, timeoutMs);
      timer.unref();
      const cleanup = () => {
        clearTimeout(timer);
        options.signal.removeEventListener("abort", onAbort);
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          cleanup();
          resolveP(value === true);
        },
        (error) => {
          cleanup();
          rejectP(error);
        },
      );
    });
  } catch (error) {
    throwIfAborted(options.signal);
    if (error instanceof FastFailure) throw error;
    fail(`审批过程出错，已按未批准处理（未执行）：${error instanceof Error ? error.message : String(error)}`);
  }
  throwIfAborted(options.signal);
  if (!approved) fail(`用户未批准（拒绝授权），未执行：${title}`, "DENIED");
}

interface McpToolDef {
  name?: unknown;
}

class StdioMcpClient {
  private child?: ChildProcess;
  private nextId = 1;
  private readonly pending = new Map<number | string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private buffer: Buffer = Buffer.alloc(0);
  private lineMode = false;
  private stderrTail = "";
  private closed = false;
  private closeReason?: Error;
  private onExit?: () => void;
  private closedCleanly = false;
  private readonly cacheDir: string;
  private readonly workCwd: string;
  private readonly knownGroups = new Set<number>();
  private treeKilled = false;

  constructor(cwd: string) {
    this.workCwd = cwd;
    this.cacheDir = mkdtempSync(join(tmpdir(), "baocode-fast-cache-"));
    process.once("exit", this.onProcessExit);
  }

  private onProcessExit = () => {
    try { rmSync(this.cacheDir, { recursive: true, force: true }); } catch {}
  };

  async start(server: string, signal: AbortSignal): Promise<{ tools: McpToolDef[]; serverInfo?: { name?: string; version?: string } }> {
    const candidates = [
      process.env.NODE_BINARY,
      "/usr/local/bin/node",
      "/opt/homebrew/bin/node",
      "node",
    ].filter((v): v is string => Boolean(v));
    const nodeExec = candidates.find((c) => c.includes("/") ? existsSync(c) : true) ?? "node";

    const cleanEnv: Record<string, string> = {
      PATH: process.env.PATH || "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
      HOME: process.env.HOME || homedir(),
      TMPDIR: process.env.TMPDIR || tmpdir(),
      LANG: process.env.LANG || "en_US.UTF-8",
      LC_ALL: process.env.LC_ALL || process.env.LANG || "en_US.UTF-8",
      CI: "1",
      NO_COLOR: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      AGY_FAST_CACHE_DIR: this.cacheDir,
      AGY_FAST_SPILL: "0",
      AGY_FAST_ALLOW_OUTSIDE_CWD: "0",
      AGY_FAST_EDITS_FORMAT: "native",
    };

    await new Promise<void>((resolveStart, rejectStart) => {
      let settled = false;
      let child: ChildProcess;
      try {
        child = spawn(nodeExec, [server], {
          cwd: this.workCwd,
          env: cleanEnv,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
        });
      } catch (err) {
        settled = true;
        rejectStart(new FastFailure(`无法启动 agy-fast MCP server：${err instanceof Error ? err.message : String(err)}`));
        return;
      }
      this.child = child;
      child.once("error", (err) => {
        if (!settled) { settled = true; rejectStart(new FastFailure(`无法启动 agy-fast MCP server（node: ${nodeExec}）：${err.message}`)); }
        this.failAll(new FastFailure(`MCP server 进程错误：${err.message}`));
      });
      child.once("spawn", () => { if (!settled) { settled = true; resolveStart(); } });
      child.stdout!.on("data", (chunk: Buffer) => this.feed(chunk));
      child.stderr!.on("data", (chunk: Buffer) => {
        this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4000);
      });
      child.once("close", (code, sig) => {
        this.closed = true;
        if (!this.closeReason) {
          this.closeReason = new FastFailure(`MCP server 提前退出（code=${code}, signal=${sig ?? "none"}）。${this.stderrTail.trim().slice(-800)}`);
        }
        this.failAll(this.closeReason);
        this.onExit?.();
      });
    });

    const onAbort = () => this.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const init = expectObject(await this.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { roots: { listChanged: true } },
        clientInfo: { name: "baocode-gemini-fast", version: "1.0.0" },
      }, 15_000), "initialize 响应");
      this.notify("notifications/initialized", {});
      const list = expectObject(await this.request("tools/list", {}, 15_000), "tools/list 响应");
      const tools = Array.isArray(list.tools) ? list.tools as McpToolDef[] : [];
      const serverInfo = isRecord(init.serverInfo) ? { name: String(init.serverInfo.name ?? ""), version: String(init.serverInfo.version ?? "") } : undefined;
      return { tools, serverInfo };
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private feed(chunk: Buffer) {
    if (this.closedCleanly) return;
    if (this.buffer.length + chunk.length > MAX_MCP_FRAME * 2) {
      this.failProtocol("MCP server 返回数据超出安全上限");
      return;
    }
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.lineMode) {
        const nl = this.buffer.indexOf(10);
        if (nl < 0) return;
        const line = this.buffer.subarray(0, nl).toString("utf8").trim();
        this.buffer = this.buffer.subarray(nl + 1);
        if (line) this.handleLine(line);
        continue;
      }
      const headerProbe = this.buffer.subarray(0, 64).toString("latin1");
      if (/^content-/i.test(headerProbe)) {
        const sep = this.buffer.indexOf("\r\n\r\n");
        const sepLf = this.buffer.indexOf("\n\n");
        const bodyStart = sep >= 0 ? sep + 4 : sepLf >= 0 ? sepLf + 2 : -1;
        if (bodyStart < 0) {
          if (this.buffer.length > 16384) this.failProtocol("MCP 响应头过大");
          return;
        }
        const headerText = this.buffer.subarray(0, bodyStart).toString("latin1");
        const m = /^Content-Length:[ \t]*(\d+)[ \t]*$/im.exec(headerText);
        if (!m) { this.failProtocol("MCP 响应缺少合法 Content-Length"); return; }
        const len = Number(m[1]);
        if (!Number.isSafeInteger(len) || len < 0 || len > MAX_MCP_FRAME) {
          this.failProtocol(`非法 Content-Length: ${len}`);
          return;
        }
        if (this.buffer.length < bodyStart + len) return;
        const body = this.buffer.subarray(bodyStart, bodyStart + len).toString("utf8");
        this.buffer = this.buffer.subarray(bodyStart + len);
        this.handleLine(body);
        continue;
      }
      const nl = this.buffer.indexOf(10);
      if (nl < 0) {
        if (this.buffer.length > MAX_MCP_FRAME) this.failProtocol("MCP NDJSON 行超出大小限制");
        return;
      }
      const line = this.buffer.subarray(0, nl).toString("utf8").trim();
      this.buffer = this.buffer.subarray(nl + 1);
      if (line.startsWith("{") || line.startsWith("[")) {
        this.lineMode = true;
        this.handleLine(line);
      } else if (line.length > 0) {
        this.failProtocol(`MCP stdout 出现非协议输出：${line.slice(0, 200)}`);
        return;
      }
    }
  }

  private failProtocol(message: string) {
    const err = new FastFailure(`${message}（MCP stdio 帧解析失败）`);
    this.failAll(err);
    this.killNow();
  }

  private handleLine(text: string) {
    let msg: unknown;
    try { msg = JSON.parse(text); } catch { this.failProtocol("MCP 返回非法 JSON"); return; }
    if (!isRecord(msg)) return;
    if (typeof msg.method === "string") {
      if (msg.method === "roots/list" && msg.id !== undefined) {
        this.respond({ jsonrpc: "2.0", id: msg.id, result: { roots: [{ uri: pathToFileURL(this.workCwd).href, name: "workspace" }] } });
      } else if (msg.id !== undefined) {
        this.respond({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
      }
      return;
    }
    if (msg.id !== undefined && (Object.prototype.hasOwnProperty.call(msg, "result") || Object.prototype.hasOwnProperty.call(msg, "error"))) {
      const entry = this.pending.get(msg.id as number | string);
      if (!entry) return;
      this.pending.delete(msg.id as number | string);
      clearTimeout(entry.timer);
      if (msg.error !== undefined && msg.error !== null) {
        const errObj = isRecord(msg.error) ? msg.error : {};
        entry.reject(new FastFailure(`MCP 错误（${String(errObj.code ?? "?")}）：${String(errObj.message ?? JSON.stringify(msg.error))}`));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  private writeRaw(payload: unknown) {
    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed || this.closed) {
      throw this.closeReason ?? new FastFailure("MCP 连接已关闭，无法发送请求。");
    }
    const json = JSON.stringify(payload);
    // Standard MCP stdio transport uses newline-delimited JSON (NDJSON). Responses accept both NDJSON and Content-Length.
    child.stdin.write(`${json}\n`);
  }

  private respond(payload: unknown) {
    try { this.writeRaw(payload); } catch {}
  }

  private notify(method: string, params: unknown) {
    this.writeRaw({ jsonrpc: "2.0", method, params });
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closed) return Promise.reject(this.closeReason ?? new FastFailure("MCP 连接已关闭。"));
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          rejectReq(new FastFailure(`MCP 请求 ${method} 超时（${timeoutMs}ms），已终止服务连接，未确认结果。`, "TIMEOUT"));
          this.killNow();
        }
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      try {
        this.writeRaw({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectReq(error as Error);
      }
    });
  }

  async callTool(name: string, args: JsonObject, timeoutMs: number): Promise<CallResult> {
    const raw = expectObject(await this.request("tools/call", { name, arguments: args }, timeoutMs), `tools/call(${name}) 响应`);
    const blocks = Array.isArray(raw.content) ? raw.content : [];
    const texts: string[] = [];
    for (const block of blocks) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") texts.push(block.text);
      else if (isRecord(block)) texts.push(`[非文本内容块 ${String(block.type ?? "unknown")}]`);
    }
    return { text: texts.length ? texts.join("\n") : JSON.stringify(raw.structuredContent ?? raw.toolResult ?? ""), isError: raw.isError === true };
  }

  private failAll(error: Error) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  abort() {
    this.failAll(new FastFailure("MCP 调用已取消（cancelled / abort），正在终止服务与相关子进程。", "ABORTED"));
    this.terminateTree(true);
  }

  /** Must be called BEFORE killing the MCP server so orphan command process groups can be discovered by PPID. */
  private captureTreeGroups() {
    const pid = this.child?.pid;
    if (pid && process.platform !== "win32") {
      for (const g of this.descendantProcessGroups(pid)) this.knownGroups.add(g);
    }
  }

  private killNow() {
    if (this.treeKilled) return;
    this.terminateTree(false);
  }

  private terminateTree(forceKillGroups: boolean) {
    if (!this.treeKilled) this.captureTreeGroups();
    this.treeKilled = true;
    const child = this.child;
    if (!child) return;
    const pid = child.pid;
    const alive = child.exitCode === null && child.signalCode === null;
    if (pid && process.platform !== "win32") {
      try { process.kill(-pid, "SIGTERM"); } catch {}
      if (alive) { try { child.kill("SIGTERM"); } catch {} }
      for (const g of this.knownGroups) {
        try { process.kill(-g, "SIGTERM"); } catch {}
      }
      const hardKill = () => {
        try { if (pid) process.kill(-pid, "SIGKILL"); } catch {}
        for (const g of this.knownGroups) {
          try { process.kill(-g, "SIGKILL"); } catch {}
        }
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill("SIGKILL"); } catch {}
        }
      };
      for (const delay of [1200, 2400]) {
        const t = setTimeout(hardKill, delay);
        t.unref();
      }
    } else if (alive) {
      try { child.kill(forceKillGroups ? "SIGKILL" : "SIGKILL"); } catch {}
    }
  }

  private descendantProcessGroups(rootPid: number): number[] {
    const groups = new Set<number>([rootPid]);
    try {
      const res = spawnSync("/bin/ps", ["-axo", "pid=,pgid=,ppid="], { encoding: "utf8", timeout: 2000 });
      const rows = (res.stdout ?? "").split("\n").map((line) => line.trim().split(/\s+/).map(Number)).filter((r) => r.length === 3 && r.every(Number.isFinite));
      const byParent = new Map<number, Array<[number, number]>>();
      for (const [pid, pgid, ppid] of rows as Array<[number, number, number]>) {
        const list = byParent.get(ppid) ?? [];
        list.push([pid, pgid]);
        byParent.set(ppid, list);
      }
      const queue = [rootPid];
      const seen = new Set<number>([rootPid]);
      while (queue.length) {
        const cur = queue.shift()!;
        for (const [pid, pgid] of byParent.get(cur) ?? []) {
          if (pgid > 1) groups.add(pgid);
          if (!seen.has(pid)) { seen.add(pid); queue.push(pid); }
        }
      }
    } catch {}
    return [...groups];
  }

  async close(): Promise<void> {
    if (this.closedCleanly) return;
    this.closedCleanly = true;
    process.removeListener("exit", this.onProcessExit);
    const child = this.child;
    if (!child) {
      rmSync(this.cacheDir, { recursive: true, force: true });
      return;
    }
    this.terminateTree(true);
    if (this.closed) {
      rmSync(this.cacheDir, { recursive: true, force: true });
      return;
    }
    await new Promise<void>((resolveClose) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        rmSync(this.cacheDir, { recursive: true, force: true });
        resolveClose();
      };
      const timer = setTimeout(done, 1500);
      timer.unref();
      this.onExit = done;
      try { child.stdin?.end(); } catch { done(); }
    });
  }
}

function readSlicesIssues(tool: "quick_outline" | "read_slices", prepared: Prepared, text: string, isError: boolean): string | null {
  interface Item {
    label: string;
    path: string;
    rel: string;
    detail?: string;
    kind: "outline" | "symbols" | "slice";
  }
  const relOf = (abs: string) => relative(prepared.cwd, abs) || basename(abs);
  const items: Item[] = [];
  if (tool === "quick_outline") {
    for (const p of prepared.args.paths as string[]) {
      items.push({ label: `paths ${relOf(p)}`, path: p, rel: relOf(p), kind: "outline" });
    }
  } else {
    const collect = (key: string, kind: Item["kind"]) => {
      const arr = Array.isArray(prepared.args[key]) ? prepared.args[key] as unknown[] : [];
      for (const entry of arr) {
        if (typeof entry === "string" && kind === "outline") {
          items.push({ label: `outlines ${relOf(entry)}`, path: entry, rel: relOf(entry), kind: "outline" });
        } else if (kind === "symbols" && typeof entry === "string") {
          const at = entry.indexOf("::");
          const file = entry.slice(0, at);
          const syms = entry.slice(at + 2).split(",").map((s) => s.trim()).filter(Boolean);
          items.push({ label: `symbols ${relOf(file)} (${syms.join(", ")})`, path: file, rel: relOf(file), detail: syms.join(","), kind: "symbols" });
        } else if (typeof entry === "string" && kind === "slice") {
          const at = entry.lastIndexOf(":");
          const file = at > 0 ? entry.slice(0, at) : entry;
          items.push({ label: `lineRanges ${entry}`, path: file, rel: relOf(file), kind: "slice" });
        } else if (isRecord(entry)) {
          const p = String(entry.path);
          items.push({ label: `slices ${relOf(p)}`, path: p, rel: relOf(p), kind: "slice" });
        }
      }
    };
    collect("outlines", "outline");
    collect("slices", "slice");
    collect("lineRanges", "slice");
    collect("symbols", "symbols");
  }

  // Split the response into sections by known section headers (without relying on '\n\n' because truncation may cut it).
  const sectionStarts: Array<{ header: string; index: number }> = [];
  const re = /^## (Outline|Skeleton|Symbols|Slice): ([^\n]+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    sectionStarts.push({ header: `## ${match[1]}: ${match[2]}`, index: match.index });
  }
  const sections = sectionStarts.map((s, i) => ({
    header: s.header,
    kind: s.header.startsWith("## Symbols") ? "symbols" : s.header.startsWith("## Slice") ? "slice" : "outline",
    body: text.slice(s.index, i + 1 < sectionStarts.length ? sectionStarts[i + 1]!.index : text.length),
  }));

  const problems: string[] = [];
  const consumed = new Set<number>();
  for (const item of items) {
    let idx = sections.findIndex((sec, i) => !consumed.has(i) && sec.kind === item.kind && sec.header.includes(item.rel));
    if (idx < 0) idx = sections.findIndex((sec, i) => !consumed.has(i) && sec.kind === item.kind && basename(item.path) && sec.header.includes(basename(item.path)));
    if (idx >= 0) consumed.add(idx);
    const sec = idx >= 0 ? sections[idx]!.body : undefined;
    if (!sec) {
      problems.push(`${item.label}：返回中缺少对应结果段落（可能因 8800B 输出预算被截断省略，或读取失败）`);
      continue;
    }
    if (/\nERROR: /.test(sec) || /\nERROR:/.test(sec)) {
      const errLine = sec.split("\n").find((l) => l.includes("ERROR:"))?.trim() ?? "ERROR";
      problems.push(`${item.label}：${errLine}`);
      continue;
    }
    if (item.kind === "slice") {
      const oob = sec.split("\n").find((l) => /\(out of bounds; file has \d+ lines\)/.test(l));
      if (oob) {
        problems.push(`${item.label}：行区间超出文件长度 -> ${oob.trim()}`);
      }
      const fileLen = /\(of (\d+)\)/.exec(sec) || /\((\d+) lines\)/.exec(sec);
      if (fileLen && !oob) {
        // Check requested lineRanges suffix explicitly if present.
        const lrMatch = /:(\d+)-(\d+)/.exec(item.label);
        if (lrMatch && Number(lrMatch[2]) > Number(fileLen[1])) {
          problems.push(`${item.label}：请求结束行 ${lrMatch[2]} 超出文件总行数 ${fileLen[1]}`);
        }
      }
    }
    if (item.kind === "symbols" && item.detail) {
      const names = item.detail.split(",");
      const notFound = names.filter((name) => {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`--- Symbol '${escaped}' NOT FOUND ---`).test(sec);
      });
      if (notFound.length) problems.push(`${item.label}：符号未找到（NOT FOUND）：${notFound.join(", ")}`);
      if (names.length > 0 && notFound.length === 0 && !sec.includes("--- [") && !sec.includes("L1-L")) {
        // Fallback conservative: verify each symbol header or mention exists
        for (const name of names) {
          if (!sec.includes(name)) problems.push(`${item.label}：符号 ${name} 未确认在返回内容中出现`);
        }
      }
    }
    if (item.kind === "outline" && /^\s*\.\.\. \[truncated/m.test(sec)) {
      problems.push(`${item.label}：大纲/骨架结果被预算截断`);
    }
  }
  if (/\[truncated:/.test(text) || /\.\.\. \[truncated/.test(text)) {
    problems.push("上游报告输出被 8800B 预算截断（详见返回尾部 [truncated] 提示），部分行/符号可能被省略");
  }
  if (!problems.length && !isError) return null;
  const head = problems.length
    ? `${tool} 未全部成功：共 ${items.length} 个请求条目，发现 ${problems.length} 项问题（其它正常条目内容见下方返回；重试时请只处理失败项，切勿视为整批已成功）：`
    : `${tool} 返回错误（isError=true）：`;
  const list = problems.length ? "\n问题明细：\n" + problems.map((p) => `  - ${p}`).join("\n") + "\n\n" : "\n\n";
  return `${head}${list}${text}`;
}

function runChecksFailureSummary(text: string, isError: boolean, args: JsonObject): string | null {
  if (isError) return `run_checks 执行失败（工具返回错误）：\n${text}`;
  const firstLine = text.split("\n", 1)[0] ?? "";
  const summary = /^Checks:\s+(\d+)\/(\d+)\s+passed(?:,\s+(.+))?\s+\(wall:/.exec(firstLine);
  const expectedCount = (args.commands as unknown[]).length;
  if (!summary) {
    return `无法确认 run_checks 是否全部通过（未返回可核验的 Checks 汇总行），请勿视为成功：\n${text}`;
  }
  const passed = Number(summary[1]);
  const total = Number(summary[2]);
  const rest = summary[3] ?? "";
  const clean = passed === total && total === expectedCount && !/\b(?:failed|cancelled|skipped|not run)\b/i.test(rest) && !/\bnot run\b/i.test(firstLine);
  return clean ? null : `run_checks 未全部通过（${passed}/${total} passed${rest ? `，${rest}` : ""}）：\n${text}`;
}

function editVerdict(text: string, isError: boolean, bestEffort: boolean): { ok: boolean; report: string } {
  if (isError) {
    return {
      ok: false,
      report: bestEffort
        ? `apply_edits 出现失败或部分成功（bestEffort=true）。逐文件说明见下，绝不假定已整体写入或已回滚：\n\n${text}`
        : `apply_edits 未成功（上游报告 0 files modified / 写入失败或已尝试回滚；请核对下方结果与实际文件状态，不要直接盲目重发）：\n\n${text}`,
    };
  }
  const vm = /\nVerify \[([^\]]+)\]/.exec(text);
  if (vm && !vm[1]!.startsWith("PASS")) {
    return {
      ok: false,
      report: `注意：文件写入已完成，但 verify 未通过（${vm[1]}），不能视为任务成功。verify 脚本对工作区产生的副作用不可自动回滚。\n\n${text}`,
    };
  }
  if (!/^(?:Applied edits to|Dry run validated)/m.test(text)) {
    return {
      ok: false,
      report: `apply_edits 返回内容无法识别为已确认写入结果（绝不假成功），请检查文件实际状态：\n\n${text}`,
    };
  }
  return { ok: true, report: text };
}

function partialNotes(editPaths: string[]): string {
  return [
    "",
    "逐文件结果与冲突 / 部分失败 / 不可回滚说明：",
    ...editPaths.map((p) => `- ${p}：请对照上方工具逐行摘要；若上方未单独确认且下方快照有差异，以磁盘当前状态为准。`),
    "- 原子模式（bestEffort=false）：上游写入失败时尝试回滚；若提示 rollback incomplete 或期间有外部程序并发改动，回滚不保证完整。",
    "- bestEffort=true：合法文件会先写入、失败文件保留未改状态，不做整体回滚；重试时仅提交失败文件的修正项。",
    "- verify 命令若已执行，其自身产生的文件/系统副作用不在 apply_edits 回滚范围内。",
  ].join("\n");
}

/**
 * 在插件本地通过标准 MCP stdio 调用独立受信的 agy-fast server，执行五种工具之一。
 * - 只读取结构化 args 字段，绝不把自然语言或返回文本当指令执行。
 * - 任何未批准、越界、超时、取消、冲突、部分失败或无法核验成功的情形都会抛 Error（消息含原因与逐文件说明）。
 */
export async function runFast(tool: string, args: unknown, options: FastOptions): Promise<string> {
  if (!options || typeof options !== "object") fail("runFast 需要 options（root, server, signal, approve）。");
  if (typeof options.approve !== "function") fail("runFast 需要有效的 approve(title, detail) 审批回调。");
  if (!(options.signal instanceof AbortSignal)) fail("runFast 需要有效的 AbortSignal。");
  throwIfAborted(options.signal);
  if (typeof tool !== "string" || !(TOOLS as readonly string[]).includes(tool)) {
    fail(`未知或不支持的 fast 工具 "${String(tool)}"。仅支持：${TOOLS.join("、")}。不会执行任何文本指令。`);
  }
  const name = tool as ToolName;
  if (typeof options.server !== "string" || !isAbsolute(options.server)) {
    fail(`server 必须是独立受信安装的 mcp-server.mjs 绝对路径，收到：${String(options.server)}`);
  }
  const serverLst = lstatSync(options.server, { throwIfNoEntry: false });
  if (!serverLst) fail(`server 文件不存在（ENOENT）：${options.server}`);
  if (serverLst.isSymbolicLink()) fail(`server 不能是符号链接（symlink），请传真实文件绝对路径：${options.server}`);
  if (!serverLst.isFile()) fail(`server 不是普通文件：${options.server}`);

  const prepared = validateAndPrepare(name, args, options.root);
  throwIfAborted(options.signal);

  const client = new StdioMcpClient(prepared.cwd);
  const onAbort = () => client.abort();
  options.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const { tools, serverInfo } = await client.start(options.server, options.signal);
    const isAgyFast = serverInfo?.name === "agy-fast";
    throwIfAborted(options.signal);
    const toolSet = new Set(tools.map((t) => (isRecord(t) ? String(t.name) : "")));
    if (!toolSet.has(name)) {
      fail(`MCP 服务的 tools/list 未提供工具 "${name}"（实际提供：${[...toolSet].join(", ") || "无"}），拒绝调用未声明工具。`);
    }

    if (READ_TOOLS.has(name)) {
      const res = await client.callTool(name, prepared.args, options.callTimeoutMs ?? 60_000);
      throwIfAborted(options.signal);
      if (name === "batch_search") {
        const queries = prepared.args.queries as JsonObject[];
        const failedIndexes = isAgyFast
          ? queries.map((_, i) => i).filter((i) => {
            const block = res.text.split(/\n\n(?=## Query \d+ )/).find((s) => s.startsWith(`## Query ${i + 1} `));
            return block ? /^ERROR:/m.test(block) || block.includes("Tool error:") : true;
          })
          : [];
        if (res.isError || failedIndexes.length) {
          const msg = failedIndexes.length && failedIndexes.length < queries.length
            ? `batch_search 部分查询失败（${failedIndexes.length}/${queries.length} 项失败，失败的查询序号：${failedIndexes.map((i) => i + 1).join(", ")}；其余结果如下，请勿视为全部成功）`
            : "batch_search 查询失败";
          throw new FastFailure(`${msg}：\n\n${res.text}`);
        }
        return res.text;
      }
      if (name === "quick_outline" || name === "read_slices") {
        const issue = readSlicesIssues(name, prepared, res.text, res.isError);
        if (issue) throw new FastFailure(issue, "PARTIAL_OR_FAILED");
      }
      return res.text;
    }

    if (name === "run_checks") {
      const commands = prepared.args.commands as Array<{ name: string; command: string; cwd: string; timeoutSec?: number }>;
      const globalTimeout = (prepared.args.timeoutSec as number | undefined) ?? 60;
      const detail = [
        `将在项目工作区执行 ${commands.length} 条命令（会运行项目代码，可能读写文件、访问环境）。`,
        `工作根目录 root: ${prepared.rootReal}`,
        `整体超时预算: ${Math.min(globalTimeout, 150)} 秒`,
        "",
        ...commands.map((c, i) => `${i + 1}. [${c.name}] cwd=${c.cwd}（超时 ${c.timeoutSec ?? globalTimeout}s）\n   $ ${c.command}`),
        "",
        "本次批准仅对上述列出的命令有效。",
      ].join("\n");
      await askApproval(options, `运行 ${commands.length} 项检查命令（run_checks）`, detail);
      throwIfAborted(options.signal);
      // agy-fast's run_checks uses `timeoutSec` per command inside a fixed 150s shared call budget.
      const callTimeoutMs = 170_000;
      let res: CallResult;
      try {
        res = await client.callTool(name, prepared.args, callTimeoutMs);
      } catch (error) {
        throwIfAborted(options.signal);
        const msg = error instanceof Error ? error.message : String(error);
        throw new FastFailure(`run_checks 未完成（已终止 MCP 连接并清理子进程；不要假定命令未运行，请先检查工作区状态）：${msg}`);
      }
      throwIfAborted(options.signal);
      const failure = runChecksFailureSummary(res.text, res.isError, prepared.args);
      if (failure) throw new FastFailure(failure, "CHECKS_FAILED");
      const count = (prepared.args.commands as unknown[]).length;
      return `run_checks 全部通过（${count}/${count}，退出码均为 0）：\n${res.text}`;
    }

    // apply_edits
    if (prepared.args.dryRun === true) {
      const dryArgs: JsonObject = { ...prepared.args, dryRun: true, diff: true };
      delete dryArgs.verify;
      delete dryArgs.verifyTimeoutSec;
      const res = await client.callTool("apply_edits", dryArgs, 60_000);
      throwIfAborted(options.signal);
      if (res.isError) throw new FastFailure(`apply_edits 预览（dryRun）未通过，未执行任何写入：\n${res.text}`, "PARTIAL_OR_FAILED");
      return `预览模式 dryRun 完成（0 files modified，未写入任何文件）：\n${res.text}`;
    }

    const previewArgs: JsonObject = { ...prepared.args, dryRun: true, diff: true };
    delete previewArgs.verify;
    delete previewArgs.verifyTimeoutSec;
    delete previewArgs.maxVerifyChars;
    const preSnap = snapshotFiles(prepared.args.edits as unknown[], prepared.cwd, prepared.rootReal);
    const preview = await client.callTool("apply_edits", previewArgs, 60_000);
    throwIfAborted(options.signal);
    const bestEffort = prepared.args.bestEffort === true;
    const partialPreview = bestEffort && preview.isError && /Partial dry-run/.test(preview.text) && /Applied:/.test(preview.text);
    if (preview.isError && !partialPreview) {
      throw new FastFailure(`apply_edits 变更预览未通过（0 个文件写入，未请求审批）：\n${preview.text}`, "PARTIAL_OR_FAILED");
    }

    const edits = prepared.args.edits as Array<{ path: string }>;
    const editPaths = edits.map((e) => e.path);
    const beforeSnap = snapshotFiles(edits, prepared.cwd, prepared.rootReal);
    const preDrift = diffSnapshot(preSnap, beforeSnap);
    if (preDrift.modified.length || preDrift.created.length || preDrift.missing.length) {
      throw new FastFailure("冲突：生成预览期间目标文件被并发改动，本次预览已作废（未写入），请重试以获取最新预览。", "CONFLICT");
    }
    const verifyInfo = (() => {
      if (prepared.args.verify === undefined) return "";
      const vObj = prepared.args.verify;
      const vText = typeof vObj === "string" ? vObj : String((vObj as JsonObject).command);
      const vCwd = typeof vObj === "string" ? prepared.cwd : String((vObj as JsonObject).cwd ?? prepared.cwd);
      const vTimeout = (prepared.args.verifyTimeoutSec as number | undefined)
        ?? (typeof vObj === "object" ? (vObj as JsonObject).timeoutSec as number | undefined : undefined)
        ?? 60;
      return [
        "",
        "",
        "写入完成后将同时执行验证命令（verify）——同属本次一次性确认范围，若拒绝则文件也不写入：",
        `  cwd: ${vCwd}`,
        `  超时上限: ${Math.min(vTimeout, 150)}s`,
        `  命令: ${vText}`,
      ].join("\n");
    })();
    const partialWarning = partialPreview
      ? "⚠ 部分文件预览失败（因 bestEffort=true，仅通过预览的文件会被写入，失败文件不会写入也不会回滚其它文件）！\n\n"
      : "";
    await askApproval(
      options,
      prepared.args.verify
        ? `修改 ${editPaths.length} 个文件并运行写入后验证（apply_edits + verify）${bestEffort ? " [bestEffort]" : ""}`
        : `应用 ${editPaths.length} 个文件的代码修改（apply_edits）${bestEffort ? " [bestEffort：允许部分写入]" : ""}`,
      [
        `目标工作目录 root: ${prepared.rootReal}`,
        `文件模式: ${bestEffort ? "bestEffort=true（合法文件写入，失败文件不写入，不做整体回滚）" : "原子写入（任一文件写入失败时上游尝试回滚）"}`,
        "",
        partialWarning,
        "变更预览（dry-run 校验结果）：",
        preview.text.length > 10_000 ? preview.text.slice(0, 10_000) + "\n...（预览过长已截断）" : preview.text,
        verifyInfo,
        "",
        "本确认仅对本次列明的文件改动与 verify（如有）有效一次，不会被后续调用复用；确认后会再次核对文件是否被并发改动。",
      ].join("\n"),
    );
    throwIfAborted(options.signal);

    for (const path of editPaths) await options.beforeEdit?.(resolve(prepared.cwd,path));
    throwIfAborted(options.signal);
    const afterSnap = snapshotFiles(edits, prepared.cwd, prepared.rootReal);
    const drift = diffSnapshot(beforeSnap, afterSnap);
    if (drift.modified.length || drift.created.length || drift.missing.length) {
      throw new FastFailure(
        "冲突：审批期间目标文件已发生变更，已取消写入（未执行写入），请重新检查并发起预览：\n" +
        [...drift.modified.map((f) => `  已修改: ${f}`), ...drift.created.map((f) => `  新建/出现: ${f}`), ...drift.missing.map((f) => `  已删除: ${f}`)].join("\n"),
        "CONFLICT",
      );
    }

    let res: CallResult;
    try {
      try {
        res = await client.callTool("apply_edits", prepared.args, 185_000);
      } finally {
        for (const path of editPaths) await options.afterEdit?.(resolve(prepared.cwd,path));
      }
    } catch (error) {
      if (options.signal.aborted) {
        let changed = "";
        try {
          const after = snapshotFiles(edits, prepared.cwd, prepared.rootReal);
          const d = diffSnapshot(beforeSnap, after);
          const touched = [...d.modified.map((f) => `已变更 ${f}`), ...d.created.map((f) => `已新建 ${f}`)];
          changed = touched.length ? `\n取消时已观察到磁盘变化的文件（不可视为已回滚）：${touched.join(", ")}` : "\n取消时未观察到目标文件与预览快照不同（仍请现场复核）。";
        } catch {}
        fail(`apply_edits 已取消（cancelled/abort）。已终止服务连接；若命令已开始执行，不保证能回滚已写入内容。${changed}`);
      }
      const msg = error instanceof Error ? error.message : String(error);
      let postState = "";
      try {
        const after = snapshotFiles(edits, prepared.cwd, prepared.rootReal);
        const d = diffSnapshot(beforeSnap, after);
        const touched = [...d.modified.map((f) => `已变化: ${f}`), ...d.created.map((f) => `已新建: ${f}`), ...d.missing.map((f) => `已缺失: ${f}`)];
        postState = touched.length ? `\n连接中断后本地文件快照对比发现变化：\n${touched.join("\n")}` : "\n连接中断后目标文件内容与预览快照一致（未观察到持续写入，或已完全回滚）。";
      } catch (snapErr) {
        postState = `\n无法完成连接中断后的文件快照对比：${snapErr instanceof Error ? snapErr.message : String(snapErr)}`;
      }
      throw new FastFailure(`apply_edits 在写入阶段连接中断或超时（结果未知，绝不假成功，也不假定已回滚）。${postState}\n请先逐文件检查当前内容再决定后续操作：\n${msg}`);
    }
    throwIfAborted(options.signal);

    const verdict = editVerdict(res.text, res.isError, bestEffort);
    if (!verdict.ok) {
      let observed = "";
      try {
        const post = snapshotFiles(edits, prepared.cwd, prepared.rootReal);
        const perFile: string[] = [];
        for (const file of editPaths) {
          const prev = beforeSnap.get(file)!;
          const now = post.get(file)!;
          if (!now.existed && prev.existed) perFile.push(`  - ${file}：当前缺失（写入前存在；若非本次预期，切勿视为正常回滚）`);
          else if (!prev.existed && now.existed) perFile.push(`  - ${file}：已新建/当前存在（本次写入或外部新增）`);
          else if (prev.hash !== now.hash) perFile.push(`  - ${file}：已变更（内容与批准前快照不同）`);
          else perFile.push(`  - ${file}：未变更（内容与批准前快照一致）`);
        }
        observed = `\n\n逐文件磁盘实测（对比批准前快照的 SHA-256）：\n${perFile.join("\n")}`;
        if (prepared.args.verify && res.isError === false) {
          observed += "\n说明：文件写入已完成但 verify 未通过；写入的文件变更仍在磁盘上（上游不会因 verify 失败自动回滚文件）。verify 命令产生的副作用也不在上游回滚范围内。";
        }
      } catch {}
      throw new FastFailure(`${verdict.report}${partialNotes(editPaths)}${observed}`);
    }
    return verdict.report;
  } catch (error) {
    if (options.signal.aborted && !(error instanceof FastFailure && /已取消/.test(error.message))) {
      throwIfAborted(options.signal);
    }
    if (error instanceof FastFailure) throw error;
    throw new FastFailure(`fast 工具 ${name} 调用异常终止：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    options.signal.removeEventListener("abort", onAbort);
    await client.close();
  }
}
