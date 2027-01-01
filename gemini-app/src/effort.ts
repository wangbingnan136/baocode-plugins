import { GeminiError, until } from "./app";
import type { Element } from "./ax";

export const efforts = [
  { value: "default", name: "跟随 Gemini" },
  { value: "low", name: "低（对话模式）" },
  { value: "medium", name: "中（对话模式）" },
  { value: "high", name: "高（对话模式）" },
];

const labels = new Map([["Low", "low"], ["低", "low"], ["Medium", "medium"], ["中", "medium"], ["High", "high"], ["高", "high"]]);
const unavailable = () => new GeminiError("无法核对思考等级。请展开 Gemini 主窗口，确认当前模型支持该档位，或选择跟随 Gemini。");

// After several switches the picker may open in a separate Periodic Table dialog.
function listView(windows: Element[]) {
  const titles = ["The Periodic Table of Gemini", "Gemini 元素周期表", "Gemini 元素週期表", "Gemini 週期表", "Gemini の周期表"];
  const buttons: Element[] = [];
  for (const dialog of windows) {
    if (dialog.text("AXSubrole") !== "AXSystemDialog") continue;
    let table = false;
    const choices: Element[] = [];
    dialog.walk(el => {
      if ((el.role === "AXGroup" && titles.includes(el.label)) ||
          (el.role === "AXStaticText" && titles.includes(el.label || el.text("AXValue")))) table = true;
      if (el.role === "AXButton" && ["List view", "列表视图", "清單檢視", "リスト表示"].includes(el.label)) choices.push(el);
    });
    if (table) buttons.push(...choices);
  }
  return buttons.length === 1 ? buttons[0] : undefined;
}

/** Inspect only the picker, never similarly named buttons inside a conversation. */
export async function thinkingLevel(pane: () => Element | undefined, target?: string, signal?: AbortSignal, windows?: () => Element[]): Promise<string> {
  function controls() {
    const levels = new Map<string, Element>();
    let selector: Element | undefined, submenu: Element | undefined;
    pane()?.walk((el) => {
      if (["AXRow", "AXOutline", "AXTextArea"].includes(el.role)) return false;
      if (el.role !== "AXButton") return;
      if (el.id === "tab_stop_model_selector") selector = el;
      const name = el.label.split(/[，,]/)[0]!.trim();
      if (["Thinking level", "思考等级", "思考等級", "思考水平", "思考程度", "思考レベル"].includes(name)) submenu = el;
      const level = labels.get(name);
      if (level) {
        if (levels.has(level)) throw unavailable();
        levels.set(level, el);
      }
    });
    return { selector, submenu, levels };
  }
  async function inspect(select?: string): Promise<string> {
    signal?.throwIfAborted();
    const { selector, submenu } = controls();
    if (submenu || !selector?.perform()) throw unavailable();
    try {
      const opened = await until(() => controls().submenu || (windows && listView(windows())), 1800, signal);
      if (!opened) throw unavailable();
      signal?.throwIfAborted();
      let row = controls().submenu;
      if (!row && windows) {
        const list = listView(windows());
        if (!list?.flag("AXEnabled") || !list.perform()) throw unavailable();
        row = await until(() => controls().submenu, 1800, signal) ?? undefined;
      }
      signal?.throwIfAborted();
      if (!row?.perform()) throw unavailable();
      const choices = await until(() => {
        const { levels } = controls();
        const selected = [...levels].filter(([, button]) => button.flag("AXSelected"));
        return selected.length === 1 && (!select || levels.has(select)) ? { levels, current: selected[0]![0] } : null;
      }, 1800, signal);
      if (!choices) throw unavailable();
      signal?.throwIfAborted();
      if (select && select !== choices.current) {
        const button = choices.levels.get(select)!;
        if (!button.flag("AXEnabled") || !button.perform()) throw unavailable();
        await Bun.sleep(250);
      }
      return choices.current;
    } finally {
      if (controls().submenu) selector.perform();
      if (!(await until(() => !controls().submenu, 1200))) throw unavailable();
      // The menu disappears before SwiftUI has rebuilt the input and its selector.
      await Bun.sleep(400);
    }
  }
  const before = await inspect(target);
  if (!target || before === target) return before;
  if (await inspect() !== target) throw unavailable();
  return target;
}
