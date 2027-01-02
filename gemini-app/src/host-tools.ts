import type { ImageAttachment, KernelSessionContext } from "@baocode/kernel-sdk";
import { enabled } from "./native-mcp";

type Approve = (title: string, detail: string, signal: AbortSignal) => Promise<boolean>;
const namePattern = /^[\w.-]{1,128}$/;
const methods = {list:"tools/list",call:"tools/call",resources:"resources/list",read:"resources/read"} as const;
const help = "/host-tools list 服务 [游标]\n/host-tools call 服务 工具 JSON对象\n/host-tools resources 服务 [游标]\n/host-tools read 服务 URI";

function visible(ctx: KernelSessionContext) {
  if (ctx.host.config?.hostTools !== true || ctx.hostInfo?.isRemote || Array.isArray(ctx.workspace?.tools) ||
      ctx.permissionMode === "plan" || ctx.settings?.mode === "plan") throw Error("当前工作区不允许手动执行工具。");
  return new Set([...(ctx.sdkServers ?? []),
    ...ctx.workspace?.userServers === false ? [] : (ctx.mcpServers ?? []).map(s=>s.name)
  ].filter(n=>enabled(ctx,n) && (namePattern.test(n) || (n.length<=256 && /^plugin:[\w.-]+:[\w.-]+$/.test(n)))));
}

function target(ctx: KernelSessionContext, name: string, source?:string) {
  if (!ctx.instanceId || !visible(ctx).has(name)) throw Error("当前会话未提供该服务。");
  const sdk=ctx.sdkServers?.includes(name);
  const servers = ctx.workspace?.userServers===false ? [] : (ctx.mcpServers??[]).filter(s=>s.name===name);
  if (!source && sdk && servers.length) throw Error(`存在同名服务，请明确选择 sdk:${name} 或 user:${name}。`);
  if (source==="sdk" && !sdk) throw Error("当前会话未提供该宿主服务。");
  if (sdk && source!=="user") return undefined;
  if (servers.length!==1) throw Error("服务归属不唯一。");
  const endpoint = servers[0]!;
  const address = new URL(endpoint.url);
  const key = address.pathname.split("/")[2];
  if (address.protocol!=="http:" || address.hostname!=="127.0.0.1" || !address.port ||
      address.search || address.hash || address.username || address.password ||
      !key || !/^[a-f0-9]{48}$/.test(key) || endpoint.url!=="http://127.0.0.1:"+address.port+"/mcp/"+key+"/"+encodeURIComponent(name) ||
      new Headers(endpoint.headers).get("authorization")!=="Bearer "+key) throw Error("不是本机会话提供的 MCP 端点。");
  return endpoint;
}

function output(value: unknown) {
  const text = JSON.stringify(value, (key, v) => /^(?:authorization|token|access_token|refresh_token|api[-_]?key|password|cookie|secret|blob|data)$/i.test(key) ? "[已隐藏]" : v, 2);
  const cleaned = text.replace(/Bearer\s+[^"\s]+/gi, "Bearer [已隐藏]").replace(/\/mcp\/[\da-f]{48}\//gi, "/mcp/[已隐藏]/");
  return cleaned.length > 32_000 ? cleaned.slice(0,32_000)+"\n… 输出已截断" : cleaned;
}

// Only inline raster attachments. A path or URL in an MCP result never authorizes another read.
function screenshots(entries: unknown[]): ImageAttachment[] {
  const images: ImageAttachment[] = [];
  let remaining = 8 * 1024 * 1024;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const {type, data, mimeType} = entry as Record<string,unknown>;
    if (type !== "image" || typeof data !== "string" || data.length > remaining || data.length < 16 ||
        typeof mimeType !== "string" || !/^image\/(?:png|jpeg|webp|gif)$/.test(mimeType)) continue;
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data) continue;
    const detected = bytes.subarray(0,8).toString("hex") === "89504e470d0a1a0a" ? "image/png"
      : bytes.subarray(0,3).toString("hex") === "ffd8ff" ? "image/jpeg"
      : /^GIF8[79]a/.test(bytes.toString("latin1",0,6)) ? "image/gif"
      : bytes.toString("latin1",0,4) === "RIFF" && bytes.toString("latin1",8,12) === "WEBP" ? "image/webp" : "";
    if (detected !== mimeType) continue;
    images.push({data,mediaType:mimeType});
    remaining -= data.length;
    if (images.length === 4) break;
  }
  return images;
}

/** Only a user-confirmed local turn can use a host capability. The App never receives a transport address. */
export async function hostTools(ctx: KernelSessionContext, input: string, signal: AbortSignal, approve: Approve) {
  const names = visible(ctx);
  if (!input.trim()) {
    const labels=[...names].flatMap(name=>ctx.sdkServers?.includes(name) &&
      ctx.workspace?.userServers!==false && ctx.mcpServers?.some(s=>s.name===name)
      ? ["sdk:"+name,"user:"+name] : [name]);
    return "DioCode 提供的服务（需单次确认）\n"+(labels.join("、") || "无")+"\n"+help;
  }
  const parsed = /^(list|call|resources|read)\s+(\S+)(?:\s+([\s\S]+))?$/.exec(input.trim());
  if (!parsed) throw Error(help);
  const [,verb,label,rest=""] = parsed as unknown as [string,keyof typeof methods,string,string?];
  const source=/^(sdk|user):/.exec(label)?.[1];
  const name=source ? label.slice(source.length+1) : label;
  const endpoint = target(ctx,name,source);
  const { instanceId: instance, sessionId, cwd, accountId } = ctx;
  const address = endpoint?.url;
  const call = ctx.host.mcpCall;
  const params: Record<string,unknown> = {};
  const check = () => {
    if (verb==="call" && !enabled(ctx,name,String(params.name))) throw Error("该工具已停用。");
    if (instance !== ctx.instanceId || cwd !== ctx.cwd || sessionId !== ctx.sessionId || accountId !== ctx.accountId ||
        target(ctx,name,source)!==endpoint || endpoint?.url !== address || ctx.host.mcpCall !== call)
      throw Error("工具授权已变更，请刷新。");
  };
  if (verb==="call") {
    const parts = /^(\S+)(?:\s+([\s\S]+))?$/.exec(rest);
    if (!parts || !namePattern.test(parts[1]!)) throw Error(help);
    if (rest.length>8192) throw Error("参数超过 8192 字符。");
    const data = JSON.parse(parts[2] || "{}");
    if (!data || typeof data!=="object" || Array.isArray(data)) throw Error("需要 JSON 参数对象。");
    params.name=parts[1]; params.arguments=data;
  } else if (verb==="read") {
    if (!rest || /[\s\0]/.test(rest)) throw Error(help);
    params.uri=rest;
  } else if (rest) params.cursor=rest;
  signal.throwIfAborted();
  check();
  const detail=JSON.stringify({project:ctx.cwd,server:name,source:endpoint?"user":"sdk",method:methods[verb],params},null,2);
  if (detail.length > 12_000 || /[\u202a-\u202e\u2066-\u2069]/.test(detail)) throw Error("参数超长或含不可见方向字符。");
  if (!(await approve("仅此次在 DioCode 中执行",detail,signal))) throw Error("操作未批准，未执行。");
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(90_000)]);
  async function rpc(method: string, params: Record<string,unknown>={}, notify=false) {
    check();
    deadline.throwIfAborted();
    const id = crypto.randomUUID();
    const request={jsonrpc:"2.0",method,params,...notify?{}:{id}};
    const send = async (message:Record<string,unknown>, cancel=false) => {
      if (!endpoint) return ctx.host.mcpCall(name,message,instance);
      const response=await fetch(endpoint.url,{method:"POST",redirect:"error",signal:cancel?AbortSignal.timeout(1500):deadline,
        headers:{Authorization:new Headers(endpoint.headers).get("authorization")!, "Content-Type":"application/json"},
        body:JSON.stringify(message)});
      if (!response.ok) throw Error("MCP HTTP "+response.status);
      if (notify || cancel) return null;
      return await response.json() as Record<string,unknown>;
    };
    let abort!: () => void;
    const stopped=new Promise<never>((_,reject)=>{
      abort=()=>{
        reject(Error("MCP 超时或取消，结果未确认，未自动重试。"));
        if (notify || method==="initialize") return;
        try {
          check();
          void send({jsonrpc:"2.0",method:"notifications/cancelled",params:{requestId:id}},true).catch(()=>{});
        } catch { /* A revoked endpoint must receive nothing further. */ }
      };
      deadline.addEventListener("abort",abort,{once:true});
    });
    try {
      const response=await Promise.race([send(request).catch(()=>{throw Error("MCP 连接中断，结果未确认，未自动重试。")}),stopped]);
      deadline.throwIfAborted();
      check();
      if (notify) return {};
      if (!response || response.id!==id || response.error || !response.result || typeof response.result!=="object")
        throw Error("MCP 请求被拒绝或响应无法核验。");
      return response.result as Record<string,unknown>;
    } finally {deadline.removeEventListener("abort",abort)}
  }
  const hello = await rpc("initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"DioCode",version:"1"}});
  if (typeof hello.protocolVersion!=="string" || !hello.capabilities || typeof hello.capabilities!=="object")
    throw Error("未能核验 MCP 握手，未执行工具。");
  await rpc("notifications/initialized",{},true);
  if (verb==="call") {
    let cursor: string|undefined;
    const seen = new Set<string>();
    let matches=0;
    do {
      const page=await rpc("tools/list",cursor?{cursor}:{});
      if (!Array.isArray(page.tools)) throw Error("工具清单格式无效，未执行。");
      matches += page.tools.filter(t=>t?.name===params.name).length;
      if (matches>1) throw Error("工具清单存在重名操作，未执行。");
      if (page.nextCursor==null || page.nextCursor==="") break;
      if (typeof page.nextCursor!=="string" || seen.has(page.nextCursor) || seen.size>=31) {
        throw Error("工具清单分页不完整或重复，未执行。");
      }
      cursor=page.nextCursor;
      seen.add(cursor);
    } while(cursor);
    if (matches!==1) throw Error("本次工具清单中没有该操作，未执行。");
  }
  const result=await rpc(methods[verb],params);
  if (verb==="list" && Array.isArray(result.tools)) {
    result.tools=result.tools.filter(t=>typeof t?.name==="string" && enabled(ctx,name,t.name));
  }
  const inner = (result.structuredContent as {isError?:unknown}|undefined)?.isError;
  if (result.isError===true || inner===true) return "工具报告失败，未自动重试。\n"+output(result.content ?? []);
  if ([result.isError,inner].some(flag=>flag!==undefined && typeof flag!=="boolean")) {
    throw Error("工具返回的状态格式无效，结果未确认。");
  }
  const entries = result[{list:"tools",call:"content",read:"contents",resources:"resources"}[verb]];
  if (!Array.isArray(entries)) throw Error("工具结果格式不完整，结果未确认。");
  if (verb==="call") {
    const images=screenshots(entries);
    if (images.length) {
      const callId=crypto.randomUUID();
      ctx.emit.tool(callId,{
        kind:"mcp", tool:"mcp__"+label+"__"+params.name, callId,
        target:String(params.name),status:"succeeded",images,
        output:"已收到 "+images.length+" 张图片。",
      });
    }
  }
  return "DioCode · "+label+" · "+methods[verb]+"\n"+output(result);
}
