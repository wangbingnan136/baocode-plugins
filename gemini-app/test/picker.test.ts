import { expect, test } from "bun:test";
import { picker, picked } from "../src/picker";
import manifest from "../package.json";

test("only models and handoff thresholds are available before opening a task", () => {
  expect(manifest.baocode.capabilities).not.toContain("effort");
  expect(manifest.baocode.capabilities).not.toContain("mode");
  expect(manifest.baocode.capabilities).toContain("contextSize");
  expect(manifest.baocode.configSchema).not.toHaveProperty("newChatMode");
  expect(manifest.baocode.configSchema).not.toHaveProperty("allowCommands");
  expect(Object.keys(picker).sort()).toEqual(["defaultContexts", "models"]);
  expect(picker.models.map(m => m.id)).toEqual(["Neon", "Carbon", "Helium"]);
  expect(picker.defaultContexts.map(m => m.id)).toEqual(["default", "256K", "512K", "786K", "900K"]);
});

test("old settings cannot select a level, and decimal handoff thresholds round-trip", () => {
  expect(picked({ settings: {} })).toEqual({});
  for (const size of ["256K", "512K", "786K", "900K"]) {
    expect(picked({ settings: { context: size.replace("K", "000"), effort: "high" } })).toEqual({ contextSize: size });
    expect(picked({ settings: { contextSize: size, effort: "medium" } })).toEqual({ contextSize: size });
  }
  expect(picked({ settings: {}, autocompact: 786000 })).toEqual({ contextSize: "786K" });
  expect(picked({ settings: { context: "default", effort: "default" } })).toEqual({ contextSize: "default" });
  expect(picked({ settings: { context: "0", effort: "xhigh" } })).toEqual({});
});
