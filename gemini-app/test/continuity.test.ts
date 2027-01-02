import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { Store } from "../src/store";
import { Chat } from "../src/chat";
import { withWindow } from "../src/window-lock";
import { FakeGemini } from "./fake_gemini";

function sharedWindow() {
  const db = new FakeGemini();
  const store = new Store(db.path, db.key);
  let active = "", count = 0;
  const sent: string[] = [];
  const app = {
    say: (_: string, zh: string) => zh,
    exclusive: <T>(work: () => Promise<T>, signal?: AbortSignal) => withWindow(work, 3000, signal),
    show: async (id: string) => { active = id; },
    startTask: async () => { active = "new-" + ++count; db.name(active, "same title"); return false; },
    pickModel: async () => {},
    selected: (id?: string) => !id || id === active ? active : null,
    submit: async (text: string) => {
      const id = active;
      const input = text.split("\n")[0]!;
      sent.push(id + ":" + input);
      db.add(id, true, [[3, text]]);
      await Bun.sleep(1);
      db.add(id, false, [[3, id + "/" + input], [32, 2], [47, "Neon"]]);
      return "";
    },
  };
  const make = (id: string | null) => new Chat({ host: {}, emit: { notice() {} } } as any,
    { app, store: async () => store } as any, id);
  return { app, db, store, make, sent };
}

async function turn(chat: Chat, text: string) {
  const sent = await chat.send({ text }, "Neon", AbortSignal.timeout(7000));
  expect(sent?.chat).toBe(chat.id!);
  const result = await chat.follow(sent!, () => {});
  expect(result?.at(-1)?.text).toBe(chat.id + "/" + text);
}

test("a broken title in an unrelated conversation cannot break the second task message", async () => {
  const { make, db, store, sent } = sharedWindow();
  const chat = make(null);
  await turn(chat, "first");
  const other = new Database(db.path);
  other.run("INSERT INTO ZCHATINFOSTOREDMODEL VALUES ('elsewhere', X'01')");
  other.close();
  await turn(chat, "second");
  expect(sent).toEqual(["new-1:first", "new-1:second"]);
  expect(store.name(chat.id!)?.alone).toBe(false);
  store.close();
});

test("recovery does not adopt the next user turn or its pending approval",async()=>{
  const {make,store,db}=sharedWindow();
  const id=db.add("A",true,[[3,"original"]]);
  db.add("A",false,[[3,"original answer"],[32,2]]);
  db.add("A",true,[[3,"next"]]);
  db.add("A",false,[[3,"later"],[31,[[5,[[1,2]]]]],[32,2]]);
  const seen:string[]=[];
  const result=await make("A").recover(store.message("A",id)!,"Neon",AbortSignal.timeout(500),(_,r)=>seen.push(r.text));
  expect(seen).toEqual(["original answer"]);
  expect(result).toHaveLength(1);
  store.close();
});

test("a listed task does not require decrypting any titles to resume", async()=>{
  const {make,store,app}=sharedWindow();
  const chat=make(null);
  await turn(chat,"one");
  Object.assign(app,{listed:(id:string)=>id===chat.id});
  store.name=()=>{throw Error("unexpected title scan")};
  await turn(chat,"two");
  store.close();
});

test("a replaced database reattaches to a matching message only, never a reused row id",async()=>{
  for(const matches of [true,false]){
    const first=new FakeGemini(), next=new FakeGemini();
    const home=dirname(first.path);
    const stale=home+"-stale";
    const id=first.add("task",true,[[3,"original"]]);
    first.add("task",false,[[3,"partial"],[32,1]]);
    next.add("task",true,[[3,matches?"original":"unrelated"]]);
    next.add("task",false,[[3,matches?"complete":"foreign"],[32,2]]);
    const old=new Store(first.path,first.key);
    let current=old;
    const seen:string[]=[];
    const task=new Chat({emit:{notice(){}}} as any,{app:{},store:async()=>current} as any,"task");
    try{
      const result=task.recover(old.message("task",id)!,"Neon",AbortSignal.timeout(3800),(_,r)=>seen.push(r.text));
      await Bun.sleep(100);
      renameSync(home,stale);
      renameSync(dirname(next.path),home);
      current=new Store(first.path,next.key);
      if(matches)expect((await result)?.at(-1)?.text).toBe("complete");
      else await expect(result).rejects.toThrow("归属");
      expect(seen).not.toContain("foreign");
    } finally {
      old.close();
      if(current!==old)current.close();
      rmSync(home,{recursive:true,force:true});
      rmSync(stale,{recursive:true,force:true});
    }
  }
},12000);

test("waiting for a long reply does not reread the entire turn on idle polls", async()=>{
  const {make,store,db,sent}=sharedWindow();
  const chat=make(null);
  const start=await chat.send({text:"long"},"Neon",AbortSignal.timeout(3000));
  const id=store.lastPair(start!.chat).at(-1)!.id;
  db.change(id,[[3,"x".repeat(400000)],[32,1]]);
  const read=store.following.bind(store);
  let scans=0;
  store.following=r=>{scans++;return read(r)};
  const result=chat.follow(start!,()=>{});
  await Bun.sleep(500);
  db.change(id,[[3,"finished"],[32,2]]);
  expect((await result)?.at(-1)?.text).toBe("finished");
  expect(scans).toBe(2);
  expect(sent).toHaveLength(1);
  store.close();
});

test("busy task database after submission does not resend, drop a turn or wedge subsequent sends", async () => {
  const { make, store, sent } = sharedWindow();
  const chat = make(null);
  await turn(chat, "one");
  const orig = store.following.bind(store);
  let busy = 3;
  store.following = row => {
    if (busy-- > 0) throw Object.assign(Error("database is locked"), { code: "SQLITE_BUSY" });
    return orig(row);
  };
  await turn(chat, "two");
  await turn(chat, "three");
  expect(sent).toEqual(["new-1:one","new-1:two","new-1:three"]);
  store.close();
});

test("same prompts across three parallel tasks stay bound for 60 turns, including reopening", async () => {
  const { make, sent, store } = sharedWindow();
  const threads = [make(null),make(null),make(null)];
  const ids = await Promise.all(threads.map(async task => {
    let chat = task;
    for(let i=0;i<20;i++) {
      if(i===8) chat=make(chat.id);
      await turn(chat, "same-"+i);
    }
    return chat.id;
  }));
  expect(new Set(ids).size).toBe(3);
  expect(sent).toHaveLength(60);
  expect(new Set(sent).size).toBe(60);
  for(const id of ids) expect(store.saved(0,id)).toHaveLength(40);
  store.close();
}, 15000);
