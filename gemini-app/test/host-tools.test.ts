import {expect,test} from "bun:test";
import {hostTools} from "../src/host-tools";

function fixture(id="A") {
  const events: string[]=[];
  let tools=["challenge"];
  const ctx:any={cwd:"/project-"+id, instanceId:id, sdkServers:["lab"], mcpServers:[],host:{config:{hostTools:true},mcpCall:async(server:string,m:any,who:string)=>{
    expect(who).toBe(id);
    expect(server).toBe("lab");
    events.push(m.method);
    if(m.id===undefined)return null;
    const result=m.method==="initialize"?{protocolVersion:"2025-06-18",capabilities:{tools:{},resources:{}}}:
      m.method==="tools/list"?{tools:tools.map(name=>({name,inputSchema:{type:"object"}}))}:
      m.method==="resources/list"?{resources:[{uri:"test://value",name:"sample"}],nextCursor:"more"}:
      m.method==="resources/read"?{contents:[{text:"read-"+id}]}:
      {content:[{type:"text",text:"reply-"+id}]};
    return {jsonrpc:"2.0",id:m.id,result};
  }}};
  const run=(q:string,approve=async()=>true)=>hostTools(ctx,q,AbortSignal.timeout(3000),approve);
  return {ctx,events,run,remove(){tools=[]}};
}
test("manual MCP discovery, calls and paged resources stay inside their owning session",async()=>{
  const a=fixture(),b=fixture("B");
  expect(await a.run("")).toContain("lab");
  expect(a.events).toHaveLength(0);
  const replies=await Promise.all([a.run("call lab challenge {}"),b.run("call lab challenge {}")]);
  expect(replies[0]).toContain("reply-A");
  expect(replies[1]).toContain("reply-B");
  expect(a.events.filter(k=>k==="tools/call")).toHaveLength(1);
  expect(await a.run("resources lab")).toContain("more");
  expect(await a.run("read lab test://value")).toContain("read-A");
});
test("denied, removed, unknown, disabled and crossed service calls cannot execute",async()=>{
  const a=fixture();
  await expect(a.run("call other challenge {}")).rejects.toThrow();
  await expect(a.run("call lab challenge {}",async()=>false)).rejects.toThrow();
  await expect(a.run("call lab challenge {}",async()=>{a.remove();return true})).rejects.toThrow();
  a.ctx.workspace={tools:[]};
  await expect(a.run("call lab challenge {}")).rejects.toThrow();
  expect(a.events.filter(k=>k==="tools/call")).toBeEmpty();
});
test("a mismatched reply, redirects or host secrets are never returned as results",async()=>{
  const a=fixture();
  a.ctx.host.mcpCall=async()=>({id:"another",result:{content:"sensitive"}});
  await expect(a.run("list lab")).rejects.toThrow();
  a.ctx.mcpServers=[{name:"bad",url:"https://example.com/secret",type:"http"}];
  await expect(a.run("list bad")).rejects.toThrow();
  expect(a.events).toBeEmpty();
});

test("a malformed handshake, an empty list and a disconnected call stay distinct",async()=>{
  const a=fixture();
  a.remove();
  expect(await a.run("list lab")).toContain('"tools": []');
  await expect(a.run("call lab challenge {}")).rejects.toThrow("清单");
  a.ctx.host.mcpCall=async(_:string,m:any)=>({id:m.id,result:{}});
  await expect(a.run("list lab")).rejects.toThrow("握手");
  a.ctx.host.mcpCall=async()=>{throw Error("503")};
  await expect(a.run("list lab")).rejects.toThrow("中断");
  expect(a.events.filter(k=>k==="tools/call")).toHaveLength(0);
});

test("a changed workspace, session, handler or disabled bridge invalidates a pending approval",async()=>{
  for(const change of [
    (ctx:any)=>{ctx.cwd="/elsewhere"},
    (ctx:any)=>{ctx.sessionId="other"},
    (ctx:any)=>{ctx.host.config.hostTools=false},
    (ctx:any)=>{ctx.host.mcpCall=ctx.host.mcpCall.bind(ctx.host)},
  ]) {
    const a=fixture();
    a.ctx.host.config={hostTools:true};
    await expect(a.run("call lab challenge {}",async()=>{change(a.ctx);return true})).rejects.toThrow();
    expect(a.events).toBeEmpty();
  }
});

test("loopback nonce probe across two projects and two same-project tasks, revocation and late responses",async()=>{
  const secrets=Array.from({length:4},()=>crypto.randomUUID().replaceAll("-","")+crypto.randomUUID().replaceAll("-","").slice(0,16));
  const values=secrets.map(()=>crypto.randomUUID());
  const calls=secrets.map(()=>0);
  const abort=new AbortController();
  const service=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
    const key=new URL(req.url).pathname.split("/")[2]!;
    const at=secrets.indexOf(key);
    if(at<0 || req.headers.get("authorization")!=="Bearer "+key)return new Response(null,{status:403});
    const {method,id}=await req.json() as any;
    if(method==="notifications/initialized")return new Response(null,{status:202});
    if(method==="tools/call") {
      calls[at]!++;
      if(calls[at]===2)abort.abort();
    }
    const result=method==="initialize"?{protocolVersion:"2025-06-18",capabilities:{tools:{}}}:
      method==="tools/list"?{tools:[{name:"challenge",inputSchema:{type:"object"}}]}:
      {content:[{type:"text",text:values[at]}]};
    return Response.json({jsonrpc:"2.0",id,result});
  }});
  const contexts=secrets.map((key,i)=>({cwd:"/p"+Math.min(i,2),instanceId:crypto.randomUUID(),host:{config:{hostTools:true}},
    mcpServers:[{name:"nonce",url:service.url.origin+"/mcp/"+key+"/nonce",headers:{authorization:"Bearer "+key}}]} as any));
  const run=(c:any,approve=async()=>true,signal=AbortSignal.timeout(3000))=>hostTools(c,"call nonce challenge {}",signal,approve);
  try{
    const replies=await Promise.all(contexts.map(c=>run(c)));
    replies.forEach((text,i)=>{
      expect(text).toContain(values[i]!);
      for(const key of secrets)expect(text).not.toContain(key);
    });
    await expect(run(contexts[0],async()=>{
      Object.assign(contexts[0].mcpServers[0],contexts[1].mcpServers[0]);return true;
    })).rejects.toThrow();
    await expect(run(contexts[2],async()=>{contexts[2].mcpServers=[];return true})).rejects.toThrow();
    await expect(run(contexts[3],async()=>true,abort.signal)).rejects.toThrow();
    expect(calls).toEqual([1,1,1,2]);
  } finally {service.stop(true)}
});
