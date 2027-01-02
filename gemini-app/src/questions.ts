import type { Question } from "@baocode/kernel-sdk";
import type { Element } from "./ax";
import { GeminiError, until } from "./app";

const manual = () => new GeminiError("无法安全核对问题或答案，请在 Mac 的 Gemini 原任务中确认，不要重新发送任务。");
const plain = (s: string) => s.replace(/\s+/g, " ").trim();
// The navigation arrow only changes pages; the footer commits the answer.
const next = ["Next", "下一题", "繼續", "次へ"];
const add = ["Add option", "添加选项", "新增選項", "オプションを追加"];
const submit = ["Submit", "提交", "送信"];

// Only the live question replaces the composer. Headings in old transcript rows are not interactive.
export function questionHeading(pane?: Element) {
  const headings = pane?.elements().filter(e => e.role === "AXGroup").flatMap(group => {
    const parts = group.elements();
    return parts.some(e => e.role === "AXScrollArea") ? parts.filter(e => e.role === "AXHeading") : [];
  });
  return headings?.length === 1 ? headings[0] : undefined;
}

function page(heading: Element | undefined, q: Question) {
  if (!heading) return;
  const title = plain(heading.label);
  const prompt = plain(q.prompt);
  if (title !== prompt && !title.startsWith(prompt + ", ") && !title.includes(", " + prompt + ", ") &&
      !title.startsWith(prompt + "，") && !title.includes("，" + prompt + "，")) return;
  const parts = heading.element("AXParent")?.elements() ?? [];
  const options = parts.filter(e => e.role === "AXScrollArea").flatMap(e => e.elements())
    .filter(e => e.role === "AXCheckBox" || e.role === "AXButton");
  if (options.length !== q.options.length || options.some((e, i) => {
    const label = plain(q.options[i]!.label);
    if (q.allowMultiple) return e.role !== "AXCheckBox" || plain(e.label) !== label;
    return e.role !== "AXButton" || ![`${i+1}, ${label}`, `${i+1}，${label}`].includes(plain(e.label));
  })) return;
  const field = parts.find(e => e.role === "AXTextField");
  const action = (names: string[]) => {
    const buttons = parts.filter(e => e.role === "AXButton" && names.includes(e.label) && e.id === `tab_stop_${e.label}`);
    return buttons.length === 1 ? buttons[0] : undefined;
  };
  return { options, field, action };
}

export async function answerQuestions(questions: Question[], picks: string[][], heading: () => Element | undefined,
  current: () => boolean, signal: AbortSignal): Promise<boolean> {
  if (!Array.isArray(picks) || picks.length !== questions.length) throw manual();
  const answers = questions.map((q, i) => {
    const values = picks[i];
    if (!Array.isArray(values) || !values.length || (!q.allowMultiple && values.length !== 1) ||
        values.some(s => typeof s !== "string" || !s.trim() || /[\0\r\n]/.test(s)) || new Set(values).size !== values.length) throw manual();
    const indexes = values.map(s => q.options.findIndex(o => o.label === s));
    const custom = values.filter((_, index) => indexes[index] === -1);
    if (custom.length > 1 || custom.length && !q.allowOther) throw manual();
    return { indexes: indexes.filter(index => index >= 0), other: custom[0] };
  });
  const check = () => { if (signal.aborted || !current()) throw manual(); };
  const press = (button?: Element) => {
    if (!button?.flag("AXEnabled")) throw manual();
    check();
    if (!button.perform()) throw manual();
  };
  for (const [i, q] of questions.entries()) {
    const view = await until(() => page(heading(), q), 3000, signal);
    if (!view || view.field?.text("AXValue")) throw manual();
    const { indexes, other } = answers[i]!;
    if (q.allowMultiple) {
      if (view.options.some(e => e.checked() !== false)) throw manual();
      for (const index of indexes) {
        const option = view.options[index]!;
        if (option.checked() !== false) throw manual();
        press(option);
        if (!await until(() => option.checked() === true, 1200, signal)) throw manual();
      }
    } else {
      if (view.options.some(e => !["Not selected", "未选中", "未選取", "未選択"].includes(e.text("AXValue")))) throw manual();
      // Pressing a radio button advances immediately, including submitting the last page.
      if (!other) { press(view.options[indexes[0]!]); continue; }
    }
    let expected = q;
    if (other) {
      check();
      const field = view.field;
      if (!field?.turnOn("AXFocused") || !await until(() => field.flag("AXFocused"), 1000, signal)) throw manual();
      check();
      if (field.text("AXValue") || !field.setText("AXValue", other)) throw manual();
      if (q.allowMultiple) {
        const button = await until(() => {
          const fresh = page(heading(), q);
          if (fresh?.field?.text("AXValue") === other) return fresh.action(add);
        }, 2000, signal);
        press(button ?? undefined);
        expected = { ...q, options: [...q.options, { label: other }] };
        indexes.push(q.options.length);
      }
    }
    const names = i + 1 === questions.length ? submit : next;
    const ready = await until(() => {
      const fresh = page(heading(), expected);
      if (!fresh || (fresh.field?.text("AXValue") ?? "") !== (q.allowMultiple ? "" : other ?? "")) return;
      if (q.allowMultiple && fresh.options.some((e, n) => e.checked() !== indexes.includes(n))) return;
      return fresh.action(names);
    }, 2000, signal);
    press(ready ?? undefined);
  }
  if (!await until(() => !current(), 10_000, signal) && !signal.aborted) throw manual();
  return true;
}
