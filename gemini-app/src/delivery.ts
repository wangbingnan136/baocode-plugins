import type { KernelSessionContext } from "@baocode/kernel-sdk";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Row, Store } from "./store";
import { lockSession } from "./window-lock";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Receipt = { chat: string; message: number; match: string; model: string; done: boolean; input?: string; turn?: string };
const inputHash = (text: string) => hash(text.replace(/\s+/g, " ").trim());

/** The shared DioCode session survives process changes. Never persist the user's message or authorization. */
export class Delivery {
  private file?: string;
  private record?: Receipt;
  private journal?: number;
  private readonly attempted = new Set<string>();

  constructor(private ctx: KernelSessionContext) {
    if (ctx.persist === false || !ctx.sessionId || !ctx.host?.pluginDataDir) return;
    const dir = join(ctx.host.pluginDataDir, "task-receipts");
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const d = lstatSync(dir);
      if (!d.isDirectory() || d.uid !== process.getuid!() || (d.mode & 0o077)) return;
      this.file = join(dir, hash(JSON.stringify([ctx.cwd, ctx.sessionId, ctx.accountId])));
    } catch { /* Receipt persistence is optional. */ }
  }

  claim() {
    if (!this.file) return;
    const fd = lockSession(this.file + ".lock");
    const release = () => {
      this.journal = undefined;
      closeSync(fd);
    };
    try {
      // Keep only turn digests in the locked file, including attempts with a missing acknowledgement.
      const size = fstatSync(fd).size;
      if (size % 65 !== 0) throw Error("Incomplete turn record");
      const entries = readFileSync(fd,"utf8");
      if (entries.length !== size) throw Error("Incomplete turn record");
      for (const digest of entries.split("\n")) {
        if (!digest) continue;
        if (!/^[a-f0-9]{64}$/.test(digest)) throw Error("Invalid turn record");
        this.attempted.add(digest);
      }
      this.journal = fd;
      const stat = lstatSync(this.file, { throwIfNoEntry: false });
      if (!stat && !this.record) return release;
      if (stat?.isFile() && stat.size <= 1024 && stat.nlink === 1 && stat.uid === process.getuid!() && !(stat.mode & 0o077)) {
        const r = JSON.parse(readFileSync(this.file, "utf8"));
        if (typeof r.chat === "string" && /^[\w-]{1,128}$/.test(r.chat) && Number.isSafeInteger(r.message) &&
            typeof r.done === "boolean" && typeof r.model === "string" && /^[a-f0-9]{64}$/.test(r.match)) {
          this.record = r;
          return release;
        }
      }
    } catch { /* Never replace an unreadable receipt by replaying a turn. */ }
    release();
    throw Error("无法核验已有任务回执，未重新发送。");
  }

  get chat() { return this.record?.chat; }

  repeated(turn: string) {
    if (!this.ctx.sessionId) return false;
    const id = hash(turn);
    if (this.pending?.turn === id) return false;
    return this.attempted.has(id) || this.record?.turn === id;
  }

  attempt(turn: string) {
    if (!this.ctx.sessionId) return;
    const id = hash(turn);
    if (this.attempted.has(id)) throw Error("本轮已尝试提交，未重复执行。");
    if (this.file) {
      if (this.journal === undefined) throw Error("未持有任务回执，未发送。");
      writeFileSync(this.journal,id+"\n");
      fsyncSync(this.journal);
    }
    this.attempted.add(id);
  }

  get pending() { return this.record && !this.record.done ? this.record : undefined; }

  private save(record: Receipt) {
    this.record = record;
    if (!this.file) return;
    const temp = this.file + "." + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      renameSync(temp, this.file);
    } catch {
      try { unlinkSync(temp); } catch {}
      this.file = undefined;
      this.ctx.emit.notice("delivery", "warning", "本次任务只能在当前进程接收，未保存恢复位置。");
    }
  }

  sent(row: Row, model: string, turn?: string, question?: string) {
    this.save({
      chat: row.chat, message: row.id, match: hash(row.message.text(3)), model, done: false,
      ...(turn && question ? { turn: hash(turn), input: inputHash(question) } : {}),
    });
  }

  distinct(turn: string, question: string) {
    const previous = this.pending;
    return !!previous?.input && !!previous.turn && previous.turn !== hash(turn) &&
      previous.input !== inputHash(question) && !!question.trim();
  }

  finish() {
    if (this.pending) this.save({...this.pending,done:true});
  }

  read(store: Store, chat: string | null, pendingOnly = false) {
    const r = pendingOnly ? this.pending : this.record;
    if (!r || (chat && r.chat !== chat)) return;
    const row = store.message(r.chat, r.message);
    if (!row?.fromUser || hash(row.message.text(3)) !== r.match) return;
    return {row, model:r.model};
  }
}
