import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  MAX_TEST_OUTPUT,
  TEST_TIMEOUT_MS,
  approvalForTest,
  detectTestPlan,
  parseTestPreset,
  runTestPlan,
  sanitizeTestOutput,
  testChangeFindings,
  withProjectTestLock,
  type TestPlan,
} from "../src/task-test";

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "neon-test-")));
  temps.push(root);
  return root;
}

function write(root: string, rel: string, text: string, mode?: number) {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, mode === undefined ? undefined : { mode });
}

function plan(root: string, argv: string[], timeoutMs = 5000): TestPlan {
  return { source: "preset", argv, cwd: root, timeoutMs, files: [], reason: "test" };
}

test("test presets require a non-empty string array and empty values allow detection", () => {
  expect(parseTestPreset('["node","check.js"]')).toEqual(["node", "check.js"]);
  expect(parseTestPreset("")).toBeUndefined();
  expect(parseTestPreset("   ")).toBeUndefined();
  expect(parseTestPreset(undefined)).toBeUndefined();
  for (const bad of ["nope", "[]", '[""]', '["node", 1]', '["node","bad\\narg"]', '["node"] trailing']) {
    expect(() => parseTestPreset(bad)).toThrow("L3 测试命令需要非空字符串数组。");
  }
});

test("a Flutter edit only suggests the matching test under test/ without fetching packages", () => {
  const root = project();
  write(root, "pubspec.yaml", "name: example\ndependencies:\n  flutter:\n    sdk: flutter\n");
  write(root, "lib/chat/session.dart", "class Session {}");
  write(root, "test/chat/session_test.dart", "void main() {}");
  write(root, "test/other_test.dart", "void main() {}");
  const plan = detectTestPlan(root, ["lib/chat/session.dart"]);
  expect(plan?.argv).toEqual(Bun.which("flutter") ? ["flutter","test","--no-pub","test/chat/session_test.dart"] : undefined);
  expect(detectTestPlan(root,["lib/no_match.dart"])).toBeUndefined();
});

test("detects only tests related to changed files, never the whole suite", () => {
  const root = project();
  write(root, "package.json", JSON.stringify({ name: "demo", devDependencies: { vitest: "^2.0.0" } }));
  write(root, "node_modules/.bin/vitest", "#!/bin/sh\nexit 0\n", 0o755);
  write(root, "src/math.ts", "export const add = (a: number, b: number) => a + b;\n");
  write(root, "src/math.test.ts", 'import { test, expect } from "vitest";\ntest("add", () => expect(1).toBe(1));\n');
  write(root, "test/unrelated.test.ts", 'import { test } from "vitest";\ntest("unrelated", () => {});\n');

  const detected = detectTestPlan(root, ["src/math.ts"]);
  expect(detected).toMatchObject({
    source: "detected",
    files: ["src/math.test.ts"],
    cwd: realpathSync(root),
    timeoutMs: TEST_TIMEOUT_MS,
    argv: ["./node_modules/.bin/vitest", "run", "src/math.test.ts"],
  });
  expect(detected!.argv.join(" ")).not.toContain("unrelated");
  expect(detectTestPlan(root, ["test/unrelated.test.ts"])?.files).toEqual(["test/unrelated.test.ts"]);
  expect(detectTestPlan(root, ["README.md"])).toBeUndefined();
  expect(detectTestPlan(root, ["src/other.ts"])).toBeUndefined();
});

test("falls back to explicit bun test files and ignores symlinked tests outside the project", () => {
  const root = project();
  write(root, "bunfig.toml", "[test]\n");
  write(root, "src/a.ts", "export const a = 1;\n");
  write(root, "src/a.test.ts", 'import { test, expect } from "bun:test";\ntest("a", () => expect(1).toBe(1));\n');
  expect(detectTestPlan(root, ["src/a.ts"])?.argv).toEqual(["bun", "test", "src/a.test.ts"]);

  const outside = project();
  write(outside, "test/sym.test.ts", 'import { test } from "bun:test";\ntest("x", () => {});\n');
  write(root, "src/sym.ts", "export const x = 1;\n");
  mkdirSync(join(root, "test"), { recursive: true });
  symlinkSync(join(outside, "test/sym.test.ts"), join(root, "test/sym.test.ts"));
  expect(detectTestPlan(root, ["src/sym.ts"])).toBeUndefined();
});

test.skipIf(!Bun.which("python3"))("detects declared pytest files without cache artifacts", () => {
  const root = project();
  write(root, "pytest.ini", "[pytest]\n");
  write(root, "src/calc.py", "def add(a, b):\n    return a + b\n");
  write(root, "tests/test_calc.py", "import pytest\n\ndef test_add():\n    assert 1 + 1 == 2\n");
  const detected = detectTestPlan(root, ["src/calc.py"]);
  expect(detected?.files).toEqual(["tests/test_calc.py"]);
  expect(detected?.argv).toEqual(["python3", "-B", "-m", "pytest", "-q", "-p", "no:cacheprovider", "tests/test_calc.py"]);
});

test("preset plans keep exact arguments and show directory, limit and sanitized reviewer summary", () => {
  const root = project();
  const preset = detectTestPlan(root, ["src/a.ts"], ["node", "check.js"])!;
  expect(preset).toMatchObject({ source: "preset", argv: ["node", "check.js"], files: [], timeoutMs: TEST_TIMEOUT_MS });
  const view = approvalForTest(preset);
  expect(view.command).toBe('["node","check.js"]');
  expect(view.description).toContain(realpathSync(root));
  expect(view.description).toContain("node");
  expect(view.description).toContain("check.js");
  expect(view.description).toContain("120");
  expect(view.description).toContain("脱敏");
  expect(view.description).toContain(String(MAX_TEST_OUTPUT));
});

test("sanitizes secrets, user paths, terminal controls and long output before review", () => {
  const root = "/Users/alice/project";
  const raw = [
    "\x1b[31mFAIL\x1b[0m /Users/alice/project/src/a.ts",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def",
    "api_key=supersecret123",
    "token: ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "key sk-abcdefghijklmnopqrstuvwxyz",
    "-----BEGIN PRIVATE KEY-----\nMIIEsecret\n-----END PRIVATE KEY-----",
    "home /Users/alice/Library/Caches",
    "tail-marker",
  ].join("\n");
  const clean = sanitizeTestOutput(raw, root, MAX_TEST_OUTPUT);
  expect(clean.output).not.toContain("alice");
  expect(clean.output).not.toContain("supersecret123");
  expect(clean.output).not.toContain("ghp_");
  expect(clean.output).not.toContain("sk-abc");
  expect(clean.output).not.toContain("MIIEsecret");
  expect(clean.output).not.toContain("\x1b");
  expect(clean.output).toContain("<project>");
  expect(clean.output).toContain("tail-marker");

  const short = sanitizeTestOutput("x".repeat(100) + "END", root, 20);
  expect(short.output.length).toBeLessThanOrEqual(20);
  expect(short.output).toContain("END");
  expect(short.truncated).toBe(true);
});

test("runs commands without a shell and reports exit codes and combined output", async () => {
  const root = project();
  const ok = await runTestPlan(
    plan(root, [process.execPath, "-e", 'console.log("out-ok"); console.error("err-ok");']),
    new AbortController().signal,
  );
  expect(ok.exitCode).toBe(0);
  expect(ok.status).toBe("passed");
  expect(ok.output).toContain("out-ok");
  expect(ok.output).toContain("err-ok");

  const bad = await runTestPlan(
    plan(root, [process.execPath, "-e", 'console.log("bad"); process.exit(7);']),
    new AbortController().signal,
  );
  expect(bad.exitCode).toBe(7);
  expect(bad.status).toBe("failed");
  expect(bad.output).toContain("bad");

  const missing = await runTestPlan(plan(root, ["/definitely/not/a/command"]), new AbortController().signal);
  expect(missing.status).toBe("error");
  expect(missing.exitCode).toBeNull();
});

test("zero exit with no executed tests is not a successful verification",async()=>{
  const root=project();
  write(root,"none.test.js","import { test } from 'bun:test'; test.skip('later',()=>{});");
  const run=(...argv:string[])=>runTestPlan(plan(root,argv),new AbortController().signal);
  const skip=await run(process.execPath,"test","none.test.js");
  expect(skip.exitCode).toBe(0);
  expect(skip.status).toBe("not_run");
  expect(skip.reason).toContain("未执行");
  for(const report of [
    "TAP version 13\n1..0\n# tests 0\n# suites 0\n# pass 0\n# fail 0",
    "ℹ tests 1\nℹ suites 0\nℹ pass 0\nℹ fail 0\nℹ skipped 1",
    "No tests found, exiting with code 0",
    "Tests:       2 skipped, 2 total",
    "Tests  3 skipped (3)",
    "  0 passing (4ms)",
    "1 skipped in 0.01s",
  ]){
    const result=await run(process.execPath,"-e","console.log("+JSON.stringify(report)+")");
    expect(result.status).toBe("not_run");
  }
  write(root,"none.test.js","import { test } from 'bun:test'; test.skip('later',()=>{});test('now',()=>{});");
  expect((await run(process.execPath,"test","none.test.js")).status).toBe("passed");
  expect((await run(process.execPath,"-e","console.log('1 passed, 1 skipped in 0.01s')")).status).toBe("passed");
});

test("timeout kills the whole test process group", async () => {
  const root = project();
  write(
    root,
    "hang.js",
    [
      'import { writeFileSync } from "node:fs";',
      'const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"]);',
      'writeFileSync("child.pid", String(child.pid));',
      'writeFileSync("self.pid", String(process.pid));',
      "setTimeout(() => {}, 60000);",
    ].join("\n"),
  );
  const started = performance.now();
  const result = await runTestPlan(plan(root, [process.execPath, "hang.js"], 250), new AbortController().signal);
  expect(performance.now() - started).toBeLessThan(5000);
  expect(result.timedOut).toBe(true);
  expect(result.status).toBe("timeout");
  for (const file of ["child.pid", "self.pid"]) {
    const pid = Number(readFileSync(join(root, file), "utf8"));
    expect(pid).toBeGreaterThan(0);
    let alive = true;
    for (let i = 0; i < 40; i++) {
      try {
        process.kill(pid, 0);
        await Bun.sleep(25);
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  }
}, 10_000);

test("timeout escalates to SIGKILL when a test ignores SIGTERM", async () => {
  const root = project();
  write(
    root,
    "stubborn.js",
    [
      'import { writeFileSync } from "node:fs";',
      'process.on("SIGTERM", () => {});',
      'writeFileSync("pid.txt", String(process.pid));',
      "setTimeout(() => {}, 60000);",
    ].join("\n"),
  );
  const started = performance.now();
  const result = await runTestPlan(plan(root, [process.execPath, "stubborn.js"], 250), new AbortController().signal);
  expect(performance.now() - started).toBeLessThan(5000);
  expect(result.timedOut).toBe(true);
  expect(result.status).toBe("timeout");
  const pid = Number(readFileSync(join(root, "pid.txt"), "utf8"));
  let alive = true;
  for (let i = 0; i < 40; i++) {
    try {
      process.kill(pid, 0);
      await Bun.sleep(25);
    } catch {
      alive = false;
      break;
    }
  }
  expect(alive).toBe(false);
}, 10_000);

test("cancellation stops a running test process", async () => {
  const root = project();
  write(
    root,
    "hang.js",
    'import { writeFileSync } from "node:fs"; writeFileSync("started.txt", "1"); setTimeout(() => {}, 60000);',
  );
  const controller = new AbortController();
  const pending = runTestPlan(plan(root, [process.execPath, "hang.js"], 5000), controller.signal);
  for (let i = 0; !existsSync(join(root, "started.txt")) && i < 100; i++) await Bun.sleep(10);
  controller.abort();
  const result = await pending;
  expect(result.aborted).toBe(true);
  expect(result.status).toBe("cancelled");
}, 10_000);

test("test runs in the same project serialize and cancelled waiters never run", async () => {
  const root = project();
  const events: string[] = [];
  let firstStarted = false;
  const first = withProjectTestLock(root, new AbortController().signal, async () => {
    firstStarted = true;
    events.push("first-start");
    await Bun.sleep(80);
    events.push("first-end");
  });
  while (!firstStarted) await Bun.sleep(5);
  const second = withProjectTestLock(root, new AbortController().signal, async () => {
    events.push("second");
    expect(firstStarted).toBe(true);
  });
  const stop = new AbortController();
  const waiting = withProjectTestLock(root, stop.signal, async () => {
    events.push("cancelled");
  });
  stop.abort();
  await expect(waiting).rejects.toBeDefined();
  await Promise.all([first, second]);
  expect(events).toEqual(["first-start", "first-end", "second"]);
});

test("replacing a real comparison with a self-comparison blocks a green review",()=>{
  const source={path:"a.ts",before:"x",after:"y"};
  for(const [path,before,after] of [
    ["a.test.ts","expect(total).toBe(713)","expect(total).toBe(total)"],
    ["a.test.ts","assert.equal(total, 713)","assert.equal(42, 42)"],
    ["test_a.py","assert total == 713","assert total == total"],
  ] as const)expect(testChangeFindings([source,{path,before,after}]).join("")).toContain("自比较");
});

test("detects loosened or removed test assertions while allowing genuine new tests", () => {
  const source = { path: "src/a.ts", before: "return 1\n", after: "return 2\n" };
  const weak = { path: "test/a.test.ts", before: "expect(add(1, 2)).toBe(3)\n", after: "expect(add(1, 2)).toBeDefined()\n" };
  expect(testChangeFindings([weak]).join("\n")).toContain("断言");
  expect(testChangeFindings([source, weak]).join("\n")).toContain("断言");
  expect(testChangeFindings([source, { ...weak, before: "expect(x).toBe(1)\n", after: "expect(x).toBe(2)\n" }])).toEqual([]);
  expect(
    testChangeFindings([{ path: "test/a.test.ts", before: "expect(x).toBe(1)\n", after: "expect(x).toBe(2)\n" }]).join("\n"),
  ).toContain("测试");
  expect(
    testChangeFindings([
      { path: "README.md", before: "docs\n", after: "more docs\n" },
      { path: "test/a.test.ts", before: "expect(x).toBe(1)\n", after: "expect(x).toBe(2)\n" },
    ]).join("\n"),
  ).toContain("测试");
  expect(
    testChangeFindings([
      {
        path: "test/a.test.ts",
        before: "test('x', () => { expect(1).toBe(1) })\n",
        after: "test.skip('x', () => {})\n",
      },
    ]).join("\n"),
  ).toContain("跳过");
  expect(
    testChangeFindings([{ path: "test/a.test.ts", before: "", after: "test('new', () => { expect(1).toBe(1) })\n" }]),
  ).toEqual([]);
  expect(
    testChangeFindings([
      { path: "test/a.test.ts", before: "expect(a).toBe(1)\nexpect(b).toBe(2)\n", after: "expect(a).toBe(1)\n" },
    ]).join("\n"),
  ).toContain("删除");
  expect(
    testChangeFindings([
      { path: "test/a.test.ts", before: "expect(a).toBe(1)\n", after: "// expect(a).toBe(1)\n" },
    ]).join("\n"),
  ).toContain("删除");
  expect(
    testChangeFindings([
      { path: "tests/test_a.py", before: "assert value == 1\n", after: "assert True\n" },
    ]).join("\n"),
  ).toContain("断言");
});
