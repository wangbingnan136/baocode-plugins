// What Gemini draws and composes is only at addresses that ask for its account. So it saves them itself, and BaoCode shows
// the files.
import { copyFileSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { until } from "./app";

/** A picture, or a track, which has a name. */
export interface Media {
  address: string;
  track?: string;
}

function move(file: string, folder: string, name: string): string {
  mkdirSync(folder, { recursive: true });
  const moved = join(folder, name);
  try {
    renameSync(file, moved);
  } catch {
    // It may be on another disk.
    copyFileSync(file, moved);
    rmSync(file);
  }
  return moved;
}

/** Has `save` save a file under a name, and moves it to the folder; null when none came. */
export async function keep(folder: string, save: (name: string) => Promise<boolean>, home = homedir()): Promise<string | null> {
  const name = `gemini-${crypto.randomUUID()}`;
  let found = "";
  // It goes to where the user last saved something from Gemini, which its save panel does not tell.
  const watcher = watch(home, { recursive: true }, (_, path) => {
    if (path && basename(path).startsWith(`${name}.`)) found = join(home, path);
  });
  try {
    if (!(await save(name)) || !(await until(() => existsSync(found), 10_000))) return null;
    return move(found, folder, basename(found));
  } finally {
    watcher.close();
  }
}

/** Moves the files Gemini says it has written, some of them twice, from where it was told to put its tracks and pictures. */
export function collect(files: string[], from: string, folder: string): { pictures: string[]; tracks: string[] } {
  // macOS may spell the same temporary folder with a /private prefix.
  const parent = resolve(from);
  const moved = [...new Set(files.filter(file => {
    const dir = dirname(resolve(file));
    return dir === parent || dir === "/private" + parent;
  }).map(file => join(parent, basename(file))))]
    .filter(file => {
      if (!/\.(png|jpe?g|webp|gif|mp3|m4a|wav|ogg)$/i.test(file)) return false;
      const stat = lstatSync(file, { throwIfNoEntry: false });
      return stat?.isFile() && stat.nlink === 1;
    })
    .map((file) => move(file, folder, `${crypto.randomUUID()}-${basename(file)}`));
  const drawn = (file: string) => /\.(png|jpe?g|webp|gif)$/i.test(file);
  return { pictures: moved.filter(drawn), tracks: moved.filter((file) => !drawn(file)) };
}

/** The files by what they hold; null for what there is none of. */
export function match(media: Media[], pictures: (string | null)[], tracks: string[]): (string | null)[] {
  const left = { pictures: [...pictures], tracks: [...tracks] };
  return media.map(({ track }) => (track ? left.tracks : left.pictures).shift() ?? null);
}

/** Pictures as they are and links to tracks; for what was not saved, its address. `picture` is what one is called. */
export function show(media: Media[], files: (string | null)[], picture: string): string {
  return media
    .map(({ address, track }, index) => {
      const name = track ?? `${picture} ${index + 1}`;
      const file = files[index];
      return file ? `${track ? "" : "!"}[${name}](<${file}>)` : `[${name}](${address})`;
    })
    .join("\n\n");
}
