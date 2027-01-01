import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KernelSessionContext } from "@baocode/kernel-sdk";

export type TaskScope = Pick<KernelSessionContext, "host" | "cwd" | "persist">;
const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function linkPath(ctx: TaskScope, chat: string) {
  const dir = join(ctx.host.pluginDataDir, "task-handoffs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) throw Error("Unsafe history directory");
  return join(dir, digest(ctx.cwd ?? "", chat));
}

// One immutable backlink per new task. The note itself stays in Gemini.
export function recordTaskHandoff(ctx: TaskScope, child: string, parent: string, note: string) {
  if (ctx.persist === false || !ctx.host.pluginDataDir) return true;
  try {
    const path = linkPath(ctx, child);
    const entry = { parent, hash: digest(ctx.cwd ?? "", child, parent, note) };
    writeFileSync(path, JSON.stringify(entry), { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    // The new turn was already sent. An index failure must not interrupt or resend it.
    return false;
  }
}

export function taskHistory(ctx: TaskScope, chat: string, read: (id: string) => string | undefined, depth = Infinity) {
  let count = 0;
  if (ctx.persist === false || !ctx.host.pluginDataDir) return { count };
  const seen = new Set([chat]);
  try {
    for (;;) {
      const path = linkPath(ctx, chat);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.size > 1024) break;
      const { parent, hash } = JSON.parse(readFileSync(path, "utf8"));
      if (typeof parent !== "string" || !/^[\w-]{1,128}$/.test(parent) || seen.has(parent)) break;
      const note = read(parent);
      if (!note || digest(ctx.cwd ?? "", chat, parent, note) !== hash) break;
      if (++count === depth) return { count, note };
      seen.add(parent);
      chat = parent;
    }
  } catch { /* Only the verified part of the chain is available. */ }
  return { count };
}
