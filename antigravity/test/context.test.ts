import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readContextRecord } from "../src/context_record.ts";
import { explained } from "../src/failures.ts";
import { buildHandoffReminder, checkpointRequests, fitContent, fitHandoff } from "../src/transport.ts";

const bytes = (text: string) => Buffer.byteLength(text);

describe("a message longer than agy takes", () => {
  const entry = (type: string, content: string) => ({type, message: {role: type, content}});
  test("a hundred short amendments fit without crowding out the original or an early correction", () => {
    const lines = Array.from({length:100},(_,i)=>"Change "+i+" to "+(i*17));
    expect(checkpointRequests(lines.map(text=>entry("user",text)))).toEqual(lines);
  });
  test("checkpoint excerpts are bounded to current user text, surviving repeated compaction only on this branch", () => {
    const current = [
      entry("user", "BEFORE CLEAR"),
      {type:"system",subtype:"compact_boundary"},
      {...entry("user", "MODEL SUMMARY"), isCompactSummary:true, agyUserExcerpts:["Opening rule"]},
      {type:"user", message:{content:[
        {type:"tool_result",content:"TOOL RESULT"},
        {type:"text",text:"<system-reminder>APP NOTE</system-reminder>new rule"},
      ]}},
      {...entry("user","META"),isMeta:true},
      {...entry("user","LOCAL"),agyLocalOnly:true},
      entry("assistant","REPLY"),entry("user","/compact"),entry("user","[Request interrupted by user]"),
    ];
    expect(checkpointRequests(current)).toEqual(["Opening rule", "new rule"]);
    expect(checkpointRequests([entry("user","/src/parser.ts must stay strict")])).toEqual(["/src/parser.ts must stay strict"]);
    const more = checkpointRequests([...current, ...Array.from({length:20},(_,i) =>
      entry("user","start "+i+" "+"💡\n".repeat(4_000)+" end "+i))]);
    expect(more.length).toBe(8);
    expect(more[0]).toBe("Opening rule");
    expect(more.at(-1)).toStartWith("start 19 ");
    expect(more.at(-1)).toEndWith(" end 19");
    expect(bytes(JSON.stringify(more)) < 8_000).toBe(true);
    expect(JSON.stringify(more)).not.toContain("�");
    expect(checkpointRequests([...current, {type:"system",subtype:"compact_boundary"}])).toEqual([]);
  });

  test("the available budget belongs to the whole handoff, including the end of each instruction", () => {
    const text = "START " + "🧪".repeat(9_000) + " END";
    const reminder = buildHandoffReminder([entry("user", text)])!;
    expect(reminder.includes(text)).toBe(true);
  });

  test("a verbose assistant cannot displace corrections or either end of a checkpoint", () => {
    const reminder = buildHandoffReminder([
      {...entry("user", "SUMMARY " + "中\n".repeat(12_000) + " KEEP_LOCK"), isCompactSummary: true},
      entry("assistant", "log".repeat(12_000)),
      entry("user", "CORRECTION use the last duplicate"),
      entry("assistant", "a".repeat(24_000)),
      entry("user", "REVISED sort by first occurrence"),
      entry("assistant", "b".repeat(24_000) + " TEST_PENDING"),
    ], {budget: 6_000})!;
    const rows = reminder.split("\n").filter(line => line.startsWith("{"));
    for (const line of rows) JSON.parse(line);
    expect(bytes(rows.join("\n")) <= 6_000).toBe(true);
    expect(rows.map(line => JSON.parse(line).text).join(" ")).toMatch(/SUMMARY[\s\S]*KEEP_LOCK.*CORRECTION.*REVISED.*TEST_PENDING/);
  });

  test("many small texts share the same total byte limit and keep attachments in order", () => {
    const chunk = (i: number) => ({type: "text", text: "#" + i + " " + "字".repeat(1000)});
    const parts = Array.from({length: 90}, (_, i) => chunk(i));
    const kept: string[] = [];
    const image = {type: "image", source: {}};
    const endImage = {type:"image", source: {}};
    const out = fitContent([...parts.slice(0, 3), image, ...parts.slice(3, 87), endImage, ...parts.slice(87), {type:"text",text:"FINAL QUESTION"}],
      160_000, s => "/scratch/" + kept.push(s) + ".md");
    const text = out.map(b => b.text ?? "").join("");
    expect(bytes(text) <= 160_000).toBe(true);
    expect(out.indexOf(image)).toBeGreaterThan(0);
    expect(out.findIndex(b=>String(b.text).includes("#4 "))).toBeGreaterThan(out.indexOf(image));
    expect(out.findIndex(b=>String(b.text).includes("#84 "))).toBeLessThan(out.indexOf(endImage));
    expect(text.startsWith("#0 ")).toBe(true);
    expect(text.endsWith("FINAL QUESTION")).toBe(true);
    expect(kept.length).toBeLessThanOrEqual(2);
    expect(parts.every(p => text.includes(p.text) || kept.some(k => k.includes(p.text)))).toBe(true);
  });

  const history = (count: number) =>
    [
      "<system-reminder>",
      "What was said follows, as JSON.",
      ...Array.from({ length: count }, (_, i) =>
        JSON.stringify({ role: i % 2 ? "assistant" : "user", text: `#${i} ${"说".repeat(300)}` }),
      ),
      "</system-reminder>",
    ].join("\n");

  test("an oversized rule still closes its reminder and leaves room for the latest correction", () => {
    const rule = "<system-reminder>\nRULE_START " + "规则".repeat(43_000) + " RULE_END\n</system-reminder>";
    const incoming = rule + "\n" + history(30);
    const saved: string[] = [];
    const text = fitHandoff(incoming,24_000, raw => { saved.push(raw); return "/task/notes.md"; });
    expect(bytes(text) <= 24_000).toBe(true);
    expect(text.startsWith("<system-reminder>")).toBe(true);
    expect(text.endsWith("</system-reminder>")).toBe(true);
    expect(text.match(/<system-reminder>/g)?.length).toBe(text.match(/<\/system-reminder>/g)?.length);
    for (const marker of ["RULE_START","RULE_END",'"#29 ',"/task/notes.md"]) expect(text.includes(marker)).toBe(true);
    expect(saved.length === 1 && saved[0] === incoming).toBe(true);
  });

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
