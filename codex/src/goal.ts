// Goals are Codex's own (`thread/goal/*`): it goes on toward one turn after turn
// by itself, and says how it stands. Here is what the user types of them, and what
// the app keeps beside the conversation for its goal panel and for other agents.

import { resolveLocalized, type LocalizedText } from "@baocode/kernel-sdk";

/** As `thread/goal/updated` tells it, what is used here. */
export interface CodexGoal {
  objective: string;
  status: "active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" | "complete";
  tokensUsed?: number;
  timeUsedSeconds?: number;
}

export type GoalCommand =
  | { action: "status" | "clear" | "pause" | "resume" }
  | { action: "set"; objective: string };

export function parseGoalCommand(text: string): GoalCommand | null {
  const match = /^\/goal(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const objective = (match[1] ?? "").trim();
  const word = objective.toLowerCase();
  if (!word || word === "edit") return { action: "status" };
  if (word === "clear" || word === "off" || word === "none") return { action: "clear" };
  if (word === "pause" || word === "resume") return { action: word };
  return { action: "set", objective };
}

/** Why Codex does not go on, for the panel. */
const WHY: Partial<Record<CodexGoal["status"], LocalizedText>> = {
  paused: { en: "Paused. `/goal resume` goes on.", zh: "已暂停，发 `/goal resume` 继续。" },
  blocked: {
    en: "Codex cannot get further without you. `/goal resume` goes on.",
    zh: "Codex 卡住了，需要你处理；发 `/goal resume` 继续。",
  },
  usageLimited: {
    en: "The usage limit is reached. `/goal resume` goes on.",
    zh: "额度用完了；恢复后发 `/goal resume` 继续。",
  },
  budgetLimited: { en: "Its token budget is used up.", zh: "这个目标的 token 预算用完了。" },
};

/** The record of a goal, `null` once it is cleared, in Claude Code's form. */
export function goalNote(
  objective: string,
  goal: CodexGoal | null,
  locale: string,
): Record<string, unknown> {
  const status = goal?.status;
  const why = status && WHY[status];
  return {
    type: "attachment",
    attachment: {
      type: "goal_status",
      condition: objective,
      met: !goal || status === "complete",
      ...(!goal || status === "active" ? { sentinel: true } : {}),
      ...(why
        ? { [status === "paused" ? "paused" : "failed"]: true, reason: resolveLocalized(why, locale) }
        : {}),
      ...(status === "complete"
        ? { durationMs: (goal!.timeUsedSeconds ?? 0) * 1000, tokens: goal!.tokensUsed ?? 0 }
        : {}),
    },
  };
}

/** The goal last on record, whichever agent had it; `over` once met, given up on or cleared. */
export function keptGoal(
  chain: readonly Record<string, unknown>[],
): { objective: string; over: boolean } | null {
  for (const entry of [...chain].reverse()) {
    const record = entry.attachment as Record<string, unknown> | undefined;
    if (record?.type !== "goal_status" || typeof record.condition !== "string") continue;
    const objective = record.condition.trim();
    if (objective) return { objective, over: record.met === true || record.failed === true };
  }
  return null;
}
