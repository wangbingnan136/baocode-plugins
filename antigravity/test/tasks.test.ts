import { describe, expect, test } from "bun:test";
import { processesOf, readWorkflowLog, taskBegun, taskLabel, taskTypeOf } from "../src/tasks.ts";

const ONE = "516c08ca-9984-4307-afe6-d89b4d5446cd";
const TWO = "36d0290c-f7c8-47c7-af1c-4544c7e737ed";

describe("agy's background tasks", () => {
  test("a workflow's log is read by its phases", () => {
    // As agy 1.6.5 wrote it, but for the failure's second line and the odd label.
    const log = readWorkflowLog(
      `- [phase] List\n- listing\n- [agent:self] scout: running (${ONE})\n- [phase] Work\n- working\n- on it\n- [agent:research] a: b [c]: error (${TWO}): agent "x": the agent ended\nwithout calling finish\n`,
    );
    expect(log.phase).toBe("Work");
    expect(log.lines).toEqual(["[phase] List", "listing", "[phase] Work", "working", "on it"]);
    expect(log.agents).toEqual([
      { type: "self", label: "scout", state: "running", convId: ONE, said: null, phase: "List" },
      { type: "research", label: "a: b [c]", state: "error", convId: TWO, said: 'agent "x": the agent ended\nwithout calling finish', phase: "Work" },
    ]);
    expect(readWorkflowLog(`- [agent:self] left: done (${ONE}): "1"\n`).agents[0]).toMatchObject({ state: "done", said: '"1"', phase: null });
    expect(readWorkflowLog("")).toEqual({ phase: null, agents: [], lines: [] });
  });

  test("a task's process is found among agy's own, and nobody else's", () => {
    const ps = `
  100     1 /Applications/agy acp
  201   100 zsh -c sleep 71 && echo one
  202   201 sleep 71
  203   100 sleep 72
  204   100 /Library/Python -m http.server 48211 --bind 127.0.0.1
  205   100 node /plugins/agy-fast/mcp-server.mjs
  206   100 /cache/python3 -I -X utf8 -c import sys
  207   100 htop
  301     1 sleep 72
`;
    const of = (command: string, tool = "Bash") => processesOf(ps, 100, tool, command);
    expect(of("sleep 71 && echo one")).toEqual([201]);
    expect(of("cd /tmp && sleep 72")).toEqual([203]);
    expect(of('/usr/bin/python3 -m "http.server" 48211 --bind 127.0.0.1')).toEqual([]);
    expect(of('/Library/Python -m "http.server" 48211 --bind 127.0.0.1')).toEqual([204]);
    expect(of("exec htop")).toEqual([207]);
    expect(of("npm run dev")).toEqual([]);
    expect(of("sleep 720")).toEqual([]);
    expect(of("other 72")).toEqual([]);
    expect(of("")).toEqual([]);
    expect(of("", "Workflow")).toEqual([206]);
    expect(processesOf("", 100, "Bash", "sleep 72")).toEqual([]);
  });

  test("only what agy leaves running is a task", () => {
    expect(["Bash", "Schedule", "Workflow", "Read", "toString"].map(taskTypeOf)).toEqual(["local_bash", "local_schedule", "local_workflow", null, null]);
    expect(taskBegun("Bash", "t1", "/x.log")).toBe("Command running in background with ID: t1. Output is being written to: /x.log");
    expect(taskBegun("Schedule", "t1", "/x.log")).toBe("Scheduled in the background with ID: t1.");
    expect(taskLabel("Schedule", { cron: "0 9 * * *", prompt: "Look" })).toBe("0 9 * * * · Look");
    expect(taskLabel("Schedule", { duration_seconds: 90 })).toBe("90 s");
    expect(taskLabel("Workflow", { name: "Review" })).toBe("Review");
    expect(taskLabel("Bash", { command: "ls" })).toBeNull();
  });
});
