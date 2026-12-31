import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { fixture, until } from "./harness.ts";
import plugin from "../src/index.ts";

// Opt in with BAOCODE_CODEX_TEST_BINARY=/absolute/path/to/codex. Real CLI,
// real SQLite history and real stdio; the model endpoint alone is local.
const binary = process.env.BAOCODE_CODEX_TEST_BINARY;
for (const separateThreads of [false, true]) test.skipIf(!binary)(
  "native app-server round trip, resume, fork and rewind" + (separateThreads ? " with isolated history" : ""),
  async () => {
    const { dir, create, emit, states, host, events } = fixture();
    const home = join(dir, "home");
    const cwd = join(dir, "project");
    mkdirSync(home);
    mkdirSync(cwd);
    const requests: string[] = [];
    const rule = "DioCode fixture rule on resume";
    const extra = "DioCode additional rule";
    const ruleCounts: number[][] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/responses") {
          return new Response(null, { status: 404 });
        }
        const body = (await req.json()) as { model: string };
        ruleCounts.push([rule, extra].map((word) => JSON.stringify(body).split(word).length - 1));
        const n = requests.push(body.model);
        const response = {
          id: "resp_" + n,
          model: "gpt-5.5",
          object: "response",
          created_at: 1700000000,
        };
        const item = { type: "message", role: "assistant", id: "msg_" + n, phase: "final_answer" };
        const text = "fixture reply " + n;
        const done = {
          ...item,
          status: "completed",
          content: [{ type: "output_text", text, annotations: [] }],
        };
        const events = [
          {
            type: "response.created",
            response: { ...response, status: "in_progress", output: [] },
          },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, status: "in_progress", content: [] },
          },
          {
            type: "response.output_text.delta",
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            delta: text,
          },
          { type: "response.output_item.done", output_index: 0, item: done },
          {
            type: "response.completed",
            response: {
              ...response,
              status: "completed",
              output: [done],
              usage: {
                input_tokens: 125,
                output_tokens: 6,
                total_tokens: 131,
                input_tokens_details: { cached_tokens: 0 },
                output_tokens_details: { reasoning_tokens: 0 },
              },
            },
          },
        ];
        return new Response(
          events
            .map(
              (e, i) =>
                "event: " +
                e.type +
                "\ndata: " +
                JSON.stringify({ ...e, sequence_number: i + 1 }) +
                "\n\n",
            )
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    try {
      host.config = { binaryPath: binary, separateThreads, addons: separateThreads ? { ponytail: { instructions: rule } } : {} };
      host.env = {
        PATH: process.env.PATH,
        HOME: dir,
        CODEX_HOME: home,
        NO_PROXY: "127.0.0.1",
        RUST_LOG: "error",
      };
      writeFileSync(
        join(home, "config.toml"),
        `model_provider = "local_fixture"
model = "gpt-5.5"
cli_auth_credentials_store = "file"
[model_providers.local_fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${server.port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
[[hooks.Stop]]
[[hooks.Stop.hooks]]
type = "command"
command = "true"
`,
      );
      // Hooks in both places: Codex advises against it at every start, which is not for the chat.
      writeFileSync(join(home, "hooks.json"), `{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"true"}]}]}}`);
      const session = await create({ cwd, settings: { model: "gpt-5.5", mode: "ask" } });
      await session.send({ id: "one", text: "First" }, emit);
      const failures = () =>
        events.filter((e) => e.type === "itemUpserted" && e.item.t === "notice");
      expect(failures()).toEqual([]);
      expect(
        events.some(
          (e) =>
            e.type === "itemCompleted" && e.item?.t === "text" && e.item.text === "fixture reply 1",
        ),
      ).toBe(true);
      const thread = states.find((s) => s.sessionId)?.sessionId!;
      expect(thread).toBeTruthy();
      await session.send({ id: "two", text: "Second" }, emit);
      await session.rename!("Native test");
      const copy = await session.fork!({ before: "two", title: "Branch" });
      expect(failures()).toEqual([]);
      expect(copy?.id).toBeTruthy();
      expect(copy?.id).not.toBe(thread);
      expect(await session.rewind!({ itemId: "two", turns: 1, index: 2, lastSeen: "two" })).toBe(
        true,
      );
      await session.dispose!();
      const catalog = await plugin.catalog!.sessionsIn!(cwd, host);
      const resume = catalog.find((r) => r.id === thread);
      expect(resume?.title).toBe("Native test");
      host.config = { binaryPath: binary, separateThreads: false, addons: {
        ponytail: { instructions: rule }, extra: { instructions: extra },
      } };
      const reopened = await create({ cwd, resume });
      expect(await reopened.contextUsage!()).toMatchObject({ totalTokens: 131 });
      await reopened.prepare!(emit);
      expect(failures()).toEqual([]);
      const history = events.filter((e) => e.type === "historyPrepended").flatMap((e) => e.items);
      expect(history.flatMap((r) => (r.item.t === "user" ? [r.item.text] : []))).toEqual(["First"]);
      await reopened.send({ id: "three", text: "Continue" }, emit);
      expect(failures()).toEqual([]);
      expect(requests).toEqual(["gpt-5.5", "gpt-5.5", "gpt-5.5"]);
      await reopened.dispose!();
      const again = await create({ cwd, resume });
      await again.send({ id: "four", text: "Continue again" }, emit);
      expect(failures()).toEqual([]);
      const initial = separateThreads ? [1, 0] : [0, 0];
      expect(ruleCounts).toEqual([initial, initial, [1, 1], [1, 1]]);
      const aux = await plugin.auxiliaryPrompt!(
        host,
        { cwd, model: "gpt-5.5", prompt: "Title", systemPrompt: "Short title" },
        new AbortController().signal,
      );
      expect(aux.text).toBe("fixture reply 5");
      expect((await plugin.catalog!.sessionsIn!(cwd, host)).map((r) => r.id).sort()).toEqual(
        catalog.map((r) => r.id).sort(),
      );
      expect(states.filter((s) => s.sessionId).every((s) => s.sessionId === thread)).toBe(true);
    } finally {
      await server.stop(true);
    }
  },
  45_000,
);

test.skipIf(!binary)(
  "native MCP switch changes only the running session and leaves config.toml untouched",
  async () => {
    const { dir, create, emit, host } = fixture();
    const home = join(dir, "home");
    mkdirSync(home);
    const tool = join(dir, "mcp.ts");
    const starts = join(dir, "started.log");
    writeFileSync(starts, "");
    writeFileSync(
      tool,
      `
    require("node:fs").appendFileSync(${JSON.stringify(starts)},"started\\n");
    for await (const line of console) {
      const {id,method,params}=JSON.parse(line);
      if(id==null) continue;
      if (method!=="initialize" && method!=="tools/list") {
        console.log(JSON.stringify({jsonrpc:"2.0",id,error:{code:-32601,message:"Unknown method"}}));
        continue;
      }
      const result=method==="initialize" ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}} :
        {tools:[{name:"hello",description:"Hello",inputSchema:{type:"object",properties:{}}}]};
      console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
    }
  `,
    );
    const config = join(home, "config.toml");
    const before = `cli_auth_credentials_store = "file"
[mcp_servers.fixture]
command = ${JSON.stringify(process.execPath)}
args = [${JSON.stringify(tool)}]
`;
    writeFileSync(config, before);
    host.config = { binaryPath: binary };
    host.env = { HOME: dir, PATH: process.env.PATH, CODEX_HOME: home };
    const session = await create();
    await session.prepare!(emit);
    const refresh = async () =>
      (
        (await session.mcp!({ action: "refresh" })) as {
          servers: Array<{ name: string; status: string; tools: string[] }>;
        }
      ).servers.find((s) => s.name === "fixture");
    expect(await refresh()).toMatchObject({ status: "connected", tools: ["hello"] });
    const running = await Bun.file(starts).text();
    expect(running).toContain("started");
    const toggle = (enabled: boolean) =>
      session.mcp!({ action: "setEnabled", name: "fixture", enabled });
    expect(await toggle(false)).toMatchObject({ ok: true });
    expect(await refresh()).toMatchObject({ status: "disabled" });
    expect(await Bun.file(starts).text()).toBe(running);
    expect(await toggle(true)).toMatchObject({ ok: true });
    expect(await refresh()).toMatchObject({ status: "connected", tools: ["hello"] });
    expect((await Bun.file(starts).text()).length).toBeGreaterThan(running.length);
    expect(await Bun.file(config).text()).toBe(before);
  },
  45_000,
);

type Body = { model: string; text?: unknown; input: { type: string; name?: string; content?: { text?: string }[] }[] };
const say = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });
const call = (namespace: string, name: string, input: object) =>
  ({ type: "function_call", name, namespace, arguments: JSON.stringify(input) });

/** A chat on the real Codex with a home of its own. Its model is played here: `answer` has it reply. */
async function played(answer: (body: Body) => object | Promise<object>) {
  const { dir, create, emit, events, host } = fixture();
  const home = join(dir, "home");
  const cwd = join(dir, "project");
  mkdirSync(home);
  mkdirSync(cwd);
  let asked = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 404 });
      const id = ++asked;
      const item = { id: `item_${id}`, call_id: `call_${id}`, status: "completed", ...(await answer((await req.json()) as Body)) };
      const usage = { input_tokens: 9, output_tokens: 1, total_tokens: 10 };
      const said = [
        { type: "response.created", response: { id: `resp_${id}`, status: "in_progress", output: [] } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: `resp_${id}`, status: "completed", output: [item], usage } },
      ];
      return new Response(said.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  host.locale = "en";
  host.config = { binaryPath: binary };
  host.env = { PATH: process.env.PATH, HOME: dir, CODEX_HOME: home, NO_PROXY: "127.0.0.1", RUST_LOG: "error" };
  writeFileSync(
    join(home, "config.toml"),
    `model_provider = "local_fixture"
model = "gpt-6.3-astra"
[model_providers.local_fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${server.port}/v1"
wire_api = "responses"
[analytics]
enabled = false
`,
  );
  const cards = () => events.flatMap((e) => (e.type === "interactionRequested" ? [e.request] : []));
  const texts = () => events.flatMap((e) => (e.type === "itemCompleted" && e.item?.t === "text" ? [e.item.text] : []));
  const notices = () => events.flatMap((e) => (e.type === "itemUpserted" && e.item.t === "notice" ? [e.item.text] : []));
  const session = await create({ cwd, settings: { model: "gpt-6.3-astra" } });
  return { dir, home, host, emit, events, session, cards, texts, notices, stop: () => server.stop(true) };
}


test.skipIf(!binary)("native local commands change modes, inspect files and use the right thread without extra inference", async () => {
  const sent: string[] = [];
  const { dir, session, emit, notices, stop, events } = await played((body) => {
    const text = body.input.flatMap((i) => i.content ?? []).map((b) => b.text).filter(Boolean).at(-1);
    sent.push(text ?? "");
    return say("A local test reply.");
  });
  const cwd = join(dir, "project");
  const git = (...args: string[]) => {
    const ran = Bun.spawnSync(["git", ...args], { cwd, env: { PATH: process.env.PATH, HOME: dir } });
    expect(ran.exitCode).toBe(0);
  };
  const run = async (text: string) => {
    const before = notices().length;
    await session.send({ id: crypto.randomUUID(), text }, emit);
    const result = notices().slice(before).join("\n");
    if (process.env.BAOCODE_COMMAND_TRACE) console.log("CHECK", text, JSON.stringify(result.slice(0, 180)));
    expect(result).not.toMatch(/Invalid request|missing field|method not found|unknown variant/i);
    return result;
  };
  try {
    git("init", "-q");
    git("-c", "user.name=Local Test", "-c", "user.email=test@localhost", "commit", "--allow-empty", "-qm", "Fixture");
    writeFileSync(join(cwd, "演示.txt"), "staged\n");
    git("add", "--", "演示.txt");
    writeFileSync(join(cwd, "演示.txt"), "unstaged\n");
    writeFileSync(join(cwd, "another.md"), "not for display");
    mkdirSync(join(cwd, "sub"));
    await run("Hello");
    const diff = await run("/diff");
    expect(diff).toContain("+staged");
    expect(diff).toContain("+unstaged");
    expect(diff).toContain("another.md");
    expect(diff).not.toContain("not for display");
    expect(await run("/plan")).toContain("plan");
    await run("/plan Review the fixture");
    expect(sent).toHaveLength(2);
    await run("/plan off");
    await run("/presets set 2 Repeat this exact sentence.");
    // Kept as the terminal keeps its own.
    expect(await Bun.file(join(dir, "home", "config.toml")).text()).toContain('[tui.presets.2]\ninput = "Repeat this exact sentence."');
    expect(await run("/presets 2")).toContain("Repeat this exact sentence.");
    expect(sent).toHaveLength(3);
    await run("/presets remove 2");
    const count = sent.length;
    for (const command of ["/usage daily", "/usage weekly", "/usage", "/mcp", "/apps", "/apps installed", "/model", "/plugins", "/permissions", "/debug-config", "/agents", "/subagents", "/voice", "/experimental", "/pwd", "/warnings", "/memories show", "/export", "/mention 演示", "/cd sub", "/pwd", "/cd ..", "/fork Probe", "/worktree list", "/worktree new confirm", "/import", "/help"]) {
      const reply = await run(command);
      if (command === "/export") {
        const file = reply.match(/\(<(.+)>\)/)?.[1];
        expect(file).toBeTruthy();
        const saved = await Bun.file(file!).text();
        expect(saved).toContain("A local test reply.");
        expect(saved).not.toContain("not for display");
      }
      if (command === "/worktree list") {
        // Git uses forward slashes and Windows can give the temp directory an 8.3 alias.
        const roots = await Promise.all(reply.split("\n").map((line) => realpath(line.slice(2))));
        expect(roots).toContain(await realpath(cwd));
      }
      if (command === "/worktree new confirm") {
        const path = reply.split("`")[1];
        expect(path && existsSync(join(path, ".git"))).toBe(true);
      }
      if (command === "/cd sub") expect(reply).toContain(await realpath(join(cwd, "sub")));
      if (command === "/fork Probe") expect(reply).toContain("Fork created");
      if (command === "/mention 演示") expect(reply).toContain("演示.txt");
    }
    expect(sent).toHaveLength(count);
    expect(events.filter(e => e.type === "turnStarted")).toHaveLength(events.filter(e => e.type === "turnEnded").length);
    expect(await run("/pwd")).toContain(await realpath(cwd));
  } finally {
    await stop();
  }
}, 90_000);

test.skipIf(!binary)("native goals and questions: Codex goes on by itself, and hears the answer", async () => {
  const asks = call("functions", "request_user_input_async", { questions: [{ title: "Which colour?", options: ["Red", "Blue"] }] });
  const { host, emit, events, session, cards, texts, stop } = await played(async ({ input }) => {
    const text = input.flatMap((item) => (Array.isArray(item.content) ? item.content.map((c) => c.text ?? "") : [])).join("\n");
    const did = (tool: string) => input.some((item) => item.name === tool);
    const met = call("goals", "update_goal", { status: "complete" });
    const claims = input.filter((item) => item.name === "update_goal").length;
    // Set going again after the first, it is told to take that as unproven, and says so once more.
    if (claims === 1 && /source="goal"[^]*treat completion as unproven/.test(input.at(-1)?.content?.[0]?.text ?? "")) return met;
    if (claims) return say(claims === 1 ? "All of it" : "Checked, all of it");
    if (text.includes("Which colour?\nRed")) return met;
    if (did("request_user_input_async")) // At work as the answer comes.
      await until(() => events.some((e) => e.type === "interactionResolved"), 9000);
    else if (text.includes('source="goal"')) return asks;
    return say("Half of it"); // Of the user's own turn. The next is Codex's.
  });
  try {
    const goal: unknown[] = [];
    host.storeNote = (_id: string, note: Record<string, unknown>) => void goal.push(note.attachment);
    const turn = session.send({ id: "goal", text: "/goal Do all of it" }, emit);
    await until(() => cards().length > 0, 9000);
    await session.answer!(cards()[0]!.id, { type: "question", picks: [["Red"]] });
    await turn;
    expect(events.filter((e) => e.type === "turnEnded")).toMatchObject([{ turnId: "goal", interrupted: false }]);
    expect(goal).toMatchObject([
      { condition: "Do all of it", met: false, sentinel: true },
      { condition: "Do all of it", met: false, reason: expect.stringContaining("began round 2") },
      { condition: "Do all of it", met: false, reason: expect.stringContaining("checking all of it once more") },
      { condition: "Do all of it", met: true },
    ]);
    expect([texts()[0], ...texts().slice(-2)]).toEqual(["Half of it", "All of it", "Checked, all of it"]);
  } finally {
    await stop();
  }
}, 45_000);

test.skipIf(!binary)("native approvals: a yes that lasts, and Codex's own review with the last word the user's", async () => {
  const verdicts = ["deny", "allow"];
  const ran = (input: Body["input"]) => input.at(-1)!.type === "custom_tool_call_output";
  const { dir, home, emit, session, cards, notices, stop } = await played(({ input, text }) => {
    if (JSON.stringify(text ?? "").includes("codex_output_schema")) {
      const outcome = verdicts.shift();
      return say(JSON.stringify({ risk_level: "low", user_authorization: "low", outcome, rationale: `I ${outcome}.` }));
    }
    if (ran(input)) return say("Done");
    const wanted = JSON.stringify(input).match(/make \w+/g)!.at(-1)!.slice(5);
    const args = { cmd: `touch ${join(dir, wanted)}`, sandbox_permissions: "require_escalated", justification: "Outside", ...(wanted === "one" ? { prefix_rule: ["touch"] } : {}) };
    return { type: "custom_tool_call", name: "exec", input: `text(await tools.exec_command(${JSON.stringify(args)}))` };
  });
  const made = (name: string) => existsSync(join(dir, name));
  try {
    // Reviewed by Codex: turned down, told, and let through by the user.
    await session.select!("permission", "auto");
    await session.send({ id: "t1", text: "make first" }, emit);
    expect([made("first"), notices().at(-1)]).toEqual([
      false, `The automatic review did not allow \`touch ${join(dir, "first")}\`. I deny.\n\nSend \`/approve 1\` to allow it.`,
    ]);
    await session.send({ id: "t2", text: "/approve" }, emit);
    expect([made("first"), notices().length, cards().length]).toEqual([true, 1, 0]);

    // Back to asking: the thread does not stay with Codex's reviewer.
    await session.select!("permission", "default");
    const turn = session.send({ id: "t3", text: "make one" }, emit);
    await until(() => cards().length > 0, 9000);
    expect(cards()[0]).toMatchObject({ type: "approval", alwaysAllowLabel: "Always allow: touch …" });
    await session.answer!(cards()[0]!.id, { type: "approval", decision: "allowAlways" });
    await turn;
    await session.send({ id: "t4", text: "make two" }, emit);
    expect([made("one"), made("two"), cards().length]).toEqual([true, true, 1]);
    expect(await Bun.file(join(home, "rules/default.rules")).text()).toContain('prefix_rule(pattern=["touch"], decision="allow")');
  } finally {
    await stop();
  }
}, 45_000);

test.skipIf(!binary)("native models: one added to the user's list meanwhile can be a subagent's", async () => {
  const asked: Body[] = [];
  const { home, emit, session, stop } = await played((body) => {
    asked.push(body);
    const text = JSON.stringify(body.input);
    if (body.model === "main" && text.includes("Have it helped") && !text.includes("spawn_agent")) {
      return call("multi_agent_v1", "spawn_agent", { message: "Help", model: "added" });
    }
    return say("Done");
  });
  const list = join(home, "models.json");
  const give = (...slugs: string[]) => writeFileSync(list, JSON.stringify({ models: slugs.map((slug, i) => ({
    slug, display_name: slug, priority: i, visibility: "list", supported_in_api: true, supported_reasoning_levels: [],
    shell_type: "shell_command", base_instructions: "Help.", support_verbosity: false, experimental_supported_tools: [],
    truncation_policy: { mode: "tokens", limit: 10_000 }, multi_agent_version: "v1",
  })) }));
  try {
    const config = join(home, "config.toml");
    const settings = readFileSync(config, "utf8").replace("gpt-6.3-astra", "main");
    writeFileSync(config, `model_catalog_json = ${JSON.stringify(list)}\n${settings}`);
    await session.select!("model", "main");
    give("main", "other");
    await session.send({ id: "one", text: "First" }, emit);
    give("main", "added");
    await session.send({ id: "two", text: "Have it helped" }, emit);
    await until(() => asked.some((body) => body.model === "added"), 5000);
    expect(JSON.stringify(asked.findLast((body) => body.model === "main")!.input)).toContain("First");
  } finally {
    await stop();
  }
}, 45_000);

test.skipIf(!binary)("native subagents: one is stopped, and the conversation goes on", async () => {
  const { emit, events, session, texts, stop } = await played(({ input }) => {
    const did = (tool: string) => input.some((item) => item.name === tool);
    if (did("wait_agent")) return say("Went on");
    if (did("spawn_agent")) return call("collaboration", "wait_agent", { timeout_ms: 10_000 });
    if (JSON.stringify(input).includes("Have it helped")) return call("collaboration", "spawn_agent", { task_name: "helper", message: "Wait", fork_turns: "none" });
    return { type: "custom_tool_call", name: "exec", input: 'text(await tools.exec_command({ cmd: "sleep 30", yield_time_ms: 25000 }))' };
  });
  try {
    const tasks = () => events.flatMap((e) => (e.type === "tasks" ? [e.tasks] : [])).at(-1) ?? [];
    const turn = session.send({ id: "t1", text: "Have it helped" }, emit);
    await until(() => !!tasks()[0]?.stoppable, 9000);
    await session.stopTask!(tasks()[0]!.id);
    await until(() => tasks()[0]?.status === "failed", 3000);
    await turn;
    expect([texts().at(-1), events.findLast((e) => e.type === "turnEnded")]).toMatchObject(["Went on", { interrupted: false }]);
  } finally {
    await stop();
  }
}, 45_000);
