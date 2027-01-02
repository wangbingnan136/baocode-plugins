import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { KernelSessionContext } from "@baocode/kernel-sdk";

type Approve = (title: string, detail: string, signal: AbortSignal) => Promise<boolean>;

interface Scope {
  rawCwd: string;
  realCwd: string;
  instanceId: string | undefined;
  sessionId: string | undefined;
  accountId: string | undefined;
  permissionMode: string | undefined;
  settingsMode: string | undefined;
  remote: boolean;
  restrictedTools: boolean;
  approvesAll: boolean;
  workspaceApprovesAll: boolean;
}

interface RepoInfo {
  root: string;
  commonDir: string;
  objectFormat: string;
  objectsDir: string;
}

interface WorktreeRecord {
  version: 1;
  name: string;
  root: string;
  path: string;
  base: string;
  commonDir: string;
  createdAt: string;
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

const MAX_NAME_LENGTH = 48;
const MAX_RECORDS = 64;
const MAX_GIT_OUTPUT = 512 * 1024;
const SIMPLE_NAME = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}._-]*$/u;
const BAD_TEXT = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SAFE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin";
const USAGE = "用法：/worktrees list、/worktrees new <简单名称>、/worktrees check <名称>";

let gitBinary: string | undefined;

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("工作树操作已取消。");
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal);
}

function cleanText(value: string, max = 240): string {
  return value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(BAD_TEXT, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function validPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 &&
    isAbsolute(value) && !BAD_TEXT.test(value);
}

function realDirectory(value: unknown): string | null {
  if (!validPath(value)) return null;
  try {
    return statSync(value).isDirectory() ? realpathSync(value) : null;
  } catch {
    return null;
  }
}

function simpleName(value: string): boolean {
  return value.length <= MAX_NAME_LENGTH && SIMPLE_NAME.test(value) &&
    !value.includes("..") && !value.endsWith(".");
}

function checkedName(value: string): string {
  if (!simpleName(value)) {
    throw new Error("工作树名称必须是 1-48 个字母、数字、汉字或 ._- 组成的简单名称，且不能包含路径分隔符或控制字符。");
  }
  return value;
}

function checkTrusted(ctx: KernelSessionContext): void {
  if (!ctx || typeof ctx !== "object") throw new Error("缺少当前会话上下文。");
  if (ctx.hostInfo?.isRemote) throw new Error("当前工作区不是本地项目，不允许操作独立工作树。");
  if (Array.isArray(ctx.workspace?.tools)) throw new Error("当前工作区限制了可用工具，不允许操作独立工作树。");
  if (ctx.permissionMode === "plan" || ctx.settings?.mode === "plan") {
    throw new Error("计划或只读模式不允许操作独立工作树。");
  }
  if (!ctx.cwd || !isAbsolute(ctx.cwd) || BAD_TEXT.test(ctx.cwd)) {
    throw new Error("请先选择本机 Git 仓库根目录。");
  }
}

export function captureScope(ctx: KernelSessionContext): Scope {
  checkTrusted(ctx);
  const realCwd = realDirectory(ctx.cwd);
  if (!realCwd) throw new Error("当前 cwd 不存在或不是可核实的本地目录。");
  return {
    rawCwd: ctx.cwd!,
    realCwd,
    instanceId: ctx.instanceId,
    sessionId: ctx.sessionId,
    accountId: ctx.accountId,
    permissionMode: ctx.permissionMode,
    settingsMode: ctx.settings?.mode,
    remote: ctx.hostInfo?.isRemote === true,
    restrictedTools: Array.isArray(ctx.workspace?.tools),
    approvesAll: ctx.approvesAll === true,
    workspaceApprovesAll: ctx.workspace?.approvesAll === true,
  };
}

export function assertScope(ctx: KernelSessionContext, scope: Scope): void {
  checkTrusted(ctx);
  if (
    ctx.cwd !== scope.rawCwd ||
    realDirectory(ctx.cwd) !== scope.realCwd ||
    ctx.instanceId !== scope.instanceId ||
    ctx.sessionId !== scope.sessionId ||
    ctx.accountId !== scope.accountId ||
    ctx.permissionMode !== scope.permissionMode ||
    ctx.settings?.mode !== scope.settingsMode ||
    (ctx.hostInfo?.isRemote === true) !== scope.remote ||
    Array.isArray(ctx.workspace?.tools) !== scope.restrictedTools ||
    (ctx.approvesAll === true) !== scope.approvesAll ||
    (ctx.workspace?.approvesAll === true) !== scope.workspaceApprovesAll
  ) {
    throw new Error("授权、目录或会话上下文已变化，未继续工作树操作。");
  }
}

function findGit(): string {
  if (gitBinary) return gitBinary;
  const candidates = [
    "/usr/bin/git",
    "/opt/homebrew/bin/git",
    "/usr/local/bin/git",
  ];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, fsConstants.X_OK);
        gitBinary = candidate;
        return candidate;
      }
    } catch {
      // Try the next fixed location.
    }
  }
  throw new Error("未找到可执行的本机 Git。");
}

function gitEnvironment(extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: SAFE_PATH,
    LANG: "C",
    LC_ALL: "C",
    TMPDIR: tmpdir(),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/usr/bin/false",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_ALLOW_PROTOCOL: "",
    ...extra,
  };
}

function runGit(
  args: string[],
  cwd: string,
  signal: AbortSignal,
  options: { gitDir?: string; env?: Record<string, string> } = {},
): Promise<GitResult> {
  throwIfAborted(signal);
  const globalArgs = [
    "--no-pager",
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false",
    "-c", "protocol.allow=never",
    "-c", "submodule.recurse=false",
    "-c", "fetch.recurseSubmodules=false",
    "-c", "gc.auto=0",
    "-c", "maintenance.auto=false",
    ...(options.gitDir ? [`--git-dir=${options.gitDir}`] : []),
    ...args,
  ];
  return new Promise<GitResult>((resolveRun, reject) => {
    const child = spawn(findGit(), globalArgs, {
      cwd,
      env: gitEnvironment(options.env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let aborted = false;
    let overflow = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const append = (which: "stdout" | "stderr", chunk: string) => {
      if (which === "stdout") stdout += chunk;
      else stderr += chunk;
      if (stdout.length + stderr.length > MAX_GIT_OUTPUT) {
        overflow = true;
        child.kill("SIGKILL");
      }
    };
    child.stdout.setEncoding("utf8").on("data", chunk => append("stdout", chunk));
    child.stderr.setEncoding("utf8").on("data", chunk => append("stderr", chunk));

    const finish = (error?: Error, result?: GitResult) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (killTimer) clearTimeout(killTimer);
      if (error) reject(error);
      else resolveRun(result!);
    };
    const onAbort = () => {
      aborted = true;
      try { child.kill("SIGTERM"); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 500);
      killTimer.unref?.();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.once("error", (error) => finish(error));
    child.once("close", (code) => {
      if (aborted || signal.aborted) finish(abortError(signal));
      else if (overflow) finish(new Error("Git 输出超过大小限制，操作已中止。"));
      else finish(undefined, { code: code ?? 1, stdout, stderr });
    });
  });
}

function gitFailure(label: string, result: GitResult): Error {
  const detail = cleanText(result.stderr || result.stdout);
  return new Error(detail ? `${label}：${detail}` : label);
}

async function inspectRepo(cwd: string, signal: AbortSignal): Promise<RepoInfo> {
  const topLevel = await runGit(["rev-parse", "--show-toplevel"], cwd, signal);
  if (topLevel.code !== 0) {
    throw new Error("当前 cwd 不是本地 Git 工作树根目录，拒绝操作。");
  }
  const top = topLevel.stdout.replace(/\r?\n$/, "");
  const topReal = realDirectory(top);
  const cwdReal = realDirectory(cwd);
  if (!topReal || !cwdReal || topReal !== cwdReal) {
    throw new Error("当前 cwd 不是 Git 仓库根目录，拒绝创建或检查独立工作树。");
  }
  // Checkout and status may otherwise execute configured clean/smudge programs.
  const filters=await runGit(["config","--includes","--name-only","--get-regexp","^filter[.].*[.](clean|smudge|process)$"],cwd,signal);
  if(filters.code!==1)throw new Error("仓库存在外部过滤器或配置无法核验，未操作工作树。");
  const bare = await runGit(["rev-parse", "--is-bare-repository"], cwd, signal);
  if (bare.code !== 0 || bare.stdout.trim() !== "false") {
    throw new Error("裸仓库不能作为工作树根目录。");
  }
  let common = await runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd, signal);
  let commonRaw = common.stdout.replace(/\r?\n$/, "");
  if (common.code !== 0 || !commonRaw) {
    common = await runGit(["rev-parse", "--git-common-dir"], cwd, signal);
    if (common.code !== 0) throw gitFailure("无法读取 Git 公共目录", common);
    commonRaw = resolve(cwd, common.stdout.replace(/\r?\n$/, ""));
  }
  const commonDir = realDirectory(commonRaw);
  if (!commonDir) throw new Error("Git 公共目录不存在或无法核实。");

  let objects = await runGit(["rev-parse", "--path-format=absolute", "--git-path", "objects"], cwd, signal);
  let objectsRaw = objects.stdout.replace(/\r?\n$/, "");
  if (objects.code !== 0 || !objectsRaw) {
    objects = await runGit(["rev-parse", "--git-path", "objects"], cwd, signal);
    if (objects.code !== 0) throw gitFailure("无法读取 Git 对象目录", objects);
    objectsRaw = resolve(cwd, objects.stdout.replace(/\r?\n$/, ""));
  }
  const objectsDir = realDirectory(objectsRaw);
  if (!objectsDir) throw new Error("Git 对象目录不存在或无法核实。");

  const format = await runGit(["rev-parse", "--show-object-format"], cwd, signal);
  const objectFormat = format.code === 0 && ["sha1", "sha256"].includes(format.stdout.trim())
    ? format.stdout.trim()
    : "sha1";
  return { root: topReal, commonDir, objectFormat, objectsDir };
}

async function headCommit(cwd: string, signal: AbortSignal): Promise<string> {
  const result = await runGit(["rev-parse", "--verify", "HEAD^{commit}"], cwd, signal);
  const commit = result.stdout.trim();
  if (result.code !== 0 || !COMMIT.test(commit)) {
    throw new Error("仓库没有可用的已提交 HEAD，未创建工作树。");
  }
  return commit;
}

// Review only named, committed blobs. Do not stage anything, run filters or copy a dirty worktree.
export async function trialBase(root:string, paths:string[], signal:AbortSignal) {
  const repo=await inspectRepo(root,signal);
  const head=await headCommit(root,signal);
  const listing=await runGit(["--literal-pathspecs","ls-tree","-z",head,"--",...paths],root,signal);
  const blobs=new Map<string,string>();
  for(const item of listing.stdout.split("\0").filter(Boolean)){
    const row=/^100(?:644|755) blob ([0-9a-f]+)\t(.+)$/.exec(item);
    if(!row)throw Error("只支持明确指定的普通 Git 文件。");
    blobs.set(row[2]!,row[1]!);
  }
  if(listing.code!==0 || paths.some(p=>!blobs.has(p)))throw Error("盲测文件未全部纳入 HEAD。");
  const read=()=>{
    let bytes=0;
    return paths.map(path=>{
      const full=join(root,path);
      const st=lstatSync(full);
      if(!st.isFile()||st.nlink!==1||realpathSync(full)!==full||(bytes+=st.size)>46000)throw Error("文件过大、包含链接或范围不明确。");
      const content=readFileSync(full);
      const oid=createHash(repo.objectFormat).update("blob "+content.length+"\0").update(content).digest("hex");
      if(oid!==blobs.get(path))throw Error("指定文件与已提交版本不一致，未覆盖任何改动。");
      const text=content.toString("utf8");
      if(text.includes("\0")||!Buffer.from(text).equals(content))throw Error("只接受 UTF-8 文本。");
      return {path,text};
    });
  };
  return {head,files:read(),read,async verify(){
    if(await headCommit(root,signal)!==head)throw Error("盲测基线已经变化。");
    read();
  }};
}

export async function trialPatch(dir:string,side:"A"|"B",signal:AbortSignal){
  const diff=await runGit(["diff","--no-index","--no-prefix","--no-ext-diff","--no-textconv",
    "--no-color","--no-renames","--","base",side],dir,signal);
  if(diff.code!==1 || !diff.stdout.startsWith("diff --git "))throw Error("无法生成可核验的候选补丁。");
  return diff.stdout;
}

function worktreeBase(root: string): string {
  const parent = dirname(root);
  const label = basename(root);
  if (parent === root || !label) throw new Error("不能在文件系统根目录创建独立工作树。");
  return join(parent, `${label}-worktrees`);
}

function worktreePath(root: string, name: string): string {
  return join(worktreeBase(root), name);
}

function checkOwnedDir(path: string, create: boolean): boolean {
  let stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && create) {
    mkdirSync(path, { mode: 0o700 });
    stat = lstatSync(path);
  }
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0 ||
      realpathSync(path) !== path) {
    throw new Error("工作树目标目录不安全（符号链接、权限或所有者不符）。");
  }
  return true;
}

function ensureWorktreeBase(root: string): string {
  const base = worktreeBase(root);
  checkOwnedDir(base, true);
  return base;
}

function assertTargetAbsent(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })) {
    throw new Error(`工作树路径已存在，拒绝覆盖或接管：${path}`);
  }
}

function registryEntries(commonDir: string, create: boolean): string | null {
  const state = join(commonDir, "baocode-worktrees");
  if (!checkOwnedDir(state, create)) return null;
  const entries = join(state, "entries");
  return checkOwnedDir(entries, create) ? entries : null;
}

function recordFile(entries: string, name: string): string {
  return join(entries, `${createHash("sha256").update(name).digest("hex")}.json`);
}

function validateRecord(value: unknown): WorktreeRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("允许名单记录无效。");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const expected = ["base", "commonDir", "createdAt", "name", "path", "root", "version"];
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new Error("允许名单记录包含未知或缺失字段。");
  }
  if (record.version !== 1 || typeof record.name !== "string" || !simpleName(record.name) ||
      !validPath(record.root) || !validPath(record.path) || !validPath(record.commonDir) ||
      typeof record.base !== "string" || !COMMIT.test(record.base) ||
      typeof record.createdAt !== "string" || record.createdAt.length > 64 ||
      !Number.isFinite(Date.parse(record.createdAt))) {
    throw new Error("允许名单记录字段无效。");
  }
  return record as unknown as WorktreeRecord;
}

function loadRecordFile(path: string): WorktreeRecord {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0 ||
      stat.size <= 0 || stat.size > 16_384) {
    throw new Error("工作树允许名单文件不安全或已损坏。");
  }
  return validateRecord(JSON.parse(readFileSync(path, "utf8")));
}

function readRecord(commonDir: string, name: string): WorktreeRecord | undefined {
  const entries = registryEntries(commonDir, false);
  if (!entries) return undefined;
  const path = recordFile(entries, name);
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
  const record = loadRecordFile(path);
  if (record.name !== name || recordFile(entries, record.name) !== path) {
    throw new Error("工作树允许名单记录与名称不符。");
  }
  return record;
}

function listRecords(root: string, commonDir: string): WorktreeRecord[] {
  const entries = registryEntries(commonDir, false);
  if (!entries) return [];
  const names = readdirSync(entries).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
  if (names.length > MAX_RECORDS * 2) throw new Error("工作树允许名单过大，拒绝读取。");
  const records: WorktreeRecord[] = [];
  for (const file of names) {
    try {
      const record = loadRecordFile(join(entries, file));
      if (
        record.root === root &&
        record.commonDir === commonDir &&
        record.path === worktreePath(root, record.name) &&
        recordFile(entries, record.name) === join(entries, file)
      ) records.push(record);
    } catch {
      // A malformed or foreign record must never grant access.
    }
  }
  return records.sort((left, right) => left.name.localeCompare(right.name));
}

function writeRecord(commonDir: string, record: WorktreeRecord): void {
  const entries = registryEntries(commonDir, true)!;
  const path = recordFile(entries, record.name);
  if (lstatSync(path, { throwIfNoEntry: false })) {
    throw new Error("该名称的工作树已存在，未覆盖允许名单。");
  }
  const temp = join(entries, `.${createHash("sha256").update(record.name).digest("hex")}-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    linkSync(temp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("该名称的工作树已存在，未覆盖允许名单。");
    }
    throw error;
  } finally {
    try { unlinkSync(temp); } catch {}
  }
}

async function registeredWorktrees(root: string, signal: AbortSignal): Promise<string[]> {
  const result = await runGit(["worktree", "list", "--porcelain", "-z"], root, signal);
  if (result.code !== 0) throw gitFailure("无法读取 Git 工作树清单", result);
  return result.stdout.split("\0").filter((field) => field.startsWith("worktree ")).map((field) => field.slice(9));
}

async function verifyWorktree(root: string, info: RepoInfo, path: string, signal: AbortSignal): Promise<void> {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) {
    throw new Error("工作树路径不是已核实真实目录（含符号链接或路径越界），拒绝操作。");
  }
  if (!(await registeredWorktrees(root, signal)).includes(path)) {
    throw new Error("目标不是当前仓库允许的 Git 工作树，拒绝操作陌生工作树。");
  }
  const target = await inspectRepo(path, signal);
  if (target.root !== path || target.commonDir !== info.commonDir) {
    throw new Error("工作树真实路径或 Git 公共目录与允许名单不符，拒绝越界操作。");
  }
}

async function gitStatus(cwd: string, signal: AbortSignal): Promise<string[]> {
  const result = await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], cwd, signal);
  if (result.code !== 0) throw gitFailure("无法读取工作区状态", result);
  const tokens = result.stdout.split("\0");
  const files: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (!token || token.length < 4 || token[2] !== " ") continue;
    const status = token.slice(0, 2);
    files.push(cleanText(token.slice(3), 160) || "?");
    if (/[RC]/.test(status)) index++;
  }
  return [...new Set(files)];
}

async function isAncestor(root: string, ancestor: string, descendant: string, signal: AbortSignal): Promise<boolean> {
  const result = await runGit(["merge-base", "--is-ancestor", ancestor, descendant], root, signal);
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw gitFailure("无法检查工作树基线", result);
}

async function mergePreflight(
  info: RepoInfo,
  left: string,
  right: string,
  signal: AbortSignal,
): Promise<{ conflicts: string[]; error?: string }> {
  if (left === right) return { conflicts: [] };
  const base = await runGit(["merge-base", left, right], info.root, signal);
  if (base.code === 1) return { conflicts: [], error: "两个提交没有共同祖先，无法自动合并预检。" };
  if (base.code !== 0) throw gitFailure("无法计算合并基线", base);

  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "geminidock-worktree-check-")));
  try {
    const gitDir = join(scratch, "git");
    mkdirSync(join(gitDir, "objects", "info"), { recursive: true, mode: 0o700 });
    mkdirSync(join(gitDir, "refs"), { recursive: true, mode: 0o700 });
    mkdirSync(join(gitDir, "info"), { mode: 0o700 });
    if (BAD_TEXT.test(info.objectsDir)) throw new Error("Git 对象路径包含不安全字符。");
    writeFileSync(join(gitDir, "objects", "info", "alternates"), `${info.objectsDir}\n`, { mode: 0o600 });
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/baocode-preflight\n", { mode: 0o600 });
    const extension = info.objectFormat === "sha256" ? "[extensions]\n\tobjectFormat = sha256\n" : "";
    writeFileSync(
      join(gitDir, "config"),
      `[core]\n\trepositoryformatversion = 0\n\tbare = true\n${extension}`,
      { mode: 0o600 },
    );
    const result = await runGit(
      ["merge-tree", "--write-tree", "--name-only", "-z", left, right],
      info.root,
      signal,
      { gitDir },
    );
    if (result.code > 1) throw gitFailure("Git 合并预检失败", result);
    const fields = result.stdout.split("\0");
    const tree = fields.shift() ?? "";
    if (!COMMIT.test(tree)) throw new Error("Git 合并预检输出无效。");
    const empty = fields.indexOf("");
    const conflictFields = (empty >= 0 ? fields.slice(0, empty) : fields).filter(Boolean);
    const conflicts = [...new Set(conflictFields.map((file) => cleanText(file, 160) || "未命名文件"))];
    if (result.code === 1) {
      if (conflicts.length) return { conflicts };
      const detail = cleanText(result.stdout.slice(tree.length + 1), 160);
      return { conflicts: [detail || "存在合并冲突"] };
    }
    return { conflicts: [] };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function dirtySummary(files: string[]): string {
  if (!files.length) return "无";
  return `${files.length} 个（${files.slice(0, 12).join("、")}${files.length > 12 ? "…" : ""}）`;
}

async function listWorktrees(ctx: KernelSessionContext, signal: AbortSignal): Promise<string> {
  const scope = captureScope(ctx);
  const info = await inspectRepo(scope.realCwd, signal);
  assertScope(ctx, scope);
  const records = listRecords(info.root, info.commonDir);
  if (!records.length) return "还没有由 BaoCode 创建的独立工作树。";
  return [
    `独立工作树（仓库：${info.root}）`,
    ...records.map((record) =>
      `- ${record.name} | ${record.path} | 创建基线 ${record.base.slice(0, 8)} | ${record.createdAt}`),
  ].join("\n");
}

async function createWorktree(
  ctx: KernelSessionContext,
  name: string,
  input: string,
  signal: AbortSignal,
  approve: Approve,
): Promise<string> {
  const scope = captureScope(ctx);
  if (scope.approvesAll || scope.workspaceApprovesAll) {
    throw new Error("需要用户逐次手动确认，自动批准模式不允许创建工作树。");
  }
  const info = await inspectRepo(scope.realCwd, signal);
  const base = await headCommit(info.root, signal);
  if (readRecord(info.commonDir, name)) throw new Error("该名称的工作树已存在，未重复创建。");
  if (listRecords(info.root, info.commonDir).length >= MAX_RECORDS) {
    throw new Error(`独立工作树数量已达上限 ${MAX_RECORDS}，未创建。`);
  }
  const baseDir = worktreeBase(info.root);
  if (lstatSync(baseDir, { throwIfNoEntry: false })) checkOwnedDir(baseDir, false);
  const target = worktreePath(info.root, name);
  assertTargetAbsent(target);
  assertScope(ctx, scope);

  const detail = [
    `仓库根目录（真实路径）：${info.root}`,
    `新工作树路径：${target}`,
    `创建基线：${base}（仅已提交 HEAD）`,
    "操作：创建 detached Git worktree；不复制原工作区未提交、暂存或未跟踪内容；不创建或切换分支。",
    "安全限制：禁用 Git 钩子与 fsmonitor，禁止 Git 协议联网；本命令不合并或删除现有工作树。",
    "创建后可在独立 BaoCode 任务中打开上述路径并行工作。",
    `原始请求：${cleanText(input)}`,
  ].join("\n");
  let allowed = false;
  try {
    allowed = await approve(`创建独立 Git 工作树：${name}`, detail, signal);
  } catch (error) {
    if (signal.aborted) throw abortError(signal);
    throw error;
  }
  throwIfAborted(signal);
  assertScope(ctx, scope);
  if (allowed !== true) return "未创建：用户未批准或已取消该工作树。";

  const currentInfo = await inspectRepo(scope.realCwd, signal);
  const currentHead = await headCommit(currentInfo.root, signal);
  if (
    currentInfo.root !== info.root ||
    currentInfo.commonDir !== info.commonDir ||
    currentInfo.objectFormat !== info.objectFormat ||
    currentHead !== base
  ) {
    throw new Error("确认期间仓库根目录或已提交 HEAD 基线已变化，未创建工作树。");
  }
  if (readRecord(currentInfo.commonDir, name)) throw new Error("该名称的工作树已存在，未重复创建。");
  if (listRecords(currentInfo.root, currentInfo.commonDir).length >= MAX_RECORDS) {
    throw new Error(`独立工作树数量已达上限 ${MAX_RECORDS}，未创建。`);
  }
  assertScope(ctx, scope);
  throwIfAborted(signal);
  ensureWorktreeBase(currentInfo.root);
  assertTargetAbsent(target);
  assertScope(ctx, scope);
  throwIfAborted(signal);

  const added = await runGit(["worktree", "add", "--detach", "--quiet", target, base], currentInfo.root, signal);
  if (added.code !== 0) throw gitFailure("Git 创建工作树失败，未写入允许名单", added);
  await verifyWorktree(currentInfo.root, currentInfo, target, signal);
  const createdHead = await headCommit(target, signal);
  if (createdHead !== base) throw new Error("新工作树 HEAD 与确认基线不符，未写入允许名单。");
  writeRecord(currentInfo.commonDir, {
    version: 1,
    name,
    root: currentInfo.root,
    path: target,
    base,
    commonDir: currentInfo.commonDir,
    createdAt: new Date().toISOString(),
  });
  assertScope(ctx, scope);
  return [
    `已创建独立工作树：${name}`,
    `工作树路径：${target}`,
    `创建基线：${base}`,
    "说明：仅检出已提交 HEAD，未复制原工作区未提交内容；已禁用钩子与自动联网，未合并或切换原分支。",
  ].join("\n");
}

async function checkWorktree(ctx: KernelSessionContext, name: string, signal: AbortSignal): Promise<string> {
  const scope = captureScope(ctx);
  const info = await inspectRepo(scope.realCwd, signal);
  assertScope(ctx, scope);
  const record = readRecord(info.commonDir, name);
  if (!record) throw new Error("该名称不在允许名单中，拒绝检查陌生工作树。");
  const expectedPath = worktreePath(info.root, name);
  if (
    record.root !== info.root ||
    record.commonDir !== info.commonDir ||
    record.path !== expectedPath ||
    !record.path.startsWith(`${worktreeBase(info.root)}/`)
  ) {
    throw new Error("工作树允许名单与当前仓库、真实路径或目标目录不符，拒绝越界操作。");
  }
  await verifyWorktree(info.root, info, expectedPath, signal);
  assertScope(ctx, scope);

  const mainHead = await headCommit(info.root, signal);
  const workHead = await headCommit(expectedPath, signal);
  const mainStatus = await gitStatus(info.root, signal);
  const workStatus = await gitStatus(expectedPath, signal);
  const baseStillAncestor = await isAncestor(info.root, record.base, workHead, signal);
  const merge = await mergePreflight(info, mainHead, workHead, signal);
  assertScope(ctx, scope);

  const baselineChanged = mainHead !== record.base || !baseStillAncestor;
  const baseline = baselineChanged
    ? `基线已变化（创建时 ${record.base.slice(0, 8)}；主目录 ${mainHead.slice(0, 8)}；工作树包含创建基线：${baseStillAncestor ? "是" : "否"}）`
    : `基线未变化（创建时 ${record.base.slice(0, 8)}）`;
  const conflicts = merge.error
    ? merge.error
    : merge.conflicts.length
      ? `发现 ${merge.conflicts.length} 个：${merge.conflicts.join("、")}`
      : "无";
  const needsAttention = !!merge.error || merge.conflicts.length > 0 || workStatus.length > 0 || mainStatus.length > 0;
  return [
    `工作树合并预检：${name}（只读，未合并）`,
    `工作树路径：${expectedPath}`,
    `提交：主目录 ${mainHead.slice(0, 8)}；工作树 ${workHead.slice(0, 8)}`,
    baseline,
    `未提交变更：工作树${dirtySummary(workStatus)}；主目录${dirtySummary(mainStatus)}`,
    `合并冲突：${conflicts}`,
    `结论：${needsAttention ? "请先人工处理未提交变更、基线变化或冲突" : "未发现已提交内容之间的合并冲突"}。本命令未合并、未删除或改动工作树，也未切换分支。`,
  ].join("\n");
}

export async function worktrees(
  ctx: KernelSessionContext,
  input: string,
  signal: AbortSignal,
  approve: Approve,
): Promise<string> {
  if (typeof input !== "string" || BAD_TEXT.test(input)) throw new Error(USAGE);
  const trimmed = input.trim();
  if (!trimmed || trimmed === "list") return await listWorktrees(ctx, signal);
  const parsed = /^(new|check)\s+(\S+)$/.exec(trimmed);
  if (!parsed) throw new Error(USAGE);
  const [, action, rawName] = parsed as unknown as [string, "new" | "check", string];
  const name = checkedName(rawName);
  return action === "new"
    ? await createWorktree(ctx, name, trimmed, signal, approve)
    : await checkWorktree(ctx, name, signal);
}
