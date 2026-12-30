// The commands of agy's terminal that it leaves out over ACP. What it answers without the
// terminal as well (`agy -p /hooks`) is asked of it, word for word; the rest are of the
// conversation. Only an explicit side question needs a separate model turn.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type LocalizedText, resolveLocalized } from "@baocode/kernel-sdk";

export interface TerminalCommand {
  readonly name: string;
  readonly alias?: string;
  readonly hint?: string;
  readonly description: string;
  /** agy answers it itself. */
  readonly asked?: true;
}

export const TERMINAL_COMMANDS: readonly TerminalCommand[] = [
  { name: "help", description: "Show the commands available in this session." },
  { name: "diff", hint: "[--staged | --stat]", description: "Inspect Git changes without a model request." },
  { name: "usage", alias: "quota", description: "Show quota or current session usage." },
  { name: "context", description: "Show context usage." },
  { name: "model", hint: "[model]", description: "Show or choose a model." },
  { name: "effort", hint: "[level]", description: "Show or change thinking level." },
  { name: "agents", description: "List local agents, active subagents and swarm members." },
  { name: "resume", alias: "switch", description: "List recent agy conversations. Reopen saved chats in the sidebar." },
  { name: "remote-control", description: "Show agy remote-control status without starting a daemon." },
  { name: "tasks", hint: "[stop <id>]", description: "List background tasks and agents." },
  { name: "permissions", description: "Show this chat's permission mode." },
  { name: "mcp", hint: "[login | reconnect | enable | disable <name>]", description: "Inspect and manage MCP servers." },
  { name: "btw", hint: "<question>", description: "Ask in a separate, short-lived session." },
  { name: "open", hint: "<file>", description: "Open a workspace file from the chat." },
  { name: "thinking", hint: "[on | off]", description: "Show or change thinking visibility." },
  { name: "clear", alias: "new", description: "Start again with an empty context. What was said stays above, to read." },
  { name: "add-dir", hint: "<path>", description: "Add a directory to the workspace of this conversation." },
  { name: "rename", hint: "<name>", description: "Rename this conversation." },
  { name: "artifact", description: "List the artifacts of this conversation." },
  { name: "hooks", asked: true, description: "List the hooks Antigravity runs here." },
  { name: "skills", asked: true, hint: "[reload]", description: "List the skills Antigravity has here." },
  {
    name: "plugin",
    alias: "plugins",
    asked: true,
    hint: "list | install | uninstall | enable | disable <name>",
    description: "Manage Antigravity's own plugins.",
  },
  { name: "config", alias: "settings", asked: true, hint: "[<setting> <value>]", description: "Show the settings of Antigravity CLI, or change one." },
  { name: "credits", asked: true, description: "Show the AI credits left." },
  { name: "changelog", asked: true, description: "Show what is new in Antigravity CLI." },
];

const HOST_COMMANDS = new Set("conversation fork branch rewind undo copy logout".split(" "));
const TUI_COMMANDS = new Set("exit quit detach credentials creds projects feedback keybindings migrate-agent-settings statusline theme title voice".split(" "));

export function terminalCommand(name: string): TerminalCommand | undefined {
  const local = TERMINAL_COMMANDS.find((c) => c.name === name || c.alias === name);
  if (local) return local;
  if (HOST_COMMANDS.has(name)) return { name: "host", description: name };
  if (TUI_COMMANDS.has(name)) return { name: "terminal", description: name };
  return undefined;
}

const EMPTY: LocalizedText = { en: "Nothing here yet.", zh: "这里还是空的。", vi: "Chưa có gì ở đây." };

/** What agy answered to `name`, as the chat shows it: its columns as a list, of the release notes the last two versions. */
export function showReport(name: string, answer: string, locale: string): string {
  const text = answer.trim();
  if (!text) return resolveLocalized(EMPTY, locale);
  if (name === "changelog") return text.split(/^(?=## )/m).filter((part) => part.startsWith("## ")).slice(0, 2).join("").trim() || text;
  if (!text.includes("\t")) return text;
  return text
    .split("\n")
    .map((line) => {
      const [first, ...rest] = line.split("\t").map((cell) => cell.trim());
      const said = rest.filter(Boolean).join(" · ");
      return `- **${first}**${said && ` · ${said.length > 200 ? `${said.slice(0, 200)}…` : said}`}`;
    })
    .join("\n");
}

/** The files agy made for the user in `folder`, its own of the conversation, the last first; not its notes and scratch. */
export function artifactsIn(folder: string): string[] {
  let names: string[];
  try {
    names = readdirSync(folder, { recursive: true, encoding: "utf8" });
  } catch {
    return [];
  }
  return names
    .filter((name) => !/(^|[\\/])(\.|scratch([\\/]|$))|\.metadata\.json$|\.resolved(\.\d+)?$/.test(name))
    .map((name) => ({ path: join(folder, name), stat: statSync(join(folder, name), { throwIfNoEntry: false }) }))
    .filter(({ stat }) => stat?.isFile())
    .sort((a, b) => b.stat!.mtimeMs - a.stat!.mtimeMs)
    .map(({ path }) => path);
}
