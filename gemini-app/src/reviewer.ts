import type { KernelSessionContext } from "@baocode/kernel-sdk";
import { GeminiError } from "./app";
import { Chat, type Gemini } from "./chat";
import { mismatch } from "./model";

export type Reviewer = Pick<TaskReviewer, "turn" | "reported">;

/** An independent task gets the review material only, never a project, permissions or colleagues. */
export class TaskReviewer {
  reported?: string;

  constructor(private ctx: KernelSessionContext, private gemini: Gemini, private model: string) {}

  async turn(text: string, signal: AbortSignal): Promise<{ chat: string; text: string } | null> {
    const task = new Chat(this.ctx, this.gemini, null);
    const stop = new AbortController();
    signal = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(600_000)]);
    const sent = await task.send({ text }, this.model, signal, true);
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
      this.reported = last.reported;
      return { chat: sent.chat, text: last.text };
    } finally {
      if (signal.aborted) await task.stop(true);
    }
  }
}
