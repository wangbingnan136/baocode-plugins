import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readContextRecord } from "../src/context_record.ts";
import { explained } from "../src/failures.ts";
import { fitContent, fitHandoff } from "../src/transport.ts";

const bytes = (text: string) => Buffer.byteLength(text);

describe("a message longer than agy takes", () => {
  const history = (count: number) =>
    [
      "<system-reminder>",
      "What was said follows, as JSON.",
      ...Array.from({ length: count }, (_, i) =>
        JSON.stringify({ role: i % 2 ? "assistant" : "user", text: `#${i} ${"说".repeat(300)}` }),
      ),
      "</system-reminder>",
    ].join("\n");

  test("the history gives way: its first and last messages stay, in the room there is", () => {
    const whole = history(100);
    expect(fitHandoff(whole, bytes(whole))).toBe(whole);
    const fitted = fitHandoff(whole, 20_000);
    expect(bytes(fitted)).toBeLessThanOrEqual(20_000);
    expect(bytes(fitted)).toBeGreaterThan(15_000);
    expect(fitted).toContain("What was said follows");
    expect(fitted).toContain('"#0 ');
    expect(fitted).toContain('"#99 ');
    expect(fitted).not.toContain('"#50 ');
    expect(fitted).toMatch(/\((\d+) of these messages left out/);
    expect(fitted.endsWith("</system-reminder>")).toBe(true);
  });

  test("a rule that shows such a line, or has no history after it, is no history", () => {
    const rule = `<system-reminder>\n{"role":"user" is how a line begins\n${"规则".repeat(9_000)}\n</system-reminder>`;
    expect(bytes(fitHandoff(rule, 10_000))).toBeLessThanOrEqual(10_000);
    const both = fitHandoff(`${rule}\n${history(60)}`, 60_000);
    expect(bytes(both)).toBeLessThanOrEqual(60_000);
    expect(both).toContain('"#59 ');
  });

  test("the longest text goes to a file, its beginning and end stay; what fits is left alone", () => {
    const kept: string[] = [];
    const keep = (text: string) => `/scratch/message-${kept.push(text)}.md`;
    const image = { type: "image", source: {} };
    const long = `BEGINNING ${"长".repeat(50_000)} THE END`;
    const content = [{ type: "text", text: "a short one" }, image, { type: "text", text: long }];
    expect(fitContent(content, 160_000, keep)).toEqual(content);
    expect(kept).toEqual([]);

    const fitted = fitContent(content, 30_000, keep);
    expect(kept).toEqual([long]);
    expect(fitted.slice(0, 2)).toEqual(content.slice(0, 2));
    const said = String(fitted[2]!.text);
    expect(bytes(said) + bytes("a short one")).toBeLessThanOrEqual(30_000);
    expect(said.startsWith("BEGINNING")).toBe(true);
    expect(said.endsWith("THE END")).toBe(true);
    expect(said).toContain("/scratch/message-1.md");

    // Several, none too long alone; and nowhere to keep them.
    const three = fitContent(Array(3).fill({ type: "text", text: long }), 40_000, () => null);
    expect(three.reduce((sum, { text }) => sum + bytes(String(text)), 0)).toBeLessThanOrEqual(40_000);
    expect(String(three[0]!.text)).toContain("Tell the user so.");
  });
});

describe("what agy notes of the context", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "agy-context-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  // Protobuf, as agy 1.6.4 writes it.
  const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) | 128, ...varint(Math.floor(n / 128))]);
  const num = (no: number, n: number) => [...varint(no * 8), ...varint(n)];
  const msg = (no: number, ...body: number[][]) => [...varint(no * 8 + 2), ...varint(body.flat().length), ...body.flat()];
  const str = (no: number, text: string) => msg(no, [...Buffer.from(text)]);
  const row = (limit: number, ...groups: number[][]) =>
    Buffer.from(msg(1, str(3, "other"), msg(9, msg(10, num(1, 700), msg(3, ...groups), num(4, limit)))));

  test("reads the last request's, while agy has the file open and after", () => {
    const file = join(root, "c.db");
    const db = new Database(file);
    db.run("PRAGMA journal_mode = WAL");
    db.run("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
    expect(readContextRecord(file)).toBeNull();
    const add = db.query("INSERT INTO gen_metadata VALUES (?, ?)");
    add.run(0, row(256_000));
    add.run(1, row(512_000,
      msg(1, str(1, "Tools"), num(2, 2), num(4, 540), msg(5, str(1, "read_file"), num(3, 500))),
      msg(1, str(1, "Chat Messages"), num(4, 160))));
    const noted = {
      limit: 512_000,
      parts: [
        { name: "Tools", tokens: 540, items: [{ name: "read_file", tokens: 500 }] },
        { name: "Chat Messages", tokens: 160, items: [] },
      ],
    };
    expect(readContextRecord(file)).toEqual(noted);
    db.close();
    expect(readContextRecord(file)).toEqual(noted);
  });

  test("tells nothing of one that is not there or that it cannot read", () => {
    expect(readContextRecord(join(root, "none.db"))).toBeNull();
    const file = join(root, "c.db");
    writeFileSync(file, "not a database");
    expect(readContextRecord(file)).toBeNull();
    rmSync(file);
    const db = new Database(file);
    db.run("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
    db.query("INSERT INTO gen_metadata VALUES (0, ?)").run(Buffer.from([10, 200, 1, 7]));
    db.close();
    expect(readContextRecord(file)).toBeNull();
  });
});

test("a failure is told as Google said it, with what to do below", () => {
  const quota = "You have exhausted your quota on this model.";
  expect(explained(quota, "zh")).toStartWith(`${quota}\n\n额度用完了`);
  expect(explained(quota, "en")).toContain("another model or account");
  for (const [said, tip] of [
    ["Error 503, Message: The model is overloaded", "忙不过来"],
    ["transport error (ResourceExhausted, HTTP 429): Rate limit", "限流"],
    ["proxyconnect tcp: dial tcp 127.0.0.1:1082: connect: connection refused", "代理"],
    ["PERMISSION_DENIED (code 403): Client does not support Google TOS", "太旧"],
    ["PERMISSION_DENIED (code 403): Verify your account to continue", "验证"],
    ["The prompt could not be submitted. It violates Google's Generative AI Prohibited Use policy", "内容审核"],
  ]) expect(explained(said!, "zh")).toContain(tip!);
  // The app looks for these words, and signs the user out of the conversation.
  const signIn = /auth(?:entication)?\s+required|not\s+(?:authenticated|logged\s+in|signed\s+in)|please\s+(?:sign|log)\s+in|sign\s+in\s+to\s+|logged\s+out/i;
  for (const said of ["429", "503", "403", "timeout", "verify your account", "sensitive words", quota, "does not support Google TOS"]) {
    expect(explained(said, "en")).not.toMatch(signIn);
  }
  expect(explained("Antigravity stopped", "zh")).toBe("Antigravity stopped");
});
