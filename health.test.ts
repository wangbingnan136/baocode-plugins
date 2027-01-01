import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import amp from "./amp/src/index.ts";
import codex from "./codex/src/index.ts";
import crush from "./crush/src/index.ts";
import droid from "./droid/src/index.ts";
import pi from "./pi/src/index.ts";
import { createSessionEmitter } from "@baocode/kernel-sdk";
import { AgyRuntimeManager } from "./antigravity/src/runtime.ts";
import { runVersionCommand } from "./antigravity/src/release.ts";
import { readMacOsKeychainAgyMetadata } from "./antigravity/src/credentials.ts";
import { CodexClient } from "./codex/src/client.ts";
import { makeHost, sessionDefaults } from "./test-support/kernel.ts";

async function expectChildExit(binaryPath: string) {
  const pid = Number(readFileSync(binaryPath + ".pid", "utf8"));
  expect(pid).toBeGreaterThan(1);
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    await Bun.sleep(30);
  }
  throw new Error("Child still running for " + binaryPath);
}

test.skipIf(process.platform === "win32")("Antigravity probes stop children that keep their output open", async () => {
  const dir = mkdtempSync(join(tmpdir(), "baocode-probe-"));
  try {
    await Promise.all(["version", "metadata"].map(async (name) => {
      const bin = join(dir, name);
      writeFileSync(bin, '#!/bin/sh\nsleep 5 &\necho $! > "$0.pid"\nexit 0\n', { mode: 0o755 });
      const start = Date.now();
      if (name === "version") await runVersionCommand(bin, { PATH: "/usr/bin:/bin" }, 1000);
      else await readMacOsKeychainAgyMetadata({ securityBin: bin, timeoutMs: 1000 });
      expect(Date.now() - start).toBeLessThan(3500);
      await expectChildExit(bin);
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "version checks time out even if the CLI exits and a child holds both pipes",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "baocode-version-"));
    try {
      await Promise.all([amp, codex, crush, droid, pi].map(async (kernel, index) => {
        const binaryPath = join(dir, "cli-" + index);
        writeFileSync(binaryPath, [
          "#!/bin/sh",
          "echo version",
          "sleep 8 &",
          'echo $! > "$0.pid"',
          "exit 0",
        ].join("\n"), { mode: 0o755 });
        const host = makeHost({ config: { binaryPath }, env: { PATH: process.env.PATH, HOME: dir } });
        const result = await kernel.checkHealth!(host);
        expect(result.status, binaryPath).toBe("failed");
        expect([result.message, result.detail].join(" ")).toMatch(/timed out/i);
        await expectChildExit(binaryPath);
      }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  6500,
);

test.skipIf(process.platform === "win32")(
  "cancelling a turn or closing a session reaps only that plugin's children",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "baocode-cancel-"));
    const sibling = Bun.spawn(["/bin/sleep", "12"], { cwd: dir, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    try {
      const cases = { amp, droid, crush, pi, codex, antigravity: null };
      await Promise.all(Object.entries(cases).map(async ([name, kernel]) => {
        const binaryPath = join(dir, "fake-" + name);
        writeFileSync(binaryPath, [
          "#!/bin/sh",
          "/bin/sh -c 'trap \"\" TERM; echo $$ > \"$1.pid\"; exec sleep 8' child \"$0\" &",
          "wait",
        ].join("\n"), { mode: 0o755 });
        const emit = createSessionEmitter(() => {}, () => {});
        const env = { PATH: process.env.PATH, HOME: dir };
        const host = makeHost({ config: { binaryPath }, env, pluginDataDir: dir, dataDir: dir });
        let stop: () => Promise<void>;
        if (!kernel) {
          const runtime = new AgyRuntimeManager(host, {
            binaryPath, autoWarm: false, adoptLegacy: false, probeCredential: async () => null,
          });
          const transport = await runtime.start(dir);
          stop = async () => { await transport.close(500); await runtime.stopAll(); };
        } else if (name === "codex") {
          const client = new CodexClient({ executable: binaryPath, cwd: dir, env });
          stop = () => client.close();
        } else {
          const session = await kernel.createSession({
            ...sessionDefaults(), host, cwd: dir, instanceId: name, emit, settings: {},
          });
          const preparing = name === "pi";
          const task = preparing ? session.prepare!(emit) : session.send({ id: "first", text: "test" }, emit);
          stop = async () => {
            if (!preparing) await session.cancel!();
            await session.dispose!();
            await task;
          };
        }
        try {
          for (let i = 0; i < 200 && !existsSync(binaryPath + ".pid"); i++) await Bun.sleep(10);
          expect(existsSync(binaryPath + ".pid"), name).toBe(true);
        } finally {
          await stop();
        }
        await expectChildExit(binaryPath);
      }));
      expect(sibling.exitCode).toBeNull();
    } finally {
      sibling.kill();
      await sibling.exited;
      rmSync(dir, { recursive: true, force: true });
    }
  },
  7000,
);

test.skipIf(process.platform === "win32")(
  "overlapping sends cannot replace the running turn in a single session",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "baocode-overlap-"));
    try {
      const binaryPath = join(dir, "fake-cli");
      writeFileSync(binaryPath, "#!/bin/sh\nsleep 1\n", { mode: 0o755 });
      const host = makeHost({ config: { binaryPath }, env: { PATH: process.env.PATH, HOME: dir } });
      for (const [name, kernel] of Object.entries({ amp, droid, crush, pi })) {
        const ended: string[] = [];
        const emit = createSessionEmitter((e) => {
          if (e.type === "turnEnded" && e.interrupted) ended.push(e.turnId);
        }, () => {});
        const session = await kernel.createSession({
          ...sessionDefaults(), host, cwd: dir, instanceId: name, settings: {}, emit,
        });
        const first = session.send({ id: "first", text: "one" }, emit);
        try {
          await expect(session.send({ id: "second", text: "two" }, emit), name)
            .rejects.toThrow("already in progress");
          await session.cancel!();
          await first;
          expect(ended, name).toEqual(["first"]);
        } finally {
          await session.dispose!();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  8000,
);
