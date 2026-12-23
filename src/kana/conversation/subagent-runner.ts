import type { Agent, ContextCheckpoint } from "@/agent";
import { addModelUsage, type ModelUsage } from "@/core";
import type { Logger } from "@/logging";
import type { McpToolRegistry } from "@/mcp";
import { formatError, shortId } from "@/utils";
import type { recordKanaAgentRunAccounting } from "../accounting";
import type { KanaAgentOptions } from "../agent";
import { createPersistentKanaArtifactStore } from "../artifacts";
import type { KanaConfig, KanaCustomProviderSnapshot } from "../config";
import {
  createKanaSubagentJournal,
  finalOutput,
  type KanaSubagentRunContext,
  type KanaSubagentRunResult,
} from "../subagents";
import type {
  ConversationAgentIdentity,
  ConversationBoundBeforeToolExecutionHook,
} from "./runtime";

type SubagentApprovalRejection = {
  readonly toolName: string;
  readonly message?: string;
  readonly cancelledByUser: boolean;
};

export type RunHostedSubagentOptions = {
  readonly env: NodeJS.ProcessEnv;
  readonly logger: Logger;
  readonly parentConfig: KanaConfig;
  readonly customProviderSnapshot: KanaCustomProviderSnapshot;
  readonly resolveMcp?: () => McpToolRegistry | undefined;
  readonly createAgentProduct: (config: KanaConfig, options?: KanaAgentOptions) => Agent;
  readonly bindBeforeToolExecution: (
    agent: ConversationAgentIdentity,
  ) => ConversationBoundBeforeToolExecutionHook | undefined;
  readonly recordAccounting: (
    logger: Logger,
    phase: string,
    record: Parameters<typeof recordKanaAgentRunAccounting>[0],
  ) => void;
};

export function runHostedSubagent(
  context: KanaSubagentRunContext,
  options: RunHostedSubagentOptions,
): Promise<KanaSubagentRunResult> {
  const { model, maxOutputTokens, contextLimit } = context.profile;
  const baseModel: KanaConfig["agent"]["model"] = model ?? options.parentConfig.agent.model;
  const config: KanaConfig = {
    ...options.parentConfig,
    agent: {
      ...options.parentConfig.agent,
      model: {
        ...baseModel,
        maxOutputTokens: maxOutputTokens ?? baseModel.maxOutputTokens,
        contextLimit: contextLimit ?? baseModel.contextLimit,
      },
    },
  };
  let latestTurn: {
    terminalReason?: KanaSubagentRunResult["terminalReason"];
    approvalRejection?: SubagentApprovalRejection;
  } = {};
  let activeSignal: AbortSignal | undefined;
  const baseBeforeToolExecution = options.bindBeforeToolExecution({
    id: context.agentId,
    label: `${context.profile.name} · ${shortId(context.agentId)}`,
    kind: "subagent",
    profileName: context.profile.name,
  });
  const beforeToolExecution: KanaAgentOptions["beforeToolExecution"] = baseBeforeToolExecution
    ? async (request) => {
        const result = await baseBeforeToolExecution(request);
        if (
          result.type === "cancel" &&
          (result.abortRun ?? true) &&
          !activeSignal?.aborted &&
          !request.signal?.aborted
        ) {
          latestTurn.approvalRejection ??= {
            toolName: request.toolCall.name,
            ...(result.message === undefined ? {} : { message: result.message }),
            cancelledByUser: result.cancelledByUser === true,
          };
        }
        return result;
      }
    : undefined;
  const journal = createKanaSubagentJournal({
    agentId: context.agentId,
    owner: context.owner,
    profile: context.profile,
    task: context.task,
    spawnToolCallId: context.spawnToolCallId,
    env: options.env,
  });
  const agent = options.createAgentProduct(config, {
    env: options.env,
    logger: options.logger,
    sessionId: context.agentId,
    resolveMcp: options.resolveMcp,
    subagentProfile: context.profile,
    artifactStore: context.owner.persistent
      ? createPersistentKanaArtifactStore({
          cwd: context.owner.cwd,
          env: options.env,
        })
      : undefined,
    customProviderSnapshot: options.customProviderSnapshot,
    journal,
    beforeToolExecution,
    onRunCommitted: ({ messages, compactions, state, event }) => {
      latestTurn.terminalReason = event.reason;
      if (!context.owner.persistent) return;
      options.recordAccounting(options.logger, "subagent_run", {
        sessionId: context.owner.sessionId,
        cwd: context.owner.cwd,
        agentKind: "subagent",
        outcome: event.reason,
        messages,
        model: state.model.metadata,
        additionalUsage: addCompactionUsage(compactions),
      });
    },
  });
  const run: NonNullable<KanaSubagentRunResult["continuation"]> = async ({
    message,
    signal,
    setLiveSnapshot,
  }) => {
    latestTurn = {};
    activeSignal = signal;
    const { provider, model: modelName } = agent.state.model.metadata;
    const resolvedModel = { provider, model: modelName };
    const startIndex = agent.state.messages.length;
    setLiveSnapshot(() => {
      const state = agent.state;
      return {
        messages: [...state.messages, ...(state.streamingMessage ? [state.streamingMessage] : [])],
        model: resolvedModel,
      };
    });
    const abort = (): void => agent.abort();
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      await agent.prompt(message);
      await agent.waitForIdle();
      const { terminalReason, approvalRejection } = latestTurn;
      const messages = agent.state.messages;
      const status =
        signal.aborted || terminalReason === "aborted"
          ? "cancelled"
          : terminalReason === "error"
            ? "errored"
            : "completed";
      const rejection = !signal.aborted && status === "cancelled" ? approvalRejection : undefined;
      return {
        status,
        output: finalOutput(messages.slice(startIndex)),
        messages,
        model: resolvedModel,
        terminalReason,
        ...(rejection?.message ? { error: rejection.message } : {}),
        ...(rejection?.cancelledByUser
          ? {
              userCancellation: {
                reason: "approval_rejected" as const,
                toolName: rejection.toolName,
              },
            }
          : {}),
        continuation: run,
      };
    } catch (error) {
      const messages = agent.state.messages;
      return {
        status: signal.aborted ? "cancelled" : "errored",
        output: finalOutput(messages.slice(startIndex)),
        messages,
        model: resolvedModel,
        terminalReason: latestTurn.terminalReason,
        error: formatError(error),
        continuation: run,
      };
    } finally {
      activeSignal = undefined;
      signal.removeEventListener("abort", abort);
    }
  };
  return run({
    message: context.message,
    signal: context.signal,
    setLiveSnapshot: context.setLiveSnapshot,
  });
}

function addCompactionUsage(compactions: readonly ContextCheckpoint[]): ModelUsage | undefined {
  return compactions.reduce<ModelUsage | undefined>(
    (total, compaction) => (compaction.usage ? addModelUsage(total, compaction.usage) : total),
    undefined,
  );
}
