// catalog.json is what every installed app downloads: what it must hold for
// each of them to read it right.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

type Entry = Record<string, any>;
const catalog: Entry[] = JSON.parse(
  readFileSync(new URL("./catalog.json", import.meta.url), "utf8"),
);
const at = (path: string) => new URL(path, import.meta.url);
const typeOf = (entry: Entry) => entry.type ?? "kernel";
const name = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

test("each entry has an id of its own, a label, and a type the app knows", () => {
  const ids = catalog.map((entry) => entry.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const entry of catalog) {
    expect(entry.id).toMatch(/^[a-z0-9][a-z0-9-]*$/);
    expect(entry.label, entry.id).toBeTruthy();
    expect(["kernel", "tool", "feature"], entry.id).toContain(typeOf(entry));
  }
});

test("a kernel is installed from its folder here; nothing else has a source", () => {
  for (const entry of catalog) {
    if (typeOf(entry) === "kernel") {
      expect(entry.source, entry.id).toMatch(
        new RegExp(`^github:[^/]+/baocode-plugins/${entry.id}$`),
      );
      expect(existsSync(at(`./${entry.id}/package.json`)), entry.id).toBe(true);
    } else {
      // DioCode 0.2.0 knows kernels alone, and lists every entry that has a
      // source as an agent to install: without one it skips the entry.
      expect(entry.source, entry.id).toBeUndefined();
    }
  }
});

test("an icon named is a file of the entry's folder", () => {
  for (const entry of catalog) {
    for (const file of Object.values(entry.icon ?? {})) {
      if (typeof file !== "string") continue;
      expect(file, entry.id).toMatch(/^\.\/[A-Za-z0-9._-]+$/);
      expect(existsSync(at(`./${entry.id}/${file.slice(2)}`)), `${entry.id}/${file}`).toBe(true);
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
    expect(tool.release.checksums ?? "checksums.txt", id).toMatch(name);
    const assets = Object.entries(tool.release.assets);
    expect(assets.length, id).toBeGreaterThan(0);
    for (const [platform, file] of assets) {
      expect(platform, id).toMatch(/^(darwin|linux|win)-(arm64|x64)(-(gnu|musl))?$/);
      expect(file, id).toMatch(name);
    }
    for (const matchers of Object.values(tool.hooks ?? {}) as Entry[][]) {
      for (const matcher of matchers) {
        expect(matcher.hooks.length, id).toBeGreaterThan(0);
        for (const hook of matcher.hooks) {
          expect(hook.type, id).toBe("command");
          // The app runs no command of the catalog's own choosing.
          expect(hook.command === tool.binary || hook.command.startsWith(`${tool.binary} `), id).toBe(true);
          expect(hook.command, id).not.toMatch(/[;&|<>`$\n\r]/);
        }
      }
    }
  }
});
