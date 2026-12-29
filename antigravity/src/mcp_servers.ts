// agy's own MCP servers, as its terminal's `/mcp` has them; over ACP it says
// nothing of them. Measured with agy 1.6.5: a server's tools are written down
// each time it is reached, one that is not leaves the last record as it was,
// and one of a plugin is switched off in the plugin's own file alone.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LocalizedText } from "@baocode/kernel-sdk";

export const NOT_REACHED: LocalizedText = {
  en: "Antigravity did not reach it: it cannot be started, or wants a sign-in first.",
  zh: "Antigravity 没连上它：启动不了，或者要先登录。",
};

export interface AgyMcpServer {
  /** As agy names it. */
  name: string;
  scope: "user" | "project" | "plugin";
  disabled: boolean;
  tools: string[];
  /** When agy last reached it. */
  reachedAt: number | null;
  /** Where it is switched off, and by which name. */
  switch: { file: string; key: string };
}

type Entries = Record<string, Record<string, unknown>>;

function serversIn(file: string): Entries {
  try {
    return JSON.parse(readFileSync(file, "utf8")).mcpServers ?? {};
  } catch {
    return {};
  }
}

const namesIn = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** Those of agy's settings in `configDir`, of its plugins and of the project `cwd`. */
export function agyMcpServers(configDir: string, dataDir: string, cwd: string): AgyMcpServer[] {
  const file = path.join(configDir, "mcp_config.json");
  const users = serversIn(file);
  const found = new Map<string, AgyMcpServer>();
  const add = (scope: AgyMcpServer["scope"], name: string, disabled: boolean, at: AgyMcpServer["switch"]) => {
    const record = path.join(dataDir, "mcp", name);
    const reachedAt = statSync(record, { throwIfNoEntry: false })?.mtimeMs ?? null;
    const tools = namesIn(record).filter((tool) => tool.endsWith(".json")).map((tool) => tool.slice(0, -5)).sort();
    found.set(name, { name, scope, disabled, tools, reachedAt, switch: at });
  };
  for (const plugin of namesIn(path.join(configDir, "plugins")).sort()) {
    const own = path.join(configDir, "plugins", plugin, "mcp_config.json");
    for (const [key, entry] of Object.entries(serversIn(own))) {
      add("plugin", `${plugin}_${key}`, entry.disabled === true, { file: own, key });
    }
  }
  for (const [key, entry] of Object.entries(serversIn(path.join(cwd, ".agents", "mcp_config.json")))) {
    add("project", key, (entry.disabled ?? users[key]?.disabled) === true, { file, key });
  }
  for (const [key, entry] of Object.entries(users)) {
    // One with no more than `disabled` is the switch of a project's.
    if (Object.keys(entry).some((field) => field !== "disabled")) add("user", key, entry.disabled === true, { file, key });
  }
  return [...found.values()];
}

/** Switches one off or on, for every conversation agy begins from now on. */
export async function switchAgyMcpServer({ file, key }: AgyMcpServer["switch"], enabled: boolean): Promise<void> {
  let json: { mcpServers?: Entries } = {};
  try {
    json = JSON.parse(readFileSync(file, "utf8") || "{}"); // agy begins with an empty one.
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; // Not ours to mend.
  }
  const { disabled: _, ...entry } = json.mcpServers?.[key] ?? {};
  const mcpServers = { ...json.mcpServers, [key]: enabled ? entry : { ...entry, disabled: true } };
  if (Object.keys(mcpServers[key]!).length === 0) delete mcpServers[key];
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${randomUUID()}`;
  await writeFile(tmp, `${JSON.stringify({ ...json, mcpServers }, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}
