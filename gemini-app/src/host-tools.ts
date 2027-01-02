import type { KernelSessionContext } from "@baocode/kernel-sdk";

type Approve = (title: string, detail: string, signal: AbortSignal) => Promise<boolean>;
const namePattern = /^[\w.-]{1,128}$/;
const methods = {list:"tools/list",call:"tools/call",resources:"resources/list",read:"resources/read"} as const;
const help = "/host-tools list 服务 [游标]\n/host-tools call 服务 工具 JSON对象\n/host-tools resources 服务 [游标]\n/host-tools read 服务 URI";

function visible(ctx: KernelSessionContext) {
  if (ctx.host.config?.hostTools !== true || ctx.hostInfo?.isRemote || Array.isArray(ctx.workspace?.tools) ||
      ctx.permissionMode === "plan" || ctx.settings?.mode === "plan") throw Error("当前工作区不允许手动执行工具。");
  return new Set([...(ctx.sdkServers ?? []),
    ...ctx.workspace?.userServers === false ? [] : (ctx.mcpServers ?? []).map(s=>s.name)
  ].filter(n=>namePattern.test(n)));
}

function target(ctx: KernelSessionContext, name: string) {
  if (!ctx.instanceId || !visible(ctx).has(name)) throw Error("当前会话未提供该服务。");
  if (ctx.sdkServers?.includes(name)) return undefined;
  const servers = ctx.mcpServers.filter(s=>s.name===name);
  if (servers.length!==1) throw Error("服务归属不唯一。");
  const endpoint = servers[0]!;
  const address = new URL(endpoint.url);
  const key = address.pathname.split("/")[2];
  if (address.protocol!=="http:" || address.hostname!=="127.0.0.1" || !address.port ||
      address.search || address.hash || address.username || address.password ||
      !key || !/^[a-f0-9]{48}$/.test(key) || address.pathname!=="/mcp/"+key+"/"+encodeURIComponent(name) ||
      new Headers(endpoint.headers).get("authorization")!=="Bearer "+key) throw Error("不是本机会话提供的 MCP 端点。");
  return endpoint;
}

function output(value: unknown) {
  const text = JSON.stringify(value, (key, v) => /^(?:authorization|token|access_token|refresh_token|api[-_]?key|password|cookie|secret|blob|data)$/i.test(key) ? "[已隐藏]" : v, 2);
  const cleaned = text.replace(/Bearer\s+[^"\s]+/gi, "Bearer [已隐藏]").replace(/\/mcp\/[\da-f]{48}\//gi, "/mcp/[已隐藏]/");
  return cleaned.length > 32_000 ? cleaned.slice(0,32_000)+"\n… 输出已截断" : cleaned;
}

/** Only a user-confirmed local turn can use a host capability. The App never receives a transport address. */
export async function hostTools(ctx: KernelSessionContext, input: string, signal: AbortSignal, approve: Approve) {
  const names = visible(ctx);
  if (!input.trim()) return "DioCode 提供的服务（需单次确认）\n"+([...names].join("、") || "无")+"\n"+help;
  const parsed = /^(list|call|resources|read)\s+(\S+)(?:\s+([\s\S]+))?$/.exec(input.trim());
  if (!parsed) throw Error(help);
  const [,verb,name,rest=""] = parsed as unknown as [string,keyof typeof methods,string,string?];
  const endpoint = target(ctx,name);
  const { instanceId: instance, sessionId, cwd, accountId } = ctx;
  const address = endpoint?.url;
  const call = ctx.host.mcpCall;
  const check = () => {
    signal.throwIfAborted();
    if (instance !== ctx.instanceId || cwd !== ctx.cwd || sessionId !== ctx.sessionId || accountId !== ctx.accountId ||
        target(ctx,name)!==endpoint || endpoint?.url !== address || ctx.host.mcpCall !== call)
      throw Error("工具授权已变更，请刷新。");
  };
  const params: Record<string,unknown> = {};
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
  const detail=JSON.stringify({project:ctx.cwd,server:name,method:methods[verb],params},null,2);
  if (detail.length > 12_000 || /[\u202a-\u202e\u2066-\u2069]/.test(detail)) throw Error("参数超长或含不可见方向字符。");
  if (!(await approve("仅此次在 DioCode 中执行",detail,signal))) throw Error("操作未批准，未执行。");
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(90_000)]);
  async function rpc(method: string, params: Record<string,unknown>={}, notify=false) {
    check();
    deadline.throwIfAborted();
    const id = crypto.randomUUID();
    const request={jsonrpc:"2.0",method,params,...notify?{}:{id}};
    const send = async () => {
      if (!endpoint) return ctx.host.mcpCall(name,request,instance);
      const response=await fetch(endpoint.url,{method:"POST",redirect:"error",signal:deadline,
        headers:{Authorization:new Headers(endpoint.headers).get("authorization")!, "Content-Type":"application/json"},
        body:JSON.stringify(request)});
      if (!response.ok) throw Error("MCP HTTP "+response.status);
      if (notify) return null;
      return await response.json() as Record<string,unknown>;
    };
    let abort!: () => void;
    const stopped=new Promise<never>((_,reject)=>{
      abort=()=>reject(Error("MCP 超时或取消，结果未确认，未自动重试。"));
      deadline.addEventListener("abort",abort,{once:true});
    });
    try {
      const response=await Promise.race([send().catch(()=>{throw Error("MCP 连接中断，结果未确认，未自动重试。")}),stopped]);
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
    let cursor: unknown;
    for (let i=0;i<32;i++) {
      const page=await rpc("tools/list",cursor?{cursor}:{});
      if (Array.isArray(page.tools) && page.tools.some(t=>t?.name===params.name)) break;
      cursor=page.nextCursor;
      if (typeof cursor!=="string" || !cursor || i===31) throw Error("本次工具清单中没有该操作，未执行。");
    }
  }
  const result=await rpc(methods[verb],params);
  if (result.isError===true) return "工具报告失败，未自动重试。\n"+output(result.content ?? []);
  const entries = result[{list:"tools",call:"content",read:"contents",resources:"resources"}[verb]];
  if (!Array.isArray(entries)) throw Error("工具结果格式不完整，结果未确认。");
  return "DioCode · "+name+" · "+methods[verb]+"\n"+output(result);
}
