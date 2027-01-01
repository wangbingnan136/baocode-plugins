#!/usr/bin/env bun
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { GeminiError } from "./app";
import { type Binding, Dialog, openLiveStore } from "./dialog";
import { type Draft, independentReview, reviewHeading, reviewRequest, reviewSkipped, reviewUsage } from "./review";
import { type Client, type Coding, codeTurn, codingOptions, instructionsPrefix, modes, visibleHistory } from "./coding";
import { MODELS } from "./conversation";
import { compact, contextDepth, estimate, handoffNotice, noHistory, noteFrom, options, type Session, threshold } from "./handoff";
import { mismatch, reportText } from "./model";
import pkg from "../package.json";

type Backend = Pick<Dialog, "turn" | "load" | "model" | "effort" | "reported"> & {
  checkReviewWindow?: Dialog["checkReviewWindow"];
  reviewer?: () => Pick<Dialog, "turn" | "reported" | "effort">;
};

type Output = (message: Record<string, unknown>) => void;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const unsupported = "Gemini 对话模式只支持文本，不接管 MCP、文件或终端。";

/** Session IDs are local capabilities; never accept an arbitrary Gemini chat ID from a client. */
export function acp(backend: Backend | (() => Backend), output: Output, dir: string, coding?: Coding) {
  let client: Client = {};
  const pending = new Map<string, (response?: { error?: unknown; result?: unknown }) => void>();
  const sessions = new Map<string, Session>();
  const reviews = new WeakMap<Session, Draft>();
  const choices = (state: Session) => coding ? {
    modes: { currentModeId: state.plan ? "plan" : "code", availableModes: modes },
    configOptions: options(state),
  } : {};
  let initialized = false;
  // A window-only backend cannot follow a second chat. Live turns get independent Dialog state.
  const restoring = new Set<string>();
  const turns = new Map<string, { sessionId: string; stop: AbortController }>();
  function file(id: string, cwd: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) throw new GeminiError("对话记录目录权限不安全。");
    return join(dir, (coding ? "code-" : "") + createHash("sha256").update(cwd).update("\0").update(id).digest("hex"));
  }
  function save(id: string, state: Session, binding: Binding) {
    const path = file(id, state.cwd);
    const tmp = path + "." + randomUUID();
    const relayed = state.handoff && state.binding && state.binding.chat !== binding.chat;
    const previous = relayed ? [...(state.previous ?? []), state.binding!] : state.previous;
    const handoff = !relayed && state.handoff;
    const { plan, contextSize, effort, model, used } = state;
    const snapshot = coding ? { ...binding, plan, contextSize, effort, model, used, previous, handoff } : binding;
    writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
    Object.assign(state, { binding, previous, handoff });
  }
  const send = (body: object) => output({ jsonrpc: "2.0", ...body });
  const reportUsage = (sessionId: string, state: Session) => send({ method: "session/update", params: {
    sessionId, update: { sessionUpdate: "usage_update", used: state.used ?? 0, size: threshold(state.contextSize), estimated: true },
  } });
  const chunk = (sessionId: string, text: string, user = false) => send({ method: "session/update", params: {
    sessionId, update: { sessionUpdate: user ? "user_message_chunk" : "agent_message_chunk", content: { type: "text", text } },
  } });
  function request(method: string, params: object, signal?: AbortSignal): Promise<unknown> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const cancel = () => pending.get(id)?.();
      // Builds can outlast a control request. Cancellation and client shutdown still release the terminal.
      const timer = method === "terminal/wait_for_exit" ? undefined
        : setTimeout(cancel, method === "session/request_permission" ? 300_000 : 120_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        pending.delete(id);
        if (msg && !msg.error && msg.result != null) resolve(msg.result);
        else reject(new GeminiError(`DioCode 未确认 ${method} 的执行结果，已停止。`));
      });
      if (signal?.aborted) return cancel();
      signal?.addEventListener("abort", cancel, { once: true });
      send({ id, method, params });
    });
  }
  async function line(raw: string) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return send({ id: null, error: { code: -32700, message: "Parse error" } }); }
    if (msg?.jsonrpc === "2.0" && msg.method === undefined && ("result" in msg || "error" in msg)) {
      pending.get(msg.id)?.(msg);
      return;
    }
    if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string" || (msg.id !== undefined && typeof msg.id !== "string" && !Number.isSafeInteger(msg.id))) {
      return send({ id: null, error: { code: -32600, message: "Invalid Request" } });
    }
    const { method, id, params } = msg;
    const sessionId = params?.sessionId;
    const slot = typeof backend === "function" ? sessionId : "";
    const active = turns.get(slot);
    if (id === undefined) {
      if (method === "session/cancel" && active && sessionId === active.sessionId) active.stop.abort();
      return;
    }
    const ok = (result: object) => send({ id, result });
    const fail = (message: string, code = -32602) => send({ id, error: { code, message } });
    if (method === "initialize") {
      if (params?.protocolVersion !== 1 || initialized) return fail("Expected ACP v1 initialization once");
      const caps = params.clientCapabilities;
      client = {
        fs: { readTextFile: caps?.fs?.readTextFile === true, writeTextFile: caps?.fs?.writeTextFile === true },
        terminal: caps?.terminal === true,
      };
      initialized = true;
      return ok({ protocolVersion: 1, agentInfo: { name: "geminidock", version: pkg.version }, agentCapabilities: { loadSession: true } });
    }
    if (!initialized) return fail("Initialize first", -32600);
    if (method === "session/new" || method === "session/load") {
      const cwd = params?.cwd;
      if (typeof cwd !== "string" || !isAbsolute(cwd)) return fail("Absolute cwd required");
      if (params.mcpServers !== undefined && (!Array.isArray(params.mcpServers) || params.mcpServers.length)) return fail(unsupported);
      if (method === "session/new") {
        const key = (coding ? "code-" : "") + randomUUID();
        const state = { cwd, binding: null, plan: coding?.plan };
        sessions.set(key, state);
        return ok({ sessionId: key, ...choices(state) });
      }
      // DioCode retries ordinary load failures as session/new. Never silently start over after a failed identity check.
      if (typeof sessionId !== "string" || !uuid.test(coding ? sessionId.replace(/^code-/, "") : sessionId)) return fail("Invalid session", -32000);
      if (active || restoring.has(slot)) return fail("Another turn is active", -32000);
      restoring.add(slot);
      try {
        const app = typeof backend === "function" ? backend() : backend;
        const saved = JSON.parse(readFileSync(file(sessionId, cwd), "utf8"));
        const binding = { chat: saved.chat, digest: saved.digest };
        const state: Session = { cwd, binding, plan: coding?.plan || saved.plan === true };
        if (coding) {
          if (!Array.isArray(saved.previous ?? [])) throw new Error();
          state.previous = saved.previous;
          state.model = MODELS.find(m => m.id === saved.model)?.id;
          state.handoff = saved.handoff === true;
          state.used = Number.isSafeInteger(saved.used) && saved.used >= 0 ? saved.used : 0;
          for (const option of options(state)) {
            if (option.options.some((item) => item.value === saved[option.id])) {
              if (option.id === "effort") state.effort = saved.effort;
              else state.contextSize = saved.contextSize;
            }
          }
        }
        const chain = [...(state.previous ?? []), binding];
        if (new Set(chain.map((entry) => entry.chat)).size !== chain.length || chain.some((entry) =>
          typeof entry.chat !== "string" || !/^[\w-]{4,128}$/.test(entry.chat) ||
          typeof entry.digest !== "string" || !/^[\da-f]{64}$/.test(entry.digest))) throw new Error();
        // Verify the entire chain before replaying any of it.
        const history = [];
        for (const entry of chain) {
          // Older segments need the same digest check, without opening each one in the live window.
          const pairs = await app.load(entry, entry !== binding);
          history.push(...(coding ? visibleHistory(pairs) : pairs));
        }
        state.reported = app.reported;
        for (const pair of history) { chunk(sessionId, pair.question, true); chunk(sessionId, pair.answer); }
        sessions.set(sessionId, state);
        if (coding) reportUsage(sessionId, state);
        return ok(choices(state));
      } catch {
        sessions.delete(sessionId);
        return fail("此工作区无法核验原对话，未恢复。", -32000);
      } finally { restoring.delete(slot); }
    }
    if (method === "session/set_config_option" && coding) {
      const state = sessions.get(sessionId);
      if (!state || restoring.has(slot) || (active && active.sessionId !== sessionId)) return fail("请在两轮之间调整设置。", -32001);
      const option = options(state).find((item) => item.id === params.configId);
      // The host persists 512K as the decimal string "512000".
      const selected = option?.options.find(({ value }) => value === params.value ||
        (option.id === "contextSize" && value !== "default" && String(threshold(value)) === params.value));
      if (!option || !selected) return fail("不支持的思考等级或接力阈值。");
      const next = { ...state, [option.id]: selected.value };
      try {
        if (state.binding) save(sessionId, next, state.binding);
      } catch { return fail("设置保存失败，已保留上一档。", -32001); }
      Object.assign(state, next);
      const configOptions = options(state);
      // DioCode discards the direct response for custom selectors such as contextSize.
      if (option.id === "contextSize") send({ method: "session/update", params: {
        sessionId, update: { sessionUpdate: "config_option_update", configOptions },
      } });
      if (option.id === "contextSize") reportUsage(sessionId, state);
      return ok({ configOptions });
    }
    if (method === "session/set_mode" && coding) {
      const state = sessions.get(sessionId);
      if (!state || !modes.some(({ id }) => id === params.modeId)) return fail("Unknown session or mode");
      if (restoring.has(slot) || (active && (active.sessionId !== sessionId || params.modeId !== "plan"))) {
        return fail("请先停止当前操作再切换模式。", -32001);
      }
      if (active && !state.plan) active.stop.abort();
      state.plan = params.modeId === "plan";
      try {
        if (state.binding) save(sessionId, state, state.binding);
      } catch {
        state.plan = true;
        return fail("模式保存失败，当前对话保持只读。", -32001);
      }
      return ok({});
    }
    if (method === "session/set_model" && coding) {
      const state = sessions.get(sessionId);
      if (!state || !MODELS.some(({ id }) => id === params.modelId)) return fail("Unknown session or model");
      if (restoring.has(slot) || (active && active.sessionId !== sessionId)) return fail("Another turn is active", -32001);
      try {
        if (state.binding) save(sessionId, { ...state, model: params.modelId }, state.binding);
      } catch { return fail("模型保存失败，已保留上次选择。", -32001); }
      state.model = params.modelId;
      return ok({});
    }
    if (method !== "session/prompt") return fail("Method not found", -32601);
    if (active || restoring.has(slot)) return fail("Another turn is active", -32001);
    const state = sessions.get(sessionId);
    if (!state) return fail("Unknown session");
    const blocks = params.prompt;
    if (!Array.isArray(blocks) || blocks.some((b) => b?.type !== "text" || typeof b.text !== "string")) return fail("只接受文本消息。");
    const parts: string[] = blocks.map((b: { text: string }) => b.text);
    // The editor disables ACP's automatic reminder. Only the first block is the current request.
    const text = coding ? parts[0] ?? "" : parts.join("\n\n");
    if (!text.trim() || parts.some(part => part.includes("\0"))) return fail("Invalid text");
    const stop = new AbortController();
    turns.set(slot, { sessionId, stop });
    try {
      const app = typeof backend === "function" ? backend() : backend;
      file(sessionId, state.cwd); // Check storage permissions before sending anything.
      const write = (s: string) => {
        if (turns.get(slot)?.stop === stop && !stop.signal.aborted) chunk(sessionId, s);
      };
      const update = (body: object) => send({ method: "session/update", params: { sessionId, update: body } });
      let binding: Binding | null;
      if (!coding) binding = await app.turn(state.binding, text, stop.signal, write);
      else {
        const { question, mode } = reviewRequest(text, coding.reviewMode);
        const notes = parts.slice(1);
        const instructions = notes[0]?.startsWith(instructionsPrefix) ? notes.shift()!.slice(instructionsPrefix.length) : undefined;
        const previous = reviews.get(state);
        reviews.delete(state);
        if (!question.trim()) {
          write(reviewUsage);
          return ok({ stopReason: "end_turn" });
        }
        state.model ??= MODELS[0]!.id;
        // Selections are saved immediately, but a running turn and its reviews use their original model.
        const { model, effort } = state;
        app.model = model;
        app.effort = effort;
        const checkpoint = (verified: Binding) => save(sessionId, state, verified);
        const limit = threshold(state.contextSize);
        const manual = text.trim() === "/compact";
        const depth = contextDepth(text);
        if (depth) {
          const previous = depth > 0 ? state.previous?.at(-depth) : undefined;
          let note = noHistory;
          if (previous) {
            try { note = noteFrom(await app.load(previous, true)); }
            catch { /* A stale binding must never expose unrelated history. */ }
          }
          write(note);
          return ok({ stopReason: "end_turn" });
        }
        if (depth === 0) {
          reportUsage(sessionId, state);
          const level = state.effort && state.effort !== "default" ? state.effort[0]!.toUpperCase() + state.effort.slice(1) : "跟随 Gemini";
          write(`当前段估算约 ${state.used ?? 0} tokens，${limit ? `下一轮接力阈值 ${limit}` : "仅手动接力"}。已接力 ${state.previous?.length ?? 0} 次。\n` +
            `当前选择 ${state.model} · ${level}。\n${reportText(state.reported)}`);
          return ok({ stopReason: "end_turn" });
        }
        let handoffNote: string | undefined;
        if (state.handoff && state.binding) {
          handoffNote = noteFrom(await app.load(state.binding, true));
        } else if (manual || (state.binding && limit && (state.used ?? 0) >= limit)) {
          const note = await compact(app, state, stop.signal, checkpoint);
          if (note === null) return ok({ stopReason: "cancelled" });
          handoffNote = note;
        }
        if (manual) {
          reportUsage(sessionId, state);
          write(handoffNotice);
          return ok({ stopReason: "end_turn" });
        }
        const counted = { model, reviewer: () => app.reviewer?.() ?? app, turn: async (...args: Parameters<Dialog["turn"]>) => {
          const [prior, question, signal, emit] = args;
          if (audit?.feedback) app.checkReviewWindow?.(true);
          let bytes = 0;
          const result = await app.turn(prior, question, signal, (part) => { bytes += Buffer.byteLength(part); emit(part); });
          if (result) {
            if (state.handoff && result.chat === state.binding?.chat) throw new GeminiError("接力没有切换到新对话，已停止。");
            state.used = (prior ? (state.used ?? 0) : 0) + estimate(question) + Math.ceil(bytes / 3);
            state.reported = app.reported;
            if (signal.aborted) { checkpoint(result); return null; }
            if (mismatch(model, state.reported, effort)) {
              checkpoint(result);
              throw new GeminiError(`本轮选择了 ${model}。${reportText(state.reported)}已暂停后续操作，未自动重发。`);
            }
          }
          return result;
        } };
        let answer = "";
        const audit: Coding["audit"] = mode === "l3" && !state.plan ? { files: new Map() } : undefined;
        binding = await codeTurn(counted, handoffNote ? null : state.binding, question, state.cwd, client,
          { ...coding, plan: state.plan, reviewMode: mode, audit, instructions,
            handoffNote: [handoffNote, ...notes].filter(Boolean).join("\n\n") || undefined }, stop.signal,
          (method, params, signal) => request(method, { ...params, sessionId }, signal), update, part => {
            if (mode === "l3") answer += part;
            write(part);
          }, checkpoint);
        if (binding && !stop.signal.aborted && mode === "l3" && !audit?.files.size) {
          // Only the main response is resumable, even if the reviewer fails or gets cancelled.
          checkpoint(binding);
          const draft = { question, answer };
          const result = await independentReview(app.reviewer?.() ?? app, model, stop.signal, draft, handoffNote ? undefined : previous, coding.compactReview)
            .catch(() => "");
          if (result && !stop.signal.aborted) reviews.set(state, draft);
          write("\n\n" + (result ? reviewHeading + "\n\n" + result : reviewSkipped));
        }
        if (binding) reportUsage(sessionId, state);
      }
      if (binding) save(sessionId, state, binding);
      return ok({ stopReason: binding && !stop.signal.aborted ? "end_turn" : "cancelled" });
    } catch (e) {
      if (stop.signal.aborted) return ok({ stopReason: "cancelled" });
      if (!coding) sessions.delete(sessionId);
      return fail(e instanceof GeminiError ? e.message : "未能确认本轮状态，请检查 Gemini；不会自动重发。", -32001);
    } finally { turns.delete(slot); }
  }
  return { line, close: () => {
    for (const turn of turns.values()) turn.stop.abort();
    for (const cancel of pending.values()) cancel();
  } };
}

if (import.meta.main) {
  if (process.argv.includes("--version")) {
    console.log(`GeminiDock ACP ${pkg.version}`);
  } else {
    const coding = codingOptions(process.argv.slice(2));
    if (coding && !process.argv.includes("--live")) throw new GeminiError("编程模式需要 --live，以便核对并读取本地对话。继承任务模式请用原插件。");
    const pictures = process.argv.includes("--images") ? process.argv[process.argv.indexOf("--images") + 1] : undefined;
    const live = (): Backend => {
      const app: Backend = new Dialog(true, openLiveStore, pictures);
      app.reviewer = () => {
        const reviewer = new Dialog(true, openLiveStore);
        reviewer.model = app.model;
        reviewer.effort = app.effort;
        return reviewer;
      };
      return app;
    };
    const agent = acp(process.argv.includes("--live") ? live : new Dialog(true), (msg) => process.stdout.write(JSON.stringify(msg) + "\n"),
      join(homedir(), "Library", "Caches", "GeminiDock-ACP"), coding);
    const input = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
    input.on("line", (line) => { void agent.line(line); });
    input.on("close", agent.close);
  }
}
