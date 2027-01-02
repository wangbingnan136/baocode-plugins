import {expect, test} from "bun:test";
import {mkdtempSync, writeFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {NativeMcp} from "../src/native-mcp";

test("name-only matches, stale and empty caches never establish an App connection", () => {
  const dir = mkdtempSync(join(tmpdir(),"mcp-"));
  try {
    const cfg = join(dir,"cfg"), cache = join(dir,"cache");
    const name = "demo";
    const id = createHash("sha256").update(name).digest("hex");
    const ctx:any = {mcpServers:[{name, url:"http://127.0.0.1:1", headers:{Authorization:"private-value"}}]};
    const m = new NativeMcp(ctx,cfg,cache);
    const set=(t:number, ops:unknown[])=>writeFileSync(cache,JSON.stringify({servers:{[id]:{cachedAtUnixSeconds:t,runtimeFingerprint:"x",operations:ops}}}));
    writeFileSync(cfg,JSON.stringify({mcpServers:{demo:{command:"absent"}}}));
    set(1,[]);
    expect(m.forHost("0.13.0+61")).toEqual([]);
    expect(m.forHost("unknown")).toEqual([]);
    expect(m.forHost("0.14.0+62")).toEqual(m.servers());
    expect(m.servers()).toEqual([{name,scope:"native",status:"pending",tools:[]}]);
    expect(m.describe()).toContain("未确认");
    expect(m.describe()).not.toContain("private-value");
    set(Date.now()/1000,[{name:"read"},{name:"read"}]);
    expect(m.servers()[0]).toMatchObject({status:"pending",tools:["read"]});
    m.observe([{source:"custom_local_mcp__demo",tool:"read",id:"x",title:"private-value"}]);
    expect(m.describe()).toContain("结果未确认");
    expect(m.describe()).not.toContain("private-value");
    expect(m.servers()[0]!.status).toBe("pending");
    ctx.switches={"claudeCode.disabledMcpTools":{demo:["read"]}};
    expect(m.servers()[0]?.tools).toEqual([]);
    expect(m.describe()).not.toContain("本轮调用");
    ctx.switches={"claudeCode.disabledMcpServers":["demo"]};
    expect(m.servers()).toEqual([]);
    ctx.switches={};
    writeFileSync(cfg,JSON.stringify({mcpServers:{demo:{command:"changed"}}}));
    expect(m.describe()).not.toContain("本轮调用");
    ctx.workspace={userServers:false};
    expect(m.servers()).toEqual([]);
    expect(m.describe()).not.toContain("demo");
    ctx.workspace={};
    writeFileSync(cfg,'{"mcpServers":{"demo":{"disabled":true}}}');
    expect(m.servers()).toEqual([]);
    writeFileSync(cfg,'{');
    expect(m.servers()).toEqual([]);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
