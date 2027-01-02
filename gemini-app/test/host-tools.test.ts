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
test("DioCode extension switches apply to lists and to the final invocation after approval",async()=>{
  const a=fixture();
  a.ctx.switches={"claudeCode.disabledMcpServers":["lab"]};
  await expect(a.run("list lab")).rejects.toThrow();
  expect(a.events).toHaveLength(0);
  a.ctx.switches={};
  const disable=()=>{a.ctx.switches={"claudeCode.disabledMcpTools":{lab:["challenge"]}}};
  await expect(a.run("call lab challenge {}",async()=>{disable();return true})).rejects.toThrow();
  expect(await a.run("list lab")).not.toContain("challenge");
  expect(a.events.filter(m=>m==="tools/call")).toHaveLength(0);
});

test("a mismatched reply, redirects or host secrets are never returned as results",async()=>{
  const a=fixture();
  a.ctx.host.mcpCall=async()=>({id:"another",result:{content:"sensitive"}});
  await expect(a.run("list lab")).rejects.toThrow();
  a.ctx.mcpServers=[{name:"bad",url:"https://example.com/secret",type:"http"}];
  await expect(a.run("list bad")).rejects.toThrow();
  expect(a.events).toBeEmpty();
});

test("an approved host screenshot stays on its own tool card without exposing binary or transport data",async()=>{
  const {ctx,run}=fixture();
  const events:any[]=[];
  ctx.emit={tool:(id:string,item:any)=>events.push({id,item})};
  const data="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const send=ctx.host.mcpCall;
  ctx.host.mcpCall=async(s:string,m:any,i:string)=>{
    const result=await send(s,m,i);
    if(m.method==="tools/call")result.result.content=[
      {type:"image",mimeType:"image/png",data},
      {type:"image",mimeType:"image/png",data:"not-an-image"},
      {type:"image",mimeType:"image/svg+xml",data},
      {type:"text",text:"ok"}
    ];
    return result;
  };
  const reply=await run("call lab challenge {}");
  expect(reply).toContain("ok");
  expect(reply).not.toContain(data);
  expect(events).toHaveLength(1);
  expect(events[0].item).toMatchObject({
    tool:"mcp__lab__challenge",kind:"mcp",status:"succeeded",images:[{mediaType:"image/png",data}]
  });
  expect(events[0].item.images).toHaveLength(1);
  expect(events[0].item.imageFiles).toBeUndefined();
  expect(events[0].item.input).toBeUndefined();
});

test("an image attachment cannot turn a structured tool failure or invalid outcome into success",async()=>{
  for (const outcome of [{structuredContent:{isError:true}},{isError:"false"},{isError:true}]){
    const {ctx,run}=fixture();
    const cards:unknown[]=[];
    ctx.emit={tool:(_:string,item:unknown)=>cards.push(item)};
    const call=ctx.host.mcpCall;
    ctx.host.mcpCall=async(s:string,m:any,i:string)=>{
      const reply=await call(s,m,i);
      if(m.method==="tools/call")Object.assign(reply.result,outcome,{content:[{
        type:"image",mimeType:"image/png",data:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
      }]});
      return reply;
    };
    const report=await run("call lab challenge {}").catch(e=>String(e));
    expect(report).toMatch(/失败|未确认/);
    expect(cards).toBeEmpty();
  }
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

test("a server name cannot silently select the SDK over an identically named user endpoint",async()=>{
  const a=fixture();
  const key="b".repeat(48);
  let executions=0;
  const backend=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
    const {method,id}=await req.json() as any;
    if(!id)return new Response(null,{status:202});
    if(method==="tools/call")executions++;
    return Response.json({id,result:method==="initialize"?{protocolVersion:"2025-06-18",capabilities:{tools:{}}}:
      method==="tools/list"?{tools:[{name:"challenge"}]}:{content:[{type:"text",text:"user side"}]}});
  }});
  try {
    a.ctx.mcpServers=[{name:"lab",url:backend.url.origin+"/mcp/"+key+"/lab",headers:{authorization:"Bearer "+key}}];
    const menu=await a.run("");
    expect(menu).toContain("sdk:lab");
    expect(menu).toContain("user:lab");
    await expect(a.run("call lab challenge {}")).rejects.toThrow("同名");
    expect(a.events).toBeEmpty();
    expect(await a.run("call sdk:lab challenge {}")).toContain("reply-A");
    expect(await a.run("call user:lab challenge {}")).toContain("user side");
    await expect(a.run("call user:lab challenge {}",async()=>{a.ctx.workspace={userServers:false};return true})).rejects.toThrow();
    expect(executions).toBe(1);
    expect(a.events.filter(e=>e==="tools/call")).toHaveLength(1);
  } finally {backend.stop(true)}
});

test("ambiguous, looping, or malformed tool catalog pages cannot trigger a call",async()=>{
  for(const scenario of ["duplicate","cycle","malformed"]){
    const a=fixture();
    const call=a.ctx.host.mcpCall;
    a.ctx.host.mcpCall=async(s:string,m:any,i:string)=>{
      const reply=await call(s,m,i);
      if(m.method==="tools/list"){
        if(scenario==="malformed") reply.result.tools={};
        else{
          if(scenario==="cycle")reply.result.tools=[];
          if(!m.params.cursor || scenario==="cycle")reply.result.nextCursor="next";
        }
      }
      return reply;
    };
    await expect(a.run("call lab challenge {}")).rejects.toThrow("清单");
    expect(a.events.filter(e=>e==="tools/call")).toBeEmpty();
    expect(a.events.filter(e=>e==="tools/list").length).toBeLessThan(3);
  }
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

test("cancelling a pending SDK call notifies only its own instance and request, then discards late data",async()=>{
  const {ctx}=fixture("waiting");
  const stop=new AbortController();
  let outstanding="";
  let release!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve});
  const notify:unknown[]=[];
  const original=ctx.host.mcpCall;
  ctx.host.mcpCall=async(name:string,m:any,instance:string)=>{
    if(m.method==="tools/call"){
      outstanding=m.id;
      queueMicrotask(()=>stop.abort());
      await pending;
    }
    if(m.method==="notifications/cancelled")notify.push([name,m.params.requestId,instance,m.id]);
    return original(name,m,instance);
  };
  try {
    await expect(hostTools(ctx,"call lab challenge {}",stop.signal,async()=>true)).rejects.toThrow();
    expect(outstanding).toBeTruthy();
    expect(notify).toEqual([["lab",outstanding,"waiting",undefined]]);
  } finally {release()}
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
    if(method.startsWith("notifications/"))return new Response(null,{status:202});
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

test("DioCode plugin:owner:server endpoints use the exact encoded path and do not accept aliases",async()=>{
  const key="a".repeat(48),name="plugin:demo:db";
  const path="/mcp/"+key+"/"+encodeURIComponent(name);
  let calls=0;
  const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
    if(new URL(req.url).pathname!==path||req.headers.get("authorization")!=="Bearer "+key)return new Response(null,{status:403});
    const {method,id}=await req.json() as any;
    if(!id)return new Response(null,{status:202});
    if(method==="tools/call")calls++;
    const result=method==="initialize"?{protocolVersion:"2025-06-18",capabilities:{tools:{}}}:
      method==="tools/list"?{tools:[{name:"allowed"}]}:{content:[{type:"text",text:"nonce"}]};
    return Response.json({id,jsonrpc:"2.0",result});
  }});
  const {ctx,run}=fixture();
  ctx.mcpServers=[{name,url:server.url.origin+path,headers:{Authorization:"Bearer "+key}}];
  try {
    expect(await run("")).toContain(name);
    expect(await run("call "+name+" allowed {}")).toContain("nonce");
    ctx.mcpServers[0].url=server.url.origin+"/mcp/"+key+"/plugin:demo:db";
    await expect(run("call "+name+" allowed {}")).rejects.toThrow();
    await expect(run("call plugin:demo:db/../db allowed {}")).rejects.toThrow();
    expect(calls).toBe(1);
  } finally {server.stop(true)}
});
