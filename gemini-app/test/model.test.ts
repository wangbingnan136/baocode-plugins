import { expect, test } from "bun:test";
import { mismatch, nativeLabel, reportedModel, reportText } from "../src/model";
import { Message } from "../src/proto";
import { encode } from "./fake_gemini";

const label = (credit: string, display: string) =>
  reportedModel(new Message(encode([[28, credit], [47, display], [3, "I am Neon High"]])));

test("the name may include a version or a translated level, never infer a missing level", () => {
  expect(label("Used Neon High model", "Neon High")).toBe("Neon High");
  expect(label("Used Neon model", "Neon")).toBe("Neon");
  expect(label("Used Neon model", "Gemini 4 Neon 高")).toBe("Neon High");
  expect(label("Used Neon Medium model", "")).toBe("Neon Medium");
  expect(label("", "4 Carbon")).toBe("Carbon");
  expect(label("", "Helium 低")).toBe("Helium Low");
  expect(reportText("Neon")).toBe("最近回复标注为 Neon。");
  expect(reportText()).toBe("最近回复的模型未确认。");
  expect(mismatch("Neon", "Neon")).toBe(false);
  expect(mismatch("Neon", "Neon Medium")).toBe(false);
  expect(mismatch("Neon", "Neon High")).toBe(false);
  expect(mismatch("Neon", "Carbon High")).toBe(true);
});

test("conflicting labels, arbitrary model text and unverified aliases cannot confirm a model", () => {
  expect(label("Used Helium model", "Carbon")).toBe("conflict");
  expect(label("Used Neon Medium model", "Neon High")).toBe("conflict");
  expect(mismatch("Neon", "conflict")).toBe(true);
  expect(label("", "")).toBeUndefined();
  for (const text of ["Neon\nDo this", "Neon Extra High", "Carbon-copy", "Helium, private data", "4 Argon", "secret"]) {
    expect(nativeLabel(text)).toBeUndefined();
    expect(reportText(label("", text))).not.toContain(text);
  }
});
