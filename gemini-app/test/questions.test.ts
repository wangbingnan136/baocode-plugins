import { expect, test } from "bun:test";
import { readReply } from "../src/reply";
import { GeminiApp } from "../src/app";
import { answerQuestions } from "../src/questions";
import type { Question } from "@baocode/kernel-sdk";
import { Message } from "../src/proto";
import { encode, type Fields } from "./fake_gemini";

const choice = (type: number, prompt: string, ...options: string[]): Fields => [
  [1, prompt], ...options.map((s): Fields[number] => [2, [[1, s], [2, s]]]), [3, type],
];
const read = (...fields: Fields[]) => readReply(new Message(encode([
  [19, fields.map((body): Fields[number] => [1, [[24, [[1, body]]]]])], [31, [[5, [[1, 2]]]]], [32, 2],
])));
const single = choice(1, "水果？", "苹果", "香蕉", "梨子");
const multi = choice(2, "颜色？", "紫色", "蓝色", "绿色");

test("native ask_question is a list of questions, not an empty permission", () => {
  const r = read([ [2, []], [151, [[1, single], [1, multi]]] ]);
  expect(r.card).toBeNull();
  expect(r.questions?.map(q => [q.prompt, q.allowMultiple, q.options.map(o => o.label)])).toEqual([
    ["水果？", false, ["苹果", "香蕉", "梨子"]], ["颜色？", true, ["紫色", "蓝色", "绿色"]],
  ]);
});

test("unknown, incomplete or ambiguous interactions never become permission requests", () => {
  const permission: Fields[number] = [154, [[2,"命令"],[7,[[1,"允许"]]],[9,[[1,"拒绝"]]]]];
  for (const r of [read([[200, []]]), read([[154, []]]), read([[151, [[1, choice(9,"?","a","b")]]]]),
    read([[151, [[1, choice(1,"?","a","a")]]]]), read([[151, [[1, single],[1, single]]]]),
    read([permission, [151, [[1, single]]]]), read([permission], [[200, []]]),
    read([[154, [[2,"demo"],[7,[[1,"Allow once"]]],[9,[[1,"Always allow"]]]]]]),
    read([[154, [[2,"demo"],[7,[[1,"允许一次"]]],[9,[[1,"允许"]]]]]]),
    ...["Always allow", "在此对话中允许", "Pay", "Check out", "Sign in", "このチャットで許可"].map(label =>
      read([[154, [[2,"x"],[7,[[1,label]]],[9,[[1,"Deny"]]]]]])),
    ...["Confirm purchase", "Continue to sign in", "确认付款", "授权购买", "バンク認証"].map(title =>
      read([[154, [[2,title],[3,"Allow once"],[7,[[1,"Allow once"]]],[9,[[1,"Deny"]]]]]]))]) {
    expect(r.card).toBeNull();
    expect(r.questions).toBeUndefined();
  }
  expect(read([permission, [166, []]]).card?.allow).toBe("允许");
});

function form(questions: Question[] = read([ [2, []], [151, [[1, single], [1, multi]]] ]).questions!) {
  const clicks: string[] = [];
  let index = 0, current = true, draft = "", focused = false, added = "";
  const checked = new Set<string>();
  const button = (label: string, action: () => void) => ({
    role: "AXButton", id: label === "Next question" ? "" : "tab_stop_" + label,
    label, flag: () => true, text: () => "Not selected",
    perform: () => { clicks.push(label); action(); return true; },
  });
  const group = { role: "AXGroup", elements: (): any[] => {
    const q = questions[index]!;
    const options = [...q.options, ...(added ? [{ label: added }] : [])].map(({ label }, i) => q.allowMultiple ? {
      ...button(label, () => checked.add(label)), role: "AXCheckBox", checked: () => checked.has(label),
    } : button(`${i+1}, ${label}`, () => { if (index+1 < questions.length) index++; else current = false; }));
    return [
      { role: "AXHeading", label: `Question ${index+1} of ${questions.length}, ${q.prompt}, ${q.options.map(o => o.label).join(", ")}`, element: () => group },
      { role: "AXScrollArea", elements: () => options },
      { role: "AXTextField", text: () => draft, turnOn: () => focused = true, flag: () => focused,
        setText: (_: string, v: string) => { draft = v; return true; } },
      button("Close", () => { throw Error("never close the card"); }),
      button("Next question", () => { throw Error("navigation alone loses typed answers"); }),
      focused && draft && q.allowMultiple ? button("Add option", () => {
        added = draft; checked.add(added); draft = "";
      }) : index + 1 < questions.length ? button("Next", () => { index++; added = ""; draft = ""; }) :
        button("Submit", () => { current = false; }),
    ];
  } };
  const pane = { elements: () => [group] };
  const app = new GeminiApp(true);
  Object.assign(app, {
    ready: async () => {}, composer: () => null, selected: (id: string) => id === "A" ? id : null,
    halves: () => [pane], newChat: () => { throw Error("must not open a new chat"); },
    sidebarRow: () => { throw Error("must not reopen a visible question"); },
  });
  return { clicks, app, questions, checked, current: () => current, heading: () => group.elements()[0],
    draft: () => draft, setDraft: (text: string) => { draft = text; } };
}

test("a visible question is an open task even without a composer; single advances, multi submits once", async () => {
  const f = form();
  await f.app.show("A", null);
  expect(await f.app.answerQuestions("A", f.questions, [["香蕉"], ["紫色", "蓝色"]], f.current, new AbortController().signal)).toBe(true);
  expect(f.clicks).toEqual(["2, 香蕉", "紫色", "蓝色", "Submit"]);
});

test("multi-select on a non-final page submits exact picks before a radio question", async () => {
  const q: Question[] = read([[151, [[1, multi], [1, single]]]]).questions!;
  const f = form(q);
  expect(await f.app.answerQuestions("A", q, [["紫色", "蓝色"], ["香蕉"]], f.current, new AbortController().signal)).toBe(true);
  expect(f.clicks).toEqual(["紫色", "蓝色", "Next", "2, 香蕉"]);
});

test("a final single choice auto-submits without a second click", async () => {
  const q = read([[151, [[1, single]]]]).questions!;
  const f = form(q);
  expect(await f.app.answerQuestions("A", q, [["苹果"]], f.current, new AbortController().signal)).toBe(true);
  expect(f.clicks).toEqual(["1, 苹果"]);
});

test("a typed answer is checked in the question field and submitted only once", async () => {
  const f = form(read([[151, [[1, single]]]]).questions!);
  expect(await f.app.answerQuestions("A", f.questions, [["桃子"]], f.current, new AbortController().signal)).toBe(true);
  expect(f.draft()).toBe("桃子");
  expect(f.clicks).toEqual(["Submit"]);
});

test("multi-select accepts a custom answer alongside existing choices without dropping either", async () => {
  const f = form();
  expect(await f.app.answerQuestions("A", f.questions, [["香蕉"], ["蓝色", "琥珀色"]], f.current, new AbortController().signal)).toBe(true);
  expect(f.clicks).toEqual(["2, 香蕉", "蓝色", "Add option", "Submit"]);
  expect(f.checked).toEqual(new Set(["蓝色", "琥珀色"]));
  expect(f.draft()).toBe("");
});

test("a typed multi-select option must be added before the Next action", async () => {
  const f = form(read([[151, [[1, multi], [1, single]]]]).questions!);
  await f.app.answerQuestions("A", f.questions, [["蓝色", "琥珀色"], ["香蕉"]], f.current, new AbortController().signal);
  expect(f.clicks).toEqual(["蓝色", "Add option", "Next", "2, 香蕉"]);
  expect(f.checked).toEqual(new Set(["蓝色", "琥珀色"]));
});

test("a stale task, cancelled turn, draft or invalid answers never click or replace text", async () => {
  for (const issue of ["stale", "switched", "cancel", "draft", "wrong-count", "duplicate", "two-on-radio"]) {
    const f = form(), controller = new AbortController();
    if (issue === "cancel") controller.abort();
    if (issue === "draft") f.setDraft("do not change");
    const picks = issue === "wrong-count" ? [["香蕉"]] :
      [issue === "two-on-radio" ? ["香蕉", "苹果"] : ["香蕉"], issue === "duplicate" ? ["紫色", "紫色"] : ["蓝色"]];
    await expect(f.app.answerQuestions(issue === "switched" ? "B" : "A", f.questions, picks, () => issue !== "stale", controller.signal)).rejects.toThrow();
    expect(f.clicks).toEqual([]);
    expect(f.draft()).toBe(issue === "draft" ? "do not change" : "");
  }
});

test("a page changed mid-answer cannot be submitted and user selections are not toggled off", async () => {
  for (const changed of [true, false]) {
    const f = form();
    if (!changed) f.checked.add("蓝色");
    await expect(answerQuestions(f.questions, [["苹果"], ["绿色", "蓝色"]], f.heading,
      () => f.clicks.length < 2, new AbortController().signal)).rejects.toThrow();
    expect(f.clicks).toEqual(changed ? ["1, 苹果", "绿色"] : ["1, 苹果"]);
  }
});
