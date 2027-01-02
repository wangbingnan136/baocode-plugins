import type { KernelSessionContext } from "@baocode/kernel-sdk";
import { contextChoices, sizes, threshold } from "./handoff";
import { modelNames } from "./model";

export const picker = {
  models: modelNames.map(name => ({ id: name, label: name })),
  defaultContexts: contextChoices,
};

export function picked({ settings, autocompact }: Pick<KernelSessionContext, "settings" | "autocompact">) {
  const raw = settings.contextSize ?? settings.context ?? String(autocompact ?? "");
  const size = sizes.find(id => id === raw || (id !== "default" && String(threshold(id)) === raw));
  return size ? { contextSize: size } : {};
}
