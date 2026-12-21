// Each agent kernel against the app as released: its runner, whose sdk.js and
// acp.js are all a plugin gets for @baocode/kernel-sdk and @baocode/kernel-acp.
// What a plugin needs from them and they lack fails here rather than on users'
// machines.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@baocode/kernel-sdk";

type Entry = Record<string, any>;
const here = import.meta.dir;
const host = join(here, "../baocode/assets/kernel_host");
const runner = join(host, "runner.js");
const kernels: string[] = JSON.parse(
  readFileSync(join(here, "catalog.json"), "utf8"),
)
  .filter((entry: Entry) => (entry.type ?? "kernel") === "kernel")
  .map((entry: Entry) => entry.id);

const js = new Bun.Transpiler({ loader: "js" });
const ts = new Bun.Transpiler({ loader: "ts" });
const released: Record<string, Set<string>> = Object.fromEntries(
  ["sdk", "acp"].map((name) => [
    `@baocode/kernel-${name}`,
    new Set(js.scan(readFileSync(join(host, `${name}.js`), "utf8")).exports),
  ]),
);

// The runner hands these over as plain objects, so a name they lack is
// undefined at run time, not an error when the plugin loads.
test.each(kernels)("%s imports only what the released app exports", (id) => {
  const missing: string[] = [];
  for (const file of new Bun.Glob("src/**/*.ts").scanSync(join(here, id))) {
    // Transpiling drops type-only imports, which never reach the runner.
    const code = ts.transformSync(readFileSync(join(here, id, file), "utf8"));
    const imports = code.matchAll(
      /\{([^}]*)\}\s*from\s*["'](@baocode\/kernel-(?:sdk|acp))["']/g,
    );
    for (const [, names, module] of imports) {
      for (const name of names.split(",")) {
        const imported = name.trim().split(/\s+as\s+/)[0];
        if (imported && !released[module].has(imported)) {
          missing.push(`${file}: ${imported} from ${module}`);
        }
      }
    }
  }
  expect(missing).toEqual([]);
});

// The runner writes one JSON-RPC message per line on stdout.
async function replyTo(
  id: number,
  stdout: ReadableStream<Uint8Array>,
): Promise<Entry | undefined> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stdout) {
    pending += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      try {
        const message = JSON.parse(line);
        if (message.id === id) return message;
      } catch {}
    }
  }
  return undefined;
}

test.each(kernels)(
  "%s answers initialize through the app's runner",
  async (id) => {
    const dir = join(here, id);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const entry = pkg.baocode?.entry ?? pkg.main ?? "index.js";
    const data = mkdtempSync(join(tmpdir(), `smoke-${id}-`));
    const proc = Bun.spawn(
      [process.execPath, "run", runner, "--plugin", dir, "--entry", entry],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    try {
      proc.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: PROTOCOL_VERSION,
            appVersion: "0.0.0",
            platform:
              { darwin: "macos", win32: "windows" }[process.platform as string] ??
              process.platform,
            arch: process.arch,
            dataDir: data,
            pluginDataDir: data,
            locale: "en",
            config: {},
            secrets: {},
            proxyEnv: {},
          },
        }) + "\n",
      );
      proc.stdin.flush();
      const reply = await replyTo(1, proc.stdout);
      if (reply === undefined || reply.error !== undefined) {
        proc.kill();
        const stderr = await new Response(proc.stderr).text();
        throw new Error(
          `${id}: ${JSON.stringify(reply?.error ?? "exited without a reply")}\n${stderr}`,
        );
      }
      expect(reply.result).toBeDefined();
    } finally {
      proc.kill();
      rmSync(data, { recursive: true, force: true });
    }
  },
  15_000,
);
