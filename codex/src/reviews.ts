// Codex's automatic review of what it would otherwise ask the user ("Approve for
// me"): what it turned down is told, and `/approve` lets it through all the same.
import { resolveLocalized } from "@baocode/kernel-sdk";

type Params = Record<string, unknown>;

/** What was weighed, in a few words. */
function actionOf(action: Params): string {
  const { command, argv, files, stdin, target, server, toolName, reason } = action;
  const words = command ?? argv ?? files ?? stdin ?? target ?? (server && `${server}/${toolName}`) ?? reason;
  const line = [words ?? action.type].flat().join(" ").replaceAll("`", "'").replace(/\s+/g, " ");
  // Codex runs everything through a shell: what that is handed says it all.
  const script = /^\S*sh -l?c (['"]?)(.*)\1$/.exec(line)?.[2] ?? line;
  return script.length > 200 ? `${script.slice(0, 199)}…` : script;
}

/** What the chat says of what was turned down, the `number`th of the conversation. */
export function deniedNotice(denied: Params, number: number, locale: string): string {
  const { rationale } = denied.review as Params;
  const action = actionOf(denied.action as Params);
  const why = typeof rationale === "string" ? rationale.trim() : "";
  return resolveLocalized({
    en: `The automatic review did not allow \`${action}\`. ${why}\n\nSend \`/approve ${number}\` to allow it.`,
    zh: `自动审批没有放行 \`${action}\`。${why}\n\n要放行就发 \`/approve ${number}\`。`,
  }, locale);
}

const snake = (text: string) => text.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
const inCore = (fields: Params): Params =>
  Object.fromEntries(Object.entries(fields).map(([key, value]) =>
    [snake(key), ["type", "source", "protocol"].includes(key) ? snake(String(value)) : value]));

/** The same denial for `thread/approveGuardianDeniedAction`, which takes it by Codex's inner names. */
export function approvalOf(denied: Params): Params {
  const { threadId, reviewId, review, action, ...rest } = denied;
  return {
    threadId,
    event: { id: reviewId, ...inCore(rest), ...inCore(review as Params), action: inCore(action as Params) },
  };
}
