// The agy plugins the app switches on for this agent (its catalog's `addon`
// entries), DioCode's own: which copy is taken, where it goes, and that the
// user's own `~/.gemini` is only ever read.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { KernelHostContext, PluginStatusPanel } from "@baocode/kernel-sdk";
import { AgyRuntimeManager } from "../src/runtime.ts";

const SOURCE = "https://github.com/INK-Q/agy-fast";
let dir: string, home: string, project: string, agy: string;
let statuses: PluginStatusPanel[];
let runtime: AgyRuntimeManager;
let config: Record<string, unknown>;

/** What the fake agy was run with, in order. */
const runs = (): { args: string[]; home: string; path: string }[] =>
  existsSync(`${agy}.log`)
    ? readFileSync(`${agy}.log`, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    : [];
const acpRuns = () => runs().filter(({ args }) => args[0] === "acp").map(({ args }) => args.slice(2));
const installs = () => runs().filter(({ args }) => args[0] === "plugin");
const linked = () => path.join(runtime.root, "addons", "config", "plugins", "agy-fast");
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
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(agy)} + ".log", JSON.stringify({ args, home: process.env.HOME, path: process.env.PATH }) + "\\n");
if (args[0] === "plugin") {
  if (existsSync(${JSON.stringify(agy)} + ".offline")) {
    console.error("Error: failed to clone plugin: no network");
    process.exit(1);
  }
  const at = process.env.HOME + "/.gemini/config/plugins/agy-fast";
  mkdirSync(at, { recursive: true });
  writeFileSync(at + "/plugin.json", '{"name":"agy-fast","version":"9.9.9"}');
} else if (args[0] === "acp") {
  for await (const _ of Bun.stdin.stream());
}
`,
  );
  chmodSync(agy, 0o755);
  statuses = [];
  config = { addons: { "agy-fast": SOURCE } };
  const ctx = {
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
  runtime = new AgyRuntimeManager(ctx, {
    binaryPath: agy,
    autoWarm: false,
    adoptLegacy: false,
    probeCredential: async () => null,
  });
});

afterEach(async () => {
  await runtime.stopAll();
  rmSync(dir, { recursive: true, force: true });
});

test("the user's own copy is linked, for this machine's projects alone, and left as it was when switched off", async () => {
  writePlugin(own(), "0.4.1");

  expect(await open()).toEqual(withAddons());
  expect(readlinkSync(linked())).toBe(own());
  expect(runtime.addonServers).toEqual(["agy-fast_fast"]);
  // A project of another machine: agy-fast would work on this one's files.
  expect(await open({ addons: false })).toEqual(plain());

  await runtime.handleAddonsChanged();
  expect(row()).toBe("0.4.1");
  // Updated by the user's own agy: here too.
  writePlugin(own(), "0.5.0");
  await runtime.handleAddonsChanged();
  expect(row()).toBe("0.5.0");

  config = {};
  await runtime.handleAddonsChanged();
  expect(existsSync(linked())).toBe(false);
  expect(readdirSync(own()).sort()).toEqual(["mcp_config.json", "plugin.json"]);
  expect(await open()).toEqual(plain());
  expect(row()).toBeUndefined();
  expect(installs()).toEqual([]);
});

test("without a copy of the user's, agy installs one beside its home, and never in the user's", async () => {
  // Not there yet: the conversation does not wait for it.
  expect(await open()).toEqual(plain());
  await waitFor(() => existsSync(path.join(linked(), "plugin.json")));
  await waitFor(() => row() === "9.9.9");

  expect(installs().map(({ args }) => args)).toEqual([["plugin", "install", SOURCE]]);
  expect(installs()[0]!.home).not.toBe(home);
  expect(existsSync(path.join(home, ".gemini"))).toBe(false);
  expect(lstatSync(linked()).isSymbolicLink()).toBe(false);
  expect(await open()).toEqual(withAddons());
  expect(installs()).toHaveLength(1);

  // The user's own agy has it since: that one is taken instead.
  writePlugin(own(), "10.0.0");
  await open();
  expect(readlinkSync(linked())).toBe(own());

  // And has it no longer: installed again, nothing written through the link.
  rmSync(own(), { recursive: true });
  await open();
  await waitFor(() => installs().length === 2 && existsSync(path.join(linked(), "plugin.json")));
  expect(existsSync(own())).toBe(false);

  config = {};
  await runtime.handleAddonsChanged();
  expect(existsSync(linked())).toBe(false);
});

test("one that cannot be installed says why, and is tried again by the next conversation", async () => {
  writeFileSync(`${agy}.offline`, "");
  expect(await open()).toEqual(plain());
  await waitFor(() => row()?.includes("no network") ?? false);

  rmSync(`${agy}.offline`);
  await open();
  await waitFor(() => row() === "9.9.9");
  expect(installs()).toHaveLength(2);
});

test("a repository of another plugin is refused, not installed over and over", async () => {
  config = { addons: { other: SOURCE } };
  await open();
  await waitFor(() => installs().length === 1);
  await Bun.sleep(300);
  expect(installs()).toHaveLength(1);
  expect(readdirSync(path.dirname(linked()))).toEqual([]);
  expect(await open()).toEqual(plain());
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
  expect(await open()).toEqual(plain());
  expect(existsSync(at)).toBe(false);
});

test("one that is words alone is told in every conversation, with no plugin for it", async () => {
  config = { addons: { ponytail: { instructions: "Be lazy." } } };
  expect(runtime.addonInstructions).toEqual(["Be lazy."]);
  expect(await open()).toEqual(plain());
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
  expect(await open()).toEqual(plain());
  config = { addons: "agy-fast" };
  expect(await open()).toEqual(plain());
  expect(installs()).toEqual([]);
});
