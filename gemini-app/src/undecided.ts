import type { KernelSession, KernelSessionContext, KernelTurn } from "@baocode/kernel-sdk";

import { contextDepth } from "./handoff";
import { picked, useEditor } from "./picker";

type Begin = (ctx: KernelSessionContext) => KernelSession | Promise<KernelSession>;

/** The host creates a session before a model is picked. Never move an existing chat to a different backend. */
export async function undecided(ctx: KernelSessionContext, task: Begin, chat: Begin): Promise<KernelSession> {
  let settings = { ...ctx.settings };
  if (ctx.permissionMode === "plan") settings.mode = "plan";
  const inChat = (values: typeof settings) => {
    const { effort } = picked({ ...ctx, settings: values });
    if ((values.effort ?? ctx.effort) && !effort) throw Error("Gemini App 不支持该档位。请选择跟随 Gemini、低、中或高。");
    return (!ctx.resume?.id && (values.mode === "plan" || values.mode === "code" || Array.isArray(ctx.workspace?.tools))) ||
      useEditor(ctx.resume?.id, ctx.host.config?.newChatMode, effort);
  };
  const begin = (chatting: boolean, values: typeof settings) => (chatting ? chat : task)({
    ...ctx, model: values.model || ctx.model, settings: { ...values },
  });
  let chatting = inChat(settings);
  let session = await begin(chatting, settings);
  let begun = !!ctx.resume?.id;
  let changing = Promise.resolve();
  const failed = new Map<string, unknown>();

  async function select(kind: string, id: string, model?: string) {
    const key = kind === "context" ? "contextSize" : kind;
    const values = { ...settings, ...(model && { model }), [key]: id };
    try {
      const nextChat = inChat(values);
      if (!begun && nextChat !== chatting) {
        const next = await begin(!chatting, values);
        await session.dispose?.();
        [session, chatting] = [next, !chatting];
      } else {
        await session.select?.(kind, id, model);
      }
      settings = values;
      failed.delete(key);
    } catch (error) {
      failed.set(key, error);
      ctx.emit.notice("selection", "error", error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  return new Proxy({} as KernelSession, {
    get(_, name) {
      if (name === "select") return (...args: Parameters<typeof select>) => {
        const result = changing.then(() => select(...args));
        changing = result.catch(() => {});
        return result;
      };
      if (typeof Reflect.get(session, name) !== "function") return undefined;
      return async (...args: unknown[]) => {
        await changing;
        if (name === "send") {
          if (failed.size) throw failed.values().next().value;
          const turn = args[0] as KernelTurn;
          const local = contextDepth(turn.text) !== undefined || (!chatting && turn.text.trim() === "/mcp");
          if (turn.images?.length || !local) begun = true;
        }
        return Reflect.get(session, name)?.apply(session, args);
      };
    },
  });
}
