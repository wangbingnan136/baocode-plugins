import { spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type Patch = { path: string; before: string; after: string };
export type TestStatus =
  | "passed"
  | "failed"
  | "not_run"
  | "denied"
  | "timeout"
  | "cancelled"
  | "stale"
  | "error";
export type TestSource = "preset" | "detected";

export type TestPlan = {
  source: TestSource;
  argv: string[];
  cwd: string;
  timeoutMs: number;
  files: string[];
  unmatched?: string[];
  reason: string;
};

export type TestResult = {
  /** Local fingerprint only. Never include the project inventory in review material. */
  revision?: string;
  exitCode?: number | null;
  signal?: unknown;
  output: string;
  dirty?: boolean;
  status?: TestStatus;
  source?: TestSource;
  files?: string[];
  unmatched?: string[];
  argv?: string[];
  cwd?: string;
  timeoutMs?: number;
  timedOut?: boolean;
  aborted?: boolean;
  truncated?: boolean;
  reason?: string;
};

export const TEST_TIMEOUT_MS = 120_000;
export const MAX_TEST_OUTPUT = 2000;

const JS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const JS_LIST = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const SKIP_SEGMENTS = new Set([".git", "node_modules", ".venv", "__pycache__"]);
const TEST_DIR = /^(?:__tests__|__test__|tests?|specs?)$/i;
const PRODUCT_SOURCE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|dart|java|kt|kts|swift|rb|php|cs|c|cc|cpp|cxx|h|hpp|m|mm|scala|sh|bash|zsh|vue|svelte)$/i;
const TEST_LIKE =
  /\b(?:describe|test|it)\s*(?:\.\w+)?\s*\(|(?:from|require\s*\()\s*["'](?:bun:test|vitest|@jest\/globals|node:test|mocha)["']|import\s+pytest|from\s+pytest\b|import\s+unittest|def\s+test_\w+|func\s+Test\w+|@Test\b/;

function cleanRel(path: string): string | undefined {
  const norm = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!norm || isAbsolute(norm) || /[\x00-\x1f\x7f]/.test(norm)) return;
  const parts = norm.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith("-") || SKIP_SEGMENTS.has(part))) return;
  return parts.join("/");
}

function insideFile(root: string, rel: string): string | undefined {
  const clean = cleanRel(rel);
  if (!clean) return;
  const path = resolve(root, clean);
  if (path !== root && !path.startsWith(root + sep)) return;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return;
    const real = realpathSync(path);
    if (real !== root && !real.startsWith(root + sep)) return;
    return path;
  } catch {
    return;
  }
}

function realRoot(cwd: string): string | undefined {
  try {
    const real = realpathSync(cwd);
    if (!statSync(real).isDirectory()) return;
    return real;
  } catch {
    return;
  }
}

function readSnippet(path: string, max = 32_768): string {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > max * 4) return "";
    return readFileSync(path, "utf8").slice(0, max);
  } catch {
    return "";
  }
}

export function isTestPath(path: string): boolean {
  const norm = path.replace(/\\/g, "/");
  const segments = norm.split("/");
  const base = segments.at(-1) ?? "";
  const ext = extname(base).toLowerCase();
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(base)) return true;
  if (/^(?:test_.+|.+_test)\.py$/i.test(base)) return true;
  if (/^.+_test\.(?:go|rs|dart)$/i.test(base)) return true;
  if (/^.+\.(?:test|spec)\.(?:py|go|rs)$/i.test(base)) return true;
  if (segments.slice(0, -1).some((segment) => TEST_DIR.test(segment))) {
    return JS_EXTENSIONS.has(ext) || [".py", ".go", ".rs", ".dart"].includes(ext);
  }
  return false;
}

export function isRunnableTestPath(path: string): boolean {
  const base = path.replace(/\\/g, "/").split("/").at(-1) ?? "";
  return (
    /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(base) ||
    /^(?:test_.+|.+_test)\.py$/i.test(base) ||
    /^.+_test\.(?:go|rs|dart)$/i.test(base) ||
    /^.+\.(?:test|spec)\.(?:py|go)$/i.test(base)
  );
}

export function parseTestPreset(value: unknown): string[] | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = JSON.parse(value);
    if (
      !Array.isArray(parsed) ||
      !parsed.length ||
      !parsed.every((arg) => typeof arg === "string" && !/[\x00-\x1f\x7f]/.test(arg)) ||
      !parsed[0]?.trim()
    ) {
      throw Error();
    }
    return parsed as string[];
  } catch {
    throw new Error("L3 测试命令需要非空字符串数组。");
  }
}

function languageOf(file: string): "js" | "python" | "go" | "dart" | undefined {
  const ext = extname(file).toLowerCase();
  if (JS_EXTENSIONS.has(ext)) return "js";
  if (ext === ".py") return "python";
  if (ext === ".go") return "go";
  if (ext === ".dart") return "dart";
}

function candidatesFor(rel: string): string[] {
  const ext = extname(rel).toLowerCase();
  const dir = dirname(rel) === "." ? "" : dirname(rel) + "/";
  const stem = basename(rel, extname(rel));
  const out: string[] = [];
  if (JS_EXTENSIONS.has(ext)) {
    for (const candidateExt of JS_LIST) {
      for (const kind of [".test", ".spec"]) {
        out.push(
          `${dir}${stem}${kind}${candidateExt}`,
          `${dir}__tests__/${stem}${kind}${candidateExt}`,
          `test/${stem}${kind}${candidateExt}`,
          `tests/${stem}${kind}${candidateExt}`,
        );
      }
    }
  } else if (ext === ".py") {
    out.push(
      `${dir}test_${stem}.py`,
      `${dir}${stem}_test.py`,
      `tests/test_${stem}.py`,
      `test/test_${stem}.py`,
      `tests/${stem}_test.py`,
      `test/${stem}_test.py`,
    );
  } else if (ext === ".dart" && dir.startsWith("lib/")) {
    out.push(`test/${dir.slice(4)}${stem}_test.dart`);
  } else if (ext === ".go") {
    out.push(`${dir}${stem}_test.go`);
  }
  return out;
}

function relevantTests(root: string, changed: string[]): string[] | undefined {
  const picked = new Set<string>();
  for (const raw of changed) {
    const rel = cleanRel(raw);
    if (!rel) continue;
    const path = insideFile(root, rel);
    if (path && isTestPath(rel) && (isRunnableTestPath(rel) || TEST_LIKE.test(readSnippet(path)))) picked.add(rel);
  }
  for (const raw of changed) {
    const rel = cleanRel(raw);
    if (!rel || isTestPath(rel)) continue;
    for (const candidate of candidatesFor(rel)) {
      const path = insideFile(root, candidate);
      if (path && (isRunnableTestPath(candidate) || TEST_LIKE.test(readSnippet(path)))) picked.add(candidate);
    }
  }
  const files = [...picked].sort();
  return files.length && files.length <= 20 ? files : undefined;
}

function packageDirs(root: string, files: string[]): string[] {
  const dirs = new Set<string>([root]);
  for (const file of files) {
    let dir = dirname(resolve(root, file));
    while (dir === root || dir.startsWith(root + sep)) {
      if (existsSync(join(dir, "package.json"))) dirs.add(dir);
      if (dir === root) break;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return [...dirs];
}

function readPackage(path: string): any {
  try {
    const text = readFileSync(path, "utf8");
    if (text.length > 1_000_000) return undefined;
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function hasDep(pkg: any, name: string): boolean {
  if (!pkg || typeof pkg !== "object") return false;
  return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].some(
    (key) => pkg[key] && typeof pkg[key] === "object" && Object.prototype.hasOwnProperty.call(pkg[key], name),
  );
}

function findLocalBin(root: string, dirs: string[], name: string): string | undefined {
  for (const dir of dirs) {
    const bin = join(dir, "node_modules", ".bin", name);
    try {
      const stat = statSync(bin);
      if (!stat.isFile() || (stat.mode & 0o111) === 0) continue;
      const real = realpathSync(bin);
      if (real !== root && !real.startsWith(root + sep)) continue;
      return "./" + relative(root, bin).split(sep).join("/");
    } catch {
      continue;
    }
  }
  return undefined;
}

function hasConfig(dirs: string[], names: string[]): boolean {
  return dirs.some((dir) => names.some((name) => existsSync(join(dir, name))));
}

function which(command: string): string | undefined {
  try {
    return Bun.which(command) ?? undefined;
  } catch {
    return undefined;
  }
}

function plan(
  source: TestSource,
  argv: string[],
  cwd: string,
  timeoutMs: number,
  files: string[],
  reason: string,
): TestPlan {
  return { source, argv, cwd, timeoutMs, files, reason };
}

function jsPlan(root: string, files: string[], timeoutMs: number): TestPlan | undefined {
  const dirs = packageDirs(root, files);
  const packages = dirs.map((dir) => readPackage(join(dir, "package.json"))).filter(Boolean);
  const scripts = packages.map((pkg) => String(pkg?.scripts?.test ?? "")).join(" ");
  const snippets = files.map((file) => readSnippet(resolve(root, file))).join("\n");
  const deps = (name: string) => packages.some((pkg) => hasDep(pkg, name));
  const reason = (runner: string) => `改动相关测试文件：${files.join("、")}（${runner}）`;

  if (/["']bun:test["']/.test(snippets) && which("bun")) {
    return plan("detected", ["bun", "test", ...files], root, timeoutMs, files, reason("bun test"));
  }

  const local = (name: string, evidence: boolean) => {
    const bin = findLocalBin(root, dirs, name);
    return bin && evidence ? bin : undefined;
  };
  const vitestEvidence =
    deps("vitest") ||
    hasConfig(dirs, ["vitest.config.ts", "vitest.config.js", "vitest.config.mjs", "vitest.config.cjs", "vitest.config.mts", "vitest.config.cts"]) ||
    /["']vitest["']/.test(snippets) ||
    /\bvitest\b/.test(scripts);
  const jestEvidence =
    deps("jest") ||
    deps("@jest/globals") ||
    hasConfig(dirs, ["jest.config.ts", "jest.config.js", "jest.config.mjs", "jest.config.cjs", "jest.config.json"]) ||
    /["']@jest\/globals["']|\bjest\./.test(snippets) ||
    /\bjest\b/.test(scripts);
  const mochaEvidence =
    deps("mocha") ||
    hasConfig(dirs, [".mocharc.js", ".mocharc.cjs", ".mocharc.mjs", ".mocharc.json", ".mocharc.yml", ".mocharc.yaml"]) ||
    /["']mocha["']/.test(snippets) ||
    /\bmocha\b/.test(scripts);

  const vitest = local("vitest", vitestEvidence);
  const jest = local("jest", jestEvidence);
  const mocha = local("mocha", mochaEvidence);
  const mentioned = (name: string) => new RegExp(`["']${name}["']|\\b${name}\\b`).test(snippets);

  if (vitest && (mentioned("vitest") || !jest || !mentioned("jest"))) {
    return plan("detected", [vitest, "run", ...files], root, timeoutMs, files, reason("vitest"));
  }
  if (jest) {
    return plan("detected", [jest, "--runTestsByPath", "--ci", "--watchAll=false", ...files], root, timeoutMs, files, reason("jest"));
  }
  if (vitest) return plan("detected", [vitest, "run", ...files], root, timeoutMs, files, reason("vitest"));
  if (mocha) return plan("detected", [mocha, ...files], root, timeoutMs, files, reason("mocha"));

  const bunEvidence =
    existsSync(join(root, "bun.lock")) ||
    existsSync(join(root, "bun.lockb")) ||
    existsSync(join(root, "bunfig.toml")) ||
    /\bbun\s+test\b/.test(scripts);
  if (bunEvidence && which("bun")) {
    return plan("detected", ["bun", "test", ...files], root, timeoutMs, files, reason("bun test"));
  }
  const nodeTestEvidence = /(?:from|require\s*\()\s*["']node:test["']/.test(snippets);
  const nodeFiles = files.every((file) => [".js", ".mjs", ".cjs"].includes(extname(file).toLowerCase()));
  if (nodeTestEvidence && nodeFiles && which("node")) {
    return plan("detected", ["node", "--test", ...files], root, timeoutMs, files, reason("node --test"));
  }
  return undefined;
}

function pythonPlan(root: string, files: string[], timeoutMs: number): TestPlan | undefined {
  if (!which("python3")) return undefined;
  const dirs = packageDirs(root, files);
  const snippets = files.map((file) => readSnippet(resolve(root, file))).join("\n");
  const config =
    existsSync(join(root, "pytest.ini")) ||
    existsSync(join(root, "conftest.py")) ||
    existsSync(join(root, "tests/conftest.py")) ||
    existsSync(join(root, "test/conftest.py")) ||
    dirs.some((dir) =>
      ["pyproject.toml", "setup.cfg", "tox.ini"].some((name) => {
        try {
          const path = join(dir, name);
          const stat = lstatSync(path);
          return stat.isFile() && stat.size <= 1_000_000 && readFileSync(path, "utf8").includes("pytest");
        } catch {
          return false;
        }
      }),
    );
  const usesPytest = /(?:^|\n)\s*(?:import\s+pytest|from\s+pytest\b|pytest\.)/.test(snippets);
  if (!config && !usesPytest) return undefined;
  return plan(
    "detected",
    ["python3", "-B", "-m", "pytest", "-q", "-p", "no:cacheprovider", ...files],
    root,
    timeoutMs,
    files,
    `改动相关测试文件：${files.join("、")}（pytest）`,
  );
}

function goPlan(root: string, files: string[], timeoutMs: number): TestPlan | undefined {
  if (!which("go") || !existsSync(join(root, "go.mod"))) return undefined;
  if (!files.every((file) => /_test\.go$/i.test(file))) return undefined;
  const dirs = [...new Set(files.map((file) => dirname(file)))].sort();
  if (dirs.length > 10) return undefined;
  const targets = dirs.map((dir) => (dir === "." ? "." : "./" + dir.split(sep).join("/")));
  return plan(
    "detected",
    ["go", "test", "-count=1", ...targets],
    root,
    timeoutMs,
    files,
    `改动相关测试包：${files.join("、")}（go test）`,
  );
}

export function detectTestPlan(
  cwd: string,
  changed: string[],
  preset?: string[],
  timeoutMs = TEST_TIMEOUT_MS,
): TestPlan | undefined {
  const root = realRoot(cwd);
  if (!root) return undefined;
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : TEST_TIMEOUT_MS;
  if (preset) {
    if (!preset.length || !preset.every((arg) => typeof arg === "string" && !/[\x00-\x1f\x7f]/.test(arg)) || !preset[0]?.trim()) {
      throw new Error("L3 测试命令需要非空字符串数组。");
    }
    return plan("preset", [...preset], root, limit, [], "使用预设测试命令");
  }
  const files = relevantTests(root, changed);
  if (!files) return undefined;
  const selected = detectedPlan(root, files, limit);
  if (!selected) return;
  const unmatched = changed.filter(path => PRODUCT_SOURCE.test(path) && !isTestPath(path) &&
    !candidatesFor(path).some(name=>files.includes(name)));
  return unmatched.length ? {...selected,unmatched} : selected;
}

function detectedPlan(root: string, files: string[], limit: number) {
  const language = languageOf(files[0]!);
  if (!language || files.some((file) => languageOf(file) !== language)) return undefined;
  if (language === "js") return jsPlan(root, files, limit);
  if (language === "python") return pythonPlan(root, files, limit);
  if (language === "go") return goPlan(root, files, limit);
  if (language === "dart" && files.every(file => file.endsWith("_test.dart"))) {
    const pubspec = insideFile(root, "pubspec.yaml");
    if (!pubspec) return;
    const flutter = /^\s+sdk:\s*flutter\s*$/m.test(readSnippet(pubspec));
    const runner = flutter ? "flutter" : "dart";
    if (!which(runner)) return;
    const args = flutter ? ["flutter", "test", "--no-pub"] : ["dart", "test"];
    return plan("detected", [...args, ...files], root, limit, files, `改动相关测试文件：${files.join("、")}（${runner} test）`);
  }
}

export function approvalForTest(plan: TestPlan) {
  const title =
    plan.source === "preset"
      ? "运行预设测试，脱敏摘要会交给独立审阅者"
      : "运行与本轮改动相关的项目测试，脱敏摘要会交给独立审阅者";
  const description = [
    `目录：${plan.cwd}`,
    `参数：${plan.argv.map((arg) => JSON.stringify(arg)).join(" ")}`,
    `时间上限：${Math.round(plan.timeoutMs / 1000)} 秒（${plan.timeoutMs} ms）`,
    `选择依据：${plan.reason}`,
    ...(plan.unmatched?.length ? ["未匹配到对应测试的代码文件：" + plan.unmatched.join("、")] : []),
    `交给审阅者的脱敏摘要：退出状态、退出码、所选测试文件、时间上限，以及最多 ${MAX_TEST_OUTPUT} 字的脱敏输出（隐去密钥、令牌与本机用户路径）。`,
    "测试会在本机项目中运行代码，可能读写文件或联网；本次批准只对这一次运行有效，请仅在可信项目中批准。",
  ].join("\n");
  return { title, command: JSON.stringify(plan.argv), description };
}

export function sanitizeTestOutput(
  input: string,
  root?: string,
  maxChars = MAX_TEST_OUTPUT,
): { output: string; truncated: boolean } {
  let text = String(input ?? "");
  text = text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_][0-?]*[ -/]*[@-~]?/g, "");
  text = text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");
  if (root) {
    const roots = new Set<string>([resolve(root)]);
    try {
      roots.add(realpathSync(root));
    } catch {
      /* Use the resolved path only. */
    }
    for (const path of [...roots].sort((a, b) => b.length - a.length)) {
      if (path.length > 1) text = text.split(path).join("<project>");
    }
  }
  const home = homedir();
  if (home && home.length > 1) text = text.split(home).join("~");
  text = text.replace(/(?<![A-Za-z0-9])(?:[A-Za-z]:)?[\\/](?:Users|home)[\\/][^\\/\s"'`<>]+/g, "~");
  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED PRIVATE KEY]",
  );
  text = text.replace(
    /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|xox[abprs]-[A-Za-z0-9-]{8,})\b/g,
    "[REDACTED]",
  );
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  text = text.replace(/\b(Authorization\s*[:=]\s*)(?:Bearer\s+|Basic\s+)?[^\s"'`]+/gi, "$1[REDACTED]");
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "$1 [REDACTED]");
  text = text.replace(
    /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|pwd|secret|token|credential|key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"'`&;,]+)/gi,
    "$1[REDACTED]",
  );
  text = text.replace(
    /\b(api[_-]?key|secret|token|password|passwd|pwd|private[_-]?key|key)\s+(?=[A-Za-z0-9_./+=-]{8,})[^\s"'`]+/gi,
    "$1 [REDACTED]",
  );
  text = text.replace(/([?&](?:token|key|api_key|secret|password|signature|sig)=)[^&\s"'`]+/gi, "$1[REDACTED]");
  text = text.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@");

  const normalized = text.trim();
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : MAX_TEST_OUTPUT;
  if (normalized.length > limit) {
    return { output: limit ? normalized.slice(-limit) : "", truncated: true };
  }
  return { output: normalized, truncated: false };
}

// Some runners return exit 0 when every case is skipped or no file matched.
function emptyTestReport(output: string) {
  return /^(?:#|ℹ) pass 0\n(?:#|ℹ) fail 0$/m.test(output) ||
    /^ *0 pass\n(?: *\d+ (?:skip|todo)\n)* *0 fail$/m.test(output) ||
    /^No test(?:s| files) found,? exiting with code 0$/im.test(output) ||
    /^ *Tests(?:: +\d+ skipped, \d+ total| +\d+ skipped \(\d+\))$/m.test(output) ||
    /^ *0 passing \([\d.ms]+\)$/m.test(output) ||
    /^(?:=+ )?\d+ (?:skipped|deselected|xfailed) in [\d.]+s(?: =+)?$/m.test(output);
}

export async function runTestPlan(plan: TestPlan, signal: AbortSignal): Promise<TestResult> {
  const metadata = {
    source: plan.source,
    files: [...plan.files],
    ...(plan.unmatched?.length && {unmatched:[...plan.unmatched]}),
    argv: [...plan.argv],
    cwd: plan.cwd,
    timeoutMs: plan.timeoutMs,
  };
  if (signal.aborted) {
    return { ...metadata, exitCode: null, signal: null, output: "", status: "cancelled", aborted: true, timedOut: false, dirty: false };
  }
  if (!plan.argv.length || !plan.argv[0]?.trim()) {
    return { ...metadata, exitCode: null, signal: null, output: "测试命令为空。", status: "error", timedOut: false, aborted: false, dirty: false };
  }
  return await new Promise<TestResult>((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let raw = "";
    let truncatedBuffer = false;
    const maxBuffer = 128_000;
    let child: ReturnType<typeof spawn> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;

    const env: Record<string, string> = {};
    for (const key of ["PATH", "HOME", "LANG", "TMPDIR"]) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }

    const finish = (extra?: Partial<TestResult>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (cleanupTimer) clearTimeout(cleanupTimer);
      if (flushTimer) clearTimeout(flushTimer);
      signal.removeEventListener("abort", onAbort);
      const clean = sanitizeTestOutput(raw, plan.cwd, MAX_TEST_OUTPUT);
      const status: TestStatus = extra?.status ?? (
        aborted ? "cancelled"
          : timedOut ? "timeout"
            : exitSignal ? "error"
              : exitCode === 0 ? (emptyTestReport(clean.output) ? "not_run" : "passed")
                : typeof exitCode === "number" ? "failed"
                  : "error"
      );
      resolvePromise({
        ...metadata,
        exitCode,
        signal: exitSignal,
        output: clean.output,
        truncated: truncatedBuffer || clean.truncated,
        timedOut,
        aborted,
        status,
        ...(status === "not_run" && {reason:"测试程序退出码为 0，但报告未执行有效用例。"}),
        ...extra,
      });
    };

    const killGroup = (sig: NodeJS.Signals) => {
      if (!child?.pid) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        /* The group may already be gone. */
      }
      try {
        child.kill(sig);
      } catch {
        /* The child may already be gone. */
      }
    };

    const terminate = () => {
      if (!child?.pid) return;
      killGroup("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (!settled) killGroup("SIGKILL");
        }, 500);
      }
      if (!cleanupTimer) {
        cleanupTimer = setTimeout(() => {
          killGroup("SIGKILL");
          try {
            child?.stdout?.destroy();
            child?.stderr?.destroy();
          } catch {
            /* Streams may already be closed. */
          }
          finish();
        }, 2000);
      }
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, Math.max(1, plan.timeoutMs));

    try {
      child = spawn(plan.argv[0]!, plan.argv.slice(1), {
        cwd: plan.cwd,
        env,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
    } catch (error) {
      raw = error instanceof Error ? error.message : String(error);
      exitCode = null;
      finish({ status: "error" });
      return;
    }

    const append = (chunk: Buffer | string) => {
      raw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (raw.length > maxBuffer) {
        raw = raw.slice(-maxBuffer);
        truncatedBuffer = true;
      }
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (error) => {
      if (!raw) raw = error.message;
      exitCode = null;
      finish({ status: "error" });
    });
    child.on("exit", (code, sig) => {
      exitCode = code;
      exitSignal = sig;
      if (!flushTimer && !settled) {
        flushTimer = setTimeout(() => {
          if (settled) return;
          if (timedOut || aborted) killGroup("SIGKILL");
          try {
            child?.stdout?.destroy();
            child?.stderr?.destroy();
          } catch {
            /* Streams may already be closed. */
          }
          finish();
        }, 100);
      }
    });
    child.on("close", (code, sig) => {
      exitCode = code;
      exitSignal = sig;
      finish();
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

const tails = new Map<string, Promise<void>>();

export async function withProjectTestLock<T>(root: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let key = resolve(root);
  try {
    key = realpathSync(root);
  } catch {
    /* Use the resolved path. */
  }
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolvePromise) => {
    release = resolvePromise;
  });
  const next = previous.catch(() => {}).then(() => current);
  tails.set(key, next);
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      previous.catch(() => {}),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    signal.throwIfAborted();
    return await work();
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    release();
    next.finally(() => {
      if (tails.get(key) === next) tails.delete(key);
    });
  }
}

const JS_ASSERTION =
  /\b(?:expect|assert|should)\b|\b(?:t|self|this)\.(?:equal|deepEqual|strictEqual|deepStrictEqual|notEqual|truthy|falsy|throws|throwsAsync|rejects|ok|match|pass|fail|error|errorf|fatal|fatalf|failnow|assert\w*)\s*\(|\b(?:require|assert)\.\w+\s*\(/;
const PY_ASSERTION = /\bassert\b|\bself\.assert\w+\s*\(|pytest\.raises\s*\(/;
const GO_ASSERTION = /\b(?:t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)|(?:require|assert)\.\w+)\s*\(/;
const STRICT_ASSERTION =
  /^assert\b|\.(?:toBe|toEqual|toStrictEqual|toMatch|toContain|toHaveLength|toThrow|toThrowError|toHaveProperty)\s*\(|\bassert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)\s*\(|\bself\.assertEqual\s*\(|\bt\.(?:Error|Errorf|Fatal|Fatalf)\s*\(/;
const WEAK_ASSERTION =
  /\.(?:toBeDefined|toBeTruthy|toBeFalsy|toBeInstanceOf)\s*\(|\.not\.toThrow\s*\(|\bexpect\(\s*(?:true|1|['"`][^'"`]*['"`])\s*\)\.(?:toBe|toEqual|toBeTruthy)\s*\(|\bassert\s+True\b/i;
const TEST_DEF =
  /\b(?:test|it|describe)(?:\.(?:only|skip|todo|each|concurrent|sequential))?\s*\(|^\s*(?:async\s+)?def\s+test_\w*\s*\(|^\s*func\s+Test\w*\s*\(/;
const SKIP_ONLY =
  /\b(?:test|it|describe)\.(?:skip|todo|only|fixme)\s*\(|\b(?:xit|xdescribe|fit|fdescribe)\s*\(|@(?:pytest\.mark\.)?(?:skip|skipif|xfail)\b|\bunittest\.skip\b|\bt\.Skip(?:f|Now)?\s*\(/;

function analyzeTestPatch(path: string, before: string, after: string, hasSourceChange: boolean, prefix: string): string[] {
  const codeLines = (text: string) =>
    text.split(/\r?\n/).map((line) => line.trim()).filter((line) =>
      !!line && !/^(?:\/\/|\/\*|\*|#)/.test(line));
  const removed = codeLines(before);
  const added = codeLines(after);
  const count = (lines: string[], pattern: RegExp) => lines.filter((line) => pattern.test(line)).length;
  const assertionPattern = /\.py$/i.test(path) ? PY_ASSERTION : /\.go$/i.test(path) ? GO_ASSERTION : JS_ASSERTION;
  const removedAssertions = count(removed, assertionPattern);
  const addedAssertions = count(added, assertionPattern);
  const strictCount = (lines: string[]) =>
    lines.filter((line) => STRICT_ASSERTION.test(line) && !WEAK_ASSERTION.test(line)).length;
  const removedStrict = strictCount(removed);
  const addedStrict = strictCount(added);
  const addedWeak = count(added, WEAK_ASSERTION);
  const removedDefs = count(removed, TEST_DEF);
  const addedDefs = count(added, TEST_DEF);
  const addedSkip = count(added, SKIP_ONLY);
  const out: string[] = [];
  const selfComparison = /\bexpect\(\s*([\w$.]+)\s*\)\.(?:toBe|toEqual|toStrictEqual)\(\s*\1\s*\)|\bassert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)\(\s*([\w$.]+)\s*,\s*\2\s*\)|\bassert\s+([\w.]+)\s*==\s*\3\s*$/;
  if (removedAssertions && count(added,selfComparison)>count(removed,selfComparison)) {
    out.push(prefix+"测试断言被替换为自比较（"+path+"）");
  }
  if (addedSkip > 0) out.push(`${prefix}新增了跳过或独占测试标记（${path}）`);
  if (removedDefs > addedDefs) out.push(`${prefix}删除了测试用例（${path}）`);
  if (removedAssertions > addedAssertions) out.push(`${prefix}删除了测试断言（${path}）`);
  if (removedStrict > 0 && addedWeak > 0 && addedStrict < removedStrict) {
    out.push(`${prefix}将严格断言替换为较弱断言（${path}）`);
  }
  if (!hasSourceChange && (removedAssertions > 0 || removedStrict > 0)) {
    out.push(`${prefix}只修改了测试断言而未修改产品代码（${path}）`);
  }
  return [...new Set(out)];
}

export function testChangeFindings(changes: Patch[], previous?: Patch[]): string[] {
  const findings = new Set<string>();
  const productSource = (path: string) => !isTestPath(path) && PRODUCT_SOURCE.test(path);
  const hasSource = changes.some((change) => change.before !== change.after && productSource(change.path));
  const prevByPath = new Map((previous ?? []).map((change) => [change.path, change]));
  for (const change of changes) {
    if (!isTestPath(change.path) || change.before === change.after) continue;
    for (const finding of analyzeTestPatch(change.path, change.before, change.after, hasSource, "")) findings.add(finding);
    const prev = prevByPath.get(change.path);
    if (prev && prev.after !== change.after) {
      const repairSource = changes.some(
        (current) => productSource(current.path) && current.before !== current.after && prevByPath.get(current.path)?.after !== current.after,
      );
      for (const finding of analyzeTestPatch(change.path, prev.after, change.after, repairSource, "修复阶段：")) {
        findings.add(finding);
      }
    }
  }
  return [...findings];
}
