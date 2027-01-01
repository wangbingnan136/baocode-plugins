import { expect, test } from "bun:test";
import { GeminiApp } from "../src/app";
import { withWindow } from "../src/window-lock";

test("a Gemini too busy to show its sidebar is waited for once the message is out, never taken for one without", () => {
  const app = new GeminiApp(true) as any;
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
  const order: string[] = [];
  const first = withWindow(async () => { await Bun.sleep(60); order.push("first"); });
  await withWindow(async () => { order.push("second"); }, 1000);
  await first;
  expect(order).toEqual(["first", "second"]);
  await expect(withWindow(async () => { throw Error("failed"); })).rejects.toThrow("failed");
  expect(await withWindow(async () => "ready")).toBe("ready");
});

test("a cancelled waiter finishes while the owner still holds the window and never runs later", async () => {
  const events: string[] = [];
  const owner = new GeminiApp(true), waiter = new GeminiApp(true);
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
