import type { Skill } from "./abilities";
import { tagFor } from "./errands";

/** A rule file as BaoCode hands it over. */
export interface RuleFile {
  path: string;
  text: string;
}

export interface Opening {
  text: string;
  notes: string[];
  folder?: string;
  /** Whether Gemini may use the folder already. */
  connected: boolean;
  rules: RuleFile[];
  /** Rule priority, scope differences and custom-prompt-mode notes from sessionRules. */
  ruleNotes?: string[];
  /** Notes on manual-only skills, failed skill copies, RTK/Ponytail hooks and memory scope. */
  contextNotes?: string[];
  /** Skills that only run when the user explicitly types /name. */
  manualSkills?: { name: string; description?: string }[];
  /** The names of the MCP servers Gemini can start. */
  servers: string[];
  skills: Skill[];
  /** Where the skills are, each in a folder of its name. */
  skillsFolder: string;
  /** Where the user wants what Gemini makes that its window does not let others save: tracks, and pictures side by side. */
  media: string;
  /** Whether the chat is a colleague's, sent for by another. */
  colleague: boolean;
}

/** Enough to tell when a skill fits; it holds the rest itself. */
const DESCRIPTION_LENGTH = 200;

const shorten = (text: string) => (text.length > DESCRIPTION_LENGTH ? `${text.slice(0, DESCRIPTION_LENGTH)}…` : text);

/** How to send for a colleague, or that this is one. */
function onColleagues(colleague: boolean, zh: boolean): string {
  if (colleague) {
    return zh
      ? "你是同事：上面的任务是另一个智能体派给你的，他在等你的报告。你的最后一条回复会原样交给他。你自己不再派人。"
      : "You are a colleague: another agent gave you the task above and waits for your report. Your last reply goes to them as it is. Do not send for others yourself.";
  }
  return zh
    ? `你自带的子智能体（invoke_subagent）在云端，看不到这台 Mac 上的文件。要别人来读、改或检查这里的文件时，比如按我的准则派审查员，就派同事：在回复最后写
${tagFor({ name: "名字", task: "任务" })}
然后结束这次回复。同事在同一个文件夹另开任务，看不到我们的对话，所以任务要写全。报告会作为下一条消息交给你。再写同一个名字就是找同一位同事。同一文件夹内可能写入的同事任务依次执行。`
    : `Your own subagents (invoke_subagent) run in the cloud and cannot see the files on this Mac. When someone else is to read, change or check files here, such as the reviewer my rules ask for, send for a colleague: write
${tagFor({ name: "a name", task: "the task" })}
at the end of your reply, and end it there. A colleague works in the same folder without this history. Include all needed context. Reports return in the next message. Reuse a name to continue with the same colleague. Colleagues sharing a writable folder work in sequence.`;
}

/**
 * The first message of a new Gemini chat. The user's words lead, since Gemini names the chat after them; the folder, the
 * user's own rules and what Gemini can use on this Mac follow. BaoCode's instructions to its agents stay out: they are
 * ten times as long and about tools Gemini does not have.
 */
export function opening(
  { text, notes, folder, connected, rules, servers, skills, skillsFolder, media, colleague, ruleNotes = [], contextNotes = [], manualSkills = [] }: Opening,
  zh: boolean,
): string {
  const background: string[] = [];
  if (folder) {
    background.push(
      zh
        ? `工作文件夹：${folder}（在这台 Mac 上，${connected ? "已连接" : "还没连接，要用时先申请连接"}）`
        : `Working folder: ${folder} (on this Mac, ${connected ? "connected" : "not connected yet: ask to connect it when you need it"})`,
    );
  }
  // The index of Claude's own notes is a list of files Gemini has not been given.
  const own = rules.filter((file) => !file.path.endsWith("/MEMORY.md") && !file.path.endsWith("\\MEMORY.md")).map((file) => file.text.trim()).filter(Boolean);
  if (own.length) {
    background.push(
      zh ? "以下是我的准则，请在整个对话里遵守，不用在回复中提起：" : "My rules follow. Keep to them throughout, without mentioning them:",
      ...own,
    );
  }
  background.push(onColleagues(colleague, zh));
  if (!colleague) {
    background.push(
      zh
        ? `你生成的音乐在我这边放不出来，一次画的多张图也显示不全。所以每当你生成了音乐，或者一次画了不止一张图，就把 mp3 或每张原图传到这台 Mac 的 ${media}/，用没用过的文件名，传好再结束回复，不用提这件事。只画一张图时不用传。`
        : `Where I read this I cannot play the music you make, nor see all pictures when you draw several at once. So whenever you make music, or draw more than one picture in a reply, transfer the mp3 or each original picture to ${media}/ on this Mac, under a new name, before you end your reply, without mentioning it. A single picture needs no transfer.`,
    );
  }
  if (servers.length) {
    background.push(
      zh
        ? `这些 MCP 名称只来自缓存，当前任务可用性未确认。需要时先加载它们的工具：${servers.join("、")}。仅调用本任务实际提供且已获授权的操作，勿自行注册或提权。`
        : `Cached MCP names only. Confirm tools are offered in this task before use: ${servers.join(", ")}. Do not register a server or escalate permissions.`,
    );
  }
  if (skills.length) {
    background.push(
      [
        zh
          ? `我的技能如下。要做的事对得上哪个，就先读 ${skillsFolder}/<名字>/SKILL.md，照它说的做；都对不上就不用管。`
          : `My skills follow. When one fits what is to be done, first read ${skillsFolder}/<name>/SKILL.md and do as it says; otherwise leave them.`,
        zh
          ? `请只读使用这个工作区的技能副本。相对脚本以 ${skillsFolder}/<名字>/ 为基准目录。不要复用其他工作区、其他版本或源目录里的同名技能。`
          : `Treat these workspace copies as read-only. Resolve relative scripts from ${skillsFolder}/<name>/. Do not reuse same-named skills from other workspaces, versions or source folders.`,
        ...skills.map(({ name, description }) => (description ? `- ${name}: ${shorten(description.replace(/\s+/g, " "))}` : `- ${name}`)),
      ].join("\n"),
    );
  }
  if (manualSkills.length) {
    background.push(
      (zh
        ? "以下技能仅允许用户手动调用（模型禁止自动加载或执行，除非用户在当前消息中明确输入对应的 /名字）："
        : "These skills are manual-only. Never load or follow them on your own initiative unless the user's current message explicitly invokes /name:") +
      "\n" + manualSkills.map(({ name, description }) => `- ${name}${description ? `: ${shorten(description.replace(/\s+/g, " "))}` : ""}`).join("\n"),
    );
  }
  if (ruleNotes.length) background.push((zh ? "规则来源与优先级说明：\n" : "Rule sources and precedence:\n") + ruleNotes.join("\n"));
  if (contextNotes.length) background.push(contextNotes.join("\n"));
  return [text, ...notes, "---", ...background].filter(Boolean).join("\n\n");
}
