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
    'chat begins with {"model":"Carbon","context":"512000","effort":"high"}',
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

test("where chat mode cannot begin, the conversation stays a task and says why", async () => {
  const { log, made } = begin({ broken: true });
  const session = await made;
  await session.select!("effort", "high");
  await session.select!("model", "Helium");
  await session.send({ id: "1", text: "hi" } as any, {} as any);
  expect(log.slice(1)).toEqual(["error: no folder", "task takes effort high", "task takes model Helium", "task sends hi"]);
});
