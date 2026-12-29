// agy's own MCP servers, as its terminal's `/mcp` lists and switches them.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { agyMcpServers, switchAgyMcpServer } from "../src/mcp_servers.ts";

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

test("lists those of its settings, its plugins and the project, with the tools agy wrote down", async () => {
  expect(servers()).toEqual([]);
  write(at("config", "mcp_config.json"), JSON.stringify({ theirs: 1, mcpServers: { web: { serverUrl: "https://example.com/mcp" }, here: { disabled: true } } }));
  write(at("config", "plugins", "pp", "mcp_config.json"), JSON.stringify({ mcpServers: { inner: { command: "x" } } }));
  write(at("config", "plugins", "broken", "mcp_config.json"), "{");
  write(at("project", ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { here: { command: "y" } } }));
  write(at("data", "mcp", "web", "search.json"), "{}");
  write(at("data", "mcp", "web", "instructions.md"), "");
  expect(servers()).toMatchObject([
    { name: "pp_inner", scope: "plugin", disabled: false, tools: [], reachedAt: null },
    { name: "here", scope: "project", disabled: true },
    { name: "web", scope: "user", disabled: false, tools: ["search"], reachedAt: expect.any(Number) },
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
