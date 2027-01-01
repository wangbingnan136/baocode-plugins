// DioCode's own: Codex is updated by the app it comes with, whenever that is,
// and a request it has dropped fails without saying why. So what the chat needs
// is compared with what the installed Codex lists, and the user told.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLocalized, type KernelHostContext, type LocalizedText } from "@baocode/kernel-sdk";
import { resolveCodexSpawnCommand } from "./client.ts";
import { redactDiagnostics, resolveCodexBinary } from "./connection.ts";

/** The features of a chat, each with the requests and events of Codex it rests on. */
export const NEEDS: [LocalizedText, ...string[]][] = [
  [{ en: "sending messages", zh: "发消息" }, "thread/start", "thread/resume", "turn/start"],
  [{ en: "showing replies", zh: "显示回复" }, "item/started", "item/agentMessage/delta", "item/completed", "turn/completed"],
  [{ en: "showing its thinking", zh: "显示思考过程" }, "item/reasoning/textDelta", "item/reasoning/summaryTextDelta"],
  [{ en: "live command output", zh: "实时显示命令输出" }, "item/commandExecution/outputDelta"],
  [{ en: "stopping a reply", zh: "停止回复" }, "turn/interrupt"],
  [{ en: "approvals", zh: "审批" }, "item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"],
  [{ en: "questions to you", zh: "向你提问" }, "item/tool/requestUserInput", "mcpServer/elicitation/request"],
  [{ en: "plans", zh: "计划" }, "turn/plan/updated", "item/plan/delta"],
  ["/compact", "thread/compact/start"],
  ["/review", "review/start"],
  ["/goal", "thread/goal/set", "thread/goal/clear", "thread/goal/updated"],
  ["/presets", "config/read", "config/batchWrite"],
  [{ en: "the model list", zh: "模型列表" }, "model/list"],
  [{ en: "skills", zh: "技能" }, "skills/list", "skills/extraRoots/set"],
  [{ en: "MCP servers", zh: "MCP 服务器" }, "mcpServerStatus/list", "config/mcpServer/reload", "mcpServer/oauth/login"],
  [{ en: "background terminals", zh: "后台终端" }, "thread/backgroundTerminals/list", "thread/backgroundTerminals/terminate"],
  [{ en: "subagents", zh: "子代理" }, "thread/list", "thread/read"],
  [{ en: "context usage", zh: "上下文用量" }, "thread/tokenUsage/updated"],
  [{ en: "account and quota", zh: "账号和额度" }, "account/read", "account/rateLimits/read", "account/login/start", "account/login/cancel", "account/logout"],
];

/** A custom binary can have the same version as the bundled one. */
interface Compatibility {
  missing: LocalizedText[];
  additionalContext: boolean;
}
const unknown: Compatibility = { missing: [], additionalContext: false };
const checks = new Map<string, Promise<Compatibility>>();

export async function compatibility(
  ctx: KernelHostContext, version?: string, executable = resolveCodexBinary(ctx),
): Promise<Compatibility> {
  if (!version || !executable) return unknown;
  const key = executable + "\n" + version;
  let check = checks.get(key);
  if (!check) {
    check = inspectSchema(ctx, executable).catch((error) => {
      ctx.log("warn", "Could not compare the plugin with this Codex", {
        version, error: redactDiagnostics(String(error)),
      });
      return unknown;
    });
    checks.set(key, check);
  }
  return check;
}

/** A line for the user on what this Codex lacks; none when the two fit, or it cannot be told. */
export async function mismatch(
  ctx: KernelHostContext, version?: string, executable = resolveCodexBinary(ctx),
): Promise<string | undefined> {
  const { missing: features } = await compatibility(ctx, version, executable);
  if (!features.length) return undefined;
  const say = (text: LocalizedText) => resolveLocalized(text, ctx.locale);
  const list = features.map(say).join(say({ en: ", ", zh: "、" }));
  return say({
    en: `Codex ${version} and the Codex plugin do not fit together. Out of order for now: ${list}. The rest works as before. Update the plugin, or Codex if that is the older of the two.`,
    zh: `Codex ${version} 和 Codex 插件对不上，这些功能暂时用不了：${list}。其他照常。请更新 Codex 插件；要是 Codex 本身更旧，就更新 Codex。`,
  });
}

// shortcut: compares names alone; compare the params too, which the same files
// describe, once a request that kept its name breaks.
async function inspectSchema(ctx: KernelHostContext, executable: string): Promise<Compatibility> {
  const dir = await mkdtemp(join(tmpdir(), "codex-schema-"));
  try {
    const { command, args, env } = resolveCodexSpawnCommand(
      executable,
      ["app-server", "generate-json-schema", "--experimental", "--out", dir],
      { env: ctx.env },
    );
    const code = await Bun.spawn([command, ...args], {
      env: { ...ctx.env, ...env },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: 5_000,
      windowsHide: true,
    }).exited;
    if (code !== 0) throw new Error("Codex schema generation failed (exit " + code + ")");
    const files = ["ClientRequest", "ServerRequest", "ServerNotification"];
    const schemas = await Promise.all(files.map((file) => readFile(join(dir, `${file}.json`), "utf8")));
    const listed = schemas.join("\n");
    const has = (name: string) => listed.includes(`"${name}"`);
    // The chat has just used it: not listed, the list is what changed.
    if (!has("initialize")) throw new Error("Codex lists its requests in another way");
    const defs = JSON.parse(schemas[0]).definitions;
    return {
      missing: NEEDS.filter(([, ...names]) => !names.every(has)).map(([feature]) => feature),
      additionalContext: !!defs?.TurnStartParams?.properties?.additionalContext &&
        defs.AdditionalContextKind?.enum?.includes("application") === true,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
