import { expect, test } from "bun:test";
import { picker, picked, useEditor } from "../src/picker";
import manifest from "../package.json";

test("the model picker advertises both controls before a chat opens, without a plugin preference", () => {
  expect(manifest.baocode.capabilities).toContain("effort");
  expect(manifest.baocode.capabilities).toContain("contextSize");
  expect(picker.models.map(m => m.id)).toEqual(["Neon", "Carbon", "Helium"]);
  expect(picker.defaultEfforts.map(m => m.id)).toEqual(["default", "low", "medium", "high"]);
  for (const item of picker.defaultEfforts.slice(1)) expect(item.label).toContain("对话模式");
  expect(picker.defaultContexts.map(m => m.id)).toEqual(["default", "256K", "512K", "786K", "900K"]);
});

test("initial settings, live picker values and decimal token counts resolve to the same choices", () => {
  expect(picked({ settings: {} })).toEqual({});
  expect(picked({ settings: { context: "512000" }, effort: "high" })).toEqual({ contextSize: "512K", effort: "high" });
  expect(picked({ settings: { contextSize: "512K", effort: "high" } })).toEqual({ contextSize: "512K", effort: "high" });
  expect(picked({ settings: {}, autocompact: 786000 })).toEqual({ contextSize: "786K" });
  expect(picked({ settings: { context: "default", effort: "default" } })).toEqual({ contextSize: "default", effort: "default" });
  expect(picked({ settings: { context: "0", effort: "xhigh" } })).toEqual({});
});

test("the new chat setting or a thinking level selects chat mode, and a resumed binding keeps its mode", () => {
  expect(useEditor(undefined, undefined)).toBe(false);
  expect(useEditor(undefined, "task")).toBe(false);
  expect(useEditor(undefined, "code")).toBe(true);
  expect(useEditor(undefined, "task", "default")).toBe(false);
  expect(useEditor(undefined, "task", "high")).toBe(true);
  expect(useEditor("task-1", "code", "high")).toBe(false);
  expect(useEditor("code-1", "task", "default")).toBe(true);
});

test("each App model advertises real chat levels only, independently of the CLI", () => {
  for (const { id } of picker.models) {
    expect(picker.effortsByModel[id]).toEqual(picker.defaultEfforts);
    expect(picker.effortsByModel[id].some(e => e.id === "xhigh")).toBe(false);
  }
});
