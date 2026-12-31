import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSessionEmitter,
  type KernelCommand,
  type KernelEvent,
  type KernelHostContext,
  type KernelSession,
  type KernelSessionContext,
  type KernelStatePatch,
} from "@baocode/kernel-sdk";
import plugin from "../src/index.ts";
import { keptGoal, parseGoalCommand } from "../src/goal.ts";
import {
  expandBriefCommand,
  findDollarSkillMentions,
  parseSkillsListResponse,
} from "../src/skills.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

function fixtureScript(): string {
  return String.raw`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
let held;
const send = (obj) => {
  const line = JSON.stringify(obj) + "\n";
  if (held) held.push(line);
  else process.stdout.write(line);
};
// With SAME_BREATH, what \`tell\` sends and the turn that begins on it arrive as one, as to a client that was busy.
const inOneBreath = (tell) => {
  if (!process.env.SAME_BREATH || held) return tell();
  held = [];
  tell();
  const all = held.join("");
  held = undefined;
  process.stdout.write(all);
};
let mainTid;
let counter = 0;
let mainTurnCount = 0;
let running = null;
let ownTurns = 0;
let delayedInterrupt;
let goal = process.env.THREAD_GOAL ? JSON.parse(process.env.THREAD_GOAL) : null;
const event = (threadId, method, params) => send({ method, params: { threadId, ...params } });
const over = (tid, status = "completed", id = running) => inOneBreath(() => {
  event(tid, "turn/completed", { turn: { id, status } });
  if (id !== running) return;
  running = null;
  if (status === "completed") goOn(tid);
});
const tellGoal = (tid) => event(tid, goal ? "thread/goal/updated" : "thread/goal/cleared", goal ? { goal } : {});
const claim = (tid) => {
  goal = { ...goal, status: "complete", tokensUsed: 500, timeUsedSeconds: 7 };
  tellGoal(tid);
  appendFileSync(process.env.TEST_LOG, JSON.stringify({ method: "called met" }) + "\n");
};
// As the real one: turn after turn by itself while a goal is active. It is called met in the second, and in each
// one after it; with SECOND_LOOK_FINDS not in the third.
const goOn = (tid) => process.env.SAME_BREATH ? begin(tid) : setTimeout(begin, 5, tid);
const begin = (tid) => {
  if (goal?.status !== "active" || running) return;
  running = "own-" + (++ownTurns);
  event(tid, "turn/started", { turn: { id: running } });
  if (ownTurns === 2) delayedInterrupt?.();
  if (process.env.STALL_OWN_TURNS) return;
  const finish = () => {
    if (ownTurns >= 2 && !(process.env.SECOND_LOOK_FINDS && ownTurns === 3)) claim(tid);
    over(tid);
  };
  setTimeout(finish, 200); // A model takes its time.
};
let skillsPhase = 0;

for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  const { method, params, id, result } = msg;
  appendFileSync(process.env.TEST_LOG, JSON.stringify({ method, params, id, result }) + "\n");
  const reply = (r) => send({ id, result: r });
  const fail = (code, message) => send({ id, error: { code, message } });
  if (id == null) continue;
  if (!method) continue;

  switch (method) {
    case "initialize":
      reply({});
      break;
    case "model/list":
      reply({ data: [{ model: "gpt-test", isDefault: true, supportedReasoningEfforts: [] }] });
      break;
    case "mcpServerStatus/list":
      reply({ data: [] });
      break;
    case "skills/extraRoots/set":
      reply({});
      break;
    case "skills/list": {
      const serverSkills = process.env.SERVER_SKILLS ? JSON.parse(process.env.SERVER_SKILLS) : [];
      const extraAfterReload = process.env.RELOAD_SKILLS ? JSON.parse(process.env.RELOAD_SKILLS) : [];
      const list = params?.forceReload && extraAfterReload.length ? extraAfterReload : serverSkills;
      reply({ data: [{ cwd: params?.cwds?.[0] ?? process.cwd(), skills: list }] });
      break;
    }
    case "thread/start": {
      mainTid = "thread-" + (++counter);
      reply({ thread: { id: mainTid } });
      break;
    }
    case "thread/resume":
      reply({ thread: { id: params.threadId } });
      if (goal) tellGoal(params.threadId);
      goOn(params.threadId);
      break;
    case "thread/settings/update":
      reply({});
      break;
    case "thread/unsubscribe":
      reply({ status: "unsubscribed" });
      break;
    case "thread/goal/get":
      reply({ goal });
      break;
    case "thread/goal/set":
      if (process.env.MET_FOR_GOOD && goal?.status === "complete") { fail(-32600, "goal is complete"); break; }
      goal = { ...goal, objective: params.objective ?? goal.objective, status: params.status, tokenBudget: params.tokenBudget ?? goal?.tokenBudget };
      inOneBreath(() => {
        reply({ goal });
        tellGoal(params.threadId);
        goOn(params.threadId);
      });
      break;
    case "thread/goal/clear":
      goal = null;
      reply({ cleared: true });
      if (process.env.LATE_GOAL_CLEAR) await Bun.sleep(40);
      tellGoal(params.threadId);
      break;
    case "turn/steer":
      if (process.env.REJECT_STEER) {
        fail(-32600, "turn closing");
        const rejected = running;
        setTimeout(() => over(params.threadId, "completed", rejected), 70);
        break;
      }
      if (!running) { fail(-32600, "no active turn to steer"); break; }
      reply({ turnId: running });
      over(params.threadId);
      break;
    case "turn/interrupt":
      if (process.env.LATE_GOAL_NEWS && goal) tellGoal(params.threadId);
      reply({});
      if (params?.threadId && params?.turnId) {
        const finish = () => over(params.threadId, "interrupted", params.turnId);
        if (process.env.DELAY_FIRST_INTERRUPT && params.turnId === "own-1") delayedInterrupt = finish;
        else setTimeout(finish, 15);
      }
      break;
    case "turn/start": {
      const tid = params.threadId;
      const hasSkillInput = Array.isArray(params.input) && params.input.some((i) => i.type === "skill");
      if (process.env.REJECT_SKILL_INPUT && hasSkillInput) {
        fail(-32602, "unknown variant skill in UserInput");
        break;
      }

      const turnId = params.clientUserMessageId || ("main-turn-" + (++mainTurnCount));
      mainTurnCount++;
      const text = params.input?.[0]?.text ?? "";
      running = turnId;
      reply({ turn: { id: turnId } });
      event(tid, "turn/started", { turn: { id: turnId } });
      if (text.startsWith("ask")) {
        const item = {
          type: "agentMessage", id: "asked", text: "Which colour?\n- Red", delivery: "async",
          questions: [{ title: "Which colour?", options: ["Red", "Blue"] }, { title: "Why?", options: null }],
        };
        event(tid, "item/started", { turnId, item });
        event(tid, "item/completed", { turnId, item });
        if (text === "ask and work") break;
      }

      if (text.includes("trigger-skills-changed")) {
        skillsPhase++;
        send({ method: "skills/changed", params: {} });
      }
      if (text.includes("stall-main-turn")) {
        break;
      }
      if (process.env.CLAIM_FIRST) {
        setTimeout(() => {
          claim(tid);
          if (process.env.CLAIM_FIRST !== "and stall") over(tid);
        }, 40);
        break;
      }

      event(tid, "thread/tokenUsage/updated", {
        turnId,
        tokenUsage: {
          modelContextWindow: 65536,
          total: { inputTokens: 100 * mainTurnCount, outputTokens: 20 * mainTurnCount, totalTokens: 120 * mainTurnCount },
          last: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        },
      });
      event(tid, "item/completed", {
        turnId,
        item: {
          type: "agentMessage",
          id: "msg-" + mainTurnCount,
          text: "Worked iteration " + mainTurnCount,
        },
      });
      over(tid);
      break;
    }
    default:
      fail(-32601, "unimplemented");
  }
}
`;
}

async function setupFixture(opts: {
  sessionOverrides?: Partial<KernelSessionContext>;
  extraEnv?: Record<string, string | undefined>;
  initialChain?: Record<string, unknown>[];
  setupFiles?: (dirs: { root: string; cwd: string; home: string; pluginDataDir: string }) => void;
  isRemote?: boolean;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "bao-codex-sg-"));
  const cwd = join(root, "repo");
  const home = join(root, "home");
  const pluginDataDir = join(root, "plugin-data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(pluginDataDir, { recursive: true });
  opts.setupFiles?.({ root, cwd, home, pluginDataDir });

  const binaryPath = join(root, "fake-codex.ts");
  const logFile = join(root, "requests.jsonl");
  writeFileSync(binaryPath, `#!${process.execPath}\n${fixtureScript()}`, { mode: 0o755 });
  writeFileSync(logFile, "");

  const storedNotes: Array<{ op: string; note: Record<string, unknown> }> = [];
  const chain: Record<string, unknown>[] = [...(opts.initialChain ?? [])];

  const host = {
    config: { binaryPath },
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TEST_LOG: logFile,
      ...opts.extraEnv,
    },
    pluginDataDir,
    hostInfo: {
      isRemote: Boolean(opts.isRemote),
      platform: process.platform,
      arch: process.arch,
    },
    log() {},
    storeNote(_instanceId: string, note: Record<string, unknown>, op = "note") {
      storedNotes.push({ op, note });
      if (op === "append") {
        chain.push({ ...note, timestamp: new Date().toISOString() });
      }
    },
    async readStoreChain() {
      return { chain };
    },
  } as unknown as KernelHostContext;

  const events: KernelEvent[] = [];
  const states: KernelStatePatch[] = [];
  const emit = createSessionEmitter(
    (e) => events.push(e),
    (s) => states.push(s),
  );

  const session: KernelSession = await plugin.createSession({
    host,
    instanceId: "inst-1",
    cwd,
    settings: {},
    mcpServers: [],
    sdkServers: [],
    emit,
    hostInfo: host.hostInfo,
    async beforeEdit() {},
    async afterEdit() {},
    ...opts.sessionOverrides,
  } as KernelSessionContext);

  cleanup.push(async () => {
    await session.dispose?.();
    rmSync(root, { recursive: true, force: true });
  });

  const requests = (method?: string) =>
    readFileSync(logFile, "utf8")
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line))
      .filter((msg) => method === undefined || msg.method === method);

  const latestCommands = (): KernelCommand[] => {
    for (let i = states.length - 1; i >= 0; i--) {
      if (states[i]!.commands) return states[i]!.commands!;
    }
    return [];
  };

  const notices = () =>
    events
      .filter((e) => (e.type === "itemUpserted" || e.type === "itemCompleted") && e.item?.t === "notice")
      .map((e) => (e as { item: { kind: string; text: string } }).item);

  return {
    root,
    cwd,
    home,
    pluginDataDir,
    session,
    host,
    emit,
    events,
    states,
    storedNotes,
    requests,
    latestCommands,
    notices,
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(15);
  expect(predicate()).toBe(true);
}

describe("Codex skills helpers", () => {
  test("parses skills/list response, filters disabled, and extracts interface metadata", () => {
    const parsed = parseSkillsListResponse({
      data: [
        {
          cwd: "/repo",
          skills: [
            {
              name: "documents:documents",
              description: "Long description",
              interface: {
                displayName: "Documents",
                shortDescription: "Edit Word files",
                defaultPrompt: "Use $documents.",
              },
              path: "/skills/documents/SKILL.md",
              scope: "user",
              enabled: true,
            },
            {
              name: "disabled-one",
              description: "Should be skipped",
              path: "/skills/disabled/SKILL.md",
              enabled: false,
            },
          ],
        },
      ],
    });
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      name: "documents:documents",
      displayName: "Documents",
      description: "Edit Word files",
      defaultPrompt: "Use $documents.",
      path: "/skills/documents/SKILL.md",
      source: "server",
    });
  });

  test("expands brief commands with frontmatter stripping and argument placeholders", () => {
    const dir = mkdtempSync(join(tmpdir(), "bao-brief-cmd-"));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "SKILL.md");
    writeFileSync(
      file,
      [
        "---",
        "name: deploy-check",
        "description: Check deploy",
        "---",
        "Dir=${CLAUDE_SKILL_DIR} Root=${CLAUDE_PLUGIN_ROOT} Session=${CLAUDE_SESSION_ID}",
        "First=$1 Second=$2 All=$ARGUMENTS",
      ].join("\n"),
    );
    const expanded = expandBriefCommand(
      {
        name: "deploy-check",
        path: file,
        isSkill: true,
        pluginRoot: "/plugins/demo",
      },
      'prod "us east"',
      "sess-42",
      true,
    );
    expect(expanded).toContain(`Base directory for this skill: ${dir}`);
    expect(expanded).toContain(`Dir=${dir} Root=/plugins/demo Session=sess-42`);
    expect(expanded).toContain('First=prod Second=us east All=prod "us east"');
    expect(expanded).not.toContain("description: Check deploy");

    const remoteFallback = expandBriefCommand(
      { name: "deploy-check", path: "/remote/SKILL.md", isSkill: true },
      "staging",
      "sess-42",
      false,
    );
    expect(remoteFallback).toBe(
      "Follow the instructions in /remote/SKILL.md for /deploy-check.\n\nARGUMENTS: staging",
    );
  });

  test("finds inline $skill mentions including colon short-names", () => {
    const found = findDollarSkillMentions("Please use $pdf and $caasm-build on this repo", [
      { name: "pdf:pdf", description: "", path: "/a/pdf/SKILL.md", source: "server" },
      { name: "caasm-build", description: "", path: "/a/caasm/SKILL.md", source: "server" },
    ]);
    expect(found.map((s) => s.name)).toEqual(["pdf:pdf", "caasm-build"]);
  });
});

describe("Codex goal helpers", () => {
  test("parses /goal and its words", () => {
    for (const [text, action] of Object.entries({
      "/goal": "status", "/goal edit": "status", "/goal clear": "clear", "/goal OFF": "clear",
      "/goal none": "clear", "/goal pause": "pause", " /goal Resume ": "resume",
    })) expect(parseGoalCommand(text)).toEqual({ action } as never);
    expect(parseGoalCommand("/goal make all\ntests pass")).toEqual({
      action: "set", objective: "make all\ntests pass",
    });
    expect(parseGoalCommand("/goalie foo")).toBeNull();
    expect(parseGoalCommand("/goal edit Revised")).toEqual({ action: "set", objective: "Revised" });
    expect(parseGoalCommand("/goal --budget 100 Check")).toEqual({ action: "set", objective: "Check", tokenBudget: 100 });
    expect(parseGoalCommand("/goal budget off")).toEqual({ action: "budget", tokenBudget: null });
    expect(parseGoalCommand("/goal budget -1")).toEqual({ action: "invalid" });
  });

  test("the goal last on record counts, whichever agent wrote it", () => {
    const note = (condition: string, more: object) => ({
      type: "attachment", attachment: { type: "goal_status", condition, met: false, ...more },
    });
    const set = note("A", { sentinel: true });
    const kept = (...chain: Record<string, unknown>[]) => keptGoal([...chain, { type: "user" }]);
    expect(kept()).toBeNull();
    expect(kept(set)).toEqual({ objective: "A", over: false });
    expect(kept(set, note("A", { reason: "Not yet" }))).toEqual({ objective: "A", over: false });
    expect(kept(set, note("A", { met: true }))).toEqual({ objective: "A", over: true });
    expect(kept(set, note("A", { failed: true }))).toEqual({ objective: "A", over: true });
    expect(kept(note("Old", { met: true }), set)).toEqual({ objective: "A", over: false });
  });
});

describe("Codex session skills integration", () => {
  test("discovers local skills + brief commands immediately on create, respects ownPrompt, and refreshes on skills/list and skills/changed", async () => {
    const tmpBriefDir = mkdtempSync(join(tmpdir(), "bao-brief-test-"));
    cleanup.push(async () => rmSync(tmpBriefDir, { recursive: true, force: true }));
    const briefSkillPath = join(tmpBriefDir, "claude-cmd.md");
    writeFileSync(briefSkillPath, "---\ndescription: Claude cmd\n---\nDo $ARGUMENTS");

    const env = await setupFixture({
      setupFiles: ({ cwd, home }) => {
        const repoSkillDir = join(cwd, ".agents", "skills", "caasm-upgrade");
        mkdirSync(join(repoSkillDir, "agents"), { recursive: true });
        writeFileSync(
          join(repoSkillDir, "SKILL.md"),
          "---\nname: caasm-upgrade\ndescription: Build FOBrain package\n---\nRun build script.",
        );
        writeFileSync(
          join(repoSkillDir, "agents", "openai.yaml"),
          'interface:\n  display_name: "CAASM 升级包"\n  short_description: "在本地构建并校验升级包"\n',
        );
        const userSkillDir = join(home, ".agents", "skills", "my-user-skill");
        mkdirSync(userSkillDir, { recursive: true });
        writeFileSync(
          join(userSkillDir, "SKILL.md"),
          "---\nname: my-user-skill\ndescription: User helper\n---\nHelper body.",
        );
      },
      sessionOverrides: {
        brief: {
          files: [],
          skills: [],
          commands: [
            { name: "claude-helper", description: "Bridged Claude command", path: briefSkillPath },
            { name: "goal", description: "Attempted builtin shadow", path: briefSkillPath },
          ],
        },
      },
      extraEnv: {
        SERVER_SKILLS: JSON.stringify([
          {
            name: "server-skill",
            description: "From Codex app-server",
            path: "/server/skills/server-skill/SKILL.md",
            scope: "system",
            enabled: true,
          },
        ]),
        RELOAD_SKILLS: JSON.stringify([
          {
            name: "server-skill",
            description: "From Codex app-server",
            path: "/server/skills/server-skill/SKILL.md",
            scope: "system",
            enabled: true,
          },
          {
            name: "reloaded-skill",
            description: "Appeared after skills/changed",
            path: "/server/skills/reloaded-skill/SKILL.md",
            scope: "user",
            enabled: true,
          },
        ]),
      },
    });

    // Available synchronously on session/create before app-server even connects.
    const initialNames = env.latestCommands().map((c) => c.name);
    expect(env.latestCommands().find((c) => c.name === "goal")).toMatchObject({
      subcommands: ["pause", "resume", "edit", "clear", "budget"],
    });
    expect(initialNames).toContain("skill");
    expect(initialNames).toContain("caasm-upgrade");
    expect(initialNames).toContain("my-user-skill");
    expect(initialNames).toContain("claude-helper");
    // Builtin /goal must not be shadowed.
    expect(env.latestCommands().find((c) => c.name === "goal")?.description).not.toContain(
      "Attempted builtin shadow",
    );

    // Connect and verify skills/list + skills/changed live updates.
    await env.session.send({ id: "t1", text: "trigger-skills-changed" }, env.emit);
    await waitUntil(() => env.latestCommands().some((c) => c.name === "reloaded-skill"));
    expect(env.latestCommands().map((c) => c.name)).toContain("server-skill");
    expect(env.latestCommands().map((c) => c.name)).toContain("reloaded-skill");

    // ownPrompt hides bridged brief commands.
    const isolated = await setupFixture({
      sessionOverrides: {
        brief: {
          ownPrompt: true,
          files: [],
          skills: [],
          commands: [{ name: "hidden-cmd", description: "Hidden", path: briefSkillPath }],
        },
      },
    });
    expect(isolated.latestCommands().map((c) => c.name)).not.toContain("hidden-cmd");
  });

  test("registers ambient ~/.codex/skills and plugins/cache via skills/extraRoots/set for isolated multi-account CODEX_HOME", async () => {
    let ambientSkills = "";
    let ambientPlugins = "";
    const env = await setupFixture({
      setupFiles: ({ home, pluginDataDir }) => {
        ambientSkills = join(home, ".codex", "skills");
        ambientPlugins = join(home, ".codex", "plugins", "cache");
        mkdirSync(ambientSkills, { recursive: true });
        mkdirSync(ambientPlugins, { recursive: true });

        // Configure an isolated account slot under pluginDataDir.
        const slotHome = join(pluginDataDir, "accounts", "acct-1", "codex-home");
        mkdirSync(slotHome, { recursive: true });
        writeFileSync(
          join(pluginDataDir, "accounts.json"),
          JSON.stringify({
            version: 1,
            activeAccountId: "acct-1",
            balanceStrategy: "manual",
            accounts: [
              {
                id: "acct-1",
                label: "Test",
                email: "a@example.com",
                plan: "plus",
                fingerprint: "fp1",
                enabled: true,
                quotaGroups: [],
                quotaUpdatedAt: null,
                limitedUntil: null,
                error: null,
                status: "ready",
                createdAt: 1,
                updatedAt: 1,
              },
            ],
          }),
        );
      },
      sessionOverrides: { accountId: "acct-1" },
    });

    await env.session.send({ id: "t-extra", text: "hello" }, env.emit);
    await waitUntil(() => env.requests("skills/extraRoots/set").length > 0);
    const setReq = env.requests("skills/extraRoots/set")[0];
    expect(setReq.params.extraRoots).toContain(ambientSkills);
    expect(setReq.params.extraRoots).toContain(ambientPlugins);
  });

  test("invokes Codex native skills via /name, /skill name, displayName, and $name, and falls back inline on older CLI", async () => {
    let skillFile = "";
    const env = await setupFixture({
      setupFiles: ({ cwd }) => {
        const dir = join(cwd, ".agents", "skills", "caasm-upgrade");
        mkdirSync(join(dir, "agents"), { recursive: true });
        skillFile = join(dir, "SKILL.md");
        writeFileSync(skillFile, "---\nname: caasm-upgrade\ndescription: Build pkg\n---\nRun ./build.sh");
        writeFileSync(
          join(dir, "agents", "openai.yaml"),
          'interface:\n  display_name: "CAASM 升级包"\n  short_description: "构建升级包"\n',
        );
      },
    });

    // Bare /skill lists available skills without calling Codex turn/start.
    await env.session.send({ id: "t-list", text: "/skill" }, env.emit);
    expect(env.requests("turn/start")).toHaveLength(0);
    expect(env.notices().some((n) => n.text.includes("/caasm-upgrade"))).toBe(true);

    // Direct /<skill>, /skill <displayName>, and inline $<skill>.
    await env.session.send({ id: "t-slash", text: "/caasm-upgrade release-1" }, env.emit);
    await env.session.send({ id: "t-display", text: "/skill CAASM 升级包 release-2" }, env.emit);
    await env.session.send({ id: "t-dollar", text: "Please run $caasm-upgrade now" }, env.emit);

    const turns = env.requests("turn/start");
    expect(turns).toHaveLength(3);
    for (const t of turns) {
      expect(t.params.input).toContainEqual({
        type: "skill",
        name: "caasm-upgrade",
        path: skillFile,
      });
    }
    expect(turns[0].params.input[0].text).toContain("release-1");
    expect(turns[1].params.input[0].text).toContain("release-2");
    expect(turns[2].params.input[0].text).toBe("Please run $caasm-upgrade now");

    // Older CLI that rejects `{ type: "skill" }` transparently falls back to inline expansion.
    const legacy = await setupFixture({
      setupFiles: ({ cwd }) => {
        const dir = join(cwd, ".agents", "skills", "legacy-skill");
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "SKILL.md"),
          "---\nname: legacy-skill\ndescription: Legacy\n---\nFollow legacy step 1.",
        );
      },
      extraEnv: { REJECT_SKILL_INPUT: "1" },
    });
    await legacy.session.send({ id: "t-leg", text: "/legacy-skill do-it" }, legacy.emit);
    const legacyTurns = legacy.requests("turn/start");
    expect(legacyTurns).toHaveLength(2);
    expect(legacyTurns[1].params.input.some((i: { type: string }) => i.type === "skill")).toBe(false);
    expect(legacyTurns[1].params.input[0].text).toContain("Follow legacy step 1.");
    expect(legacyTurns[1].params.input[0].text).toContain("do-it");
  });

  test("expands brief slash commands inline with arguments", async () => {
    const tmpCmdDir = mkdtempSync(join(tmpdir(), "bao-cmd-test-"));
    cleanup.push(async () => rmSync(tmpCmdDir, { recursive: true, force: true }));
    const cmdFile = join(tmpCmdDir, "review-pr.md");
    writeFileSync(cmdFile, "---\ndescription: Review PR\n---\nInspect PR #$1 carefully.");

    const env = await setupFixture({
      sessionOverrides: {
        brief: {
          files: [],
          skills: [],
          commands: [{ name: "review-pr", description: "Review PR", path: cmdFile, isSkill: false }],
        },
      },
    });
    await env.session.send({ id: "t-cmd", text: "/review-pr 123" }, env.emit);
    const turns = env.requests("turn/start");
    expect(turns).toHaveLength(1);
    expect(turns[0].params.input[0].text).toBe("Inspect PR #123 carefully.");
  });
});

const goalRecord = (condition: string, more: object) => ({
  type: "attachment", attachment: { type: "goal_status", condition, met: false, ...more },
});
const records = (env: Awaited<ReturnType<typeof setupFixture>>) => env.storedNotes.map((n) => n.note.attachment as Record<string, any>);
/** Those of a goal; the other is for Claude Code alone (see `NO_GOAL_ON_CLAUDE`). */
const kept = (env: Awaited<ReturnType<typeof setupFixture>>) => records(env).filter((record) => record.condition);
const over = (env: Awaited<ReturnType<typeof setupFixture>>, id: string) =>
  env.events.flatMap((e) => (e.type === "turnEnded" && e.turnId === id ? [e.interrupted] : []));

describe("Codex's own goals", () => {
  test("Codex goes on by itself, in one turn here, until the goal is met, and looks again before it is over", async () => {
    const env = await setupFixture();
    await env.session.send({ id: "ask", text: "/goal" }, env.emit);
    expect(env.notices().at(-1)?.text).toBe("No goal set");
    await env.session.send({ id: "goal", text: "/goal All tests pass" }, env.emit);
    expect(env.requests("turn/start").map((r) => r.params.input[0].text)).toEqual(["All tests pass"]);
    expect(env.requests("thread/goal/set").map((r) => r.params)).toEqual([
      { threadId: "thread-1", origin: "user", objective: "All tests pass", status: "active" },
      // Called met: Codex's own next round is told to take that as unproven.
      { threadId: "thread-1", origin: "user", status: "active" },
    ]);
    expect(over(env, "goal")).toEqual([false]);
    expect(kept(env)[0]).toMatchObject({ condition: "All tests pass", met: false, sentinel: true });
    expect(kept(env).at(-1)).toMatchObject({ condition: "All tests pass", met: true, durationMs: 7000, tokens: 500 });
    const first = kept(env).length;
    // The app's goal panel reads the record at these words.
    expect(env.notices().map((n) => n.text)).toContain("Goal set: All tests pass");
    // The next one begins its count anew.
    await env.session.send({ id: "next", text: "/goal And the docs" }, env.emit);
    expect(env.requests("thread/goal/clear")).toHaveLength(1);
    expect(kept(env)[first]).toMatchObject({ condition: "And the docs", met: false, sentinel: true });
    // It too is looked at again.
    expect(env.requests("thread/goal/set").map((r) => r.params.objective ?? "again")).toEqual(["All tests pass", "again", "And the docs", "again"]);
    expect(kept(env).at(-1)).toMatchObject({ condition: "And the docs", met: true });
  });

  test("each time it goes on after an answer, the goal panel has why", async () => {
    const env = await setupFixture();
    await env.session.send({ id: "goal", text: "/goal All tests pass" }, env.emit);
    expect(kept(env)).toMatchObject([
      { met: false, sentinel: true },
      { condition: "All tests pass", met: false, reason: expect.stringContaining("Round 1 ended") },
      { condition: "All tests pass", met: false, reason: expect.stringContaining("Round 2 ended") },
      { condition: "All tests pass", met: false, reason: expect.stringContaining("checking all of it once more") },
      { met: true },
    ]);
    // Not set anew: the panel's clock goes on.
    for (const record of kept(env).slice(1)) expect(record).not.toHaveProperty("sentinel");
    // The app reads the record at each of these, also as the goal is met with more still to come.
    expect(env.notices().map((n) => n.text)).toEqual([
      "Goal set: All tests pass", ...Array(4).fill("Goal active: All tests pass"),
    ]);
  });

  test("told in one breath that a round is over and the next begun, it stays until the goal is met", async () => {
    const env = await setupFixture({ extraEnv: { SAME_BREATH: "1" } });
    await env.session.send({ id: "goal", text: "/goal All tests pass" }, env.emit);
    expect(kept(env).map((record) => record.reason?.slice(0, 13) ?? record.met)).toEqual([false, "Round 1 ended", "Round 2 ended", "Codex says th", true]);
    expect(over(env, "goal")).toEqual([false]);
  });

  test("the second look finds something missing: work goes on, and there is no third", async () => {
    const env = await setupFixture({ extraEnv: { SECOND_LOOK_FINDS: "1" } });
    await env.session.send({ id: "goal", text: "/goal All tests pass" }, env.emit);
    expect(kept(env).map((record) => record.reason?.slice(0, 13) ?? record.met)).toEqual([false, "Round 1 ended", "Round 2 ended", "Codex says th", "Round 4 ended", true]);
    expect(env.requests("thread/goal/set")).toHaveLength(2);
    expect(over(env, "goal")).toEqual([false]);
  });

  test("called met in the answer itself, it still looks again; stopped before it can, the goal is met", async () => {
    const env = await setupFixture({ extraEnv: { CLAIM_FIRST: "1" } });
    await env.session.send({ id: "goal", text: "/goal Small" }, env.emit);
    expect(env.requests("thread/goal/set")).toHaveLength(2);
    expect(kept(env).at(-1)).toMatchObject({ met: true });
    expect(over(env, "goal")).toEqual([false]);

    const stopped = await setupFixture({ extraEnv: { CLAIM_FIRST: "and stall" } });
    const goal = stopped.session.send({ id: "goal", text: "/goal Small" }, stopped.emit);
    await waitUntil(() => stopped.requests("called met").length === 1);
    await Bun.sleep(50);
    expect(kept(stopped)).toHaveLength(1);
    await stopped.session.cancel!();
    await goal;
    await Bun.sleep(40);
    expect(kept(stopped)).toMatchObject([{ sentinel: true }, { met: true, tokens: 500 }]);
    expect(stopped.requests("thread/goal/set")).toHaveLength(1);
  });

  test("where it cannot look again, Codex's word stands", async () => {
    // An older Codex that keeps a goal met for good.
    const old = await setupFixture({ extraEnv: { CLAIM_FIRST: "1", MET_FOR_GOOD: "1" } });
    const goal = old.session.send({ id: "goal", text: "/goal Small" }, old.emit);
    await waitUntil(() => old.requests("thread/goal/set").length === 2);
    const from = Date.now();
    await goal;
    expect(Date.now() - from).toBeLessThan(1_500); // Two seconds are for a round that may still begin.
    expect(kept(old)).toMatchObject([{ sentinel: true }, { met: true }]);
    // Its budget is used up.
    const spent = await setupFixture({ extraEnv: { CLAIM_FIRST: "1" } });
    await spent.session.send({ id: "goal", text: "/goal --budget 400 Small" }, spent.emit);
    // In plan mode it does not go on by itself.
    const plan = await setupFixture({ extraEnv: { CLAIM_FIRST: "1" }, sessionOverrides: { settings: { mode: "plan" } } });
    await plan.session.send({ id: "goal", text: "/goal Small" }, plan.emit);
    for (const env of [spent, plan]) {
      expect(env.requests("thread/goal/set")).toHaveLength(1);
      expect(kept(env)).toMatchObject([{ sentinel: true }, { met: true }]);
    }
  });

  test("a stop pauses it, as in the terminal; it resumes and clears", async () => {
    // Deliver the first stop acknowledgement after the resumed turn starts.
    const env = await setupFixture({ extraEnv: { STALL_OWN_TURNS: "1", DELAY_FIRST_INTERRUPT: "1", LATE_GOAL_NEWS: "1" } });
    const own = (n: number) => waitUntil(() => env.requests("turn/interrupt").length === n);
    const goal = env.session.send({ id: "goal", text: "/goal Fly" }, env.emit);
    await waitUntil(() => kept(env).length === 2); // Codex is at its own first round.
    expect(over(env, "goal")).toEqual([]);
    // No message will bring it what is picked meanwhile.
    await env.session.select!("permission", "bypassPermissions");
    await waitUntil(() => env.requests("thread/settings/update").length === 1);
    expect(env.requests("thread/settings/update")[0].params).toMatchObject({
      threadId: "thread-1", sandboxPolicy: { type: "dangerFullAccess" },
    });
    await env.session.cancel!();
    await goal;
    await own(1);
    expect(env.requests("turn/interrupt")[0].params.turnId).toBe("own-1");
    expect(over(env, "goal")).toEqual([true]);
    await waitUntil(() => env.requests("thread/goal/set").length === 2);
    expect(env.requests("thread/goal/set")[1].params).toEqual({ threadId: "thread-1", origin: "user", status: "paused" });
    // A question is answered, and that is all; pausing it again changes nothing.
    await env.session.send({ id: "question", text: "Why not?" }, env.emit);
    await env.session.send({ id: "pause", text: "/goal pause" }, env.emit);
    await Bun.sleep(60);
    expect(over(env, "question")).toEqual([false]);
    expect(env.requests("turn/interrupt")).toHaveLength(1);
    expect(kept(env)).toMatchObject([{ sentinel: true }, { reason: expect.stringContaining("Round 1") }, { met: false, paused: true }]);
    expect(env.notices().filter((n) => n.text.startsWith("Goal paused: Fly"))).toHaveLength(1);
    // Claude Code goes by the very last record, and would take up anything that is not over.
    expect(records(env).at(-1)).toEqual({ type: "goal_status", condition: "", met: true, sentinel: true });
    const again = env.session.send({ id: "resume", text: "/goal resume" }, env.emit);
    await waitUntil(() => kept(env).length === 5); // Set going, and at the next.
    expect(records(env).at(-1)).toMatchObject({ condition: "Fly", met: false });
    expect(over(env, "resume")).toEqual([]);
    await env.session.cancel!();
    await again;
    await own(2);
    expect(env.requests("turn/interrupt")[1].params.turnId).toBe("own-2");
    expect(over(env, "resume")).toEqual([true]);
    await env.session.send({ id: "clear", text: "/goal clear" }, env.emit);
    expect(kept(env).at(-1)).toMatchObject({ condition: "Fly", met: true, sentinel: true });
    expect(env.notices().at(-1)?.text).toBe("Goal cleared: Fly");
  });

  test("stopped just as the next round begins, it stays paused", async () => {
    const env = await setupFixture({ extraEnv: { STALL_OWN_TURNS: "1" } });
    const { sleep } = Bun;
    let stopped = false;
    // Between two rounds the session naps: the next has begun by the end of it, and stop is pressed.
    const nap = spyOn(Bun, "sleep").mockImplementation(async (ms) => {
      await sleep(ms as number);
      if (stopped || env.requests("thread/goal/set").length === 0) return;
      stopped = true;
      await sleep(40);
      await env.session.cancel!();
    });
    try {
      await env.session.send({ id: "goal", text: "/goal Fly" }, env.emit);
      await sleep(60);
    } finally {
      nap.mockRestore();
    }
    expect(stopped).toBe(true);
    expect(kept(env)).toMatchObject([{ sentinel: true }, { met: false, paused: true }]);
  });

  test("one another agent was at waits, paused, until it is resumed", async () => {
    const initialChain = [goalRecord("Ship v1", { sentinel: true })];
    const env = await setupFixture({ initialChain });
    await env.session.send({ id: "ask", text: "/goal" }, env.emit);
    expect(env.notices().at(-1)?.text).toBe("Goal active: Ship v1");
    await env.session.send({ id: "question", text: "Is it done?" }, env.emit);
    expect(env.requests("turn/start").map((r) => r.params.input[0].text)).toEqual(["Is it done?"]);
    expect(env.requests("thread/goal/set")).toEqual([]);
    expect(kept(env)).toMatchObject([{ condition: "Ship v1", met: false, paused: true }]);
    expect(env.notices().at(-1)?.text).toContain("before the switch to Codex");
    // Told once.
    await env.session.send({ id: "more", text: "And now?" }, env.emit);
    expect(kept(env)).toHaveLength(1);
    await env.session.send({ id: "resume", text: "/goal resume" }, env.emit);
    expect(env.requests("thread/goal/set")[0].params).toMatchObject({ objective: "Ship v1", status: "active" });
    expect(kept(env).at(-1)).toMatchObject({ condition: "Ship v1", met: true, tokens: 500 });

    const other = await setupFixture({ initialChain });
    await other.session.send({ id: "clear", text: "/goal clear" }, other.emit);
    expect(kept(other)).toMatchObject([{ condition: "Ship v1", met: true, sentinel: true }]);
    await other.session.send({ id: "on", text: "Go on" }, other.emit);
    expect(other.requests("thread/goal/set")).toEqual([]);
  });

  test("a paused handoff waits for resume and a newer objective replaces the stale one", async () => {
    const env = await setupFixture({ initialChain: [goalRecord("Wait", { paused: true })] });
    await env.session.send({ id: "ask", text: "Why?" }, env.emit);
    expect(env.requests("thread/goal/set")).toHaveLength(0);
    await env.session.send({ id: "resume", text: "/goal resume" }, env.emit);
    expect(env.requests("thread/goal/set")[0].params).toMatchObject({ objective: "Wait", status: "active" });
    const fresh = await setupFixture({
      initialChain: [goalRecord("Updated", { sentinel: true })],
      sessionOverrides: { resume: { id: "kept", title: "Kept", cwd: "/repo", updatedAt: 0 } },
      extraEnv: { THREAD_GOAL: JSON.stringify({ objective: "Old", status: "paused" }), LATE_GOAL_CLEAR: "1" },
    });
    await fresh.session.prepare!(fresh.emit);
    await fresh.session.mcp!({ action: "refresh" });
    await fresh.session.send({ id: "query", text: "/goal" }, fresh.emit);
    expect(fresh.notices().at(-1)?.text).toBe("Goal active: Updated");
    expect(fresh.requests("thread/goal/set")).toEqual([]);
    expect(kept(fresh)).toEqual([]);
    await fresh.session.send({ id: "follow", text: "/goal resume" }, fresh.emit);
    expect(fresh.requests("thread/goal/set")[0].params).toMatchObject({ objective: "Updated", status: "active" });
  });

  test("a conversation opened again does not go on unseen, nor toward what is over", async () => {
    const resume = { id: "kept", title: "Kept", cwd: "/repo", updatedAt: 0 };
    const THREAD_GOAL = JSON.stringify({ objective: "Fly", status: "active" });
    const extraEnv = { THREAD_GOAL, STALL_OWN_TURNS: "1" };
    const env = await setupFixture({
      extraEnv, sessionOverrides: { resume }, initialChain: [goalRecord("Fly", { sentinel: true })],
    });
    await env.session.prepare!(env.emit);
    await waitUntil(() => env.requests("turn/interrupt").length === 1);
    expect(env.requests("turn/interrupt")[0].params).toEqual({ threadId: "kept", turnId: "own-1" });
    expect(kept(env)).toEqual([]);

    const met = await setupFixture({
      extraEnv, sessionOverrides: { resume }, initialChain: [goalRecord("Fly", { met: true })],
    });
    await met.session.send({ id: "hi", text: "Hi" }, met.emit);
    expect(met.requests("thread/goal/clear")).toHaveLength(1);
    expect(kept(met)).toEqual([]);
  });
});

describe("questions the model does not wait on", () => {
  const card = (env: Awaited<ReturnType<typeof setupFixture>>) =>
    env.events.flatMap((e) => (e.type === "interactionRequested" ? [e.request] : []))[0]!;
  const row = (env: Awaited<ReturnType<typeof setupFixture>>) =>
    env.events.flatMap((e) => (e.type === "itemUpserted" && e.item.t === "tool" ? [e.item] : [])).at(-1)!;
  const picks = [["Red"], ["It \"pops\""]];

  test("answered while it works, it hears at once", async () => {
    const env = await setupFixture();
    const turn = env.session.send({ id: "t", text: "ask and work" }, env.emit);
    await waitUntil(() => card(env) !== undefined);
    expect(card(env)).toMatchObject({
      type: "question",
      questions: [
        { prompt: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }], allowOther: true },
        { prompt: "Why?", options: [], allowOther: true },
      ],
    });
    await env.session.answer!(card(env).id, { type: "question", picks });
    await turn;
    expect(env.requests("turn/steer").map((r) => r.params.input[0].text)).toEqual([
      'Which colour?\nRed\n\nWhy?\nIt "pops"',
    ]);
    expect(env.requests("turn/start")).toHaveLength(1);
    // The app reads the answers from this, as from Claude Code's own.
    expect(row(env)).toMatchObject({
      tool: "AskUserQuestion", status: "succeeded",
      output: 'User has answered your questions: "Which colour?"="Red", "Why?"="It \\"pops\\"".',
    });
    expect(env.events.filter((e) => "item" in e && "id" in e && e.id === "asked" && e.item?.t !== "tool")).toEqual([]);
  });

  test("an explicitly rejected answer arrives once in the next turn", async () => {
    const env = await setupFixture({ extraEnv: { REJECT_STEER: "1" } });
    const run = env.session.send({ id: "ask", text: "ask and work" }, env.emit);
    await waitUntil(() => card(env) !== undefined);
    await env.session.answer!(card(env).id, { type: "question", picks: [["Blue"], []] });
    await run;
    expect(env.requests("turn/start").map((r) => r.params.input[0].text)).toEqual(["ask and work", "Which colour?\nBlue"]);
  });

  test("answered once it is done, as its next message", async () => {
    const env = await setupFixture();
    const turn = env.session.send({ id: "t", text: "ask" }, env.emit);
    await waitUntil(() => card(env) !== undefined);
    await Bun.sleep(40);
    expect(over(env, "t")).toEqual([]);
    await env.session.answer!(card(env).id, { type: "question", picks: [["Red"], []] });
    await turn;
    expect(env.requests("turn/start").map((r) => r.params.input[0].text)).toEqual(["ask", "Which colour?\nRed"]);
    expect(over(env, "t")).toEqual([false]);
  });

  test("skipped or stopped, nothing is said", async () => {
    for (const stop of [false, true]) {
      const env = await setupFixture();
      const turn = env.session.send({ id: "t", text: "ask" }, env.emit);
      await waitUntil(() => card(env) !== undefined);
      await Bun.sleep(40);
      if (stop) await env.session.cancel!();
      else await env.session.answer!(card(env).id, { type: "question", picks: [], skipped: true });
      await turn;
      expect(row(env).status).toBe("denied");
      expect(over(env, "t")).toEqual([stop]);
      await env.session.send({ id: "u", text: "Never mind" }, env.emit);
      expect(env.requests("turn/start").map((r) => r.params.input[0].text)).toEqual(["ask", "Never mind"]);
    }
  });
});
