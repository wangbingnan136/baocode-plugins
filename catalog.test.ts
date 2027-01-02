// catalog.json is what every installed app downloads: what it must hold for
// each of them to read it right.
import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";

type Entry = Record<string, any> & { id: string; source?: string };
const catalog: Entry[] = JSON.parse(
  readFileSync(new URL("./catalog.json", import.meta.url), "utf8"),
);
const at = (path: string) => new URL(path, import.meta.url);
const typeOf = (entry: Entry) => entry.type ?? "kernel";
const name = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const isKernel = (id: string) =>
  catalog.some((entry) => entry.id === id && typeOf(entry) === "kernel");

test("both independently installed kernels use the same local Git diff rules", () => {
  const gitDiff = (engine: string) => readFileSync(at(`./${engine}/src/workspace_diff.ts`), "utf8");
  expect(gitDiff("codex")).toBe(gitDiff("antigravity"));
});

test("each entry has an id of its own, a label, and a type the app knows", () => {
  const ids = catalog.map((entry) => entry.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const entry of catalog) {
    expect(entry.id).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
    expect(entry.id).not.toBe("claude-code");
    expect(entry.label, entry.id).toBeTruthy();
    expect(["kernel", "tool", "feature", "addon"], entry.id).toContain(typeOf(entry));
  }
});

test("a kernel is installed from its folder here; nothing else has a source", () => {
  for (const entry of catalog) {
    if (typeOf(entry) === "kernel") {
      expect(entry.source, entry.id).toBe(`github:wangbingnan136/baocode-plugins/${entry.id}`);
      expect(existsSync(at(`./${entry.id}/package.json`)), entry.id).toBe(true);
    } else {
      // DioCode 0.2.0 knows kernels alone, and lists every entry that has a
      // source as an agent to install: without one it skips the entry.
      expect(entry.source, entry.id).toBeUndefined();
    }
  }
});

test("the catalog and the installable kernel packages agree", () => {
  const kernels = catalog.filter((entry) => typeOf(entry) === "kernel");
  const folders = readdirSync(at("./"), { withFileTypes: true })
    .filter((dir) => dir.isDirectory() && existsSync(at(`./${dir.name}/package.json`)))
    .map((dir) => dir.name);
  expect(kernels.map((entry) => entry.id).sort()).toEqual(folders.sort());
  for (const entry of kernels) {
    const root = at(`./${entry.id}/`);
    const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
    const manifest: Record<string, unknown> & { type: string; entry: string } = pkg.baocode;
    expect(pkg.name, entry.id).toBe(entry.name);
    expect(pkg.version, entry.id).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.type, entry.id).toBe("kernel");
    expect(manifest.entry, entry.id).toMatch(/^\.\/src\/(?:[\w-]+\/)*[\w.-]+\.[cm]?[jt]s$/);
    expect(statSync(new URL(manifest.entry, root)).isFile(), entry.id).toBe(true);
    for (const key of [
      "id", "label", "description", "icon", "cli", "protocolMode", "capabilities",
      "legacyKernelIds", "supportsRemote",
    ]) {
      expect(entry[key], `${entry.id}.${key}`).toEqual(manifest[key]);
    }
  }
});

test("Gemini App remains a separate local Mac kernel alongside Gemini CLI", () => {
  const app = catalog.find(entry => entry.id === "gemini-app")!;
  const cli = catalog.find(entry => entry.id === "gemini")!;
  const pkg = JSON.parse(readFileSync(at("./gemini-app/package.json"), "utf8"));
  expect(app.source).not.toBe(cli.source);
  expect(app.platforms).toEqual(["macos"]);
  expect(app.platforms).toEqual(pkg.baocode.platforms);
  expect(app.legacyKernelIds ?? []).not.toContain(cli.id);
  expect(app.supportsRemote ?? false).toBe(false);
  expect(app.protocol).toBe("gemini-tasks");
  expect(app.capabilities).not.toContain("effort");
  expect(app.capabilities).not.toContain("mode");
  expect(app.capabilities).toContain("contextSize");
  for (const file of ["helper/key.swift", "src/chat.ts", "src/task-context.ts", "LICENSE-icon"]) {
    expect(statSync(at("./gemini-app/" + file)).isFile()).toBe(true);
    expect(pkg.files).toContain(file.split("/")[0]);
  }
});

test("an icon named is a file of the entry's folder", () => {
  for (const entry of catalog) {
    for (const file of Object.values(entry.icon ?? {})) {
      if (typeof file !== "string") continue;
      expect(file, entry.id).toMatch(/^\.\/[A-Za-z0-9._-]+$/);
      const icon = statSync(at(`./${entry.id}/${file.slice(2)}`));
      expect(icon.isFile(), entry.id).toBe(true);
      expect(icon.size, entry.id).toBeGreaterThan(0);
      expect(icon.size, entry.id).toBeLessThanOrEqual(256 * 1024);
    }
  }
});

test("a tool names its releases on GitHub, and hooks that run the tool itself", () => {
  const tools = catalog.filter((entry) => typeOf(entry) === "tool");
  expect(tools.length).toBeGreaterThan(0);
  for (const { id, tool } of tools) {
    expect(tool.binary, id).toMatch(name);
    expect(tool.release.base, id).toMatch(
      /^https:\/\/github\.com\/[^/?#]+\/[^/?#]+\/releases(\/[^?#]*)?$/,
    );
    const base = new URL(tool.release.base);
    const segments = base.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    expect(segments[2], id).toBe("releases");
    for (const segment of segments) expect(segment, id).toMatch(name);
    expect(tool.release.checksums ?? "checksums.txt", id).toMatch(name);
    if (tool.instructions != null) expect(typeof tool.instructions, id).toBe("string");
    const assets = Object.entries(tool.release.assets);
    expect(assets.length, id).toBeGreaterThan(0);
    for (const [platform, file] of assets) {
      expect(platform, id).toMatch(/^(darwin|linux|win)-(arm64|x64)(-(gnu|musl))?$/);
      expect(file, id).toMatch(name);
    }
    for (const agent of Object.keys(tool.agents ?? {})) expect(isKernel(agent), id).toBe(true);
    const hooks = [tool.hooks ?? {}, ...Object.values(tool.agents ?? {})] as Entry[];
    for (const matchers of hooks.flatMap((of) => Object.values(of)) as Entry[][]) {
      for (const matcher of matchers) {
        expect(matcher.hooks.length, id).toBeGreaterThan(0);
        for (const hook of matcher.hooks as Array<{ type: string; command: string }>) {
          expect(hook.type, id).toBe("command");
          // The app runs no command of the catalog's own choosing.
          expect(hook.command === tool.binary || hook.command.startsWith(`${tool.binary} `), id).toBe(true);
          expect(hook.command, id).not.toMatch(/[;&|<>`$\n\r]/);
        }
      }
    }
  }
});

test("an addon is a plugin of one agent here, from GitHub, or words for several", () => {
  const addons = catalog.filter((entry) => typeOf(entry) === "addon");
  expect(addons.length).toBeGreaterThan(0);
  for (const { id, addon } of addons) {
    if (addon.instructions === undefined) {
      expect(isKernel(addon.kernel), id).toBe(true);
      // As the app and the agent's plugin check it: neither takes another.
      expect(addon.source, id).toMatch(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/);
    } else {
      expect(addon.instructions.trim().length, id).toBeGreaterThan(0);
      expect(addon.agents.length, id).toBeGreaterThan(0);
      for (const agent of addon.agents) {
        expect(agent === "claude-code" || isKernel(agent), `${id} ${agent}`).toBe(true);
      }
    }
  }
});

test("the swarm's part is one the app reads: else it silently keeps its own", () => {
  const { feature } = catalog.find((entry) => entry.id === "swarm")!;
  expect(feature.api).toBe(5);
  expect(feature.workerTools).not.toContain("Agent");
  expect(feature.workerTools).not.toContain("Task");
  for (const skill of ["swarm_monitor", "swarm_narrator"]) {
    expect(feature.coordinator.join("\n")).toContain(skill);
  }
  expect(feature.worker.join("\n")).toContain("enabled MCP servers");
  expect(feature.worker.join("\n")).toContain('swarm{action:"add"}');
  expect(feature.workerTools).toContain("Skill");
  expect(feature.coordinator.join("\n")).toContain('action:"propose"');
  for (const role of ["coordinator", "worker"]) {
    expect(feature[role].join("\n")).toContain("@user");
  }
  for (const key of ["workerTools", "worker", "coordinator"]) {
    expect(feature[key].length, key).toBeGreaterThan(0);
    for (const line of feature[key]) expect(line, key).toBeTypeOf("string");
  }
  expect(feature).not.toHaveProperty("denyModels");
  expect(feature.coordinator.join("\n")).toContain("any available model");
  const worker: string = feature.worker.join("\n");
  for (const part of ["{name}", "{boss}", "{copy}"]) expect(worker).toContain(part);
  expect(worker.replaceAll(/\{(name|boss|copy)\}/g, "")).not.toMatch(/\{\w+\}/);
});

test("Ponytail ships the seven portable skills and keeps the rules for older apps", () => {
  const { addon } = catalog.find((entry) => entry.id === "ponytail")!;
  expect(addon.mode.default).toBe("full");
  expect(addon.mode.projectMap).toBe(true);
  expect(addon.mode.levels).toEqual(["lite", "full", "ultra", "off"]);
  expect(addon.agents).toEqual(["claude-code", "codex", "antigravity", "ai-studio"]);
  expect(addon.instructions).toContain("smallest complete change");
  expect(Object.keys(addon.commands).sort()).toEqual([
    "ponytail", "ponytail-audit", "ponytail-debt", "ponytail-gain",
    "ponytail-help", "ponytail-review", "ponytail-task-to-pr",
  ]);
  // What the app takes from a release upstream has made since.
  expect(addon.source).toBe("https://github.com/DietrichGebert/ponytail");
  expect(addon.version).toMatch(/^\d+\.\d+\.\d+$/);
  for (const [key, text] of Object.entries(addon.commands)) {
    const command = text as { description: string; body: string; include?: string; file?: string };
    // Help is DioCode's own.
    expect(command.file, key).toBe(key === "ponytail-help" ? undefined : `skills/${key}/SKILL.md`);
    expect(command.description.length, key).toBeGreaterThan(0);
    expect(command.body.length, key).toBeGreaterThan(800);
    if (command.include) expect(addon.commands[command.include]).toBeDefined();
  }
  expect(addon.commands.ponytail.body).toContain("**ultra**");
  expect(addon.commands["ponytail-task-to-pr"].body).toMatch(/Wait for the\s+user.s go/);
  expect(addon.commands["ponytail-task-to-pr"].body).not.toContain("SKILL.md");
  // Upstream's own words send the agent to a folder that is not here, and may drop the confirmation.
  expect(addon.commands["ponytail-task-to-pr"].note).toMatch(/no skills folder.*before the user has confirmed/);
  expect(existsSync(at("./ponytail/LICENSE"))).toBe(true);
});

test("only the opt-in command proxy uses the remote rewrite protocol", () => {
  const tools = catalog.filter(({ tool }) => tool?.remote !== undefined);
  expect(tools.map(({ id }) => id)).toEqual(["rtk"]);
  expect(tools[0].tool.remote).toBe("rewrite");
  expect(Object.keys(tools[0].tool.agents)).toEqual(["codex", "antigravity", "ai-studio"]);
  expect(tools[0].tool.agents["ai-studio"]).toEqual(tools[0].tool.agents.antigravity);
  const fast = catalog.find(({id}) => id === "agy-fast")!.addon;
  expect(fast.agents).toEqual(["antigravity", "ai-studio"]);
  expect(fast.installedByAgent["ai-studio"]).toBe("kernels/data/ai-studio/agy-gemini/config/plugins/agy-fast/package.json");
});
