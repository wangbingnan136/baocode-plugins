// What agy keeps going by itself: a command left running, a timer, a workflow. In its
// terminal `/tasks` lists them together. Over ACP each is a tool call that does not end,
// and where it stands is in agy's own files alone.

/** The tools whose calls go on as tasks, by their names in the app, and what the app calls each. */
const TASK_TYPES = { Bash: "local_bash", Schedule: "local_schedule", Workflow: "local_workflow" } as const;

export const taskTypeOf = (tool: string): string | null =>
  Object.hasOwn(TASK_TYPES, tool) ? TASK_TYPES[tool as keyof typeof TASK_TYPES] : null;

/** What the app's list of tasks calls it; null for a command, which has words of its own. */
export function taskLabel(tool: string, input: Record<string, unknown>): string | null {
  if (tool === "Workflow") return String(input.name ?? tool);
  if (tool !== "Schedule") return null;
  return [input.cron ?? `${input.duration_seconds} s`, input.prompt].filter(Boolean).join(" · ");
}

/** What the model is told of one that goes on, for the call to have an answer. */
export function taskBegun(tool: string, taskId: string, logPath: string | null): string {
  if (tool === "Schedule") return `Scheduled in the background with ID: ${taskId}.`;
  const what = tool === "Workflow" ? "Workflow" : "Command";
  return `${what} running in background with ID: ${taskId}.${logPath ? ` Output is being written to: ${logPath}` : ""}`;
}

export interface WorkflowAgent {
  readonly label: string;
  readonly type: string;
  readonly state: "running" | "done" | "error";
  readonly convId: string;
  /** Its answer, or why it failed. */
  readonly said: string | null;
  /** The phase the script was in as it started the agent. */
  readonly phase: string | null;
}

export interface WorkflowLog {
  readonly phase: string | null;
  readonly agents: readonly WorkflowAgent[];
  /** The phases, and what the script itself wrote. */
  readonly lines: readonly string[];
}

const AGENT_ENTRY = /^\[agent:([^\]]*)\] ([^]*?): (\w[\w ]*) \(([0-9a-f-]{36})\)(?:: ([^]*))?$/i;

/** A workflow's log as agy (1.6.5) keeps it: by phases, in each what the script wrote, then its agents as they stand. */
export function readWorkflowLog(text: string): WorkflowLog {
  let phase: string | null = null;
  const agents: WorkflowAgent[] = [];
  const lines: string[] = [];
  for (const entry of `\n${text.trimEnd()}`.split("\n- ").slice(1)) {
    const agent = AGENT_ENTRY.exec(entry);
    if (agent) {
      const [, type, label, state, convId, said] = agent as unknown as string[];
      agents.push({
        type,
        label,
        convId,
        phase,
        said: said ?? null,
        state: state === "done" ? "done" : /error|fail|cancel/i.test(state) ? "error" : "running",
      });
      continue;
    }
    phase = /^\[phase\] ([^]*)$/.exec(entry)?.[1] ?? phase;
    lines.push(entry);
  }
  return { phase, agents, lines };
}

const plain = (text: string): string => text.replace(/["'\\]/g, "").replace(/\s+/g, " ").trim();

/**
 * The processes of agy's (`agy` its pid) that may be the task's, the oldest first, from
 * what `ps -o pid=,ppid=,command=` lists. A command runs in the shell, which gives way to
 * the last program of it; a workflow is a Python of agy's own, fed its script.
 */
export function processesOf(ps: string, agy: number, tool: string, command: string): number[] {
  const wanted = plain(command);
  return ps
    .split("\n")
    .flatMap((line) => {
      const [, pid, parent, what] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
      if (Number(parent) !== agy) return [];
      if (tool === "Workflow") return / -I -X utf8 -c\b/.test(what) ? [Number(pid)] : [];
      const [program = "", ...rest] = plain(what).split(" ");
      const args = rest.join(" ");
      return wanted !== "" && (args ? args.includes(wanted) || wanted.includes(args) : wanted.endsWith(program.split("/").at(-1)!))
        ? [Number(pid)]
        : [];
    })
    .sort((a, b) => a - b);
}

/** Asks agy to end a task there is no process to end of: `manage_task` is the one way it has. */
export const askToStop = (taskId: string, what: string, atWork: boolean): string => `<system-reminder>
The user pressed Stop on your background task "${what}" (TaskId ${taskId}). End it now with manage_task, Action "kill", and do not start it again. ${
  atWork ? "Then go on with what you were doing." : "Then say in one short sentence, in the user's language, that it has stopped."
}
</system-reminder>`;

/** That a task ended by the user's hand, which looks like a failure to the model. */
export const stoppedByUser = (what: string): string =>
  `The user stopped your background task "${what}". It did not fail by itself: do not start it again unless they ask.`;
