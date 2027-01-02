import { expect, test } from "bun:test";
import { independentReview, reviewRequest } from "../src/review";
import { GeminiApp, ReviewPending } from "../src/app";
import { TaskReviewer } from "../src/reviewer";
import { Store } from "../src/store";
import { FakeGemini, type Fields } from "./fake_gemini";
import pkg from "../package.json";

test("compact review asks for exceptions only; a short result still requires an identified fresh task", async () => {
  const prompts: string[] = [];
  const app = { reported: "Neon", turn: async (prompt: string) => {
    prompts.push(prompt);
    return { chat: "verified", text: "未发现明确问题" };
  } };
  const draft = { question: "why?", answer: "text" };
  expect(await independentReview(app, "Neon", new AbortController().signal, draft, undefined, true)).toBe("未发现明确问题");
  expect(prompts[0]).toContain("只列");
  expect(prompts[0]).not.toContain("完整复核版");
});

test("review commands require a full word and unknown settings default to off", () => {
  expect(pkg.baocode.configSchema.reviewMode.default).toBe("off");
  expect(reviewRequest("/l3x test", "high")).toEqual({ mode: "off", question: "/l3x test" });
  expect(reviewRequest("/L2\nhello", "l3")).toEqual({ mode: "l2", question: "hello" });
  expect(reviewRequest("/l3 test")).toEqual({ mode: "l3", question: "test" });
});

test("empty, over-limit, unconfirmed and cancelled reviews are not delivered", async () => {
  const abort = new AbortController();
  let count = 0;
  const app = { reported: "Carbon", turn: async () => {
    count++;
    return { chat: "other", text: "uncertain" };
  } };
  const run = (answer: string) => independentReview(app, "Neon", abort.signal, { question: "question", answer });
  expect(await run("")).toBe("");
  expect(await run("z".repeat(48000))).toBe("");
  expect(await run("mismatch")).toBe("");
  app.reported = "";
  expect(await run("unknown")).toBe("");
  abort.abort();
  expect(await run("stop")).toBe("");
  expect(count).toBe(2);
});

function fixture() {
  const db = new FakeGemini();
  const store = new Store(db.path, db.key);
  const app = new GeminiApp(true);
  const window = { text: () => "Gemini" };
  const state = { draft: "", front: false, attachment: false, windows: 1, busy: false, chat: "", task: false };
  const sent: string[] = [], stopped: string[] = [];
  const replies = new Map<string, number>();
  Object.assign(app, {
    app: { flag: () => state.front }, window: () => window, windows: () => Array(state.windows).fill(window),
    composer: () => ({ text: () => state.draft }),
    control: (id: string) => id === "send_button" ? state.attachment : id === "stop_button" && state.busy,
    selected: (_id?: string, ids?: Set<string>) => { if (state.chat) ids?.add(state.chat); return state.chat || null; },
    listed: (id: string) => id === state.chat,
    startTask: async (folder?: string) => { expect(folder).toBeUndefined(); state.task = true; state.chat = ""; state.busy = false; },
    checkEmptyTask: () => { expect(state.task).toBe(true); expect(state.chat).toBe(""); },
    pickModel: async (...args: unknown[]) => { expect(args).toHaveLength(2); expect(args[0]).toBe("Neon"); },
    show: async (chat: string) => { state.chat = chat; },
    stop: async (chat: string) => { stopped.push(chat); return chat === state.chat; },
    submit: async (text: string) => {
      sent.push(text); state.chat = text; state.busy = true;
      db.name(text, text);
      db.add(text, true, [[3, text]]);
      replies.set(text, db.add(text, false, [[3, "draft"], [32, 1]]));
      return "";
    },
  });
  const finish = (q: string, fields: Fields = []) => db.change(replies.get(q)!, [[3, "revised " + q], [32, 2], [47, "Neon"], ...fields]);
  const run = (q: string) => new TaskReviewer({ cwd: "/private", brief: { instructions: "private" } } as any,
    { app, store: async () => store } as any, "Neon").turn(q, AbortSignal.timeout(2500));
  const started = async (q: string) => {
    for (let i = 0; !replies.has(q) && i < 100; i++) await Bun.sleep(5);
    expect(replies.has(q)).toBe(true);
  };
  return { state, sent, stopped, run, finish, started, db, store };
}

test("reviews use independent native tasks with no project or instructions and wait for the final version", async () => {
  const f = fixture();
  const a = f.run("A");
  await f.started("A");
  const b = f.run("B");
  await f.started("B");
  f.finish("B");
  expect(await b).toEqual({ chat: "B", text: "revised B" });
  f.finish("A");
  expect(await a).toEqual({ chat: "A", text: "revised A" });
  expect(f.sent).toEqual(["A", "B"]);
  f.store.close();
});

test("automatic reviews never take over a window, draft, attachment or untracked generation", async () => {
  for (const busy of [{ front: true }, { windows: 2 }, { draft: "private" }, { attachment: true }, { busy: true }]) {
    const f = fixture();
    Object.assign(f.state, busy);
    await expect(f.run("review")).rejects.toThrow(busy.busy ? ReviewPending : Error);
    expect(f.sent).toEqual([]);
    expect(f.state.task).toBe(false);
    f.store.close();
  }
});

test("review tasks never approve actions or accept a reused chat", async () => {
  for (const reused of [false, true]) {
    const f = fixture();
    if (reused) f.db.add("review", true, [[3, "earlier"]]);
    const result = f.run("review");
    void result.catch(() => {});
    await f.started("review");
    f.finish("review", reused ? [] : [[31, [[5, [[1, 2]]]]]]);
    await expect(result).rejects.toThrow(reused ? "复核任务的归属" : "不是纯文字答复");
    expect(f.sent).toEqual(["review"]);
    expect(f.stopped).toEqual(reused ? [] : ["review"]);
    f.store.close();
  }
});
