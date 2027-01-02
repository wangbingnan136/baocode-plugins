import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { worktrees } from "../src/worktrees";

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function runGit(cwd: string, args: string[]) {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

function makeRepo(initial = "one\ntwo\nthree\n") {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "worktrees-test-")));
  temps.push(base);
  const root = join(base, "repo");
  mkdirSync(root);
  runGit(root, ["init", "-q"]);
  runGit(root, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  runGit(root, ["config", "user.email", "test@example.com"]);
  runGit(root, ["config", "user.name", "test"]);
  writeFileSync(join(root, "shared.txt"), initial);
  writeFileSync(join(root, "dirty.txt"), "clean\n");
  runGit(root, ["add", "shared.txt", "dirty.txt"]);
  runGit(root, ["commit", "-qm", "initial"]);
  const head = runGit(root, ["rev-parse", "HEAD"]);
  return { base, root, head };
}

function makeCtx(root: string, extra: Record<string, unknown> = {}): any {
  return {
    cwd: root,
    hostInfo: { isRemote: false },
    host: { config: {}, pluginDataDir: join(dirname(root), "plugin-data") },
    settings: {},
    workspace: {},
    permissionMode: "default",
    instanceId: "instance-1",
    sessionId: "session-1",
    accountId: "account-1",
    approvesAll: false,
    ...extra,
  };
}

function approveSpy(result = true) {
  const calls: Array<{ title: string; detail: string; signal: AbortSignal }> = [];
  const approve = async (title: string, detail: string, signal: AbortSignal) => {
    calls.push({ title, detail, signal });
    return result;
  };
  return { calls, approve };
}

function pathFrom(report: string) {
  return report.match(/^工作树路径：(.+)$/m)?.[1] ?? "";
}

test("never starts a worktree checkout with external filters configured in a repository",async()=>{
  const {root}=makeRepo();
  runGit(root,["config","filter.probe.smudge","cat"]);
  await expect(worktrees(makeCtx(root),"new gated",new AbortController().signal,async()=>true)).rejects.toThrow("过滤器");
  expect(existsSync(join(root+"-worktrees","gated"))).toBe(false);
});

test("creates detached worktrees from committed HEAD without copying original dirty state", async () => {
  const { base, root, head } = makeRepo();
  const ctx = makeCtx(root);
  const signal = new AbortController().signal;
  const approval = approveSpy();
  expect(await worktrees(ctx, "list", signal, approval.approve)).toContain("还没有");

  writeFileSync(join(root, "shared.txt"), "local dirty\n");
  writeFileSync(join(root, "staged.txt"), "staged\n");
  runGit(root, ["add", "staged.txt"]);
  writeFileSync(join(root, "untracked.txt"), "untracked\n");

  const created = await worktrees(ctx, "new feature-1", signal, approval.approve);
  const path = pathFrom(created);
  expect(path).toBeTruthy();
  expect(relative(root, path).startsWith("..")).toBe(true);
  expect(relative(base, path).startsWith("..")).toBe(false);
  expect(approval.calls).toHaveLength(1);
  expect(approval.calls[0]!.detail).toContain(root);
  expect(approval.calls[0]!.detail).toContain(path);
  expect(approval.calls[0]!.detail).toContain(head);
  expect(approval.calls[0]!.detail).toContain("已提交 HEAD");
  expect(approval.calls[0]!.detail).toContain("钩子");

  expect(runGit(path, ["rev-parse", "HEAD"])).toBe(head);
  expect(Bun.spawnSync(["git", "-C", path, "symbolic-ref", "-q", "HEAD"]).exitCode).not.toBe(0);
  expect(readFileSync(join(path, "shared.txt"), "utf8")).toBe("one\ntwo\nthree\n");
  expect(existsSync(join(path, "staged.txt"))).toBe(false);
  expect(existsSync(join(path, "untracked.txt"))).toBe(false);
  expect(readFileSync(join(root, "shared.txt"), "utf8")).toBe("local dirty\n");
  expect(readFileSync(join(root, "staged.txt"), "utf8")).toBe("staged\n");
  expect(readFileSync(join(root, "untracked.txt"), "utf8")).toBe("untracked\n");
  expect(runGit(root, ["worktree", "list", "--porcelain"])).toContain(`worktree ${path}`);
  expect(runGit(root, ["worktree", "list", "--porcelain"])).toContain("detached");

  const listed = await worktrees(ctx, "list", signal, approval.approve);
  expect(listed).toContain("feature-1");
  expect(listed).toContain(path);
  const second = await worktrees(ctx, "new feature-2", signal, approval.approve);
  expect(pathFrom(second)).not.toBe(path);
  expect(approval.calls).toHaveLength(2);
  await expect(worktrees(ctx, "new feature-1", signal, approval.approve)).rejects.toThrow("已存在");
  expect(approval.calls).toHaveLength(2);
}, 20000);

test("requires explicit approval and revalidates cwd, real path, mode and session", async () => {
  const { base, root } = makeRepo();
  const signal = new AbortController().signal;
  const denied = approveSpy(false);
  expect(await worktrees(makeCtx(root), "new denied", signal, denied.approve)).toContain("未创建");
  expect(denied.calls).toHaveLength(1);
  expect(existsSync(join(base, "repo-worktrees"))).toBe(false);

  const alias = join(base, "repo-link");
  symlinkSync(root, alias, "dir");
  const mutations: Array<[string, (ctx: any) => void]> = [
    ["session", (ctx) => { ctx.sessionId = "session-2"; }],
    ["mode", (ctx) => { ctx.permissionMode = "plan"; }],
    ["workspace", (ctx) => { ctx.workspace = { tools: ["Read"] }; }],
    ["cwd", (ctx) => { ctx.cwd = alias; }],
  ];
  for (const [name, mutate] of mutations) {
    const ctx = makeCtx(root);
    const calls: string[] = [];
    await expect(worktrees(ctx, `new ${name}`, signal, async (title) => {
      calls.push(title);
      mutate(ctx);
      return true;
    })).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(existsSync(join(base, "repo-worktrees", name))).toBe(false);
  }
}, 20000);

test("rejects changed HEAD after confirmation and aborts cleanly", async () => {
  const { base, root } = makeRepo();
  const ctx = makeCtx(root);
  const controller = new AbortController();
  let calls = 0;
  controller.abort();
  await expect(worktrees(ctx, "new aborted", controller.signal, async () => {
    calls++;
    return true;
  })).rejects.toThrow();
  expect(calls).toBe(0);

  const afterApprove = new AbortController();
  await expect(worktrees(ctx, "new abort-late", afterApprove.signal, async () => {
    calls++;
    afterApprove.abort();
    return true;
  })).rejects.toThrow();
  expect(calls).toBe(1);

  await expect(worktrees(ctx, "new moved-base", new AbortController().signal, async () => {
    calls++;
    writeFileSync(join(root, "new.txt"), "new\n");
    runGit(root, ["add", "new.txt"]);
    runGit(root, ["commit", "-qm", "moved"]);
    return true;
  })).rejects.toThrow(/基线|HEAD|变化/);
  expect(calls).toBe(2);
  expect(existsSync(join(base, "repo-worktrees", "abort-late"))).toBe(false);
  expect(existsSync(join(base, "repo-worktrees", "moved-base"))).toBe(false);
}, 20000);

test("rejects invalid names, injection, untrusted contexts and non-root directories", async () => {
  const { base, root } = makeRepo();
  const signal = new AbortController().signal;
  const forbidden = approveSpy();
  for (const input of [
    "new ../escape",
    "new feature/branch",
    "new a b",
    "new --force",
    "new .hidden",
    "new feature;touch",
    "new feature\nnext",
    "check ../escape",
    "check feature extra",
    "list extra",
  ]) {
    await expect(worktrees(makeCtx(root), input, signal, forbidden.approve)).rejects.toThrow();
  }
  expect(forbidden.calls).toHaveLength(0);
  expect(existsSync(join(base, "escape"))).toBe(false);

  const sub = join(root, "sub");
  mkdirSync(sub);
  const plain = join(base, "plain");
  mkdirSync(plain);
  for (const ctx of [
    makeCtx(sub),
    makeCtx(plain),
    makeCtx(root, { hostInfo: { isRemote: true } }),
    makeCtx(root, { permissionMode: "plan" }),
    makeCtx(root, { settings: { mode: "plan" } }),
    makeCtx(root, { workspace: { tools: ["Read"] } }),
    makeCtx(root, { approvesAll: true }),
  ]) {
    await expect(worktrees(ctx, "new blocked", signal, forbidden.approve)).rejects.toThrow();
  }
  expect(forbidden.calls).toHaveLength(0);
}, 20000);

test("disables Git hooks and network protocols during creation and read-only checks", async () => {
  const { base, root } = makeRepo();
  const hooks = join(base, "hooks");
  const marker = join(base, "hook-ran");
  mkdirSync(hooks);
  const hook = join(hooks, "post-checkout");
  writeFileSync(hook, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\n`);
  chmodSync(hook, 0o755);
  const fsmonitor = join(hooks, "query-watchman");
  writeFileSync(fsmonitor, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\n`);
  chmodSync(fsmonitor, 0o755);
  runGit(root, ["config", "core.hooksPath", hooks]);
  runGit(root, ["config", "core.fsmonitor", "true"]);
  runGit(root, ["config", "remote.origin.url", `ext::sh -c ${JSON.stringify(`echo ran > ${JSON.stringify(marker)}`)}`]);

  const ctx = makeCtx(root);
  const approval = approveSpy();
  const report = await worktrees(ctx, "new safe-hooks", new AbortController().signal, approval.approve);
  const path = pathFrom(report);
  expect(path).toBeTruthy();
  expect(existsSync(marker)).toBe(false);
  await worktrees(ctx, "check safe-hooks", new AbortController().signal, approval.approve);
  expect(existsSync(marker)).toBe(false);
}, 20000);

test("check is read-only and reports baseline changes, uncommitted files and merge conflicts", async () => {
  const { root, head } = makeRepo();
  const ctx = makeCtx(root);
  const signal = new AbortController().signal;
  const approval = approveSpy();
  const created = await worktrees(ctx, "new conflict", signal, approval.approve);
  const path = pathFrom(created);

  const initial = await worktrees(ctx, "check conflict", signal, approval.approve);
  expect(initial).toContain("合并冲突：无");
  expect(initial).toContain("基线未变化");
  expect(initial).toContain("未提交变更：工作树无");

  writeFileSync(join(path, "shared.txt"), "one\nFEATURE\nthree\n");
  runGit(path, ["add", "shared.txt"]);
  runGit(path, ["commit", "-qm", "feature change"]);
  writeFileSync(join(root, "shared.txt"), "one\nMAIN\nthree\n");
  runGit(root, ["add", "shared.txt"]);
  runGit(root, ["commit", "-qm", "main change"]);
  writeFileSync(join(path, "dirty.txt"), "uncommitted\n");
  writeFileSync(join(path, "notes.txt"), "untracked\n");
  writeFileSync(join(root, "main-dirty.txt"), "main dirty\n");

  const before = {
    mainHead: runGit(root, ["rev-parse", "HEAD"]),
    workHead: runGit(path, ["rev-parse", "HEAD"]),
    mainBranch: runGit(root, ["branch", "--show-current"]),
    mainStatus: runGit(root, ["status", "--porcelain=v1"]),
    workStatus: runGit(path, ["status", "--porcelain=v1"]),
    objects: runGit(root, ["count-objects", "-v"]),
    mainFile: readFileSync(join(root, "shared.txt"), "utf8"),
    workFile: readFileSync(join(path, "shared.txt"), "utf8"),
  };
  const checked = await worktrees(ctx, "check conflict", signal, approval.approve);
  expect(checked).toContain("基线已变化");
  expect(checked).toContain("未提交变更");
  expect(checked).toContain("dirty.txt");
  expect(checked).toContain("notes.txt");
  expect(checked).toContain("main-dirty.txt");
  expect(checked).toContain("合并冲突");
  expect(checked).toContain("shared.txt");
  expect(checked).toContain("未合并");
  expect(runGit(root, ["rev-parse", "HEAD"])).toBe(before.mainHead);
  expect(runGit(path, ["rev-parse", "HEAD"])).toBe(before.workHead);
  expect(runGit(root, ["branch", "--show-current"])).toBe(before.mainBranch);
  expect(runGit(root, ["status", "--porcelain=v1"])).toBe(before.mainStatus);
  expect(runGit(path, ["status", "--porcelain=v1"])).toBe(before.workStatus);
  expect(readFileSync(join(root, "shared.txt"), "utf8")).toBe(before.mainFile);
  expect(readFileSync(join(path, "shared.txt"), "utf8")).toBe(before.workFile);
  expect(runGit(root, ["count-objects", "-v"])).toBe(before.objects);
  expect(before.mainHead).not.toBe(head);
  expect(approval.calls).toHaveLength(1);
}, 20000);

test("check reports a clean non-conflicting commit without touching either tree", async () => {
  const { root } = makeRepo();
  const ctx = makeCtx(root);
  const signal = new AbortController().signal;
  const path = pathFrom(await worktrees(ctx, "new clean", signal, async () => true));
  writeFileSync(join(path, "dirty.txt"), "clean but changed\n");
  runGit(path, ["add", "dirty.txt"]);
  runGit(path, ["commit", "-qm", "compatible"]);
  const mainHead = runGit(root, ["rev-parse", "HEAD"]);
  const workHead = runGit(path, ["rev-parse", "HEAD"]);
  const report = await worktrees(ctx, "check clean", signal, async () => true);
  expect(report).toContain("合并冲突：无");
  expect(report).toContain("基线未变化");
  expect(report).toContain("未提交变更：工作树无");
  expect(runGit(root, ["rev-parse", "HEAD"])).toBe(mainHead);
  expect(runGit(path, ["rev-parse", "HEAD"])).toBe(workHead);
  expect(readFileSync(join(path, "dirty.txt"), "utf8")).toBe("clean but changed\n");
}, 20000);

test("rejects foreign, symlinked and tampered allowlist worktrees without following escape paths", async () => {
  const { base, root, head } = makeRepo();
  const ctx = makeCtx(root);
  const signal = new AbortController().signal;
  const path = pathFrom(await worktrees(ctx, "new safe", signal, async () => true));

  const foreign = join(base, "foreign");
  runGit(root, ["worktree", "add", "--detach", foreign, head]);
  await expect(worktrees(ctx, "check foreign", signal, async () => true)).rejects.toThrow(/允许名单|陌生|记录/);

  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "sentinel.txt"), "unchanged\n");
  renameSync(path, `${path}-moved`);
  symlinkSync(outside, path, "dir");
  await expect(worktrees(ctx, "check safe", signal, async () => true)).rejects.toThrow(/链接|路径|越界|不符/);
  expect(readFileSync(join(outside, "sentinel.txt"), "utf8")).toBe("unchanged\n");

  const id = createHash("sha256").update("safe").digest("hex");
  const recordPath = join(root, ".git", "baocode-worktrees", "entries", `${id}.json`);
  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  record.path = outside;
  record.root = root;
  writeFileSync(recordPath, JSON.stringify(record));
  await expect(worktrees(ctx, "check safe", signal, async () => true)).rejects.toThrow(/链接|路径|越界|不符/);
}, 20000);
