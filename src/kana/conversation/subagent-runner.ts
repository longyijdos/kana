import type { Agent, ContextCheckpoint } from "@/agent";
import { addModelUsage, type ModelUsage } from "@/core";
import type { Logger } from "@/logging";
import type { McpToolRegistry } from "@/mcp";
import { formatError, shortId } from "@/utils";
import type { recordKanaAgentRunAccounting } from "../accounting";
import type { KanaAgentOptions } from "../agent";
import { createPersistentKanaSubagentArtifactStore } from "../artifacts";
import type { KanaConfig } from "../config";
import type { KanaCustomProviderSnapshot } from "../custom-provider";
import {
  createKanaSubagentJournal,
  finalOutput,
  type KanaSubagentRunContext,
  type KanaSubagentRunResult,
} from "../subagents";
import type { ConversationAgentIdentity } from "./runtime";

export type RunHostedSubagentOptions = {
  readonly env: NodeJS.ProcessEnv;
  readonly logger: Logger;
  readonly parentConfig: KanaConfig;
  readonly customProviderSnapshot: KanaCustomProviderSnapshot;
  readonly resolveMcp?: () => McpToolRegistry | undefined;
  readonly createAgentProduct: (config: KanaConfig, options?: KanaAgentOptions) => Agent;
  readonly bindBeforeToolExecution: (
    agent: ConversationAgentIdentity,
  ) => KanaAgentOptions["beforeToolExecution"];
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
  let latestTurn: { terminalReason?: KanaSubagentRunResult["terminalReason"] } = {};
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
    resolveMcp: options.resolveMcp,
    subagentProfile: context.profile,
    artifactStore: context.owner.persistent
      ? createPersistentKanaSubagentArtifactStore({
          parentSessionId: context.owner.sessionId,
          agentId: context.agentId,
          cwd: context.owner.cwd,
          env: options.env,
        })
      : undefined,
    customProviderSnapshot: options.customProviderSnapshot,
    journal,
    beforeToolExecution: options.bindBeforeToolExecution({
      id: context.agentId,
      label: `${context.profile.name} · ${shortId(context.agentId)}`,
      kind: "subagent",
      profileName: context.profile.name,
    }),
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
      const { terminalReason } = latestTurn;
      const messages = agent.state.messages;
      const status =
        signal.aborted || terminalReason === "aborted"
          ? "cancelled"
          : terminalReason === "error"
            ? "errored"
            : "completed";
      return {
        status,
        output: finalOutput(messages.slice(startIndex)),
        messages,
        model: resolvedModel,
        terminalReason,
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
