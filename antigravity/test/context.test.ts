import { describe, expect, test } from "bun:test";
import { fitContent, fitHandoff } from "../src/transport.ts";

const bytes = (text: string) => Buffer.byteLength(text);

describe("a message longer than agy takes", () => {
  const history = (count: number) =>
    [
      "<system-reminder>",
      "What was said follows, as JSON.",
      ...Array.from({ length: count }, (_, i) =>
        JSON.stringify({ role: i % 2 ? "assistant" : "user", text: `#${i} ${"说".repeat(300)}` }),
      ),
      "</system-reminder>",
    ].join("\n");

  test("the history gives way: its first and last messages stay, in the room there is", () => {
    const whole = history(100);
    expect(fitHandoff(whole, bytes(whole))).toBe(whole);
    const fitted = fitHandoff(whole, 20_000);
    expect(bytes(fitted)).toBeLessThanOrEqual(20_000);
    expect(bytes(fitted)).toBeGreaterThan(15_000);
    expect(fitted).toContain("What was said follows");
    expect(fitted).toContain('"#0 ');
    expect(fitted).toContain('"#99 ');
    expect(fitted).not.toContain('"#50 ');
    expect(fitted).toMatch(/\((\d+) of these messages left out/);
    expect(fitted.endsWith("</system-reminder>")).toBe(true);
  });

  test("a rule that shows such a line, or has no history after it, is no history", () => {
    const rule = `<system-reminder>\n{"role":"user" is how a line begins\n${"规则".repeat(9_000)}\n</system-reminder>`;
    expect(bytes(fitHandoff(rule, 10_000))).toBeLessThanOrEqual(10_000);
    const both = fitHandoff(`${rule}\n${history(60)}`, 60_000);
    expect(bytes(both)).toBeLessThanOrEqual(60_000);
    expect(both).toContain('"#59 ');
  });

  test("the longest text goes to a file, its beginning and end stay; what fits is left alone", () => {
    const kept: string[] = [];
    const keep = (text: string) => `/scratch/message-${kept.push(text)}.md`;
    const image = { type: "image", source: {} };
    const long = `BEGINNING ${"长".repeat(50_000)} THE END`;
    const content = [{ type: "text", text: "a short one" }, image, { type: "text", text: long }];
    expect(fitContent(content, 160_000, keep)).toEqual(content);
    expect(kept).toEqual([]);

    const fitted = fitContent(content, 30_000, keep);
    expect(kept).toEqual([long]);
    expect(fitted.slice(0, 2)).toEqual(content.slice(0, 2));
    const said = String(fitted[2]!.text);
    expect(bytes(said) + bytes("a short one")).toBeLessThanOrEqual(30_000);
    expect(said.startsWith("BEGINNING")).toBe(true);
    expect(said.endsWith("THE END")).toBe(true);
    expect(said).toContain("/scratch/message-1.md");

    // Several, none too long alone; and nowhere to keep them.
    const three = fitContent(Array(3).fill({ type: "text", text: long }), 40_000, () => null);
    expect(three.reduce((sum, { text }) => sum + bytes(String(text)), 0)).toBeLessThanOrEqual(40_000);
    expect(String(three[0]!.text)).toContain("Tell the user so.");
  });
});
