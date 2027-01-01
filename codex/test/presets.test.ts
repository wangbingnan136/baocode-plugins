import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KernelHostContext, Question } from "@baocode/kernel-sdk";
import { fixture, until } from "./harness.ts";
import { parseModelArgs, presetCard, presetName, presetProblem } from "../src/presets.ts";

// Keeps what is written as config.toml does, and like 0.180 reads no configuration at all with one bad preset in it.
const CODEX = `
  const { readFileSync, writeFileSync } = require("node:fs");
  const kept = process.env.CODEX_HOME + "/presets.json", presets = JSON.parse(readFileSync(kept, "utf8"));
  if (method === "config/read") {
    const bad = Object.entries(presets).find(([, p]) => /^[\\s\\u0085]*(!|$)/.test(p.input));
    if (bad) fail("tui.presets." + bad[0] + ": Presets support prompts and slash commands, not shell commands.");
    else ok({ config: { tui: { theme: null, presets } } });
    continue;
  }
  if (method === "config/batchWrite") {
    for (const { keyPath, value } of params.edits) {
      const slot = keyPath.split(".").at(-1);
      if (value) presets[slot] = value; else delete presets[slot];
    }
    writeFileSync(kept, JSON.stringify(presets));
    ok({ status: "ok" });
    continue;
  }
  if (method === "model/list") {
    ok({ data: ["one", "two"].map((id) => ({ id, model: id, isDefault: id === "one", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }], serviceTiers: [{ id: "priority", name: "Fast" }] })) });
    continue;
  }
`;

async function chat(presets: Record<string, { input: string; label?: string }> = {}, host: Partial<KernelHostContext> = {}) {
  const t = fixture(CODEX, { locale: "en", ...host });
  /** As the terminal would, beside this. */
  const inTerminal = (all: object) => writeFileSync(join(t.dir, "presets.json"), JSON.stringify(all));
  inTerminal(presets);
  const session = await t.create({ settings: { model: "one", effort: "low" } });
  const cards: Question[] = [];
  let sent = 0;
  /** Sends `text`, picking `picks` one after the other on the cards that come; null dismisses one. */
  const type = async (text: string, ...picks: (string | null | (() => string))[]) => {
    const from = t.events.length;
    const over = session.send({ id: `u${++sent}`, text }, t.emit);
    for (const next of picks) {
      const open = () => t.events.flatMap((e) => (e.type === "interactionRequested" && e.request.type === "question" ? [e.request] : []));
      await until(() => open().length > cards.length, 10_000); // The first starts Codex.
      const request = open()[cards.length]!;
      cards.push(request.questions[0]!);
      const pick = typeof next === "function" ? next() : next;
      await session.answer!(request.id, { type: "question", picks: pick === null ? [] : [[pick]], skipped: pick === null });
    }
    await over;
    return t.events.slice(from).flatMap((e) => (e.type === "itemUpserted" && e.item.t === "notice" ? [e.item.text] : []));
  };
  const labels = (card = cards.at(-1)!) => card.options.map((option) => option.label);
  const toModel = () => t.frames("turn/start").map((f) => f.params.input[0].text);
  const written = () => t.frames("config/batchWrite").flatMap((f) => f.params.edits.map((e: { keyPath: string; value: unknown }) => [e.keyPath, e.value]));
  return { ...t, session, type, cards, labels, toModel, written, inTerminal };
}

test("what Codex would refuse is refused first: one such entry, and it opens no conversation", () => {
  for (const input of ["", " \n", "!ls", "  !ls", "x".repeat(8_001), "长".repeat(2_667)]) expect(presetProblem(input)).toBeTruthy();
  for (const input of ["a", "/compact", "x".repeat(8_000), "长".repeat(2_666), "why !important"]) expect(presetProblem(input)).toBeUndefined();
});

test("a preset goes by its name, or its first line; two alike are told apart", () => {
  expect(presetName({ input: "\n Fix it\nthen test" })).toBe("Fix it");
  expect(presetName({ input: "/compact", label: "Shorter" })).toBe("Shorter");
  expect(presetName({ input: "y".repeat(90) })).toHaveLength(60);
  const { question, pick } = presetCard({ 0: { input: "Go" }, 2: { input: "Go" }, 7: { input: "Go\non" } }, "/model one", "en");
  expect(question.options.slice(0, 3)).toEqual([{ label: "Go" }, { label: "Go (7)", description: "Go on" }, { label: "Go (0)" }]);
  expect(["Go", "Go (7)", "Go (0)"].map(pick)).toEqual([{ run: "2" }, { run: "7" }, { run: "0" }]);
  expect(pick("Something new")).toEqual({ save: "Something new" });
  // The app's own last row, with nothing written in it.
  expect(["Other", "其他"].map(pick)).toEqual(["new", "new"]);
});

test("preset names cannot shadow card actions or another preset's numbered label", () => {
  const { question, pick } = presetCard({ 1: { input: "New" }, 2: { input: "Go" }, 3: { input: "Go (4)" }, 4: { input: "Go" } }, "/model one", "en");
  const labels = question.options.map((o) => o.label);
  expect(new Set(labels).size).toBe(labels.length);
  expect(labels.slice(0, 4).map(pick)).toEqual([{ run: "1" }, { run: "2" }, { run: "3" }, { run: "4" }]);
  expect(pick("New")).toBe("new");
});

test("/model takes the terminal's flags", () => {
  expect(parseModelArgs("")).toEqual({});
  expect(parseModelArgs("openai/x")).toEqual({ model: "openai/x" });
  expect(parseModelArgs("openai/x --reasoning=high --speed=standard")).toEqual({ model: "openai/x", effort: "high", fast: "standard" });
  expect(parseModelArgs("--speed fast --reasoning low")).toEqual({ effort: "low", fast: "fast" });
  expect(parseModelArgs("two models")).toBeNull();
  expect(parseModelArgs("x --context=1")).toBeNull();
});

describe("/presets", () => {
  test("a pick on the card runs it as if it were typed, a command too", async () => {
    const { type, toModel, labels, cards } = await chat({ 1: { input: "Run the tests\nand fix them", label: "Tests" }, 3: { input: "/model two --reasoning=high --speed=fast", label: "" } });
    expect(await type("/presets", "Tests")).toEqual(["▶ Run the tests\nand fix them"]);
    expect(labels()).toEqual(["Tests", "/model two --reasoning=high --speed=fast", "New", "Save the model settings in use", "Edit one", "Delete one"]);
    expect(cards[0]!.options[0]!.description).toBe("Run the tests and fix them");
    expect(toModel()).toEqual(["Run the tests\nand fix them"]);
    expect((await type("/presets 3")).at(-1)).toBe("**two · high · fast**");
    expect(toModel()).toHaveLength(1);
  });

  test("written on the card, saved from the model in use, edited and deleted", async () => {
    let box: { defaultValue?: string } = {};
    let typed: string | null = "Say hi";
    const { type, written, labels, frames } = await chat({}, { async promptInput(options) { box = options; return typed; } });
    expect((await type("/presets", "New")).join()).toContain("Saved: Say hi");
    expect(labels()).toEqual(["New", "Save the model settings in use"]);
    expect(box.defaultValue).toBeUndefined();
    typed = " Better words ";
    await type("/effort high");
    await type("/presets", "Save the model settings in use");
    expect((await type("/presets", "Edit one", "Say hi")).join()).toContain("Saved: Better words");
    expect(box.defaultValue).toBe("Say hi");
    expect(await type("/presets", "Delete one", "/model one --reasoning=high --speed=standard")).toEqual(["Deleted: /model one --reasoning=high --speed=standard"]);
    expect(written()).toEqual([
      ["tui.presets.1", { input: "Say hi", label: "" }],
      ["tui.presets.2", { input: "/model one --reasoning=high --speed=standard", label: "" }],
      ["tui.presets.1", { input: "Better words", label: "" }],
      ["tui.presets.2", null],
    ]);
    typed = null;
    for (const picks of [["Edit one", "Better words"], ["New"], ["Other"], [null]]) {
      expect(await type("/presets", ...picks)).toEqual(["Nothing changed."]);
    }
    expect(written()).toHaveLength(4);
    // Written in the card's own row, of several lines.
    expect((await type("/presets", "One\ntwo")).join()).toContain("Saved: One");
    expect(written().at(-1)).toEqual(["tui.presets.2", { input: "One\ntwo", label: "" }]);
    expect(frames("turn/start")).toHaveLength(0);
  });

  test("typed with a digit; what cannot be kept or run is said, and nothing reaches the model", async () => {
    const { type, written, toModel } = await chat({ 4: { input: "/presets 4" }, 5: { input: "one\ntwo", label: "Two lines" } });
    expect((await type("/presets set 0 First\r\nsecond"))[0]).toContain("Saved: First");
    expect(written()).toEqual([["tui.presets.0", { input: "First\nsecond", label: "" }]]);
    for (const [text, said] of [
      ["/presets set 1 !ls", "Only prompts"], ["/presets set 1 " + "x".repeat(8_001), "too long"], ["/presets 9", "empty"], ["/presets remove 9", "empty"],
      ["/presets set 1", "`/presets ["], ["/presets 1 now", "`/presets ["], ["/presets what", "`/presets ["], ["/presets 12", "`/presets ["], ["/presets 4", "`/presets ["],
    ] as const) expect((await type(text)).join()).toContain(said);
    expect((await type("/presets", "Edit one", "Two lines"))[0]).toContain("/presets set 5");
    expect(written()).toHaveLength(1);
    expect(toModel()).toEqual([]);
  });

  test("all ten taken, a new one waits for room", async () => {
    const full = Object.fromEntries([..."1234567890"].map((slot) => [slot, { input: "n" + slot }]));
    const { type, written, labels } = await chat(full);
    expect((await type("/presets", "One more"))[0]).toContain("All ten");
    expect(labels().slice(8, 10)).toEqual(["n9", "n0"]);
    expect(written()).toEqual([]);
  });

  test("one saved in the terminal while the card was up is not written over", async () => {
    const { type, written, inTerminal } = await chat({ 1: { input: "First" } });
    await type("/presets", () => {
      inTerminal({ 1: { input: "First" }, 2: { input: "From the terminal" } });
      return "From the app";
    });
    expect(written()).toEqual([["tui.presets.3", { input: "From the app", label: "" }]]);
  });

  test("deleting from a stale card does not discard a newer terminal preset", async () => {
    const { type, written, inTerminal } = await chat({ 1: { input: "First" } });
    await type("/presets", "Delete one", () => {
      inTerminal({ 1: { input: "Replaced" } });
      return "First";
    });
    expect(written()).toEqual([]);
    expect(await type("/presets 1")).toEqual(["▶ Replaced"]);
  });

  test("one Codex cannot read back is taken out again, and what was there comes back", async () => {
    // Codex counts U+0085 as blank before the "!", JavaScript does not.
    const { type, frames, written } = await chat({ 1: { input: "Kept", label: "K" } });
    expect((await type("/presets set 1 \u0085!ls"))[0]).toContain("left as they were");
    expect(written().at(-1)).toEqual(["tui.presets.1", { input: "Kept", label: "K" }]);
    expect((await type("/presets set 2 \u0085!ls"))[0]).toContain("left as they were");
    expect(written().at(-1)).toEqual(["tui.presets.2", null]);
    expect(await type("/presets 1")).toEqual(["▶ Kept"]);
    expect(frames("turn/start")).toHaveLength(1);
  });

  test("stopped with the card up, it goes and nothing runs", async () => {
    const { session, emit, events, toModel } = await chat({ 1: { input: "Go" } });
    const over = session.send({ id: "card", text: "/presets" }, emit);
    await until(() => events.some((e) => e.type === "interactionRequested"), 10_000);
    await session.cancel!();
    await over;
    expect(events.filter((e) => e.type === "interactionResolved")).toHaveLength(1);
    expect(events.findLast((e) => e.type === "turnEnded")).toMatchObject({ turnId: "card", interrupted: true });
    expect(toModel()).toEqual([]);
  });

  test("those 0.2.19 kept in its own files are still there, until changed", async () => {
    const { dir, type, written, toModel } = await chat({ 1: { input: "New one" } });
    mkdirSync(join(dir, "presets"));
    writeFileSync(join(dir, "presets", "1.txt"), "Old one");
    writeFileSync(join(dir, "presets", "2.txt"), "Old two");
    await type("/presets 1");
    await type("/presets 2");
    expect(toModel()).toEqual(["New one", "Old two"]);
    await type("/presets remove 2");
    expect(existsSync(join(dir, "presets", "2.txt"))).toBe(false);
    expect((await type("/presets 2")).join()).toContain("empty");
    expect(written()).toEqual([["tui.presets.2", null]]);
  });
});
