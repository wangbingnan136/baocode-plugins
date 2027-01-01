import { join } from "node:path";
import { createAcpKernel } from "@baocode/kernel-acp";
import type { KernelSessionContext } from "@baocode/kernel-sdk";
import { GeminiError } from "./app";
import { codingOptions, modes } from "./coding";
import { MODELS } from "./conversation";
import { contextChoices, contextCommands, sizes } from "./handoff";
import type { picked } from "./picker";
import { reviewCommands } from "./review";

export async function editorSession(ctx: KernelSessionContext, selection: ReturnType<typeof picked>) {
  const tools = ctx.workspace?.tools;
  if (!ctx.cwd || ctx.hostInfo.isRemote || (tools && !tools.includes("Read"))) {
    throw new GeminiError("对话编程需要已启用文件读取的 Mac 工作文件夹。");
  }
  const model = ctx.model || ctx.settings.model || MODELS[0]!.id;
  if (!MODELS.some((option) => option.id === model)) throw new GeminiError("请选择可用的 Gemini 模型。");
  if ((ctx.settings.effort ?? ctx.effort) && !selection.effort) throw new GeminiError("Gemini 对话未提供该档位。请选择跟随 Gemini、低、中或高。");
  const plan = ctx.permissionMode === "plan" || ctx.settings.mode === "plan";
  const args = [import.meta.dir + "/acp.ts", "--live", "--code", "--images", join(ctx.host.dataDir, "images")];
  if (plan) args.push("--plan");
  const review = ctx.host.config.reviewMode;
  if (ctx.host.config.parallelReview === true) args.push("--parallel-review");
  if (ctx.host.config.compactReview === true) args.push("--compact-review");
  if (review === "l2" || review === "l3") args.push("--review", review);
  if (ctx.host.config.allowCommands === true) args.push("--commands");
  if (tools) args.push("--workspace-tools", JSON.stringify(tools));
  const preset = ctx.host.config.testArgv;
  if (typeof preset === "string" && preset.trim()) args.push("--test-argv", preset.trim());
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
  ctx.emit.state({ capabilities: ["model", "mode", "effort", "contextSize", "commands", "usage", "watchEdits", "quota"] });
  const settings = { ...ctx.settings, model, ...(plan && { mode: "plan" }), ...selection };
  return editor.createSession({ ...ctx, settings });
}
