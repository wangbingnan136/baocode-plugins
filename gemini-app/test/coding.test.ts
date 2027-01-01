import { afterEach, expect, test } from "bun:test";
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acp } from "../src/acp";
import { selfCheck } from "../src/review";
import { codeTurn, codingOptions, proposal, visibleHistory } from "../src/coding";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "geminidock-code-")); dirs.push(root);
  writeFileSync(join(root, "unique.js"), "function unique(values) { return [...new Set(values.filter(Boolean))]; }\nmodule.exports = unique;\n");
  writeFileSync(join(root, "check.js"), "console.log('2 cases passed');\n");
  const calls: any[] = [];
  let turn = 0;
  const app = {
    async turn(_binding: unknown, prompt: string, _signal: AbortSignal, write: (text: string) => void) {
      turn++;
      calls.push(prompt);
      if (turn === 1) write(JSON.stringify({ key: prompt.match(/"key":"([a-z0-9]+)"/)?.[1], op: "read", path: "unique.js" }));
      if (turn === 2) write(JSON.stringify({ key: prompt.match(/"key":"([a-z0-9]+)"/)?.[1], op: "edit", path: "unique.js", old: "values.filter(Boolean)", new: "values" }));
      if (turn === 3) write(JSON.stringify({ key: prompt.match(/"key":"([a-z0-9]+)"/)?.[1], op: "test" }));
      if (turn === 4) write("Fixed and verified.");
      return { chat: "code-chat", digest: "a".repeat(64) };
    },
  };
  const requests: any[] = [];
  const request = async (method: string, params: any) => {
    requests.push([method, params]);
    if (method === "fs/read_text_file") return { content: readFileSync(params.path, "utf8") };
    if (method === "fs/write_text_file") { writeFileSync(params.path, params.content); return {}; }
    if (method === "session/request_permission") return { outcome: { outcome: "selected", optionId: "allow" } };
    if (method === "terminal/create") return { terminalId: "term" };
    if (method === "terminal/wait_for_exit") return { exitCode: 0, signal: null };
    if (method === "terminal/output") return { output: "2 cases passed\n", truncated: false };
    if (method === "terminal/release") return {};
    throw new Error(method);
  };
  return { root, app, request, calls, requests };
}

test("independent reviews cannot issue tools, replace the coding binding or leak protocol details", async () => {
  const f = fixture();
  const commands: any[] = [], events: any[] = [];
  const app = {
    reported: "Neon", load: async () => [],
    async turn(binding: unknown, prompt: string, _: AbortSignal, write: (s: string) => void) {
      commands.push([binding, prompt]);
      if (commands.length === 2) {
        write('{"op":"test","key":"fake"}');
        return { chat: "review", digest: "f".repeat(64) };
      }
      write("main answer");
      return { chat: "main", digest: "a".repeat(64) };
    },
  };
  const agent = acp(app, e => events.push(e), f.root, { plan: true, reviewMode: "l3" });
  const send = (id: number, method: string, params: object) => agent.line(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  await send(1, "initialize", { protocolVersion: 1, clientCapabilities: capabilities });
  await send(2, "session/new", { cwd: f.root });
  const sessionId = events.at(-1).result.sessionId;
  for (const [i, text] of ["inspect", "/l2 next"].entries()) {
    await send(3+i, "session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    expect(events.at(-1).result?.stopReason).toBe("end_turn");
  }
  expect(commands).toHaveLength(3);
  expect(commands[0][1]).toContain(selfCheck);
  expect(commands[1][0]).toBeNull();
  expect(JSON.parse(commands[1][1].split("\n\n").at(-1))).toEqual({ current: { question: "inspect", answer: "main answer" } });
  expect(commands[2][0].chat).toBe("main");
  expect(commands[2][1]).not.toContain("/l2");
  expect(events.some(e => e.method === "session/request_permission")).toBe(false);
  expect(events.some(e => e.params?.update?.content?.text?.includes("独立复核"))).toBe(true);
  expect(codingOptions(["--code","--review","l2"])).toEqual({ reviewMode: "l2" });
  expect(() => codingOptions(["--code","--review","unknown"])).toThrow();
  agent.close();
});

test("L3 reviews actual accepted edits, returns findings to the original editor and reruns the configured test after repair", async () => {
  const f=fixture();
  let main=0,checks=0,tests=0;
  const events:any[]=[];
  const app={reported:"Neon",load:async()=>[],async turn(binding:any,question:string,_:AbortSignal,write:(s:string)=>void){
    if(!question.startsWith("GeminiDock coding request: ")){
      const info=JSON.parse(question.split("\n\n").at(-1)!);
      expect(binding).toBeNull();
      expect(info.changes[0].path).toBe("unique.js");
      expect(info.changes[0].after).toContain(checks===0?"bad":"fixed");
      write(++checks===1?"FIX wrong output":"OK");
      return {chat:"audit"+checks,digest:"b".repeat(64)};
    }
    const input=JSON.parse(question.slice(question.indexOf("{")));
    if(main>0) expect(binding.chat).toBe("main");
    const k=input.key;
    switch(++main){
      case 1: write(JSON.stringify({key:k,op:"read",path:"unique.js"}));break;
      case 2: write("EDIT "+k+" unique.js\n<<<<<<< SEARCH\nvalues.filter(Boolean)\n=======\nbad\n>>>>>>> REPLACE");break;
      case 3: write("draft");break;
      case 4: expect(question).toContain("wrong output");write(JSON.stringify({key:k,op:"read",path:"unique.js"}));break;
      case 5: write("EDIT "+k+" unique.js\n<<<<<<< SEARCH\nbad\n=======\nfixed\n>>>>>>> REPLACE");break;
      default:write("repaired");
    }
    return {chat:"main",digest:"a".repeat(64)};
  }};
  const agent=acp(app,e=>{
    events.push(e);
    if(e.method&&e.id)queueMicrotask(async()=>{
      if(e.method==="terminal/create") tests++;
      const result=await f.request(e.method as string,e.params);
      await agent.line(JSON.stringify({jsonrpc:"2.0",id:e.id,result}));
    });
  },f.root,{tests:["node","check.js"]});
  const send=(id:number,method:string,params:object)=>agent.line(JSON.stringify({jsonrpc:"2.0",id,method,params}));
  await send(1,"initialize",{protocolVersion:1,clientCapabilities:capabilities});
  await send(2,"session/new",{cwd:f.root});
  const sessionId=events.at(-1).result.sessionId;
  await send(3,"session/prompt",{sessionId,prompt:[{type:"text",text:"/l3 fix unique.js"}]});
  expect(events.at(-1).result?.stopReason).toBe("end_turn");
  expect([main,checks,tests]).toEqual([6,2,2]);
  expect(events.some(e=>e.params?.update?.content?.text?.includes("复验通过"))).toBe(true);
  expect(readFileSync(join(f.root,"unique.js"),"utf8")).toContain("fixed");
  agent.close();
});

test("L3 reuses a successful test after the final write, never runs a second terminal and checks disk contents",async()=>{
  const f=fixture();
  const reviews:string[]=[];
  const app={...f.app,model:"Neon",reviewer:()=>({reported:"Neon",turn:async(_b:any,text:string,_s:AbortSignal,emit:(s:string)=>void)=>{
    reviews.push(text);emit("OK");return {chat:"verified",digest:"test"};
  }})};
  const out:string[]=[];
  await codeTurn(app,null,"fix",f.root,capabilities,{tests:["node","check.js"],audit:{files:new Map()},reviewMode:"l3"},
    new AbortController().signal,f.request,()=>{},s=>out.push(s));
  expect(reviews).toHaveLength(1);
  expect(f.requests.filter(([method])=>method==="terminal/create")).toHaveLength(1);
  expect(out.join("")).toContain("审查通过");
});

test("a passing command which changes another source file invalidates its audit",async()=>{
  const f=fixture();
  const app={...f.app,model:"Neon",reviewer:()=>({reported:"Neon",turn:async(_b:any,_q:string,_s:AbortSignal,emit:(s:string)=>void)=>{
    emit("OK");return {chat:"verified",digest:"test"};
  }})};
  const out:string[]=[];
  await codeTurn(app,null,"fix",f.root,capabilities,{tests:["node","check.js"],audit:{files:new Map()},reviewMode:"l3"},
    new AbortController().signal,async (method,params)=>{
      if (method==="terminal/create") writeFileSync(join(f.root,"other.ts"),"changed");
      return f.request(method,params);
    },()=>{},s=>out.push(s));
  expect(out.join("")).not.toContain("审查通过");
});

test("resuming after an interrupted repair preserves the visible original answer and never repeats the edit",()=>{
  const first="GeminiDock coding request: "+JSON.stringify({input:"fix",key:"abc12345"});
  const correction="GeminiDock coding request: "+JSON.stringify({input:"fix",key:"deadbeef",reviewCorrection:true});
  const rows=visibleHistory([
    {question:first,answer:"first answer",complete:true},
    {question:correction,answer:JSON.stringify({key:"deadbeef",op:"read",path:"unique.js"}),complete:true},
  ]);
  expect(rows).toHaveLength(1);
  expect(rows[0].answer).toContain("first answer");
  expect(rows[0].answer).toContain("中断");
});

test("a successful repair replays as one answer under the original question",()=>{
  const rows=visibleHistory([false,true].map(reviewCorrection=>({
    question:"GeminiDock coding request: "+JSON.stringify({input:"fix",key:"abc12345",reviewCorrection}),
    answer:reviewCorrection?"second":"first",complete:true,
  })));
  expect(rows).toEqual([{question:"fix",answer:"first\n\nsecond",complete:true}]);
});

test("coding mode iterates read → approved edit → approved test → final answer", async () => {
  const f = fixture();
  const out: string[] = [];
  const binding = await codeTurn(f.app, null, "Fix unique.js and run the tests", f.root,
    { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    { tests: ["node", "check.js"] }, new AbortController().signal,
    f.request, () => {}, (s) => out.push(s));
  expect(binding?.chat).toBe("code-chat");
  expect(readFileSync(join(f.root, "unique.js"), "utf8")).toContain("new Set(values)");
  expect(f.requests.map(([method]) => method)).toEqual([
    "session/request_permission", "fs/read_text_file", "session/request_permission", "fs/read_text_file", "fs/write_text_file",
    "session/request_permission", "terminal/create", "terminal/wait_for_exit", "terminal/output", "terminal/release",
  ]);
  expect(out).toEqual(["Fixed and verified."]);
});

test("a quotation, stale key, or additional command is not executable", () => {
  const body = JSON.stringify({ key: "current", op: "test" });
  expect(proposal(body, "other")).toBeNull();
  expect(proposal("example: " + body, "current")).toBeNull();
  expect(() => proposal('{"key":"current","op":"test","command":"other"}', "current")).toThrow();
  expect(() => visibleHistory([{ question: "not internal", answer: "text", complete: true }])).toThrow();
  expect(codingOptions(["--live"])).toBeUndefined();
  expect(() => codingOptions(["--code", "--test-argv", "[]"])).toThrow();
  expect(codingOptions(["--code", "--test-argv", '["node","test.js"]'])).toEqual({ tests: ["node", "test.js"] });
});

test("literal edits preserve quoted code and multiline whitespace without repairing invalid JSON", () => {
  const old = '  return require("./clean")(value);';
  const next = '  const clean = require("./clean");\n  return clean(value);';
  const body = `EDIT abc labels.js\n<<<<<<< SEARCH\n${old}\n=======\n${next}\n>>>>>>> REPLACE`;
  expect(proposal("```text\n" + body + "\n```", "abc")).toMatchObject({ op: "edit", path: "labels.js", old, new: next });
  expect(proposal("```text\n" + body + "\n\n```", "abc")).toMatchObject({ op: "edit", old, new: next });
  expect(proposal(body, "different")).toBeNull();
  expect(proposal(body + "\nmore", "abc")).toBeNull();
  expect(proposal(`{"key":"abc","op":"edit","path":"x","old":"${old}","new":"bad"}`, "abc")).toBeNull();
});

test("a malformed edit gets one fresh attempt, never guesses or repeats a write, and replays only the final answer", async () => {
  const f = fixture();
  const pairs: { question: string; answer: string; complete: boolean }[] = [];
  const app = {
    async turn(_binding: unknown, question: string, _s: AbortSignal, write: (s: string) => void) {
      const { key, input } = JSON.parse(question.slice(question.indexOf("{")));
      const answer = [JSON.stringify({ key, op: "read", path: "unique.js" }),
        `{"key":"${key}","op":"edit","path":"unique.js","old":"wrong "quotes"", "new":"bad"}`,
        `EDIT ${key} unique.js\n<<<<<<< SEARCH\nvalues.filter(Boolean)\n=======\nvalues\n>>>>>>> REPLACE`, "done"][pairs.length]!;
      if (pairs.length === 2) expect(input.error).toContain("NOT executed");
      pairs.push({ question, answer, complete: true });
      for (const c of answer) write(c);
      return { chat: "c_safe", digest: "b".repeat(64) };
    },
  };
  const out: string[] = [];
  await codeTurn(app, null, "fix", f.root, capabilities, {}, new AbortController().signal, f.request, () => {}, (s) => out.push(s));
  expect(out.join("")).toBe("done");
  expect(f.requests.filter(([m]) => m === "fs/write_text_file")).toHaveLength(1);
  expect(visibleHistory(pairs)).toEqual([{ question: "fix", answer: "done", complete: true }]);
});

const capabilities = { fs: { readTextFile: true, writeTextFile: true }, terminal: true };

test("a command requires opt-in, Bash, a terminal and one exact approval", async () => {
  const f = fixture();
  const argv = ["node", "check.js", "arg with spaces", "$literal"];
  const run = (options: Parameters<typeof codeTurn>[5], terminal = true, approved = true) =>
    codeTurn(propose([{ op: "run", argv }]), null, "run", f.root, { ...capabilities, terminal }, options,
      new AbortController().signal, async (method, params) => {
        const result = await f.request(method, params);
        return approved ? result : { outcome: { outcome: "cancelled" } };
      }, () => {}, () => {});
  const enabled = codingOptions(["--code", "--commands"])!;
  for (const options of [{}, { ...enabled, plan: true }, { ...enabled, tools: ["Read"] }]) {
    await expect(run(options)).rejects.toThrow();
  }
  await expect(run(enabled, false)).rejects.toThrow();
  expect(f.requests).toEqual([]);
  await expect(run(enabled, true, false)).rejects.toThrow("未授权");
  expect(f.requests.map(([m]) => m)).toEqual(["session/request_permission"]);
  await run(enabled);
  expect(f.requests[1][1].toolCall.rawInput.command).toBe(JSON.stringify(argv));
  expect(f.requests[2]).toEqual(["terminal/create", { command: "node", args: argv.slice(1), outputByteLimit: 8192 }]);
  expect(f.requests.at(-1)[0]).toBe("terminal/release");
  for (const bad of [[], [""], ["node", 1], ["node\nother"], ["node", "\u202eexe"]]) {
    expect(() => proposal(JSON.stringify({ key: "x", op: "run", argv: bad }), "x")).toThrow();
  }
  expect(() => proposal('{"key":"x","op":"run","argv":["node"],"env":{}}', "x")).toThrow();
});

for (const op of ["edit", "create", "test"]) {
  test(`plan mode cannot dispatch ${op}, even if Gemini requests it`, async () => {
    const f = fixture();
    const action = op === "test" ? { op } : op === "create" ? { op, path: "new.js", new: "x" }
      : { op, path: "unique.js", old: "filter", new: "map" };
    const events: any[] = [];
    const agent = acp({ ...propose([action]), load: async () => [] }, (m) => events.push(m), f.root, { tests: ["node", "check.js"] });
    const rpc = (id: number, method: string, params: object) => agent.line(JSON.stringify({ jsonrpc: "2.0", method, id, params }));
    await rpc(1, "initialize", { protocolVersion: 1, clientCapabilities: capabilities });
    await rpc(2, "session/new", { cwd: f.root });
    const sessionId = events.at(-1).result.sessionId;
    await rpc(3, "session/set_mode", { sessionId, modeId: "plan" });
    expect(events.at(-1).result).toEqual({});
    await rpc(4, "session/prompt", { sessionId, prompt: [{ type: "text", text: "plan" }] });
    expect(events.at(-1).error.message).toContain("只读");
    expect(events.filter((e) => e.method && e.method !== "session/update")).toEqual([]);
    expect(f.requests).toEqual([]);
  });
}

test("a restricted workspace never gains Edit, Write or Bash from a full-capability ACP client", async () => {
  const f = fixture();
  const options = codingOptions(["--code", "--workspace-tools", '["Read"]', "--test-argv", '["node","check.js"]'])!;
  for (const tool of [{ op: "edit", path: "unique.js", old: "filter", new: "map" }, { op: "create", path: "a.js", new: "x" }, { op: "test" }]) {
    await expect(codeTurn(propose([tool]), null, "check", f.root, capabilities, options, new AbortController().signal,
      f.request, () => {}, () => {})).rejects.toThrow();
  }
  expect(f.requests).toEqual([]);
});
const allow = { outcome: { outcome: "selected", optionId: "allow" } };
function propose(actions: object[]) {
  return {
    async turn(_binding: unknown, question: string, _signal: AbortSignal, write: (s: string) => void) {
      const { key } = JSON.parse(question.slice(question.indexOf("{")));
      const action = actions.shift();
      write(action ? JSON.stringify({ key, ...action }) : "done");
      return { chat: "c_safe", digest: "b".repeat(64) };
    },
  };
}

test("out-of-root paths, hidden data, links and overwriting an existing file are blocked before dispatch", async () => {
  const f = fixture();
  const file = join(f.root, "unique.js");
  symlinkSync(file, join(f.root, "symlink.js"));
  linkSync(file, join(f.root, "hardlink.js"));
  writeFileSync(join(f.root, ".env"), "private");
  for (const path of ["../secret", ".env", "/etc/hosts", "symlink.js", "hardlink.js", "nested/../unique.js"]) {
    await expect(codeTurn(propose([{ op: "read", path }]), null, "inspect", f.root, capabilities, {},
      new AbortController().signal, f.request, () => {}, () => {})).rejects.toThrow();
  }
  await expect(codeTurn(propose([{ op: "create", path: "check.js", new: "wrong" }]), null, "edit", f.root,
    capabilities, {}, new AbortController().signal, f.request, () => {}, () => {})).rejects.toThrow();
  expect(f.requests).toEqual([]);
});

test("a denied read is never sent; a concurrent edit is not overwritten", async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  await expect(codeTurn(f.app, null, "test", f.root, capabilities, {}, signal, async () => ({ outcome: { outcome: "cancelled" } }),
    () => {}, () => {})).rejects.toThrow("未授权");
  expect(f.calls).toHaveLength(1);
  const actions = [{ op: "read", path: "unique.js" }, { op: "edit", path: "unique.js", old: "values.filter(Boolean)", new: "values" }];
  await expect(codeTurn(propose(actions), null, "test", f.root, capabilities, {}, signal, async (method, p: any) => {
    if (p.toolCall?.kind === "edit") writeFileSync(join(f.root, "unique.js"), "concurrent change");
    return f.request(method, p);
  }, () => {}, () => {})).rejects.toThrow("未覆盖");
  expect(readFileSync(join(f.root, "unique.js"), "utf8")).toBe("concurrent change");
});

test("aborting a test releases the terminal; missing capability never starts one", async () => {
  const f = fixture();
  const cancel = new AbortController();
  const run = (terminal: boolean) => codeTurn(propose([{ op: "test" }]), null, "test", f.root,
    { ...capabilities, terminal }, { tests: ["node", "check.js"] }, cancel.signal, async (method, p) => {
      if (method === "terminal/create") cancel.abort();
      return f.request(method, p);
    }, () => {}, () => {});
  await expect(run(false)).rejects.toThrow();
  expect(f.requests).toEqual([]);
  await expect(run(true)).rejects.toThrow();
  expect(f.requests.map(([m]) => m)).toEqual(["session/request_permission", "terminal/create", "terminal/kill", "terminal/release"]);
});

for (const outcome of ["denied", "cancelled"]) {
  test(`a ${outcome} request can be resumed without reissuing it or exposing the tool payload`, async () => {
    const f = fixture();
    const history: { question: string; answer: string; complete: boolean }[] = [];
    const events: any[] = [];
    const backend = {
      load: async () => history,
      async turn(binding: unknown, question: string, _signal: AbortSignal, emit: (s: string) => void) {
        const { key } = JSON.parse(question.slice(question.indexOf("{")));
        const answer = !history.length ? JSON.stringify({ key, op: "read", path: "unique.js" }) : "continued";
        if (history.length) expect(binding).toMatchObject({ chat: "chat_one" });
        history.push({ question, answer, complete: true });
        emit(answer);
        return { chat: "chat_one", digest: "a".repeat(64) };
      },
    };
    const make = () => acp(backend, (e) => events.push(e), f.root, { plan: true });
    let agent = make();
    const send = (id: number | undefined, method: string, params: object) => agent.line(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    await send(1, "initialize", { protocolVersion: 1, clientCapabilities: capabilities });
    await send(2, "session/new", { cwd: f.root });
    const sessionId = events.at(-1).result.sessionId;
    const first = send(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "inspect" }] });
    await Bun.sleep(1);
    const id = events.find((e) => e.method === "session/request_permission").id;
    if (outcome === "cancelled") await send(undefined, "session/cancel", { sessionId });
    else await agent.line(JSON.stringify({ jsonrpc: "2.0", id, result: { outcome: { outcome: "selected", optionId: "deny" } } }));
    await first;
    if (outcome === "denied") expect(events.at(-1).error.message).toContain("未授权");
    else expect(events.at(-1).result.stopReason).toBe("cancelled");
    agent.close();
    agent = make();
    await send(4, "initialize", { protocolVersion: 1, clientCapabilities: capabilities });
    await send(5, "session/load", { sessionId, cwd: f.root });
    expect(events.at(-1).result?.modes.currentModeId).toBe("plan");
    const replay = events.filter((e) => e.params?.update?.content?.text).map((e) => e.params.update.content.text);
    expect(replay[0]).toBe("inspect");
    expect(replay[1]).toContain("中断");
    expect(replay.join("")).not.toContain("unique.js");
    await send(6, "session/prompt", { sessionId, prompt: [{ type: "text", text: "no files" }] });
    expect(events.at(-1).result.stopReason).toBe("end_turn");
    expect(events.filter((e) => e.method === "session/request_permission")).toHaveLength(1);
    expect(events.some((e) => e.method?.startsWith("fs/"))).toBe(false);
    expect(history).toHaveLength(2);
  });
}

test("switching to plan revokes a pending write and cannot be undone by a late Allow", async () => {
  const f = fixture();
  const events: any[] = [];
  const agent = acp({ ...propose([{ op: "create", path: "new.js", new: "test" }]), load: async () => [] },
    (event) => events.push(event), f.root, {});
  const rpc = (id: number, method: string, params: object) => agent.line(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  await rpc(1, "initialize", { protocolVersion: 1, clientCapabilities: capabilities });
  await rpc(2, "session/new", { cwd: f.root });
  const sessionId = events.at(-1).result.sessionId;
  const turn = rpc(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "create" }] });
  await Bun.sleep(1);
  const id = events.find((e) => e.method === "session/request_permission").id;
  await rpc(4, "session/set_mode", { sessionId, modeId: "plan" });
  await agent.line(JSON.stringify({ jsonrpc: "2.0", id, result: allow }));
  await turn;
  expect(events.find((e) => e.id === 3).result.stopReason).toBe("cancelled");
  expect(events.filter((e) => e.method === "fs/write_text_file")).toEqual([]);
  expect(events.filter((e) => e.params?.update?.status === "failed")).toHaveLength(1);
});

test("ACP rejects unsolicited client methods, scopes permission to its session, and discards late approvals", async () => {
  const f = fixture();
  const sent: any[] = [];
  const agent = acp({ ...f.app, load: async () => [] }, (msg) => sent.push(msg), f.root, {});
  const send = (id: number | undefined, method: string, params: object) => agent.line(JSON.stringify({ jsonrpc: "2.0", method, id, params }));
  await send(1, "initialize", { protocolVersion: 1, clientCapabilities: capabilities });
  await send(2, "session/new", { cwd: f.root });
  const sessionId = sent.at(-1).result.sessionId;
  expect(sessionId.startsWith("code-")).toBe(true);
  await send(3, "terminal/create", { sessionId, command: "wrong" });
  expect(sent.at(-1).error.code).toBe(-32601);
  await send(4, "session/prompt", { sessionId, prompt: [] });
  expect(sent.at(-1).error.code).toBe(-32602);
  const turn = send(5, "session/prompt", { sessionId, prompt: [{ type: "text", text: "read" }] });
  await Bun.sleep(1);
  const pending = sent.find((s) => s.method === "session/request_permission");
  expect(pending.params.sessionId).toBe(sessionId);
  await send(undefined, "session/cancel", { sessionId });
  await turn;
  await agent.line(JSON.stringify({ jsonrpc: "2.0", id: pending.id, result: allow }));
  expect(sent.at(-1).result.stopReason).toBe("cancelled");
  expect(sent.some((e) => e.method?.startsWith("fs/"))).toBe(false);
});

test("text-only mode does not expose the host folder or interpret tool proposals", async () => {
  const forwarded: any[] = [], out: string[] = [];
  const app = { turn: async (_: any, text: string, _stop: any, emit: (s: string) => void) => {
    const payload = JSON.parse(text.slice(text.indexOf("{")));
    expect(payload.protocol).toContain("Text only");
    emit(JSON.stringify({ key: payload.key, op: "read", path: "file" }));
    return { chat: "solo", digest: "0123" };
  }};
  const settings = codingOptions(["--code", "--text-only", "--commands"])!;
  await codeTurn(app, null, "hello", "/missing", capabilities, settings, new AbortController().signal,
    async (method) => { forwarded.push(method); }, () => {}, s => out.push(s));
  expect(forwarded).toEqual([]);
  expect(out.join("")).toContain('"op":"read"');
});
