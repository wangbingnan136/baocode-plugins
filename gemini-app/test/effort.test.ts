import { expect, test } from "bun:test";
import { thinkingLevel } from "../src/effort";
import type { Element } from "../src/ax";

function picker(ignores = false, periodic = false) {
  let open = false, expanded = false, selected = "低", clicks = 0, table = false;
  const button = (label: string, press: () => void, id = "") => ({
    label, id, role: "AXButton", flag: (name: string) => name === "AXEnabled" || label.startsWith(selected),
    perform: () => { press(); return true; },
  });
  const pane = () => ({
    walk(fn: (item: unknown) => unknown) {
      fn(button("Neon", () => {
        if (periodic) { table = true; return; }
        open = !open;
        expanded = false;
      }, "tab_stop_model_selector"));
      if (!open) return;
      fn(button("思考等级", () => { expanded = true; }));
      if (expanded) for (const level of ["低", "中", "高"]) fn(button(level + "，说明", () => {
        clicks++;
        if (!ignores) selected = level;
        open = false;
      }));
    },
  }) as unknown as Element;
  const dialogs = (title: string, mac = false) => () => table ? [{
    text: () => "AXSystemDialog",
    walk(fn: (item: unknown) => unknown) {
      if (mac) fn({ role: "AXGroup", label: title });
      fn({ role: "AXStaticText", label: mac ? "" : title, text: () => title });
      fn(button("List view", () => { periodic = table = false; open = true; }));
    },
  } as unknown as Element] : [];
  return { pane, state: () => ({ open, selected, clicks }), dialogs };
}

test("verify the selected effort by reopening rather than trusting a successful press", async () => {
  const p = picker();
  expect(await thinkingLevel(p.pane, "high")).toBe("high");
  expect(await thinkingLevel(p.pane, "high")).toBe("high");
  expect(p.state()).toEqual({ open: false, selected: "高", clicks: 1 });
});

test("if Gemini ignores the click, fail closed and dismiss the menu", async () => {
  const p = picker(true);
  await expect(thinkingLevel(p.pane, "medium")).rejects.toThrow("无法核对");
  expect(p.state()).toEqual({ open: false, selected: "低", clicks: 1 });
});

test("stop before opening makes no change", async () => {
  const p = picker();
  await expect(thinkingLevel(p.pane, "high", AbortSignal.abort())).rejects.toThrow();
  expect(p.state()).toEqual({ open: false, selected: "低", clicks: 0 });
});

test("Gemini can open its Periodic Table instead of the standard model list", async () => {
  const p = picker(false, true);
  expect(await thinkingLevel(p.pane, "medium", undefined, p.dialogs("The Periodic Table of Gemini"))).toBe("medium");
  expect(p.state()).toEqual({ open: false, selected: "中", clicks: 1 });
});

test("a List view button in a different dialog must not be pressed", async () => {
  const p = picker(false, true);
  const dialogs = p.dialogs("Unrelated");
  await expect(thinkingLevel(p.pane, "medium", undefined, dialogs)).rejects.toThrow("无法核对");
  expect(dialogs()).toHaveLength(1);
  expect(p.state().clicks).toBe(0);
});

test("the Mac periodic table exposes the heading on the group and AXValue only", async () => {
  const p = picker(false, true);
  expect(await thinkingLevel(p.pane, "high", undefined, p.dialogs("The Periodic Table of Gemini", true))).toBe("high");
  expect(p.state()).toEqual({ open: false, selected: "高", clicks: 1 });
});
