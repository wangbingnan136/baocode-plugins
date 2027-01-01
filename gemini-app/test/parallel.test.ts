import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Dialog } from "../src/dialog";
import { Store } from "../src/store";
import { FakeGemini } from "./fake_gemini";

test("loading verified live history leaves a busy window alone, even on mismatch", async () => {
  const db = new FakeGemini();
  const add = (chat: string, answer: string) => {
    db.add(chat, true, [[3, "question"]]);
    db.add(chat, false, [[3, answer], [32, 2], [47, "Neon High"]]);
  };
  add("A", "first");
  add("B", "second");
  const app = new Dialog(true, async () => new Store(db.path, db.key));
  const pairs = [{ question: "question", answer: "second", complete: true }];
  const digest = createHash("sha256").update(JSON.stringify(pairs)).digest("hex");
  let touches = 0;
  Object.assign(app, { exclusive: async () => { touches++; throw Error("window in use"); } });
  expect(await app.load({ chat: "B", digest })).toEqual(pairs);
  expect(app.reported).toBe("Neon High");
  await expect(app.load({ chat: "A", digest })).rejects.toThrow();
  add("B", "changed");
  await expect(app.load({ chat: "B", digest })).rejects.toThrow();
  expect(touches).toBe(0);
});

test("a cancelled waiter finishes while the owner still holds the window and never runs later", async () => {
  const events: string[] = [];
  const owner = new Dialog(true), waiter = new Dialog(true);
  const stop = new AbortController();
  const held = owner.exclusive(async () => {
    events.push("start");
    await Bun.sleep(250);
    events.push("done");
  });
  const waiting = waiter.exclusive(async () => { events.push("cancelled"); }, stop.signal);
  const next = waiter.exclusive(async () => { events.push("next"); });
  stop.abort();
  const status = await waiting.then(() => "ran", () => "aborted");
  const atCancel = events.slice();
  await Promise.all([held, next]);
  expect(status).toBe("aborted");
  expect(atCancel).not.toContain("done");
  expect(events).toEqual(["start", "done", "next"]);
});

test("two reviews share one background window, switch only on demand and finish in reverse", async () => {
  const db = new FakeGemini();
  const events: string[] = [];
  const controller = new AbortController();
  let visible = "", draft = "", front = false;
  const ids = new Map<string, number>();
  const make = () => {
    const d = new Dialog(true, async () => new Store(db.path, db.key));
    const window = { text: () => "Gemini" };
    Object.assign(d, {
      app: { flag: (key: string) => key === "AXHidden" ? !front : key === "AXFrontmost" && front },
      window: () => window, windows: () => [window], problem: () => null,
      composer: () => ({ text: () => draft }),
      control: (id: string) => id === "chat-input-mode-ask" && !visible ? { flag: () => true }
        : id === "stop_button" && visible ? {} : null,
      selected: (expected?: string, existing?: Set<string>) => {
        if (visible) existing?.add(visible);
        return visible && (!expected || visible === expected) ? visible : null;
      },
      newChat: async () => {
        if (visible) events.push("left " + visible);
        visible = "";
      },
      messages: () => visible ? [{ question: visible, answer: "", complete: false }] : [],
      submit: async (q: string) => {
        visible = q;
        events.push("sent " + q);
        db.add(q, true, [[3, q]]);
        ids.set(q, db.add(q, false, [[32, 1]]));
        return "";
      },
    });
    return d;
  };
  const run = (q: string) => make().turn(null, q, controller.signal, s => events.push(s), true);
  const finish = (q: string) => db.change(ids.get(q)!, [[3, "reply " + q], [32, 2], [47, "Neon"]]);
  const started = async (q: string) => {
    for (let i = 0; !ids.has(q) && i < 50; i++) await Bun.sleep(5);
    expect(ids.has(q)).toBe(true);
  };
  const a = run("A");
  let b: ReturnType<typeof run> | undefined;
  try {
    await started("A");
    expect(events).toEqual(["sent A"]);
    draft = "private";
    await expect(run("draft")).rejects.toThrow();
    draft = "";
    front = true;
    await expect(run("front")).rejects.toThrow();
    front = false;
    b = run("B");
    void b.catch(() => {});
    await started("B");
    finish("B");
    expect((await b)?.chat).toBe("B");
    finish("A");
    expect((await a)?.chat).toBe("A");
    expect(events).toEqual(["sent A", "left A", "sent B", "reply B", "reply A"]);
  } finally {
    for (const q of ids.keys()) finish(q);
    await Promise.allSettled([a, b]);
  }
}, 3000);
