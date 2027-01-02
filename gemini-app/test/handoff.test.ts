import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { contextReport, noteFrom, summaryRequest } from "../src/handoff";
import {
  buildHandoffSnapshot, formatHandoffNote, section, verifyHandoffSnapshot,
} from "../src/handoff-state";
import { recordTaskHandoff, taskHistory } from "../src/task-history";
import { readReply } from "../src/reply";
import { Message } from "../src/proto";
import { checkpoint } from "./checkpoint";
import { encode, FakeGemini } from "./fake_gemini";
import { Store } from "../src/store";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

test("inline array indexes cannot replace a later correction or constraint",()=>{
  const note=checkpoint("keep last").replace("[5]","**[5]**").replace("facts","rows[5] and items[7]");
  expect(section(note,5)).toBe("keep last");
  expect(section(note,7)).toBe("constraints");
});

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

test("handoff snapshot records file hashes, test evidence, unfinished commands and disconnected subtasks", () => {
  const dir = mkdtempSync(join(tmpdir(), "gd-snap-"));
  dirs.push(dir);
  writeFileSync(join(dir, "a.ts"), "export const x = 1;\n");
  const row = (id: number, fromUser: boolean, text: string, extra: any[] = []) => ({
    id, chat: "c_1", fromUser, place: id, version: 1,
    message: new Message(encode([[3, text], ...extra])),
  });
  const rows = [
    row(1, true, "修好 a.ts 并让 bun test 通过"),
    row(2, false, "已改 a.ts", [
      [31, [[1, [[1, "编辑 a.ts"], [8, [[1, [[1, "client"], [2, "edit_file"]]]], [10, "call_edit"]]]]]],
      [31, [[2, [[1, `file://${join(dir, "a.ts")}`], [2, "a.ts"]]]]],
      [31, [[11, [[1, "审查员"], [2, "helper-1"], [3, [[4, "检查"]]]]]]],
    ]),
    row(3, false, "测试运行中", [
      [31, [[1, [[1, "运行测试"], [8, [[1, [[1, "client"], [2, "run_command"]]]], [10, "call_cmd"]]]]]],
      [31, [[5, [[1, 4]]]]],
    ]),
  ];
  const replies = rows.filter(r => !r.fromUser).map(r => readReply(r.message));
  const snapshot = buildHandoffSnapshot({
    cwd: dir, note: checkpoint("bun test 尚未出结果"), rows, replies, goal: "修好 a.ts",
  });
  expect(snapshot.changedFiles.map(f => f.path)).toContain("a.ts");
  expect(snapshot.changedFiles[0]!.sha256).toHaveLength(64);
  expect(snapshot.unfinishedCommands.length).toBe(1);
  expect(snapshot.unfinishedCommands[0]).toMatchObject({ outcome: "unknown", replay: false });
  expect(snapshot.subtasks).toEqual([{ id: "helper-1", name: "审查员", status: "disconnected" }]);

  const note = formatHandoffNote(checkpoint("bun test 尚未出结果"), snapshot,
    verifyHandoffSnapshot(snapshot, { cwd: dir }));
  expect(note).toContain("不能恢复旧授权");
  expect(note).toMatch(/非幂等|不要自动重跑|禁止自动重放/);
  expect(note).toContain("断开");
});

test("handoff verification rejects workspace switch, permission narrowing and post-note edits, and never restores grants", () => {
  const dir = mkdtempSync(join(tmpdir(), "gd-verify-"));
  dirs.push(dir);
  writeFileSync(join(dir, "a.ts"), "v1");
  const rows = [{
    id: 1, chat: "c_1", fromUser: false, place: 1, version: 1,
    message: new Message(encode([
      [3, "done"],
      [31, [[2, [[1, `file://${join(dir, "a.ts")}`], [2, "a.ts"]]]]],
      [32, 2],
    ])),
  }];
  const snapshot = buildHandoffSnapshot({
    cwd: dir, note: checkpoint("ok"), rows, replies: [readReply(rows[0]!.message)],
  });
  expect(verifyHandoffSnapshot(snapshot, { cwd: dir }).stale).toBe(false);

  writeFileSync(join(dir, "a.ts"), "v2 changed after handoff");
  const edited = verifyHandoffSnapshot(snapshot, { cwd: dir });
  expect(edited.stale).toBe(true);
  expect(edited.ok).toBe(false);
  expect(edited.warnings.join("\n")).toContain("a.ts");

  expect(verifyHandoffSnapshot(snapshot, { cwd: "/different" }).ok).toBe(false);
  const narrowed = verifyHandoffSnapshot(snapshot, { cwd: dir, permissionMode: "plan", workspaceTools: ["Read"] });
  expect(narrowed.ok).toBe(false);
  expect(narrowed.warnings.join("\n")).toMatch(/权限|只读/);
});

test("task history rejects forged parent paths, hash collisions across cwd and tampered link files", () => {
  const pluginDataDir = mkdtempSync(join(tmpdir(), "gd-hist-"));
  dirs.push(pluginDataDir);
  const ctx = { host: { pluginDataDir } as any, cwd: "/proj/a" };
  expect(recordTaskHandoff(ctx, "../evil", "first", "note")).toBe(false);
  expect(recordTaskHandoff(ctx, "bad\nid", "first", "note")).toBe(false);
  expect(recordTaskHandoff(ctx, "child", "first", checkpoint("ok"))).toBe(true);
  expect(taskHistory(ctx, "child", () => checkpoint("ok"), 0).count).toBe(0);
  // A link file larger than the bound is ignored without reading unbounded content.
  const file = readdirSync(join(pluginDataDir, "task-handoffs"))[0]!;
  writeFileSync(join(pluginDataDir, "task-handoffs", file), "x".repeat(4096));
  expect(taskHistory(ctx, "child", () => checkpoint("ok"), 1).count).toBe(0);
});

test("Chat only sends manual skills after explicit slash, keeps automatic skills isolated, and refuses Ask/chat mode", async () => {
  const { Chat } = await import("../src/chat");
  const root = mkdtempSync(join(tmpdir(), "gd-chat-skills-"));
  dirs.push(root);
  const skillDir = join(root, "manual");
  mkdirSync(skillDir);
  writeFileSync(join(skillDir, "SKILL.md"), "---\ndisable-model-invocation: true\n---\n执行手动检查 $ARGUMENTS");
  const skillPath = join(skillDir, "SKILL.md");
  const brief = {
    files: [{ path: join(root, "AGENTS.md"), type: "project", text: "保留测试" }],
    skills: [],
    commands: [{ name: "mycheck", description: "手动检查", path: skillPath, isSkill: true }],
  };
  const app = {
    say: (_en: string, zh: string) => zh,
    exclusive: (fn: () => Promise<unknown>) => fn(),
    startTask: async () => { tasksStarted++; return true; },
    checkReviewStart: () => {},
    selected: () => currentChat,
    show: async (id: string) => { currentChat = id; },
    pickModel: async () => {},
    checkReviewWindow: () => {},
    checkEmptyTask: () => {},
    submit: async (text: string) => { submitted.push(text); return null; },
    leaveDraft: async () => {},
    control: (id: string) => askMode && id === "chat-input-mode-ask"
      ? { flag: () => true } : null,
  };
  let tasksStarted = 0;
  let currentChat = "c_new";
  let askMode = false;
  const submitted: string[] = [];
  const f = new FakeGemini();
  const store = new Store(f.path, f.key);
  dirs.push(dirname(f.path));
  const gemini = { app, store: async () => store } as any;
  const emit = new Proxy({}, { get: () => () => {} });
  const ctx = {
    cwd: root, brief, switches: {}, workspace: {}, instanceId: "i1", sessionId: "s1",
    host: { pluginDataDir: join(root, "data") }, emit,
  } as any;
  const chat = new Chat(ctx, gemini, null);
  // Before send resolves with a Row we must write the row when submit is called.
  let seq = 0;
  app.submit = async (text: string) => {
    submitted.push(text);
    f.name(currentChat, `t${++seq}`);
    const id = f.add(currentChat, true, [[3, text]]);
    // chat.follow is not called; return sent row via deliver's store lookup.
    return null;
  };
  await chat.send({ text: "/mycheck src/a.ts" }, "Neon", new AbortController().signal);
  expect(submitted[0]).toContain("执行手动检查 src/a.ts");
  expect(submitted[0]).toContain("保留测试");
  expect(submitted[0]).not.toContain(skillPath);
  expect(submitted[0]).toContain("以下技能仅允许用户手动调用");
  expect(tasksStarted).toBe(1);

  const colleague = new Chat(ctx, gemini, null, "peer");
  await colleague.send({text:"/mycheck never-auto"}, "Neon", new AbortController().signal);
  expect(submitted[1]).not.toContain("执行手动检查");
  expect(submitted[1]).toStartWith("/mycheck never-auto");

  // Resuming an existing task when Gemini's window is in Ask mode is refused before submit.
  f.name("c_new", "已有任务");
  askMode = true;
  const resumed = new Chat(ctx, gemini, "c_new");
  await expect(resumed.send({ text: "继续" }, "Neon", new AbortController().signal)).rejects.toThrow(/任务模式|对话模式/);
  expect(submitted).toHaveLength(2);
});

test("valid long summaries retain the final constraints and pending work even at the maximum size", () => {
  const report = checkpoint("limit").replace("progress","x".repeat(11000))
    .replace("[6] next","[6] verify exact total 177").replace("[7] constraints","[7] Never edit rules.csv");
  expect(noteFrom([{ question:summaryRequest, answer:report, complete:true }])).toBe(report);
  const snapshot=buildHandoffSnapshot({note:report});
  const text=formatHandoffNote(report,snapshot,verifyHandoffSnapshot(snapshot,{}));
  expect(text.endsWith("Never edit rules.csv") || text.includes("Never edit rules.csv\n")).toBe(true);
  expect(text.includes("verify exact total 177")).toBe(true);
  expect(text.length).toBeLessThanOrEqual(24000);
});

test("long handoff outputs are bounded and context reports stay marked as estimates of local thresholds", () => {
  const dir = mkdtempSync(join(tmpdir(), "gd-trunc-"));
  dirs.push(dir);
  const snapshot = buildHandoffSnapshot({ cwd: dir, note: `[1] ${"目标".repeat(5000)}\n[2] ${"测试".repeat(5000)}` });
  const text = formatHandoffNote("x".repeat(30000), snapshot, verifyHandoffSnapshot(snapshot, { cwd: dir }));
  expect(text.length).toBeLessThanOrEqual(24000);
  expect(text).toContain("不能恢复旧授权");

  const report = contextReport(1000, 256_000);
  expect(report.estimated).toBe(true);
  expect(report.autoCompactThreshold).toBe(256_000);
  expect(report.maxTokens).toBe(256_000);
  expect(report.categories[0]!.name).toContain("估算");
});
