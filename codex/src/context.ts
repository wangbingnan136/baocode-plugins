// How full a thread's context is. Codex tells that only as it takes a thread up
// again, which waits for the next message: what it told last is kept here, for a
// conversation to show from the moment it is opened.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KernelHostContext } from "@baocode/kernel-sdk";

/** `asked` is the size picked at the time: Codex makes a little less of it, `window`. */
export type KeptContext = { used: number; window: number; asked: number };

const folder = (host: KernelHostContext) => join(host.pluginDataDir, "thread-context");
const file = (host: KernelHostContext, thread: string) =>
  join(folder(host), `${encodeURIComponent(thread)}.json`);

export function keepContext(host: KernelHostContext, thread: string, context: KeptContext): void {
  try {
    mkdirSync(folder(host), { recursive: true });
    writeFileSync(file(host, thread), JSON.stringify(context));
  } catch (error) {
    host.log?.("warn", "Could not keep how full the context is", { error: String(error) });
  }
}

export function keptContext(host: KernelHostContext, thread: string): KeptContext | undefined {
  try {
    const kept = JSON.parse(readFileSync(file(host, thread), "utf8")) as KeptContext;
    if (kept.used > 0 && kept.window > 0) return kept;
  } catch {
    // Nothing told yet since this is kept.
  }
}
