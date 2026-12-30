import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const edits = new Map<string, Promise<void>>();

export async function writeConfig(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${randomUUID()}`;
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

// Serialize the read as well as the rename across sessions sharing a settings file.
export function editConfig<T extends object>(file: string, change: (current: T) => T): Promise<void> {
  const next = (edits.get(file) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const raw = await readFile(file, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    const current = JSON.parse(raw.trim() || "{}");
    if (!current || typeof current !== "object" || Array.isArray(current)) throw new Error("Invalid configuration object");
    const revised = change(current);
    if (revised !== current) await writeConfig(file, revised);
  });
  edits.set(file, next);
  return next.finally(() => {
    if (edits.get(file) === next) edits.delete(file);
  });
}
