import { dlopen } from "bun:ffi";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const libc = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
const flock = (process.platform === "darwin" || process.platform === "linux") ? dlopen(libc, {
  flock: { args: ["int", "int"], returns: "int" },
}).symbols.flock : () => { throw new Error("Gemini App requires macOS"); };

// Only the first local task competes with other processes for the window.
const waiting = new Set<symbol>();

export class WindowBusy extends Error {}

// An empty, locked file lets different plugin processes recognize a live, verified send.
// A crash releases the lock. An old filename alone never authorizes switching chats.
function marker(chat: string, text: string) {
  const id = createHash("sha256").update(chat).update("\0").update(text).digest("hex");
  return join(tmpdir(), `geminidock-${process.getuid!()}-${id}.live`);
}

function markerFd(path: string, create: boolean) {
  try {
    const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK |
      (create ? constants.O_CREAT : 0), 0o600);
    const stat = fstatSync(fd);
    if (stat.isFile() && stat.uid === process.getuid!() && stat.nlink === 1 && !(stat.mode & 0o077)) return fd;
    closeSync(fd);
  } catch { /* No verified owner. Keep the window in place. */ }
}

// Keep a stable inode across handovers. A crashed plugin releases flock automatically.
export function lockSession(path: string) {
  const fd = markerFd(path, true);
  if (fd === undefined) throw Error("无法锁定任务回执，未提交操作。");
  if (flock(fd, 2 | 4) !== 0) {
    closeSync(fd);
    throw Error("同一会话仍有实例在处理上一轮，未重复提交。");
  }
  return fd;
}

export function trackReply(chat: string, text: string) {
  const path = marker(chat, text);
  const fd = markerFd(path, true);
  if (fd === undefined) return;
  if (flock(fd, 2 | 4) !== 0) { closeSync(fd); return; }
  return () => {
    try { unlinkSync(path); } catch { /* The lock, not the file, proves liveness. */ }
    closeSync(fd);
  };
}

export function trackedReply(chat: string, text: string) {
  const fd = markerFd(marker(chat, text), false);
  if (fd === undefined) return false;
  try { return flock(fd, 2 | 4) !== 0; } finally { closeSync(fd); }
}

/** Only acquisition may retry. Never repeat a partially completed UI action. */
export async function withWindow<T>(work: () => Promise<T>, waitMs = 0, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const fd = openSync(join(tmpdir(), `geminidock-${process.getuid!()}.lock`), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const ticket = Symbol();
  waiting.add(ticket);
  try {
    const end = performance.now() + waitMs;
    while (waiting.values().next().value !== ticket || flock(fd, 2 | 4) !== 0) {
      if (performance.now() >= end) throw new WindowBusy("等待 Gemini 窗口超时，本次操作尚未执行。");
      await Bun.sleep(40);
      signal?.throwIfAborted();
    }
    waiting.delete(ticket);
    return await work();
  } finally {
    waiting.delete(ticket);
    closeSync(fd);
  }
}
