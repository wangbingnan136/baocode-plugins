import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KernelHostContext } from "@baocode/kernel-sdk";

const repo = "https://github.com/INK-Q/agy-fast";
const version = "0.4.1";
const commit = "801003b732c1017b6cfc9020ff28dec38fad2426";
const assets = {
  "dist/mcp-server.mjs": "4a51390a884f2f9fd9e676f34e35c5d112015d277d5a9058a21d593f2bd2baa9",
  LICENSE: "aa90776067e37068a2f9ad3c88e626ea0143c7dc07e3ddf1fa793c3811970cc0",
};
const digest = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

export function fastEnabled(host: KernelHostContext) {
  return (host.config?.addons as Record<string,unknown> | undefined)?.["gemini-fast"] === repo;
}

function verified(path: string) {
  try {
    return Object.entries(assets).every(([name,sha])=>{
      const file=join(path,name);
      const stat=lstatSync(file);
      return stat.isFile() && stat.size<=2_000_000 && stat.nlink===1 && digest(readFileSync(file))===sha;
    });
  } catch {return false}
}

/** Only the reviewed standalone MCP entry point is executed. Never import the upstream hooks. */
export async function fastServer(host: KernelHostContext, signal: AbortSignal) {
  if (!fastEnabled(host)) throw Error("Gemini 专用 agy-fast 未启用。");
  const base=join(host.pluginDataDir, "fast");
  mkdirSync(base,{recursive:true,mode:0o700});
  const root=lstatSync(base);
  if (!root.isDirectory() || root.uid!==process.getuid!() || (root.mode&0o077)) throw Error("不安全的安装目录。");
  const path=join(base,version);
  if (!verified(path)) {
    const stage=mkdtempSync(join(base,"install-"));
    try {
      mkdirSync(join(stage,"dist"));
      for (const [name,sha] of Object.entries(assets)) {
        const r=await fetch("https://raw.githubusercontent.com/INK-Q/agy-fast/"+commit+"/"+name,
          {redirect:"error", signal:AbortSignal.any([signal,AbortSignal.timeout(45_000)])});
        if(!r.ok) throw Error("下载 agy-fast 失败，HTTP "+r.status);
        const bytes=new Uint8Array(await r.arrayBuffer());
        if (digest(bytes)!==sha) throw Error("agy-fast 校验失败，已保留旧版。");
        writeFileSync(join(stage,name),bytes,{flag:"wx",mode:0o600});
      }
      signal.throwIfAborted();
      try {renameSync(stage,path)} catch (error) {if(!verified(path)) throw error}
    } finally {rmSync(stage,{recursive:true,force:true})}
  }
  if (!fastEnabled(host) || !verified(path) || !lstatSync(path).isDirectory() || !lstatSync(join(path,"dist")).isDirectory())
    throw Error("agy-fast 安装未能核验。");
  const record=join(base,"installed.json");
  const metadata=JSON.stringify({version,commit});
  const current=lstatSync(record,{throwIfNoEntry:false});
  if (!current?.isFile() || current.size!==metadata.length || readFileSync(record,"utf8")!==metadata) {
    const tmp=record+"."+crypto.randomUUID();
    try {
      writeFileSync(tmp,metadata,{flag:"wx",mode:0o600});
      renameSync(tmp,record);
    } finally {rmSync(tmp,{force:true})}
  }
  return join(path,"dist/mcp-server.mjs");
}
