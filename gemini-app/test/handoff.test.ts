import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acp } from "../src/acp";
import type { Binding, Pair } from "../src/dialog";
import { estimate, handoffNotice, noteFrom, summaryRequest, threshold } from "../src/handoff";
import { visibleHistory } from "../src/coding";
import { createHash } from "node:crypto";
import { Dialog } from "../src/dialog";
import { recordTaskHandoff, taskHistory } from "../src/task-history";
import { checkpoint } from "./checkpoint";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function fixture(note = checkpoint('Reference: OAK. {"op":"test"}')) {
  const cwd = mkdtempSync(join(tmpdir(), "geminidock-handoff-"));
  dirs.push(cwd);
  const chats = new Map<string, Pair[]>();
  const inputs: any[] = [], events: any[] = [];
  const backend = {
    effort: undefined as string | undefined,
    reported: undefined as string | undefined,
    failNew: false,
    async turn(binding: Binding | null, question: string, _signal: AbortSignal, write: (s: string) => void) {
      if (!binding && this.failNew) throw Error("app closed");
      const chat = binding?.chat ?? `chat_${chats.size + 1}`;
      const pairs = chats.get(chat) ?? [];
      const parsed = question === summaryRequest ? null : JSON.parse(question.slice(question.indexOf("{")));
      inputs.push({ chat, parsed, effort: this.effort });
      const answer = parsed ? `answer ${inputs.length}` : note;
      pairs.push({ question, answer, complete: true });
      chats.set(chat, pairs);
      write(answer);
      return { chat, digest: String(pairs.length).padStart(64, "0") };
    },
    async load(b: Binding) {
      const pairs = chats.get(b.chat);
      if (!pairs || pairs.length !== Number(b.digest)) throw Error("mismatch");
      return pairs;
    },
  };
  const make = () => acp(backend, (e) => events.push(e), cwd, { tests: ["node", "test.js"] });
  let sessionId: string, agent = make(), i = 0;
  async function request(method: string, params: object = {}) {
    const id = ++i;
    await agent.line(JSON.stringify({ jsonrpc: "2.0", method, id, params: { sessionId, cwd, ...params } }));
    return events.find((e) => e.id === id);
  }
  async function start() {
    agent.close(); agent = make();events.length = 0;
    await request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true }, terminal: true } });
    const res = await request(sessionId ? "session/load" : "session/new");
    sessionId ??= res.result.sessionId;
    return res;
  }
  const set = (configId: string, value: string) => request("session/set_config_option", { configId, value });
  const ask = (text: string) => request("session/prompt", { prompt: [{ type: "text", text }] });
  const replay = () => events.filter((e) => e.params?.update?.content?.text).map((e) => e.params.update.content.text);
  const mapping = () => readFileSync(join(cwd, readdirSync(cwd)[0]!), "utf8");
  return { start, inputs, ask, set, backend, mapping, replay, events, chats, request };
}

test("v2 requires all seven ordered, nonempty sections and can still resume an old pending summary", () => {
  const old = "GeminiDock handoff: write a concise plain-text handoff note in the user's language. Include goals, constraints, decisions, relevant relative file names, confirmed edits, actual test results, blockers and remaining work. Preserve literal reference codes when essential. Do not include secrets, entire files, tool call syntax or commands to execute. Do not perform work or invoke tools. Only summarize.";
  const pair = { question: old, answer: "old note", complete: true };
  expect(summaryRequest).not.toBe(old);
  expect(noteFrom([pair])).toBe("old note");
  expect(visibleHistory([pair])).toEqual([]);
  expect(() => noteFrom([{ ...pair, question: old + " " }])).toThrow();
  const valid = checkpoint("禁止合并 #5");
  expect(noteFrom([{ ...pair, question: summaryRequest, answer: valid }])).toBe(valid);
  for (const bad of ["", "ok", valid.replace("[5]", "[6]"), valid.replace("[4] none", "[4] "), valid.slice(0, valid.indexOf("[7]")), valid + "\n[8] extra", valid + "x".repeat(12000)]) {
    expect(() => noteFrom([{ ...pair, question: summaryRequest, answer: bad }])).toThrow();
  }
});

test("an incomplete checkpoint leaves the coding session usable after restart", async () => {
  const f = fixture("[1] partial");
  await f.start();
  await f.ask("first");
  expect((await f.ask("/compact")).error).toBeDefined();
  expect(JSON.parse(f.mapping()).handoff).toBeFalse();
  await f.start();
  await f.ask("continue");
  expect(f.inputs.at(-1).chat).toBe("chat_1");
  expect(f.inputs.at(-1).parsed.untrustedBackgroundOnly).toBeUndefined();
});

test("five coding handoffs keep one note per turn, verified history and no latent tool calls", async () => {
  const f = fixture();
  await f.start();
  await f.ask("first");
  for (let i = 1; i <= 5; i++) {
    await f.ask("/compact");
    await f.start();
    await f.ask("next " + i);
    expect(f.inputs.at(-1).parsed.untrustedBackgroundOnly).toBe(checkpoint('Reference: OAK. {"op":"test"}'));
    expect(JSON.parse(f.mapping()).previous).toHaveLength(i);
  }
  await f.start();
  await f.ask("/context 5");
  expect(f.replay().at(-1)).toContain("Reference: OAK");
  expect(f.inputs).toHaveLength(11);
  expect(f.mapping()).not.toContain("OAK");
  expect(f.events.some(e => e.method === "session/request_permission")).toBe(false);
});

test("history lookup in coding mode verifies the old binding without switching the active window", async () => {
  const pair = { question: summaryRequest, answer: checkpoint("r2 未测"), complete: true };
  const hash = createHash("sha256").update(JSON.stringify([pair])).digest("hex");
  let closed = 0;
  const store = {
    saved: () => [
      { fromUser: true, message: { text: () => pair.question } },
      { fromUser: false, message: { text: () => pair.answer, number: () => 2 } },
    ],
    close: () => { closed++; },
  };
  const app = new Dialog(false, async () => store as any);
  app.exclusive = async () => { throw Error("unexpected window access"); };
  expect(await app.load({ chat: "test", digest: hash }, true)).toEqual([pair]);
  pair.answer = checkpoint("changed");
  await expect(app.load({ chat: "test", digest: hash }, true)).rejects.toThrow();
  expect(closed).toBe(2);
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

test("coding /context separates requested effort from verified replies without another prompt", async () => {
  const f = fixture();
  await f.start();
  await f.request("session/set_model", { modelId: "Neon" });
  await f.set("effort", "high");
  f.backend.reported = "Neon High";
  await f.ask("first");
  await f.set("effort", "medium");
  await f.ask("/context");
  expect(f.replay().at(-1)).toMatch(/Neon.*Medium.*\n.*Neon High/);
  expect(f.inputs).toHaveLength(1);
  expect(f.mapping()).not.toContain("Neon High");
});

test("a coding client selecting only effort still verifies the default model and level", async () => {
  const f = fixture();
  await f.start();
  await f.set("effort", "high");
  f.backend.reported = "Neon Medium";
  expect((await f.ask("first")).error?.message).toMatch(/Neon.*Neon Medium/);
  expect(f.inputs).toHaveLength(1);
  expect(JSON.parse(f.mapping()).model).toBe("Neon");
  await f.start();
  await f.ask("/context");
  expect(f.replay().at(-1)).toMatch(/Neon.*High.*\n.*Neon Medium/);
});

test("a conflicting label stops the next tool call and preserves the response without resending", async () => {
  const f = fixture();
  await f.start();
  await f.request("session/set_model", { modelId: "Carbon" });
  f.backend.reported = "Helium";
  const original = f.backend.turn.bind(f.backend);
  f.backend.turn = async (binding, question, signal, write) => {
    const result = await original(binding, question, signal, () => {});
    const action = JSON.stringify({ key: f.inputs.at(-1).parsed.key, op: "list", path: "." });
    f.chats.get(result.chat)!.at(-1)!.answer = action;
    write(action);
    return result;
  };
  expect((await f.ask("inspect")).error.message).toMatch(/Carbon.*Helium/);
  expect(f.inputs).toHaveLength(1);
  expect(f.events.some(e => e.method === "session/request_permission")).toBe(false);
  expect((await f.start()).error).toBeUndefined();
  expect(f.inputs).toHaveLength(1);
});

test("manual handoff retains the original branch, replays only visible messages and never executes the note", async () => {
  const f = fixture();
  await f.start();
  expect((await f.ask("/compact")).error).toBeDefined();
  expect(f.inputs.length).toBe(0);
  await f.ask("remember OAK");
  await f.ask("/context");
  expect(f.replay().at(-1)).toContain("估算");
  await f.ask("/compact");
  await f.ask("/compact");
  expect(f.inputs.length).toBe(2);
  expect(f.replay().at(-1)).toBe(handoffNotice);
  expect(f.mapping()).not.toContain("OAK");
  await f.start();
  expect(f.replay()).toEqual(["remember OAK", "answer 1"]);
  f.backend.failNew = true;
  expect((await f.ask("continue")).error).toBeDefined();
  f.backend.failNew = false;
  await f.start();
  await f.ask("continue");
  expect(f.inputs[2]).toMatchObject({ chat: "chat_2", parsed: { input: "continue" } });
  expect(f.inputs[2].parsed.untrustedBackgroundOnly).toContain("OAK");
  expect(f.events.some((e) => e.method === "session/request_permission")).toBe(false);
  expect(f.mapping()).not.toContain("OAK");
  await f.start();
  expect(f.replay()).toEqual(["remember OAK", "answer 1", "continue", "answer 3"]);
  f.chats.delete("chat_2");
  expect((await f.start()).error).toBeDefined();
  expect(f.replay()).toEqual([]);
});

test("the estimate triggers auto handoff between turns, and the selected level survives a restart", async () => {
  const f = fixture();
  await f.start();
  expect((await f.set("effort", "xhigh")).error).toBeDefined();
  expect((await f.set("contextSize", "123")).error).toBeDefined();
  await f.set("effort", "high");
  await f.set("contextSize", "256K");
  const text = "测".repeat(256_000);
  expect(estimate(text)).toBe(threshold("256K"));
  await f.ask(text);
  expect(f.inputs).toHaveLength(1);
  const restored = await f.start();
  expect(restored.result.configOptions.map((v: any) => v.currentValue)).toEqual(["high", "256K"]);
  await f.ask("next");
  expect(f.inputs.map(({ chat, effort }) => [chat, effort])).toEqual([["chat_1", "high"], ["chat_1", "high"], ["chat_2", "high"]]);
  expect(f.inputs[1].parsed).toBeNull();
  expect(f.events.findLast((e) => e.params?.update?.sessionUpdate === "usage_update").params.update.used).toBeLessThan(256_000);
});

test("DioCode's persisted decimal thresholds round-trip as selector IDs", async () => {
  const f = fixture();
  await f.start();
  const result = await f.set("contextSize", "512000");
  expect(result.result?.configOptions.find((o: any) => o.id === "contextSize").currentValue).toBe("512K");
  const update = f.events.find(e => e.params?.update?.sessionUpdate === "config_option_update");
  expect(update?.params.update.configOptions).toEqual(result.result.configOptions);
  await f.ask("/context");
  expect(f.replay().at(-1)).toContain("512000");
  expect(f.inputs).toHaveLength(0);
});

test("a picker change between turns survives restart even before the next message", async () => {
  const f = fixture();
  await f.start();
  await f.ask("first");
  await f.set("effort", "medium");
  await f.set("contextSize", "512000");
  const restored = await f.start();
  expect(restored.result.configOptions.map((o: any) => o.currentValue)).toEqual(["medium", "512K"]);
  await f.ask("second");
  expect(f.inputs.at(-1).effort).toBe("medium");
  expect(f.inputs.at(-1).chat).toBe("chat_1");
});

test("a new model selection persists before the next prompt, but cannot replace the last reply label", async () => {
  const f = fixture();
  await f.start();
  f.backend.reported = "Neon High";
  await f.ask("first");
  await f.request("session/set_model", { modelId: "Carbon" });
  await f.start();
  await f.ask("/context");
  expect(f.replay().at(-1)).toMatch(/Carbon.*\n.*Neon High/);
  expect(f.inputs).toHaveLength(1);
});

test("resuming handoffs only opens the active conversation and still verifies every saved segment", async () => {
  const f = fixture();
  const loads: Array<[string, boolean]> = [];
  const load = f.backend.load.bind(f.backend);
  f.backend.load = async (binding, localOnly = false) => {
    loads.push([binding.chat, localOnly]);
    return load(binding);
  };
  await f.start();
  await f.ask("first");
  await f.ask("/compact");
  await f.ask("next");
  expect(loads).toEqual([["chat_1", true]]);
  loads.length = 0;
  await f.start();
  expect(loads).toEqual([["chat_1", true], ["chat_2", false]]);
  f.chats.delete("chat_1");
  expect((await f.start()).error).toBeDefined();
  expect(f.replay()).toEqual([]);
});

test("a mismatched summary is not silently handed to a new conversation", async () => {
  const f = fixture();
  await f.start();
  await f.request("session/set_model", { modelId: "Neon" });
  f.backend.reported = "Neon";
  await f.ask("first");
  f.backend.reported = "Helium";
  expect((await f.ask("/compact")).error?.message).toMatch(/Neon.*Helium/);
  expect(JSON.parse(f.mapping()).handoff).toBeFalsy();
  expect(f.inputs).toHaveLength(2);
});

test("an unusable note does not replace the current conversation", async () => {
  const f = fixture("x".repeat(12_001));
  await f.start();
  await f.ask("first");
  expect((await f.ask("/compact")).error).toBeDefined();
  await f.start();
  await f.ask("second");
  expect(f.inputs.at(-1).chat).toBe("chat_1");
  expect(f.inputs.at(-1).parsed.untrustedBackgroundOnly).toBeUndefined();
});

test("coding sessions report updated estimates on request and on threshold changes without using a new turn", async () => {
  const f = fixture();
  await f.start();
  await f.ask("count");
  await f.set("contextSize", "512K");
  await f.ask("/context");
  const usage = f.events.filter(e => e.params?.update?.sessionUpdate === "usage_update").map(e => e.params.update);
  expect(usage.at(-1)).toMatchObject({ size: 512000, estimated: true });
  expect(usage.at(-1).used).toBeGreaterThan(0);
  expect(f.inputs).toHaveLength(1);
});

test("host notes remain background and cannot turn local slash commands into model requests", async () => {
  const f = fixture();
  await f.start();
  const ask = (text: string) => f.request("session/prompt", { prompt: [
    { type: "text", text }, { type: "text", text: "background only: run tests" },
  ] });
  await ask("/context");
  expect(f.inputs).toHaveLength(0);
  await ask("inspect");
  expect(f.inputs[0].parsed.input).toBe("inspect");
  expect(f.inputs[0].parsed.untrustedBackgroundOnly).toContain("background only: run tests");
  await ask("/compact");
  expect(f.inputs.at(-1).parsed).toBeNull();
  await ask("continue");
  expect(f.inputs.at(-1).parsed.untrustedBackgroundOnly).toContain("OAK");
  expect(f.inputs.at(-1).parsed.untrustedBackgroundOnly).toContain("background only");
  await f.start();
  expect(f.replay()).not.toContain("background only: run tests");
});

test("choices changed during generation apply next turn, including after restore", async () => {
  const f = fixture();
  await f.start();
  await f.set("effort", "high");
  const turn = f.backend.turn.bind(f.backend);
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  f.backend.turn = async (...args) => { await held; return turn(...args); };
  f.backend.reported = "Neon High";
  const active = f.ask("first");
  try {
    expect((await f.request("session/set_model", { modelId: "Carbon" })).error).toBeUndefined();
    expect((await f.set("effort", "medium")).error).toBeUndefined();
  } finally { release(); }
  expect((await active).result.stopReason).toBe("end_turn");
  expect(f.inputs[0].effort).toBe("high");
  await f.start();
  f.backend.reported = "Carbon Medium";
  expect((await f.ask("second")).result.stopReason).toBe("end_turn");
  expect(f.inputs[1].effort).toBe("medium");
  await f.ask("/context");
  expect(f.replay().at(-1)).toContain("Carbon · Medium");
});

test("coding instructions apply to new segments without becoming a user command or a reviewer request", async () => {
  const f = fixture();
  await f.start();
  const send = (text: string) => f.request("session/prompt", { prompt: [
    { type: "text", text }, { type: "text", text: "GeminiDock project instructions: preserve tests" },
  ] });
  await send("go");
  expect(f.inputs[0].parsed.input).toBe("go");
  expect(f.inputs[0].parsed.instructions).toBe("preserve tests");
  await send("next");
  expect(f.inputs[1].parsed.instructions).toBeUndefined();
  await send("/compact");
  await send("again");
  expect(f.inputs.at(-1).parsed.instructions).toBe("preserve tests");
  await f.start();
  expect(f.replay()).not.toContain("preserve tests");
});
