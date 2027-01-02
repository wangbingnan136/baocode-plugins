import { expect, test } from "bun:test";
import { GeminiApp } from "../src/app";
import { withWindow } from "../src/window-lock";
import { Delivery } from "../src/delivery";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("process death releases the session lock but never authorizes replay of an unacknowledged write",async()=>{
  const root=mkdtempSync(join(tmpdir(),"receipt-crash-"));
  const ctx={sessionId:"one",cwd:root,host:{pluginDataDir:root}};
  const program=`
    import { Delivery } from ${JSON.stringify(new URL("../src/delivery.ts",import.meta.url).href)};
    const journal=new Delivery(${JSON.stringify(ctx)});
    journal.claim();
    journal.attempt("write-once");
    console.log("saved");
    await Bun.sleep(30000);
  `;
  const child=Bun.spawn([process.execPath,"-e",program],{stdout:"pipe",stderr:"pipe",cwd:root});
  try {
    const first=await child.stdout.getReader().read();
    expect(new TextDecoder().decode(first.value).trim()).toBe("saved");
    const next=new Delivery(ctx as any);
    expect(()=>next.claim()).toThrow("同一会话");
    child.kill("SIGKILL");
    await child.exited;
    const release=next.claim();
    try{
      expect(next.repeated("write-once")).toBe(true);
      expect(next.repeated("new-turn")).toBe(false);
      next.attempt("new-turn");
    }finally{release?.()}
    const dir=join(root,"task-receipts");
    for(const f of readdirSync(dir))expect(readFileSync(join(dir,f),"utf8")).not.toContain("write-once");
    const other=new Delivery({...ctx,sessionId:"two"} as any);
    const unlock=other.claim();
    try{expect(other.repeated("write-once")).toBe(false)}finally{unlock?.()}
  } finally {
    if(child.exitCode===null && !child.signalCode)child.kill();
    await child.exited;
    rmSync(root,{recursive:true,force:true});
  }
},10000);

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
