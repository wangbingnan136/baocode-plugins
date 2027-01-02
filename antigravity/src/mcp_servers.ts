// agy's own MCP servers, as its terminal's `/mcp` has them; over ACP it says
// nothing of them. Measured with agy 1.6.5: a server's tools are written down
// each time it is reached, and one of a plugin is switched off in the plugin's
// own file alone. How they stand, and signing in, it tells its own web page.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { link, mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { editConfig, writeConfig } from "./config_file.ts";
import path from "node:path";
export interface AgyMcpServer {
  /** As agy names it. */
  name: string;
  scope: "user" | "project" | "plugin";
  disabled: boolean;
  /** As agy last wrote them down; null for one it never reached. */
  tools: string[] | null;
  /** Where it is switched off, and by which name. */
  switch: { file: string; key: string; projectDisabled?: boolean };
}

type Entries = Record<string, Record<string, unknown>>;

function readSettings(file: string): { mcpServers?: Entries } | undefined {
  try {
    const settings = JSON.parse(readFileSync(file, "utf8").trim() || "{}");
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) return;
    const servers = settings.mcpServers;
    if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers) ||
        Object.values(servers).some((s) => !s || typeof s !== "object" || Array.isArray(s)))) return;
    return settings;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
  }
}

const serversIn = (file: string): Entries => readSettings(file)?.mcpServers ?? {};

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
    // agy shares this directory by name across projects. Only the live process knows its tools.
    if (scope === "project") {
      found.set(name, { name, scope, disabled, tools: null, switch: at });
      return;
    }
    const record = path.join(dataDir, "mcp", name);
    const tools = namesIn(record).filter((tool) => tool.endsWith(".json")).map((tool) => tool.slice(0, -5)).sort();
    found.set(name, { name, scope, disabled, tools: existsSync(record) ? tools : null, switch: at });
  };
  for (const plugin of namesIn(path.join(configDir, "plugins")).sort()) {
    const own = path.join(configDir, "plugins", plugin, "mcp_config.json");
    for (const [key, entry] of Object.entries(serversIn(own))) {
      add("plugin", `${plugin}_${key}`, entry.disabled === true, { file: own, key });
    }
  }
  for (const [key, entry] of Object.entries(serversIn(path.join(cwd, ".agents", "mcp_config.json")))) {
    // In 1.6.5 a user override takes precedence even over an explicit project value.
    add("project", key, (users[key]?.disabled ?? entry.disabled) === true, {
      file, key, projectDisabled: entry.disabled === true,
    });
  }
  for (const [key, entry] of Object.entries(users)) {
    // One with no more than `disabled` is the switch of a project's.
    if (Object.keys(entry).some((field) => field !== "disabled")) add("user", key, entry.disabled === true, { file, key });
  }
  return [...found.values()];
}

/** agy 1.6.5 discovers .agents after the first prompt. Give just this CLI its startup config. */
export async function projectMcpHome(
  addons: string, cwd: string, names: readonly string[], dataDir?: string,
): Promise<string | undefined> {
  const config = path.join(addons, "config");
  const file = path.join(config, "mcp_config.json");
  const project = serversIn(path.join(cwd, ".agents", "mcp_config.json"));
  const settings = readSettings(file);
  if (!settings) return; // Never shadow unreadable user settings.
  const servers: Entries = Object.assign(Object.create(null), settings.mcpServers);
  let added = false;
  for (const name of names) {
    const entry = project[name];
    const user = servers[name];
    if (!Object.hasOwn(project, name) || (user?.disabled ?? entry.disabled) === true ||
        (user && Object.keys(user).some((k) => k !== "disabled"))) continue;
    if (![entry.command, entry.url, entry.serverUrl].some((v) => typeof v === "string" && v.trim())) continue;
    servers[name] = { ...entry, ...user };
    added = true;
  }
  if (!added) return;

  const dir = await mkdtemp(path.join(path.dirname(addons), "mcp-"));
  try {
    await mkdir(path.join(dir, "config"));
    for (const [sub, skip] of [["", "config"], ["config", "mcp_config.json"]]) {
      for (const item of await readdir(path.join(addons, sub), { withFileTypes: true })) {
        if (item.name === skip || (dataDir && !sub && item.name === "antigravity-cli")) continue;
        const src = path.join(addons, sub, item.name);
        const dst = path.join(dir, sub, item.name);
        if (process.platform === "win32" && !item.isDirectory()) await link(src, dst);
        else await symlink(src, dst, process.platform === "win32" ? "junction" : undefined);
      }
    }
    if (dataDir) {
      // Linux agy 1.6.6 publishes no daemon record. Keep its generated MCP files private
      // while pointing its conversations, settings and existing credentials at the usual home.
      const view = path.join(dir, "antigravity-cli");
      await mkdir(view);
      for (const name of ["brain", "conversations", "cache", "implicit", "media_cas", "builtin", "log", "crashes", "daemon"]) {
        await mkdir(path.join(dataDir, name), { recursive: true });
      }
      const entries = new Set([...await readdir(dataDir), "conversation_summaries.db", "installation_id", "jetski_state.pbtxt"]);
      entries.delete("mcp");
      for (const name of entries) await symlink(path.join(dataDir, name), path.join(view, name));
    }
    await writeConfig(path.join(dir, "config", "mcp_config.json"), { ...settings, mcpServers: servers });
    return dir;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Switches one off or on, for every conversation agy begins from now on. */
export async function switchAgyMcpServer({ file, key, projectDisabled }: AgyMcpServer["switch"], enabled: boolean): Promise<void> {
  await editConfig<{ mcpServers?: Entries }>(file, (json) => {
    const { disabled: _, ...entry } = json.mcpServers?.[key] ?? {};
    const next = enabled && !projectDisabled ? entry : { ...entry, disabled: !enabled };
    const mcpServers = { ...json.mcpServers, [key]: next };
    if (Object.keys(next).length === 0) delete mcpServers[key];
    return { ...json, mcpServers };
  });
}

/**
 * Calls the service the agy process `pid` keeps on this machine for its own
 * web page, whose way in it leaves in `daemon/`, for the user alone to read.
 */
export async function askAgy(dataDir: string, pid: number, method: string, body: object = {}, timeoutMs = 20_000): Promise<Record<string, any>> {
  const dir = path.join(dataDir, "daemon");
  const entry = namesIn(dir)
    .map((name) => {
      try {
        return JSON.parse(readFileSync(path.join(dir, name), "utf8"));
      } catch {
        return null;
      }
    })
    .find((found) => found?.pid === pid && found.httpPort);
  if (!entry) throw new Error("Antigravity has no service here to ask");
  const response = await fetch(`http://127.0.0.1:${entry.httpPort}/exa.language_server_pb.LanguageServerService/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", "connect-protocol-version": "1", "x-codeium-csrf-token": entry.csrfToken },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const answer = (await response.json()) as Record<string, any>;
  if (!response.ok) throw new Error(String(answer.message ?? response.status).replace(/ \(error ID: \w+\)$/, ""));
  return answer;
}
