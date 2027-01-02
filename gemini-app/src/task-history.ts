import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { KernelSessionContext } from "@baocode/kernel-sdk";
import type { HandoffSnapshot } from "./handoff-state";
import { transientRead } from "./store";
import { MAX_NOTE_LENGTH } from "./handoff";
import { deriveStatus, projectRevision, type TestResult } from "./loop";

export type TaskScope = Pick<KernelSessionContext, "host" | "cwd" | "persist"> &
  Partial<Pick<KernelSessionContext, "brief" | "switches" | "workspace" | "permissionMode" | "settings" | "instanceId" | "sessionId" | "accountId" | "hostInfo" | "approvesAll">>;
const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const CHAT_ID = /^[\w-]{1,128}$/;
const owner = (ctx: TaskScope) => digest(ctx.sessionId ?? "",ctx.accountId ?? "");

function versionsPath(scope:TaskScope, chat:string, message:number, note:string) {
  return linkPath(scope,chat)+"."+digest(String(message),note)+".versions";
}

function versions(path:string) {
  const stat=lstatSync(path);
  if (!stat.isFile() || stat.uid!==process.getuid!() || stat.nlink!==1 || stat.size>32000 || stat.mode&0o077) throw Error("Invalid checkpoint");
  return JSON.parse(readFileSync(path,"utf8"));
}

// Reopen only rows with file events. Never trust a local index with a path to read.
export function checkpointIndex(scope:TaskScope, chat:string, message:number, note:string) {
  try {
    const saved=versions(versionsPath(scope,chat,message,note));
    const rows=saved.rows;
    if (saved.owner===owner(scope) && Array.isArray(rows) && rows.length<=100 &&
        rows.every(r=>Array.isArray(r) && r.length===2 && r.every(Number.isSafeInteger))) {
      return {rows:rows as [number,number][], partial:saved.partial===true, disconnected:saved.disconnected===true};
    }
  } catch { /* Legacy or unreadable versions are not evidence. */ }
}

export function checkpointFiles(scope:TaskScope, chat:string, message:number, note:string, snapshot:HandoffSnapshot, rows?:[number,number][]) {
  if (!scope.host?.pluginDataDir || scope.persist===false) return false;
  const files = snapshot.changedFiles;
  try {
    const path=versionsPath(scope,chat,message,note);
    const before=lstatSync(path,{throwIfNoEntry:false});
    if (!before) {
      if (!rows) return false;
      const hashes=Object.fromEntries(files.map(f=>[digest(f.path),f.sha256??f.state]));
      const data={owner:owner(scope),rows,hashes,partial:snapshot.partial,disconnected:snapshot.background.length>0};
      writeFileSync(path,JSON.stringify(data),{mode:0o600,flag:"wx"});
      return true;
    }
    const saved=versions(path);
    if (saved.owner!==undefined && saved.owner!==owner(scope)) return false;
    const old=saved.hashes ?? saved;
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

export function turnIndexPath(ctx:TaskScope) {
  if (ctx.persist===false || !ctx.sessionId || !ctx.host?.pluginDataDir) return;
  const root=ctx.cwd ? realpathSync(ctx.cwd) : "";
  return linkPath(ctx,digest(root,owner(ctx)))+".turns";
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

type Activity = {id:string; state:"started"|"reported"|"failed"|"stopped"|"timeout"|"exit"; code?:number};
const activityId = /^(?:job-[a-f0-9]{12}|colleague-[a-f0-9-]{36})$/;

// History is not a process handle. Keep no pid, input, output, command, title or permission.
export function activities(ctx?:TaskScope, update?:Activity): Activity[] {
  if (!ctx?.sessionId || ctx.persist===false || !ctx.cwd || !ctx.host?.pluginDataDir) return [];
  try {
    const scope=digest(owner(ctx),realpathSync(ctx.cwd));
    const path=linkPath(ctx,"activity")+"."+scope+".json";
    const stat=lstatSync(path,{throwIfNoEntry:false});
    let entries:Activity[]=[];
    if (stat) {
      const saved=versions(path);
      if (saved.scope!==scope || !Array.isArray(saved.entries) || saved.entries.length>100) return [];
      for (const {id,state,code} of saved.entries) {
        if (typeof id!=="string" || !activityId.test(id) ||
            !["started","reported","failed","stopped","timeout","exit"].includes(state) ||
            (state==="exit" ? !Number.isInteger(code) || code<0 : code!==undefined)) return [];
        entries.push({id,state,code});
      }
    }
    if (update && activityId.test(update.id)) {
      entries=[update,...entries.filter(e=>e.id!==update.id)].slice(0,100);
      const temp=path+"."+randomUUID();
      try {
        writeFileSync(temp,JSON.stringify({scope,entries}),{mode:0o600,flag:"wx"});
        renameSync(temp,path);
      } finally {rmSync(temp,{force:true})}
    }
    return entries;
  } catch {return []}
}

export function activityText(entry:Activity) {
  const state = entry.state==="exit" ? "退出码 "+entry.code : {
    started:"未取得最终结果，连接已断开，请先在原任务核对，不要重放",
    reported:"同事已返回报告，未独立核验",failed:"未成功或结果未确认",stopped:"停止或取消",timeout:"超时",
  }[entry.state];
  return entry.id+" | 历史记录，仅供核对 | "+state;
}

// Keep the outcome of the last local test, never its command, output, approval or project files.
export function recordTest(ctx: TaskScope, chat: string, result: TestResult) {
  if (!ctx.cwd || !ctx.host?.pluginDataDir || ctx.persist === false) return;
  try {
    const path = linkPath(ctx, chat) + "." + owner(ctx) + ".test";
    const temp = path + "." + randomUUID();
    const status = result.dirty ? "stale" : deriveStatus(result);
    const data = {status, code:result.exitCode, revision:result.revision, partial:!!result.unmatched?.length};
    try {
      writeFileSync(temp, JSON.stringify(data), {mode:0o600,flag:"wx"});
      renameSync(temp,path);
    } finally { rmSync(temp,{force:true}); }
  } catch {
    ctx.host.log?.("warn","Unable to retain the local test outcome for handoff");
  }
}

export function previousTest(ctx: TaskScope, chat: string): string | undefined {
  if (!ctx.cwd || !ctx.host?.pluginDataDir || ctx.persist === false) return;
  const stale = "上次本机测试已过期或无法核验，须按当前版本重新验证。";
  try {
    const path = linkPath(ctx, chat) + "." + owner(ctx) + ".test";
    const stat = lstatSync(path,{throwIfNoEntry:false});
    if (!stat) return;
    if (!safeEntry(stat) || stat.mode & 0o077) return stale;
    const { status, code, revision, partial } = JSON.parse(readFileSync(path,"utf8"));
    if (status === "denied") return "最近一次本机测试未获批准，未执行。";
    if (status === "timeout" || status === "cancelled") return "最近一次本机测试超时或已取消，结果未确认。";
    if (status === "not_run") return "最近一次本机测试没有执行有效用例。";
    if (!Number.isInteger(code) || code < 0 || status !== (code===0 ? "passed" : "failed") ||
        typeof revision !== "string" || projectRevision(ctx.cwd) !== revision) return stale;
    return `本机历史测试记录，退出码 ${code}。` + (partial ? "部分改动未匹配到测试。" : "") +
      "项目文件元数据未变，仅证明该次运行，不代表整项任务已验收。";
  } catch { return stale; }
}

// One immutable backlink per new task. The note itself stays in Gemini.
export function recordTaskHandoff(ctx: TaskScope, child: string, parent: string, note: string) {
  if (ctx.persist === false || !ctx.host?.pluginDataDir) return true;
  if (!CHAT_ID.test(child) || !CHAT_ID.test(parent) || child === parent || !note || note.length > MAX_NOTE_LENGTH) return false;
  try {
    const path = linkPath(ctx, child);
    const entry = { parent, owner: owner(ctx), hash: digest(ctx.cwd ?? "", child, parent, note, owner(ctx)) };
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing) return false;
    writeFileSync(path, JSON.stringify(entry), { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    // The new turn was already sent. An index failure must not interrupt or resend it.
    return false;
  }
}

export function taskHistory(ctx: TaskScope, chat: string, read: (id: string) => string | undefined, depth = Infinity,
  ancestor?: string, visit?: (parent: string, text: string) => void) {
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
      const { parent, hash, owner: savedOwner } = JSON.parse(readFileSync(path, "utf8"));
      if (typeof parent !== "string" || !CHAT_ID.test(parent) || seen.has(parent) || typeof hash !== "string") break;
      if (savedOwner !== undefined && savedOwner !== owner(ctx)) break;
      // Old links may be browsed explicitly but never inject their text into another task.
      if (visit && savedOwner === undefined) break;
      const note = read(parent);
      if (!note || digest(ctx.cwd ?? "", chat, parent, note, ...savedOwner === undefined ? [] : [savedOwner]) !== hash) break;
      visit?.(parent,note);
      count++;
      if (parent === ancestor) return { count, ancestor: parent };
      if (count === maxDepth) return { count, note };
      seen.add(parent);
      chat = parent;
    }
  } catch (error) {
    if (transientRead(error)) throw error;
    // Only the verified part of the chain is available.
  }
  return { count };
}
