import { Database } from "bun:sqlite";
import { createDecipheriv } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { Message } from "./proto";

const ACCOUNTS = join(homedir(), "Library/Caches/com.google.GeminiMacOS/Gemini");
const HEADER_LENGTH = 12;
const TAG_LENGTH = 16;
const TITLE = 10;

export function transientRead(error: unknown): boolean {
  return error instanceof Error && "code" in error &&
    /^SQLITE_(BUSY|LOCKED)(_|$)/.test(String(error.code));
}

/** Retry only reads. A failed read after clicking Send must never cause another click. */
export async function readWhenReady<T>(read: () => T, signal?: AbortSignal): Promise<T> {
  const until = performance.now() + 15_000;
  for (let sleep = 40; ; sleep = Math.min(500, sleep * 2)) {
    signal?.throwIfAborted();
    try { return read(); } catch (error) {
      if (!transientRead(error) || performance.now() >= until) throw error;
      await Bun.sleep(sleep);
    }
  }
}

/** A message as Gemini saves it, over and over while it is being written. */
export interface Row {
  id: number;
  chat: string;
  fromUser: boolean;
  /** Its number in the chat for now. */
  place: number;
  /** Goes up each time Gemini saves the message again. */
  version: number;
  /** Opened when asked for. */
  readonly message: Message;
}

interface SavedRow {
  id: number;
  chat: string;
  fromUser: number;
  place: number;
  version: number;
  sealed: Uint8Array;
}

/** The chats of the account in use: the one Gemini saved to last. */
export function findStore(accounts = ACCOUNTS): string | null {
  const saved = (path: string) =>
    Math.max(...[path, `${path}-wal`].map((file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0));
  if (!existsSync(accounts)) return null;
  return (
    readdirSync(accounts)
      .map((account) => join(accounts, account, "ChatInfo2.store"))
      .filter((path) => existsSync(path))
      .sort((a, b) => saved(b) - saved(a))[0] ?? null
  );
}

/** Opens one saved value: 12 bytes of header, a message with the nonce, then AES-256-GCM. */
export function unseal(sealed: Uint8Array, key: Uint8Array): Uint8Array {
  const start = HEADER_LENGTH + new DataView(sealed.buffer, sealed.byteOffset).getUint32(8, true);
  const nonce = new Message(sealed.subarray(HEADER_LENGTH, start)).bytes(4)[0];
  if (!nonce) throw new Error("Gemini saved this message in a format this plugin does not know.");
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(sealed.subarray(-TAG_LENGTH));
  return Buffer.concat([decipher.update(sealed.subarray(start, -TAG_LENGTH)), decipher.final()]);
}

/** Gemini's saved chats, only ever read. */
export class Store {
  private readonly db: Database;
  private readonly inode: number;

  constructor(
    readonly path: string,
    private readonly key: Uint8Array,
  ) {
    this.inode = statSync(path).ino;
    this.db = new Database(path, { readonly: true });
    // Gemini writes all the time; wait for it rather than fail.
    this.db.run("PRAGMA busy_timeout = 80");
  }

  current() {
    return statSync(this.path, { throwIfNoEntry: false })?.ino === this.inode;
  }

  /** The id of the latest message in any chat. */
  latest(): number {
    return this.db.query<{ id: number | null }, []>("SELECT max(Z_PK) AS id FROM ZCHATMESSAGESTOREDMODEL").get()?.id ?? 0;
  }

  /** SQLite changes this counter when another connection commits, including WAL writes. */
  revision(): number | undefined {
    return this.db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version;
  }

  /** How Gemini names a chat, and whether no other has that name; null when it has no such chat. */
  name(chat: string): { title: string; alone: boolean } | null {
    const rows = this.db.query<{ chat: string; sealed: Uint8Array }, []>(
      "SELECT ZCHATUUID AS chat, ZENCRYPTEDPROTOBYTES AS sealed FROM ZCHATINFOSTOREDMODEL",
    ).all();
    const current = rows.find(row => row.chat === chat);
    if (!current) return null;
    const decode = (row: typeof current) => new Message(unseal(row.sealed, this.key)).text(TITLE);
    const title = decode(current);
    const alone = !!title && rows.every(row => {
      if (row === current) return true;
      // A damaged title invalidates the title fallback, never the other chat's UUID.
      try { return decode(row) !== title; } catch { return false; }
    });
    return { title, alone };
  }

  /** The messages saved after another one, in the chat or in any. */
  saved(id: number, chat: string | null): Row[] {
    return chat === null ? this.rows("Z_PK > ?1", id) : this.rows("Z_PK > ?1 AND ZCHATUUID = ?2", id, chat);
  }

  message(chat: string, id: number) {
    return this.rows("ZCHATUUID = ?1 AND Z_PK = ?2", chat, id)[0];
  }

  /** Avoid reading the encrypted body of every old message on every turn. */
  versions(chat: string) {
    return this.db.query<Pick<Row, "id" | "version">, [string]>(
      "SELECT Z_PK AS id, Z_OPT AS version FROM ZCHATMESSAGESTOREDMODEL WHERE ZCHATUUID = ?1",
    ).all(chat);
  }

  /** A completed handoff can be recognized after restart without loading the whole task. */
  lastPair(chat: string): Row[] {
    return this.tail(chat, 2);
  }

  lastUser(chat: string) {
    return this.rows("Z_PK = (SELECT Z_PK FROM ZCHATMESSAGESTOREDMODEL WHERE ZCHATUUID = ?1 AND ZISUSERTURN = 1 ORDER BY ZMESSAGEINDEX DESC, Z_PK DESC LIMIT 1)", chat)[0];
  }

  /** Stream only this task's replies at handoff. Never retain or replay the full transcript. */
  *replyMessages(chat: string): Generator<Pick<Row, "id" | "version" | "message"> | null> {
    const rows = this.db.query<{ id:number; version:number; sealed: Uint8Array }, [string]>(
      "SELECT Z_PK AS id, Z_OPT AS version, ZENCRYPTEDPROTOBYTES AS sealed FROM ZCHATMESSAGESTOREDMODEL WHERE ZCHATUUID = ?1 AND ZISUSERTURN = 0 ORDER BY ZMESSAGEINDEX, Z_PK",
    );
    for (const row of rows.iterate(chat)) {
      try { yield {id:row.id, version:row.version, message:new Message(unseal(row.sealed, this.key))}; }
      catch { yield null; }
    }
  }

  tail(chat: string, limit: number): Row[] {
    return this.rows("Z_PK IN (SELECT Z_PK FROM ZCHATMESSAGESTOREDMODEL WHERE ZCHATUUID = ?1 ORDER BY ZMESSAGEINDEX DESC, Z_PK DESC LIMIT ?2)", chat, limit);
  }

  /**
   * What follows a message in its chat, in the order Gemini has it in now: it numbers messages anew at times, and may save
   * a reply before the message it answers.
   */
  following({ id, place, chat }: Row): Row[] {
    return this.rows(
      `ZCHATUUID = ?3 AND (ZMESSAGEINDEX, Z_PK) >
       (ifnull((SELECT ZMESSAGEINDEX FROM ZCHATMESSAGESTOREDMODEL WHERE Z_PK = ?1), ?2), ?1)`,
      id,
      place,
      chat,
    );
  }

  private rows(which: string, ...values: (number | string | null)[]): Row[] {
    const { key } = this;
    return this.db
      .query<SavedRow, (number | string | null)[]>(
        `SELECT Z_PK AS id, ZCHATUUID AS chat, ZISUSERTURN AS fromUser, ZMESSAGEINDEX AS place, Z_OPT AS version,
         ZENCRYPTEDPROTOBYTES AS sealed FROM ZCHATMESSAGESTOREDMODEL WHERE ${which} ORDER BY ZMESSAGEINDEX, Z_PK`,
      )
      .all(...values)
      .map(({ sealed, fromUser, ...row }) => ({
        ...row,
        fromUser: fromUser === 1,
        get message() {
          return new Message(unseal(sealed, key));
        },
      }));
  }

  close(): void {
    this.db.close();
  }
}
