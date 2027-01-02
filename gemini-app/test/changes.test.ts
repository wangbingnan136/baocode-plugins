import { expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Changes, stretch } from "../src/changes";

/** A folder with some files, and where Gemini would copy it to. */
function project() {
  const root = mkdtempSync(join(tmpdir(), "changes-"));
  const [folder, copy] = [join(root, "project"), join(root, "backup")];
  mkdirSync(join(folder, "src"), { recursive: true });
  writeFileSync(join(folder, "src/a.txt"), "一\n二\n三\n");
  writeFileSync(join(folder, "old.txt"), "旧\n");
  const backUp = () => {
    rmSync(copy, { recursive: true, force: true });
    cpSync(folder, join(copy, folder), { recursive: true, preserveTimestamps: true });
  };
  return { folder, copy, backUp, file: (name: string) => join(folder, name) };
}

test("tells what became of each file since the turn began, and later only what is new", async () => {
  const { folder, copy, backUp, file } = project();
  await Bun.sleep(5);
  const changes = new Changes(folder, [copy], Date.now());
  await Bun.sleep(20);
  // Gemini copies the folder only before it changes a file that was there.
  writeFileSync(file("new.txt"), "新\n");
  expect(changes.take(0)).toEqual([
    {
      path: file("new.txt"),
      edit: { before: "", after: "新\n" },
      added: 1,
      removed: 0,
      lines: [{ type: "added", lineNumber: 1, text: "新" }],
    },
  ]);
  backUp();
  await Bun.sleep(20);
  writeFileSync(file("src/a.txt"), "一\n贰\n三\n");
  chmodSync(file("old.txt"), 0o600);

  expect(changes.take(0)).toEqual([
    {
      path: file("src/a.txt"),
      edit: { before: "二\n", after: "贰\n" },
      added: 1,
      removed: 1,
      lines: [
        { type: "context", lineNumber: 1, text: "一" },
        { type: "removed", lineNumber: 2, text: "二" },
        { type: "added", lineNumber: 2, text: "贰" },
        { type: "context", lineNumber: 3, text: "三" },
      ],
    },
  ]);
  expect(changes.take(0)).toEqual([]);

  writeFileSync(file("new.txt"), "新\n新\n");
  expect(changes.take(0)).toMatchObject([{ path: file("new.txt"), edit: { before: "新\n", after: "新\n新\n" }, added: 1, removed: 0 }]);
});

test("tells an edit by a text that is there only once, as BaoCode finds it by that to undo it", () => {
  const undo = ({ before, after }: { before: string; after: string }, text: string) => {
    expect(after).not.toBe("");
    expect(text.indexOf(after)).toBe(text.lastIndexOf(after));
    return text.replace(after, () => before);
  };
  for (const [before, after] of [
    ["a\nb\nc\n", "a\nB\nc\n"],
    // What was put in is there already elsewhere, or nothing was put in at all.
    ["x\ny\nz\nx\n", "x\nx\nz\nx\n"],
    ["a\nb\nc\n", "a\nc\n"],
    ["a\na\na\n", "a\na\n"],
    ["no end", "no end\nof line"],
    ["", "new\n"],
    ["$& $1\n", "$1 $&\n"],
  ]) {
    expect(undo(stretch(before!, after!), after!)).toBe(before!);
  }
});

test("a deletion at the end of a long repeated block keeps enough context for an exact undo",()=>{
  const run="same value\n".repeat(6000);
  const previous="untouched\n"+run+"removed\n";
  const current="untouched\n"+run;
  const diff=stretch(previous,current);
  expect(diff.after).toBe(run);
  expect(current.replace(diff.after,()=>diff.before)).toBe(previous);
});

test("lists what it cannot or had better not read, such as a model being trained, without its lines", async () => {
  const { folder, copy, backUp, file } = project();
  writeFileSync(file("large.txt"), "大\n".repeat(1 << 20));
  await Bun.sleep(5);
  const changes = new Changes(folder, [copy], Date.now());
  await Bun.sleep(20);
  backUp();
  await Bun.sleep(20);
  writeFileSync(file("large.txt"), "小\n".repeat(1 << 20));
  writeFileSync(file("model.pt"), "权重\n".repeat(1 << 20));
  chmodSync(file("old.txt"), 0);
  const told = changes.take(0).sort((a, b) => a.path.localeCompare(b.path));
  expect(told).toEqual(["large.txt", "model.pt", "old.txt"].map((name) => ({ path: file(name), lines: [], added: 0, removed: 0 })));
  expect(changes.take(0)).toEqual([]);
});

test("does not take a file for a new one when it cannot tell what it held", async () => {
  const { folder, copy, backUp, file } = project();
  // An earlier turn's copy.
  backUp();
  // Use a boundary between the two filesystem timestamps, independent of the runner clock.
  const changes = new Changes(folder, [copy], statSync(copy).birthtimeMs + 1);
  await Bun.sleep(20);
  // Put in place anew, so that the file itself is younger than the turn.
  writeFileSync(file("next"), "变\n");
  renameSync(file("next"), file("old.txt"));
  rmSync(file("src/a.txt"));
  expect(changes.take(0)).toEqual([{ path: file("old.txt"), lines: [], added: 0, removed: 0 }]);
  expect(changes.gone()).toEqual([{ path: file("src/a.txt"), lines: [], added: 0, removed: 0 }]);
});

test("leaves out what others changed before the step, and never undoes it", async () => {
  const { folder, copy, backUp, file } = project();
  const changes = new Changes(folder, [copy], Date.now() - 1000);
  backUp();
  await Bun.sleep(20);
  writeFileSync(file("src/a.txt"), "一\n二\n三\n四，用户自己加的\n");
  await Bun.sleep(30);
  const began = Date.now();
  await Bun.sleep(10);
  expect(changes.take(began)).toEqual([]);
  writeFileSync(file("src/a.txt"), "壹\n二\n三\n四，用户自己加的\n");
  expect(changes.take(began)).toMatchObject([{ edit: { before: "一\n", after: "壹\n" }, added: 1, removed: 1 }]);
});

test("takes a file for the turn's only when Gemini names it, or a command that may write any was running", async () => {
  const { folder, copy, backUp, file } = project();
  const changes = new Changes(folder, [copy], Date.now() - 2000);
  backUp();
  await Bun.sleep(20);
  const write = (name: string, text: string) => writeFileSync(file(name), text);
  const names = (step: string) => changes.end([step]).map(({ path }) => path.slice(folder.length + 1));

  changes.begin("edit", false);
  // A colleague's, who is not done yet when Gemini is.
  changes.begin("other edit", false);
  write("old.txt", "新\n");
  write("others.txt", "别人写的\n");
  write("src/a.txt", "同事写的\n");
  // Gemini names it by where it really is, not by a link to there.
  changes.name([realpathSync(file("old.txt"))]);
  expect(names("edit")).toEqual(["old.txt"]);
  changes.name([realpathSync(file("src/a.txt"))]);
  expect(names("other edit")).toEqual(["src/a.txt"]);

  await Bun.sleep(1100);
  changes.begin("command", true);
  write("made.txt", "命令写的\n");
  expect(names("command")).toEqual(["made.txt"]);
  // Named before, but nothing was at work on it.
  await Bun.sleep(20);
  write("old.txt", "用户改的\n");
  await Bun.sleep(1100);
  changes.begin("last", false);
  write("old.txt", "用户改的\n再加一行\n");
  expect(changes.end(["last"])).toMatchObject([{ path: file("old.txt"), edit: { before: "", after: "再加一行\n" } }]);
}, 5000);

test("goes on telling changes after a step that changed very many files", async () => {
  const { folder, copy, file } = project();
  const changes = new Changes(folder, [copy], Date.now() - 2000);
  mkdirSync(file("many"));
  for (let i = 0; i < 80; i++) writeFileSync(file(`many/${i}.txt`), "x\n");
  expect(changes.take(0)).toHaveLength(50);
  expect(changes.partial).toBe(true);
  await Bun.sleep(20);
  writeFileSync(file("zz.txt"), "最后\n");
  expect(changes.take(0)).toMatchObject([{ path: file("zz.txt") }]);
});

test("audited take collects every batch in full, reports each file once and never marks partial", async () => {
  const { folder, copy, backUp, file } = project();
  backUp();
  await Bun.sleep(20);
  const changes = new Changes(folder, [copy], Date.now());
  changes.audited = true;
  mkdirSync(file("many"));
  const seen: string[] = [];
  changes.onChange = (path, before, after, named) => {
    seen.push(`${path.slice(folder.length + 1)}:${before}->${after}:${named}`);
  };
  changes.begin("many", true);
  const paths = Array.from({ length: 125 }, (_, i) => file(`many/f${String(i).padStart(3, "0")}.txt`));
  for (const path of paths) writeFileSync(path, `内容 ${path}\n`);
  changes.name(paths.filter((_, i) => i % 3 !== 0));

  const first = changes.take(0);
  expect(first).toHaveLength(125);
  expect(seen).toHaveLength(125);
  expect(changes.partial).toBe(false);
  expect(changes.take(0)).toEqual([]);

  const told = first.map((change) => change.path);
  expect(new Set(told).size).toBe(125);
  expect([...told].sort()).toEqual([...paths].sort());
  expect(seen).toHaveLength(125);
  expect(seen.filter((row) => row.endsWith(":false"))).toHaveLength(42);
});

test("audited end collects binary, new and deleted files in full for display and undo", async () => {
  const { folder, copy, backUp, file } = project();
  for (let i = 0; i < 70; i++) writeFileSync(file(`del-${i}.txt`), "bye\n");
  backUp();
  await Bun.sleep(20);
  const changes = new Changes(folder, [copy], Date.now());
  changes.audited = true;
  const told: string[] = [];
  changes.onChange = (path) => { told.push(path); };
  changes.begin("cmd", true);
  for (let i = 0; i < 60; i++) writeFileSync(file(`f${i}.txt`), "x\n");
  writeFileSync(file("image.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]));
  writeFileSync(file("big.bin"), "x".repeat((2 << 20) + 1));
  for (let i = 0; i < 70; i++) rmSync(file(`del-${i}.txt`));

  const shown = changes.end(["cmd"]);
  expect(shown).toHaveLength(132);
  expect(told).toHaveLength(132);
  expect(new Set(told).size).toBe(132);
  expect(told.filter((path) => path.includes("del-"))).toHaveLength(70);
  expect(changes.partial).toBe(false);
  expect(changes.end(["cmd"])).toEqual([]);
});

test("non-audited end keeps returning at most 50 cards without losing later named edits", () => {
  const { folder, copy, file } = project();
  const changes = new Changes(folder, [copy], Date.now() - 2000);
  const paths = Array.from({ length: 65 }, (_, i) => file(`n${i}.txt`));
  changes.begin("edit", false);
  for (const path of paths) writeFileSync(path, "v\n");
  changes.name(paths);
  const shown = changes.end(["edit"]);
  expect(shown).toHaveLength(50);
  expect(changes.partial).toBe(true);
});

test("tells of files moved and removed, not of those the project ignores", async () => {
  const { folder, copy, backUp, file } = project();
  Bun.spawnSync(["git", "init", "-q", folder]);
  writeFileSync(file(".gitignore"), "dist\n");
  await Bun.sleep(5);
  const changes = new Changes(folder, [copy], Date.now());
  await Bun.sleep(20);
  backUp();
  await Bun.sleep(20);
  renameSync(file("old.txt"), file("moved.txt"));
  for (const name of ["dist", "node_modules", "src/node_modules", "src/__pycache__"]) {
    mkdirSync(file(name));
    writeFileSync(file(`${name}/made.js`), "x\n");
  }
  writeFileSync(file("picture.png"), Buffer.from([0x89, 0, 1, 2]));

  const told = changes.take(0).sort((a, b) => a.path.localeCompare(b.path));
  expect(told).toMatchObject([
    { path: file("moved.txt"), edit: { before: "", after: "旧\n" }, added: 1 },
    { path: file("picture.png"), lines: [] },
  ]);
  // Written back as text it would be another picture.
  expect(told[1]!.edit).toBeUndefined();
  expect(changes.gone()).toMatchObject([{ path: file("old.txt"), lines: [{ type: "removed", text: "旧" }], added: 0, removed: 1 }]);
  expect(changes.gone()).toEqual([]);
});
