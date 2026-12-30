// Videos and recordings of the user's, handed to the model in the message itself, for it to
// watch and listen to. The app names a file it was given by its path (`@clip.mov`), which
// left it to the agent to open: by agy's own tool at best, by programs it went looking for
// at worst. agy takes media in the prompt (ACP), and then sends it to Google again with
// every request (4 MB for a video of 3, measured with 1.6.5). So a big one goes as small as
// the model takes it in: it looks at about a frame a second, and hears at 16 kHz.
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MB = 1024 * 1024;
/** agy's own limits, for one and for a message: beyond them it turns all of it away. */
const MOST = 20 * MB;
const MOST_TOGETHER = 30 * MB;
/** Up to here one goes as it is. */
const SMALL = 2 * MB;
/** One shrunk to more than this is shrunk further, if it can be. */
const GOOD = 8 * MB;

const TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
  ".3gp": "video/3gpp",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".flac": "audio/flac",
  ".aiff": "audio/aiff",
  ".aif": "audio/aiff",
};

/** Shrinks a video by what every Mac has: `<from> <to> <longest side> <frames a second>`. */
const SHRINK_VIDEO = `
ObjC.import('Foundation'); ObjC.import('AVFoundation'); ObjC.import('CoreMedia');
function run([from, to, side, rate]) {
  $.NSBundle.bundleWithPath('/System/Library/Frameworks/AVFoundation.framework').load;
  const of = (name) => $.NSClassFromString(name);
  const asset = of('AVURLAsset').URLAssetWithURLOptions($.NSURL.fileURLWithPath(from), $());
  const frames = of('AVMutableVideoComposition').videoCompositionWithPropertiesOfAsset(asset);
  frames.setFrameDuration($.CMTimeMake(1, Number(rate)));
  const preset = side > 640 ? 'AVAssetExportPreset960x540' : 'AVAssetExportPreset640x480';
  const session = of('AVAssetExportSession').exportSessionWithAssetPresetName(asset, preset);
  session.setOutputURL($.NSURL.fileURLWithPath(to));
  session.setOutputFileType('public.mpeg-4');
  session.setVideoComposition(frames);
  // Not called as a method: the handler made of it runs on another thread, which broke the script four times in ten.
  session.performSelectorWithObject('exportAsynchronouslyWithCompletionHandler:', $());
  while ([0, 1, 2].includes(Number(session.status))) delay(0.05);
  if (Number(session.status) !== 3) throw new Error('not exported');
}`;

/**
 * Writes `file` to `to`, smaller; how small, by `step`. False where that cannot be.
 *
 * shortcut: on a Mac alone. Elsewhere a big one is left to agy's tools, until
 * someone asks; an ffmpeg on the PATH could do it.
 */
export async function shrink(file: string, to: string, type: string, step: number): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const command = type.startsWith("audio/")
    ? step === 0 && ["/usr/bin/afconvert", "-f", "m4af", "-d", "aac@16000", "-c", "1", "-b", "32000", file, to]
    : ["/usr/bin/osascript", "-l", "JavaScript", "-e", SHRINK_VIDEO, file, to, ...(step === 0 ? ["960", "2"] : ["640", "1"])];
  if (!command) return false;
  const made = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 180_000 });
  return (await made.exited) === 0 && existsSync(to);
}

/** The files the user's words name as the app writes them (`@a/b.mov`, `@"My clip.mov"`) that can be watched or heard. */
export function mediaNamed(content: readonly Record<string, unknown>[], cwd: string): { name: string; file: string; type: string }[] {
  const found = new Map<string, { name: string; file: string; type: string }>();
  for (const { type: kind, text } of content) {
    if (kind !== "text" || typeof text !== "string" || text.trimStart().startsWith("<system-reminder>")) continue;
    for (const [, quoted, plain] of text.matchAll(/(?:^|[\s（(，。！？、:：])@(?:"([^"\n]+)"|([\p{L}\p{N}\p{M}_./\\:~+-]+))/gu)) {
      const name = quoted ?? plain!.replace(/[.:]+$/, "");
      const type = TYPES[path.extname(name).toLowerCase()];
      if (!type) continue;
      const file = path.resolve(cwd, name.replace(/^~(?=[\\/])/, homedir()));
      if (!found.has(file) && existsSync(file)) found.set(file, { name, file, type });
    }
  }
  return [...found.values()];
}

export interface Media {
  /** For ACP, each with its name before it: two of them the model mixes up without. */
  blocks: Record<string, unknown>[];
  /** Those shrunk, with their size in MB before and after. */
  shrunk: { name: string; from: number; to: number }[];
  /** Those too big all the same. */
  left: string[];
}

export async function mediaIn(
  content: readonly Record<string, unknown>[],
  cwd: string,
  { shrinks = shrink, allow, failed }: {
    shrinks?: typeof shrink;
    allow?: (absolute: string) => Promise<boolean>;
    failed?: (name: string) => void;
  } = {},
): Promise<Media> {
  const media: Media = { blocks: [], shrunk: [], left: [] };
  const named = mediaNamed(content, cwd);
  if (named.length === 0) return media;
  // Pictures count for the limit too, in base64 here.
  let room = MOST_TOGETHER - content.reduce((sum, block) => sum + (String((block.source as { data?: unknown })?.data ?? "").length * 3) / 4, 0);
  const folder = await mkdtemp(path.join(tmpdir(), "baocode-agy-media-"));
  try {
    for (const { name, file, type } of named) {
      try {
        const target = await realpath(file);
        const info = await stat(target);
        if (!info.isFile() || (allow && !(await allow(target)))) continue;
        const whole = info.size;
        let best = { at: target, size: whole, type };
        for (let step = 0; step < 2 && best.size > (step === 0 ? SMALL : GOOD); step++) {
          const to = path.join(folder, `${media.blocks.length}-${step}.${type.startsWith("audio/") ? "m4a" : "mp4"}`);
          if (!(await shrinks(target, to, type, step))) break;
          const { size } = await stat(to);
          if (size > 0 && size < best.size) best = { at: to, size, type: type.startsWith("audio/") ? "audio/mp4" : "video/mp4" };
        }
        if (best.size > Math.min(MOST, room)) {
          media.left.push(name);
          continue;
        }
        const bytes = await readFile(best.at);
        if (bytes.length > Math.min(MOST, room)) {
          media.left.push(name);
          continue;
        }
        room -= bytes.length;
        if (best.at !== target) media.shrunk.push({ name, from: whole / MB, to: bytes.length / MB });
        const data = bytes.toString("base64");
        media.blocks.push(
          {
            type: "text",
            text: `<system-reminder>\n@${name}, attached by the user, follows as it is. Watch or listen to it yourself, without opening the file.\n</system-reminder>`,
          },
          type.startsWith("audio/")
            ? { type: "audio", mimeType: best.type, data }
            : { type: "resource", resource: { uri: pathToFileURL(file).href, mimeType: best.type, blob: data } },
        );
      } catch {
        failed?.(name);
      }
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  return media;
}
