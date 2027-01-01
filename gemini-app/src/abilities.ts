// What Gemini can use on this Mac besides its own tools, once it is told: the user's skills and MCP servers.
import { createHash } from "node:crypto";
import type { KernelSessionContext } from "@baocode/kernel-sdk";
import { readFileSync, lstatSync, realpathSync, mkdirSync } from "node:fs";
import { cp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

/** A skill as BaoCode hands it over; `path` is that of its SKILL.md. */
export interface Skill {
  name: string;
  description?: string;
  path?: string;
}

/** Gemini reads what is here without asking the user to connect a folder in every chat. */
const SHARED = join(tmpdir(), "baocode-gemini-app", "skills-v2");
/** It may write here without asking, too. */
export const MEDIA = join(tmpdir(), "baocode-gemini-app", "media");
/** The servers Gemini starts itself. Antigravity reads the same file. */
const SERVERS = join(homedir(), ".gemini/config/mcp_config.json");
/** What Gemini knows of the tools of each server it has started, by a hash of the server's name. */
const TOOLS = join(homedir(), "Library/Application Support/com.google.GeminiMacOS/Data/file-backed-mcp-operations-cache.json");

/** Use only instructions passed to this session. The host's system prompt describes another agent's tools. */
export function sessionRules({ brief, workspace }: Pick<KernelSessionContext, "brief" | "workspace">) {
  const rules = brief?.ownPrompt || workspace?.ownPrompt ? [] :
    (brief?.files ?? []).filter(file => basename(file.path) !== "MEMORY.md" && file.text.trim());
  const instructions = (brief?.instructions || workspace?.instructions)?.trim();
  if (!instructions || rules.some(file => file.text.trim() === instructions)) return rules;
  return [...rules, { path: "", text: instructions }];
}

/** Resolve links to whole skills, but never follow a nested link into unrelated files. */
export async function shareSkills(skills: Skill[], folder = SHARED): Promise<string> {
  if (!skills.length) return folder;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const root = lstatSync(folder);
  if (!root.isDirectory() || root.uid !== process.getuid!()) throw Error("Invalid skills directory");
  await Promise.all(skills.map(async ({ name, path }) => {
    if (!path || basename(path) !== "SKILL.md" || !/^[\p{L}\p{N}_][\p{L}\p{N}._:-]*$/u.test(name)) {
      throw Error("Invalid skill name or path");
    }
    const source = realpathSync(dirname(path));
    if (source === dirname(source) || source === homedir() || !lstatSync(path).isFile()) throw Error("Invalid skill source");
    await cp(source, join(folder, name), {
      recursive: true, force: true,
      filter(file, target) {
        const stat = lstatSync(file);
        const dest = lstatSync(target, { throwIfNoEntry: false });
        if (dest && (!dest.isDirectory() && (!dest.isFile() || dest.nlink !== 1))) return false;
        if (file !== source && /^(?:[.]|node_modules$)|[.](?:pem|key|p12|pfx)$/i.test(basename(file))) return false;
        return stat.isDirectory() || (stat.isFile() && stat.nlink === 1);
      },
    });
  }));
  return folder;
}

/**
 * The names of the servers Gemini can use, of those the user has on in BaoCode. It keeps the ones that run on this Mac
 * from most files, so some never start.
 */
export function sharedServers(on: string[], servers = SERVERS, tools = TOOLS): string[] {
  try {
    const { mcpServers } = JSON.parse(readFileSync(servers, "utf8")) as { mcpServers: Record<string, { disabled?: boolean }> };
    const started = (JSON.parse(readFileSync(tools, "utf8")) as { servers: Record<string, unknown> }).servers;
    return on.filter((name) => {
      const hash = createHash("sha256").update(name).digest("hex");
      return mcpServers[name] && !mcpServers[name].disabled && started[hash];
    });
  } catch {
    return [];
  }
}

/** Only announce servers enabled in this workspace that Gemini itself has started. */
export function sessionServers(ctx: Pick<KernelSessionContext, "workspace" | "mcpServers">) {
  if (ctx.workspace?.userServers === false || !ctx.mcpServers?.length) return [];
  return sharedServers([...new Set(ctx.mcpServers.map(server => server.name))]);
}
