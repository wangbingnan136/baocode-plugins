import { expect, test } from "bun:test";

import { undecided } from "../src/undecided";

/** Sessions that note down what they are asked; `broken` has chat mode refuse to begin. */
function begin({ settings = {}, config = {}, resume, broken = false }: { settings?: Record<string, string>; config?: object; resume?: string; broken?: boolean } = {}) {
  const log: string[] = [];
  const session = (kind: string) => async (ctx: any) => {
    if (broken && kind === "chat") throw new Error("no folder");
    log.push(`${kind} begins with ${JSON.stringify(ctx.settings)}`);
    return {
      send: async ({ text }: { text: string }) => void log.push(`${kind} sends ${text}`),
      select: async (what: string, id: string) => void log.push(`${kind} takes ${what} ${id}`),
      ...(kind === "chat" ? { dispose: async () => { await Bun.sleep(5); log.push("chat is over"); } } : { steer: async () => true }),
    };
  };
  const emit = { notice: (_id: string, kind: string, text: string) => void log.push(`${kind}: ${text}`) };
  const ctx: any = { emit, settings, host: { config }, resume: resume && { id: resume } };
  return { log, made: undecided(ctx, session("task") as any, session("chat") as any) };
}

test("a level picked before the first message moves the conversation to chat mode, with all else that was picked", async () => {
  const { log, made } = begin();
  const session = await made;
  await session.select!("model", "Carbon");
  await session.select!("context", "512000");
  await session.select!("effort", "high");
  await session.select!("effort", "low");
  await session.send({ id: "1", text: "hi" } as any, {} as any);
  expect(log).toEqual([
    "task begins with {}",
    "task takes model Carbon",
    "task takes context 512000",
    'chat begins with {"model":"Carbon","contextSize":"512000","effort":"high"}',
    "chat takes effort low",
    "chat sends hi",
  ]);
});

test("back to following Gemini before the first message is back to task mode, and a message waits for the change", async () => {
  const { log, made } = begin({ settings: { effort: "high" } });
  const session = await made;
  expect(session.steer).toBeUndefined();
  void session.select!("effort", "default");
  await session.send({ id: "1", text: "hi" } as any, {} as any);
  expect(log).toEqual(['chat begins with {"effort":"high"}', 'task begins with {"effort":"default"}', "chat is over", "task sends hi"]);
  expect(await session.steer!({ id: "2", text: "more" } as any)).toBe(true);
});

test("a conversation under way, or taken up again, keeps its mode", async () => {
  const { log, made } = begin();
  const session = await made;
  await session.send({ id: "1", text: "hi" } as any, {} as any);
  await session.select!("effort", "high");
  expect(log.slice(1)).toEqual(["task sends hi", "task takes effort high"]);

  const old = begin({ resume: "c_1" });
  await (await old.made).select!("effort", "high");
  expect(old.log).toEqual(["task begins with {}", "task takes effort high"]);

  const set = begin({ config: { newChatMode: "code" } });
  await (await set.made).select!("effort", "default");
  expect(set.log).toEqual(["chat begins with {}", "chat takes effort default"]);
});

test("where chat mode cannot begin, explicit re-selection is required before sending", async () => {
  const { log, made } = begin({ broken: true });
  const session = await made;
  await expect(Promise.resolve(session.select!("effort", "high"))).rejects.toThrow("no folder");
  await session.select!("model", "Helium");
  await expect(Promise.resolve(session.send({ id: "1", text: "hi" }, {} as any))).rejects.toThrow("no folder");
  await session.select!("effort", "default");
  await session.send({ id: "2", text: "ok" }, {} as any);
  expect(log.slice(1)).toEqual(["error: no folder", "task takes model Helium", "task takes effort default", "task sends ok"]);
});

test("the host's Plan option picks the read-only editor before the first send", async () => {
  const planned = begin({ settings: { mode: "plan" } });
  await (await planned.made).send({ id: "p", text: "inspect" }, {} as any);
  expect(planned.log).toEqual(['chat begins with {"mode":"plan"}', "chat sends inspect"]);
  const live = begin();
  const session = await live.made;
  await session.select!("mode", "plan");
  await session.send({ id: "p", text: "inspect" }, {} as any);
  expect(live.log.at(-1)).toBe("chat sends inspect");
});

test("a model change stays selected when changing mode, even with a launch model", async () => {
  const models: string[] = [];
  const make = (ctx: any) => {
    models.push(ctx.model);
    return { send() {}, select() {} };
  };
  const session = await undecided({ settings: {}, model: "Neon", host: { config: {} } } as any, make, make);
  await session.select!("model", "Carbon");
  await session.select!("effort", "high", "Carbon");
  expect(models).toEqual(["Neon", "Carbon"]);
});

test("a rejected selector neither poisons the next selection nor silently sends on the old choice", async () => {
  const log: string[] = [];
  const make = () => ({
    send() { log.push("sent"); },
    select(kind: string, value: string) {
      if (value === "invalid") throw Error("bad choice");
      log.push(value);
    },
  });
  const s = await undecided({ settings: {}, host: { config: {} }, emit: { notice() {} } } as any, make, make);
  await expect(Promise.resolve(s.select!("model", "invalid"))).rejects.toThrow("bad choice");
  await expect(Promise.resolve(s.send({ id: "1", text: "hi" }, {} as any))).rejects.toThrow("bad choice");
  await s.select!("model", "Helium");
  await s.send({ id: "2", text: "ok" }, {} as any);
  expect(log).toEqual(["Helium", "sent"]);
});

test("inspecting local context cannot lock a new chat to its initial mode", async () => {
  const f = begin();
  const s = await f.made;
  await s.send({ id: "ctx", text: "/context" }, {} as any);
  await s.select!("effort", "high");
  await s.send({ id: "user", text: "hello" }, {} as any);
  expect(f.log.at(-1)).toBe("chat sends hello");
});

test("unsupported effort never falls back to a native task or starts a new session", async () => {
  const f = begin({ settings: { effort: "xhigh" } });
  await expect(f.made).rejects.toThrow("档位");
  expect(f.log).toEqual([]);
  const normal = begin();
  const session = await normal.made;
  await expect(Promise.resolve(session.select!("effort", "xhigh"))).rejects.toThrow("档位");
  await expect(Promise.resolve(session.send({ id: "no", text: "do it" }, {} as any))).rejects.toThrow("档位");
  expect(normal.log.some(line => line.includes("sends"))).toBe(false);
});

test("leaving plan for code after a local command retains host-controlled tools", async () => {
  const f = begin({ settings: { mode: "plan" } });
  const session = await f.made;
  await session.send({ id: "view", text: "/context" }, {} as any);
  await session.select!("mode", "code");
  await session.send({ id: "turn", text: "inspect" }, {} as any);
  expect(f.log).toEqual(['chat begins with {"mode":"plan"}', "chat sends /context", "chat takes mode code", "chat sends inspect"]);
});
