import { describe, expect, test } from "bun:test";
import type { KernelSessionContext } from "@baocode/kernel-sdk";
import { fixture, until } from "./harness.ts";

// What the CLI's commands ask of Codex, answered as 0.180 answers it.
const CODEX = `
  globalThis.config ??= {};
  const said = (id) => event("item/completed", { threadId, turnId, item: { type: "agentMessage", id, text: "Looks fine." } });
  const answers = {
    "account/rateLimits/read": () => ({ accountId:"test", rateLimitResetCredits:{availableCount:2}, rateLimits:{primary:{usedPercent:37,windowDurationMins:300}} }),
    "account/usage/read": () => ({ summary:{lifetimeTokens:30},dailyUsageBuckets:[{startDate:"2026-12-28",tokens:10},{startDate:"2026-12-29",tokens:20}] }),
    "account/rateLimitResetCredit/consume": () => ({outcome:"reset"}),
    "app/list": () => params.cursor ? {data:[{id:"b",name:"Beta",isAccessible:true,isEnabled:false}]} : {data:[{id:"a",name:"Alpha",isAccessible:true,isEnabled:true}],nextCursor:"page2"},
    "externalAgentConfig/detect": () => ({items:[{itemType:"SKILLS",description:"local test"}]}),
    "externalAgentConfig/import": () => ({importId:"one"}),
    "app/read": () => ({apps:[{name:"Alpha",toolSummaries:[{name:"check",isEnabled:true}]}]}),
    "plugin/search": () => ({data:[{plugin:{id:"demo@mine",installed:false}}]}),
    "plugin/install": () => ({appsNeedingAuth:[]}),
    "plugin/uninstall": () => ({}),
    "thread/turns/list": () => ({ data: n ? [{ id: "turn-" + n }] : [] }),
    "thread/sample": () => ({ text: params.expectedTurnId === "turn-" + n ? " You said hello. " : null }),
    "thread/backgroundTerminals/list": () => ({ data: globalThis.cleaned ? [] : [{ command: "npm run\\n  dev" }] }),
    "thread/backgroundTerminals/clean": () => { globalThis.cleaned = true; return {}; },
    "thread/name/set": () => ({}),
    "thread/approveGuardianDeniedAction": () => ({}),
    "hooks/list": () => ({ data: [{ cwd: params.cwds[0], warnings: [], errors: [{ message: "bad.json: no such file" }], hooks: [
      { key: "/u/hooks.json:stop:0:0", eventName: "stop", matcher: null, handlerType: "command", command: "say done", pluginId: null, enabled: true, isManaged: false, currentHash: "sha256:a/sha256:b", trustStatus: "untrusted" },
      { key: "org", eventName: "preToolUse", matcher: "Bash", handlerType: "command", command: "audit", pluginId: "p@m", enabled: true, isManaged: true, currentHash: "sha256:c", trustStatus: "managed" }] }] }),
    "plugin/list": () => ({ marketplaces: [{ plugins: [{ id: "demo@mine", name: "demo", installPolicy: "AVAILABLE", installed: false }, { id: "hello@mine", installed: true, enabled: config["plugins.\\"hello@mine\\".enabled"] ?? true, localVersion: "1.2.0", interface: { displayName: "Hello" } }] }] }),
    "config/read": () => {
      const state = config['hooks.state."/u/hooks.json:stop:0:0"'];
      const memories = Object.fromEntries(["use_memories", "generate_memories"].flatMap((key) => "memories." + key in config ? [[key, config["memories." + key]]] : []));
      return { config: { memories, features: { memories: config["features.memories"] }, hooks: state ? { state: { "/u/hooks.json:stop:0:0": state } } : null } };
    },
    "config/batchWrite": () => { for (const { keyPath, value } of params.edits) config[keyPath] = value; return { status: "ok" }; },
  }[method];
  if (answers) { ok(answers()); continue; }
  if (method === "review/start" || method === "thread/shellCommand") {
    const turnId = "side-" + id;
    ok(method === "review/start" ? { turn: { id: turnId } } : {});
    event("turn/started", { threadId, turn: { id: turnId } });
    if (method === "review/start") {
      event("item/completed", { threadId, turnId, item: { type: "exitedReviewMode", id: "r", review: "Looks fine." } });
      event("item/completed", { threadId, turnId, item: { type: "agentMessage", id: "m", text: "Looks fine." } });
    }
    event("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
    continue;
  }
  if (method === "turn/start" && /^Work/.test(params.input[0].text)) {
    start();
    const review = (reviewId, status, action) => {
      event("guardianWarning", { threadId, message: "Automatic approval review " + status + " (risk: low, authorization: low): Because." });
      event("item/autoApprovalReview/completed", { threadId, turnId, reviewId, targetItemId: "x", decisionSource: "agent", startedAtMs: 1, completedAtMs: 2,
        review: { status, riskLevel: "high", userAuthorization: "low", rationale: "Because." }, action });
    };
    review("ok", "approved", { type: "command", source: "unifiedExec", command: "ls", cwd: "/w" });
    review("no-1", "denied", { type: "command", source: "unifiedExec", command: "/bin/zsh -lc 'touch /etc/x'", cwd: "/w" });
    review("no-2", "denied", { type: "networkAccess", target: "https://example.org:443", host: "example.org", protocol: "socks5Tcp", port: 443 });
    event("guardianWarning", { threadId, message: "Automatic approval review rejected too many approval requests for this turn (3)." });
    finish();
    continue;
  }
`;

async function chat(options: Partial<KernelSessionContext> = {}) {
  const { create, emit, events, frames } = fixture(CODEX, { locale: "en" });
  const session = await create(options);
  const shown = () => events.flatMap((e) =>
    (e.type === "itemUpserted" && e.item.t === "notice") || (e.type === "itemCompleted" && e.item?.t === "text")
      ? [e.item.text] : []);
  let sent = 0;
  /** What the chat shows of what is typed. */
  const type = async (text: string) => {
    const before = shown().length;
    await session.send({ id: `u${++sent}`, text }, emit);
    return shown().slice(before);
  };
  const asked = (method: string) => frames(method).map(({ params: { threadId, ...rest } }) => rest);
  const toModel = () => asked("turn/start").map((params) => params.input[0].text);
  return { session, events, type, asked, toModel };
}

describe("the CLI's own commands", () => {
  test("are answered here, without the model", async () => {
    const { type, asked, toModel, events } = await chat();
    const ps = "1. `npm run dev`";
    const hooks = (first: string) => [
      `1. stop · \`say done\`${first}\n2. preToolUse (Bash) · \`audit\` · p · managed\n\n> bad.json: no such file\n\n\`/hooks trust | enable | disable <number>\``,
    ];
    const memories = (use: string, make: string) => [
      `- Uses memories: ${use}\n- Makes new ones: ${make}\n\n\`/memories use on | off\` · \`/memories generate on | off\``,
    ];
    const done = ["Done. New conversations go by it."];
    for (const [typed, shown] of [
      ["/recap", ["Nothing to recap yet."]],
      ["/ps", [ps]], ["/stop", ["Stopped 1 background terminal(s)."]], ["/clean", ["No background terminals."]],
      ["/rename", ["`/rename <name>`"]], ["/rename Two words", ["Renamed to Two words."]],
      ["/hooks", hooks(" · **not trusted, does not run**")], ["/hooks trust 1", done], ["/hooks", hooks("")],
      ["/hooks disable 1", done], ["/hooks trust 2", ["Your organization manages this one."]],
      ["/plugins", ["1. **Hello** 1.2.0\n\n`/plugins enable | disable <number>`"]], ["/plugins disable 1", done],
      ["/plugins", ["1. **Hello** 1.2.0 · off\n\n`/plugins enable | disable <number>`"]],
      ["/memories", memories("off", "off")], ["/memories use on", done], ["/memories", memories("on", "off")],
      ["/memories generate on", done], ["/memories use off", done], ["/memories", memories("off", "on")],
      ["/approve", ["The automatic review has turned nothing like that down."]],
      ["/theme", ["`/theme`: Only Codex's terminal has a use for it."]], ["/side", ["`/side`: It is `/btw` here."]],
    ] as const) expect([typed, await type(typed)]).toEqual([typed, [...shown]]);
    expect((await type("/status"))[0]).toMatch(/Model: `local`[\s\S]+Mode: agent · default · workspace-write[\s\S]+Conversation: `primary`/);
    expect(toModel()).toEqual([]);
    expect(asked("thread/name/set")).toEqual([{ name: "Two words" }]);
    expect(events.flatMap((e) => (e.type === "sessionRenamed" ? [e.title] : []))).toEqual(["Two words"]);
    expect(asked("config/batchWrite")[0]).toEqual({
      edits: [{ keyPath: 'hooks.state."/u/hooks.json:stop:0:0"', value: { trusted_hash: "sha256:a", trusted_content_hash: "sha256:b" }, mergeStrategy: "upsert" }],
      reloadUserConfig: true,
    });

    await type("Hello");
    expect(await type("/recap")).toEqual(["You said hello."]);
    // Not one of them: the model's.
    await type("/etc/hosts is wrong");
    expect(toModel()).toEqual(["Hello", "/etc/hosts is wrong"]);
  });

  test("a review looks at what it is told to, and is shown once", async () => {
    const { type, asked } = await chat();
    const target = async (typed: string) => {
      expect(await type(typed)).toEqual(["Looks fine."]);
      return asked("review/start").at(-1)!.target;
    };
    expect(await target("/review")).toEqual({ type: "uncommittedChanges" });
    expect(await target("/review --base main")).toEqual({ type: "baseBranch", branch: "main" });
    expect(await target("/review --commit=abc123")).toEqual({ type: "commit", sha: "abc123", title: null });
    expect(await target("/review the tests\nonly")).toEqual({ type: "custom", instructions: "the tests\nonly" });
  });

  test("/new names the conversation it starts", async () => {
    const { type, asked, events } = await chat();
    await type("Hello");
    for (const typed of ["/new Next one", "/clear"]) expect(await type(typed)).toEqual(["Started a new Codex conversation."]);
    await type("Again");
    expect(asked("thread/start")).toHaveLength(2);
    expect(events.flatMap((e) => (e.type === "sessionRenamed" ? [e.title] : []))).toEqual(["Next one"]);
  });
});

test("Codex's advice on where to keep hooks, said at every start, is left to /warnings", async () => {
  const { create, emit, events } = fixture(`
    if (method === "thread/resume" || method === "thread/start") {
      const warning = (message) => ({ method: "warning", params: { threadId, message } });
      const said = [{ id, result: { thread: { id: threadId } } }, warning("Heads up"),
        warning("loading hooks from both /h/hooks.json and /h/config.toml; prefer a single representation for this layer")];
      process.stdout.write(said.map((m) => JSON.stringify(m) + "\\n").join("")); continue;
    }
  `);
  const notices = () => events.flatMap((e) => (e.type === "itemUpserted" && e.item.t === "notice" ? [e.item.text] : []));
  for (const resume of [undefined, { id: "saved", title: "chat", cwd: "/tmp", updatedAt: 0 }]) {
    events.length = 0;
    const session = await create({ sessionId: "shared", resume });
    await session.send({ id: "a", text: "hello" }, emit);
    expect(notices()).toEqual(["Heads up"]);
    await session.send({ id: "b", text: "/warnings" }, emit);
    expect(notices().at(-1)).toContain("prefer a single representation");
  }
});

test("leaving a plan restores Ask mode instead of increasing permissions", async () => {
  const { type, asked } = await chat({ settings: { mode: "ask" } });
  for (const text of ["/plan", "/plan", "/plan off", "/plan off", "question"]) await type(text);
  expect(asked("turn/start")[0].sandboxPolicy.type).toBe("readOnly");
});

test("all terminal menu entries stay out of ordinary model prompts", async () => {
  const { type, toModel, events, session } = await chat();
  const commands = "permissions ide config keymap vim setup-default-sandbox agents subagents apps plugins hooks clear rename archive delete copy diff exit experimental approve memories skills import feedback logout mcp mention model presets fast daybreak voice plan goal ps stop fork app side raw resume new quit status usage debug-config statusline title theme pets tui export recap cd pwd worktree daemon warnings btw pet cwd ultrafast persistent rc clean skill approvals";
  for (const name of commands.split(" ")) {
    const typed = type("/" + name);
    if (name === "presets") {
      const card = () => events.flatMap((e) => (e.type === "interactionRequested" ? [e.request.id] : []))[0];
      await until(() => card() !== undefined);
      await session.answer!(card()!, { type: "question", picks: [], skipped: true });
    }
    await typed;
  }
  expect(toModel()).toEqual([]);
  await type("/plan Give me a plan");
  expect(toModel()).toEqual(["Give me a plan"]);
}, 15_000);

test("queued shell commands wait for a separate command turn", async () => {
  const t = fixture(CODEX + `
    if (method === "turn/start") {
      start(); setTimeout(() => finish(), 250); continue;
    }
  `);
  const session = await t.create();
  const first = session.send({ id: "first", text: "begin" }, t.emit);
  await until(() => t.frames("turn/start").length > 0);
  const wait = session.send({ id: "next", text: "!pwd", now: true }, t.emit);
  await Promise.all([first, wait]);
  expect(t.frames("turn/steer")).toHaveLength(0);
  expect(t.frames("thread/shellCommand").map((r) => r.params.command)).toEqual(["pwd"]);
});

test("usage, apps and plugin changes use native methods with an explicit confirmation", async () => {
  const { type, asked, toModel } = await chat();
  expect((await type("/usage"))[0]).toContain("37%");
  expect((await type("/usage weekly"))[0]).toContain("2026-12-28 · 30 tokens");
  await type("/usage reset confirm");
  expect(asked("account/rateLimitResetCredit/consume")).toHaveLength(0);
  await type("/usage reset");
  await type("/usage reset confirm");
  await type("/usage reset confirm");
  expect(asked("account/rateLimitResetCredit/consume")).toHaveLength(1);
  await type("/import confirm 1");
  expect(asked("externalAgentConfig/import")).toHaveLength(0);
  expect((await type("/import"))[0]).toContain("SKILLS");
  await type("/import confirm 1");
  await type("/import confirm 1");
  expect(asked("externalAgentConfig/import")).toEqual([{ migrationItems: [{ itemType: "SKILLS", description: "local test" }] }]);
  const apps = (await type("/apps"))[0];
  expect(apps).toContain("Alpha");
  expect(apps).toContain("Beta");
  expect((await type("/apps a"))[0]).toContain("check");
  expect((await type("/plugins search demo"))[0]).toContain("demo@mine");
  await type("/plugins install demo@mine");
  expect(asked("plugin/install")).toHaveLength(0);
  await type("/plugins install demo@mine confirm");
  expect(asked("plugin/install")[0]).toMatchObject({ pluginName: "demo" });
  await type("/plugins uninstall hello@mine confirm");
  expect(asked("plugin/uninstall")).toEqual([{ pluginId: "hello@mine" }]);
  expect(toModel()).toEqual([]);
});

test("MCP restart during a slash command preserves queued turns", async () => {
  const t = fixture(`
    if(method==="mcpServerStatus/list"){ok({data:[{name:"local",runtimeStatus:"connected",tools:{ping:{}}}]});continue;}
    if(method==="thread/goal/get"){ok({goal:null});continue;}
  `, { locale: "en" });
  const session = await t.create();
  await session.send({ id: "one", text: "hello" }, t.emit);
  await Promise.all([session.send({ id: "toggle", text: "/mcp disable local" }, t.emit), session.send({ id: "two", text: "again" }, t.emit)]);
  expect(t.events.filter(e => e.type === "turnEnded").map(e => [e.turnId, e.interrupted])).toEqual([
    ["one", false], ["toggle", false], ["two", false],
  ]);
  expect(t.frames("thread/resume")).toHaveLength(1);
  expect(t.frames("turn/start").map(m => m.params.input[0].text)).toEqual(["hello", "again"]);
});

test("voice needs consent, binds to one thread, checks audio and stops on release", async () => {
  const t = fixture(`
    if (method.startsWith("thread/realtime/")) {
      if (method.endsWith("/start")) {
        event("thread/realtime/started",{threadId:"different",version:"v2"});
        event("thread/realtime/started",{threadId,version:"v2"});
      }
      ok(); continue;
    }`);
  const streamed: Record<string, unknown>[] = [];
  const session = await t.create({ emitStream: (msg) => streamed.push(msg) });
  const control = (s: string, data: Record<string, unknown>) => session.rawControl!("voice/" + s, data);
  await expect(control("start", {})).rejects.toThrow("consent");
  expect(t.frames("thread/realtime/start")).toHaveLength(0);
  await control("start", { consent: true });
  const audio = { data: "AAAAAA==", sampleRate: 24000, numChannels: 1 };
  await expect(control("audio", { ...audio, threadId: "different" })).rejects.toThrow();
  await expect(control("audio", { ...audio, threadId: "primary", data: "?" })).rejects.toThrow();
  await control("audio", { ...audio, threadId: "primary" });
  expect(t.frames("thread/realtime/appendAudio")[0].params).toEqual({ threadId: "primary", audio });
  expect(streamed).toEqual([{ type: "codex_voice", threadId: "primary", event: "started", version: "v2" }]);
  await session.release!();
  expect(t.frames("thread/realtime/stop")).toHaveLength(1);
});

test("!command runs where the user alone writes, and is a message elsewhere", async () => {
  // Codex runs it outside the sandbox, without asking.
  const own = await chat();
  await own.type("! ls -la\nwhoami");
  await own.type("!!! urgent");
  await own.type("!");
  expect(own.asked("thread/shellCommand")).toEqual([{ command: "ls -la\nwhoami" }]);
  expect(own.toModel()).toEqual(["!!! urgent", "!"]);
  const brief = { ownPrompt: true, instructions: "A bot.", files: [], skills: [] };
  for (const more of [{ approvesAll: true }, { brief }] as unknown as Partial<KernelSessionContext>[]) {
    const { type, asked, toModel } = await chat(more);
    await type("!whoami");
    expect(asked("thread/shellCommand")).toEqual([]);
    expect(toModel().join()).toContain("!whoami");
  }
});

test("a bot or an ambiguous remote workspace cannot change personal settings or run a local shell", async () => {
  for (const ctx of [
    { workspace: { folders: [], approvesAll: true } },
    { mcpServers: [{ name: "remote", type: "http" as const, url: "http://127.0.0.1:1" }] },
  ]) {
    const { type, asked } = await chat(ctx);
    await type("!pwd");
    for (const command of ["/hooks trust 1", "/plugins disable 1", "/memories use on"]) {
      expect((await type(command))[0]).toContain("personal local chat");
    }
    expect(asked("thread/shellCommand")).toEqual([]);
    expect(asked("config/batchWrite")).toEqual([]);
  }
});

test("a command left running did not fail; one cut off with its turn did", async () => {
  const running = (processId: string | undefined, status: string) => `
    if (method === "turn/start") {
      start();
      event("item/started", { threadId, turnId, item: { type: "commandExecution", id: "c", command: "npm run dev", status: "inProgress", processId: ${JSON.stringify(processId)} } });
      finish(${JSON.stringify(status)});
      continue;
    }
    if (method === "thread/backgroundTerminals/list") { ok({ data: [] }); continue; }`;
  for (const [processId, end, shown] of [["7", "completed", "succeeded"], ["7", "interrupted", "failed"], [undefined, "completed", "failed"]] as const) {
    const { create, emit, events } = fixture(running(processId, end));
    const session = await create();
    await session.send({ id: "u1", text: "Start it" }, emit);
    const rows = events.flatMap((e) => (e.type === "itemUpserted" && e.item.t === "terminal" ? [e.item.status] : []));
    expect([processId, end, rows]).toEqual([processId, end, ["running", shown]]);
  }
});

test("what the automatic review turned down is told, and /approve lets it through", async () => {
  const { session, type, asked, toModel } = await chat();
  await session.select!("permission", "auto");
  // Nothing of what it allowed, and nothing twice.
  expect(await type("Work")).toEqual([
    "The automatic review did not allow `touch /etc/x`. Because.\n\nSend `/approve 1` to allow it.",
    "The automatic review did not allow `https://example.org:443`. Because.\n\nSend `/approve 2` to allow it.",
    "Automatic approval review rejected too many approval requests for this turn (3).",
  ]);
  for (const invalid of ["0", "-1", "1.0", "oops", "1 please"]) await type("/approve " + invalid);
  expect(asked("thread/approveGuardianDeniedAction")).toHaveLength(0);
  await type("/approve 1");
  await type("/approve 1");
  await type("/approve");
  await type("/approve");
  const event = { target_item_id: "x", decision_source: "agent", started_at_ms: 1, completed_at_ms: 2, status: "denied", risk_level: "high", user_authorization: "low", rationale: "Because.", turn_id: "turn-1" };
  expect(asked("thread/approveGuardianDeniedAction")).toEqual([
    { event: { ...event, id: "no-1", action: { type: "command", source: "unified_exec", command: "/bin/zsh -lc 'touch /etc/x'", cwd: "/w" } } },
    { event: { ...event, id: "no-2", action: { type: "network_access", target: "https://example.org:443", host: "example.org", protocol: "socks5_tcp", port: 443 } } },
  ]);
  // The model has to be told to try again.
  const again = "I approve what the automatic review did not allow. Do it now.";
  expect(toModel()).toEqual(["Work", again, again]);
  expect(await type("/approve 3")).toEqual(["The automatic review has turned nothing like that down."]);
  await type("/new");
  expect(await type("/approve")).toEqual(["The automatic review has turned nothing like that down."]);
});
