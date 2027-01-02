// Reference path: talk to agy acp directly, with no conversation plugin in the loop.
import assert from "node:assert/strict";
import { AcpClient } from "@baocode/kernel-acp";
import { AGY_HELLO } from "../../antigravity/src/transport.ts";

export async function nativeAgy(options: {
  binary: string; cwd: string; home: string; env: Record<string, string | undefined>;
  resume?: string; append?: string; allowFixtureTools?: boolean;
}) {
  let text = "";
  let tools = 0;
  const client = new AcpClient({
    command: options.binary, args: ["acp", "--disable-telemetry", "--gemini-dir", options.home],
    cwd: options.cwd, env: {...options.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true"},
    onNotification(method, {update}: any) {
      if (method !== "session/update") return;
      if (update?.sessionUpdate === "agent_message_chunk") text += update.content?.text ?? "";
      if (update?.sessionUpdate === "tool_call") tools++;
    },
    onRequest(method, params: any) {
      if (method === "session/request_permission" && options.allowFixtureTools) {
        const once = params.options?.find((o: any) => o.kind === "allow_once");
        if (once) return { outcome: { outcome: "selected", optionId: once.optionId } };
      }
      return { outcome: { outcome: "cancelled" } };
    },
  });
  try {
    await client.request("initialize", AGY_HELLO);
    const init = await client.request(options.resume ? "session/resume" : "session/new", {
      cwd: options.cwd, mcpServers: [],
      ...(options.resume ? {sessionId:options.resume} :
        options.append ? {_meta:{antigravity:{systemPrompt:{append:options.append}}}} : {}),
    });
    const sessionId = options.resume ?? init.sessionId;
    assert(typeof sessionId === "string" && sessionId);
    const settings = {model:"gemini-4-neon", thought_level:"xhigh"};
    let confirmed: Record<string, string> = {};
    for (const [configId, value] of Object.entries(settings)) {
      const result: any = await client.request("session/set_config_option", {sessionId, configId, value});
      confirmed = Object.fromEntries(result.configOptions.map((o:any) => [o.id, o.currentValue]));
    }
    assert.equal(confirmed.model, settings.model);
    assert.equal(confirmed.thought_level, settings.thought_level);
    return {
      sessionId, pid: client.pid,
      async send(input: string) {
        text = "";
        tools = 0;
        const result = await client.request("session/prompt", {
          sessionId, prompt: [{type:"text", text:input}],
        }, {timeoutMs:180_000});
        assert.equal(result.stopReason, "end_turn");
        return {text, tools, usage:result.usage};
      },
      close: () => client.close(),
    };
  } catch (error) {
    await client.close();
    throw error;
  }
}
