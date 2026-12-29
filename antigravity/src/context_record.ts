import { Database, constants } from "bun:sqlite";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

export interface AgyContextPart {
  name: string;
  tokens: number;
  items: { name: string; tokens: number }[];
}

export interface AgyContextRecord {
  /** Where agy compacts the conversation, in tokens: well before its model is full. */
  limit: number;
  /** What fills the context, as agy counts it: its last request alone keeps this. */
  parts: AgyContextPart[];
}

type Field = [no: number, value: number | Uint8Array];

/** One protobuf message's numbers and byte strings. */
function fields(buf: Uint8Array): Field[] {
  const out: Field[] = [];
  let at = 0;
  const varint = (): number => {
    let value = 0;
    for (let unit = 1; ; unit *= 128) {
      if (at >= buf.length) throw new RangeError("Cut short");
      const byte = buf[at++]!;
      value += (byte & 127) * unit;
      if (byte < 128) return value;
    }
  };
  while (at < buf.length) {
    const tag = varint();
    const no = Math.floor(tag / 8);
    const kind = tag % 8;
    if (kind === 0) out.push([no, varint()]);
    else if (kind === 2) {
      const length = varint();
      out.push([no, buf.subarray(at, (at += length))]);
    } else if (kind === 1) at += 8;
    else if (kind === 5) at += 4;
    else throw new RangeError(`Wire type ${kind}`);
  }
  return out;
}

const messages = (all: Field[], no: number): Uint8Array[] =>
  all.flatMap(([n, value]) => (n === no && typeof value !== "number" ? [value] : []));
const number = (all: Field[], no: number): number => {
  const value = all.findLast(([n]) => n === no)?.[1];
  return typeof value === "number" ? value : 0;
};
const text = (all: Field[], no: number): string =>
  new TextDecoder().decode(messages(all, no).at(-1));

/**
 * What agy (1.5.8 on) notes of the context with each request, in the
 * conversation's own database: ACP tells no more than how full it is, against
 * all its model holds. Null for one that has none, or keeps it another way.
 */
export function readContextRecord(file: string): AgyContextRecord | null {
  if (!existsSync(file)) return null;
  let db: Database | null = null;
  try {
    // One that agy has closed is without the files SQLite would share with it.
    db = existsSync(`${file}-wal`)
      ? new Database(file, { readonly: true })
      : new Database(
          `${pathToFileURL(file).href}?immutable=1`,
          constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
        );
    const row = db
      .query("SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1")
      .get() as { data: Uint8Array } | null;
    if (!row) return null;
    let context = fields(row.data);
    for (const no of [1, 9, 10]) context = fields(messages(context, no).at(-1)!);
    const limit = number(context, 4);
    if (limit <= 0) return null;
    const parts = messages(context, 3)
      .flatMap((groups) => messages(fields(groups), 1))
      .map((group) => {
        const own = fields(group);
        return {
          name: text(own, 1),
          tokens: number(own, 4),
          items: messages(own, 5).map((item) => {
            const of = fields(item);
            return { name: text(of, 1), tokens: number(of, 3) };
          }),
        };
      });
    return { limit, parts };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}
