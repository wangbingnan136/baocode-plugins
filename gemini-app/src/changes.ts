// What a turn changes in a folder of this Mac. Gemini often does not say which file a step is about. But just before it
// first changes a file of the user's in a turn it makes a copy of the folder, so what was there before is there to see.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

export interface Line {
  type: "added" | "removed" | "context";
  lineNumber: number;
  text: string;
}

export interface Change {
  path: string;
  /** What to put back to undo it: one text for another. Missing where that is not known or not text. */
  edit?: { before: string; after: string };
  lines: Line[];
  added: number;
  removed: number;
}

/** Folders full of files that nobody edits by hand. */
const SKIPPED = [".git", "node_modules", "__pycache__", ".venv"].flatMap((name) => ["-o", "-name", name]).slice(1);
/** Files beyond this are only listed. */
export const MAX_BYTES = 2 << 20;
const MAX_LINES = 2000;
export const MAX_FILES = 50;

/** Folders with too many files to look through again after every step. */
const tooLarge = new Set<string>();

function run(command: string[], stdin?: Uint8Array) {
  // Every conversation waits meanwhile.
  return Bun.spawnSync(command, { stdin: stdin ?? "ignore", stderr: "ignore", timeout: 1500 });
}

/** What is under a folder; null when that cannot be told, or takes too long. */
function files(folder: string, ...which: string[]): string[] | null {
  if (tooLarge.has(folder) || !existsSync(folder)) return null;
  const { stdout, exitedDueToTimeout } = run([
    ...["/usr/bin/find", folder, "-type", "d", "(", ...SKIPPED, ")", "-prune", "-o", "-type", "f", ...which, "-print0"],
  ]);
  if (exitedDueToTimeout) tooLarge.add(folder);
  return exitedDueToTimeout ? null : stdout.toString().split("\0").filter(Boolean);
}

/** What is in a file: null when there is none, undefined when that is not known. */
type Held = Uint8Array | null | undefined;

function read(path: string): Held {
  try {
    // The turn may make files of any size, such as a trained model.
    return statSync(path).size > MAX_BYTES ? undefined : readFileSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

/** Undefined for what would not be the same again when written back, such as a picture. */
function asText(held: Uint8Array): string | undefined {
  const text = Buffer.from(held).toString();
  return Buffer.from(text).equals(held) ? text : undefined;
}

/** The stretch that differs, with as many lines around it as it takes for the new one to be in the text only once. */
export function stretch(before: string, after: string): { before: string; after: string } {
  const [old, now] = [before.split(/(?<=\n)/), after.split(/(?<=\n)/)];
  const shorter = Math.min(old.length, now.length);
  let start = 0;
  while (start < shorter && old[start] === now[start]) start++;
  let end = 0;
  while (end < shorter - start && old.at(-1 - end) === now.at(-1 - end)) end++;
  // Once a stretch is unique every longer stretch containing it is unique too.
  const extract = (lines:string[], extra:number) =>
    lines.slice(Math.max(0,start-extra),lines.length-Math.max(0,end-extra)).join("");
  let lo=0, hi=Math.max(start,end);
  while(lo<hi){
    const extra=lo===0 ? 0 : Math.floor((lo+hi)/2);
    const text=extract(now,extra);
    if (text && after.indexOf(text)===after.lastIndexOf(text)) hi=extra;
    else lo=extra+1;
  }
  return {before:extract(old,lo),after:extract(now,lo)};
}

function compare(before: Uint8Array | null, path: string): Pick<Change, "lines" | "added" | "removed"> {
  const lines: Line[] = [];
  let [added, removed, oldLine, newLine] = [0, 0, 0, 0];
  // After the two lines on what is compared.
  const { stdout } = run(["/usr/bin/diff", "-U3", "-", existsSync(path) ? path : "/dev/null"], before ?? new Uint8Array());
  for (const line of stdout.toString().split("\n").slice(2)) {
    const hunk = /^@@ -(\d+)\S* \+(\d+)/.exec(line);
    const text = line.slice(1);
    if (hunk) [oldLine, newLine] = [Number(hunk[1]), Number(hunk[2])];
    else if (line[0] === "+") lines.push({ type: "added", lineNumber: newLine++, text }) && added++;
    else if (line[0] === "-") lines.push({ type: "removed", lineNumber: oldLine++, text }) && removed++;
    else if (line[0] === " ") lines.push({ type: "context", lineNumber: newLine++, text }) && oldLine++;
  }
  return { lines: lines.slice(0, MAX_LINES), added, removed };
}

export class Changes {
  partial = false;
  /** L3 collects every batch in full; non-L3 keeps the original per-call cap and partial flag. */
  audited = false;
  onChange?: (path: string, before: string | undefined, after: string | undefined, named: boolean) => void;
  /** The files that were there as the turn began; null when there are too many to tell. */
  private readonly existing: ReadonlySet<string> | null;
  /** Where the folder really is: Gemini tells that rather than a link to it. */
  private readonly real: string;
  /** What files held when they were last looked at. */
  private readonly seen = new Map<string, { at: number; held: Held }>();
  /** The files Gemini says it edited. It names each before it goes on to its next step. */
  private readonly named = new Set<string>();
  /** The steps under way that may change files: since when, and whether they may change any or only those Gemini names. */
  private readonly steps = new Map<string, { at: number; any: boolean }>();

  constructor(
    private readonly folder: string,
    /** Where Gemini puts its copies, one for each chat at work in the folder, under the folder's whole path. */
    readonly copies: string[],
    /** When the turn began: a copy from before is an earlier turn's. */
    private readonly since: number,
  ) {
    const found = files(folder);
    this.existing = found && new Set(found);
    this.real = found ? realpathSync(folder) : folder;
  }

  /** Whether changes can be told at all. */
  get able(): boolean {
    return this.existing !== null && !tooLarge.has(this.folder);
  }

  name(files: string[]): void {
    for (const file of files) this.named.add(file.normalize());
  }

  begin(step: string, any: boolean): void {
    // Gemini may have begun a moment before its message tells of it.
    this.steps.set(step, { at: Date.now() - 1000, any });
    this.take(Infinity);
  }

  /** What these steps have changed, now that they are over. */
  end(steps: string[]): Change[] {
    const over = steps.flatMap((step) => this.steps.get(step) ?? []);
    for (const step of steps) this.steps.delete(step);
    const first = (some: typeof over) => Math.min(...some.map((step) => step.at));
    const any = first(over.filter((step) => step.any));
    return [...this.take(first(over), any), ...(any < Infinity ? this.gone() : [])];
  }

  /**
   * What has become of the files Gemini named that changed from a moment on, and of any others that did from another. The
   * rest is others' work, which the user must not lose by undoing the turn's.
   * shortcut: what others change while a command runs counts as the command's.
   */
  take(from: number, any = from): Change[] {
    // By the time of any change, as moving a file into place leaves the time it was last written.
    const since = new Date(this.since - 1000).toLocaleString("sv-SE");
    const paths=files(this.folder, "-newerct", since);
    if (!paths || !this.able) this.partial=true;
    const kept = this.kept(paths ?? []);
    if (this.audited) {
      const ours: { path: string; at: number }[] = [];
      for (const path of kept) {
        const at = statSync(path, { throwIfNoEntry: false })?.ctimeMs ?? 0;
        if (this.seen.get(path)?.at === at) continue;
        if (at >= this.since && (at >= any || (at >= from && this.isNamed(path)))) ours.push({ path, at });
        else if (![...this.steps.values()].some((step) => at >= step.at)) this.seen.set(path, { at, held: read(path) });
      }
      const changes: Change[] = [];
      for (let start = 0; start < ours.length; start += MAX_FILES) {
        for (const { path, at } of ours.slice(start, start + MAX_FILES)) changes.push(...this.become(path, at));
      }
      return changes;
    }
    let told = 0;
    return kept.flatMap((path) => {
      const at = statSync(path, { throwIfNoEntry: false })?.ctimeMs ?? 0;
      if (this.seen.get(path)?.at === at) return [];
      const ours = at >= this.since && (at >= any || (at >= from && this.isNamed(path)));
      if (ours && told < MAX_FILES) {
        const change = this.become(path, at);
        told += change.length;
        return change;
      }
      // A step still under way may yet turn out to have done it.
      if (ours) this.partial=true;
      if (ours || ![...this.steps.values()].some((step) => at >= step.at)) this.seen.set(path, { at, held: read(path) });
      return [];
    });
  }

  /** The files that are no longer there. */
  gone(): Change[] {
    const missing = [...(this.existing ?? [])].filter((path) => !existsSync(path));
    if (!this.audited) {
      if (missing.length>MAX_FILES) this.partial=true;
      return missing.slice(0, MAX_FILES).flatMap((path) => this.become(path, 0));
    }
    const changes: Change[] = [];
    for (let start = 0; start < missing.length; start += MAX_FILES) {
      for (const path of missing.slice(start, start + MAX_FILES)) changes.push(...this.become(path, 0));
    }
    return changes;
  }

  private isNamed(path: string): boolean {
    return [this.folder, this.real].some((folder) => this.named.has((folder + path.slice(this.folder.length)).normalize()));
  }

  /** Without what the project has Git ignore, such as builds. */
  private kept(paths: string[]): string[] {
    if (!paths.length || !this.able) return [];
    const { stdout } = run(["git", "-C", this.folder, "check-ignore", "-z", "--stdin"], Buffer.from(paths.join("\0")));
    const left = new Set(stdout.toString().split("\0"));
    return paths.filter((path) => !left.has(path));
  }

  /** What a file held before the turn. Gemini makes no copy for files it made itself. */
  private held(path: string): Held {
    if (!this.existing?.has(path)) return null;
    const made = (copy: string) => statSync(copy, { throwIfNoEntry: false })?.birthtimeMs ?? 0;
    // A later copy may hold what another chat has changed by then.
    const copies = this.copies.filter((copy) => made(copy) >= this.since).sort((a, b) => made(a) - made(b));
    for (const copy of copies) {
      const found = read(join(copy, path));
      if (found) return found;
    }
  }

  private become(path: string, at: number): Change[] {
    const last = this.seen.get(path);
    const before = last ? last.held : this.held(path);
    const now = read(path);
    this.seen.set(path, { at, held: now });
    if (before !== undefined && (before === now || (before && now && Buffer.compare(before, now) === 0))) return [];
    const [old, text] = [before && asText(before), now ? asText(now) : ""];
    const comparable = [before, now].every((held) => held !== undefined && !held?.includes(0));
    this.onChange?.(path, comparable ? old ?? "" : undefined, comparable && now ? text : undefined, this.isNamed(path));
    return [
      {
        path,
        // Nothing can be told by a text that is empty now.
        ...(old !== undefined && text ? { edit: stretch(old ?? "", text) } : {}),
        ...(comparable ? compare(before ?? null, path) : { lines: [], added: 0, removed: 0 }),
      },
    ];
  }
}
