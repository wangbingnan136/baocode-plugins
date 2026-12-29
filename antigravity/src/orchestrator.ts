// The orchestrator: one model plans, another carries out, in one conversation.
//
// agy (1.6.4) takes the two from its `orchestrator` setting in the terminal alone;
// over ACP it has two pairs of Google's. Any other pair is played here by agy's own
// rules: the model is changed between two prompts, and the words below go to
// whoever is next. What they hand over stands in the chat, under a heading.

import { type KernelOption, type LocalizedText, resolveLocalized } from "@baocode/kernel-sdk";
import type { AgyModel } from "./cli.ts";

/** The picker's one row for all pairs, by the name `agy --model` has for it. */
export const ORCHESTRATOR = "gemini-pro-orchestrator";
const ORCHESTRATOR_NEON = "gemini-pro-orchestrator-neon";

/** Who may be which, as Google has it (`orchestrator-model-roles`), the default first. */
export const PLANNERS = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "claude-opus-5-5"];
export const EXECUTORS = ["gemini-helium", "gemini-4-hydrogen", "gemini-4-neon", "claude-sonnet-5-5"];

/** The pairs agy runs by itself over ACP. */
const OWN: Record<string, string> = {
  "gemini-4-neon:xhigh gemini-helium:xhigh": ORCHESTRATOR_NEON,
  "gemini-4-carbon:high gemini-helium:xhigh": ORCHESTRATOR,
};

/** Hand-overs in one turn, each a reading of the whole conversation: more is a quarrel. */
export const MOST_HANDOVERS = 16;
/** Calls of the executor until the planner looks at its work, as agy has it. */
export const REVIEW_AFTER = 30;

/** A model with its thinking level, as agy takes them. */
export interface Seat {
  readonly model: string | null;
  readonly effort: string | null;
}

export interface Seats {
  /** Whose turn it is with every message of the user's. */
  readonly planner: Seat;
  /** Null where one model, or agy itself, does it all. */
  readonly executor: Seat | null;
  /** The two as picked, whoever plays them; null where it is one model. */
  readonly pair: { readonly plan: Seat; readonly back: Seat } | null;
}

export const isOrchestrator = (model: string | null): boolean =>
  model === ORCHESTRATOR || model === ORCHESTRATOR_NEON;

/** `model:effort`, as the picker and the settings name a seat; null for anything else. */
function seatOf(id: unknown, roles: readonly string[], models: readonly AgyModel[] | null): Seat | null {
  const [, model, effort] = /^([^:]+):([^:]+)$/.exec(String(id)) ?? [];
  if (!model || !roles.includes(model)) return null;
  const known = models?.find((m) => m.id === model);
  if (models?.length && !known) return null;
  return { model, effort: !known || known.efforts.includes(effort!) ? effort! : (known.efforts.at(-1) ?? null) };
}

/** Who takes part in a conversation on `model`, `effort` being what is picked beside it. */
export function seatsOf(
  model: string | null,
  effort: string | null,
  config: Record<string, unknown> | undefined,
  models: readonly AgyModel[] | null,
): Seats {
  if (!isOrchestrator(model)) {
    // Of a planner picked before, on the orchestrator.
    return { planner: { model, effort: effort?.includes(":") ? null : effort }, executor: null, pair: null };
  }
  const take = (roles: readonly string[], normal: string, ...ids: unknown[]): Seat => {
    for (const id of [...ids, normal, ...roles.map((role) => `${role}:high`)]) {
      const seat = seatOf(id, roles, models);
      if (seat) return seat;
    }
    return { model, effort: null };
  };
  const planner = take(PLANNERS, "gemini-4-neon:xhigh", effort, model === ORCHESTRATOR_NEON ? null : config?.orchestratorPlanner);
  const executor = take(EXECUTORS, "gemini-helium:xhigh", config?.orchestratorExecutor);
  if (seatName(planner) === seatName(executor)) return { planner, executor: null, pair: null };
  const pair = { plan: executor, back: planner };
  const own = OWN[`${seatName(planner)} ${seatName(executor)}`];
  return own && (!models?.length || models.some((m) => m.id === own))
    ? { planner: { model: own, effort: null }, executor: null, pair }
    : { planner, executor, pair };
}

export function formatEffortLabel(effort: string): string {
  if (!effort) return effort;
  if (effort.toLowerCase() === "xhigh") return "XHigh";
  return effort[0]!.toUpperCase() + effort.slice(1);
}

/** `Neon · XHigh`, `Opus 5.5 · High`. */
export function seatLabel({ model, effort }: Seat, models: readonly AgyModel[] | null): string {
  const label = models?.find((m) => m.id === model)?.label ?? model ?? "";
  return [label.replace(/^(Gemini|Claude) /, ""), formatEffortLabel(effort ?? "")].filter(Boolean).join(" · ");
}

export const seatName = ({ model, effort }: Seat): string => `${model}:${effort}`;

/** Who may plan for a conversation alone, beside the orchestrator's row, where the app says "Effort". */
export function plannerOptions(models: readonly AgyModel[], locale: string): KernelOption[] {
  const planners = PLANNERS.flatMap((id) => models.filter((m) => m.id === id));
  return [
    {
      id: "default",
      label: resolveLocalized({ en: "Planner: as set", zh: "规划：按设置", vi: "Lập kế hoạch: theo cài đặt" }, locale),
      description: "The planning model of the plugin's settings",
    },
    ...planners.flatMap((m) =>
      m.efforts.map((effort) => ({
        id: `${m.id}:${effort}`,
        label: seatLabel({ model: m.id, effort }, models),
        description: "Plans for this conversation",
      })),
    ),
  ];
}

/** A plan goes to the executor, a report back to the planner. */
export type Handing = "plan" | "back";
const HEADINGS: Record<Handing, LocalizedText> = {
  plan: { en: "Plan for the execution model", zh: "交给执行模型的计划", vi: "Kế hoạch cho mô hình thực thi" },
  back: { en: "Back to the planning model", zh: "交回规划模型", vi: "Trả lại cho mô hình lập kế hoạch" },
};

/** What agy's own planner or executor hands over, as it stands in the chat. */
export const handOver = (kind: Handing, text: string, locale: string): string =>
  `## ${resolveLocalized(HEADINGS[kind], locale)}\n\n${text}`;

/** Whether `said`, the last words of a turn, hand over: under `heading`, something. */
export function handsOver(said: string, heading: Handing, locale: string): boolean {
  const line = new RegExp(`^\\s*#{1,6}\\s*\\**${resolveLocalized(HEADINGS[heading], locale)}\\**\\s*[:：]?\\s*$`, "m");
  const at = line.exec(said);
  return at !== null && said.slice(at.index + at[0].length).trim().length > 0;
}

const note = (text: string): string => `<system-reminder>\n${text}\n</system-reminder>`;

/** What whoever is next is told, by agy's own rules for its pairs. */
export function orchestratorNotes(locale: string) {
  const plan = `## ${resolveLocalized(HEADINGS.plan, locale)}`;
  const back = `## ${resolveLocalized(HEADINGS.back, locale)}`;
  return {
    plans: note(`This conversation runs on two models. You are the planning model, the stronger and dearer one: every message of the user's comes to you first. The execution model, faster and cheaper, sees everything said here and carries your plan out.
- A question, a review, an explanation: answer it yourself and stop.
- Anything that does something, however small (an edit, a command with effects, a message sent), is the execution model's. Read, search and run what only observes, no more than the decisions need. An edit is refused to you and ends your turn. A small follow-up needs no study and a plan of a sentence or two.
- Make every decision the task needs. Then end your reply with this heading on a line of its own, and the whole plan below it:
${plan}
Write it for an engineer who is able but cannot ask you: ordered steps, the files and symbols each one touches, the exact changes, how to verify and what that must show, the pitfalls you saw, and a short "Re-plan if:" list of signs that the plan is wrong. Nothing you know that is not there or above reaches the other model. It starts as soon as you stop.
- If the user asked to see or approve the plan first, show it without that heading and stop.`),
    executes: note(`You are the execution model now. Carry out the plan above, in order, without planning it anew, and verify exactly as it says. Then report to the user what you did, what you ran and what it showed.
- Small deviations are yours to fix (a path that moved, a missing import, a flaky test). An edit refused above was refused to the planning model alone: it is yours to make.
- Hand back rather than improvise as soon as a verification has failed twice, something the plan assumed is not so, a choice is open that it did not make, you would do work it did not name, or one of its "Re-plan if:" signs shows. For that, end your reply with this heading on a line of its own, and below it what you found, what is done and verified, and what remains:
${back}
The planning model sees everything and answers with a plan to go on from.`),
    reviews: note(`You are the planning model again: the execution model has handed back with the report above. Compare its work with the plan, and with the user's new message if there is one; read what you need to. Do not carry anything out yourself. Then either
- end your reply with this heading on a line of its own and, below it, the remaining steps, or a corrected plan that says what to undo:
${plan}
- or, if all is done and verified or the user asked to stop, tell the user so without that heading, and stop.`),
    refused: note(`That edit was refused: you are the planning model, and changing things is the execution model's. The user has refused nothing. Go on: finish deciding, and hand the change over with the rest under the heading
${plan}`),
    due: (why: "steps" | "user") => note(`[plan review due] ${why === "steps" ? `You have worked ${REVIEW_AFTER} steps on this plan, and the planning model looks at the work that often.` : "The user has written while you were working: that is for the planning model."} Use no other tool. End your reply now with this heading on a line of its own and, below it, which steps are done, what was verified and what it showed, repeated failures, work outside the plan, and what remains:
${back}`),
  };
}
