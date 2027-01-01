// Goals are Codex's own (`thread/goal/*`): it goes on toward one turn after turn
// by itself, and says how it stands. Here is what the user types of them, and what
// the app keeps beside the conversation for its goal panel and for other agents.

import { resolveLocalized, type LocalizedText } from "@baocode/kernel-sdk";

/** As `thread/goal/updated` tells it, what is used here. */
export interface CodexGoal {
  objective: string;
  status: "active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" | "complete";
  tokenBudget?: number | null;
  updatedAt?: number;
  tokensUsed?: number;
  timeUsedSeconds?: number;
}

export type GoalCommand =
  | { action: "status" | "clear" | "pause" | "resume" }
  | { action: "budget"; tokenBudget: number | null }
  | { action: "invalid" }
  | { action: "set"; objective: string; tokenBudget?: number };

export function parseGoalCommand(text: string): GoalCommand | null {
  const match = /^\/goal(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  const objective = (match[1] ?? "").trim();
  const word = objective.toLowerCase();
  if (!word || word === "edit") return { action: "status" };
  if (word === "clear" || word === "off" || word === "none") return { action: "clear" };
  if (word === "pause" || word === "resume") return { action: word };
  if (word === "budget off") return { action: "budget", tokenBudget: null };
  if (/^(?:--budget|budget)(?:\s|$)/i.test(objective)) {
    const [, raw, task] = /^(?:--budget|budget)\s+(\d+)(?:\s+([^]+))?$/i.exec(objective) ?? [];
    const tokenBudget = Number(raw);
    if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 1) return { action: "invalid" };
    return task ? { action: "set", objective: task, tokenBudget } : { action: "budget", tokenBudget };
  }
  return { action: "set", objective: objective.replace(/^edit\s+/i, "") };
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
      ...(goal?.tokenBudget != null ? { tokenBudget: goal.tokenBudget } : {}),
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

/**
 * After a pause, for Claude Code alone: it knows none, and would work toward the goal as it takes
 * the conversation up. It goes by the last record, the app and the plugins by the last that names a goal.
 */
export const NO_GOAL_ON_CLAUDE = {
  type: "attachment",
  attachment: { type: "goal_status", condition: "", met: true, sentinel: true },
};

/** Why Codex goes on by itself, for the panel: after `round`, or, with none, to look again at what it calls met. */
export function goalCheck(objective: string, locale: string, round?: number): Record<string, unknown> {
  const reason = round === undefined ? {
    en: "Codex says the goal is met, and is now checking all of it once more.",
    zh: "Codex 说做完了，正让它对照目标再复核一遍。",
  } : {
    en: `Round ${round} ended, but Codex does not count the goal as met and began round ${round + 1} by itself. Pause or clear the goal to stop it.`,
    zh: `第 ${round} 轮答完了，但 Codex 认为目标还没达成，自己接着做第 ${round + 1} 轮。想停，点暂停或「清除目标」。`,
  };
  return {
    type: "attachment",
    attachment: { type: "goal_status", condition: objective, met: false, reason: resolveLocalized(reason, locale) },
  };
}

/** The goal last on record, whichever agent had it; `over` once met, given up on or cleared. */
export function keptGoal(
  chain: readonly Record<string, unknown>[],
): { objective: string; over: boolean; paused?: true; tokenBudget?: number; at?: number } | null {
  for (const entry of [...chain].reverse()) {
    const record = entry.attachment as Record<string, unknown> | undefined;
    if (record?.type !== "goal_status" || typeof record.condition !== "string") continue;
    const objective = record.condition.trim();
    if (objective) {
      const at = Date.parse(String(entry.timestamp));
      return {
        objective, over: record.met === true || record.failed === true,
        ...(record.paused === true ? { paused: true } : {}),
        ...(typeof record.tokenBudget === "number" ? { tokenBudget: record.tokenBudget } : {}),
        ...(Number.isFinite(at) ? { at } : {}),
      };
    }
  }
  return null;
}
