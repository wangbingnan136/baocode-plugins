// agy's own MCP servers, as its terminal's `/mcp` lists and switches them.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { agyMcpServers, askAgy, projectMcpHome, switchAgyMcpServer } from "../src/mcp_servers.ts";

let dir: string;
const at = (...parts: string[]) => path.join(dir, ...parts);
const write = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const servers = () => agyMcpServers(at("config"), at("data"), at("project"));
const settings = () => JSON.parse(readFileSync(at("config", "mcp_config.json"), "utf8"));

beforeEach(() => (dir = mkdtempSync(path.join(tmpdir(), "agy-mcp-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("an existing agy home with its own CLI data still gets an isolated Linux MCP directory", async () => {
  const home = at("studio");
  const data = path.join(home, "antigravity-cli");
  write(path.join(home, "config", "mcp_config.json"), "{}");
  write(path.join(data, "settings.json"), "{}");
  write(path.join(data, "mcp", "private", "tool.json"), "{}");
  write(at("project", ".agents", "mcp_config.json"), JSON.stringify({mcpServers: {fixture: {command: "fixture"}}}));
  const view = await projectMcpHome(home, at("project"), ["fixture"], data);
  expect(view).toBeTruthy();
  expect(readFileSync(path.join(view!, "antigravity-cli", "settings.json"), "utf8")).toBe("{}");
  expect(() => readFileSync(path.join(view!, "antigravity-cli", "mcp", "private", "tool.json"))).toThrow();
});

test("lists those of its settings, its plugins and the project, with the tools agy wrote down", async () => {
  expect(servers()).toEqual([]);
  write(at("config", "mcp_config.json"), JSON.stringify({ theirs: 1, mcpServers: { web: { serverUrl: "https://example.com/mcp" }, here: { disabled: true } } }));
  write(at("config", "plugins", "pp", "mcp_config.json"), JSON.stringify({ mcpServers: { inner: { command: "x" } } }));
  write(at("config", "plugins", "broken", "mcp_config.json"), "{");
  write(at("project", ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { here: { command: "y" } } }));
  write(at("data", "mcp", "web", "search.json"), "{}");
  write(at("data", "mcp", "here", "other-project.json"), "{}");
  write(at("data", "mcp", "web", "instructions.md"), "");
  expect(servers()).toMatchObject([
    { name: "pp_inner", scope: "plugin", disabled: false, tools: null },
    { name: "here", scope: "project", disabled: true, tools: null },
    { name: "web", scope: "user", disabled: false, tools: ["search"] },
  ]);

  // A plugin's in its own file, as agy heeds no other; a project's in agy's settings, as `agy mcp` does it.
  const [inner, here, web] = servers();
  await switchAgyMcpServer(inner.switch, false);
  await switchAgyMcpServer(here.switch, true);
  await switchAgyMcpServer(web.switch, false);
  expect(servers().map(({ name, disabled }) => [name, disabled])).toEqual([["pp_inner", true], ["here", false], ["web", true]]);
  expect(settings()).toEqual({ theirs: 1, mcpServers: { web: { serverUrl: "https://example.com/mcp", disabled: true } } });
  await switchAgyMcpServer(web.switch, true);
  await switchAgyMcpServer(here.switch, false);
  expect(settings().mcpServers).toEqual({ web: { serverUrl: "https://example.com/mcp" }, here: { disabled: true } });
});

test("project switches override explicit defaults without rewriting the project or losing other switches", async () => {
  const file = at("project", ".agents", "mcp_config.json");
  const original = JSON.stringify({ mcpServers: { off: { command: "x", disabled: true }, on: { command: "y", disabled: false } } });
  write(file, original);
  await Promise.all(servers().map((s) => switchAgyMcpServer(s.switch, s.disabled)));
  expect(settings().mcpServers).toEqual({ off: { disabled: false }, on: { disabled: true } });
  expect(servers().map((s) => s.disabled)).toEqual([false, true]);
  expect(readFileSync(file, "utf8")).toBe(original);
});

test("unreadable user settings never become permission to start a project server", async () => {
  write(at("project", ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { here: { command: "x" } } }));
  for (const raw of ["{", "[]", '{"mcpServers":{"here":null}}', '{"mcpServers":[]}']) {
    write(at("config", "mcp_config.json"), raw);
    expect(await projectMcpHome(dir, at("project"), ["here"])).toBeUndefined();
    expect(readFileSync(at("config", "mcp_config.json"), "utf8")).toBe(raw);
  }
});

test("the empty file agy begins with takes a switch", async () => {
  write(at("config", "mcp_config.json"), "");
  await switchAgyMcpServer({ file: at("config", "mcp_config.json"), key: "here" }, false);
  expect(settings()).toEqual({ mcpServers: { here: { disabled: true } } });
});

test("a file it cannot read is left as it is", async () => {
  write(at("config", "mcp_config.json"), "{ // mine\n}");
  await expect(switchAgyMcpServer({ file: at("config", "mcp_config.json"), key: "web" }, false)).rejects.toThrow();
  expect(readFileSync(at("config", "mcp_config.json"), "utf8")).toBe("{ // mine\n}");
});

test("the agy process meant is asked, by the way in it leaves; a refusal is told in its words", async () => {
  const heard: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      heard.push([new URL(request.url).pathname.split("/").at(-1), request.headers.get("x-codeium-csrf-token"), await request.json()]);
      return request.url.endsWith("/No") ? Response.json({ code: "unknown", message: "not today (error ID: a6bf5d1a)" }, { status: 500 }) : Response.json({ states: [] });
    },
  });
  try {
    write(at("data", "daemon", "cli_1.json"), JSON.stringify({ pid: 41, httpPort: 1, csrfToken: "another's" }));
    write(at("data", "daemon", "cli_2.json"), JSON.stringify({ pid: 42, httpPort: server.port, csrfToken: "mine" }));
    write(at("data", "daemon", "half.json"), "{");
    expect(await askAgy(at("data"), 42, "GetMcpServerStates")).toEqual({ states: [] });
    await expect(askAgy(at("data"), 42, "No", { serverName: "web" })).rejects.toThrow(/^not today$/);
    await expect(askAgy(at("data"), 43, "GetMcpServerStates")).rejects.toThrow("no service");
    expect(heard).toEqual([["GetMcpServerStates", "mine", {}], ["No", "mine", { serverName: "web" }]]);
  } finally {
    await server.stop(true);
  }
});
