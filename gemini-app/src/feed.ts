import { basename, dirname } from "node:path";
import type { ChatItem, SessionEmitter, ToolKind } from "@baocode/kernel-sdk";

import type { Change, Changes } from "./changes";
import type { Errand } from "./errands";
import { type Media, show } from "./media";
import type { Helper, Reply, Step, Todo } from "./reply";

/** Gemini's tools by the kinds BaoCode has cards for; "other" for the rest. */
const KINDS: Record<string, ToolKind> = {
  run_command: "command",
  execute_bash: "command",
  write_to_file: "edit",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  view_file: "read",
  list_dir: "read",
  find_by_name: "search",
  find_folders: "search",
  grep_search: "search",
  search: "web",
  browse: "web",
  generate_image: "image",
};

/** A stretch of a message's text with nothing else in between. */
interface Piece {
  id: string;
  message: number;
  /** Where in the message it begins. */
  from: number;
  text: string;
}

interface Thinking {
  id: string;
  text: string;
  startedAt: number;
}

interface Card {
  id: string;
  startedAt: number;
  draw: (startedAt: number) => ChatItem;
  drawn: string;
}

const isWhole = (text: string) =>
  /[。！？.!?：:]["”’」）)*`]*$/.test(text) && (text.match(/^\s*```/gm) ?? []).length % 2 === 0;

/** Whether a step may change files of this Mac. */
const changesFiles = ({ source, tool }: Step) =>
  source === "client" && (KINDS[tool] === "edit" || tool === "run_command" || tool === "run_python");

/** `told`: whether changes are listed as they are found, so that a step need not name a file itself. */
function drawStep(step: Step, status: "running" | "succeeded", startedAt: number, told: boolean): ChatItem {
  if (step.command) return { t: "terminal", command: step.command, description: step.title, output: "", status, startedAt };
  const kind = KINDS[step.tool] ?? "other";
  return {
    t: "tool",
    // BaoCode lists what was edited, and would take these words for the name of a file that is not known yet.
    kind: kind === "edit" && (told || !step.path) ? "other" : kind,
    tool: step.tool === "search" ? "WebSearch" : step.tool,
    target: step.title,
    status,
    ...(kind === "web" ? { input: { query: step.title } } : {}),
    ...(step.path ? { path: step.path } : {}),
  };
}

function drawEdit({ path, edit }: Change): ChatItem {
  const input = edit ? { old_string: edit.before, new_string: edit.after } : {};
  return { t: "tool", kind: "edit", tool: "Edit", path, target: basename(path), status: "succeeded", input };
}

function drawChange({ path, lines, added, removed }: Change): ChatItem {
  return { t: "diff", fileName: basename(path), directory: dirname(path), lines, added, removed };
}

function drawTodos(todos: Todo[]): ChatItem {
  return {
    t: "tool",
    kind: "todo",
    tool: "TodoWrite",
    status: "succeeded",
    input: { todos: todos.map((todo) => ({ ...todo, activeForm: todo.content })) },
    target: todos.find((todo) => todo.status === "in_progress")?.content ?? "",
  };
}

function drawHelper(helper: Helper, id: string, startedAt: number): ChatItem {
  return {
    t: "agent",
    id,
    description: helper.name,
    status: helper.done ? "succeeded" : "running",
    startedAt,
    toolUses: helper.steps,
    ...(helper.done ? { result: helper.doing } : { activity: helper.doing }),
  };
}

/**
 * Shows a turn in BaoCode as Gemini saves it: only what is new since the last time goes out.
 *
 * BaoCode takes a text as final once it is done, and breaks one still being written when any card appears or changes. So
 * cards rest while a text is open, and new ones wait for the end of its sentence.
 */
export class Feed {
  private count = 0;
  /** How much of each message is out already. */
  private readonly written = new Map<number, string>();
  /** The text being written. */
  private piece: Piece | null = null;
  private thinking: Thinking | null = null;
  private readonly thoughts = new Set<string>();
  private readonly cards = new Map<string, Card>();
  private readonly steps = new Map<string, Step>();
  /** The steps under way. Gemini does not say when one ends; it has once something comes after it. */
  private readonly running = new Set<string>();
  /** How many changes have been told. */
  private told = 0;
  /** How many colleagues have been sent for. */
  private errands = 0;
  /** Ends the cards of those still at work. */
  private readonly away = new Set<(result: string, failed: boolean) => void>();
  /** What each message has drawn and composed. */
  private readonly drawn = new Map<number, Media[]>();
  /** Tells what the turn changes on this Mac, once Gemini has the message. */
  changes: Changes | null = null;

  constructor(
    private readonly emit: SessionEmitter,
    private readonly turn: string,
    /** What a link to a picture is called. */
    private readonly picture: string,
  ) {}

  update(message: number, reply: Reply): void {
    this.drawn.set(message, reply.media);
    this.changes?.name(reply.files);
    // Helpers have cards of their own.
    const steps = reply.steps.filter((step) => step.tool !== "invoke_subagent");
    const more = steps.filter((step) => !this.steps.has(step.id));

    this.think(reply);
    this.write(message, reply.text);

    // The same step comes in several messages, and not all tell its file or command.
    for (const step of steps) this.steps.set(step.id, { ...this.steps.get(step.id), ...step });
    if (more.length) {
      this.endSteps();
      this.interrupt(false);
    }
    for (const step of more) {
      this.running.add(step.id);
      this.begin(step);
      if (!this.follows(step)) this.showStep(step);
    }
    // What these change gets cards of its own, so until then they are only told of.
    for (const step of more) if (this.follows(step)) this.say(step.title);

    // Gemini can leave an unstarted plan even in its final answer. Only show a plan it has begun.
    const hasList = this.cards.has("todos");
    const showList =
      reply.todos.length > 1 && (hasList || reply.state !== "done") && reply.todos.some((todo) => todo.status !== "pending");
    // Held back in the middle of a sentence, these come again with the next version of the message.
    if (!this.piece || reply.state !== "running" || isWhole(this.piece.text)) {
      const helpers = reply.helpers.some((helper) => !this.cards.has(helper.id));
      if ((showList && !hasList) || helpers) this.interrupt(false);
    }
    if (showList) this.card("todos", () => drawTodos(reply.todos));
    for (const helper of reply.helpers) this.card(helper.id, (startedAt) => drawHelper(helper, helper.id, startedAt));
    this.think(reply);
    this.drawCards();
  }

  /** Ends the text being written, for something of others' to come after it. What Gemini adds to it later is a new one. */
  rest(): void {
    this.interrupt(false);
  }

  appendReview(text: string): void {
    this.write(-1, text);
  }

  /** Shows a colleague at work: what they do, and at the end what came of it. `who` goes before each thing they do. */
  errand({ name, task }: Errand, who: string): { hear(reply: Reply): void; end(result: string, failed: boolean): void } {
    this.rest();
    let ended = {};
    let running: string[] = [];
    let said = "";
    this.card(`errand ${++this.errands}`, (startedAt) => ({
      ...{ t: "agent", description: name, prompt: task, status: "running", startedAt },
      ...ended,
    }));
    this.drawCards();
    const endSteps = () => {
      const changes = running.length ? (this.changes?.end(running) ?? []) : [];
      running = [];
      if (changes.length) this.rest();
      this.tell(changes);
    };
    const end = (result: string, failed: boolean) => {
      // One who was stopped comes to an end only after the turn, when BaoCode would take the card for a new one.
      if (!this.away.delete(end)) return;
      ended = { status: failed ? "failed" : "succeeded", result };
      endSteps();
      this.drawCards();
    };
    this.away.add(end);
    const hear = ({ steps, files, text }: Reply) => {
      if (!this.away.has(end)) return;
      this.changes?.name(files);
      const more = steps.filter((step) => !this.steps.has(step.id));
      if (more.length || text !== said) endSteps();
      said = text;
      for (const step of more) {
        this.steps.set(step.id, step);
        this.begin(step);
        if (changesFiles(step)) running.push(step.id);
        // Not in the middle of what Gemini itself is saying.
        if (!this.piece) this.say(who + step.title);
      }
    };
    return { hear, end };
  }

  get media(): Media[] {
    return [...this.drawn.values()].flat();
  }

  /** Nothing more comes; `final` when the last text is the answer rather than cut short. `files` has the media, if saved. */
  close(final: boolean, files: (string | null)[] = []): void {
    this.endSteps();
    const shown = show(this.media, files, this.picture);
    if (shown) {
      const message = this.piece?.message ?? 0;
      const said = this.written.get(message);
      this.write(message, said ? `${said}\n\n${shown}` : shown);
    }
    this.interrupt(final);
    const todos = this.cards.get("todos");
    if (todos) {
      this.cards.delete("todos");
      this.emit.itemRemoved(todos.id);
    }
    // Only a turn that was cut short leaves anyone at work.
    for (const end of this.away) end("", true);
  }

  private next(name: string): string {
    return `${this.turn}:${name}:${++this.count}`;
  }

  /** Whether what an edit changes is found and shown apart from it. */
  private follows(step: Step): boolean {
    return changesFiles(step) && KINDS[step.tool] === "edit" && (this.changes?.able ?? false);
  }

  private begin(step: Step): void {
    if (changesFiles(step)) this.changes?.begin(step.id, KINDS[step.tool] !== "edit");
  }

  /** What was under way is over, now that something follows it. No text is open then, so cards can be added. */
  endSteps(): void {
    const ended = [...this.running].map((id) => this.steps.get(id)!).filter(changesFiles);
    this.running.clear();
    if (!ended.length) return;
    const changes = this.changes?.end(ended.map((step) => step.id)) ?? [];
    if (changes.length) this.tell(changes);
    else for (const step of ended) if (this.follows(step)) this.showStep(step);
  }

  /** Has BaoCode list the changes, where the user can undo them, and shows their lines. */
  private tell(changes: Change[]): void {
    for (const change of changes) {
      const key = `change ${++this.told}`;
      // BaoCode undoes what an edit tool did, by the two texts it was given, but shows no lines for it.
      if (change.edit || !change.lines.length) this.card(`${key}, edit`, () => drawEdit(change));
      // A command may change any number of files.
      if (change.lines.length && changes.length <= 5) this.card(`${key}, lines`, () => drawChange(change));
    }
    if (changes.length) this.interrupt(false);
  }

  private showStep({ id }: Step): void {
    this.card(id, (startedAt) => {
      const status = this.running.has(id) ? "running" : "succeeded";
      return drawStep(this.steps.get(id)!, status, startedAt, this.changes?.able ?? false);
    });
  }

  /** Ends what is being written, and brings the cards up to date. */
  private interrupt(final: boolean): void {
    this.endThinking();
    const done = this.piece;
    this.piece = null;
    if (done) this.emit.assistantDone(done.id, done.text, { final });
    this.drawCards();
  }

  /** Changes a card, or adds it unless a text is open. */
  private card(key: string, draw: Card["draw"]): void {
    const known = this.cards.get(key);
    if (known) known.draw = draw;
    else if (!this.piece) this.cards.set(key, { id: this.next("card"), startedAt: Date.now(), draw, drawn: "" });
  }

  private drawCards(): void {
    if (this.piece) return;
    for (const [key, card] of this.cards) {
      const item = card.draw(card.startedAt);
      const drawn = JSON.stringify(item);
      if (drawn === card.drawn) continue;
      card.drawn = drawn;
      this.emit.itemUpserted(card.id, item, key === "todos" || undefined);
    }
  }

  private think(reply: Reply): void {
    // Gemini says what it is about to do long before its first thought, which can take 20 seconds.
    const thoughts = this.thoughts.size === 0 && reply.summary ? [reply.summary, ...reply.thoughts] : reply.thoughts;
    for (const thought of thoughts) {
      if (this.thoughts.has(thought)) continue;
      // Not in the middle of a sentence, nor once the answer is all there, when it tells nothing new.
      if (this.piece && (reply.state === "done" || !isWhole(this.piece.text))) continue;
      this.thoughts.add(thought);
      this.endSteps();
      this.say(thought);
    }
  }

  /** Adds to what Gemini has been thinking. */
  private say(thought: string): void {
    if (!this.thinking) {
      this.interrupt(false);
      this.thinking = { id: this.next("thinking"), text: "", startedAt: Date.now() };
      this.emit.thinkingStart(this.thinking.id);
    }
    const added = this.thinking.text ? `\n\n${thought}` : thought;
    this.emit.textDelta(this.thinking.id, this.thinking.text.length, added);
    this.thinking.text += added;
  }

  private endThinking(): void {
    const done = this.thinking;
    this.thinking = null;
    if (!done) return;
    this.emit.thinkingDone(done.id, done.text, Math.max(1, Math.round((Date.now() - done.startedAt) / 1000)));
  }

  private write(message: number, text: string): void {
    const before = this.written.get(message) ?? "";
    if (text === before) return;
    this.written.set(message, text);
    this.endSteps();
    if (this.piece?.message !== message) {
      let same = 0;
      while (same < before.length && before[same] === text[same]) same++;
      const added = text.slice(same).trimStart();
      if (!added) return;
      this.interrupt(false);
      this.piece = { id: this.next("text"), message, from: text.length - added.length, text: "" };
      this.emit.assistantStart(this.piece.id);
    }
    const { piece } = this;
    const now = text.slice(piece.from);
    if (now.startsWith(piece.text)) this.emit.textDelta(piece.id, piece.text.length, now.slice(piece.text.length));
    // Gemini closes code, fills in tables and ends quotes as it goes, and takes that back with the next version.
    else this.emit.itemUpserted(piece.id, { t: "text", text: now }, true);
    piece.text = now;
  }
}
