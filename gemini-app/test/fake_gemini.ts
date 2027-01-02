// Stands in for Gemini: writes chats to a file of the same kind, sealed the same way.
import { Database } from "bun:sqlite";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A message as pairs of a field number and its value; an array of pairs is a message within. */
export type Fields = [field: number, value: number | string | Uint8Array | Fields][];

function varint(value: number): number[] {
  const bytes: number[] = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128);
  return [...bytes, value];
}

export function encode(fields: Fields): Uint8Array {
  return Buffer.concat(
    fields.map(([field, value]) => {
      if (typeof value === "number") return Buffer.from([...varint(field * 8), ...varint(value)]);
      const bytes = typeof value === "string" ? Buffer.from(value) : value instanceof Uint8Array ? value : encode(value);
      return Buffer.concat([Buffer.from([...varint(field * 8 + 2), ...varint(bytes.length)]), bytes]);
    }),
  );
}

export function seal(content: Uint8Array, key: Uint8Array): Uint8Array {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const body = Buffer.concat([cipher.update(content), cipher.final(), cipher.getAuthTag()]);
  const details = encode([[1, 2], [2, 1], [3, 1], [4, nonce], [5, body.length]]);
  const header = Buffer.alloc(12);
  Buffer.from("2ebafeca2ebafeca", "hex").copy(header);
  header.writeUInt32LE(details.length, 8);
  return Buffer.concat([header, details, body]);
}

export class FakeGemini {
  readonly key = randomBytes(32);
  readonly path = join(mkdtempSync(join(tmpdir(), "gemini-chats-")), "ChatInfo2.store");
  private readonly db = new Database(this.path, { create: true });
  private id = 0;

  constructor() {
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("CREATE TABLE ZCHATINFOSTOREDMODEL (ZCHATUUID VARCHAR, ZENCRYPTEDPROTOBYTES BLOB)");
    this.db.run(
      "CREATE TABLE ZCHATMESSAGESTOREDMODEL (Z_PK INTEGER PRIMARY KEY, Z_OPT INTEGER, ZISUSERTURN INTEGER, ZMESSAGEINDEX INTEGER, ZCHATUUID VARCHAR, ZENCRYPTEDPROTOBYTES BLOB)",
    );
  }

  close() { this.db.close(); }

  name(chat: string, title: string): void {
    this.db.run("INSERT INTO ZCHATINFOSTOREDMODEL VALUES (?, ?)", [chat, seal(encode([[1, chat], [10, title]]), this.key)]);
  }

  /** Adds a message at the end of the chat; an `id` of its own has it saved before others that come earlier in the chat. */
  add(chat: string, fromUser: boolean, fields: Fields, id = (this.id += 10)): number {
    this.db.run(
      `INSERT INTO ZCHATMESSAGESTOREDMODEL
       VALUES (?1, 1, ?2, (SELECT 1 + ifnull(max(ZMESSAGEINDEX), 0) FROM ZCHATMESSAGESTOREDMODEL WHERE ZCHATUUID = ?3), ?3, ?4)`,
      [id, fromUser ? 1 : 0, chat, seal(encode(fields), this.key)],
    );
    return id;
  }

  /** Numbers the messages of a chat anew, from 0 instead of 1. */
  renumber(chat: string): void {
    this.db.run("UPDATE ZCHATMESSAGESTOREDMODEL SET ZMESSAGEINDEX = ZMESSAGEINDEX - 1 WHERE ZCHATUUID = ?", [chat]);
  }

  /** Puts a new row in the place of one still being written. */
  replace(id: number, fields: Fields): number {
    this.db.run("UPDATE ZCHATMESSAGESTOREDMODEL SET Z_PK = ?, Z_OPT = 1, ZENCRYPTEDPROTOBYTES = ? WHERE Z_PK = ?", [
      (this.id += 10),
      seal(encode(fields), this.key),
      id,
    ]);
    return this.id;
  }

  change(id: number, fields: Fields): void {
    this.db.run("UPDATE ZCHATMESSAGESTOREDMODEL SET Z_OPT = Z_OPT + 1, ZENCRYPTEDPROTOBYTES = ? WHERE Z_PK = ?", [
      seal(encode(fields), this.key),
      id,
    ]);
  }
}
