// DioCode's own: what the user has switched on in the app for Codex too (the
// setting `addons`): a program with hooks (RTK), or words alone (Ponytail).
// Nothing is written into the user's CODEX_HOME: the hooks are given on the
// command line, and trusted for the conversation, these alone.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { KernelHostContext } from "@baocode/kernel-sdk";
import type { CodexClient } from "./client.ts";

interface Addon {
  /** The folder of its program. */
  path?: string;
  /** As Codex's hooks.json has them. */
  hooks?: Record<string, { hooks?: { command?: string }[] }[]>;
  instructions?: string;
}

/** One of `hooks/list`. */
interface CodexHook {
  key: string;
  command?: string;
  source: string;
  pluginId?: string | null;
  enabled: boolean;
  /** Of what it runs; for a plugin's, a slash and that of its files after it. */
  currentHash: string;
  trustStatus: string;
}

/**
 * Those on, by name. One with hooks only where its program is, and for a
 * project of this machine (`here`): on another's, Codex runs no command itself.
 */
function addonsOf(ctx: KernelHostContext, here: boolean): [name: string, addon: Addon][] {
  const raw = ctx.config.addons;
  if (typeof raw !== "object" || raw === null) return [];
  return Object.entries(raw).filter(
    ([, addon]) =>
      typeof addon === "object" &&
      addon !== null &&
      (addon.hooks === undefined || (here && existsSync(addon.path ?? ""))),
  );
}

function toml(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(toml).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const fields = Object.entries(value).map(([key, field]) => `${JSON.stringify(key)}=${toml(field)}`);
  return `{${fields.join(",")}}`;
}

/** Codex takes these beside the hooks of the user's own files. */
export function addonArgs(ctx: KernelHostContext, here: boolean): string[] {
  const events = new Map<string, unknown[]>();
  for (const [, { hooks }] of addonsOf(ctx, here)) {
    for (const [event, groups] of Object.entries(hooks ?? {})) {
      events.set(event, [...(events.get(event) ?? []), ...groups]);
    }
  }
  return [...events].flatMap(([event, groups]) => ["-c", `hooks.${event}=${toml(groups)}`]);
}

/** The `PATH` with the programs first; nothing where there are none. */
export function addonEnv(
  ctx: KernelHostContext,
  here: boolean,
  env: Record<string, string | undefined>,
): Record<string, string> {
  const folders = addonsOf(ctx, here).flatMap(([, { path }]) => (path ? [path] : []));
  if (folders.length === 0) return {};
  // Windows names it `Path`.
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  return { [key]: [...folders, env[key]].filter(Boolean).join(delimiter) };
}

/**
 * For a thread about to open: the settings that trust the add-ons' hooks, and
 * what the agent is told. An add-on the user's own Codex has, as a plugin of
 * that name or by the same hook, is left to it.
 */
export async function addonsForThread(
  ctx: KernelHostContext,
  here: boolean,
  client: Pick<CodexClient, "request">,
  cwd: string | undefined,
): Promise<{ config: Record<string, unknown>; instructions: string[] }> {
  const addons = addonsOf(ctx, here);
  if (addons.length === 0) return { config: {}, instructions: [] };
  const listed = await client
    .request<{ data?: { hooks?: CodexHook[] }[] }>("hooks/list", { cwds: cwd ? [cwd] : [] }, 10_000)
    .catch((error: unknown) => {
      ctx.log?.("warn", "Codex did not list its hooks: add-ons with one are left out", {
        error: String(error),
      });
      return null;
    });
  const hooks = (listed?.data ?? []).flatMap((folder) => folder.hooks ?? []);
  const trusted = hooks.filter((hook) => hook.trustStatus === "trusted");
  const own = hooks.filter(
    (hook) =>
      hook.source !== "sessionFlags" &&
      hook.enabled &&
      (hook.trustStatus === "trusted" || hook.trustStatus === "managed"),
  );
  const ours: CodexHook[] = [];
  const instructions: string[] = [];
  for (const [name, addon] of addons) {
    const commands = Object.values(addon.hooks ?? {})
      .flat()
      .flatMap((group) => group.hooks ?? [])
      .map((hook) => hook.command);
    if (own.some((hook) => hook.pluginId?.startsWith(`${name}@`) || commands.includes(hook.command))) {
      continue;
    }
    const its = hooks.filter(
      (hook) => hook.source === "sessionFlags" && hook.enabled && commands.includes(hook.command),
    );
    // Its words are about what its hooks do.
    if (addon.hooks && its.length === 0) continue;
    ours.push(...its);
    if (addon.instructions) instructions.push(addon.instructions);
  }
  if (ours.length === 0) return { config: {}, instructions };
  // Given with the thread, this takes the place of what the command line said
  // of trust (separate.ts): so all that is trusted by now is said again.
  const state = [...trusted, ...ours].map((hook) => {
    const [trusted_hash, trusted_content_hash] = hook.currentHash.split("/");
    return [
      hook.key,
      {
        trusted_hash,
        ...(trusted_content_hash ? { trusted_content_hash } : {}),
        ...(hook.enabled ? {} : { enabled: false }),
      },
    ];
  });
  return { config: { "hooks.state": Object.fromEntries(state) }, instructions };
}

// Codex replays instructions from its own history. Keep only fingerprints here.
const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");

export function threadAddons(ctx: KernelHostContext, id: string, instructions: string[]) {
  const dir = join(ctx.pluginDataDir, "thread-addons");
  const file = join(dir, fingerprint(id));
  let known = new Set<string>();
  try {
    known = new Set(readFileSync(file, "utf8").split("\n"));
  } catch { /* First use, or no local record. */ }
  const missing = instructions.filter((text) => !known.has(fingerprint(text)));
  return {
    missing,
    remember() {
      if (!missing.length) return;
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, [...known, ...missing.map(fingerprint)].join("\n"));
      } catch {
        ctx.log?.("warn", "Could not remember add-on instructions for the next resume");
      }
    },
  };
}
