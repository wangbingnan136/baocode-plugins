// `/presets` as in Codex's terminal, and the very same ones: `[tui.presets.<0–9>]`
// of the user's config.toml, a prompt or a slash command under each digit.

import { resolveLocalized, type LocalizedText, type Question } from "@baocode/kernel-sdk";

export interface Preset {
  input: string;
  label?: string | null;
}
export type Presets = Record<string, Preset>;

/** The digits, in the terminal's order. */
export const SLOTS = [..."1234567890"];
export const PRESETS_USAGE = "`/presets [<0–9> | set <0–9> <text> | remove <0–9>]`";

const SAVE_MODEL: LocalizedText = { en: "Save the model settings in use", zh: "把现在的模型设置存成一条" };
const EDIT: LocalizedText = { en: "Edit one", zh: "修改一条" };
const REMOVE: LocalizedText = { en: "Delete one", zh: "删除一条" };
const NEW: LocalizedText = { en: "New", zh: "新建一条" };
/** What the app's own last row of a card comes back as with nothing written in it. */
const OTHER = /^(Other|其他)$/;

/** Why Codex would refuse it. With one such entry in config.toml Codex opens no conversation, in any app. */
export function presetProblem(input: string): { en: string; zh: string } | undefined {
  if (!input.trim()) return { en: "It is empty.", zh: "内容是空的。" };
  if (input.trimStart().startsWith("!")) {
    return { en: "Only prompts and /commands can be saved, no shell commands.", zh: "只能存提示词和 /命令，不能存 ! 开头的终端命令。" };
  }
  if (Buffer.byteLength(input) > 8_000) {
    return { en: "It is too long: 8,000 bytes at most.", zh: "太长了：最多 8000 字节，大约 2600 个汉字。" };
  }
}

/** Its name, or else its first line. */
export function presetName({ input, label }: Preset): string {
  const line = label?.trim() || input.trim().split("\n")[0]!;
  return line.length > 60 ? line.slice(0, 59) + "…" : line;
}

/** What is picked on the cards below: a preset by its digit, or something to do. */
export type PresetPick = { run: string } | { edit: string } | { remove: string } | { save: string } | "new" | "edit" | "remove";

/** The card of `/presets`: a digit or a click runs one. `after` has the ones to edit or delete alone. */
export function presetCard(
  presets: Presets,
  modelCommand: string,
  locale: string,
  after?: "edit" | "remove",
): { question: Question; pick(answer: string): PresetPick } {
  const say = (text: LocalizedText) => resolveLocalized(text, locale);
  const picks = new Map<string, PresetPick>();
  const actions = new Set([NEW, SAVE_MODEL, EDIT, REMOVE].map(say));
  const options: Question["options"] = [];
  const offer = (label: string, pick: PresetPick, description?: string) => {
    picks.set(label, pick);
    options.push({ label, ...(description ? { description } : {}) });
  };
  for (const slot of SLOTS) {
    const preset = presets[slot];
    if (!preset) continue;
    const name = presetName(preset);
    let label = name;
    while (picks.has(label) || actions.has(label) || OTHER.test(label)) label += ` (${slot})`;
    const all = preset.input.trim().replace(/\s+/g, " ");
    offer(
      label,
      after === "edit" ? { edit: slot } : after ? { remove: slot } : { run: slot },
      all === name ? undefined : all.length > 160 ? all.slice(0, 159) + "…" : all,
    );
  }
  const any = options.length > 0;
  if (after) {
    const prompt = after === "edit" ? { en: "Which one to edit?", zh: "修改哪一条？" } : { en: "Which one to delete?", zh: "删除哪一条？" };
    return { question: { prompt: say(prompt), options }, pick: (answer) => picks.get(answer)! };
  }
  offer(say(NEW), "new");
  offer(say(SAVE_MODEL), { save: modelCommand }, modelCommand);
  if (any) {
    offer(say(EDIT), "edit");
    offer(say(REMOVE), "remove");
  }
  const prompt = any
    ? { en: "Presets: pick one to run it. Codex's terminal has the same ones.", zh: "常用提示词：点一条就运行，和终端里的 codex 共用。" }
    : { en: "No presets yet. Save one, and it runs with one click from then on.", zh: "还没有常用提示词。存一条，以后点一下就能用。" };
  return {
    question: { prompt: say(prompt), options, allowOther: true },
    pick: (answer) => picks.get(answer) ?? (OTHER.test(answer) ? "new" : { save: answer }),
  };
}

/** `/model` as the terminal's presets keep it: `/model <id> --reasoning=<level> --speed=<tier>`. */
export function parseModelArgs(args: string): { model?: string; effort?: string; fast?: string } | null {
  const picks: { model?: string; effort?: string; fast?: string } = {};
  const rest = args.replace(/(?:^|\s)--(reasoning|speed)[=\s]\s*(\S+)/g, (_, key: string, value: string) => {
    picks[key === "speed" ? "fast" : "effort"] = value;
    return "";
  }).trim();
  if (/\s|^--/.test(rest)) return null;
  if (rest) picks.model = rest;
  return picks;
}
