import { existsSync } from "node:fs";
import type { KernelCapability, KernelHostContext, KernelSessionContext } from "@baocode/kernel-sdk";
import { maskEmail } from "./credentials.ts";
import type { AgyRuntimeManager } from "./runtime.ts";
import { readSwarmSnapshotSync, readSwarmWorkerTranscript } from "./swarm_watcher.ts";
import { AgyTransport, type AgyTransportRuntime, type AgyTransportTimings } from "./transport.ts";

export { AgyRuntimeManager } from "./runtime.ts";
export { ManagedAgy } from "./release.ts";
export { AgyTransport, runAgyAuxiliaryPrompt } from "./transport.ts";
export { toModelListResult } from "./status.ts";
export { ORCHESTRATOR, PLANNERS, EXECUTORS, plannerOptions, isOrchestrator } from "./orchestrator.ts";

export const ANTIGRAVITY_CAPABILITIES: readonly KernelCapability[] = [
  "model",
  "mode",
  "permission",
  "autoApprove" as KernelCapability, // Optional capability added after the 0.11 SDK.
  "effort",
  "contextSize",
  "commands",
  "context",
  "usage",
  "backgroundTasks",
  "queue",
  "watchEdits",
  "images",
  "mcp",
  "startPlans",
  "swarm",
  "subagents",
  "quota",
  "accounts",
  "auxiliary",
  "remote",
  "auth",
  "actions",
  "statusPanel",
  "claudeStream",
];

type SessionRuntime = AgyTransportRuntime & Pick<AgyRuntimeManager, "brainDir" | "prepareSessionAccount">;

type History = (ctx: KernelHostContext) => Pick<SessionRuntime, "brainDir" | "deleteSession">;

export function agyHistory(ensureRuntime: History, remote?: History) {
  return {
    async forgetSession(
      ctx: KernelHostContext,
      params: { sessionId: string; remoteSessionId?: string },
    ): Promise<void> {
      const rt = ensureRuntime(ctx);
      const remove = async (id: string) => {
        await rt.deleteSession(id);
        await remote?.(ctx).deleteSession(id);
      };
      await AgyTransport.forget(params.sessionId, {deleteSession: remove}, {
        remoteSessionId: params.remoteSessionId,
      });
    },

    async restoreSwarm(
      ctx: KernelHostContext,
      params: { sessionId: string; remoteSessionId?: string },
    ): Promise<Record<string, unknown> | null> {
      const rt = ensureRuntime(ctx);
      const liveAgyId = AgyTransport.running.get(
        params.sessionId,
      )?.currentAgySessionId;
      const swarmId =
        params.remoteSessionId?.trim() ||
        liveAgyId ||
        params.sessionId.trim();
      if (!swarmId) return null;
      const snapshot = readSwarmSnapshotSync(rt.brainDir, swarmId) ??
        (remote && readSwarmSnapshotSync(remote(ctx).brainDir, swarmId));
      return snapshot ? snapshot.toJson() : null;
    },

    async readSwarmTranscript(
      ctx: KernelHostContext,
      params: { conversationId: string },
    ): Promise<Record<string, unknown>[]> {
      const rt = ensureRuntime(ctx);
      let steps = await readSwarmWorkerTranscript(
        rt.brainDir,
        params.conversationId,
      );
      if (!steps.length && remote) steps = await readSwarmWorkerTranscript(remote(ctx).brainDir, params.conversationId);
      return steps.map((step) => step.toJson());
    },

  };
}

export async function agySession(ctx: KernelSessionContext, rt: SessionRuntime, timings?: AgyTransportTimings): Promise<AgyTransport> {
  const cwd = ctx.cwd;
  if (cwd && !existsSync(cwd)) {
    throw new Error(`The folder ${cwd} is gone`);
  }
  if (!rt.provider && (await rt.version()) === null) {
    throw new Error(
      "Antigravity is not installed. Install it in Plugins → Antigravity.",
    );
  }
  if (
    !rt.isApiKeyMode &&
    ctx.accountId &&
    typeof rt.prepareSessionAccount === "function"
  ) {
    const switched = await rt.prepareSessionAccount(ctx.accountId);
    if (switched.switched && switched.toAccount) {
      ctx.emit.accountSwitched({
        account: maskEmail(switched.toAccount),
        fromAccount: switched.fromAccount
          ? maskEmail(switched.fromAccount)
          : null,
        name: "Antigravity",
      });
    }
  }
  return new AgyTransport(ctx, {
    runtime: rt,
    brainDir: rt.brainDir,
    timings,
  });
}
