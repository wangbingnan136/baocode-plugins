import { test, expect } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, until } from "./harness.ts";
import plugin from "../src/index.ts";

test("paged history, fork boundaries, rename and revert use Codex turn IDs without replaying side effects", async () => {
  const { create, emit, events, states, frames } = fixture(`
    if (method==="thread/resume") {
      ok({thread:{id:threadId,historyMode:"paginated",turns:[]},turnsBackwardsCursor:"last"}); continue;
    }
    if (method==="thread/turns/list") {
      const recent = params.cursor==="last";
      const key = recent ? "B" : "A";
      ok({data:[{id:"server-"+key,status:"completed",items:[
        {type:"userMessage",id:"m-"+key,clientId:"user-"+key,content:[{type:"text",text:key}]},
        {type:"fileChange",id:"file-"+key,status:"completed",changes:[{path:"x",diff:"new",kind:{type:"add"}}]},
        {type:"agentMessage",id:"reply-"+key,text:"done"}
      ]}],nextCursor:recent?"old":null}); continue;
    }
    if (method==="thread/fork") {ok({thread:{id:"copy",cwd:"/tmp",updatedAt:1234}});continue;}
    if (method==="thread/name/set" || method==="thread/revert") {ok();continue;}
  `);
  const session = await create({ resume: { id: "s", cwd: "/tmp", updatedAt: 0, title: "prev" } });
  await session.prepare!(emit);
  expect(states.some((s) => s.hasEarlierHistory)).toBe(true);
  await Promise.all([session.loadEarlier!(), session.loadEarlier!()]);
  expect(frames("thread/turns/list")).toHaveLength(2);
  const pages = events.filter((e) => e.type === "historyPrepended");
  expect(pages.map((p) => p.items[0].id)).toEqual(["user-B", "user-A"]);
  expect(events.some((e) => e.type === "fileEdited" || e.type === "turnStarted")).toBe(false);
  await session.rename!("Mine");
  expect(await session.fork!({ title: "Side", before: "user-B" })).toMatchObject({
    id: "copy",
    title: "Side",
  });
  expect(frames("thread/fork")[0].params).toMatchObject({
    threadId: "s",
    beforeTurnId: "server-B",
  });
  expect(frames("thread/name/set").map((m) => m.params.name)).toEqual(["Mine", "Side"]);
  expect(await session.rewind!({ itemId: "user-B", index: 3, turns: 1, lastSeen: "user-A" })).toBe(
    false,
  );
  expect(await session.rewind!({ itemId: "user-B", index: 3, turns: 1, lastSeen: "user-B" })).toBe(
    true,
  );
  expect(frames("thread/revert").map((m) => m.params)).toEqual([
    { threadId: "s", beforeTurnId: "server-B" },
  ]);
  expect(frames("thread/rollback")).toHaveLength(0);
});

test("shared chats and process releases never replay or rebill saved history", async () => {
  const { create, frames, emit, events } = fixture(`
    if(method==="thread/resume") {
      ok({model:"previous",thread:{id:threadId,historyMode:"paginated"},turnsBackwardsCursor:"last"});
      continue;
    }
  `);
  const s = await create({
    sessionId: "shared",
    resume: { id: "original", title: "chat", cwd: "/tmp", updatedAt: 0 },
  });
  await s.send({ id: "a", text: "hello" }, emit);
  await s.release!();
  await s.send({ id: "b", text: "again" }, emit);
  expect(frames("thread/resume").map((r) => r.params.excludeTurns)).toEqual([true, true]);
  expect(frames("turn/start").map((r) => r.params.model)).toEqual(["previous", "previous"]);
  expect(frames("thread/turns/list")).toHaveLength(0);
  expect(events.some((e) => e.type === "historyPrepended")).toBe(false);
});

test("a conversation opened again shows how full its context is at once, with no thread taken up and no message", async () => {
  const { dir, create, emit, events, states, frames } = fixture(`
    if (method==="turn/start") {
      start(); event("thread/tokenUsage/updated",
        {threadId,turnId,tokenUsage:{modelContextWindow:828400,last:{totalTokens:205856}}}); finish(); continue;
    }
  `);
  const passing = await create({ persist: false });
  await passing.send({ id: "aside", text: "hello" }, emit);
  expect(existsSync(join(dir, "thread-context"))).toBe(false);
  const first = await create({ sessionId: "shared", settings: { context: "872k" } });
  await first.send({ id: "a", text: "hello" }, emit);
  await first.dispose!();
  const open = async (id: string, context: string) => {
    events.length = states.length = 0;
    const session = await create({
      sessionId: "shared", settings: { context }, resume: { id, title: "chat", cwd: "/tmp", updatedAt: 0 },
    });
    const { maxTokens, totalTokens } = (await session.contextUsage!())!;
    return { maxTokens, totalTokens, told: events.flatMap((e) => (e.type === "usage" ? [e.usage] : [])), window: states[0].contextWindow };
  };
  const calls = frames().length;
  expect(await open("primary", "872k")).toEqual({
    maxTokens: 828_400, totalTokens: 205_856, told: [{ window: 828_400, used: 205_856 }], window: 828_400,
  });
  // Another size picked since: as full, of that one.
  expect(await open("primary", "400k")).toMatchObject({ maxTokens: 400_000, totalTokens: 205_856 });
  expect(await open("another", "872k")).toMatchObject({ maxTokens: 872_000, totalTokens: 0, told: [] });
  expect(frames()).toHaveLength(calls);
  // One half written as the computer went off.
  for (const name of readdirSync(join(dir, "thread-context"))) writeFileSync(join(dir, "thread-context", name), '{"used":2058');
  expect(await open("primary", "872k")).toMatchObject({ totalTokens: 0, told: [] });
});

for (const together of [true, false])
  test(`what Codex says of the context as it takes a thread up is heard, before the answer to a message or with none, ${together ? "told with the reply" : "told a moment later"}`, async () => {
    const { dir, create, emit, events } = fixture(`
      const full = (turnId, last, total) => ({method:"thread/tokenUsage/updated",params:{threadId,turnId,
        tokenUsage:{modelContextWindow:828400,last:{inputTokens:last,outputTokens:0,totalTokens:last},total:{inputTokens:total,outputTokens:0,totalTokens:total}}}});
      if (method==="thread/resume") {
        const other = full("its-turn", 7, 7); other.params.threadId = "a-subagent";
        const said = [{id,result:{thread:{id:threadId}}}, other, full("earlier", 1000, 9000)].map((m) => JSON.stringify(m) + "\\n");
        if (${together}) process.stdout.write(said.join(""));
        else { process.stdout.write(said[0]); await Bun.sleep(30); process.stdout.write(said[1] + said[2]); }
        continue;
      }
      if (method==="turn/start") {
        start(); while (!await Bun.file(import.meta.dir + "/answer").exists()) await Bun.sleep(5);
        send(full(turnId, 1500, 10500)); finish(); continue;
      }
    `);
    const open = (id: string) => create({ sessionId: "shared", resume: { id, title: "chat", cwd: "/tmp", updatedAt: 0 } });
    const s = await open("saved");
    const sent = s.send({ id: "a", text: "hello" }, emit);
    await until(() => events.some((e) => e.type === "usage"));
    expect(events.some((e) => e.type === "turnEnded")).toBe(false);
    expect(await s.contextUsage!()).toMatchObject({ totalTokens: 1000 });
    writeFileSync(join(dir, "answer"), "");
    await sent;
    expect(await s.contextUsage!()).toMatchObject({ totalTokens: 1500 });
    // What was used before is not this turn's.
    expect(events.find((e) => e.type === "turnEnded")!.usage).toMatchObject({ inputTokens: 1500 });
    const idle = await open("another");
    await idle.prepare!(emit);
    expect(await idle.contextUsage!()).toMatchObject({ totalTokens: 1000 });
    expect(events.flatMap((e) => (e.type === "usage" ? [e.usage.used] : []))).toEqual([1000, 1500, 1000]);
  });

test("a failed native revert never sends a second mutation or removes an item", async () => {
  const { create, emit, events, frames } = fixture(`
    if(method==="thread/start"){ok({thread:{id:threadId,historyMode:"paginated"}});continue;}
    if(method==="thread/revert"){fail("busy");continue;}
  `);
  const s = await create();
  await s.send({ id: "a", text: "first" }, emit);
  expect(await s.rewind!({ itemId: "a", turns: 1, index: 0 })).toBe(false);
  expect(frames("thread/revert")).toHaveLength(1);
  expect(frames("thread/rollback")).toHaveLength(0);
  expect(events.some((e) => e.type === "rewound")).toBe(false);
});

test("turn/steer multiple userMessages in one turn still allow rewind and reject stale lastSeen", async () => {
  const { create, emit, frames } = fixture(`
    if (method==="thread/resume") {
      ok({thread:{id:threadId,historyMode:"paginated",turns:[
        {id:"server-1",status:"completed",items:[
          {type:"userMessage",id:"m-1",clientId:"u-1",content:[{type:"text",text:"one"}]},
          {type:"agentMessage",id:"a-1",text:"r1"},
        ]},
        {id:"server-2",status:"completed",items:[
          {type:"userMessage",id:"m-2a",clientId:"u-2a",content:[{type:"text",text:"two"}]},
          {type:"userMessage",id:"m-2b",clientId:"u-2b",content:[{type:"text",text:"steer"}]},
          {type:"agentMessage",id:"a-2",text:"r2"},
        ]},
      ]}}); continue;
    }
    if (method==="thread/revert") {ok();continue;}
  `);
  const s = await create({ resume: { id: "s", cwd: "/tmp", updatedAt: 0, title: "steered" } });
  await s.prepare!(emit);
  // Stale lastSeen from earlier turn must still be rejected.
  expect(await s.rewind!({ itemId: "u-2a", index: 2, turns: 1, lastSeen: "u-1" })).toBe(false);
  // Steered user message inside the latest turn must be accepted.
  expect(await s.rewind!({ itemId: "u-2a", index: 2, turns: 1, lastSeen: "u-2b" })).toBe(true);
  expect(frames("thread/revert").map((m) => m.params)).toEqual([
    { threadId: "s", beforeTurnId: "server-2" },
  ]);
});

test("prependHistory preserves chronological order when pages overlap existing turns", async () => {
  const { create, emit, frames } = fixture(`
    if (method==="thread/resume") {
      ok({thread:{id:threadId,historyMode:"legacy",turns:[
        {id:"server-B",status:"completed",items:[
          {type:"userMessage",id:"m-B",clientId:"user-B",content:[{type:"text",text:"B"}]},
        ]},
      ]},turnsBackwardsCursor:"p1"}); continue;
    }
    if (method==="thread/turns/list") {
      ok({data:[
        {id:"server-B",status:"completed",items:[
          {type:"userMessage",id:"m-B",clientId:"user-B",content:[{type:"text",text:"B"}]},
        ]},
        {id:"server-A",status:"completed",items:[
          {type:"userMessage",id:"m-A",clientId:"user-A",content:[{type:"text",text:"A"}]},
        ]},
      ],nextCursor:null}); continue;
    }
    if (method==="thread/rollback") {ok();continue;}
  `);
  const s = await create({ resume: { id: "s", cwd: "/tmp", updatedAt: 0, title: "overlap" } });
  await s.prepare!(emit);
  await s.loadEarlier!();
  // user-B must remain the latest turn (index 1, turns=1), not moved ahead of user-A.
  expect(await s.rewind!({ itemId: "user-B", index: 1, turns: 1, lastSeen: "user-B" })).toBe(true);
  expect(frames("thread/rollback").map((m) => m.params)).toEqual([{ threadId: "s", numTurns: 1 }]);
});

test("loadEarlier finally does not clear loadingHistory after a thread switch", async () => {
  const { create, emit, states, frames } = fixture(`
    if (method==="thread/resume") {
      ok({thread:{id:threadId,historyMode:"paginated",turns:[]},turnsBackwardsCursor:"old"}); continue;
    }
    if (method==="thread/turns/list") {
      setTimeout(() => ok({data:[],nextCursor:null}), 120);
      continue;
    }
  `);
  const s = await create({ resume: { id: "s1", cwd: "/tmp", updatedAt: 0, title: "one" } });
  await s.prepare!(emit);
  const inFlight = s.loadEarlier!();
  await until(() => frames("thread/turns/list").length === 1);
  states.length = 0;
  await s.release!();
  // Re-open on a different client; the stale page returning later must not clobber state.
  await s.send({ id: "t1", text: "/new" }, emit);
  await inFlight;
  const resetAfterRelease = states.filter((st) => st.loadingHistory === false);
  // The only false emission came from release(), not from the stale thread/turns/list finally.
  expect(resetAfterRelease.length).toBeLessThanOrEqual(1);
});

test("older CLIs rejecting sortKey and excludeTurns with -32602 fall back cleanly", async () => {
  const { host, create, emit, frames } = fixture(`
    if (method==="thread/list" && params.sortKey !== undefined) {
      fail("unknown field sortKey"); continue;
    }
    if (method==="thread/list") {
      ok({data:[{id:"t-old",cwd:"/tmp",updatedAt:10,preview:"Legacy thread"}],nextCursor:null}); continue;
    }
    if (method==="thread/resume" && params.excludeTurns) {
      fail("unknown field excludeTurns"); continue;
    }
    if (method==="thread/resume") {
      ok({thread:{id:threadId,turns:[]}}); continue;
    }
  `);
  const sessions = await plugin.catalog!.sessionsIn!("/tmp", host);
  expect(sessions.map((s) => s.id)).toEqual(["t-old"]);
  expect(frames("thread/list").map((f) => f.params.sortKey)).toEqual(["updated_at", undefined]);

  const s = await create({
    sessionId: "shared",
    resume: { id: "t-old", cwd: "/tmp", updatedAt: 10, title: "Legacy thread" },
  });
  await s.prepare!(emit);
  expect(frames("thread/resume").map((f) => f.params.excludeTurns)).toEqual([true, undefined]);
});
