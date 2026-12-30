// The CLI's own commands that need no model: typed here, they are answered as
// its terminal answers them, instead of going to the model as a message.
import { resolveLocalized, type KernelCommand, type LocalizedText } from "@baocode/kernel-sdk";

/** The session a command is typed in. */
export interface CommandScope {
  request<T>(method: string, params?: unknown): Promise<T>;
  threadId: string;
  cwd?: string;
  locale: string;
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
  interface: { displayName?: string | null; shortDescription?: string | null } | null;
}

export const COMMANDS: [name: string, description: LocalizedText, argumentHint?: string][] = [
  ["goal", { en: "Set a goal Codex keeps working toward until it is met", zh: "设个目标，Codex 会一直做到达成" }, "<objective | pause | resume | clear>"],
  ["skill", { en: "List or invoke an available skill", zh: "列出或使用技能" }, "[name] [args]"],
  ["review", { en: "Review uncommitted changes, a branch or a commit", zh: "审查未提交的改动、分支或某次提交" }, "[--base <branch> | --commit <sha> | instructions]"],
  ["compact", { en: "Summarize the conversation", zh: "压缩对话" }],
  ["recap", { en: "Sum up the conversation without shortening it", zh: "回顾一下对话，不压缩" }],
  ["init", { en: "Write an AGENTS.md for this project", zh: "为项目写一份 AGENTS.md" }],
  ["diff", { en: "Ask Codex to summarize the current Git diff", zh: "让 Codex 概括当前的 Git 改动" }],
  ["status", { en: "Show model, permissions, context and conversation", zh: "查看模型、权限、上下文和对话信息" }],
  ["approve", { en: "Allow what the automatic review turned down", zh: "放行自动审批拦下的操作" }, "[number]"],
  ["ps", { en: "List background terminals", zh: "列出后台终端" }],
  ["stop", { en: "Stop all background terminals", zh: "停掉所有后台终端" }],
  ["hooks", { en: "List hooks; trust, enable or disable one", zh: "查看钩子，信任、启用或停用" }, "[trust | enable | disable <number>]"],
  ["plugins", { en: "List Codex plugins; enable or disable one", zh: "查看 Codex 插件，启用或停用" }, "[enable | disable <number>]"],
  ["memories", { en: "Whether Codex uses and makes memories", zh: "Codex 是否使用、生成记忆" }, "[use | generate <on | off>]"],
  ["rename", { en: "Rename the conversation", zh: "给对话改名" }, "<name>"],
  ["new", { en: "Start a new chat", zh: "开始新对话" }],
];
/** Typed as well, but not listed: other names of the same. */
const ALIASES: Record<string, string> = { clear: "new", clean: "stop" };
export const COMMAND_NAMES = new Set([...COMMANDS.map(([name]) => name), ...Object.keys(ALIASES)]);

export const sessionCommands = (locale: string): KernelCommand[] =>
  COMMANDS.map(([name, description, argumentHint]) => ({
    name,
    description: resolveLocalized(description, locale),
    ...(argumentHint ? { argumentHint } : {}),
  }));

/** What the CLI has a command for and the app a place of its own, or only a terminal needs. */
const ELSEWHERE: [names: string, where: LocalizedText][] = [
  ["model fast ultrafast permissions approvals", { en: "Pick it below the message box.", zh: "在输入框下面选。" }],
  ["resume agents archive delete", { en: "Conversations are in the sidebar.", zh: "对话在左边的侧栏里管理。" }],
  ["logout", { en: "Sign out in Plugins → Codex.", zh: "在「插件 → Codex」里退出登录。" }],
  ["side", { en: "It is `/btw` here.", zh: "这里用 `/btw`。" }],
  [
    "theme vim keymap statusline title pets pet tui config raw copy exit quit daemon",
    { en: "Only Codex's terminal has a use for it.", zh: "这是 Codex 终端界面自己的命令，这里用不到。" },
  ],
];

/** The command `text` is, its other name resolved, and what follows it. */
export function parseCommand(text: string): { name: string; args: string } | null {
  const match = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  return { name: ALIASES[name] ?? name, args: (match[2] ?? "").trim() };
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
  /** `<word> <number>`: the word, and the one of `list` meant. */
  const pick = <T>(words: string[], list: T[]): [word: string, item: T] | null => {
    const [word = "", number = ""] = args.toLowerCase().split(/\s+/);
    const item = list[Number(number) - 1];
    return words.includes(word) && item !== undefined ? [word, item] : null;
  };
  const write = (keyPath: string, value: unknown) =>
    request("config/batchWrite", {
      edits: [{ keyPath, value, mergeStrategy: "upsert" }],
      reloadUserConfig: true,
    });

  switch (name) {
    case "status":
      return scope
        .status()
        .map(([label, value]) => `- ${resolveLocalized(label, scope.locale)}${say(": ", "：")}${value}`)
        .join("\n");

    case "recap": {
      const { data } = await request<{ data: { id: string }[] }>("thread/turns/list", {
        threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded",
      });
      if (!data[0]) return say("Nothing to recap yet.", "还没有可回顾的内容。");
      const { text } = await request<{ text: string | null }>("thread/sample", {
        threadId,
        expectedTurnId: data[0].id,
        prompt:
          "Recap this conversation for the user, in the language they write in: what they want, what is " +
          "done, what is open or next. A few short lines, nothing else. Call no tools.",
      });
      return text?.trim() || say("Codex gave no recap.", "Codex 没有给出回顾。");
    }

    case "ps":
    case "stop": {
      const { data } = await request<{ data: { command: string }[] }>("thread/backgroundTerminals/list", { threadId });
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
      const listed = await request<{ marketplaces: { plugins: Plugin[] }[] }>("plugin/list", {
        cwds: scope.cwd ? [scope.cwd] : [],
      });
      const plugins = listed.marketplaces.flatMap((m) => m.plugins).filter((plugin) => plugin.installed);
      const picked = pick(["enable", "disable"], plugins);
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
      const { config } = await request<{
        config: { memories?: Record<string, unknown> | null; features?: Record<string, unknown> | null };
      }>("config/read", { includeLayers: false, cwd: scope.cwd });
      const enabled = config.features?.memories === true;
      const on = (key: string) => enabled && config.memories?.[key] !== false;
      const [, which = "", to] = /^(use|generate)\s+(on|off)$/.exec(args.toLowerCase()) ?? [];
      if (to) {
        const other = which === "use" ? "generate_memories" : "use_memories";
        // Off as a whole until now: the switch for all of it brings back this one alone.
        if (to === "on" && !enabled) {
          await write(`memories.${other}`, false);
          await write("features.memories", true);
        }
        await write(`memories.${which}_memories`, to === "on");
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
