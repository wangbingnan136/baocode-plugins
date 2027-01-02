import type {
  KernelOption,
  KernelStatePatch,
  ModelListResult,
} from "@baocode/kernel-sdk";
import type { AgyModelsMap } from "./agy-cli.ts";
import type { StudioRawModelInfo } from "./studio-backend.ts";

const EFFORT_LABELS: Record<string, { label: string; description: string }> = {
  minimal: { label: "Minimal", description: "Minimal thinking budget" },
  low: { label: "Low", description: "Fast replies with light reasoning" },
  medium: { label: "Medium", description: "Balanced reasoning depth" },
  high: { label: "High", description: "Deep reasoning for complex work" },
  xhigh: { label: "Extra High", description: "Maximum reasoning depth" },
};

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh"];

export function normalizeEffortId(raw: string): string | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "extra_high" || lower === "xhigh") return "xhigh";
  if (EFFORT_ORDER.includes(lower)) return lower;
  return null;
}

/**
 * Strips agy's trailing effort suffix (`-low`, `-medium`, `-high`, `-xhigh`)
 * so `gemini-4-neon-high` aligns with AIStudio2API's base ID `gemini-4-neon`.
 */
export function stripEffortSuffix(modelId: string): string {
  return modelId.replace(/-(?:minimal|low|medium|high|xhigh)$/i, "");
}

/**
 * Formats a human-readable label for a base Gemini model ID when the backend
 * only provides a raw slug.
 */
export function formatModelLabel(id: string, rawName?: string): string {
  const clean = rawName?.trim();
  if (clean && clean !== id && !/^models\//i.test(clean)) {
    return clean;
  }
  return id
    .split("-")
    .map((part) => {
      if (/^\d/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

export function buildEffortOptions(levels: readonly string[]): KernelOption[] {
  const normalized = new Set<string>();
  for (const level of levels) {
    const id = normalizeEffortId(level);
    if (id) normalized.add(id);
  }
  const ordered = EFFORT_ORDER.filter((id) => normalized.has(id));
  return ordered.map((id) => ({
    id,
    label: EFFORT_LABELS[id]?.label ?? id,
    description: EFFORT_LABELS[id]?.description,
  }));
}

/**
 * Builds DioCode's `ModelListResult` by intersecting AIStudio2API's available
 * models and thinking levels with what the user's agy CLI actually accepts, so
 * users never pick a model or effort level that agy ACP rejects at runtime.
 */
export function buildStudioModelList(opts: {
  studioModels: readonly StudioRawModelInfo[];
  gatewayModelIds?: readonly string[];
  agyModels?: AgyModelsMap | null;
  showAllAgyModels?: boolean;
  account?: string | null;
}): ModelListResult {
  const options: KernelOption[] = [];
  const effortsByModel: Record<string, KernelOption[]> = {};
  const agyMap = opts.agyModels;
  const details = new Map(opts.studioModels.map(m => [m.id, m]));
  const ids = opts.showAllAgyModels && agyMap
    ? agyMap.keys()
    : opts.gatewayModelIds ?? details.keys();
  for (const id of new Set(ids)) {
    const agy = agyMap?.get(id);
    if (!id || (agyMap && !agy)) continue;
    const model = details.get(id);
    const levels = model?.thinkingLevels ?? [];
    const offered = buildEffortOptions(levels);
    const choices = agy
      ? buildEffortOptions(agy.efforts).filter(e => !levels.length || offered.some(o => o.id === e.id))
      : offered;
    if (levels.length && !choices.length) continue;
    options.push({
      id, label: model ? formatModelLabel(id, model.name) : agy?.label ?? formatModelLabel(id),
      ...(model?.contextLimit ? {description: Math.round(model.contextLimit / 1000) + "K context"} : {}),
    });
    if (choices.length) effortsByModel[id] = choices;
  }
  return {
    models: options,
    ...(Object.keys(effortsByModel).length > 0 ? { effortsByModel } : {}),
    ...(opts.account ? { account: opts.account } : {}),
  };
}

/** Only an explicitly acknowledged value can be marked selected. */
export function filterAcpConfigOptions(
  raw: unknown, allowedBaseIds: ReadonlySet<string> | null, showAllAgyModels: boolean,
): Partial<KernelStatePatch> {
  if (showAllAgyModels || !allowedBaseIds || !Array.isArray(raw)) return {};
  const model = raw.find(item => item?.category === "model" || item?.id === "model");
  if (!Array.isArray(model?.options)) return {};
  const options: KernelOption[] = [];
  for (const e of model.options) {
    const id = e?.value ?? e?.id;
    if (typeof id === "string" && allowedBaseIds.has(stripEffortSuffix(id))) {
      options.push({id, label: e.name ?? e.label ?? id});
    }
  }
  const current = model.currentValue ?? model.value;
  return {model: {options, selected: options.some(o => o.id === current) ? current : null}};
}
