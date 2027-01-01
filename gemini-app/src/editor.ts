import { join } from "node:path";
import { createAcpKernel } from "@baocode/kernel-acp";
import type { KernelSessionContext } from "@baocode/kernel-sdk";
import { sessionRules } from "./abilities";
import { GeminiError } from "./app";
import { codingOptions, instructionsPrefix, modes } from "./coding";
import { MODELS } from "./conversation";
import { contextChoices, contextCommands, contextReport, sizes, threshold } from "./handoff";
import type { picked } from "./picker";
import { reviewCommands } from "./review";

export async function editorSession(ctx: KernelSessionContext, selection: ReturnType<typeof picked>) {
  const tools = ctx.workspace?.tools;
  if (ctx.hostInfo.isRemote) throw new GeminiError("Gemini App 仅支持本机 Mac。");
  const textOnly = !ctx.cwd || (tools && !tools.includes("Read"));
  const model = ctx.model || ctx.settings.model || MODELS[0]!.id;
  if (!MODELS.some((option) => option.id === model)) throw new GeminiError("请选择可用的 Gemini 模型。");
  const plan = ctx.settings.mode === "plan";
  const args = [import.meta.dir + "/acp.ts", "--live", "--code", "--images", join(ctx.host.dataDir, "images")];
  if (plan) args.push("--plan");
  if (textOnly) args.push("--text-only");
  const review = ctx.host.config.reviewMode;
  if (ctx.host.config.parallelReview === true) args.push("--parallel-review");
  if (ctx.host.config.compactReview === true) args.push("--compact-review");
  if (review === "l2" || review === "l3") args.push("--review", review);
  if (!textOnly && ctx.host.config.allowCommands === true) args.push("--commands");
  if (tools) args.push("--workspace-tools", JSON.stringify(tools));
  const preset = ctx.host.config.testArgv;
  if (!textOnly && typeof preset === "string" && preset.trim()) args.push("--test-argv", preset.trim());
  codingOptions(args);
  const editor = createAcpKernel({
    id: "gemini-app",
    binary: process.execPath,
    defaultModels: MODELS,
    defaultModes: modes.map(({ id, name }) => ({ id, label: name })),
    defaultCommands: [...contextCommands, ...reviewCommands],
    parseConfigOptions(raw) {
      const value = Array.isArray(raw) && raw.find((item) => item?.id === "contextSize")?.currentValue;
      if (!sizes.includes(value)) return {};
      return { contextSize: { options: contextChoices, selected: value } };
    },
    skipMcpServers: true,
    skipBriefInjection: true,
    // Interpreter configuration must not come from the project being edited.
    resolveLaunch: () => ({ command: process.execPath, args, cwd: import.meta.dir }),
  });
  ctx.emit.state({ capabilities: ["model", "mode", "effort", "contextSize", "commands", "context", "usage", "watchEdits", "quota"] });
  const settings = { ...ctx.settings, model, ...(ctx.settings.mode === "agent" && { mode: "code" }), ...selection };
  let report = contextReport(0, threshold(selection.contextSize));
  const session = await editor.createSession({ ...ctx, settings, emit: {
    ...ctx.emit,
    usage(value) {
      report = contextReport(value.used, value.window);
      ctx.emit.usage(value);
    },
  } });
  // Keep rules out of process arguments, replayed user messages and isolated reviews.
  const instructions = sessionRules(ctx).map(file => file.text).join("\n\n");
  if (instructions) {
    const send = session.send.bind(session);
    session.send = (turn, emit) => send({ ...turn, notes: [instructionsPrefix + instructions, ...turn.notes ?? []] }, emit);
  }
  session.contextUsage = async () => report;
  return session;
}
