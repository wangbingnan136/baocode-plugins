import { expect, test } from "bun:test";
import type { SessionEmitter } from "@baocode/kernel-sdk";
import { Feed } from "../src/feed";
import { Message } from "../src/proto";
import { readReply } from "../src/reply";
import { encode, type Fields } from "./fake_gemini";

function turn() {
  const events: [string, ...any[]][] = [];
  const emit = new Proxy({} as SessionEmitter, {
    get: (_, name: string) => (...args: unknown[]) => events.push([name, ...args]),
  });
  const feed = new Feed(emit, "turn", "图片");
  const update = (states: number[], done = false) => {
    const tasks: Fields = states.map((status, i) => [3, [[2, status], [3, `步骤 ${i + 1}`]]]);
    const data: Fields = [[31, tasks], [31, [[5, [[1, done ? 1 : 4]]]]], [32, done ? 2 : 1]];
    if (done) data.push([3, "回答完毕。"]);
    feed.update(0, readReply(new Message(encode(data))));
  };
  return { feed, events, update };
}

test("a proposed list or a list first seen with the final answer never leaves a 0/3 card", () => {
  for (const states of [[1, 1, 1], [2, 3, 1]]) {
    const { update, events, feed } = turn();
    update([1, 1, 1]);
    update(states, true);
    feed.close(true);
    expect(events.map(([name]) => name)).toEqual(["assistantStart", "textDelta", "assistantDone"]);
    expect(events.at(-1)?.slice(2)).toEqual(["回答完毕。", { final: true }]);
  }
});

for (const final of [true, false]) {
  test(`live todo progress updates once per change and is removed on ${final ? "finish" : "cancel"}`, () => {
    const { update, events, feed } = turn();
    update([3, 1, 1]);
    update([3, 1, 1]);
    update([2, 3, 1]);
    if (final) update([], true);
    feed.close(final);
    const cards = events.filter(([name]) => name === "itemUpserted");
    expect(cards.map(([, , card]) => card.input.todos.map((t: { status: string }) => t.status))).toEqual([
      ["in_progress", "pending", "pending"],
      ["completed", "in_progress", "pending"],
    ]);
    const id = cards[0]![1];
    expect(cards.every(([, key, , streaming]) => key === id && streaming === true)).toBe(true);
    expect(events.filter(([name]) => name === "itemRemoved")).toEqual([["itemRemoved", id]]);
  });
}
