import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { KernelSessionContext, McpServer } from "@baocode/kernel-sdk";
import type { Step } from "./reply";

type Scope = Pick<KernelSessionContext, "workspace" | "mcpServers" | "switches">;

export function enabled(ctx: Pick<Scope, "switches">, name: string, tool?: string) {
  const disabled = ctx.switches?.["claudeCode.disabledMcpServers"];
  if (Array.isArray(disabled) && disabled.includes(name)) return false;
  const tools = ctx.switches?.["claudeCode.disabledMcpTools"];
  if (!tool || !tools || typeof tools !== "object") return true;
  const denied = (tools as Record<string,unknown>)[name];
  return !Array.isArray(denied) || !denied.includes(tool);
}
type Entry = { key: string; name: string; tools: string[]; stale: boolean };
const configFile = join(homedir(), ".gemini/config/mcp_config.json");
const cacheFile = join(homedir(), "Library/Application Support/com.google.GeminiMacOS/Data/file-backed-mcp-operations-cache.json");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const valid = (name: unknown): name is string => typeof name === "string" && /^[\w.-]{1,128}$/.test(name);

function candidates(names: string[], config: string, cache: string): Entry[] {
  if (!names.length) return [];
  try {
    const { mcpServers } = JSON.parse(readFileSync(config,"utf8"));
    const { servers } = JSON.parse(readFileSync(cache,"utf8"));
    return [...new Set(names)].flatMap(name => {
      if (!valid(name) || !Object.hasOwn(mcpServers, name)) return [];
      const server = mcpServers[name], item = servers[hash(name)];
      if (!server || server.disabled || !item || typeof item !== "object" || Array.isArray(item)) return [];
      const age = Date.now()/1000 - item.cachedAtUnixSeconds;
      const stale = !Number.isFinite(age) || age < -60 || age > 86400 || !item.runtimeFingerprint;
      const ops: string[] = Array.isArray(item.operations)
        ? item.operations.map((op: any) => op?.name).filter(valid) : [];
      const tools = stale ? [] : [...new Set(ops)];
      return [{ name, tools, stale, key: hash(JSON.stringify([server,item.runtimeFingerprint,tools])) }];
    });
  } catch { return []; }
}

/** Names from a cache are discovery hints, never a connection or an authorization. */
export function sharedServers(on: string[], servers = configFile, tools = cacheFile): string[] {
  return candidates(on,servers,tools).map(e => e.name);
}

export class NativeMcp {
  private readonly seen = new Map<string, Set<string>>();
  private snapshot: Entry[] = [];
  constructor(private ctx: Scope, private config = configFile, private cache = cacheFile) {}

  private entries() {
    const names = this.ctx.workspace?.userServers === false ? [] : this.ctx.mcpServers?.map(s=>s.name) ?? [];
    this.snapshot = candidates(names.filter(name=>enabled(this.ctx,name)),this.config,this.cache).map(entry=>{
      const tools = entry.tools.filter(tool=>enabled(this.ctx,entry.name,tool));
      return {...entry, tools, key:hash(JSON.stringify([entry.key,tools]))};
    });
    for (const key of this.seen.keys()) if (!this.snapshot.some(e=>e.key===key)) this.seen.delete(key);
    return this.snapshot;
  }

  // Older hosts merge native and host servers with the same name.
  forHost(version: string): McpServer[] {
    const match = /^(\d+)\.(\d+)\./.exec(version);
    return match && (+match[1]! > 0 || +match[2]! >= 14) ? this.servers() : [];
  }

  servers(): McpServer[] {
    return this.entries().map(({name,tools})=>({name,scope:"native",status:"pending",tools}));
  }

  begin() {
    this.seen.clear();
    this.entries();
  }

  observe(steps: Step[]) {
    for (const step of steps) {
      const entry = this.snapshot.find(e => step.source === "custom_local_mcp__"+e.name && e.tools.includes(step.tool));
      if (!entry) continue;
      const tools = this.seen.get(entry.key) ?? new Set<string>();
      this.seen.set(entry.key,tools.add(step.tool));
    }
  }

  describe() {
    const rows = this.entries().map(({name,key,tools,stale})=>{
      const used = this.seen.get(key);
      const note = used?.size ? "本轮调用 "+[...used].join("、")+"，结果未确认" :
        (stale ? "缓存过期或不完整" : tools.length ? "仅有缓存" : "缓存没有工具")+"，本轮未确认";
      return name+" · "+note+(tools.length ? "\n  "+tools.join("、") : "");
    });
    return ["Gemini App 原生工具 · 宿主的连接另计",...rows.length ? rows : ["没有当前工作区允许且能匹配的 App 缓存。"]].join("\n");
  }
}

export function sessionServers(ctx: Scope) {
  return new NativeMcp(ctx).servers().filter(e=>e.tools?.length).map(e=>e.name);
}
