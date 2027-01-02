import type { KernelSessionContext } from "@baocode/kernel-sdk";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Row, Store } from "./store";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Receipt = { chat: string; message: number; match: string; model: string; done: boolean; input?: string; turn?: string };
const inputHash = (text: string) => hash(text.replace(/\s+/g, " ").trim());

/** The shared DioCode session survives process changes. Never persist the user's message or authorization. */
export class Delivery {
  private file?: string;
  private record?: Receipt;

  constructor(private ctx: KernelSessionContext) {
    if (ctx.persist === false || !ctx.sessionId || !ctx.host?.pluginDataDir) return;
    const dir = join(ctx.host.pluginDataDir, "task-receipts");
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const d = lstatSync(dir);
      if (!d.isDirectory() || d.uid !== process.getuid!() || (d.mode & 0o077)) return;
      const file = join(dir, hash(JSON.stringify([ctx.cwd, ctx.sessionId, ctx.accountId])));
      this.file = file;
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.size > 1024 || stat.nlink !== 1 || stat.uid !== d.uid || (stat.mode & 0o077)) return;
      const r = JSON.parse(readFileSync(file, "utf8"));
      if (/^[\w-]{1,128}$/.test(r.chat) && typeof r.chat === "string" && Number.isSafeInteger(r.message) &&
        typeof r.done === "boolean" && typeof r.model === "string" && /^[a-f0-9]{64}$/.test(r.match)) this.record = r;
    } catch { /* Receipt persistence is optional. */ }
  }

  get pending() { return this.record && !this.record.done ? this.record : undefined; }
  get completed() { return this.record?.done === true; }

  private save(record: Receipt) {
    this.record = record;
    if (!this.file) return;
    const temp = this.file + "." + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      renameSync(temp, this.file);
    } catch {
      try { unlinkSync(temp); } catch {}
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
