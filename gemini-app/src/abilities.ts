// What Gemini can use on this Mac besides its own tools, once it is told: the user's skills and MCP servers.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A skill as BaoCode hands it over; `path` is that of its SKILL.md. */
export interface Skill {
  name: string;
  description?: string;
  path?: string;
}

/** Gemini reads what is here without asking the user to connect a folder in every chat. */
const SHARED = join(tmpdir(), "baocode-gemini-app", "skills");
/** It may write here without asking, too. */
export const MEDIA = join(tmpdir(), "baocode-gemini-app", "media");
/** The servers Gemini starts itself. Antigravity reads the same file. */
const SERVERS = join(homedir(), ".gemini/config/mcp_config.json");
/** What Gemini knows of the tools of each server it has started, by a hash of the server's name. */
const TOOLS = join(homedir(), "Library/Application Support/com.google.GeminiMacOS/Data/file-backed-mcp-operations-cache.json");

/** Copies the skills to where Gemini can read them, and tells where. */
export async function shareSkills(skills: Skill[], folder = SHARED): Promise<string> {
  await Promise.all(
    // Most are links to a folder of the user's, where Gemini would be refused. Bun replaces older copies only when told.
    skills.map(({ name, path }) => cp(dirname(path!), join(folder, name), { recursive: true, dereference: true, force: true })),
  );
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
