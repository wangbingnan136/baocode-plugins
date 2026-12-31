// Route terminal commands explicitly. Only intentional prompts (e.g. /recap) use inference.
import { visibleMessage } from "./items.ts";
import type { HistoryTurn } from "./history.ts";
import { rateLimitWindows } from "./status.ts";
import { resolveLocalized, type KernelCommand, type LocalizedText } from "@baocode/kernel-sdk";

/** The session a command is typed in. */
export interface CommandScope {
  request<T>(method: string, params?: unknown): Promise<T>;
  threadId: string;
  cwd?: string;
  locale: string;
  resetCredit(account: string, confirm: boolean): string | null;
  /** How it stands, line by line, for `/status`. */
  status(): [name: LocalizedText, value: string][];
  /** The key the user's own config.toml has a hook under. */
  hookKey(key: string): string;
}

interface Hook {
  key: string;
  eventName: string;
  matcher: string | null;
  handlerType: string;
  command?: string;
  pluginId: string | null;
  enabled: boolean;
  isManaged: boolean;
  currentHash: string;
  trustStatus: "managed" | "untrusted" | "trusted" | "modified";
}

interface HookState {
  enabled?: boolean;
  trusted_hash?: string;
}

interface Plugin {
  id: string;
  installed: boolean;
  enabled: boolean;
  localVersion: string | null;
  name?: string;
  installPolicy?: string;
  mustShowInstallationInterstitial?: boolean;
  availability?: string;
  interface: { displayName?: string | null; shortDescription?: string | null } | null;
}

/** The most used first: the app's menu shows eight at a time. */
export const COMMANDS: [name: string, description: LocalizedText, argumentHint?: string][] = [
  ["compact", { en: "Summarize the conversation", zh: "压缩对话" }],
  ["goal", { en: "Set a goal Codex keeps working toward until it is met", zh: "设个目标，Codex 会一直做到达成" }, "<objective | edit | pause | resume | clear | budget>"],
  ["plan", { en: "Switch to planning or plan a task", zh: "切换到计划模式，或规划任务" }, "[task | off]"],
  ["review", { en: "Review uncommitted changes, a branch or a commit", zh: "审查未提交的改动、分支或某次提交" }, "[--base <branch> | --commit <sha> | instructions]"],
  ["presets", { en: "Run or save prompts and commands you use often", zh: "常用提示词和命令：点一下就运行，也能新建" }, "[0–9]"],
  ["status", { en: "Show model, permissions, context and conversation", zh: "查看模型、权限、上下文和对话信息" }],
  ["recap", { en: "Sum up the conversation without shortening it", zh: "回顾一下对话，不压缩" }],
  ["help", { en: "Show Codex commands", zh: "查看 Codex 命令" }],
  ["usage", { en: "Show account limits and tokens", zh: "查看额度与用量" }, "[daily | weekly | cumulative | reset]"],
  ["apps", { en: "List apps and inspect tools", zh: "查看应用及其工具" }, "[app-id | installed]"],
  ["mcp", { en: "Inspect MCP servers and tools", zh: "查看 MCP 服务和工具" }, "[login | reconnect | enable | disable <name>]"],
  ["agents", { en: "List workspace threads", zh: "查看工作区会话" }],
  ["subagents", { en: "Inspect child threads", zh: "查看子代理对话" }, "[thread-id]"],
  ["btw", { en: "Ask a side question without extending the conversation", zh: "旁问，不追加到主对话" }, "<question>"],
  ["fork", { en: "Fork the current conversation", zh: "从当前对话创建分支" }, "[name]"],
  ["pwd", { en: "Show working directory", zh: "查看工作目录" }],
  ["cd", { en: "Change directory within this workspace", zh: "在工作区内切换目录" }, "<folder>"],
  ["model", { en: "List or choose a model", zh: "查看或切换模型" }, "[model]"],
  ["effort", { en: "Show or change reasoning effort", zh: "查看或调整思考强度" }, "[level]"],
  ["fast", { en: "Choose a service tier", zh: "选择模型速度档位" }, "[on | off | tier]"],
  ["permissions", { en: "Show permissions", zh: "查看当前权限" }],
  ["mention", { en: "Find files in this workspace", zh: "查找工作区文件" }, "<name>"],
  ["experimental", { en: "Inspect or toggle experimental features", zh: "查看或切换实验功能" }, "[enable | disable <name>]"],
  ["debug-config", { en: "Inspect configuration sources", zh: "查看配置来源" }],
  ["voice", { en: "List available voices", zh: "查看可用语音" }],
  ["export", { en: "Save conversation text as Markdown", zh: "将对话文本导出为 Markdown" }],
  ["warnings", { en: "Show recent Codex warnings", zh: "查看最近的 Codex 警告" }],
  ["import", { en: "Preview an import and select one item", zh: "预览可导入的项目并选择一项" }, "[confirm <number>]"],
  ["worktree", { en: "Browse Git worktrees or create a detached checkout", zh: "查看 Git 工作树或创建独立副本" }, "[list | new confirm]"],
  ["skill", { en: "List or invoke an available skill", zh: "列出或使用技能" }, "[name] [args]"],
  ["init", { en: "Write an AGENTS.md for this project", zh: "为项目写一份 AGENTS.md" }],
  ["diff", { en: "View local Git changes", zh: "查看本地 Git 差异" }, "[--staged | --stat]"],
  ["approve", { en: "Allow what the automatic review turned down", zh: "放行自动审批拦下的操作" }, "[number]"],
  ["ps", { en: "List background terminals", zh: "列出后台终端" }],
  ["stop", { en: "Stop all background terminals", zh: "停掉所有后台终端" }],
  ["hooks", { en: "List hooks; trust, enable or disable one", zh: "查看钩子，信任、启用或停用" }, "[trust | enable | disable <number>]"],
  ["plugins", { en: "Find, install and manage plugins", zh: "搜索、安装和管理插件" }, "[search | show | install | uninstall | enable | disable]"],
  ["memories", { en: "Manage thread and global memories", zh: "管理线程和全局记忆" }, "[show | thread | use | generate <on | off>]"],
  ["rename", { en: "Rename the conversation", zh: "给对话改名" }, "<name>"],
  ["new", { en: "Start a new chat", zh: "开始新对话" }],
];
/** Typed as well, but not listed: other names of the same. */
const ALIASES: Record<string, string> = { clear: "new", clean: "stop", cwd: "pwd", approvals: "permissions" };
export const COMMAND_NAMES = new Set([...COMMANDS.map(([name]) => name), ...Object.keys(ALIASES)]);

export const sessionCommands = (locale: string): KernelCommand[] =>
  COMMANDS.map(([name, description, argumentHint]) => ({
    name,
    description: resolveLocalized(description, locale),
    ...(argumentHint ? { argumentHint } : {}),
    ...(name === "goal" ? { subcommands: ["pause", "resume", "edit", "clear", "budget"] } : {}),
  }));

/** What the CLI has a command for and the app a place of its own, or only a terminal needs. */
const ELSEWHERE: [names: string, where: LocalizedText][] = [
  ["ultrafast", { en: "Use /fast ultrafast if listed.", zh: "支持此档位的模型可用 /fast ultrafast。" }],
  ["persistent", {
    en: "It is a reasoning effort here: pick Persistent in the model menu, for a model that lists it.",
    zh: "这里它是「推理强度」里的一档：在模型菜单里选 Persistent（模型支持才有）。",
  }],
  ["resume archive delete", { en: "Conversations are in the sidebar.", zh: "对话在左边的侧栏里管理。" }],
  ["logout", { en: "Sign out in Plugins → Codex.", zh: "在「插件 → Codex」里退出登录。" }],
  ["setup-default-sandbox ide daybreak app feedback", {
    en: "This action requires the Codex terminal or its desktop integration. No message was sent.",
    zh: "这项操作需要 Codex 终端或桌面端支持。没有发送给模型。",
  }],
  ["side", { en: "It is `/btw` here.", zh: "这里用 `/btw`。" }],
  [
    "theme vim keymap statusline title pets pet tui config raw copy exit quit daemon rc",
    { en: "Only Codex's terminal has a use for it.", zh: "这是 Codex 终端界面自己的命令，这里用不到。" },
  ],
];

/** The command `text` is, its other name resolved, and what follows it. */
export function parseCommand(text: string): { name: string; args: string } | null {
  const match = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  return { name: Object.hasOwn(ALIASES, name) ? ALIASES[name]! : name, args: (match[2] ?? "").trim() };
}

/** What `/review` is to look at, as `codex review` has it. */
export function reviewTarget(args: string): Record<string, unknown> {
  const [, flag, value] = /^--(base|commit)[=\s]+(\S+)$/.exec(args) ?? [];
  if (flag === "base") return { type: "baseBranch", branch: value };
  if (flag === "commit") return { type: "commit", sha: value, title: null };
  if (args && args !== "--uncommitted") return { type: "custom", instructions: args };
  return { type: "uncommittedChanges" };
}

export function elsewhere(name: string, locale: string): string | undefined {
  const place = ELSEWHERE.find(([names]) => names.split(" ").includes(name))?.[1];
  return place && `\`/${name}\`: ${resolveLocalized(place, locale)}`;
}

const code = (text: string) => `\`${text.replaceAll("`", "'").replace(/\s+/g, " ")}\``;

/** The answer to a command, as Markdown; none where `name` is not one of these. */
export async function answerCommand(name: string, args: string, scope: CommandScope): Promise<string | undefined> {
  const { request, threadId } = scope;
  const say = (en: string, zh: string) => resolveLocalized({ en, zh }, scope.locale);
  const numbered = (lines: string[]) => lines.map((line, i) => `${i + 1}. ${line}`).join("\n");
  const pages = async <T>(method: string, params: Record<string, unknown>): Promise<T[]> => {
    const rows: T[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page: { data: T[]; nextCursor?: string } = await request(method, { ...params, cursor, limit: 100 });
      rows.push(...page.data);
      cursor = page.nextCursor;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    } while (rows.length < 500);
    return rows;
  };
  /** `<word> <number>`: the word, and the one of `list` meant. */
  const pick = <T>(words: string[], list: T[]): [word: string, item: T] | null => {
    const [, word = "", number = ""] = /^(\w+)\s+([1-9]\d*)$/.exec(args.toLowerCase()) ?? [];
    const item = list[Number(number) - 1];
    return words.includes(word) && item !== undefined ? [word, item] : null;
  };
  const edit = (keyPath: string, value: unknown) => ({ keyPath, value, mergeStrategy: "upsert" });
  const write = (keyPath: string, value: unknown) =>
    request("config/batchWrite", { edits: [edit(keyPath, value)], reloadUserConfig: true });

  switch (name) {
    case "help":
      return sessionCommands(scope.locale).map(({ name, description, argumentHint }) =>
        `- \`/${name}${argumentHint ? " " + argumentHint : ""}\` · ${description}`).join("\n");

    case "pwd":
      return code(scope.cwd ?? "?");

    case "apps": {
      if (args === "installed") {
        const { apps } = await request<{ apps: { id: string; runtimeName: string; callable: boolean }[] }>("app/installed", { threadId });
        return numbered(apps.map((app) => `${code(app.id)} · ${code(app.runtimeName)}${app.callable ? "" : " · unavailable"}`)) ||
          say("No installed apps.", "未安装应用。");
      }
      if (args) {
        const { apps } = await request<{ apps: { name: string; toolSummaries?: { name: string; isEnabled: boolean }[] }[] }>(
          "app/read", { threadId, appIds: [args], includeTools: true });
        return apps.map((app) => [code(app.name), ...(app.toolSummaries ?? []).map((t) =>
          `- ${code(t.name)}${t.isEnabled ? "" : " · off"}`)].join("\n")).join("\n") || say("No such app.", "没有这个应用。");
      }
      const apps = await pages<{ id: string; name: string; isAccessible: boolean; isEnabled: boolean }>("app/list", { threadId });
      return numbered(apps.map((app) => `${code(app.name)} · ${code(app.id)}${!app.isAccessible ? " · unavailable" : app.isEnabled ? "" : " · off"}`)) ||
        say("No apps available with this account.", "此账号没有可用应用。");
    }

    case "agents":
    case "subagents": {
      const children = name === "subagents";
      const threads = await pages<{ id: string; name?: string; agentNickname?: string; status?: { type: string } }>(
        "thread/list", children ? { parentThreadId: threadId } : { cwd: scope.cwd, currentAccountOnly: true });
      if (args && children) {
        if (!threads.some((t) => t.id === args)) return say("Not a child of this chat.", "这不是当前对话的子代理。");
        const { thread } = await request<{ thread: { turns?: HistoryTurn[] } }>("thread/read", { threadId: args, includeTurns: true });
        return (thread.turns ?? []).flatMap((turn) => (turn.items ?? []).map(visibleMessage)).filter(Boolean).slice(-5).join("\n\n")
          || say("No visible replies yet.", "暂无可见回复。");
      }
      return numbered(threads.map((t) => `${code(t.agentNickname || t.name || t.id)} · ${code(t.id)} · ${t.status?.type ?? "?"}`)) ||
        say("No threads found.", "暂无会话。");
    }

    case "usage": {
      const info = await request<{ accountId?: string; rateLimits?: unknown; rateLimitResetCredits?: { availableCount: number } }>("account/rateLimits/read")
        .catch(() => null);
      const count = info?.rateLimitResetCredits?.availableCount;
      if (args === "reset" || args === "reset confirm") {
        if (!count) return say("No reset credits available.", "没有可用的重置次数。");
        const idempotencyKey = scope.resetCredit(info?.accountId ?? "", args === "reset confirm");
        if (args === "reset confirm" && !idempotencyKey) return say("Request /usage reset first.", "请先发送 /usage reset。");
        if (!idempotencyKey) return say("This consumes one credit. Type /usage reset confirm to proceed.", "将消耗一次重置额度。确认后输入 /usage reset confirm。");
        const { outcome } = await request<{ outcome: string }>("account/rateLimitResetCredit/consume", { idempotencyKey });
        return say("Rate limit reset", "额度重置结果") + " · " + code(outcome);
      }
      const lines = rateLimitWindows(info?.rateLimits).map((w) =>
        `${w.label} · ${Math.round(w.utilization * 100)}%${w.resetsAt ? " · " + new Date(w.resetsAt).toLocaleString(scope.locale) : ""}`);
      if (count != null) lines.push(say("Reset credits", "可用重置次数") + " · " + count);
      const usage = await request<{
        summary?: { lifetimeTokens: number };
        dailyUsageBuckets?: { startDate: string; tokens: number }[];
      }>("account/usage/read", {}).catch(() => null);
      if (args === "daily" || args === "weekly") {
        const totals = new Map<string, number>();
        for (const day of usage?.dailyUsageBuckets ?? []) {
          const date = new Date(day.startDate);
          if (!Number.isFinite(date.getTime())) continue;
          if (args === "weekly") date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
          const key = date.toISOString().slice(0, 10);
          totals.set(key, (totals.get(key) ?? 0) + day.tokens);
        }
        return [...totals].sort(([a], [b]) => b.localeCompare(a)).map(([k, v]) => `${k} · ${v.toLocaleString()} tokens`).join("\n") ||
          say("Account activity unavailable.", "此账号没有可用的分时数据。");
      }
      if (usage?.summary?.lifetimeTokens != null) lines.push(say("Lifetime tokens", "累计 token") + " · " + usage.summary.lifetimeTokens.toLocaleString());
      const local = scope.status().slice(4, 6).map(([label, value]) => resolveLocalized(label, scope.locale) + " · " + value);
      if (!lines.length) lines.push(say("Account usage unavailable.", "未获取到账号用量。"));
      return [...lines, ...local].join("\n\n");
    }

    case "experimental": {
      const features = await pages<{ name: string; enabled: boolean; stage: string }>("experimentalFeature/list", { threadId });
      if (!args) return numbered(features.map((f) => `${code(f.name)} · ${f.enabled ? "on" : "off"} · ${f.stage}`)) || say("No features.", "没有可用选项。");
      const [, action, key] = /^(enable|disable) ([\w-]+)$/.exec(args) ?? [];
      if (!key || !features.some((f) => f.name === key)) return "`/experimental enable | disable <name>`";
      const { enablement } = await request<{ enablement: Record<string, boolean> }>("experimentalFeature/enablement/set", { enablement: { [key]: action === "enable" } });
      return code(key) + " · " + String(enablement[key]);
    }

    case "debug-config": {
      const { layers } = await request<{ layers?: { name: { type: string }; disabledReason?: string }[] }>("config/read", { cwd: scope.cwd, includeLayers: true });
      // Never print credentials or config values from another layer.
      return numbered((layers ?? []).map((l) => code(l.name.type) + (l.disabledReason ? " · disabled" : ""))) ||
        say("No config layers found.", "没有可显示的配置来源。");
    }

    case "voice": {
      if (args.startsWith("set ")) {
        const voice = args.slice(4).trim();
        const { voices } = await request<{ voices: { voice: string }[] }>("account/voiceSettings/read", {});
        if (!voices.some((v) => v.voice === voice)) return say("Unavailable voice.", "此账号不可用该音色。");
        await request("account/voiceSettings/write", { voice });
        return say("Selected voice", "当前音色") + " · " + code(voice);
      }
      const { voices } = await request<{ voices: Record<string, string[]> }>("thread/realtime/listVoices", {});
      return [say("Audio capture and playback require a voice-capable host.", "语音采集和播放需要宿主支持。"),
        ...["v1", "v2", "v3"].filter((v) => voices[v]?.length).map((v) => v + " · " + voices[v].join(", "))].join("\n\n");
    }

    case "status":
      return scope
        .status()
        .map(([label, value]) => `- ${resolveLocalized(label, scope.locale)}${say(": ", "：")}${value}`)
        .join("\n");

    case "btw":
    case "recap": {
      if (name === "btw" && !args) return "`/btw <question>`";
      const { data } = await request<{ data: { id: string }[] }>("thread/turns/list", {
        threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded",
      });
      if (!data[0]) return say("Nothing to recap yet.", "还没有可回顾的内容。");
      const { text } = await request<{ text: string | null }>("thread/sample", {
        threadId,
        expectedTurnId: data[0].id,
        disableMcp: true,
        prompt: name === "btw" ? args :
          "Recap this conversation for the user, in the language they write in: what they want, what is " +
          "done, what is open or next. A few short lines, nothing else. Call no tools.",
      });
      return text?.trim() || say("Codex gave no recap.", "Codex 没有给出回顾。");
    }

    case "ps":
    case "stop": {
      const data = await pages<{ command: string }>("thread/backgroundTerminals/list", { threadId });
      if (!data.length) return say("No background terminals.", "没有后台终端。");
      if (name === "ps") return numbered(data.map(({ command }) => code(command)));
      await request("thread/backgroundTerminals/clean", { threadId });
      return say(`Stopped ${data.length} background terminal(s).`, `已停掉 ${data.length} 个后台终端。`);
    }

    case "approve":
      return say("The automatic review has turned nothing like that down.", "自动审批没有拦下过这样的操作。");

    case "rename":
      if (!args) return say("`/rename <name>`", "用法：`/rename <名字>`");
      await request("thread/name/set", { threadId, name: args });
      return say(`Renamed to ${args}.`, `已改名为「${args}」。`);

    case "hooks": {
      const listed = await request<{ data: { hooks: Hook[]; warnings: string[]; errors: { message: string }[] }[] }>(
        "hooks/list",
        { cwds: scope.cwd ? [scope.cwd] : [] },
      );
      // Codex knows them by the folder it started on: what was changed since is in the config.
      const { config } = await request<{ config: { hooks?: { state?: Record<string, HookState> } | null } }>(
        "config/read", { includeLayers: false, cwd: scope.cwd });
      const hooks = listed.data.flatMap((folder) => folder.hooks).map((hook): Hook => {
        const kept = config.hooks?.state?.[scope.hookKey(hook.key)];
        const trusted = kept?.trusted_hash !== undefined && kept.trusted_hash === hook.currentHash.split("/")[0];
        return {
          ...hook,
          enabled: kept?.enabled ?? hook.enabled,
          trustStatus: trusted ? "trusted" : hook.trustStatus,
        };
      });
      const picked = pick(["trust", "enable", "disable"], hooks);
      if (picked) {
        const [word, hook] = picked;
        if (hook.isManaged) return say("Your organization manages this one.", "这个由组织统一管理，改不了。");
        const [trusted_hash, trusted_content_hash] = hook.currentHash.split("/");
        const trust = { trusted_hash, ...(trusted_content_hash ? { trusted_content_hash } : {}) };
        const key = JSON.stringify(scope.hookKey(hook.key));
        await write(`hooks.state.${key}`, word === "trust" ? trust : { enabled: word === "enable" });
        return say("Done. New conversations go by it.", "已改好，新对话起生效。");
      }
      if (!hooks.length) return say("No hooks.", "没有钩子。");
      const trust = {
        trusted: "",
        managed: say(" · managed", " · 组织管理"),
        untrusted: say(" · **not trusted, does not run**", " · **未信任，不会运行**"),
        modified: say(" · **changed since you trusted it, does not run**", " · **信任后被改过，不会运行**"),
      };
      const lines = hooks.map((hook) =>
        `${hook.eventName}${hook.matcher ? ` (${hook.matcher})` : ""} · ` +
        `${code(hook.command ?? hook.handlerType)}${hook.pluginId ? ` · ${hook.pluginId.split("@")[0]}` : ""}` +
        `${trust[hook.trustStatus]}${hook.enabled ? "" : say(" · off", " · 已停用")}`);
      const notes = listed.data.flatMap((folder) => [...folder.warnings, ...folder.errors.map((e) => e.message)]);
      return [numbered(lines), ...notes.map((note) => `> ${note}`), "`/hooks trust | enable | disable <number>`"].join("\n\n");
    }

    case "plugins": {
      const cwds = scope.cwd ? [scope.cwd] : [];
      if (args.startsWith("search ")) {
        const results = await pages<{ plugin: Plugin }>("plugin/search", { cwds, searchTerm: args.slice(7).trim() });
        return numbered(results.map(({ plugin }) => code(plugin.id) + (plugin.installed ? " · installed" : ""))) ||
          say("No matching plugins.", "未找到匹配的插件。");
      }
      const listed = await request<{ marketplaces: { name?: string; path?: string; plugins: Plugin[] }[] }>("plugin/list", {
        cwds: scope.cwd ? [scope.cwd] : [],
      });
      const plugins = listed.marketplaces.flatMap((m) => m.plugins).filter((plugin) => plugin.installed);
      const [, verb, id, confirmation] = /^(show|install|uninstall) (\S+)( confirm)?$/.exec(args) ?? [];
      if (id) {
        const matches = listed.marketplaces.flatMap((m) =>
          m.plugins.filter((p) => p.id === id).map((plugin) => ({ plugin, m })));
        if (matches.length !== 1) return say("Use an exact plugin ID from /plugins search.", "请使用 /plugins search 返回的完整插件 ID。");
        const { plugin, m } = matches[0];
        const source = { pluginName: plugin.name ?? id.split("@")[0], ...(m.path ? { marketplacePath: m.path } : { remoteMarketplaceName: m.name }) };
        if (verb === "show") {
          const { plugin: detail } = await request<{ plugin: { description: string; mcpServers: string[]; hooks: unknown[]; skills: unknown[] } }>("plugin/read", source);
          return [code(id), detail.description, `MCP · ${detail.mcpServers.join(", ")} · Hooks ${detail.hooks.length} · Skills ${detail.skills.length}`].join("\n\n");
        }
        if (!confirmation) return say("Confirm with", "确认操作请发送") + " " + code("/plugins " + verb + " " + id + " confirm");
        if (verb === "uninstall") {
          if (!plugin.installed) return say("Not installed.", "尚未安装。");
          await request("plugin/uninstall", { pluginId: plugin.id });
        } else {
          if (plugin.installPolicy !== "AVAILABLE" || plugin.availability === "DISABLED_BY_ADMIN" || plugin.mustShowInstallationInterstitial) {
            return say("Use the CLI marketplace to check install requirements.", "请在 CLI 市场查看安装要求。");
          }
          const result = await request<{ appsNeedingAuth: unknown[] }>("plugin/install", { ...source, installAttemptId: crypto.randomUUID() });
          if (result.appsNeedingAuth?.length) return say("Installed. Sign in to the required apps.", "已安装。请登录关联应用。");
        }
        return say("Done. Start a new chat to use the change.", "已完成。新对话生效。");
      }
      const picked = pick(["enable", "disable"], plugins);
      if (args && !picked && args !== "list") return "`/plugins search <query> | show | install | uninstall <plugin-id>`";
      if (picked) {
        await write(`plugins.${JSON.stringify(picked[1].id)}.enabled`, picked[0] === "enable");
        return say("Done. New conversations go by it.", "已改好，新对话起生效。");
      }
      if (!plugins.length) return say("No Codex plugins are installed.", "没有装 Codex 插件。");
      const lines = plugins.map((plugin) =>
        `**${plugin.interface?.displayName ?? plugin.id.split("@")[0]}**` +
        `${plugin.localVersion ? ` ${plugin.localVersion}` : ""}${plugin.enabled ? "" : say(" · off", " · 已停用")}`);
      return `${numbered(lines)}\n\n\`/plugins enable | disable <number>\``;
    }

    case "memories": {
      if (args === "show") {
        const { summary } = await request<{ summary: string | null }>("thread/memory/read", { threadId });
        return summary || say("No thread memory.", "当前线程没有记忆。");
      }
      if (/^thread (on|off)$/.test(args)) {
        await request("thread/memoryMode/set", { threadId, mode: args.endsWith(" on") ? "enabled" : "disabled" });
        return say("Updated for this thread.", "已更新当前线程的记忆开关。");
      }
      const { config } = await request<{
        config: { memories?: Record<string, unknown> | null; features?: Record<string, unknown> | null };
      }>("config/read", { includeLayers: false, cwd: scope.cwd });
      const enabled = config.features?.memories === true;
      const on = (key: string) => enabled && config.memories?.[key] !== false;
      const [, which = "", to] = /^(use|generate)\s+(on|off)$/.exec(args.toLowerCase()) ?? [];
      if (to) {
        const other = which === "use" ? "generate_memories" : "use_memories";
        const edits = [edit(`memories.${which}_memories`, to === "on")];
        if (to === "on" && !enabled) edits.push(edit(`memories.${other}`, false), edit("features.memories", true));
        await request("config/batchWrite", { edits, reloadUserConfig: true });
        return say("Done. New conversations go by it.", "已改好，新对话起生效。");
      }
      const state = (key: string) => (on(key) ? say("on", "开") : say("off", "关"));
      return [
        `- ${say("Uses memories: ", "使用已有记忆：")}${state("use_memories")}`,
        `- ${say("Makes new ones: ", "生成新记忆：")}${state("generate_memories")}`,
        "",
        "`/memories use on | off` · `/memories generate on | off`",
      ].join("\n");
    }
  }
  return undefined;
}
