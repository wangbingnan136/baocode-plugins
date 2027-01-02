import type { KernelSessionContext } from "@baocode/kernel-sdk";
import { GeminiError } from "./app";
import { Chat, type Gemini } from "./chat";
import { mismatch } from "./model";
import { readReply } from "./reply";

export type Reviewer = Pick<TaskReviewer, "turn" | "reported">;

/** An independent task gets the review material only, never a project, permissions or colleagues. */
export class TaskReviewer {
  reported?: string;
  private readonly task: Chat;
  private receipt?: {question:number;answer:number;version:number};

  constructor(ctx: KernelSessionContext, private gemini: Gemini, private model: string) {
    this.task = new Chat(ctx,gemini,null);
  }

  async turn(text: string, signal: AbortSignal, current?:()=>boolean): Promise<{ chat: string; text: string } | null> {
    const task = this.task;
    const store = await this.gemini.store();
    const stop = new AbortController();
    signal = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(600_000)]);
    const sent = await task.send({ text }, this.model, signal, true, () => {
      if (current && !current()) throw new GeminiError("复核材料已变化，未继续发送。");
      if (!task.id) return;
      const [question,answer] = store.lastPair(task.id);
      const expected = this.receipt;
      if (!expected || !store.current() || question?.id!==expected.question ||
          answer?.id!==expected.answer || answer.version!==expected.version) {
        throw new GeminiError("复核任务已有其他消息，未继续发送。");
      }
    });
    if (!sent) return null;
    try {
      const replies = await task.follow(sent, (_, reply) => {
        if (reply.card || reply.questions || reply.state === "waiting" || reply.steps.length || reply.helpers.length ||
            reply.errands.length || reply.files.length || reply.media.length || mismatch(this.model, reply.reported)) {
          if (!reply.finished || reply.state !== "done") stop.abort();
          throw new GeminiError("复核任务不是纯文字答复，未采纳。");
        }
      });
      const last = replies?.at(-1);
      if (!last || signal.aborted) return null;
      if (current) {
        const [question,answer] = store.lastPair(sent.chat);
        if (question?.id!==sent.id || !answer || answer.fromUser || readReply(answer.message).text!==last.text) return null;
        this.receipt={question:question.id,answer:answer.id,version:answer.version};
      }
      this.reported = last.reported;
      return { chat: sent.chat, text: last.text };
    } finally {
      if (signal.aborted) await task.stop(true);
    }
  }
}
