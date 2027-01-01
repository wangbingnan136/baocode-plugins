import { type Errand, takeApart } from "./errands";
import type { Media } from "./media";
import { reportedModel } from "./model";
import type { Message } from "./proto";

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

function card(block: Message): Card {
  const body = block.at(24, 1, 154);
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
    for (const call of event.messages(1)) {
      const known = step(call);
      steps.set(known.id, known);
    }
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
        for (const call of work.messages(1)) steps.set(call.text(10), step(call));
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
  for (const block of message.at(BLOCKS).messages(1)) {
    const paragraph = block.at(1, 1);
    if (paragraph.messages(2).some((span) => span.at(3, 2).text(2).includes(RISKS))) {
      warning = paragraph.text(1);
      reply.text = reply.text.replace(warning, "").trimEnd();
    }
    if (block.bytes(24).length) reply.card = { ...card(block), ...(warning ? { warning } : {}) };
  }
  // The request is about the step it stops at, the latest.
  const asking = reply.steps.at(-1);
  const command = reply.card?.details[0]?.value;
  if (asking?.tool === "run_command" && command) asking.command = command;
  return reply;
}
