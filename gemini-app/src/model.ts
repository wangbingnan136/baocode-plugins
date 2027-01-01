import type { Message } from "./proto";

export const modelNames = ["Neon", "Carbon", "Helium"];

const levels: Record<string, string> = { low: "Low", medium: "Medium", high: "High", "低": "Low", "中": "Medium", "高": "High" };

/** Only recognize complete native labels. Never pass arbitrary message bytes on to the UI. */
export function nativeLabel(text: string): string | undefined {
  const match = /^(?:Gemini\s+)?(?:4\s+)?([A-Za-z]+)(?:\s+(Low|Medium|High|低|中|高))?$/i.exec(text.trim());
  const model = modelNames.find(name => name.toLowerCase() === match?.[1]?.toLowerCase());
  if (!model) return;
  return match?.[2] ? model + " " + levels[match[2].toLowerCase()] : model;
}

/** Only the ordinary chat picker displays Low without a suffix. Saved replies have no such guarantee. */
export function matchesPicker(value: string, model: string, effort?: string) {
  const [current, level] = nativeLabel(value)?.split(" ") ?? [];
  return current === model && (!effort || effort === "default" || (level?.toLowerCase() ?? "low") === effort);
}

/** Janus 1.159.5: display name (47) and optional English attribution (28). */
export function reportedModel(message: Message) {
  const display = nativeLabel(message.text(47));
  const credit = nativeLabel(message.text(28).replace(/^Used (.+) model$/i, "$1"));
  if (display && credit && display !== credit) {
    if (credit.startsWith(display + " ")) return credit;
    if (!display.startsWith(credit + " ")) return "conflict";
  }
  return display ?? credit;
}

export function reportText(label?: string, subject = "最近回复") {
  if (!label) return `${subject}的模型和档位未确认。`;
  if (label === "conflict") return `${subject}的模型标签不一致，模型和档位未确认。`;
  return `${subject}标注为 ${label}${label.includes(" ") ? "" : "，档位未确认"}。`;
}

export function mismatch(requested: string, label?: string, effort?: string) {
  if (!label) return false;
  const [model, level] = label.split(" ");
  return model !== requested || !!(level && effort && effort !== "default" && level.toLowerCase() !== effort);
}

/** A second opinion counts only when Gemini identifies the requested reviewer. */
export function verifiedReviewer(model: string, reply: { reported?: string; effort?: string }) {
  const [name, level] = nativeLabel(reply.reported ?? "")?.split(" ") ?? [];
  return name === model && (!reply.effort || reply.effort === "default" || level?.toLowerCase() === reply.effort);
}
