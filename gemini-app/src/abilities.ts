// What Gemini can use on this Mac besides its own tools, once it is told: the user's skills and MCP servers.
import { createHash } from "node:crypto";
import type { KernelSessionContext } from "@baocode/kernel-sdk";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/** A skill as BaoCode hands it over; `path` is that of its SKILL.md. */
export interface Skill {
  name: string;
  description?: string;
  path?: string;
}

/** It may write here without asking, too. */
export const MEDIA = join(tmpdir(), "baocode-gemini-app", "media");
export { sessionServers, sharedServers } from "./native-mcp";

export interface SessionRule {
  path: string;
  text: string;
  /** Higher wins when two rules conflict. Organization policy > nearer project rules > global user rules. */
  priority: number;
  scope: "managed" | "project" | "user" | "instructions";
  globs?: string[];
}

export type SessionRuleList = SessionRule[] & { notes?: string[] };

const inside = (root: string, candidate: string) => {
  try {
    const rel = relative(resolve(root), resolve(candidate));
    return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep));
  } catch {
    return false;
  }
};

function globsOf(text: string): string[] | undefined {
  const match = /^Applies to:\s*(.+)$/m.exec(text);
  if (!match) return undefined;
  const globs = match[1]!.split(/\s*,\s*/).map(s => s.trim()).filter(Boolean);
  return globs.length ? globs : undefined;
}

/**
 * Use only instructions passed to this session. The host's system prompt describes another agent's tools.
 * `MEMORY.md` indexes are never copied; conditional rules keep their globs; project rules outside this workspace
 * are dropped when a workspace root is known.
 */
export function sessionRules(
  ctx: Pick<KernelSessionContext, "brief" | "workspace"> & { cwd?: string },
): SessionRuleList {
  const { brief, workspace, cwd } = ctx;
  const ownPrompt = Boolean(brief?.ownPrompt || workspace?.ownPrompt);
  const notes: string[] = [];
  const workspaceRoots = [...new Set([
    ...(cwd ? [cwd] : []),
    ...(workspace?.folders ?? []),
    ...(brief?.folderInstructions !== false ? (brief?.directories ?? []) : []),
  ].filter(Boolean))];
  const allowedExtra = [
    ...(brief?.readable ?? []),
    join(homedir(), ".claude"),
    join(homedir(), ".codex"),
    join(homedir(), ".gemini"),
  ];
  const out: SessionRuleList = [];
  if (!ownPrompt) {
    const files = brief?.files ?? [];
    let projectPos = 0;
    const projectTotal = files.filter(file => (file.type === "project" || file.type === "local") &&
      (!workspaceRoots.length || workspaceRoots.some(root => inside(root, file.path)))).length;
    for (const file of files) {
      if (!file || typeof file.path !== "string" || typeof file.text !== "string") continue;
      if (/^memory\.md$/i.test(basename(file.path)) || !file.text.trim()) continue;
      const type = file.type || "project";
      const path = file.path;
      const inWorkspace = !workspaceRoots.length || workspaceRoots.some(root => inside(root, path));
      const inAllowed = inWorkspace || allowedExtra.some(root => inside(root, path)) ||
        (brief?.readable ?? []).some(filePath => resolve(filePath) === resolve(path));
      let priority = 100;
      let scope: SessionRule["scope"] = "project";
      if (type === "managed" || path.startsWith("/Library/Application Support/ClaudeCode/") || path.startsWith("/etc/claude-code/")) {
        priority = 300;
        scope = "managed";
      } else if (type === "project" || type === "local" || /^\.claude[\\/]rules/.test(relative(cwd ?? "/", path))) {
        if (!inAllowed && workspaceRoots.length) {
          notes.push("已排除工作区外规则。");
          continue;
        }
        projectPos++;
        priority = 200 + Math.round((projectPos / Math.max(projectTotal, 1)) * 50);
        scope = "project";
      } else {
        if (!inAllowed && !inside(homedir(), path)) continue;
        if (inside(homedir(), path) || inWorkspace) {
          priority = 100;
          scope = "user";
        } else {
          continue;
        }
      }
      const globs = globsOf(file.text);
      out.push({ path, text: file.text, priority, scope, ...(globs ? { globs } : {}) });
    }
    // Also record sibling differences for rules with the same file name or the same directory's AGENTS/CLAUDE/GEMINI files.
    const byBase = new Map<string, SessionRule[]>();
    for (const rule of out) {
      const base = basename(rule.path).toLowerCase();
      if (!base || !rule.path) continue;
      const group = byBase.get(base) ?? [];
      group.push(rule);
      byBase.set(base, group);
    }
    for (const [base, group] of byBase) {
      if (group.length < 2) continue;
      const sorted = [...group].sort((a, b) => b.priority - a.priority);
      const summary = sorted.map(r => `${r.path}（优先级 ${r.priority}，摘要 ${createHash("sha256").update(r.text).digest("hex").slice(0, 8)}）`).join(" > ");
      notes.push(`同名规则 ${base} 存在多个来源：冲突时按优先级从高到低执行（${summary}）。`);
    }
    const byDir = new Map<string, SessionRule[]>();
    for (const rule of out) {
      if (!/^(?:CLAUDE|AGENTS|GEMINI)(?:\.local)?\.md$/i.test(basename(rule.path))) continue;
      const dir = dirname(rule.path);
      const group = byDir.get(dir) ?? [];
      group.push(rule);
      byDir.set(dir, group);
    }
    for (const [dir, group] of byDir) {
      if (group.length < 2) continue;
      notes.push(`同一目录 ${dir} 同时加载了 ${group.map(r => basename(r.path)).join("、")}：按优先级 ${group.map(r => r.priority).join("/")} 顺序理解，后加载且优先级高者覆盖冲突项。`);
    }
  } else {
    notes.push("自定义提示模式（ownPrompt）已生效：仅使用本会话 instructions，不自动注入宿主文件规则或技能。");
  }
  const instructions = (brief?.instructions || workspace?.instructions)?.trim();
  if (instructions && !out.some(file => file.text.trim() === instructions)) {
    out.push({ path: "", text: instructions, priority: 250, scope: "instructions" });
  }
  if (!ownPrompt && brief?.instructions?.trim()) {
    notes.push("已合并自定义提示指令（instructions，优先级 250）：与宿主默认提示冲突时以此为准，但不能覆盖组织级安全策略。");
  }
  if (ownPrompt && instructions) notes.push("自定义提示指令已保留在规则末尾。");
  Object.defineProperty(out, "notes", { value: notes, enumerable: false, writable: true });
  return out;
}

/** Scope-only memory notice: never writes an index or another project's memories into the prompt. */
export function memoryScopeNote(brief?: { autoMemoryDir?: string; ownPrompt?: boolean }, tools?: readonly string[] | null): string {
  const visible = tools ? tools.filter(name => /memory|记忆/i.test(name)) : [];
  const allowed = visible.length
    ? `本会话工具声明中出现记忆相关工具（${visible.join("、")}），但检索、保存、忘记分别需要你的明确授权，且只能按当前项目范围检索。`
    : "未自动启用任何记忆写入或跨项目读取能力。";
  return `记忆范围：默认不注入 MEMORY.md 索引${brief?.autoMemoryDir ? "（已忽略宿主记忆目录索引）" : ""}，也不包含其它项目的记忆。${allowed}只比较授权范围与实际命中，绝不把整份索引写进对话。`;
}
