import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KernelSessionContext } from "@baocode/kernel-sdk";
import type { HandoffSnapshot } from "./handoff-state";
import { transientRead } from "./store";

export type TaskScope = Pick<KernelSessionContext, "host" | "cwd" | "persist"> &
  Partial<Pick<KernelSessionContext, "brief" | "switches" | "workspace" | "permissionMode" | "settings" | "instanceId">>;
const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const CHAT_ID = /^[\w-]{1,128}$/;

// Keep fingerprints only. Paths and chat text must never be recovered from an untrusted local file.
export function checkpointFiles(scope:TaskScope, chat:string, message:number, note:string, files:HandoffSnapshot["changedFiles"], create:boolean) {
  if (!scope.host?.pluginDataDir || scope.persist===false) return false;
  try {
    const path=linkPath(scope,chat)+"."+digest(String(message),note)+".versions";
    const before=lstatSync(path,{throwIfNoEntry:false});
    if (!before) {
      if (!create) return false;
      writeFileSync(path,JSON.stringify(Object.fromEntries(files.map(f=>[digest(f.path),f.sha256??f.state]))),{mode:0o600,flag:"wx"});
      return true;
    }
    if (!before.isFile() || before.uid!==process.getuid!() || before.nlink!==1 || before.size>32000 || before.mode&0o077) return false;
    const old=JSON.parse(readFileSync(path,"utf8"));
    for (const file of files) {
      const id=digest(file.path);
      const prior=old[id];
      if (typeof prior!=="string")return false;
      if (/^[a-f0-9]{64}$/.test(prior)) {
        file.sha256=prior;
        file.state="present";
      } else if (prior==="missing" || prior==="outside-cwd" || prior==="unreadable") {
        file.state=prior;
        delete file.sha256;
      } else return false;
    }
    return Object.keys(old).length===files.length;
  } catch {return false}
}

function linkPath(ctx: TaskScope, chat: string) {
  if (!CHAT_ID.test(chat)) throw Error("Invalid chat id");
  const dir = join(ctx.host.pluginDataDir, "task-handoffs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) {
    throw Error("Unsafe history directory");
  }
  return join(dir, digest(ctx.cwd ?? "", chat));
}

function safeEntry(stat: ReturnType<typeof lstatSync> | undefined): stat is ReturnType<typeof lstatSync> {
  return !!stat && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 &&
    stat.uid === process.getuid!() && stat.size > 0 && stat.size <= 1024;
}

// One immutable backlink per new task. The note itself stays in Gemini.
export function recordTaskHandoff(ctx: TaskScope, child: string, parent: string, note: string) {
  if (ctx.persist === false || !ctx.host?.pluginDataDir) return true;
  if (!CHAT_ID.test(child) || !CHAT_ID.test(parent) || child === parent || !note || note.length > 12_000) return false;
  try {
    const path = linkPath(ctx, child);
    const entry = { parent, hash: digest(ctx.cwd ?? "", child, parent, note) };
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing) return false;
    writeFileSync(path, JSON.stringify(entry), { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    // The new turn was already sent. An index failure must not interrupt or resend it.
    return false;
  }
}

export function taskHistory(ctx: TaskScope, chat: string, read: (id: string) => string | undefined, depth = Infinity, ancestor?: string) {
  let count = 0;
  if (ctx.persist === false || !ctx.host?.pluginDataDir || !CHAT_ID.test(chat)) return { count };
  if (!(depth > 0)) return { count };
  const maxDepth = Number.isFinite(depth) ? Math.floor(depth) : 10_000;
  const seen = new Set([chat]);
  try {
    for (let hop = 0; hop < maxDepth; hop++) {
      const path = linkPath(ctx, chat);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!safeEntry(stat)) break;
      const { parent, hash } = JSON.parse(readFileSync(path, "utf8"));
      if (typeof parent !== "string" || !CHAT_ID.test(parent) || seen.has(parent) || typeof hash !== "string") break;
      const note = read(parent);
      if (!note || digest(ctx.cwd ?? "", chat, parent, note) !== hash) break;
      count++;
      if (parent === ancestor) return { count, ancestor: parent };
      if (count === maxDepth) return { count, note };
      seen.add(parent);
      chat = parent;
    }
  } catch (error) {
    if (ancestor && transientRead(error)) throw error;
    // Only the verified part of the chain is available.
  }
  return { count };
}
