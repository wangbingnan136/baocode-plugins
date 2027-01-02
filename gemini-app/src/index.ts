import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { defineKernel, type KernelCapability, type KernelHostContext, type PluginQuotaSnapshot } from "@baocode/kernel-sdk";

import { GeminiApp, GeminiError } from "./app";
import type { Gemini } from "./chat";
import { Conversation } from "./conversation";
import { picker } from "./picker";
import { TaskReviewer } from "./reviewer";
import { loadKey } from "./key";
import { quotaOf } from "./quota";
import { findStore, Store } from "./store";
import { fastServer } from "./fast-install";

const CAPABILITIES: KernelCapability[] = ["model", "contextSize", "commands", "context", "usage", "images", "watchEdits", "mcp", "subagents", "backgroundTasks", "actions", "quota"];

/** Gemini's limits when the user last asked. */
let quota: PluginQuotaSnapshot = { groups: [] };

let shared: Gemini | undefined;

/** One window and one file of chats serve every conversation: BaoCode runs them all in this process. */
function gemini(host: KernelHostContext): Gemini {
  return (shared ??= connect(host));
}

function connect(host: KernelHostContext): Gemini {
  const app = new GeminiApp(host.locale?.toLowerCase().startsWith("zh") ?? false);
  let opened: { file: string; store: Promise<Store> } | undefined;
  return {
    app,
    reviewer(model, ctx) { return new TaskReviewer(ctx, this, model); },
    // Gemini keeps each account's tasks under the name its chats go by.
    backup: (chat) => join(homedir(), ".gemini/tasks/users", basename(dirname(findStore() ?? "")), chat, "backup"),
    async store() {
      const path = findStore();
      if (!path) throw new GeminiError(app.say("Open Gemini.app and sign in first.", "请先打开 Gemini 并登录。"));
      // Gemini may start a new file under the same name; the old one would never change again.
      const file = `${path}:${statSync(path).ino}`;
      if (opened?.file !== file) opened = { file, store: loadKey(host.pluginDataDir).then((key) => new Store(path, key)) };
      try {
        return await opened.store;
      } catch (error) {
        opened = undefined;
        const why = error instanceof Error ? error.message : String(error);
        throw new GeminiError(
          app.say(
            `Cannot read Gemini's chats: ${why} Choose “Always Allow” when macOS asks about “Gemini Safe Storage”.`,
            `读不到 Gemini 的聊天记录：${why}。系统询问“Gemini Safe Storage”时，请选“始终允许”。`,
          ),
        );
      }
    },
  };
}

export default defineKernel({
  capabilities: CAPABILITIES,

  async checkHealth(host) {
    const { app, store } = gemini(host);
    try {
      const problem = app.problem();
      if (problem) return { status: "failed", message: problem };
      await store();
      return { status: "ready", message: app.say("Connected to Gemini.", "已连接 Gemini。") };
    } catch (error) {
      return { status: "failed", message: error instanceof Error ? error.message : String(error) };
    }
  },

  async getModels() { return picker; },

  async runAction(host, action, _, signal) {
    if (action !== "updateAddon:gemini-fast") return {ok:false};
    await fastServer(host,signal);
    return {ok:true,message:"已核验当前插件支持的 agy-fast 版本。"};
  },

  async getQuota(host, options) {
    const { app } = gemini(host);
    // BaoCode also asks by itself, every few minutes: that must not bring Gemini out.
    const lines = options?.refresh ? await app.exclusive(() => app.usage()) : null;
    return (quota = (lines && quotaOf(lines)) ?? quota);
  },

  createSession(ctx) {
    if (process.platform !== "darwin" || ctx.hostInfo.isRemote) {
      throw new GeminiError("Gemini App 仅支持本机 Mac。");
    }
    ctx.emit.state({ capabilities: CAPABILITIES });
    return new Conversation(ctx, gemini(ctx.host));
  },
});
