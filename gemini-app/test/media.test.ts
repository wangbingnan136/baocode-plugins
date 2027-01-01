import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GeminiApp } from "../src/app";
import { Dialog } from "../src/dialog";
import { collect, keep, match, type Media, show } from "../src/media";
import { Message } from "../src/proto";
import { mediaIn } from "../src/reply";
import { encode, type Fields } from "./fake_gemini";

const SAVE = "Name:Download image\nTarget:0x0\nSelector:(null)";
const picture = (address: string): Fields[number] => [1, [[21, [[1, [[1, address], [2, `${address}=s0`]]]]]]];
const track: Fields[number] = [1, [[38, [[1, [[1, [
  [1, "https://v"],
  [8, [[1, [[1, "https://v"], [6, "video/mp4"], [8, "waltz.mp4"]]], [1, [[1, "https://a"], [6, "audio/mpeg"], [8, "waltz.mp3"]]]]],
]]]]]]]];

/** A control of Gemini's window. */
function node(role: string, id = "", children: any[] = [], more: object = {}): any {
  const self = {
    role, id, actions: [] as string[], text: () => "", perform: () => true, elements: () => children,
    walk(visit: any): boolean {
      const answer = visit(self);
      if (answer === "stop") return true;
      return answer !== false && children.some((child) => child.walk(visit));
    },
    ...more,
  };
  return self;
}
const row = (...parts: any[]) => node("AXRow", "", [node("AXCell", "", [node("AXGroup", "", parts)])]);
const asked = () => row(node("AXHeading"));
const card = (name: string) => node("AXButton", `tab_stop_rich_image_card_0`, [], { name, actions: ["AXPress", SAVE] });
const answered = (...parts: any[]) => row(...parts, node("AXGroup", "", [node("AXButton", "copy-button")]));

/** Gemini with these rows once its window has been on the screen; the cards it is asked to save are noted down. */
function window(rows: () => any[], { front = false } = {}) {
  const app = new GeminiApp(true);
  const seen: string[] = [];
  let hidden = true;
  let loaded = false;
  Object.assign(app, {
    away: !front,
    app: {
      flag: (name: string) => name === "AXHidden" && hidden,
      turnOn: () => { hidden = true; seen.push("hides"); return true; },
      turnOff: () => { hidden = false; loaded = true; seen.push("shows"); return true; },
    },
    halves: () => [node("AXGroup"), node("AXGroup", "", loaded ? rows() : [asked()])],
    saveAs: async (from: any) => { seen.push(`saves ${from.name}`); return false; },
  });
  return { app, seen, hidden: () => hidden };
}

test("finds pictures and tracks in a message, a track without its cover", () => {
  const message = new Message(encode([[19, [picture("https://p"), track, [1, [[1, [[1, [[1, "words"]]]]]]]]]]));
  expect(mediaIn(message)).toEqual([{ address: "https://p" }, { address: "https://a", track: "waltz.mp3" }]);
  expect(mediaIn(new Message(encode([[3, "words"]])))).toEqual([]);
});

test("shows a saved picture, links a saved track, and leaves the address of what was not saved", () => {
  const media = [{ address: "https://p" }, { address: "https://a", track: "waltz.mp3" }, { address: "https://q" }];
  expect(show(media, ["/Application Support/p.png", "/x/a.mp3", null], "图片")).toBe(
    "![图片 1](</Application Support/p.png>)\n\n[waltz.mp3](</x/a.mp3>)\n\n[图片 3](https://q)",
  );
  expect(show([], [], "图片")).toBe("");
});

test("takes what Gemini has put in the folder for it, and no other file it wrote", () => {
  const [from, images] = [mkdtempSync(join(tmpdir(), "gemini-media-")), mkdtempSync(join(tmpdir(), "gemini-images-"))];
  writeFileSync(join(from, "waltz.mp3"), "track");
  writeFileSync(join(from, "梨.PNG"), "pear");
  // Gemini tells where a file really is, not by way of a link.
  const [track, pear] = [`/private${from}/waltz.mp3`, `/private${from}/梨.PNG`];
  const { pictures, tracks } = collect(["/project/src/a.ts", pear, track, pear], from, images);
  expect(pictures.map((file) => readFileSync(file, "utf8"))).toEqual(["pear"]);
  expect(tracks.map((file) => readFileSync(file, "utf8"))).toEqual(["track"]);
  expect(tracks[0]).toEndWith("-waltz.mp3");
  expect(readdirSync(from)).toEqual([]);
  const media: Media[] = [{ address: "1" }, { address: "2", track: "a" }, { address: "3" }, { address: "4", track: "b" }];
  expect(match(media, ["p", null], tracks)).toEqual(["p", tracks[0]!, null, null]);
});

test("takes a file from whichever folder it was saved to, and gives up when none comes", async () => {
  const home = mkdtempSync(join(tmpdir(), "gemini-home-"));
  const images = join(home, "data", "images");
  mkdirSync(join(home, "Somewhere", "deep"), { recursive: true });
  const kept = await keep(images, async (name) => {
    await Bun.sleep(50);
    writeFileSync(join(home, "Somewhere", "deep", `${name}.jpeg`), "picture");
    return true;
  }, home);
  expect(readFileSync(kept!, "utf8")).toBe("picture");
  expect(kept!.startsWith(images)).toBe(true);
  expect(readdirSync(join(home, "Somewhere", "deep"))).toEqual([]);
  expect(await keep(images, async () => false, home)).toBeNull();
});

test("saves the pictures of the last answer, with Gemini on the screen only until they are loaded", async () => {
  const { app, seen, hidden } = window(() => [asked(), answered(card("old")), asked(), answered(node("AXHeading"), card("a"), card("b"))]);
  expect(await app.savePictures(2, "/nowhere")).toEqual([null, null]);
  expect(seen).toEqual(["shows", "hides", "saves a", "saves b"]);
  expect(hidden()).toBe(true);
});

test("of pictures side by side only the first can be saved from Gemini's window", async () => {
  const both = card("both");
  both.id = "tab_stop_rich_image_card_0-tab_stop_rich_image_card_1";
  const { app, seen } = window(() => [asked(), answered(both)]);
  expect(await app.savePictures(2, "/nowhere")).toEqual([null, null]);
  expect(seen).toEqual(["shows", "hides", "saves both"]);
});

test("waits until a picture can be saved, not only for its place", async () => {
  const late = card("late");
  const [, save] = late.actions;
  late.actions = ["AXPress"];
  const { app, seen } = window(() => [asked(), answered(late)]);
  setTimeout(() => { seen.push("loads"); late.actions = [save]; }, 80);
  await app.savePictures(1, "/nowhere");
  expect(seen).toEqual(["shows", "loads", "hides", "saves late"]);
});

test("never takes an older picture for one that did not load", async () => {
  const { app, seen } = window(() => [asked(), answered(card("old")), asked(), answered()]);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 80);
  expect(await app.savePictures(1, "/nowhere", stop.signal)).toEqual([null]);
  expect(seen).toEqual(["shows", "hides"]);
});

test("names the file in Gemini's panel, puts it away, and leaves one alone that the user has open", async () => {
  const app = new GeminiApp(true);
  const did: string[] = [];
  let panel: any;
  const open = () => (panel = node("AXWindow", "save-panel", [
    node("AXTextField", "saveAsNameTextField", [], { setText: (_: string, name: string) => { did.push(`name ${name}`); return true; } }),
    node("AXButton", "OKButton", [], { perform: () => { did.push("ok"); panel = undefined; return true; } }),
    node("AXButton", "CancelButton", [], { perform: () => { did.push("cancel"); panel = undefined; return true; } }),
  ]));
  Object.assign(app, { windows: () => (panel ? [panel] : []), hide: async () => void did.push("hides") });
  const saveAs = (from: any) => (app as any).saveAs(from, "gemini-1");
  const from = node("AXButton", "", [], { actions: [SAVE], perform: (name: string) => { did.push(name); setTimeout(open, 30); return true; } });
  expect(await saveAs(from)).toBe(true);
  expect(did).toEqual([SAVE, "name gemini-1", "ok", "hides"]);
  did.length = 0;
  // Without that action it would be a press, which opens the picture.
  expect(await saveAs(node("AXButton", "", [], { perform: () => did.push("press") }))).toBe(false);
  open();
  expect(await saveAs(from)).toBe(false);
  expect(did).toEqual([]);
});

test("keeps out of sight when the user is elsewhere, and leaves the window be when they are in it", async () => {
  for (const front of [false, true]) {
    const app = new GeminiApp(true);
    let hidden = false;
    Object.assign(app, {
      problem: () => null, window: () => ({}), away: !front,
      app: { flag: (name: string) => (name === "AXHidden" ? hidden : front), turnOn: () => (hidden = true) },
    });
    await (app as any).ready();
    expect(hidden).toBe(!front);
  }
});

test("does not put Gemini away again when the user has gone to it meanwhile, unless it came out by itself", async () => {
  const app = new GeminiApp(true) as any;
  let hidden = false;
  Object.assign(app, { away: true, app: { flag: (name: string) => name === "AXFrontmost" || hidden, turnOn: () => (hidden = true) } });
  Object.assign(app, { hidden: () => hidden });
  await app.hide();
  expect(hidden).toBe(false);
  await app.hide(true);
  expect(hidden).toBe(true);
});

test("chat mode gives a picture that comes without words, and its address where there is no folder for it", async () => {
  for (const folder of ["/images", undefined]) {
    const reply = new Message(encode([[19, [picture("https://p")]], [32, 2]]));
    const store = { saved: () => [{ fromUser: true, message: { text: () => "Q" } }, { id: 1, version: 1, fromUser: false, message: reply }], close() {} };
    const app = new Dialog(true, async () => store as any, folder);
    Object.assign(app, {
      exclusive: (work: () => Promise<unknown>) => work(), show: async () => {},
      sendAndIdentify: async () => ({ chat: "c", previous: [], text: "Q" }),
      savePictures: async (count: number, to: string) => Array.from({ length: count }, (_, index) => `${to}/${index}.png`),
    });
    const parts: string[] = [];
    await app.turn(null, "Q", new AbortController().signal, (part) => parts.push(part));
    expect(parts.join("")).toStartWith(folder ? "![图片 1](</images/0.png>)" : "[图片 1](https://p)\n\n以上链接");
  }
  expect(existsSync("/images")).toBe(false);
});

test("cross-project names, directory entries and symlinks cannot be collected as media", async () => {
  const { symlinkSync } = await import("node:fs");
  const from = mkdtempSync(join(tmpdir(), "gemini-media-"));
  const images = mkdtempSync(join(tmpdir(), "gemini-images-"));
  writeFileSync(join(from, "ours.png"), "ours");
  writeFileSync(join(from, "notes.txt"), "not media");
  symlinkSync(join(from, "notes.txt"), join(from, "link.jpg"));
  const result = collect(["/other/ours.png", join(from, "notes.txt"), join(from, "link.jpg")], from, images);
  expect(result).toEqual({ pictures: [], tracks: [] });
  expect(readFileSync(join(from, "ours.png"), "utf8")).toBe("ours");
  expect(readdirSync(images)).toEqual([]);
});
