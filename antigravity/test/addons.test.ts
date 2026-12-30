// The agy plugins the app switches on for this agent (its catalog's `addon`
// entries), DioCode's own: where they go, and that the user's own Antigravity,
// which keeps its plugins in `~/.gemini`, has no part in it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { KernelHostContext, PluginStatusPanel } from "@baocode/kernel-sdk";
import { createAntigravityKernel } from "../src/index.ts";
import { AgyRuntimeManager } from "../src/runtime.ts";

const SOURCE = "https://github.com/INK-Q/agy-fast";
let dir: string, home: string, project: string, agy: string;
let statuses: PluginStatusPanel[];
let runtime: AgyRuntimeManager;
let config: Record<string, unknown>;
/** What the add-on's repository answers, and what it was asked for. */
let repository: () => Response;
let asked: string[];
let ctx: KernelHostContext;

/** The fake agy may still be appending its last line when we poll. */
const runs = (): { args: string[]; home: string; path: string; pid?: number }[] =>
  existsSync(`${agy}.log`)
    ? readFileSync(`${agy}.log`, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line))
    : [];
const acpRuns = () => runs().filter(({ args }) => args[0] === "acp").map(({ args }) => args.slice(2));
const installs = () => runs().filter(({ args }) => args[0] === "plugin");
const installed = () => path.join(runtime.root, "addons", "config", "plugins", "agy-fast");
const own = () => path.join(home, ".gemini", "config", "plugins", "agy-fast");
const plain = () => ["--gemini-dir", runtime.home];
const withAddons = () => [
  "--gemini-dir",
  path.join(runtime.root, "addons"),
  "--app-data-dir",
  path.join("..", "home", "antigravity-cli"),
];

function writePlugin(at: string, version: string): void {
  mkdirSync(at, { recursive: true });
  writeFileSync(path.join(at, "plugin.json"), JSON.stringify({ name: "agy-fast", version }));
  writeFileSync(path.join(at, "mcp_config.json"), JSON.stringify({ mcpServers: { fast: {} } }));
}

/** A conversation opened and closed: how agy was started for it. */
async function open(opts?: { addons?: boolean }): Promise<string[]> {
  const transport = await runtime.start(project, opts);
  await waitFor(() => acpRuns().length > opened);
  opened++;
  await transport.close();
  return acpRuns().at(-1)!;
}
let opened = 0;

async function waitFor(done: () => boolean): Promise<void> {
  const until = Date.now() + 5000;
  while (!done()) {
    if (Date.now() > until) throw new Error("waited too long");
    await Bun.sleep(10);
  }
}

const row = (): string | undefined => {
  const card = statuses.at(-1)?.cards?.find(({ id }) => id === "cli");
  const value = card?.rows?.find(({ label }) => label === "agy-fast")?.value;
  return typeof value === "object" ? (value as Record<string, string>).en : value;
};

beforeEach(() => {
  opened = 0;
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-addons-")));
  home = path.join(dir, "home");
  project = path.join(dir, "project");
  agy = path.join(dir, "agy");
  mkdirSync(home);
  mkdirSync(project);
  writeFileSync(
    agy,
    `#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(agy)} + ".log", JSON.stringify({ args, home: process.env.HOME, path: process.env.PATH, pid: process.pid }) + "\\n");
if (args[0] === "plugin") {
  if (existsSync(${JSON.stringify(agy)} + ".offline")) {
    console.error("Error: failed to clone plugin: no network");
    process.exit(1);
  }
  // As agy 1.6.4 does: made in a folder beside the others, then renamed.
  const plugins = process.env.HOME + "/.gemini/config/plugins";
  mkdirSync(plugins + "/.install-1", { recursive: true });
  while (existsSync(${JSON.stringify(agy)} + ".hold")) await Bun.sleep(10);
  const version = existsSync(${JSON.stringify(agy)} + ".newer") ? "10.0.0" : "9.9.9";
  const name = existsSync(${JSON.stringify(agy)} + ".wrong") ? "wrong" : "agy-fast";
  writeFileSync(plugins + "/.install-1/plugin.json", JSON.stringify({ name, version }));
  rmSync(plugins + "/agy-fast", { recursive: true, force: true });
  renameSync(plugins + "/.install-1", plugins + "/agy-fast");
} else if (args[1] === "-p") {
  if (args[2] === "/plugin install nothing") {
    console.error("error: /plugin failed: no such plugin");
    process.exit(2);
  }
  const at = (name) => realpathSync(process.env.HOME + "/.gemini/" + name);
  console.log([args[0], args[2], process.cwd(), at("config"), at("antigravity-cli")].join("\\t"));
} else if (args[0] === "acp") {
  for await (const line of console) {
    const { id, method } = JSON.parse(line);
    const result = method === "initialize" ? { protocolVersion: 1 } : { sessions: [] };
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }
}
`,
  );
  chmodSync(agy, 0o755);
  statuses = [];
  config = { addons: { "agy-fast": SOURCE } };
  ctx = {
    appVersion: "1.0.0-test",
    platform: process.platform,
    arch: process.arch,
    dataDir: path.join(dir, "data"),
    locale: "en",
    get config() {
      return config;
    },
    secrets: {},
    proxyEnv: {},
    env: { PATH: process.env.PATH, HOME: home, BAOCODE_AGY_IGNORE_SYSTEM: "1", BAOCODE_AGY_SKIP_LEGACY_ADOPT: "1" },
    hostInfo: { isRemote: false, platform: process.platform, arch: process.arch },
    log: () => {},
    reportStatusUpdated: (status: PluginStatusPanel) => statuses.push(status),
  } as unknown as KernelHostContext;
  asked = [];
  repository = () => Response.json({ name: "agy-fast", version: "9.9.9" });
  runtime = new AgyRuntimeManager(ctx, {
    binaryPath: agy,
    autoWarm: false,
    adoptLegacy: false,
    probeCredential: async () => null,
    release: { latest: () => Promise.reject(new Error("offline")) } as never,
    fetchFn: ((url: string) => {
      asked.push(url);
      return Promise.resolve(repository());
    }) as never,
  });
});

afterEach(async () => {
  await runtime.stopAll();
  rmSync(dir, { recursive: true, force: true });
});

test("project MCP has a private startup config, preserves add-ons and never enters a warm spare", async () => {
  config = {};
  const cfg = path.join(runtime.root, "addons", "config");
  const source = path.join(project, ".agents", "mcp_config.json");
  const settings = path.join(cfg, "mcp_config.json");
  const app = JSON.stringify({ keep: 1, mcpServers: {
    user: { command: "user" }, blocked: { disabled: true }, allowed: { disabled: false },
  } });
  const local = JSON.stringify({ mcpServers: {
    user: { command: "ignored" }, blocked: { command: "ignored" }, allowed: { command: "local", disabled: true },
    docs: { url: "https://example.org", headers: { Authorization: "MCP-secret-canary" } }, other: { command: "ignored" },
  } });
  mkdirSync(path.dirname(source));
  mkdirSync(path.join(cfg, "skills"), { recursive: true });
  writeFileSync(source, local);
  writeFileSync(settings, app);
  writeFileSync(path.join(cfg, "GEMINI.md"), "instructions");
  await runtime.warmAndWait();
  expect(runtime.hasSpare).toBe(true);
  const child = await runtime.start(project, { projectMcp: ["user", "blocked", "allowed", "docs"] });
  await waitFor(() => acpRuns().length === 2);
  const [, isolated, , data] = acpRuns().at(-1)!;
  expect(isolated).not.toBe(path.dirname(cfg));
  const appData = path.resolve(isolated, data);
  const shared = path.join(runtime.home, "antigravity-cli");
  if (process.platform === "linux") {
    expect(child.mcpDir).toBe(path.join(appData, "mcp"));
    expect(realpathSync(path.join(appData, "conversations"))).toBe(path.join(shared, "conversations"));
    writeFileSync(path.join(appData, "conversations", "test.db"), "kept");
  } else {
    expect(appData).toBe(shared);
  }
  expect(realpathSync(path.join(isolated, "config", "skills"))).toBe(path.join(cfg, "skills"));
  expect(readFileSync(path.join(isolated, "config", "GEMINI.md"), "utf8")).toBe("instructions");
  expect(JSON.parse(readFileSync(path.join(isolated, "config", "mcp_config.json"), "utf8"))).toEqual({
    keep: 1, mcpServers: { user: { command: "user" }, blocked: { disabled: true },
      allowed: { command: "local", disabled: false }, docs: JSON.parse(local).mcpServers.docs },
  });
  expect(JSON.stringify(runs())).not.toContain("MCP-secret-canary");
  expect(runtime.hasSpare).toBe(true);
  await child.close();
  await waitFor(() => !existsSync(isolated));
  if (process.platform === "linux") {
    expect(readFileSync(path.join(shared, "conversations", "test.db"), "utf8")).toBe("kept");
  }
  expect(readFileSync(source, "utf8")).toBe(local);
  expect(readFileSync(settings, "utf8")).toBe(app);
  expect(readFileSync(path.join(cfg, "GEMINI.md"), "utf8")).toBe("instructions");
  config.agent = "../invalid";
  await expect(runtime.start(project, { projectMcp: ["allowed"] })).rejects.toThrow("could not start");
  await waitFor(() => !readdirSync(runtime.root).some((name) => name.startsWith("mcp-")));
  expect(readFileSync(settings, "utf8")).toBe(app);
});

test("polling reads complete runs and still rejects malformed lines", () => {
  const log = `${agy}.log`;
  const run = { args: ["acp"], home, path: project };
  writeFileSync(log, "");
  expect(runs()).toEqual([]);
  writeFileSync(log, JSON.stringify(run) + "\n{");
  expect(runs()).toEqual([run]);
  writeFileSync(log, "{\n");
  expect(runs).toThrow(SyntaxError);
});

test("agy installs one of a repository beside its home, for this machine's projects, whatever the user's own has", async () => {
  writePlugin(own(), "0.4.1");

  // Not there yet: the conversation does not wait for it.
  expect(await open()).toEqual(withAddons());
  await waitFor(() => row() === "9.9.9");
  expect(installs().map(({ args }) => args)).toEqual([["plugin", "install", SOURCE]]);
  expect(installs()[0]!.home).not.toBe(home);

  writePlugin(installed(), "9.9.9");
  expect(await open()).toEqual(withAddons());
  expect(runtime.mcpServers(project).map(({ name }) => name)).toEqual(["agy-fast_fast"]);
  // A project of another machine: agy-fast would work on this one's files.
  expect(await open({ addons: false })).toEqual(plain());
  expect(installs()).toHaveLength(1);

  config = {};
  await runtime.handleAddonsChanged();
  expect(existsSync(installed())).toBe(false);
  expect(await open()).toEqual(withAddons());
  expect(row()).toBeUndefined();

  // The user's own is as it was.
  expect(readdirSync(own()).sort()).toEqual(["mcp_config.json", "plugin.json"]);
  expect(readFileSync(path.join(own(), "plugin.json"), "utf8")).toContain("0.4.1");
});

test("one that was on before the plugin ran is installed as it starts, with no conversation", async () => {
  const kernel = createAntigravityKernel({ createRuntime: () => runtime });
  await kernel.initialize!(ctx);
  await waitFor(() => row() === "9.9.9");
  expect(acpRuns()).toEqual([]);

  // The next start finds it there.
  await kernel.initialize!(ctx);
  await Bun.sleep(300);
  expect(installs()).toHaveLength(1);
});

test("the optional agent and sandbox are separate ACP arguments", () => {
  config = { agent: "code-review", terminalSandbox: true };
  expect(runtime.acpArgumentsFor(runtime.home, true)).toEqual(["acp", "--disable-telemetry", "--sandbox", "--agent", "code-review", ...withAddons()]);
  expect(runtime.acpArgumentsFor(runtime.home, false)).toEqual(["acp", "--disable-telemetry", "--sandbox", ...plain()]);
  config.agent = "--bad-option";
  expect(() => runtime.acpArgumentsFor(runtime.home, true)).toThrow("Invalid agy agent name");
});

test("a conversation begun while one is being installed leaves that alone", async () => {
  writeFileSync(`${agy}.hold`, "");
  await open();
  await waitFor(() => existsSync(path.join(path.dirname(installed()), ".install-1")));
  const personal = path.join(path.dirname(installed()), "mine");
  writePlugin(personal, "1.0.0");
  await open();
  rmSync(`${agy}.hold`);
  await waitFor(() => row() !== "Installing…");
  expect(row()).toBe("9.9.9");
  expect(existsSync(personal)).toBe(true);
  expect(installs()).toHaveLength(1);
});

test("one still being installed when the app ends the plugin is stopped, and not shown as being installed", async () => {
  writeFileSync(`${agy}.hold`, "");
  const kernel = createAntigravityKernel({ createRuntime: () => runtime });
  await kernel.initialize!(ctx);
  await waitFor(() => installs().length === 1);
  expect(row()).toBe("Installing…");
  await kernel.shutdown!();
  expect(row()).toContain("did not download in time");
  expect(() => process.kill(installs()[0]!.pid!, 0)).toThrow();
});

test("one that cannot be installed says why, and is tried again by the next conversation", async () => {
  writeFileSync(`${agy}.offline`, "");
  expect(await open()).toEqual(withAddons());
  await waitFor(() => row()?.includes("no network") ?? false);

  rmSync(`${agy}.offline`);
  await open();
  await waitFor(() => row() === "9.9.9");
  expect(installs()).toHaveLength(2);
});

test("a newer one in its repository is told of, and installed over the one here when the user asks", async () => {
  const kernel = createAntigravityKernel({ createRuntime: () => runtime });
  await kernel.initialize!(ctx);
  await waitFor(() => row() === "9.9.9");
  const update = async () =>
    kernel.runAction!(ctx, "updateAddon:agy-fast", {}, new AbortController().signal);
  const page = async () => {
    const cli = (await runtime.getStatus({ refresh: true })).cards!.find(({ id }) => id === "cli")!;
    statuses.push({ cards: [cli] } as PluginStatusPanel);
    return cli.actions!.map(({ id }) => id).filter((id) => id.startsWith("updateAddon"));
  };

  // The same version, or a repository that does not answer: nothing to do.
  expect(await page()).toEqual([]);
  repository = () => new Response("", { status: 503 });
  expect(await page()).toEqual([]);
  expect(asked).toEqual(Array(2).fill("https://raw.githubusercontent.com/INK-Q/agy-fast/HEAD/plugin.json"));

  repository = () => Response.json({ name: "agy-fast", version: "10.0.0" });
  expect(await page()).toEqual(["updateAddon:agy-fast"]);
  expect(row()).toBe("9.9.9, version 10.0.0 is out");
  expect(installs()).toHaveLength(1);

  // One that fails says why and leaves the old one there.
  writeFileSync(`${agy}.offline`, "");
  expect(await update()).toMatchObject({ ok: false, message: expect.stringContaining("no network") });
  expect(await page()).toEqual(["updateAddon:agy-fast"]);

  rmSync(`${agy}.offline`);
  writeFileSync(`${agy}.newer`, "");
  writeFileSync(`${agy}.wrong`, "");
  expect(await update()).toMatchObject({ ok: false });
  expect(JSON.parse(readFileSync(path.join(installed(), "plugin.json"), "utf8")).version).toBe("9.9.9");
  rmSync(`${agy}.wrong`);
  expect(await update()).toMatchObject({ ok: true, refreshStatus: true });
  expect(await page()).toEqual([]);
  expect(row()).toBe("10.0.0");
  expect(await open()).toEqual(withAddons());

  // One the app does not have on is nobody's to install.
  expect(await kernel.runAction!(ctx, "updateAddon:other", {}, new AbortController().signal)).toMatchObject({ ok: false });
});

test("a repository of another plugin is refused, not installed over and over", async () => {
  config = { addons: { other: SOURCE } };
  await open();
  await open();
  expect(installs()).toHaveLength(0);
  expect(readdirSync(path.dirname(installed()))).toEqual([]);
});

test("one of the app's own, with a program and hooks, is written out as an agy plugin, for this machine's projects", async () => {
  const program = path.join(dir, "tools");
  mkdirSync(program);
  const hooks = {
    PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "rtk hook antigravity" }] }],
  };
  const rtk = { path: program, hooks, instructions: "Output is condensed." };
  config = { addons: { rtk } };
  const at = path.join(runtime.root, "addons", "config", "plugins", "rtk");
  const file = (name: string) => readFileSync(path.join(at, name), "utf8");

  // Two at once, as a conversation and the warm-up after it.
  const both = await Promise.all([runtime.start(project), runtime.start(project)]);
  await waitFor(() => acpRuns().length === 2);
  await Promise.all(both.map((transport) => transport.close()));
  expect(acpRuns()).toEqual([withAddons(), withAddons()]);
  expect(runs().at(-1)!.path.split(path.delimiter)[0]).toBe(program);
  expect(JSON.parse(file("plugin.json"))).toEqual({ name: "rtk" });
  expect(JSON.parse(file("hooks.json"))).toEqual({ rtk: hooks });
  expect(file("rules/AGENTS.md")).toBe("Output is condensed.");
  // Told by the plugin's rules, not twice.
  expect(runtime.addonInstructions).toEqual([]);

  opened = 2;
  expect(await open({ addons: false })).toEqual(plain());
  expect(runs().at(-1)!.path.split(path.delimiter)[0]).not.toBe(program);

  config = { addons: { rtk: { ...rtk, instructions: "Said anew." } } };
  await open();
  expect(file("rules/AGENTS.md")).toBe("Said anew.");

  // Its program is not on this machine: every command would fail in its hook.
  config = { addons: { rtk: { ...rtk, path: path.join(dir, "elsewhere") } } };
  await open();
  expect(existsSync(at)).toBe(false);
});

test("one that is words alone is told in every conversation, with no plugin for it", async () => {
  config = { addons: { ponytail: { instructions: "Be lazy." } } };
  expect(runtime.addonInstructions).toEqual(["Be lazy."]);
  await open();
  config = {};
  expect(runtime.addonInstructions).toEqual([]);
});

test("what is no plugin of a GitHub repository is not taken for one", async () => {
  config = {
    addons: {
      "../agy-fast": SOURCE,
      a: "https://example.com/x/y",
      b: `${SOURCE} --force`,
      c: "/tmp/x",
      d: { source: SOURCE },
    },
  };
  await open();
  config = { addons: "agy-fast" };
  await open();
  expect(installs()).toEqual([]);
});

test("what the user gave agy in this app stays, whatever add-ons come and go", async () => {
  // Made before there was one folder for it, and beside add-ons of an older version.
  const before = path.join(runtime.home, "config");
  mkdirSync(path.join(before, "skills", "pear"), { recursive: true });
  writeFileSync(path.join(before, "skills", "pear", "SKILL.md"), "Pears.");
  writeFileSync(path.join(before, "hooks.json"), '{"mine":{}}');
  const at = path.join(runtime.root, "addons", "config");
  writePlugin(path.join(at, "plugins", "agy-fast"), "1.0.0");
  writePlugin(path.join(at, "plugins", "gone"), "1.0.0");
  writeFileSync(path.join(at, "hooks.json"), '{"newer":{}}');

  await open();
  expect(readFileSync(path.join(at, "skills", "pear", "SKILL.md"), "utf8")).toBe("Pears.");
  expect(readFileSync(path.join(at, "hooks.json"), "utf8")).toBe('{"newer":{}}');
  expect(readdirSync(path.join(at, "plugins")).sort()).toEqual(["agy-fast", "gone"]);

  // `/plugin install`, and a skill the user took out again.
  writePlugin(path.join(at, "plugins", "firebase"), "1.0.3");
  rmSync(path.join(at, "skills"), { recursive: true });
  config = {};
  expect(await open()).toEqual(withAddons());
  expect(readdirSync(path.join(at, "plugins")).sort()).toEqual(["agy-fast", "firebase", "gone"]);
  expect(existsSync(path.join(at, "skills"))).toBe(false);
});

test("a pre-existing personal plugin with the same name is never claimed, replaced or removed", async () => {
  writePlugin(installed(), "personal");
  await runtime.syncAddons();
  await expect(runtime.updateAddon("agy-fast")).rejects.toThrow("No managed add-on");
  config = {};
  await runtime.syncAddons();
  expect(JSON.parse(readFileSync(path.join(installed(), "plugin.json"), "utf8")).version).toBe("personal");
  expect(installs()).toEqual([]);
});

test("empty and damaged inventories never claim user plugins", async () => {
  config = {};
  const record = path.join(runtime.root, "addons", "addons.json");
  await runtime.syncAddons();
  expect(JSON.parse(readFileSync(record, "utf8"))).toEqual([]);
  const mine = path.join(path.dirname(installed()), "mine");
  writePlugin(mine, "1.0.0");
  for (const contents of ["[]", "[", '["mine",".."]']) {
    writeFileSync(record, contents);
    await runtime.syncAddons();
    expect(existsSync(path.join(mine, "plugin.json"))).toBe(true);
  }
});

test("parallel settings keep both edits and a non-semver add-on cannot break status", async () => {
  await Promise.all([runtime.setSetting("showTips", false), runtime.setSetting("historySize", 250)]);
  expect(JSON.parse(readFileSync(path.join(runtime.home, "antigravity-cli", "settings.json"), "utf8")))
    .toMatchObject({ showTips: false, historySize: 250 });
  await runtime.syncAddons();
  await waitFor(() => row() === "9.9.9");
  repository = () => Response.json({ version: "development" });
  await runtime.checkAddons();
  expect(runtime.statusState.addons?.[0]?.latest).toBeNull();
});

test("agy answers its terminal's commands with what its conversations have, in the project", async () => {
  const ask = (command: string) => runtime.terminalCommand(command, project);
  const links = () => readdirSync(tmpdir()).filter((name) => name.startsWith("baocode-agy-command-"));
  const before = links();
  expect((await ask("/hooks")).trim().split("\t")).toEqual([
    "--no-server",
    "/hooks",
    project,
    path.join(runtime.root, "addons", "config"),
    path.join(runtime.home, "antigravity-cli"),
  ]);
  await expect(ask("/plugin install nothing")).rejects.toThrow("/plugin failed: no such plugin");
  // Only the links to them are gone.
  expect(existsSync(path.join(runtime.root, "addons", "config"))).toBe(true);
  expect(existsSync(path.join(runtime.home, "antigravity-cli"))).toBe(true);
  expect(links()).toEqual(before);
  // A project of another machine has no folder here.
  expect((await runtime.terminalCommand("/hooks", "/home/me/app")).split("\t")[2]).toBe(runtime.home);
});

test("agy asks before it writes a file, whatever else its settings say, and one is changed beside the others", async () => {
  const file = path.join(runtime.home, "antigravity-cli", "settings.json");
  const settings = () => JSON.parse(readFileSync(file, "utf8"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, ""); // As agy may leave it.
  await open();
  expect(settings()).toEqual({ permissions: { ask: ["write_file(*)"] } });
  writeFileSync(file, JSON.stringify({ colorScheme: "dark", permissions: { ask: ["command(rm)"], deny: ["command(sudo)"] } }));
  await open();
  await open();
  const permissions = { ask: ["command(rm)", "write_file(*)"], deny: ["command(sudo)"] };
  expect(settings()).toEqual({ colorScheme: "dark", permissions });
  await runtime.setSetting("useG1Credits", true);
  expect(settings()).toEqual({ colorScheme: "dark", permissions, useG1Credits: true });
  writeFileSync(file, "{ // mine\n}");
  await open();
  expect(readFileSync(file, "utf8")).toBe("{ // mine\n}");
  await expect(runtime.setSetting("useG1Credits", false)).rejects.toThrow();
});

test("agy hears where its folder is, and what to do for a card only once a plugin signs in by one", async () => {
  await open();
  const folder = path.join(runtime.root, "addons");
  expect(runtime.localNotes).toEqual([expect.stringContaining(`\`${folder}\``)]);
  writePlugin(path.join(folder, "config", "plugins", "github"), "1.0.0");
  expect(runtime.localNotes).toHaveLength(1);
  writeFileSync(path.join(folder, "config", "plugins", "github", "auth.json"), "{}");
  expect(runtime.localNotes).toEqual([expect.any(String), expect.stringContaining("<plugin-card>")]);
});
