// DioCode's own: conversations started here kept apart from the Codex app's.
// Codex keeps them in its CODEX_HOME, and the app lists all it finds there,
// whoever started them. So they get a CODEX_HOME of their own, where the
// settings, login, skills and plugins are links to the user's.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import type { KernelHostContext } from "@baocode/kernel-sdk";
import { resolveEffectiveCodexHome } from "./connection.ts";
import { formatTomlString } from "./mcp.ts";

// Not `memories`: Codex writes them from the conversations it has, and two sets
// would write over each other.
// shortcut: a relative path in config.toml is looked for in the own folder and
// Codex says it is missing; link its file too once someone has one.
const SHARED_FILES = [
  "config.toml",
  "auth.json",
  "AGENTS.md",
  "AGENTS.override.md",
  "hooks.json",
  "magpie-models.json", // Codex is given its full path; an agent told by AGENTS.md looks here.
  ".env",
  ".credentials.json",
];
// The rest are linked even before they are there: Codex writes a login through one.
const ONLY_IF_THERE = ["hooks.json", "magpie-models.json"];
// The locks: both refresh the same MCP logins, and only one may at a time.
const SHARED_FOLDERS = [
  "skills",
  "plugins",
  "prompts",
  "agents",
  "rules",
  ".tmp",
  "mcp-oauth-locks",
];

function ownHome(ctx: KernelHostContext): string {
  return join(resolve(ctx.pluginDataDir), "codex-home");
}

const rollout = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl(?:\.zst)?$/;

/** Stop at the first matching rollout, including compressed archives. */
function keeps(home: string, id: string): boolean {
  function contains(dir: string): boolean {
    try {
      return readdirSync(dir, { withFileTypes: true }).some((file) => {
        if (file.isDirectory()) return contains(join(dir, file.name));
        return file.isFile() && file.name.includes(id) && rollout.exec(file.name)?.[1] === id;
      });
    } catch {
      return false; // A missing folder does not rule out the other dates.
    }
  }
  return contains(join(home, "sessions")) || contains(join(home, "archived_sessions"));
}

function linkShared(own: string, shared: string): void {
  mkdirSync(own, { recursive: true });
  for (const name of [...SHARED_FILES, ...SHARED_FOLDERS]) {
    const isFolder = SHARED_FOLDERS.includes(name);
    const target = join(shared, name);
    const link = join(own, name);
    // Codex makes a folder it misses, but cannot where a dangling link is. A file
    // it writes through one; only of hooks.json does it warn, in every conversation.
    if (isFolder) mkdirSync(target, { recursive: true });
    const wanted = !ONLY_IF_THERE.includes(name) || existsSync(target);
    try {
      if (readlinkSync(link) === target && wanted) continue;
      unlinkSync(link); // To what is gone, or to a CODEX_HOME no longer the user's.
    } catch {
      // Not there yet, or a file of its own, which stays.
    }
    if (!wanted) continue;
    try {
      symlinkSync(target, link, isFolder ? "junction" : "file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw new Error(
        `Could not set up a folder of its own for Codex conversations: ${String(error)}. ` +
          "Windows allows the links only in Developer Mode. Turn that on, or turn off " +
          '"Keep conversations apart from Codex" in the plugin\'s settings.',
      );
    }
  }
}

/**
 * The CODEX_HOME conversation `id` runs in, or a new one; undefined for the
 * user's. One goes on where it is kept, whatever the switch says by now.
 */
export function threadsHome(ctx: KernelHostContext, id?: string): string | undefined {
  const on = ctx.config.separateThreads === true;
  const shared = resolveEffectiveCodexHome(ctx);
  if (!ctx.pluginDataDir || !shared) return undefined;
  const own = ownHome(ctx);
  if (!on && !existsSync(own)) return undefined; // Never turned on.
  const inOwn = id && keeps(own, id);
  if (!inOwn && !on) return undefined;
  if (!inOwn && id && keeps(resolve(shared), id)) return undefined;
  linkShared(own, resolve(shared));
  return own;
}

/**
 * The CODEX_HOMEs whose conversations are listed. Turned off again, the own
 * ones still are: nothing else shows them.
 */
export function listedHomes(ctx: KernelHostContext): Array<string | undefined> {
  const own = threadsHome(ctx);
  if (own) return [own];
  return ctx.pluginDataDir && existsSync(ownHome(ctx)) ? [undefined, ownHome(ctx)] : [undefined];
}

/**
 * Codex knows the hooks the user trusts, and the plugins its app brings, by
 * their path in CODEX_HOME: these tell it the same by their path in `own`.
 */
export function separateArgs(ctx: KernelHostContext, own: string | undefined): string[] {
  const shared = own && resolveEffectiveCodexHome(ctx);
  if (!shared) return [];
  try {
    const config = Bun.TOML.parse(readFileSync(join(shared, "config.toml"), "utf8")) as {
      hooks?: { state?: Record<string, Record<string, unknown>> };
      marketplaces?: Record<string, { source?: unknown }>;
    };
    const roots = [resolve(shared), realpathSync(shared)].map((root) => root + sep);
    const moved = (path: unknown): string | undefined => {
      const root = roots.find((root) => typeof path === "string" && path.startsWith(root));
      return root && formatTomlString(join(realpathSync(own), String(path).slice(root.length)));
    };
    const hooks = Object.entries(config.hooks?.state ?? {}).flatMap(([key, state]) => {
      const fields = Object.entries(state)
        .filter(([, value]) => typeof value !== "object")
        .map(([name, value]) => `${name}=${JSON.stringify(value)}`);
      return moved(key) ? [`${moved(key)}={${fields.join(",")}}`] : [];
    });
    const plugins = Object.entries(config.marketplaces ?? {}).flatMap(([name, { source }]) =>
      moved(source) ? ["-c", `marketplaces.${name}.source=${moved(source)}`] : [],
    );
    return [...(hooks.length ? ["-c", `hooks.state={${hooks.join(",")}}`] : []), ...plugins];
  } catch {
    return []; // No config.toml, or one Codex itself will complain of.
  }
}

/** The other way round: a hook's key in the own folder as the user's config.toml has it. */
export function sharedHookKey(ctx: KernelHostContext, key: string): string {
  const own = threadsHome(ctx);
  const shared = own && resolveEffectiveCodexHome(ctx);
  if (!shared) return key;
  const root = [own, realpathSync(own)].map((dir) => dir + sep).find((dir) => key.startsWith(dir));
  return root ? join(realpathSync(shared), key.slice(root.length)) : key;
}
