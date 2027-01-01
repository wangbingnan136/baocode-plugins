import type { KernelSession, KernelSessionContext } from "@baocode/kernel-sdk";

import { picked, useEditor } from "./picker";

type Begin = (ctx: KernelSessionContext) => KernelSession | Promise<KernelSession>;

/**
 * A conversation that changes between task and chat mode, each a session of its own, until its first message: BaoCode
 * begins one as soon as it is on show, before the user has picked anything.
 */
export async function undecided(ctx: KernelSessionContext, task: Begin, chat: Begin): Promise<KernelSession> {
  const settings = { ...ctx.settings };
  const inChat = () => useEditor(ctx.resume?.id, ctx.host.config?.newChatMode, picked({ ...ctx, settings }).effort);
  const begin = (chatting: boolean) => (chatting ? chat : task)({ ...ctx, settings: { ...settings } });
  let chatting = inChat();
  let session = await begin(chatting);
  let begun = false;
  let changing: Promise<unknown> = Promise.resolve();

  async function select(kind: string, id: string, model?: string): Promise<void> {
    const before = settings[kind];
    settings[kind] = id;
    if (!begun && inChat() !== chatting) {
      try {
        const next = await begin(!chatting);
        await session.dispose?.();
        [session, chatting] = [next, !chatting];
        return;
      } catch (error) {
        if (before === undefined) delete settings[kind];
        else settings[kind] = before;
        ctx.emit.notice("mode", "error", error instanceof Error ? error.message : String(error));
      }
    }
    await session.select?.(kind, id, model);
  }

  return new Proxy({} as KernelSession, {
    get(_, name) {
      if (name === "select") return (...args: Parameters<typeof select>) => (changing = changing.then(() => select(...args)));
      if (typeof Reflect.get(session, name) !== "function") return undefined;
      return async (...args: unknown[]) => {
        // A message may come while the mode still changes.
        await changing.catch(() => {});
        if (name === "send") begun = true;
        return Reflect.get(session, name)?.apply(session, args);
      };
    },
  });
}
