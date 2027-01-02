import { expect, test } from "bun:test";
import { independentReview, reviewRequest } from "../src/review";
import { GeminiApp, ReviewPending } from "../src/app";
import { TaskReviewer } from "../src/reviewer";
import { reviewLoop } from "../src/loop";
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
    control: (id: string) => id === "send_button" ? state.attachment : id === "stop_button" ? state.busy :
      id==="chat-input-mode-assign" ? {flag:()=>state.task} : null,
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
  return { state, sent, stopped, run, finish, started, db, store, app };
}

test("oversize L3 uses consecutive verified receipts in one isolated task and tests the whole change once", async()=>{
  for(const fault of ["none","early-ok","wrong-model","stale","foreign"]){
    const f=fixture();
    const messages:string[]=[];
    const body="甲😀".repeat(10900);
    const changes=[{path:"calc.ts",before:body,after:body+"Z"}, {path:"index.ts", before:"", after:"end-of-input"}];
    let runs=0, current=true;
    const id="audit";
    Object.assign(f.app,{submit:async(text:string)=>{
      f.state.chat=id;
      f.db.add(id,true,[[3,text]]);
      messages.push(text);
      const part=/^分段复核 (\d+)\/(\d+)/.exec(text);
      const ack=part && part[1]!==part[2] && fault!=="early-ok" ? "ACK "+part[1]+"/"+part[2] : "OK";
      f.db.add(id,false,[[3,ack],[32,2],[47,fault==="wrong-model"?"Carbon":"Neon"]]);
      if(fault==="stale")current=false;
      return "";
    }});
    if(fault==="foreign")Object.assign(f.app,{show:async()=>{f.db.add(id,true,[[3,"other"]])}});
    try {
      const report=await reviewLoop({
        question:"conserve 713",signal:AbortSignal.timeout(2000),model:"Neon",parallel:false,
        current:()=>current,snapshot:async()=>changes,
        reviewer:()=>new TaskReviewer({cwd:"/do-not-share",brief:{instructions:"secret rule"}} as any,
          {app:f.app,store:async()=>f.store} as any,"Neon"),
        test:async()=>{runs++;return {exitCode:0,output:"real test evidence"}},
        repair:async()=>{throw Error("no repair")},
      });
      expect(runs).toBe(1);
      if(fault==="none"){
        expect(report).toContain("审查通过");
        expect(messages).toHaveLength(2);
        const input=messages.map(s=>s.split("\n\n").at(-1)).join("");
        expect(JSON.parse(input)).toMatchObject({question:"conserve 713",changes,test:{output:"real test evidence"}});
      }else{
        expect(report).not.toContain("审查通过");
        expect(messages).toHaveLength(1);
      }
      for(const m of messages){
        expect(m.length).toBeLessThanOrEqual(48000);
        expect(m).not.toContain("secret rule");
        expect(m).not.toContain("/do-not-share");
      }
    }finally{f.store.close();f.db.close()}
  }
});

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
