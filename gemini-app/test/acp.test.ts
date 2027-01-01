import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acp } from "../src/acp";
import { type Binding, Dialog, delta, transcript } from "../src/dialog";
import { withWindow } from "../src/window-lock";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const binding = { chat: "c_fixture", digest: "a".repeat(64) };
const text = (value: string) => ({ type: "text", text: value });
const init = { protocolVersion: 1 };
const cwd = "/workspace";

function fixture(turn?: Dialog["turn"], shared?: string) {
  const dir = shared ?? mkdtempSync(join(tmpdir(), "dialog-test-"));
  if (!shared) dirs.push(dir);
  const events: any[] = [];
  const agent = acp({
    load: async (saved: Binding) => {
      expect(saved).toEqual(binding);
      return [{ question: "prompt", answer: "answer", complete: true }];
    },
    turn: turn ?? (async () => { throw Error("unexpected send"); }),
  }, (event) => events.push(event), dir);
  let next = 0;
  const rpc = async (method: string, params: object, notification = false) => {
    const id = notification ? undefined : ++next;
    await agent.line(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return events.find((e) => e.id === id);
  };
  async function start() {
    expect((await rpc("initialize", init)).result.agentCapabilities.loadSession).toBe(true);
    return (await rpc("session/new", { cwd, mcpServers: [] })).result.sessionId as string;
  }
  return { dir, events, agent, rpc, start };
}

test("ACP forwards handoff blocks, emits incremental text and binds the next turn to the same chat", async () => {
  const sent: [Binding | null, string][] = [];
  const { rpc, start, events, dir } = fixture(async (known, prompt, _, write) => {
    sent.push([known, prompt]);
    write("ab"); write("cd");
    return binding;
  });
  const sessionId = await start();
  for (const prompt of [[text("first"), text("handoff")], [text("second")]]) {
    expect((await rpc("session/prompt", { sessionId, prompt })).result).toEqual({ stopReason: "end_turn" });
  }
  expect(sent).toEqual([[null, "first\n\nhandoff"], [binding, "second"]]);
  expect(events.filter((e) => e.method === "session/update").map((e) => e.params.update.content.text)).toEqual(["ab", "cd", "ab", "cd"]);
  const files = readdirSync(dir);
  expect(files).toHaveLength(1);
  const path = join(dir, files[0]!);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(binding);
  const again = fixture(undefined, dir);
  await again.rpc("initialize", init);
  expect((await again.rpc("session/load", { sessionId, cwd: "/other" })).error.code).toBe(-32000);
  expect(again.events.some((e) => e.method)).toBe(false);
  expect((await again.rpc("session/load", { sessionId, cwd })).result).toEqual({});
  expect(again.events.filter((e) => e.method).map((e) => e.params.update.sessionUpdate)).toEqual(["user_message_chunk", "agent_message_chunk"]);
});

test("ACP refuses MCP, images, malformed frames and unknown sessions without sending", async () => {
  let sends = 0;
  const { agent, rpc, start, events } = fixture(async () => { sends++; return binding; });
  await agent.line("{");
  expect(events[0].error.code).toBe(-32700);
  expect((await rpc("session/new", { cwd })).error).toBeDefined();
  const sessionId = await start();
  expect((await rpc("session/new", { cwd, mcpServers: [{ name: "tool" }] })).error.message).toContain("MCP");
  expect((await rpc("session/prompt", { sessionId, prompt: [text("part"), { type: "image" }] })).error).toBeDefined();
  expect((await rpc("session/prompt", { sessionId: "bad", prompt: [text("hi")] })).error).toBeDefined();
  expect(sends).toBe(0);
});

test("isolated live sessions run together, keep their own output and cancel independently", async () => {
  const dir = mkdtempSync(join(tmpdir(), "parallel-acp-"));
  dirs.push(dir);
  const events: any[] = [];
  const started: string[] = [];
  const factory = () => ({
    load: async () => [],
    async turn(_: Binding | null, question: string, signal: AbortSignal, write: (s: string) => void) {
      started.push(question);
      if (question === "slow") {
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        write("discard");
        return null;
      }
      write("fast answer");
      return binding;
    },
  });
  const agent = acp(factory, e => events.push(e), dir);
  const rpc = async (id: number | undefined, method: string, params: object) => {
    await agent.line(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return events.find(e => e.id === id);
  };
  await rpc(1, "initialize", init);
  const a = (await rpc(2, "session/new", { cwd })).result.sessionId;
  const b = (await rpc(3, "session/new", { cwd })).result.sessionId;
  const prompt = (id: number, sessionId: string, q: string) => rpc(id, "session/prompt", { sessionId, prompt: [text(q)] });
  const slow = prompt(4, a, "slow");
  try {
    expect((await prompt(5, a, "duplicate")).error).toBeDefined();
    expect((await prompt(6, b, "fast")).result?.stopReason).toBe("end_turn");
    expect(events.some(e => e.id === 4)).toBe(false);
    await rpc(undefined, "session/cancel", { sessionId: a });
    expect((await slow).result.stopReason).toBe("cancelled");
    expect(started).toEqual(["slow", "fast"]);
    expect(events.filter(e => e.method === "session/update").map(e => [e.params.sessionId,e.params.update.content.text]))
      .toEqual([[b, "fast answer"]]);
  } finally { agent.close(); }
});

test("a different session cannot interrupt or join a turn, cancellation answers only the original prompt", async () => {
  let signal: AbortSignal | undefined;
  const { start, rpc, events } = fixture(async (_, __, abort) => {
    signal = abort;
    return await new Promise<null>((resolve) => abort.addEventListener("abort", () => resolve(null), { once: true }));
  });
  const sessionId = await start();
  const other = (await rpc("session/new", { cwd })).result.sessionId;
  const active = rpc("session/prompt", { sessionId, prompt: [text("one")] });
  expect((await rpc("session/prompt", { sessionId: other, prompt: [text("two")] })).error).toBeDefined();
  await rpc("session/cancel", { sessionId: other }, true);
  expect(signal?.aborted).toBe(false);
  await rpc("session/cancel", { sessionId }, true);
  expect((await active).result.stopReason).toBe("cancelled");
  expect(events.filter((e) => e.result?.stopReason)).toHaveLength(1);
  expect(events.some((e) => e.id === undefined)).toBe(false);
});

test("visible snapshots append only new text; another chat or a rewrite cannot supply the answer", () => {
  expect(delta("苹果", "苹果🍏")).toBe("🍏");
  expect(delta("苹果", "苹果")).toBe("");
  expect(() => delta("苹果", "梨子")).toThrow();
  function node(role: string, label = "", id = "", children: any[] = []): any {
    return { role, label, id, text: () => label, elements: () => children, walk(fn: any) {
      if (fn(this) !== false) for (const child of children) child.walk(fn);
    } };
  }
  const row = (...parts: any[]) => node("AXRow", "", "", [node("AXCell", "", "", [node("AXGroup", "", "", parts)])]);
  const controls = node("AXGroup", "", "", [node("AXButton", "", "copy-button"), node("AXButton", "", "thumb-up-unselected")]);
  const pane = node("AXGroup", "", "", [row(node("AXStaticText", "older"), controls), row(node("AXHeading", "A")),
    row(node("AXStaticText", "answer"), controls), row(node("AXStaticText", "suggestion")), row(node("AXHeading", "B")), row(node("AXStaticText", "partial"))]);
  expect(transcript(pane)).toEqual([{ question: "A", answer: "answer", complete: true }, { question: "B", answer: "partial", complete: false }]);
});

test("after send a pre-existing chat cannot impersonate a new one even with an identical question", async () => {
  const app = new Dialog(false);
  let sent = false;
  const output: string[] = [];
  Object.assign(app, {
    exclusive: (work: () => Promise<unknown>) => work(), ready: async () => {},
    idle: () => ({}),
    newChat: async () => {},
    selected: (_id: string, existing?: Set<string>) => {
      existing?.add("other");
      return sent ? "other" : null;
    },
    control: (name: string) => name === "chat-input-mode-ask" ? { flag: () => true } : null,
    submit: async () => { sent = true; return ""; },
    messages: () => sent ? [{ question: "same", answer: "unrelated", complete: true }] : [],
  });
  await expect(app.turn(null, "same", new AbortController().signal, (s) => output.push(s))).rejects.toThrow();
  expect(sent).toBe(true);
  expect(output).toEqual([]);
});

test("an editor selection enters chat from an empty task only, leaving drafts untouched", async () => {
  const app = new Dialog(false);
  app.model = "Neon";
  let draft = true, chat = false, sent = false;
  Object.assign(app, {
    exclusive: (work: () => Promise<unknown>) => work(), ready: async () => {},
    problem: () => null,
    composer: () => ({ text: () => draft ? "unsent" : "" }),
    selected: () => sent ? "fresh" : null,
    control: (id: string) => id === "chat-input-mode-ask" ? {
      flag: () => chat, perform: () => (chat = true),
    } : id === "chat-input-mode-assign" ? { flag: () => !chat } : null,
    pickModel: async () => { expect(chat).toBe(true); },
    submit: async () => { sent = true; return ""; },
    messages: () => sent ? [{ question: "Q", answer: "ok", complete: true }] : [],
  });
  const start = () => app.turn(null, "Q", new AbortController().signal, () => {});
  await expect(start()).rejects.toThrow("草稿");
  expect([chat, sent]).toEqual([false, false]);
  draft = false;
  expect((await start())?.chat).toBe("fresh");
  expect([chat, sent]).toEqual([true, true]);
});

test("the real dialog loop emits each snapshot suffix once and waits for completion controls", async () => {
  const app = new Dialog(false);
  const output: string[] = [];
  let step = 0;
  Object.assign(app, {
    exclusive: (work: () => Promise<unknown>) => work(), ready: async () => {},
    idle: () => ({}),
    newChat: async () => {},
    selected: () => step ? "test" : null,
    control: (name: string) => name === "chat-input-mode-ask" ? { flag: () => true } : step <= 3,
    submit: async () => { step = 1; return ""; },
    messages: () => step ? [{ question: "Q", answer: step === 1 ? "a" : "abc", complete: step++ === 3 }] : [],
  });
  const saved = await app.turn(null, "Q", new AbortController().signal, (s) => output.push(s));
  expect(output).toEqual(["a", "bc"]);
  expect(saved?.chat).toBe("test");
  expect(step).toBe(4);
});

test("live mode waits out an early assistant row, releases the window and streams only the bound turn", async () => {
  let held = false, reads = 0, closed = false, sent = false;
  const message = (value: string, finished = false) => ({ text: () => value, at: () => ({ messages: () => [] }), number: () => finished ? 2 : 1 });
  const user = { fromUser: true, message: message("Q") };
  const store = {
    saved(_id: number, chat: string) {
      expect(held).toBe(false);
      expect(chat).toBe("known");
      reads++;
      const row = { id: 1, version: reads, fromUser: false, message: message(reads === 1 ? "" : reads === 2 ? "first" : "first second", reads > 2) };
      return reads === 1 ? [row] : [user, row];
    },
    close() { closed = true; },
  };
  const app = new Dialog(false, async () => store as any);
  Object.assign(app, {
    ready: async () => {},
    exclusive: async (work: () => Promise<unknown>) => {
      held = true;
      try { return await work(); } finally { held = false; }
    },
    idle: () => ({}), composer: () => ({ text: () => "" }), newChat: async () => {},
    selected: () => sent ? "known" : null,
    control: (id: string) => id === "chat-input-mode-ask" ? { flag: () => true } : true,
    submit: async () => { sent = true; return ""; },
    messages: () => sent ? [{ question: "Q", answer: "", complete: false }] : [],
  });
  const pieces: string[] = [];
  const result = await app.turn(null, "Q", new AbortController().signal, (s) => pieces.push(s));
  expect(pieces).toEqual(["first", " second"]);
  expect(result?.chat).toBe("known");
  expect(closed).toBe(true);
});

test("a new chat can stream a growing assistant placeholder before Gemini saves the question", async () => {
  let submitted = false, reads = 0;
  const pieces: string[] = [];
  const user = { fromUser: true, message: { text: () => "Q" } };
  const store = {
    saved(_id: number, chat: string) {
      expect(chat).toBe("new_chat");
      reads++;
      const body = ["", "", "one", "one two", "one two three"][reads - 1] ?? "one two three";
      const row = { id: reads === 1 ? 9 : 10, place: 2, version: Math.max(1, Math.min(reads - 1, 4)), fromUser: false,
        message: { text: () => body, at: () => ({ messages: () => [] }), number: () => reads >= 5 ? 2 : 1 } };
      return reads < 6 ? [row] : [user, row];
    },
    close() {},
  };
  const app = new Dialog(false, async () => store as any);
  Object.assign(app, {
    exclusive: (work: () => Promise<unknown>) => work(), ready: async () => {},
    idle: () => ({}), composer: () => ({ text: () => "" }), newChat: async () => {},
    selected: () => submitted ? "new_chat" : null,
    control: (id: string) => id === "chat-input-mode-ask" ? { flag: () => true } : true,
    submit: async () => { submitted = true; return ""; },
    messages: () => submitted ? [{ question: "Q", answer: "", complete: false }] : [],
  });
  const result = await app.turn(null, "Q", new AbortController().signal, (s) => pieces.push(s));
  expect(pieces).toEqual(["one", " two", " three"]);
  expect(result?.chat).toBe("new_chat");
  expect(reads).toBeGreaterThanOrEqual(5);
});

test("Gemini can fill temporary table cells and reopen code fences without truncating the final answer", async () => {
  const intro = "先看差异。";
  const table = "\n\n| 类别 | A | B |\n|---|---|---|\n";
  const filled = intro + table + "| 推理强度 | 高 | 中 |";
  const code = filled + "\n\n```js\nrun(";
  const final = code + "1)\n```\n完成。";
  const snapshots = [intro, intro + table + "| 推理 |  |  |", filled, code + "\n\n```", final];
  const chunks: string[] = [];
  let n = 0;
  const store = { following: () => {
    const text = snapshots[n++] ?? final;
    return [{ fromUser: true, message: { text: () => "Q" } },
      { id: 7, version: n, fromUser: false, message: { text: () => text, at: () => ({ messages: () => [] }), number: () => text === final ? 2 : 1 } }];
  }, close() {} };
  const app = new Dialog(false, async () => store as any);
  Object.assign(app, {
    exclusive: (work: () => Promise<unknown>) => work(), ready: async () => {},
    idle: () => ({}), restore: async () => ({ after: { chat: "same" }, previous: [] }),
    selected: () => "same", control: () => null, submit: async () => "",
    messages: () => [{ question: "Q", answer: "", complete: false }],
  });
  const result = await app.turn({ chat: "same", digest: "" }, "Q", new AbortController().signal, s => chunks.push(s));
  expect(chunks[0]).toBe(intro);
  expect(chunks.join("")).toBe(final);
  expect(result?.chat).toBe("same");
});

test("a resumed turn polls after the verified last reply, not across unrelated history", async () => {
  let reads = 0;
  const after = { chat: "only_this_chat", id: 51, place: 7 };
  const previous = [{ question: "before", answer: "answer", complete: true }];
  const store = {
    following(cursor: unknown) {
      expect(cursor).toBe(after);
      const revision = ++reads;
      return [
        { fromUser: true, message: { text: () => "again" } },
        { id: 55, version: revision, fromUser: false, message: { text: () => revision === 1 ? "ab" : "abc", at: () => ({ messages: () => [] }), number: () => revision } },
      ];
    },
    close() {},
  };
  const app = new Dialog(false, async () => store as any);
  Object.assign(app, {
    exclusive: (work: () => Promise<unknown>) => work(), ready: async () => {},
    idle: () => ({}), restore: async () => ({ after, previous }),
    selected: () => after.chat, control: () => null, submit: async () => "",
    messages: () => [...previous, { question: "again", answer: "", complete: false }],
  });
  const output: string[] = [];
  await app.turn({ chat: after.chat, digest: "" }, "again", new AbortController().signal, (s) => output.push(s));
  expect(output).toEqual(["ab", "c"]);
  expect(reads).toBe(2);
});

test("a live turn with folded older messages uses its bound cursor and latest echo", async () => {
  const previous = Array.from({ length: 100 }, (_, i) => ({ question: `q${i}`, answer: `a${i}`, complete: true }));
  const after = { chat: "long_chat", id: 101, place: 200 };
  const store = {
    following(cursor: unknown) {
      expect(cursor).toBe(after);
      return [{ fromUser: true, message: { text: () => "latest" } },
        { id: 103, version: 1, fromUser: false, message: { text: () => "answer", at: () => ({ messages: () => [] }), number: () => 2 } }];
    },
    close() {},
  };
  const app = new Dialog(false, async () => store as any);
  Object.assign(app, {
    exclusive: (work: () => Promise<unknown>) => work(), ready: async () => {},
    idle: () => ({}), restore: async () => ({ after, previous }),
    selected: () => after.chat, control: () => null, submit: async () => "",
    messages: () => [...previous.slice(-2), { question: "latest", answer: "", complete: false }],
  });
  const output: string[] = [];
  await app.turn({ chat: after.chat, digest: "" }, "latest", new AbortController().signal, (s) => output.push(s));
  expect(output).toEqual(["answer"]);
}, 18000);

test("a Gemini too busy to show its sidebar is waited for once the message is out, never taken for one without", () => {
  const app = new Dialog(true) as any;
  app.halves = () => [];
  expect(app.selected(undefined, undefined, true)).toBeNull();
  expect(() => app.selected()).toThrow("侧边栏");
});

test("a waiting window client takes a free slot once and never retries a submitted action",async()=>{
  const order:string[]=[];
  await Promise.all([withWindow(async()=>{order.push("send");await Bun.sleep(30);order.push("bound")}),
    withWindow(async()=>{order.push("second")},300)]);
  expect(order).toEqual(["send","bound","second"]);
});

test("independent window users cannot both press buttons; release on failure", async () => {
  await withWindow(async () => {
    await expect(withWindow(async () => true)).rejects.toThrow();
  });
  // One who comes while another is at it has their turn after.
  const order: string[] = [];
  const first = withWindow(async () => { await Bun.sleep(60); order.push("first"); });
  await withWindow(async () => { order.push("second"); }, 1000);
  await first;
  expect(order).toEqual(["first", "second"]);
  await expect(withWindow(async () => { throw Error("failed"); })).rejects.toThrow("failed");
  expect(await withWindow(async () => "ready")).toBe("ready");
});

test("a pre-send cancellation retains the ACP session and a completed cancellation retains its binding", async () => {
  let turns = 0;
  const seen: (Binding | null)[] = [];
  const f = fixture(async (prior, _text, abort) => {
    seen.push(prior);
    if (++turns === 3) return binding;
    await new Promise<void>(ok => abort.addEventListener("abort", () => ok(), { once: true }));
    return turns === 1 ? null : binding;
  });
  const sessionId = await f.start();
  const ask = () => f.rpc("session/prompt", { sessionId, prompt: [text("test")] });
  for (let i = 0; i < 2; i++) {
    const running = ask();
    await f.rpc("session/cancel", { sessionId }, true);
    expect((await running).result?.stopReason).toBe("cancelled");
  }
  expect((await ask()).result.stopReason).toBe("end_turn");
  expect(seen).toEqual([null, null, binding]);
});
