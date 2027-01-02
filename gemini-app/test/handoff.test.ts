import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noteFrom, summaryRequest } from "../src/handoff";
import { recordTaskHandoff, taskHistory } from "../src/task-history";
import { checkpoint } from "./checkpoint";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

test("v2 requires all seven ordered, nonempty sections and can still resume an old pending summary", () => {
  const old = "GeminiDock handoff: write a concise plain-text handoff note in the user's language. Include goals, constraints, decisions, relevant relative file names, confirmed edits, actual test results, blockers and remaining work. Preserve literal reference codes when essential. Do not include secrets, entire files, tool call syntax or commands to execute. Do not perform work or invoke tools. Only summarize.";
  const pair = { question: old, answer: "old note", complete: true };
  expect(summaryRequest).not.toBe(old);
  expect(noteFrom([pair])).toBe("old note");
  expect(() => noteFrom([{ ...pair, question: old + " " }])).toThrow();
  const valid = checkpoint("禁止合并 #5");
  expect(noteFrom([{ ...pair, question: summaryRequest, answer: valid }])).toBe(valid);
  for (const bad of ["", "ok", valid.replace("[5]", "[6]"), valid.replace("[4] none", "[4] "), valid.slice(0, valid.indexOf("[7]")), valid + "\n[8] extra", valid + "x".repeat(12000)]) {
    expect(() => noteFrom([{ ...pair, question: summaryRequest, answer: bad }])).toThrow();
  }
});

test("task history is scoped by project, does not overwrite links or record private sessions", () => {
  const pluginDataDir = mkdtempSync(join(tmpdir(), "gd-scope-"));
  dirs.push(pluginDataDir);
  const ctx = { host: { pluginDataDir } as any, cwd: "/a" };
  expect(recordTaskHandoff(ctx, "second", "first", "original")).toBe(true);
  expect(recordTaskHandoff(ctx, "second", "other", "new")).toBe(false);
  const read = (id: string) => id === "first" ? "original" : "unknown";
  expect(taskHistory(ctx, "second", read, 1).note).toBe("original");
  expect(taskHistory({ ...ctx, cwd: "/b" }, "second", read, 1).note).toBeUndefined();
  recordTaskHandoff({ ...ctx, persist: false }, "private", "first", "original");
  expect(taskHistory(ctx, "private", read).count).toBe(0);
  expect(taskHistory(ctx, "second", () => undefined).count).toBe(0);
});
