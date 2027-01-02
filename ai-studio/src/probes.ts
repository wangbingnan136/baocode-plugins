import { createHash } from "node:crypto";
import { statSync } from "node:fs";

export function fingerprint(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function executableId(file: string): string {
  const s = statSync(file, {throwIfNoEntry: false});
  return fingerprint(file, s?.dev, s?.ino, s?.size, s?.mtimeMs, s?.ctimeMs);
}

// A refresh joins an in-flight probe. Clearing while it runs cannot repopulate the cache.
export class Probes<T> {
  private readonly entries = new Map<string, {pending: Promise<T>; expires: number}>();
  constructor(private readonly ttl: number, private readonly cacheable: (value: T) => boolean = () => true) {}

  peek(key: string) {
    const hit = this.entries.get(key);
    return hit && hit.expires > Date.now() ? hit.pending : undefined;
  }

  get(key: string, load: () => Promise<T>, refresh = false): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && (hit.expires === Infinity || (!refresh && hit.expires > Date.now()))) return hit.pending;
    const item = {pending: load(), expires: Infinity};
    this.entries.set(key, item);
    if (this.entries.size > 8) this.entries.delete(this.entries.keys().next().value!);
    item.pending.then(
      value => { item.expires = this.cacheable(value) ? Date.now() + this.ttl : 0; },
      () => { if (this.entries.get(key) === item) this.entries.delete(key); },
    );
    return item.pending;
  }

  clear() { this.entries.clear(); }
}
