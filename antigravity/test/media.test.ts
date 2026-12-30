// What the user attaches that the model watches or listens to itself (src/media.ts).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mediaIn, mediaNamed, shrink } from "../src/media.ts";

/** A second of red with a tone, 64 x 48. */
const VIDEO = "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";
const MB = 1024 * 1024;
let dir: string;
const at = (name: string) => path.join(dir, name);
const file = (name: string, size = 10) => {
  mkdirSync(path.dirname(at(name)), { recursive: true });
  writeFileSync(at(name), Buffer.alloc(size, 7));
  return at(name);
};
const text = (words: string) => ({ type: "text", text: words });
/** Stands for the Mac's converters: makes a file of the size given for each step. */
const shrinks = (...sizes: number[]) => {
  const asked: string[] = [];
  const run: typeof shrink = async (from, to, type, step) => {
    asked.push(`${path.basename(from)} ${type} ${step}`);
    if (!sizes[step]) return false;
    writeFileSync(to, Buffer.alloc(sizes[step]!, step + 1));
    return true;
  };
  return { asked, run };
};
const left = () => readdirSync(tmpdir()).filter((name) => name.startsWith("baocode-agy-media-"));

beforeEach(() => (dir = mkdtempSync(path.join(tmpdir(), "agy-media-test-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("finds what the user's words name as the app writes it, once each, and only what is there to watch or hear", () => {
  for (const name of ["a/clip.MOV", "My clip.mp4", "memo.m4a", "会议.wav", "shot.png", "notes.md"]) file(name);
  const words = `看 @a/clip.MOV。@"My clip.mp4" and @${at("memo.m4a")}. Again @a/clip.MOV: @"会议.wav" @shot.png @notes.md @gone.mp4 me@x.mp4 @override`;
  expect(mediaNamed([text(words), text("<system-reminder>\n@memo.m4a\n</system-reminder>")], dir)).toEqual([
    { name: "a/clip.MOV", file: at("a/clip.MOV"), type: "video/quicktime" },
    { name: "My clip.mp4", file: at("My clip.mp4"), type: "video/mp4" },
    { name: at("memo.m4a"), file: at("memo.m4a"), type: "audio/mp4" },
    { name: "会议.wav", file: at("会议.wav"), type: "audio/wav" },
  ]);
  expect(mediaNamed([text(`@~/${path.relative(homedir(), at("memo.m4a"))}`)], "/")).toHaveLength(1);
});

test("only explicit mentions attach files, including Chinese names, independently", async () => {
  file("clip.mp4");
  file("会议.wav");
  mkdirSync(at("broken.mov"));
  const { blocks } = await mediaIn([text("mail@clip.mp4 看 @会议.wav 和 @broken.mov")], dir);
  expect(blocks.map((b) => b.type)).toEqual(["text", "audio"]);
  const denied = await mediaIn([text("@clip.mp4")], dir, { allow: async () => false });
  expect(denied.blocks).toEqual([]);
});

test("each goes with its name before it: a video as a resource, a recording as audio", async () => {
  file("a.mp4");
  file("b.wav");
  const { asked, run } = shrinks();
  const { blocks, shrunk, left } = await mediaIn([text("@a.mp4 @b.wav")], dir, { shrinks: run });
  const data = Buffer.alloc(10, 7).toString("base64");
  expect(blocks).toEqual([
    { type: "text", text: expect.stringContaining("@a.mp4, attached by the user") },
    { type: "resource", resource: { uri: pathToFileURL(at("a.mp4")).href, mimeType: "video/mp4", blob: data } },
    { type: "text", text: expect.stringContaining("@b.wav, attached by the user") },
    { type: "audio", mimeType: "audio/wav", data },
  ]);
  expect([asked, shrunk, left]).toEqual([[], [], []]);
});

test("a big one goes smaller, and smaller still when that is not enough", async () => {
  file("a.mov", 3 * MB);
  file("b.wav", 3 * MB);
  const once = shrinks(1 * MB);
  const first = await mediaIn([text("@a.mov @b.wav")], dir, { shrinks: once.run });
  expect(once.asked).toEqual(["a.mov video/quicktime 0", "b.wav audio/wav 0"]);
  expect(first.shrunk).toEqual([{ name: "a.mov", from: 3, to: 1 }, { name: "b.wav", from: 3, to: 1 }]);
  expect(first.blocks[1]).toMatchObject({ resource: { mimeType: "video/mp4" } });
  expect(first.blocks[3]).toMatchObject({ type: "audio", mimeType: "audio/mp4" });

  const twice = shrinks(9 * MB, 4 * MB);
  file("a.mov", 25 * MB);
  expect((await mediaIn([text("@a.mov")], dir, { shrinks: twice.run })).shrunk).toEqual([{ name: "a.mov", from: 25, to: 4 }]);
  // No smaller by that, or not to be read: as it is, if it is let in.
  file("a.mov", 3 * MB);
  for (const run of [shrinks(5 * MB).run, shrinks().run]) {
    const { blocks, shrunk } = await mediaIn([text("@a.mov")], dir, { shrinks: run });
    expect([blocks.length, shrunk]).toEqual([2, []]);
  }
});

test("what is over agy's limits, for one or for the message, is left to its path", async () => {
  file("huge.mp4", 21 * MB);
  file("one.mp4", 14 * MB);
  file("two.mp4", 14 * MB);
  const { run } = shrinks();
  const before = left();
  expect(await mediaIn([text("@huge.mp4")], dir, { shrinks: run })).toEqual({ blocks: [], shrunk: [], left: ["huge.mp4"] });
  expect((await mediaIn([text("@one.mp4 @two.mp4")], dir, { shrinks: run })).left).toEqual([]);
  const picture = { type: "image", source: { type: "base64", data: "A".repeat(4 * MB) } };
  expect((await mediaIn([picture, text("@one.mp4 @two.mp4")], dir, { shrinks: run })).left).toEqual(["two.mp4"]);
  expect(left()).toEqual(before);
});

test.skipIf(process.platform !== "darwin")("a Mac shrinks both by what it has", async () => {
  writeFileSync(at("it's mine.mp4"), Buffer.from(VIDEO, "base64"));
  copyFileSync(at("it's mine.mp4"), at("sound.m4a"));
  // Often, as it once failed four times in ten.
  const often = Array.from({ length: 8 }, (_, n) => shrink(at("it's mine.mp4"), at(`${n}.mp4`), "video/mp4", n % 2));
  expect(await Promise.all(often)).toEqual(often.map(() => true));
  expect(await shrink(at("sound.m4a"), at("out.m4a"), "audio/mp4", 0)).toBe(true);
  expect(await shrink(at("sound.m4a"), at("again.m4a"), "audio/mp4", 1)).toBe(false);
  file("broken.mov");
  expect(await shrink(at("broken.mov"), at("no.mp4"), "video/quicktime", 0)).toBe(false);
}, 20_000);
