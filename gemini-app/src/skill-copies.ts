import { createHash } from "node:crypto";
import {
  chmodSync, cpSync, lstatSync, mkdirSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, mkdtempSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { ForeignBrief, ForeignBriefCommand } from "@baocode/kernel-sdk";
import type { Skill } from "./abilities";

export interface SkillCopyOptions {
  cwd?: string;
  base?: string;
  switches?: Record<string, unknown>;
  workspaceOwnPrompt?: boolean;
}

export interface SkillPreparation {
  folder: string;
  skills: Skill[];
  failed: { name: string; reason: string }[];
  notes: string[];
}

const DEFAULT_BASE = join(tmpdir(), "baocode-gemini-app", "skills-v3");
const NAME_RE = /^[\p{L}\p{N}_][\p{L}\p{N}._:-]{0,127}$/u;
const RESERVED_COMMANDS = new Set(["context", "compact", "l2", "l3", "mcp", "native-mcp", "fast", "recover", "colleagues", "jobs", "host-tools","worktrees","duel"]);
const MAX_SKILL_BYTES = 32 * 1024 * 1024;
const MAX_SKILL_FILES = 2000;
const MAX_SKILL_DEPTH = 8;
const TEMPLATE_ENV = /^\.env\.(?:example|sample|template|dist)$/i;
const SENSITIVE_NAME = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(?:\.(?:json|yaml|yml|ini|toml))?|secrets?(?:\.(?:json|yaml|yml|ini|toml|txt|md))?|id_(?:rsa|ed25519|ecdsa)|authorized_keys)$/i;
const SENSITIVE_EXT = /\.(?:pem|key|p12|pfx|keystore|jks|kdbx)$/i;
const SENSITIVE_DIR = /^(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.password-store|Keychains)$/i;
const SENSITIVE_PATH_PART = /(?:^|\/)(?:Library\/Keychains|\.config\/gh|\.config\/gcloud|\.codex\/auth\.json|\.gemini\/oauth_creds\.json)(?:\/|$)/i;

function stripFrontmatter(raw: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(raw);
  return match ? raw.slice(match[0].length).trimStart() : raw;
}

export function disabledSkillNames(switches?: Record<string, unknown>, manual = false): Set<string> {
  const out = new Set<string>();
  if (!switches || typeof switches !== "object") return out;
  const listed = switches["claudeCode.disabledSkills"];
  if (Array.isArray(listed)) {
    for (const name of listed) if (typeof name === "string" && name.trim()) out.add(name.trim().toLowerCase());
  }
  const overrides = switches.skillOverrides;
  if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
    for (const [name, value] of Object.entries(overrides)) {
      if (value === "off" || (!manual && (value === "user-invocable-only" || value === "name-only"))) {
        out.add(name.trim().toLowerCase());
      }
    }
  }
  return out;
}

function frontFlag(text: string, key: string): boolean | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text.slice(0, 8192));
  if (!match) return undefined;
  for (const line of match[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv || kv[1] !== key) continue;
    const value = kv[2]!.trim().replace(/^["']|["']$/g, "").toLowerCase();
    if (value === "true" || value === "yes") return true;
    if (value === "false" || value === "no") return false;
  }
  return undefined;
}

function isSensitiveName(name: string): boolean {
  if (TEMPLATE_ENV.test(name)) return false;
  return SENSITIVE_NAME.test(name) || SENSITIVE_EXT.test(name);
}

function sensitivePath(path: string): boolean {
  if (SENSITIVE_PATH_PART.test(path)) return true;
  const parts = resolve(path).split(sep).filter(Boolean);
  return parts.some(part => SENSITIVE_DIR.test(part) || isSensitiveName(part));
}

/** Top-level directory link is resolved; nested links, hard links and credentials are refused. */
function inspectSkillDir(sourceDir: string): string {
  const root = realpathSync(sourceDir);
  if (root === "/" || root === homedir() || dirname(root) === root) throw Error("Skill folder is not isolated");
  if (sensitivePath(root)) throw Error("Skill folder touches a sensitive path");
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.uid !== process.getuid!()) throw Error("Skill folder is not a private directory");
  let totalBytes = 0;
  let files = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_SKILL_DEPTH) throw Error("Skill folder is nested too deeply");
    const realDir = realpathSync(dir);
    if (realDir !== root && !realDir.startsWith(root + sep)) throw Error("Skill folder escapes through a link");
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (sensitivePath(full)) throw Error(`Skill contains a sensitive item (${entry})`);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) throw Error(`Nested symbolic link is refused (${entry})`);
      if (stat.isDirectory()) {
        if (entry === "node_modules" || entry === ".git") continue;
        if (stat.uid !== process.getuid!()) throw Error(`Unowned folder (${entry})`);
        walk(full, depth + 1);
      } else if (stat.isFile()) {
        if (stat.nlink !== 1 || stat.uid !== process.getuid!()) throw Error(`Linked or unowned file (${entry})`);
        totalBytes += stat.size;
        files++;
        if (files > MAX_SKILL_FILES || totalBytes > MAX_SKILL_BYTES) throw Error("Skill is too large to copy safely");
      } else {
        throw Error(`Special file is refused (${entry})`);
      }
    }
  };
  walk(root, 0);
  const skillFile = join(root, "SKILL.md");
  const skillStat = lstatSync(skillFile, { throwIfNoEntry: false });
  if (!skillStat?.isFile() || skillStat.nlink !== 1) throw Error("SKILL.md must be a regular file");
  // Only explicit Markdown links to bundled files. No shell expansion, network or dependency installation.
  for (const link of readFileSync(skillFile,"utf8").matchAll(/\]\(<?((?:\.\/)?(?:scripts|references|assets)\/[^\s)>?#]+)/g)) {
    const path=decodeURIComponent(link[1]!);
    if (path.split("/").some(part=>["..",".git","node_modules"].includes(part)) || path.includes("\\") || path.includes("\0")) {
      throw Error("Bundled dependency escapes the skill copy");
    }
    const stat=lstatSync(join(root,path),{throwIfNoEntry:false});
    if (!stat || stat.isSymbolicLink()) throw Error("Missing skill dependency");
  }
  return root;
}

function copyTree(source: string, target: string, root: string) {
  const stat = lstatSync(source);
  if (source !== root && (sensitivePath(source) || stat.uid!==process.getuid!())) throw Error("Unsafe skill entry");
  if (stat.isDirectory()) {
    if (source !== root && [".git","node_modules"].includes(basename(source))) return;
    mkdirSync(target, { recursive: true, mode: 0o700 });
    chmodSync(target, 0o700);
    for (const entry of readdirSync(source)) copyTree(join(source, entry), join(target, entry), root);
    return;
  }
  if (!stat.isFile() || stat.nlink !== 1) throw Error("Refusing non-regular file during copy");
  cpSync(source, target, { force: false, errorOnExist: true, dereference: false });
  chmodSync(target, 0o600 | (stat.mode & 0o100));
}

function treeDigest(dir: string, staged=false): string {
  const hash = createHash("sha256");
  const walk = (current: string, prefix: string) => {
    for (const entry of readdirSync(current).sort()) {
      if (entry === "node_modules" || entry === ".git") {
        if (staged) throw Error("Unexpected directory in skill copy");
        continue;
      }
      const full = join(current, entry);
      const stat = lstatSync(full);
      if (staged && (stat.uid!==process.getuid!() || stat.mode&0o077)) throw Error("Unsafe skill copy permissions");
      if (stat.isSymbolicLink() || !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) throw Error("Invalid link in skill copy");
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (stat.isDirectory()) {
        hash.update(`D:${rel}\0`);
        walk(full, rel);
      } else {
        hash.update([rel,stat.size,stat.mode&0o100].join("\0")+"\0");
        hash.update(readFileSync(full));
      }
    }
  };
  walk(dir, "");
  return hash.digest("hex");
}

function safeRoot(folder: string): string {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const stat = lstatSync(folder);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid!()) {
    throw Error("Invalid skills destination directory");
  }
  chmodSync(folder, 0o700);
  return realpathSync(folder);
}

function stageSkill(root: string, name: string, source: string, digest: string) {
  const target = join(root, name);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isDirectory()) throw Error("Invalid skill copy");
    if (treeDigest(target,true) === digest) return target;
  }
  const temp = mkdtempSync(join(root, ".stage-"));
  try {
    copyTree(source, temp, source);
    if (treeDigest(temp,true) !== digest) throw Error("Skill changed during copy");
    if (existing) rmSync(target, {recursive:true});
    try { renameSync(temp,target); } catch(error) {
      if (!lstatSync(target).isDirectory() || treeDigest(target,true) !== digest) throw error;
    }
    return target;
  } finally { rmSync(temp, {recursive:true,force:true}); }
}

interface CandidateSkill {
  name: string;
  path: string;
  description?: string;
  manual: boolean;
}

function briefSkills(brief: ForeignBrief | undefined, options: SkillCopyOptions): CandidateSkill[] {
  if (!brief || brief.ownPrompt || options.workspaceOwnPrompt) return [];
  const off = disabledSkillNames(options.switches);
  const listed: CandidateSkill[] = [];
  const seen = new Set<string>();
  for (const skill of brief.skills ?? []) {
    if (!skill || typeof skill.name !== "string" || !NAME_RE.test(skill.name)) continue;
    if (!skill.path || typeof skill.path !== "string" || basename(skill.path) !== "SKILL.md") continue;
    const key = skill.name.toLowerCase();
    if (off.has(key)) continue;
    listed.push({ name: skill.name, path: skill.path, description: skill.description, manual: false });
    if (!seen.has(key)) seen.add(key);
  }
  // Host's own staged skills (brief.skillsDirectory): feature/plugin skills not already in brief.skills.
  if (typeof brief.skillsDirectory === "string" && brief.skillsDirectory.trim()) {
    try {
      const stagedRoot = realpathSync(brief.skillsDirectory);
      for (const dir of readdirSync(stagedRoot).sort()) {
        const key = dir.toLowerCase();
        if (!NAME_RE.test(dir) || off.has(key) || seen.has(key) || dir.startsWith(".")) continue;
        const skillPath = join(stagedRoot, dir, "SKILL.md");
        const st = lstatSync(skillPath, { throwIfNoEntry: false });
        if (!st?.isFile() || st.nlink !== 1) continue;
        const text = readFileSync(skillPath, "utf8");
        if (frontFlag(text, "disable-model-invocation") === true) continue;
        seen.add(key);
        listed.push({ name: dir, path: skillPath, description: extractDescription(text), manual: false });
      }
    } catch { /* Missing or unreadable staged directory only skips staged extras. */ }
  }
  // Manual-only skills are kept separate and only execute when the user explicitly types /name.
  if (Array.isArray(brief.commands)) {
    const blocked = disabledSkillNames(options.switches, true);
    for (const cmd of brief.commands) {
      if (!cmd || cmd.isSkill === false || typeof cmd.name !== "string" || !NAME_RE.test(cmd.name)) continue;
      const key = cmd.name.toLowerCase();
      if (RESERVED_COMMANDS.has(key) || blocked.has(key) || seen.has(key)) continue;
      if (!cmd.path || typeof cmd.path !== "string" || basename(cmd.path) !== "SKILL.md") continue;
      seen.add(key);
      listed.push({ name: cmd.name, path: cmd.path, description: cmd.description, manual: true });
    }
  }
  return listed;
}

export async function prepareSkills(
  briefInput: unknown,
  options: SkillCopyOptions = {},
): Promise<SkillPreparation> {
  const brief = (briefInput ?? undefined) as ForeignBrief | undefined;
  const failed: { name: string; reason: string }[] = [];
  const skills: Skill[] = [];
  const notes: string[] = [];
  const entries = briefSkills(brief, options);
  if (!entries.length) {
    return { folder: DEFAULT_BASE, skills, failed, notes };
  }

  const base = options.base ?? DEFAULT_BASE;
  // Refuse a caller-supplied base directory that is itself a symlink to elsewhere.
  if (lstatSync(base, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("Skills base directory must not be a symlink");
  const workspaceKey = createHash("sha256").update(options.cwd ?? "").digest("hex");
  const workspaceRoot = safeRoot(join(base, workspaceKey));
  const firstSource = new Map<string, string>();
  const prepared: { entry: CandidateSkill; cleanSource: string; digest: string; rawText: string }[] = [];

  for (const entry of entries) {
    if (entry.manual) {
      notes.push(`手动技能 /${entry.name} 仅在用户明确输入该命令时加载。`);
      continue;
    }
    const key = entry.name.toLowerCase();
    try {
      const sourceReal = realpathSync(dirname(entry.path));
      if (firstSource.has(key)) {
        if (firstSource.get(key) === sourceReal) continue;
        failed.push({ name: entry.name, reason: "同名技能冲突，保留先前版本，未覆盖" });
        notes.push(`同名技能 ${entry.name} 存在多个不同来源，已保留第一个并跳过其余，未互相覆盖。`);
        continue;
      }
      firstSource.set(key, sourceReal);
      const linkStat = lstatSync(entry.path);
      if (!linkStat.isFile() || linkStat.nlink !== 1) throw Error("SKILL.md 是链接或硬链接，拒绝复制");
      // brief.skills / brief.commands / brief.skillsDirectory are host-authorized sources for this session.
      const cleanSource = inspectSkillDir(dirname(entry.path));
      const rawText = readFileSync(join(cleanSource, "SKILL.md"), "utf8");
      if (!entry.manual && frontFlag(rawText, "disable-model-invocation") === true) continue;
      const digest = treeDigest(cleanSource);
      prepared.push({ entry, cleanSource, digest, rawText });
    } catch (error) {
      recordFailure(entry.name, error, failed, notes);
    }
  }

  if (!prepared.length) {
    return { folder: join(workspaceRoot, "empty"), skills, failed, notes };
  }
  // The folder itself is the workspace + content-version scope, so <folder>/<name>/SKILL.md is always exact.
  const collectionDigest = createHash("sha256")
    .update(JSON.stringify(prepared.map(p => [p.entry.name, p.digest, p.entry.manual])))
    .digest("hex").slice(0, 24);
  const scopeRoot = safeRoot(join(workspaceRoot, collectionDigest));

  for (const { entry, cleanSource, digest, rawText } of prepared) {
    try {
      const target = stageSkill(scopeRoot, entry.name, cleanSource, digest);
      skills.push({
        name: entry.name,
        description: entry.description || extractDescription(rawText),
        path: join(target, "SKILL.md"),
      });
    } catch (error) {
      recordFailure(entry.name, error, failed, notes);
    }
  }
  return { folder: scopeRoot, skills, failed, notes };
}

function recordFailure(name: string, error: unknown, failed: { name: string; reason: string }[], notes: string[]) {
  if (failed.some(f => f.name === name)) return;
  const message = error instanceof Error ? error.message : String(error);
  const safeReason = /sensitive|Sensitive|链接|硬链接|linked|Symbolic|越界|outside|escape|敏感/.test(message)
    ? "涉及敏感文件、链接或越界路径，拒绝复制"
    : message==="Missing skill dependency" ? "缺少技能说明中引用的随附文件，已跳过该技能"
    : "复制或校验失败，已跳过该技能";
  failed.push({ name, reason: safeReason });
  notes.push(`技能 ${name} 未加载：${safeReason}`);
}

function extractDescription(text: string): string | undefined {
  const body = stripFrontmatter(text).split(/\r?\n/).map(line => line.replace(/^#+\s*/, "").trim()).find(Boolean);
  return body ? body.slice(0, 160) : undefined;
}

function splitArgs(raw: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

function expandCommandTemplate(command: ForeignBriefCommand, args: string, baseDir: string, skillDir: string, sessionId = "") {
  const raw = readFileSync(command.path, "utf8");
  let body = stripFrontmatter(raw.replace(/^\uFEFF/, ""));
  const words = splitArgs(args.trim());
  let used = false;
  body = body.replace(/\$\{CLAUDE_(PLUGIN_ROOT|SKILL_DIR|SESSION_ID)\}|\$ARGUMENTS(?:\[(\d+)\])?|\$(\d+)/g,
    (token, field: string | undefined, index: string | undefined, ordinal: string | undefined) => {
      if (field === "PLUGIN_ROOT") return token;
      if (field === "SKILL_DIR") return skillDir;
      if (field === "SESSION_ID") return sessionId;
      used = true;
      if (index !== undefined) return words[Number.parseInt(index, 10)] ?? "";
      if (ordinal !== undefined) return words[Number.parseInt(ordinal, 10) - 1] ?? "";
      return args.trim();
    });
  if (!used && args.trim()) body = `${body}\n\nARGUMENTS: ${args.trim()}`;
  return command.isSkill !== false
    ? `Base directory for this skill: ${baseDir}\n\n${body}`
    : body;
}

export function expandManualSkill(
  text: string,
  briefInput: unknown,
  options: SkillCopyOptions & { sessionId?: string } = {},
): string | null {
  const brief = (briefInput ?? undefined) as ForeignBrief | undefined;
  if (!brief || brief.ownPrompt || options.workspaceOwnPrompt) return null;
  const match = /^\s*\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  const args = (match[2] ?? "").trim();
  if (!NAME_RE.test(name) || RESERVED_COMMANDS.has(name)) return null;
  if (disabledSkillNames(options.switches, true).has(name)) return null;
  const command = Array.isArray(brief.commands)
    ? brief.commands.find(cmd => cmd && typeof cmd.name === "string" && cmd.name.toLowerCase() === name)
    : undefined;
  if (!command || !command.path || typeof command.path !== "string") return null;
  try {
    if (!command.path.endsWith(".md")) return null;
    const fileStat = lstatSync(command.path);
    if (!fileStat.isFile() || fileStat.nlink !== 1 || fileStat.size > MAX_SKILL_BYTES || sensitivePath(command.path)) return null;
    const raw = readFileSync(command.path, "utf8");
    if (frontFlag(raw, "user-invocable") === false) return null;
    if (command.isSkill !== false && basename(command.path) === "SKILL.md") {
      const source = inspectSkillDir(dirname(command.path));
      const digest = treeDigest(source);
      const key = createHash("sha256").update(JSON.stringify([options.cwd, options.sessionId, digest])).digest("hex");
      const base = options.base ?? DEFAULT_BASE;
      if (lstatSync(base, {throwIfNoEntry:false})?.isSymbolicLink()) return null;
      const root = safeRoot(join(base, "manual-" + key));
      const copy = stageSkill(root, command.name, source, digest);
      return expandCommandTemplate({...command, path:join(copy,"SKILL.md")}, args, copy, copy);
    }
    if (command.isSkill === false) {
      if (frontFlag(raw, "disable-model-invocation") !== true) return null;
      const sourceParent = realpathSync(dirname(command.path));
      return expandCommandTemplate(command, args, sourceParent, sourceParent);
    }
    return null;
  } catch {
    return null;
  }
}

/** Pure-text prompts from RTK/Ponytail do not mean their CLI hooks run inside Gemini's native terminal. */
export function hookAndToolNotes(briefInput: unknown, tools?: readonly string[] | null): string[] {
  const brief = (briefInput ?? {}) as Partial<ForeignBrief>;
  const notes: string[] = [];
  if (brief.ownPrompt) return notes;
  const corpus = [brief.instructions ?? "", ...(brief.files ?? []).map(f => f?.text ?? "")].join("\n");
  const toolSet = tools ? new Set(tools.map(t => t.toLowerCase())) : null;
  const hasTool = (name: string) => !toolSet || toolSet.has(name.toLowerCase()) || toolSet.has(`mcp__${name.toLowerCase()}`);
  if (/Command output here is condensed|\brtk\b/i.test(corpus)) {
    notes.push("环境说明：RTK 在本对话中没有运行自动钩子。Gemini 原生终端不经过宿主 CLI 的 PreToolUse 钩子，因此不能声称命令输出已做 RTK 压缩或声称已自动执行 rtk；如需压缩，先确认命令确实可用并显式调用。");
  }
  if (/Ponytail|ponytail/i.test(corpus)) {
    notes.push("环境说明：Ponytail 在本对话中仅按文字工作准则执行；其 CLI 钩子、状态栏和 `/ponytail-*` 命令展开不运行在 Gemini 原生任务里。请直接遵守当前文字中的代码简洁准则。");
  }
  if (toolSet && !hasTool("run_command") && !hasTool("bash")) {
    notes.push("环境说明：当前会话未声明可执行本机命令的工具，不要声称运行了脚本或测试。");
  }
  return notes;
}
