import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE = fileURLToPath(new URL("../helper/key.swift", import.meta.url));

async function run(command: string[]): Promise<string> {
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(error.trim() || `${command[0]} exited with ${code}`);
  return out.trim();
}

/**
 * The key to Gemini's saved chats. The Keychain grants access to a program, so a small one of our own asks for
 * it: granting Bun would hand Gemini's sign-in key to every script it runs. macOS asks the user the first time.
 */
export async function loadKey(dataDir: string): Promise<Buffer> {
  // The grant belongs to this very build, so it is built again only when its source changes.
  const version = Bun.hash(readFileSync(SOURCE)).toString(36);
  const helper = join(dataDir, `key-${version}`, "BaoCode Gemini App");
  if (!existsSync(helper)) {
    mkdirSync(dirname(helper), { recursive: true });
    const fresh = `${helper}.${process.pid}`;
    await run(["/usr/bin/xcrun", "swiftc", "-O", SOURCE, "-o", fresh]);
    renameSync(fresh, helper);
  }
  return Buffer.from(await run([helper]), "hex");
}
