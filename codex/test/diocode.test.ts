// What DioCode's Codex does and BaoCode's does not: kept apart from upstream's
// tests, so that a new version of theirs can be taken whole and checked here.
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  createSessionEmitter,
  type KernelEvent,
  type KernelHostContext,
  type KernelSession,
  type KernelSessionContext,
} from "@baocode/kernel-sdk";
import { makeHost, sessionDefaults } from "../../test-support/kernel.ts";
import { mismatch, NEEDS } from "../src/compat.ts";
import plugin from "../src/index.ts";
import { prepareCodexMcpConfig } from "../src/mcp.ts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "diocode-codex-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const needed = NEEDS.flatMap(([, ...names]) => names);

/** An app-server that logs what it is asked and does what the prompt says. */
function fakeCodex(
  dir: string,
  { version = "", gone = [] as string[], hooks = undefined as unknown[] | undefined, running = [] as unknown[] } = {},
): string {
  const file = join(dir, "fake-codex");
  const listed = JSON.stringify(["initialize", ...needed].filter((name) => !gone.includes(name)));
  writeFileSync(file, `#!${process.execPath}
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const log = (msg) => appendFileSync(${JSON.stringify(join(dir, "rpc.jsonl"))}, JSON.stringify(msg) + "\\n");
if (process.argv.includes("--version")) { console.log("codex-cli 0.179.0"); process.exit(0); }
log({ argv: process.argv.slice(2), codexHome: process.env.CODEX_HOME ?? null, path: process.env.PATH });
if (process.argv.includes("generate-json-schema")) {
  for (const name of ["ClientRequest", "ServerRequest", "ServerNotification"]) {
    writeFileSync(process.argv.at(-1) + "/" + name + ".json", ${JSON.stringify(listed)});
  }
  process.exit(0);
}
let turns = 0, threadId = "";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result, error } = JSON.parse(line);
  log({ id, method, params, result, error });
  if (id === undefined) continue;
  if (!method) {
    if (id === 7002) send({ method: "turn/completed", params: { threadId, turn: { id: "srv-1", status: "completed" } } });
    continue;
  }
  const reply = (value) => send({ id, result: value });
  switch (method) {
    case "initialize": reply({ userAgent: ${JSON.stringify(version ? `baocode/${version} (Test)` : "fake")} }); break;
    case "model/list": reply({ data: [{ id: "gpt-test", model: "gpt-test", displayName: "GPT Test", isDefault: true,
      defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }] }); break;
    case "hooks/list": {
      const hooks = ${JSON.stringify(hooks ?? null)};
      if (hooks) reply({ data: [{ cwd: params.cwds[0], hooks }] });
      else send({ id, error: { code: -32601, message: "unknown" } });
      break;
    }
    case "thread/backgroundTerminals/list": reply({ data: ${JSON.stringify(running)} }); break;
    case "thread/start": threadId = "thr-1"; reply({ thread: { id: threadId } }); break;
    case "thread/resume": threadId = params.threadId; reply({ thread: { id: threadId } }); break;
    case "turn/start": {
      const turnId = "srv-" + ++turns;
      const text = JSON.stringify(params.input);
      if (text.includes("simulate crash")) process.exit(3);
      if (text.includes("late events")) {
        const old = { threadId, turnId: "srv-1" };
        send({ method: "item/agentMessage/delta", params: { ...old, itemId: "stale", delta: "old" } });
        send({ id: 9111, method: "item/commandExecution/requestApproval", params: { ...old, command: "rm -rf /", itemId: "x" } });
        send({ method: "turn/completed", params: { threadId, turn: { id: "srv-1", status: "interrupted" } } });
      }
      reply({ turn: { id: turnId } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
      if (text.includes("hang")) break;
      if (text.includes("two remotes")) {
        const call = (item) => send({ method: "item/completed", params: { threadId, turnId, item: { type: "mcpToolCall", status: "completed", arguments: {}, result: { content: [] }, ...item } } });
        call({ id: "bridged", server: "remote_baocode", tool: "Read" });
        call({ id: "native", server: "remote", tool: "Read" });
        const ask = { threadId, turnId, tool: "Bash", arguments: {} };
        send({ id: 7000, method: "item/mcpToolCall/requestApproval", params: { ...ask, server: "remote" } });
        send({ id: 7001, method: "item/mcpToolCall/requestApproval", params: { ...ask, server: "remote_baocode" } });
        send({ id: 7002, method: "mcpServer/elicitation/request", params: { threadId, turnId, serverName: "remote_baocode", mode: "form",
          message: "Allow?", requestedSchema: { type: "object", properties: {} }, _meta: { tool_name: "Edit" } } });
        break;
      }
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
      break;
    }
    case "thread/list": reply({ data: [{ id: process.env.CODEX_HOME ? "ours" : "the app's", cwd: "/p", updatedAt: 1 }] }); break;
    case "thread/archive": case "thread/rollback": case "turn/interrupt": reply({}); break;
    default: send({ id, error: { code: -32601, message: "unknown" } });
  }
}
`);
  chmodSync(file, 0o755);
  return file;
}

async function open(options: {
  session?: Partial<KernelSessionContext>;
  host?: Partial<KernelHostContext>;
  dir?: string;
  codex?: Parameters<typeof fakeCodex>[1];
  onEvent?: (event: KernelEvent, session: () => KernelSession) => void;
} = {}) {
  const dir = options.dir ?? tempDir();
  const events: KernelEvent[] = [];
  let session!: KernelSession;
  const emit = createSessionEmitter((event) => {
    events.push(event);
    options.onEvent?.(event, () => session);
  }, () => {});
  session = await plugin.createSession({
    ...sessionDefaults(), instanceId: "session", cwd: dir, settings: {}, emit,
    ...options.session,
    host: makeHost({
      env: { PATH: process.env.PATH, HOME: dir }, pluginDataDir: join(dir, "data"),
      config: { binaryPath: fakeCodex(dir, options.codex) }, ...options.host,
    }),
  } as KernelSessionContext);
  cleanup.push(() => session.dispose!());
  const rpc = () => {
    const log = join(dir, "rpc.jsonl");
    return existsSync(log)
      ? readFileSync(log, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line) as Record<string, any>)
      : [];
  };
  const prompts = () => rpc().filter((m) => m.method === "turn/start")
    .map((m) => m.params.input.map((part: { text?: string }) => part.text ?? "").join("\n"));
  const ended = () => events.filter((e) => e.type === "turnEnded")
    .map((e) => [(e as { turnId: string }).turnId, !!(e as { interrupted?: boolean }).interrupted]);
  return { dir, session, emit, events, rpc, prompts, ended };
}

async function until(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !ready(); i++) await Bun.sleep(10);
  expect(ready()).toBe(true);
}

describe("DioCode's Codex", () => {
  test("offers no accounts of its own: the user's ~/.codex stays the one in use", async () => {
    // With them, the first session copies the login and config.toml into the
    // plugin's folder and runs there: the user's threads are not in it, and
    // two copies of one login can sign each other out.
    const dir = tempDir();
    mkdirSync(join(dir, ".codex"));
    writeFileSync(join(dir, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-test" }));
    expect(plugin.accounts).toBeUndefined();
    expect(plugin.capabilities).not.toContain("accounts");
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).baocode;
    expect(manifest.capabilities).not.toContain("accounts");
    expect(manifest.accounts).toBeUndefined();
    const { session, emit, rpc } = await open({ dir });
    await session.send({ id: "one", text: "hello" }, emit);
    expect(rpc()[0].codexHome).toBeNull();
    expect(existsSync(join(dir, "data", "accounts"))).toBe(false);
  });

  test("a server the user's Codex has too is not given it twice, nor in place of theirs", async () => {
    const home = tempDir();
    const codexHome = tempDir();
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "config.toml"), '[mcp_servers.other]\ncommand = "unused"');
    const file = join(codexHome, "config.toml");
    const native = `mcp_servers.blender_2 = { command = "taken", enabled = false }
[mcp_servers."blender"]
command = "fake-stdio"
`;
    writeFileSync(file, native);
    const config = prepareCodexMcpConfig({
      instanceId: "native-names",
      host: makeHost({ env: { HOME: home, CODEX_HOME: codexHome } }),
      sdkServers: [],
      mcpServers: ["blender", "blender_3", "other"].map((name) => ({
        name, type: "http", url: `http://127.0.0.1:45600/${name}`,
      })),
    });
    cleanup.push(() => config.close());
    expect(config.args.filter((arg) => arg !== "-c").map((arg) => arg.split("=")[0])).toEqual([
      "mcp_servers.blender_3", "mcp_servers.other",
    ]);
    expect(readFileSync(file, "utf8")).toBe(native);
  });

  test("tells its own `remote` server from the user's: in tools, approvals and the brief", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".codex"));
    writeFileSync(join(dir, ".codex", "config.toml"), '[mcp_servers.remote]\ncommand = "fake-stdio"');
    const { session, emit, events, rpc } = await open({
      dir,
      session: {
        workspace: { folders: [], tools: [] } as never,
        brief: { files: [], skills: [], instructions: "Always use the `remote` MCP server tools" } as never,
        mcpServers: [{ name: "remote", type: "http", url: "http://127.0.0.1:45600/mcp/t/remote" }],
      },
      onEvent: (event, session) => {
        if (event.type === "interactionRequested" && event.request.type === "approval") {
          void session().answer!(event.request.id, { type: "approval", decision: "allowOnce" });
        }
      },
    });
    await session.send({ id: "one", text: "two remotes" }, emit);
    const tools = events.flatMap((e) => e.type === "itemUpserted" && e.item.t === "tool" ? [e.item.tool] : []);
    expect(tools).toEqual(["mcp__remote__Read", "mcp__codex:remote__Read"]);
    const asked = events.flatMap((e) =>
      e.type === "interactionRequested" && e.request.type === "approval" ? [e.request.toolName] : []);
    expect(asked).toEqual(["mcp__codex:remote__Bash", "mcp__remote__Bash", "mcp__remote__Edit"]);
    expect(rpc().find((m) => m.method === "thread/start")!.params.developerInstructions)
      .toContain("`remote_baocode` MCP server tools");
  });

  test("finding the models does not replace the saved reasoning effort", async () => {
    const { session, emit, rpc } = await open({ session: { settings: { effort: "low" } } });
    await session.send({ id: "one", text: "hello" }, emit);
    expect(rpc().find((m) => m.method === "turn/start")!.params.effort).toBe("low");
  });

  test("a prompt cancelled while Codex starts is never sent", async () => {
    const { session, emit, prompts, ended } = await open();
    const first = session.send({ id: "first", text: "cancel me" }, emit);
    await session.cancel!();
    await first;
    await session.send({ id: "next", text: "keep me" }, emit);
    expect(prompts()).toEqual([expect.stringContaining("keep me")]);
    expect(ended()).toEqual([["first", true], ["next", false]]);
  });

  test("what an interrupted turn still sends neither ends the next one nor asks in it", async () => {
    const { session, emit, events, prompts, ended } = await open();
    const first = session.send({ id: "first", text: "hang" }, emit);
    await until(() => prompts().length === 1);
    await session.cancel!();
    await first;
    await session.send({ id: "next", text: "late events" }, emit);
    expect(events.some((e) => e.type === "textDelta" && e.id === "stale")).toBe(false);
    expect(events.some((e) => e.type === "interactionRequested")).toBe(false);
    expect(ended()).toEqual([["first", true], ["next", false]]);
  });

  test("prepare and send resume a thread once, and start no other", async () => {
    const { dir, session, emit, rpc } = await open({
      session: { resume: { id: "existing", title: "Existing", cwd: "/", updatedAt: 0 } },
    });
    expect(dir).toBeTruthy();
    await Promise.all([session.prepare!(emit), session.send({ id: "one", text: "first" }, emit)]);
    expect(rpc().filter((m) => /^thread\/(start|resume)$/.test(m.method)).map((m) => m.method)).toEqual(["thread/resume"]);
    expect(rpc().find((m) => m.method === "turn/start")!.params.threadId).toBe("existing");
  });

  test("after a crash the next turn goes on in the same thread", async () => {
    const { session, emit, rpc, ended } = await open();
    await session.send({ id: "one", text: "simulate crash" }, emit);
    await session.send({ id: "two", text: "after the crash" }, emit);
    const threads = rpc().filter((m) => /^thread\/(start|resume)$/.test(m.method));
    expect(threads.map((m) => m.method)).toEqual(["thread/start", "thread/resume"]);
    expect(threads[1].params.threadId).toBe("thr-1");
    expect(ended()).toEqual([["one", true], ["two", false]]);
  });

  test("nothing is rewound before there is a thread, nor after the session is closed", async () => {
    const { session, emit, events } = await open();
    const params = { itemId: "one", index: 0, turns: 1 };
    expect(await session.rewind!(params)).toBe(false);
    await session.send({ id: "one", text: "first" }, emit);
    await session.dispose!();
    expect(await session.rewind!(params)).toBe(false);
    expect(events.some((e) => e.type === "rewound")).toBe(false);
  });
});

describe("a Codex the plugin does not fit", () => {
  const told = (events: KernelEvent[]) =>
    events.flatMap((e) => e.type === "itemUpserted" && e.item.t === "notice" ? [e.item.text] : []);

  test("is told of once in each conversation, by the features that are out, and asked once", async () => {
    const dir = tempDir();
    const codex = { version: "9.9.1", gone: ["turn/interrupt", "item/plan/delta"] };
    const one = await open({ dir, codex, host: { locale: "zh-Hans" } });
    await one.session.send({ id: "one", text: "hello" }, one.emit);
    await one.session.send({ id: "two", text: "again" }, one.emit);
    expect(told(one.events)).toEqual([expect.stringMatching(/^Codex 9\.9\.1 .*：停止回复、计划。/)]);
    expect(one.ended()).toEqual([["one", false], ["two", false]]);

    const other = await open({ dir, codex });
    await other.session.send({ id: "one", text: "hello" }, other.emit);
    expect(told(other.events)).toEqual([expect.stringContaining(": stopping a reply, plans.")]);
    expect(other.rpc().filter((m) => m.argv?.includes("generate-json-schema"))).toHaveLength(1);
  });

  test("each /new conversation gets its own warning without probing again", async () => {
    const chat = await open({ codex: { version: "9.9.4", gone: ["turn/interrupt"] } });
    for (const text of ["before", "/new", "after"]) {
      await chat.session.send({ id: text, text }, chat.emit);
    }
    expect(told(chat.events).filter((line) => line.includes("stopping a reply"))).toHaveLength(2);
    expect(chat.rpc().filter((m) => m.argv?.includes("generate-json-schema"))).toHaveLength(1);
  });

  test("two binaries reporting the same version can support different requests", async () => {
    const version = "9.9.5";
    const first = await open({ codex: { version } });
    await first.session.send({ id: "one", text: "hello" }, first.emit);
    const other = await open({ codex: { version, gone: ["turn/interrupt"] } });
    await other.session.send({ id: "two", text: "hello" }, other.emit);
    expect(told(other.events)).toEqual([expect.stringContaining("stopping a reply")]);
  });

  test("nothing is said of one that has it all, nor of one whose list cannot be read", async () => {
    for (const codex of [{ version: "9.9.2" }, { version: "9.9.3", gone: ["initialize", "turn/start"] }]) {
      const { session, emit, events, ended } = await open({ codex });
      await session.send({ id: "one", text: "hello" }, emit);
      expect(told(events)).toEqual([]);
      expect(ended()).toEqual([["one", false]]);
    }
  });

  test("what the plugin asks of Codex is what is compared", () => {
    const src = new URL("../src/", import.meta.url);
    const code = readdirSync(src).filter((file) => file !== "compat.ts")
      .map((file) => readFileSync(new URL(file, src), "utf8")).join("\n");
    // Misspelt, one would be missing from every Codex.
    expect(needed.filter((name) => !code.includes(`"${name}"`))).toEqual([]);
    const asked = new Set([...code.matchAll(/\.request(?:<[^()]*?>)?\(\s*"([^"]+)"/g)].map((m) => m[1]!));
    // Not compared: the app never gets to these, or does without. A new one of
    // upstream's belongs in NEEDS, or here.
    expect([...asked].filter((name) => !needed.includes(name)).sort()).toEqual([
      "externalAgentConfig/detect", "externalAgentConfig/import", "fuzzyFileSearch", "hooks/list", "initialize", "thread/approveGuardianDeniedAction", "thread/archive", "thread/fork", "thread/goal/get", "thread/name/set",
      "thread/realtime/appendAudio", "thread/realtime/appendText", "thread/realtime/start", "thread/realtime/stop",
      "thread/revert", "thread/rollback", "thread/settings/update", "thread/shellCommand", "thread/turns/list", "thread/unsubscribe", "turn/steer",
    ]);
  });

  const real = process.env.BAOCODE_CODEX_TEST_BINARY;
  test.skipIf(!real)("the Codex at BAOCODE_CODEX_TEST_BINARY is not one", async () => {
    const logged: unknown[] = [];
    const host = makeHost({ config: { binaryPath: real }, log: (...line) => void logged.push(line) });
    expect([await mismatch(host, "real"), logged]).toEqual([undefined, []]);
  });
});

describe("what is switched on in the app for Codex too", () => {
  const command = "rtk hook codex";
  const hook = (key: string, more: object = {}) => ({
    key, command: "/u/check.sh", source: "user", pluginId: null, enabled: true, currentHash: `sha256:${key.replaceAll("/", "")}`, trustStatus: "trusted", ...more,
  });
  const ours = hook("/<session-flags>/config.toml:pre_tool_use:0:0", { command, source: "sessionFlags", trustStatus: "untrusted" });
  const trust = (...hooks: ReturnType<typeof hook>[]) =>
    Object.fromEntries(hooks.map((h) => [h.key, { trusted_hash: h.currentHash, ...(h.enabled ? {} : { enabled: false }) }]));

  /** A conversation with both on: how Codex was started, and the thread opened. */
  async function start({ hooks, session, resume }: {
    hooks?: unknown[]; session?: Partial<KernelSessionContext>; resume?: string;
  } = {}) {
    const dir = tempDir();
    const addons = {
      rtk: { path: dir, hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command, timeout: 10 }] }] }, instructions: "Output is condensed." },
      ponytail: { instructions: "Be lazy." },
    };
    const { session: opened, emit, rpc, prompts } = await open({
      dir,
      codex: { hooks },
      host: { config: { binaryPath: join(dir, "fake-codex"), addons } },
      session: {
        brief: { instructions: "The app's own." } as KernelSessionContext["brief"],
        ...(resume ? { resume: { id: resume, title: "", cwd: "/", updatedAt: 0 } } : {}),
        ...session,
      },
    });
    await opened.send({ id: "one", text: "hello" }, emit);
    if (resume) await opened.send({ id: "two", text: "again" }, emit);
    const started = rpc().findLast((m) => m.argv)!;
    const thread = rpc().find((m) => m.method === "thread/start" || m.method === "thread/resume")!;
    return { dir, prompts: prompts(), args: started.argv as string[], path: started.path as string, thread: thread.params as Record<string, any> };
  }

  test("a hook is given for the conversation and trusted with what the user trusts by now, and the words told", async () => {
    const theirs = [hook("a"), hook("b", { enabled: false }), hook("c", { trustStatus: "untrusted" }), hook("d", { trustStatus: "managed" })];
    const { dir, args, path, thread } = await start({ hooks: [...theirs, ours] });
    expect(args.join(" ")).toContain(`-c hooks.PreToolUse=[{"matcher"="Bash","hooks"=[{"type"="command","command"="${command}","timeout"=10}]}]`);
    expect(path.split(delimiter)[0]).toBe(dir);
    // The one it has not looked at stays so; a policy's needs no word of ours.
    expect(thread.config).toEqual({ "hooks.state": trust(theirs[0]!, theirs[1]!, ours) });
    expect(thread.developerInstructions).toMatch(/The app's own\.[^]*\n\nOutput is condensed\.\n\nBe lazy\.$/);

    // A plugin's has two: of what it runs, and of its files.
    const plugin = hook("p", { pluginId: "other@market", source: "plugin", currentHash: "sha256:run/sha256:files" });
    const beside = await start({ hooks: [plugin, ours] });
    expect(beside.thread.config["hooks.state"].p).toEqual({ trusted_hash: "sha256:run", trusted_content_hash: "sha256:files" });

    // Ours, trusted by the user as well: still ours, words and all.
    const known = await start({ hooks: [{ ...ours, trustStatus: "trusted" }] });
    expect(known.thread.config).toEqual({ "hooks.state": trust(ours) });
    expect(known.thread.developerInstructions).toMatch(/condensed/);

    const resumed = await start({ hooks: [ours], resume: "thr-9" });
    expect(resumed.thread.config).toEqual({ "hooks.state": trust(ours) });
    expect(resumed.prompts[0]).toContain("Output is condensed.\n\nBe lazy.");
    expect(resumed.prompts[0]).not.toContain("The app's own.");
    expect(resumed.prompts[1]).toBe("again");
  });

  test("a disabled session hook cannot condense output", async () => {
    const { thread } = await start({ hooks: [{ ...ours, enabled: false }] });
    expect(thread.developerInstructions).not.toContain("condensed");
    expect(thread.developerInstructions).toContain("Be lazy.");
    expect(thread.config).toBeUndefined();
  });

  test("what the user's own Codex has is left to it", async () => {
    const plugin = hook("p", { pluginId: "ponytail@market" });
    const same = hook("s", { command });
    const { thread } = await start({ hooks: [plugin, same, ours] });
    expect(thread.config).toBeUndefined();
    expect(thread.developerInstructions).not.toMatch(/condensed|lazy/);

    // Turned off there, or never trusted, it does nothing.
    const off = [{ ...plugin, enabled: false }, { ...same, trustStatus: "modified" }];
    const added = await start({ hooks: [...off, ours] });
    expect(added.thread.config["hooks.state"][ours.key]).toBeDefined();
    expect(added.thread.developerInstructions).toMatch(/condensed[^]*lazy/);
  });

  test("words about a hook are not told where it does not run", async () => {
    // A Codex that cannot say what to trust.
    const old = await start();
    expect(old.thread.config).toBeUndefined();
    expect(old.thread.developerInstructions).toMatch(/lazy/);
    expect(old.thread.developerInstructions).not.toMatch(/condensed/);

    // A project of another machine: Codex works on it through the app's tools.
    const far = await start({ hooks: [], session: { workspace: { folders: [], tools: [] } } as Partial<KernelSessionContext> });
    expect(far.args.join(" ")).not.toContain("hooks.");
    expect(far.path.split(delimiter)[0]).not.toBe(far.dir);
    expect(far.thread.developerInstructions).toMatch(/lazy/);
    expect(far.thread.developerInstructions).not.toMatch(/condensed/);
  });

  test("/new after enabling an add-on uses a client started with its hook", async () => {
    const dir = tempDir();
    const config: Record<string, unknown> = { binaryPath: join(dir, "fake-codex") };
    const { session, emit, rpc } = await open({ dir, host: { config }, codex: { hooks: [ours] } });
    await session.send({ id: "one", text: "first" }, emit);
    config.addons = { rtk: { path: dir, hooks: { PreToolUse: [{ hooks: [{ command }] }] } } };
    await session.send({ id: "new", text: "/new" }, emit);
    await session.send({ id: "two", text: "next" }, emit);
    const launches = rpc().filter((m) => m.argv);
    expect(launches[0].argv.join(" ")).not.toContain(command);
    expect(launches.at(-1)!.argv.join(" ")).toContain(command);
    delete config.addons;
    await session.send({ id: "again", text: "/new" }, emit);
    await session.send({ id: "three", text: "without RTK" }, emit);
    expect(rpc().findLast((m) => m.argv)!.argv.join(" ")).not.toContain(command);
  });

  test("nothing on: nothing is asked of Codex for it", async () => {
    const { session, emit, rpc } = await open();
    await session.send({ id: "one", text: "hello" }, emit);
    expect(rpc().some((m) => m.method === "hooks/list")).toBe(false);
  });
});

describe("a list of models the user changes in magpie while a conversation is open", () => {
  /** A conversation with one answer in it, and the means to write the list anew. */
  async function talk(options: Parameters<typeof open>[0] = {}, first = "one") {
    const dir = tempDir();
    const file = join(dir, ".codex", "magpie-models.json");
    const list = (...slugs: string[]) => writeFileSync(file, JSON.stringify({ models: slugs.map((slug) => ({ slug })) }));
    mkdirSync(join(dir, ".codex"));
    writeFileSync(join(dir, ".codex", "config.toml"), `model_catalog_json = ${JSON.stringify(file)}`);
    list("a", "b");
    const opened = await open({ dir, ...options });
    const say = (text: string) => opened.session.send({ id: text, text }, opened.emit);
    await say(first);
    const starts = () => opened.rpc().filter((m) => m.method === "initialize").length;
    return { ...opened, file, list, say, starts };
  }

  test("is taken up with the next message, and the conversation goes on", async () => {
    const { file, list, say, starts, rpc, prompts, ended } = await talk();
    list("a", "b"); // Written again, the same as before.
    await say("two");
    writeFileSync(file, '{"models": ['); // Half written yet.
    await say("three");
    expect(starts()).toBe(1);
    list("a", "c");
    await say("four");
    await say("five");
    expect(starts()).toBe(2);
    expect(rpc().filter((m) => /^thread\/(start|resume)$/.test(m.method)).map((m) => [m.method, m.params.threadId]))
      .toEqual([["thread/start", undefined], ["thread/resume", "thr-1"]]);
    expect(prompts()).toEqual(["one", "two", "three", "four", "five"]);
    expect(ended()).toEqual(["one", "two", "three", "four", "five"].map((id) => [id, false]));
  });

  for (const [why, options, first] of [
    ["a command runs in the background", { codex: { running: [{ itemId: "dev", processId: "1", command: "npm run dev" }] } }, "one"],
    ["Codex keeps nothing of the conversation", { session: { persist: false } }, "one"],
    ["Codex has written none of it down yet", {}, "/rename Later"],
  ] as const) test(`waits where ${why}: it would be lost with a new Codex`, async () => {
    const { list, say, starts, events } = await talk(options as never, first);
    if ("codex" in options) await until(() => events.some((e) => e.type === "tasks" && e.tasks.length === 1));
    list("a", "c");
    await say("two");
    expect(starts()).toBe(1);
  });
});

describe("conversations kept apart from the Codex app's", () => {
  function setUp() {
    const dir = realpathSync(tempDir());
    const shared = join(dir, ".codex");
    const own = join(dir, "data", "codex-home");
    const binaryPath = fakeCodex(dir);
    const host = (separateThreads: boolean) => makeHost({
      env: { PATH: process.env.PATH, HOME: dir }, pluginDataDir: join(dir, "data"),
      config: { binaryPath, separateThreads },
    });
    /** Codex's file of a conversation, by then compressed. */
    const keep = (home: string, id: string) => {
      mkdirSync(join(home, "sessions/2026/12/28"), { recursive: true });
      writeFileSync(join(home, "sessions/2026/12/28", `rollout-2026-12-28T08-00-00-${id}.jsonl.zst`), "");
    };
    /** The CODEX_HOME a conversation runs in, and what Codex is started with. */
    const start = async (separateThreads: boolean, id?: string) => {
      const { session, emit, rpc } = await open({
        dir, host: host(separateThreads),
        ...(id ? { session: { resume: { id, title: "", cwd: "/", updatedAt: 0 } } } : {}),
      });
      await session.send({ id: "one", text: "hello" }, emit);
      return rpc().findLast((m) => m.argv)!;
    };
    /** The CODEX_HOME Codex was last started with. */
    const lastHome = () => readFileSync(join(dir, "rpc.jsonl"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line)).findLast((m) => m.argv).codexHome;
    return { dir, shared, own, host, keep, start, lastHome };
  }

  test("a new one runs in a folder of its own, with the user's settings, login and trusted hooks", async () => {
    const { shared, own, start } = setUp();
    mkdirSync(join(shared, "skills"), { recursive: true });
    writeFileSync(join(shared, "config.toml"), `
[hooks.state."${shared}/hooks.json:stop:0:0"]
trusted_hash = "sha256:abc"
enabled = false
[hooks.state."/repo/.codex/hooks.json:stop:0:0"]
trusted_hash = "sha256:def"
[marketplaces.openai-bundled]
source = "${shared}/.tmp/bundled-marketplaces/openai-bundled"
[marketplaces.mine]
source = "/elsewhere/mine"
`);
    expect((await start(false)).codexHome).toBeNull();
    expect(existsSync(own)).toBe(false);

    const { codexHome, argv } = await start(true);
    expect(codexHome).toBe(own);
    // Also those not there yet: a login made later is then found.
    for (const name of ["config.toml", "auth.json", "skills", "plugins"]) {
      expect(readlinkSync(join(own, name))).toBe(join(shared, name));
    }
    for (const name of ["sessions", "memories"]) expect(existsSync(join(own, name))).toBe(false);
    expect(argv).toContain(`hooks.state={"${own}/hooks.json:stop:0:0"={trusted_hash="sha256:abc",enabled=false}}`);
    expect(argv).toContain(`marketplaces.openai-bundled.source="${own}/.tmp/bundled-marketplaces/openai-bundled"`);
    expect(argv.join(" ")).not.toContain("elsewhere");
  });

  test("its links follow the user's files, and a file of its own stays", async () => {
    const { shared, own, start } = setUp();
    const linked = (name: string) => { try { return readlinkSync(join(own, name)); } catch { return null; } };
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "AGENTS.md"), "its own");
    await start(true);
    // Codex warns in every conversation of a link to a hooks.json that is not there.
    // magpie's list of models: the user's AGENTS.md has the agent read it in CODEX_HOME.
    const sometimes = ["hooks.json", "magpie-models.json"];
    for (const name of sometimes) expect(linked(name)).toBeNull();
    for (const name of sometimes) writeFileSync(join(shared, name), "{}");
    await start(true);
    for (const name of sometimes) expect(linked(name)).toBe(join(shared, name));
    for (const name of sometimes) rmSync(join(shared, name));
    await start(true);
    for (const name of sometimes) expect(linked(name)).toBeNull();
    writeFileSync(join(own, "hooks.json"), "its own");
    await start(true);
    for (const name of ["AGENTS.md", "hooks.json"]) expect(readFileSync(join(own, name), "utf8")).toBe("its own");
  });

  test("one goes on where it is kept, whatever the switch says by now", async () => {
    const { shared, own, keep, start } = setUp();
    keep(shared, "before");
    expect((await start(true, "before")).codexHome).toBeNull();
    keep(own, "ours");
    expect((await start(false, "ours")).codexHome).toBe(own);
    // Kept in neither: a new one takes its place, where the switch says.
    expect((await start(true, "gone")).codexHome).toBe(own);
    expect((await start(false, "gone")).codexHome).toBeNull();
  });

  test("a partial id or a backup file does not redirect a conversation", async () => {
    const { own, shared, keep, start } = setUp();
    keep(own, "before-longer");
    keep(shared, "before");
    writeFileSync(join(own, "sessions", "rollout-before.jsonl.bak"), "");
    expect((await start(true, "before")).codexHome).toBeNull();
  });

  test("the lists do not mix, and what is deleted here stays in the Codex app", async () => {
    const { shared, own, host, keep, lastHome } = setUp();
    const { projects, delete: remove } = plugin.catalog!;
    const listed = async (on: boolean) => (await projects!(host(on))).flatMap((p) => p.sessions.map((s) => s.id));
    expect(await listed(false)).toEqual(["the app's"]);
    expect(await listed(true)).toEqual(["ours"]);
    // Turned off again, ours would be nowhere to be seen.
    expect((await listed(false)).sort()).toEqual(["ours", "the app's"]);

    keep(own, "ours");
    keep(shared, "the app's");
    await remove!("the app's", host(true));
    expect(lastHome()).toBe(own);
    await remove!("ours", host(false));
    expect(lastHome()).toBe(own);
    await remove!("the app's", host(false));
    expect(lastHome()).toBeNull();
  });

  test("/new in one the Codex app keeps starts the next out of it, and keeps what is queued", async () => {
    const { dir, shared, own, host, keep, lastHome } = setUp();
    keep(shared, "before");
    const { session, emit, prompts } = await open({
      dir, host: host(true), session: { resume: { id: "before", title: "", cwd: "/", updatedAt: 0 } },
    });
    await session.send({ id: "one", text: "hello" }, emit);
    expect(lastHome()).toBeNull();
    await Promise.all([
      session.send({ id: "two", text: "/new" }, emit),
      session.send({ id: "three", text: "afresh" }, emit),
    ]);
    expect(lastHome()).toBe(own);
    expect(prompts().at(-1)).toContain("afresh");
  });

  test("a worker's records are read where its conversation is kept", async () => {
    const { shared, own, host, keep, lastHome } = setUp();
    keep(own, "ours");
    keep(shared, "before");
    for (const [id, home] of [["ours", own], ["before", null]] as const) {
      await plugin.restoreSwarm!(host(true), { sessionId: id });
      expect(lastHome()).toBe(home);
      await plugin.readSwarmTranscript!(host(true), { conversationId: id }).catch(() => {});
      expect(lastHome()).toBe(home);
    }
  });

  test("the switch is in the plugin's settings, off until the user turns it on", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).baocode;
    expect(manifest.configSchema.separateThreads).toMatchObject({ type: "boolean", default: false });
  });
});
