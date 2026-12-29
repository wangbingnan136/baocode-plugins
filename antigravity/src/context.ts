import type { ForeignBrief } from "@baocode/kernel-sdk";
import type { AgyContextPart } from "./context_record.ts";

export interface AgyContextUsageInput {
  used: number;
  size: number;
  /** Where agy compacts the conversation; null while that is not known. */
  limit?: number | null;
  /** What fills the context as agy counted it; without, it is estimated. */
  parts?: readonly AgyContextPart[];
  brief?: Pick<ForeignBrief, "files" | "skills"> | null;
  chain?: readonly Record<string, unknown>[];
  handedOff?: number;
}

export interface AgyContextCategory {
  name: string;
  tokens: number;
  kind: "used" | "free";
}

export interface AgyContextMemoryFile {
  path: string;
  type: string;
  tokens: number;
}

export interface AgyContextSkill {
  name: string;
  tokens: number;
  source: "user";
}

export interface AgyContextToolBreakdown {
  name: string;
  callTokens: number;
  resultTokens: number;
}

export interface AgyContextUsage {
  categories: AgyContextCategory[];
  totalTokens: number;
  maxTokens: number;
  rawMaxTokens: number;
  percentage: number;
  memoryFiles: AgyContextMemoryFile[];
  skills: { skillFrontmatter: AgyContextSkill[] };
  messageBreakdown: {
    userMessageTokens: number;
    assistantMessageTokens: number;
    toolCallTokens: number;
    toolResultTokens: number;
    toolCallsByType: AgyContextToolBreakdown[];
  };
  systemPromptSections: AgyContextPart["items"];
  systemTools: AgyContextPart["items"];
  isAutoCompactEnabled: boolean;
  autoCompactThreshold?: number;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Estimates what fills an Antigravity session's context in Claude Code's
 * `get_context_usage` shape. Antigravity reports only `used` and `size` (via
 * ACP `usage_update`); instructions, skills, and the conversation's `msg_agy_`
 * / `toolu_agy_` turns are estimated with {@link agyTokens}, and the remainder
 * is attributed to Antigravity's own system prompt and tools. When estimates
 * exceed `used` (e.g. after compaction), conversation estimates are scaled down
 * into the remaining room. With `parts` agy's own count takes the place of all
 * but the app's instructions and skills, which it does not tell apart.
 */
export function agyContextUsage({
  used,
  size,
  limit = null,
  parts = [],
  brief,
  chain = [],
  handedOff = 0,
}: AgyContextUsageInput): AgyContextUsage {
  const files: AgyContextMemoryFile[] = (brief?.files ?? []).map((file) => ({
    path: file.path,
    type: file.type,
    tokens: agyTokens(file.text),
  }));
  const skills: AgyContextSkill[] = (brief?.skills ?? []).map((skill) => ({
    name: skill.name,
    tokens: agyTokens(skill.text),
    source: "user",
  }));

  const sumTokens = (items: ReadonlyArray<{ tokens: number }>): number => {
    let total = 0;
    for (const item of items) total += item.tokens;
    return total;
  };

  const memory = Math.min(sumTokens(files), used);
  const skillTokens = Math.min(sumTokens(skills), used - memory);

  let user = handedOff;
  let assistant = 0;
  const calls = new Map<string, number>();
  const results = new Map<string, number>();
  const names = new Map<string, string>();

  let start = 0;
  for (let i = chain.length - 1; i >= 0; i--) {
    const entry = chain[i];
    if (entry && entry.type === "system" && entry.subtype === "compact_boundary") {
      start = i + 1;
      break;
    }
  }

  for (let i = start; i < chain.length; i++) {
    const entry = chain[i];
    if (!entry) continue;
    const message = entry.message;
    if (!isRecord(message)) continue;
    const content = message.content;

    if (entry.type === "assistant" && isOfAgy(message)) {
      const blocks = Array.isArray(content) ? content : [];
      for (const block of blocks) {
        if (!isRecord(block)) continue;
        if (block.type === "text") {
          assistant += agyTokens(String(block.text ?? ""));
        } else if (block.type === "tool_use") {
          const name = String(block.name ?? "Tool");
          names.set(String(block.id), name);
          const inputJson = JSON.stringify(block.input ?? {}) ?? "{}";
          calls.set(
            name,
            (calls.get(name) ?? 0) + agyTokens(name) + agyTokens(inputJson),
          );
        }
      }
    } else if (entry.type === "user") {
      if (typeof content === "string") {
        if (answeredByAgy(chain, i)) user += agyTokens(content);
        continue;
      }
      let prompt = 0;
      const blocks = Array.isArray(content) ? content : [];
      for (const block of blocks) {
        if (!isRecord(block)) continue;
        if (
          block.type === "tool_result" &&
          String(block.tool_use_id).startsWith("toolu_agy_")
        ) {
          const name = names.get(String(block.tool_use_id)) ?? "Tool";
          results.set(
            name,
            (results.get(name) ?? 0) + agyTokens(extractBlockText(block.content)),
          );
        } else if (block.type === "text") {
          prompt += agyTokens(String(block.text ?? ""));
        } else if (block.type === "image") {
          prompt += 1600;
        }
      }
      if (prompt > 0 && answeredByAgy(chain, i)) user += prompt;
    }
  }

  const mapTotal = (tokens: Map<string, number>): number => {
    let total = 0;
    for (const value of tokens.values()) total += value;
    return total;
  };

  const totalCalls = mapTotal(calls);
  const totalResults = mapTotal(results);
  const estimated = user + assistant + totalCalls + totalResults;
  const room = Math.max(used - memory - skillTokens, 0);
  const scale = estimated > room && estimated > 0 ? room / estimated : 1.0;
  const scaled = (tokens: number): number => Math.round(tokens * scale);
  const messages = Math.min(scaled(estimated), room);

  const tools = new Set<string>([...calls.keys(), ...results.keys()]);
  const filled: Record<string, number> = {
    "System prompt": room - messages,
    "Memory files": memory,
    Skills: skillTokens,
    Messages: messages,
  };
  let sections: AgyContextPart["items"] = [];
  let systemTools: AgyContextPart["items"] = [];
  const counted = sumTokens(parts);
  if (counted > 0) {
    // Its count is an estimate as well: brought to what Google counted.
    const real = (tokens: number): number => Math.round((tokens * used) / counted);
    const items = (part?: AgyContextPart) =>
      (part?.items ?? []).map(({ name, tokens }) => ({ name, tokens: real(tokens) }));
    const part = (name: string) => parts.find((p) => p.name === name);
    const appended = memory + skillTokens;
    sections = parts
      .filter((p) => !(p.name in PART_NAMES))
      .flatMap((p) => p.items)
      .map(({ name, tokens }) =>
        name === "acp_system_prompt"
          ? { name: "app_instructions", tokens: real(Math.max(tokens - appended, 0)) }
          : { name, tokens: real(tokens) },
      );
    systemTools = items(part("Tools"));
    for (const [theirs, ours] of Object.entries(PART_NAMES)) {
      const own = ours === "Memory files" ? memory : ours === "Skills" ? skillTokens : 0;
      filled[ours] = real((part(theirs)?.tokens ?? 0) + own);
    }
    for (const item of [...files, ...skills]) item.tokens = real(item.tokens);
    const rules = part("Rules")?.tokens;
    if (rules) files.push({ path: "Antigravity", type: "Rules", tokens: real(rules) });
    const others = Object.entries(filled).filter(([name]) => name !== "System prompt");
    filled["System prompt"] = Math.max(used - others.reduce((sum, [, n]) => sum + n, 0), 0);
  }

  const window = limit ?? size;
  const categories: AgyContextCategory[] = [];
  if (used > 0) {
    for (const [name, tokens] of Object.entries(filled)) {
      if (tokens > 0) categories.push({ name, tokens, kind: "used" });
    }
  }
  if (window > used) {
    categories.push({ name: "Free space", tokens: window - used, kind: "free" });
  }

  return {
    categories,
    totalTokens: used,
    maxTokens: window,
    rawMaxTokens: size,
    percentage: window === 0 ? 0 : Math.round((used * 100) / window),
    memoryFiles: files,
    skills: { skillFrontmatter: skills },
    systemPromptSections: sections,
    systemTools,
    messageBreakdown: {
      userMessageTokens: scaled(user),
      assistantMessageTokens: scaled(assistant),
      toolCallTokens: scaled(totalCalls),
      toolResultTokens: scaled(totalResults),
      toolCallsByType: [...tools].map((name) => ({
        name,
        callTokens: scaled(calls.get(name) ?? 0),
        resultTokens: scaled(results.get(name) ?? 0),
      })),
    },
    isAutoCompactEnabled: limit !== null,
    ...(limit !== null ? { autoCompactThreshold: limit } : {}),
  };
}

/** agy's names of the parts, and the app's; what is not here is its system prompt. */
const PART_NAMES: Readonly<Record<string, string>> = {
  Rules: "Memory files",
  Skills: "Skills",
  Tools: "System tools",
  "Mcp Tools": "MCP tools",
  "Chat Messages": "Messages",
};

/**
 * Estimates Gemini token count: roughly four ASCII characters per token and
 * one token per non-ASCII Unicode scalar value (surrogate pairs count as one).
 */
export function agyTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  const length = text.length;
  for (let i = 0; i < length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) {
      ascii++;
    } else {
      other++;
      if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
      }
    }
  }
  return Math.round(ascii / 4 + other);
}

function isOfAgy(message: Record<string, unknown>): boolean {
  return String(message.id ?? "").startsWith("msg_agy_");
}

function answeredByAgy(
  chain: readonly Record<string, unknown>[],
  index: number,
): boolean {
  for (let i = index + 1; i < chain.length; i++) {
    const entry = chain[i];
    if (entry && entry.type === "assistant" && isRecord(entry.message)) {
      return isOfAgy(entry.message);
    }
  }
  return false;
}

function extractBlockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}
