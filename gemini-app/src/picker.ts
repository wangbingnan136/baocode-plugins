import type { KernelSessionContext } from "@baocode/kernel-sdk";
import { efforts } from "./effort";
import { contextChoices, sizes, threshold } from "./handoff";
import { modelNames } from "./model";

// The composer asks for this before it has created a session or chosen a mode.
const levels = efforts.map(({ value, name }) => ({ id: value, label: name }));
export const picker = {
  models: modelNames.map(name => ({ id: name, label: name })),
  defaultEfforts: levels,
  effortsByModel: Object.fromEntries(modelNames.map(name => [name, levels])),
  defaultContexts: contextChoices,
};

export function picked({ settings, effort, autocompact }: Pick<KernelSessionContext, "settings" | "effort" | "autocompact">) {
  const level = efforts.find(item => item.value === (settings.effort ?? effort))?.value;
  const raw = settings.contextSize ?? settings.context ?? String(autocompact ?? "");
  const size = sizes.find(id => id === raw || (id !== "default" && String(threshold(id)) === raw));
  return { ...(level && { effort: level }), ...(size && { contextSize: size }) };
}

/** Only chat mode has levels, so to pick one is to pick chat mode. A conversation stays in the mode it began in. */
export function useEditor(resume: string | undefined, mode: unknown, effort = "default") {
  if (resume) return resume.startsWith("code-");
  return mode === "code" || effort !== "default";
}
