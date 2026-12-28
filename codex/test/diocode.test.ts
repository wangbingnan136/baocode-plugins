// What DioCode's Codex does and BaoCode's does not: kept apart from upstream's
// tests, so that a new version of theirs can be taken whole and checked here.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSessionEmitter,
  type KernelEvent,
  type KernelHostContext,
  type KernelSession,
  type KernelSessionContext,
} from "@baocode/kernel-sdk";
import { makeHost, sessionDefaults } from "../../test-support/kernel.ts";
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

/** An app-server that logs what it is asked and does what the prompt says. */
function fakeCodex(dir: string): string {
  const file = join(dir, "fake-codex");
  writeFileSync(file, `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const log = (msg) => appendFileSync(${JSON.stringify(join(dir, "rpc.jsonl"))}, JSON.stringify(msg) + "\\n");
if (process.argv.includes("--version")) { console.log("codex-cli 0.179.0"); process.exit(0); }
log({ argv: process.argv.slice(2), codexHome: process.env.CODEX_HOME ?? null });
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
    case "initialize": reply({ userAgent: "fake" }); break;
    case "model/list": reply({ data: [{ id: "gpt-test", model: "gpt-test", displayName: "GPT Test", isDefault: true,
      defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }] }); break;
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
    case "thread/rollback": case "turn/interrupt": reply({}); break;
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
      config: { binaryPath: fakeCodex(dir) }, ...options.host,
    }),
  } as KernelSessionContext);
  cleanup.push(() => session.dispose!());
  const rpc = () => {
    const log = join(dir, "rpc.jsonl");
    return existsSync(log)
      ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>)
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
