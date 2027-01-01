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
    Math.max(...[path, `${path}-wal`].filter((file) => existsSync(file)).map((file) => statSync(file).mtimeMs));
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

  constructor(
    path: string,
    private readonly key: Uint8Array,
  ) {
    this.db = new Database(path, { readonly: true });
    // Gemini writes all the time; wait for it rather than fail.
    this.db.run("PRAGMA busy_timeout = 1000");
  }

  /** The id of the latest message in any chat. */
  latest(): number {
    return this.db.query<{ id: number | null }, []>("SELECT max(Z_PK) AS id FROM ZCHATMESSAGESTOREDMODEL").get()?.id ?? 0;
  }

  /** How Gemini names a chat, and whether no other has that name; null when it has no such chat. */
  name(chat: string): { title: string; alone: boolean } | null {
    const titles = new Map(
      this.db
        .query<{ chat: string; sealed: Uint8Array }, []>(
          "SELECT ZCHATUUID AS chat, ZENCRYPTEDPROTOBYTES AS sealed FROM ZCHATINFOSTOREDMODEL",
        )
        .all()
        .map((row) => [row.chat, new Message(unseal(row.sealed, this.key)).text(TITLE)]),
    );
    const title = titles.get(chat);
    if (title === undefined) return null;
    return { title, alone: [...titles.values()].filter((other) => other === title).length === 1 };
  }

  /** The messages saved after another one, in the chat or in any. */
  saved(id: number, chat: string | null): Row[] {
    return this.rows("Z_PK > ?1 AND (?2 IS NULL OR ZCHATUUID = ?2)", id, chat);
  }

  /** A completed handoff can be recognized after restart without loading the whole task. */
  lastPair(chat: string): Row[] {
    return this.rows("Z_PK IN (SELECT Z_PK FROM ZCHATMESSAGESTOREDMODEL WHERE ZCHATUUID = ?1 ORDER BY ZMESSAGEINDEX DESC, Z_PK DESC LIMIT 2)", chat);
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
