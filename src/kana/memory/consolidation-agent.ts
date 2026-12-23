import { randomUUID } from "node:crypto";
import { Agent, type AgentEvent, type AgentState, createModelCompactPolicy } from "@/agent";
import { createNoopLogger, type Logger } from "@/logging";
import {
  type KanaConfig,
  type KanaCustomProviderSnapshot,
  resolveKanaMemoryAgentConfig,
} from "../config";
import { createKanaAgentModelRuntime } from "../model";
import { buildMemoryConsolidationPrompt } from "./consolidation-prompt";
import {
  createMemoryBatchReview,
  createMemoryConsolidationTools,
  createMemoryConsolidationTransaction,
  type MemoryConsolidationMode,
  type MemoryConsolidationTransaction,
} from "./consolidation-tools";
import { acquireKanaMemoryLock } from "./lock";
import {
  getKanaMemoryPaths,
  type KanaMemoryEntry,
  type KanaMemoryScope,
  loadKanaMemory,
  type PendingKanaMemoryBatch,
  pruneKanaDailyMemory,
} from "./storage";

export type CreateMemoryConsolidationAgentOptions = {
  scope: KanaMemoryScope;
  mode: MemoryConsolidationMode;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  logger?: Logger;
  customProviderSnapshot?: KanaCustomProviderSnapshot;
};

type MemoryConsolidationOutcome = "updated" | "unchanged" | "aborted" | "length" | "turn_limit";

export type MemoryConsolidationResult =
  | { state?: AgentState; outcome: "aborted" }
  | { state: AgentState; outcome: Exclude<MemoryConsolidationOutcome, "aborted"> }
  | { state: AgentState; outcome: "error"; error: string };

export function createMemoryConsolidationAgent(
  config: KanaConfig,
  options: CreateMemoryConsolidationAgentOptions,
  memory: MemoryConsolidationTransaction = createMemoryConsolidationTransaction({
    ...options,
    maxChars: config.memory.maxChars,
  }),
  review?: ReturnType<typeof createMemoryBatchReview>,
): Agent {
  if (!config.memory.enabled) {
    throw new Error("Memory is disabled.");
  }
  const memoryAgent = resolveKanaMemoryAgentConfig(config);
  const runtime = createKanaAgentModelRuntime(memoryAgent, config.provider, {
    env: options.env,
    logger: options.logger,
    sessionId: randomUUID(),
    customProviderSnapshot: options.customProviderSnapshot,
  });

  return new Agent({
    model: runtime.model,
    system: buildMemoryConsolidationPrompt(
      options.scope,
      options.mode,
      config.memory.dailyRetentionDays,
    ),
    tools: createMemoryConsolidationTools(options, options.mode, memory, review),
    maxTurns: memoryAgent.maxTurns,
    toolDeadlineMs: memoryAgent.toolDeadlineMs,
    webSearch: runtime.webSearch,
    imageInput: runtime.imageInput,
    parallelToolCalls: runtime.parallelToolCalls,
    maxParallelToolCalls: memoryAgent.maxParallelToolCalls,
    logger: options.logger?.child({
      agentKind: "memory_consolidation",
      memoryScope: options.scope,
      memoryMode: options.mode,
    }),
    context: {
      contextLimit: runtime.contextLimit,
      maxOutputTokens: runtime.maxOutputTokens,
      compactPolicy: createModelCompactPolicy(runtime.model, {
        imageInputEnabled: runtime.imageInput,
      }),
    },
  });
}

export function formatIncrementalMemoryConsolidationInput(
  scope: KanaMemoryScope,
  entries: readonly KanaMemoryEntry[],
  options: Pick<CreateMemoryConsolidationAgentOptions, "cwd" | "env"> = {},
): string {
  return [
    "<current_memory>",
    loadKanaMemory(scope, options).trim(),
    "</current_memory>",
    "<pending_daily_entries>",
    JSON.stringify(entries),
    "</pending_daily_entries>",
  ].join("\n");
}

export function formatFullMemoryConsolidationInput(userRequest?: string): string {
  const request = userRequest?.trim();

  return [
    "<compaction_request>",
    "Review the current memory and available daily entries. Update memory only when it improves future reference.",
    "</compaction_request>",
    request ? `<user_request>\n${request}\n</user_request>` : undefined,
  ]
    .filter((block): block is string => block !== undefined)
    .join("\n");
}

type ConsolidationRunOptions = Omit<CreateMemoryConsolidationAgentOptions, "mode"> & {
  signal?: AbortSignal;
};

type RunFullMemoryConsolidationOptions = ConsolidationRunOptions & { userRequest?: string };
type RunIncrementalMemoryConsolidationOptions = ConsolidationRunOptions & {
  batch: PendingKanaMemoryBatch;
  assertLockOwned?: () => void;
};
type RunMemoryConsolidationOptions =
  | (RunFullMemoryConsolidationOptions & { mode: "full"; assertLockOwned?: () => void })
  | (RunIncrementalMemoryConsolidationOptions & { mode: "incremental" });

async function runMemoryConsolidation(
  config: KanaConfig,
  options: RunMemoryConsolidationOptions,
): Promise<MemoryConsolidationResult> {
  const logger = options.logger ?? createNoopLogger();
  logger.info("memory_consolidation.started", { scope: options.scope, mode: options.mode });
  const memory = createMemoryConsolidationTransaction({
    ...options,
    maxChars: config.memory.maxChars,
  });
  const review =
    options.mode === "incremental" ? createMemoryBatchReview(options.batch.entries) : undefined;
  const agent = createMemoryConsolidationAgent(config, options, memory, review);
  const input =
    options.mode === "incremental"
      ? formatIncrementalMemoryConsolidationInput(options.scope, options.batch.entries, options)
      : formatFullMemoryConsolidationInput(options.userRequest);
  const abort = () => agent.abort();

  if (options.signal?.aborted) {
    options.assertLockOwned?.();
    logger.info("memory_consolidation.ended", {
      scope: options.scope,
      mode: options.mode,
      outcome: "aborted",
    });
    return { state: agent.state, outcome: "aborted" };
  } else {
    options.signal?.addEventListener("abort", abort, { once: true });
  }

  let end: Extract<AgentEvent, { type: "agent_end" }> | undefined;
  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "agent_end") end = event;
  });

  try {
    await agent.prompt(input);
  } finally {
    unsubscribe();
    options.signal?.removeEventListener("abort", abort);
  }

  if (end === undefined) {
    throw new Error("Memory consolidation finished without an agent_end event.");
  }

  const endReason = options.signal?.aborted ? "aborted" : end.reason;

  if (endReason === "stop") {
    options.assertLockOwned?.();
    if (options.mode === "incremental") {
      if (!review?.confirmed)
        throw new Error("Memory consolidation ended without confirming the batch.");
      memory.commit(options.batch.checkpoint);
    } else {
      memory.commit();
      const retentionDays = config.memory.dailyRetentionDays;
      if (retentionDays !== undefined) {
        pruneKanaDailyMemory(options.scope, {
          cwd: options.cwd,
          env: options.env,
          now: options.now,
          retentionDays,
        });
      }
    }
  } else if (endReason === "aborted") {
    options.assertLockOwned?.();
  }

  const outcome = endReason === "stop" ? (memory.hasChanges ? "updated" : "unchanged") : endReason;
  logger.info("memory_consolidation.ended", { scope: options.scope, mode: options.mode, outcome });

  return outcome === "error"
    ? { state: agent.state, outcome, error: end.errorMessage ?? "Consolidation ended with error." }
    : { state: agent.state, outcome };
}

export async function runFullMemoryConsolidation(
  config: KanaConfig,
  options: RunFullMemoryConsolidationOptions,
): Promise<MemoryConsolidationResult> {
  const logger = options.logger ?? createNoopLogger();
  const { memoryPath } = getKanaMemoryPaths(options.scope, options);
  const lock = await acquireKanaMemoryLock(memoryPath, {
    scope: options.scope,
    signal: options.signal,
    logger,
  });
  if (!lock) {
    logger.info("memory_consolidation.ended", {
      scope: options.scope,
      mode: "full",
      outcome: "aborted",
    });
    return { outcome: "aborted" };
  }

  try {
    return await runMemoryConsolidation(config, {
      ...options,
      mode: "full",
      signal: lock.signal,
      assertLockOwned: () => lock.assertOwned(),
    });
  } finally {
    await lock.release();
  }
}

export function runIncrementalMemoryConsolidation(
  config: KanaConfig,
  options: RunIncrementalMemoryConsolidationOptions,
): Promise<MemoryConsolidationResult> {
  return runMemoryConsolidation(config, { ...options, mode: "incremental" });
}
