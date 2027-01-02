import type { Question } from "@baocode/kernel-sdk";
import { type Errand, takeApart } from "./errands";
import type { Media } from "./media";
import { reportedModel } from "./model";
import { Message } from "./proto";

// Where Gemini keeps things in a saved message. Worked out from this Mac's own chats (Gemini 1.159.5): Google does not
// document it, so a new version may move them.
const TEXT = 3;
const BLOCKS = 19;
const THOUGHTS = 21;
const EVENTS = 31;
const FINISHED = 32;
/** Google's page on what its agents may get wrong; the paragraph that links to it goes with a request for leave. */
const RISKS = "support.google.com/gemini/answer/17011627";

export interface Todo {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface Step {
  id: string;
  denied?: boolean;
  /** Who offers the tool: "client" is this Mac, "google" its services; Gemini's own computer goes by the tool's name. */
  source: string;
  tool: string;
  /** What it does, in the model's words, or else the tool's name for users. */
  title: string;
  /** Set for a step on one file of this Mac, once Gemini has told which. */
  path?: string;
  /** Set for a command Gemini asks leave to run: only then does it tell the command itself. */
  command?: string;
}

export interface Helper {
  id: string;
  name: string;
  doing: string;
  steps: number;
  done: boolean;
}

/** Something Gemini wants leave for. */
export interface Card {
  title: string;
  text: string;
  /** What the button is called that allows it this once. */
  allow: string;
  /** What the button is called that does not allow it. */
  refuse: string;
  /** How many buttons it has. */
  choices: number;
  /** Google's own warning about it. */
  warning?: string;
  /** Named particulars, such as the command. */
  details: { name: string; value: string }[];
}

export interface Reply {
  text: string;
  reported?: string;
  /** What it sends colleagues for, which its text leaves out. */
  errands: Errand[];
  /** What the task is about, in a few words; there long before the first thought. */
  summary: string;
  thoughts: string[];
  todos: Todo[];
  steps: Step[];
  helpers: Helper[];
  /** The files of this Mac it has edited so far, but not those its commands have changed. */
  files: string[];
  media: Media[];
  card: Card | null;
  questions?: Question[];
  /** Gemini will not add to this message; another may still follow it. */
  finished: boolean;
  /** How the task stands: at work, waiting for the user, or done, which may be told before the text is all there. */
  state: "running" | "waiting" | "done";
}

const TODO_STATUS = { 1: "pending", 2: "completed", 3: "in_progress" } as const;
const GOAL_STATE = { 1: "done", 2: "waiting", 4: "running" } as const;

function step(call: Message): Step {
  const tool = call.at(8, 1);
  return { id: call.text(10), source: tool.text(1), tool: tool.text(2), title: call.text(1) || call.text(5) };
}

/** Ignore storage-only revisions, never a changed native folder call or permission payload. */
export function folderRequest(message: Message, id: string) {
  const forms = message.at(BLOCKS).messages(1).flatMap(block => block.bytes(24));
  const call = message.messages(EVENTS).flatMap(event => event.bytes(1)).at(-1);
  if (forms.length !== 1 || !call || new Message(call).text(10) !== id) return;
  return [forms[0]!, call].map(bytes => Buffer.from(bytes).toString("base64"));
}

function questions(body: Message): Question[] | undefined {
  const entries = body.messages(1);
  if (!entries.length || entries.some(q => ![1, 2].includes(q.number(3)))) return;
  const list = entries.map(q => ({
    prompt: q.text(1),
    options: q.messages(2).map(o => {
      const label = o.text(1), detail = o.text(2);
      return { label, ...(detail && detail !== label ? { description: detail } : {}) };
    }),
    allowMultiple: q.number(3) === 2,
    allowOther: true,
  }));
  const unique = (items: string[]) => items.every(s => s.trim() && !s.includes("\ufffd")) && new Set(items).size === items.length;
  if (!unique(list.map(q => q.prompt))) return;
  // The host serializes multiple selections as comma-space separated labels.
  if (list.some(q => !q.options.length || !unique(q.options.map(o => o.label)) ||
      (q.allowMultiple && q.options.some(o => o.label.includes(", "))))) return;
  return list;
}

export function permissionLabel(label: string, choices: number) {
  const value = label.trim().replaceAll("’", "'").toLowerCase();
  if (/^(don't allow|deny|cancel|skip|不允许|不允許|拒绝|拒絕|取消|跳过|略過|許可しない|キャンセル|スキップ)$/.test(value)) return "deny";
  if (/^(allow once|允许一次|允許一次|今回のみ許可)$/.test(value) ||
      (choices === 2 && /^(allow|允许|允許|許可)$/.test(value))) return "once";
  if (/^(always allow|allow for this chat|始终允许|在此对话中允许|一律允許|在這個對話中允許|常に許可|このチャットで許可)$/.test(value)) return "lasting";
}

function card(body: Message): Card {
  const button = (field: number) => body.messages(field)[0]?.text(1) ?? "";
  return {
    title: body.text(2),
    text: body.text(3),
    // Some also offer to allow it for good: then this once has a field of its own, or is the first of the two.
    allow: button(8) || button(7),
    refuse: button(9),
    choices: [7, 8, 9].flatMap((field) => body.messages(field)).length,
    details: body.messages(12).map((detail) => ({ name: detail.text(2), value: detail.text(3).replace(/^`+|`+$/g, "") })),
  };
}

function pathOf(address: string): string {
  const path = address.replace(/^file:\/\//, "");
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** What Gemini drew and composed in a message, in the order it shows them. */
export function mediaIn(message: Message): Media[] {
  return message.at(BLOCKS).messages(1).flatMap((block) => [
    ...block.at(21).messages(1).map((picture) => ({ address: picture.text(1) })),
    ...block.at(38).messages(1).flatMap((tracks) => tracks.messages(1)).map((track) => {
      // It can be had with its cover, as a video, or alone.
      const alone = track.at(8).messages(1).find((file) => file.text(6).startsWith("audio/"));
      return { address: alone?.text(1) || track.text(1), track: alone?.text(8) || "music" };
    }),
  ]);
}

export function readReply(message: Message): Reply {
  const finished = message.number(FINISHED) === 2;
  // While it writes, Gemini ends every saved version with a line break that is not part of the text.
  const { said, errands } = takeApart(message.text(TEXT).trimEnd());
  const reply: Reply = {
    text: said,
    reported: finished ? reportedModel(message) : undefined,
    errands,
    summary: "",
    thoughts: message.at(THOUGHTS, 7).messages(3).map((thought) => thought.text(2).trim()).filter(Boolean),
    todos: [],
    steps: [],
    helpers: [],
    files: [],
    media: mediaIn(message),
    card: null,
    finished,
    state: finished ? "done" : "running",
  };
  const steps = new Map<string, Step>();
  const addStep = (call: Message) => {
    const item = step(call);
    const key = JSON.stringify([item.source, item.tool, item.id || steps.size]);
    steps.set(key, item);
  };
  const files = new Map<string, string>();
  const helpers = new Map<string, Helper>();
  for (const event of message.messages(EVENTS)) {
    reply.summary ||= event.text(10);
    const todos = event.messages(3);
    if (todos.length) {
      reply.todos = todos.map((todo) => ({
        content: todo.text(3),
        status: TODO_STATUS[todo.number(2) as keyof typeof TODO_STATUS] ?? "pending",
      }));
    }
    for (const call of event.messages(1)) addStep(call);
    for (const file of event.messages(2)) {
      const path = pathOf(file.text(1));
      files.set(file.text(2), path);
      reply.files.push(path);
    }
    for (const update of event.messages(11)) {
      const work = update.at(3);
      const id = update.text(2);
      // A stretch of work in the Mac's own apps comes as a helper too, but is never told to be done.
      if (id.startsWith("__cua_phase__")) {
        for (const call of work.messages(1)) addStep(call);
        continue;
      }
      const before = helpers.get(id);
      helpers.set(id, {
        id,
        name: before?.name ?? update.text(1),
        doing: work.text(4).trim() || work.text(10) || before?.doing || "",
        steps: Math.max(work.messages(1).length, before?.steps ?? 0),
        done: work.number(14) === 1,
      });
    }
    reply.state = GOAL_STATE[event.at(5).number(1) as keyof typeof GOAL_STATE] ?? reply.state;
  }
  reply.steps = [...steps.values()];
  // Gemini tells of a file once, however many steps touch it, so a step's own words have to tell which it is about.
  for (const known of reply.steps) {
    const name = [...files.keys()].filter((each) => known.title.includes(each)).sort((a, b) => b.length - a.length)[0];
    if (name && known.source === "client" && known.tool !== "run_command") known.path = files.get(name)!;
  }
  reply.helpers = [...helpers.values()];
  let warning: string | undefined;
  const interactions: Message[] = [];
  for (const block of message.at(BLOCKS).messages(1)) {
    const paragraph = block.at(1, 1);
    if (paragraph.messages(2).some((span) => span.at(3, 2).text(2).includes(RISKS))) {
      warning = paragraph.text(1);
      reply.text = reply.text.replace(warning, "").trimEnd();
    }
    for (const wrapper of block.messages(24)) interactions.push(...wrapper.messages(1));
  }
  // Block 24 contains both questions and permissions. Unknown cards must not inherit full access.
  if (interactions.length === 1) {
    const body = interactions[0]!;
    const forms = body.messages(151), approvals = body.messages(154);
    if (forms.length === 1 && !approvals.length) reply.questions = questions(forms[0]!);
    if (approvals.length === 1 && !forms.length && reply.steps.at(-1)?.tool !== "ask_question") {
      const action = card(approvals[0]!);
      const sensitive = /\b(?:pay(?:ment)?|purchase|checkout|buy|wallet|credit.?card|bank|sign.?in|login|password|two.?factor|2fa|authenticate|identity verification)\b|付款|支付|购买|購買|结账|結帳|钱包|錢包|信用卡|银行|銀行|登录|登入|密码|密碼|双重验证|雙重驗證|身份验证|身分驗證|バンク|口座|銀行|本人確認|認証|認證/i;
      const text = [action.title, action.text, ...action.details.map(detail => `${detail.name} ${detail.value}`)].join("\n");
      if ((action.title.trim() || action.text.trim()) && !sensitive.test(text) &&
          permissionLabel(action.refuse, action.choices) === "deny" && permissionLabel(action.allow, action.choices) === "once") {
        reply.card = { ...action, ...(warning ? { warning } : {}) };
      }
    }
  }
  // The request is about the step it stops at, the latest.
  const asking = reply.steps.at(-1);
  const detail = reply.card?.details[0];
  if (asking?.tool === "run_command" && detail?.name && detail.value) asking.command = detail.value;
  return reply;
}
