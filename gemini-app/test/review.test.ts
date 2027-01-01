import { expect, test } from "bun:test";
import { independentReview, reviewRequest } from "../src/review";
import { Dialog } from "../src/dialog";
import pkg from "../package.json";

test("compact review asks for exceptions only; a short result still requires an identified fresh chat", async()=>{
  const prompts:string[]=[];
  const app={reported:"Neon",turn:async(...args:Parameters<Dialog["turn"]>)=>{
    prompts.push(args[1]);
    args[3]("未发现明确问题");
    return {chat:"verified",digest:"ok"};
  }};
  const draft={question:"why?",answer:"text"};
  expect(await independentReview(app,"Neon",new AbortController().signal,draft,undefined,true)).toBe("未发现明确问题");
  expect(prompts[0]).toContain("只列");
  expect(prompts[0]).not.toContain("完整复核版");
});

test("automatic reviews never start a chat or send if Gemini is in use", async () => {
  for(const busy of ["foreground","two windows","draft","attachment","generating"]){
    const d=new Dialog(true);
    const w={text:()=>"Gemini"};
    const box={text:()=>busy==="draft"?"private":""};
    let switches=0;
    Object.assign(d,{
      app:{flag:()=>busy==="foreground"},window:()=>w,windows:()=>busy==="two windows"?[w,w]:[w],
      problem:()=>null,composer:()=>box,selected:()=>null,
      control:(id:string)=>id==="send_button"&&busy==="attachment" || id==="stop_button"&&busy==="generating",
      newChat:async()=>{switches++},
    });
    await expect(d.turn(null,"review",new AbortController().signal,()=>{},true)).rejects.toThrow();
    expect(switches).toBe(0);
  }
});

test("background checks fail closed when another task owns the message box", () => {
  const app = new Dialog(false);
  const window = { text: () => "Gemini" };
  Object.assign(app, {
    window:()=>window, windows:()=>[window], app:{flag:()=>false},
    composer:()=>({text:()=>"someone else's draft"}), control:()=>null,
  });
  expect(()=>app.checkReviewWindow(true)).toThrow();
});

test("two live-mode reviews bind to different chats and finish out of order without holding the window", async () => {
  const events:string[]=[];
  const run=async(q:string)=>{
    let sent=false;
    const store={saved:(_id:number,chat:string)=>{
      expect(chat).toBe(q);
      const done=q==="B"||events.includes("reply B");
      return [{fromUser:true,message:{text:()=>q}},
        {fromUser:false,id:2,version:done?2:1,message:{at:()=>({messages:()=>[]}),number:()=>done?2:1,text:(n:number)=>n===47?"Neon":done?"reply "+q:""}}];
    },close(){}};
    const app=new Dialog(true,async()=>store as any);
    Object.assign(app,{
      window:()=>null,ready:async()=>{},checkReviewWindow:()=>{},idle:()=>({}),composer:()=>({text:()=>""}),
      control:(id:string)=>id==="chat-input-mode-ask"?{flag:()=>true}:id==="stop_button"&&sent,
      newChat:async()=>{},selected:()=>sent?q:null,
      messages:()=>sent?[{question:q,answer:"",complete:false}]:[],
      submit:async()=>{events.push("sent "+q);sent=true;return "";},
    });
    const result=await app.turn(null,q,new AbortController().signal,s=>events.push(s),true);
    expect(result?.chat).toBe(q);
  };
  await Promise.all([run("A"),run("B")]);
  expect(events).toEqual(["sent A","sent B","reply B","reply A"]);
},3000);

test("two new reviewers queue window access but release it before generation completes", async () => {
  const events: string[] = [];
  const run = (name: string) => new Dialog(true).exclusive(async () => {
    events.push(name);
    await Bun.sleep(10);
    events.push(name + " sent");
  });
  await Promise.all([run("first"), run("second")]);
  expect(events).toEqual(["first", "first sent", "second", "second sent"]);
});

test("review commands require a full word and unknown settings default to off", () => {
  expect(pkg.baocode.configSchema.reviewMode.default).toBe("off");
  expect(reviewRequest("/l3x test", "high")).toEqual({ mode: "off", question: "/l3x test" });
  expect(reviewRequest("/L2\nhello", "l3")).toEqual({ mode: "l2", question: "hello" });
  expect(reviewRequest("/l3 test")).toEqual({ mode: "l3", question: "test" });
});

test("empty, over-limit, unconfirmed and cancelled reviews are not delivered", async () => {
  const abort = new AbortController();
  const draft = { question: "question", answer: "answer" };
  let count = 0;
  const app = { reported: "Carbon", turn: async (...args: Parameters<Dialog["turn"]>) => {
    count++;
    args[3]("uncertain");
    return { chat: "other", digest: "digest" };
  } };
  const run = (answer: string) => independentReview(app, "Neon", abort.signal, { ...draft, answer });
  expect(await run("")).toBe("");
  expect(await run("z".repeat(48000))).toBe("");
  expect(await run("mismatch")).toBe("");
  app.reported = "";
  expect(await run("unknown")).toBe("");
  abort.abort();
  expect(await run("stop")).toBe("");
  expect(count).toBe(2);
});

test("independent review waits for the complete reply even if the draft is rewritten", async () => {
  let revision = 0;
  const store = { saved: () => {
    const current = ++revision;
    return [
      { fromUser: true, message: { text: () => "question" } },
      { id: 42, version: current, fromUser: false, message: {
        text: (field: number) => field === 47 ? "Neon" : field === 3 ? (current === 1 ? "draft" : "revised") : "",
        number: () => current,
        at: () => ({ messages: () => [] }),
      } },
    ];
  }, close() {} };
  const app = new Dialog(false, async () => store as any);
  Object.assign(app, {
    exclusive: (fn: () => Promise<unknown>) => fn(), ready: async () => {},
    sendAndIdentify: async () => ({ chat: "review", previous: [], text: "question" }),
  });
  const parts: string[] = [];
  await app.turn(null, "question", new AbortController().signal, s => parts.push(s), true);
  expect(parts).toEqual(["revised"]);
  expect(app.reported).toBe("Neon");
});

test("a review cannot claim the selected thinking level from an absent or conflicting attribution", async () => {
  const app = { effort: "high", reported: "Neon Medium", turn: async (...args: Parameters<Dialog["turn"]>) => {
    args[3]("review");
    return { chat: "second", digest: "digest" };
  } };
  const run = () => independentReview(app, "Neon", new AbortController().signal, { question: "q", answer: "a" });
  expect(await run()).toBe("");
  app.reported = "Neon";
  expect(await run()).toBe("");
  app.reported = "Neon High";
  expect(await run()).toBe("review");
});
