// `/goal`: agy works toward it by itself, over ACP as in the terminal. Each time the
// model would stop it is told to go on (ten times a turn at most), until it says that
// the goal is met. Of all that ACP tells nothing.
//
// What counts, for the app's bar and so here, are the `goal_status` entries of the
// conversation, as Claude Code writes them: whichever model it goes on with, the goal
// is the one they tell of.

type Entry = Readonly<Record<string, unknown>>;

export interface Goal {
  readonly condition: string;
  readonly paused?: boolean;
  /** When it was set, in ms since the epoch. */
  readonly setAt: number;
}

const statusOf = (entry: Entry): Entry | null => {
  const status = entry.type === "attachment" ? (entry.attachment as Entry | null) : null;
  return status?.type === "goal_status" ? status : null;
};

export const isGoalStatus = (entry: Entry): boolean => statusOf(entry) !== null;

/** The goal in effect at the end of `chain`. */
export function goalOf(chain: readonly Entry[]): Goal | null {
  let goal = null as Goal | null;
  for (const entry of chain) {
    const { condition, met, failed, sentinel, paused } = statusOf(entry) ?? {};
    if (typeof condition !== "string" || !condition) continue;
    if (met === true || failed === true) goal = null;
    else if (sentinel === true || paused === true || goal?.condition !== condition) {
      goal = { condition, paused: paused === true, setAt: Date.parse(String(entry.timestamp)) || Date.now() };
    }
  }
  return goal;
}

/** What `/goal <args>` asks for: the goal to set, "" for none any more, null to hear how it stands. */
export const goalAsked = (args: string): string | null =>
  !args ? null : /^(clear|off|none)$/i.test(args) ? "" : args;

/** How the model tells agy that the goal is over: to the letter, anywhere in a reply. */
const OVER = /\s*<!-- GOAL_(COMPLETE|CANCELLED) -->/g;

/** "COMPLETE" or "CANCELLED", if `reply` says so. */
export function goalOver(reply: string): string | null {
  const [first] = reply.matchAll(OVER);
  return first?.[1] ?? null;
}

/** `reply` without that, which the chat hides, but not a notification or a copy. Never empty. */
export function withoutGoalMark(reply: string): string {
  const rest = reply.replace(OVER, "");
  return rest.trim() ? rest : reply;
}

/** agy's note to the model as it has it go on. */
export const GOAL_GOES_ON = "Stop hook blocked termination: You are still working toward the user's goal";

/**
 * `text` that sets no goal. agy takes the word for the command wherever it stands
 * alone, in the history it is told as well, and all of the message for the goal.
 */
export const withoutGoal = (text: string): string => text.replace(/(?<!\S)\/goal(?!\S)/g, "`/goal`");
