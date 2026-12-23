import { Type } from "typebox";

import type { AgentEndReason, AgentLeadingMessages } from "@/agent";
import { createUserMessage, type ToolCallContent, type UserMessage } from "@/core";
import type { BackgroundJobClient, BackgroundJobStatus, BackgroundJobSummary } from "@/jobs";
import type { Logger } from "@/logging";
import { parseWithSchema } from "@/utils";
import type { KanaGoalSnapshot } from "../goal-controller";
import type {
  CommittedToolResultOverride,
  KanaSessionStateEntry,
  KanaSessionTimelineEntry,
} from "../session";
import {
  inspectPersistedKanaSubagentRun,
  type KanaSubagentClient,
  type KanaSubagentSummary,
  type KanaSubagentUserCancellation,
  type PersistedKanaSubagentOutcome,
} from "../subagents";
import {
  formatKanaTodoWriteAcknowledgement,
  type KanaTodoItem,
  type KanaTodoStateChange,
  normalizeKanaTodoItems,
} from "../todo";
import type { WakeEvent, WakeScheduler } from "../wake-scheduler";
import type { ConversationGoalStateChange } from "./input-coordinator";

const MAX_PREVIEW_CHARS = 120;

const KANA_SESSION_STATE_KEYS = {
  todo: "todo",
  notices: "notices",
  backgroundJobs: "background-jobs",
  subagents: "subagents",
  wakes: "wakes",
  goal: "goal",
} as const;

type KanaSessionStateKey = (typeof KANA_SESSION_STATE_KEYS)[keyof typeof KANA_SESSION_STATE_KEYS];

export type KanaSessionRecoveryReason = "resume" | "fork";

type PersistedBackgroundJob = {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly cwd?: string;
  readonly status: BackgroundJobStatus;
  readonly exitCode: number | null;
};

type PersistedSubagent = {
  readonly id: string;
  readonly runNumber: number;
  readonly profile: string;
  readonly label: string;
  readonly status: KanaSubagentSummary["status"];
  readonly terminalReason?: AgentEndReason;
};

type PersistedAgentWake = {
  readonly id: string;
  readonly dueAt: string;
  readonly message: string;
  readonly key?: string;
  readonly everyMinutes?: number;
};

type PersistedGoalState =
  | { readonly status: "active"; readonly objective: string }
  | { readonly status: "inactive" };

type RecoveredSubagent = PersistedSubagent & {
  readonly persistedOutcome?: PersistedKanaSubagentOutcome;
};

type KanaSessionRecoveryPlan = {
  readonly reason: KanaSessionRecoveryReason;
  readonly jobs: readonly PersistedBackgroundJob[];
  readonly subagents: readonly RecoveredSubagent[];
  readonly wakes: readonly PersistedAgentWake[];
  readonly goal?: { readonly objective: string };
  readonly lines: readonly string[];
  readonly message?: UserMessage;
  readonly clearedEphemeralState: ReadonlyMap<string, unknown>;
};

const nonEmptyString = Type.String({ minLength: 1 });
const positiveInteger = Type.Integer({ minimum: 1 });

const TODO_STATE_SCHEMA = Type.Array(
  Type.Object(
    {
      content: Type.String(),
      status: Type.Enum(["pending", "in_progress", "completed"]),
    },
    { additionalProperties: false },
  ),
);

const RUNTIME_NOTICES_SCHEMA = Type.Array(nonEmptyString);

const BACKGROUND_JOBS_SCHEMA = Type.Array(
  Type.Object(
    {
      id: nonEmptyString,
      kind: nonEmptyString,
      label: Type.String(),
      cwd: Type.Optional(Type.String()),
      status: Type.Enum(["running", "stopping", "completed", "failed", "cancelled", "unknown"]),
      exitCode: Type.Union([Type.Integer(), Type.Null()]),
    },
    { additionalProperties: false },
  ),
);

const SUBAGENTS_SCHEMA = Type.Array(
  Type.Object(
    {
      id: nonEmptyString,
      runNumber: positiveInteger,
      profile: nonEmptyString,
      label: Type.String(),
      status: Type.Enum(["running", "completed", "errored", "cancelled", "unknown"]),
      terminalReason: Type.Optional(
        Type.Enum(["stop", "length", "aborted", "error", "turn_limit"]),
      ),
    },
    { additionalProperties: false },
  ),
);

const AGENT_WAKES_SCHEMA = Type.Array(
  Type.Object(
    {
      id: nonEmptyString,
      dueAt: nonEmptyString,
      message: Type.String(),
      key: Type.Optional(nonEmptyString),
      everyMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    },
    { additionalProperties: false },
  ),
);

const GOAL_STATE_SCHEMA = Type.Union([
  Type.Object(
    {
      status: Type.Literal("active"),
      objective: nonEmptyString,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      status: Type.Literal("inactive"),
    },
    { additionalProperties: false },
  ),
]);

const INACTIVE_GOAL_STATE: PersistedGoalState = { status: "inactive" };

type SessionStateSlicePolicy = {
  readonly key: KanaSessionStateKey;
  readonly durability: "durable" | "ephemeral";
  readonly fork: "inherit" | "invalidate";
  readonly emptyValue: unknown;
};

const SESSION_STATE_POLICIES: readonly SessionStateSlicePolicy[] = [
  { key: KANA_SESSION_STATE_KEYS.todo, durability: "durable", fork: "inherit", emptyValue: [] },
  {
    key: KANA_SESSION_STATE_KEYS.notices,
    durability: "durable",
    fork: "invalidate",
    emptyValue: [],
  },
  {
    key: KANA_SESSION_STATE_KEYS.backgroundJobs,
    durability: "ephemeral",
    fork: "invalidate",
    emptyValue: [],
  },
  {
    key: KANA_SESSION_STATE_KEYS.subagents,
    durability: "ephemeral",
    fork: "invalidate",
    emptyValue: [],
  },
  {
    key: KANA_SESSION_STATE_KEYS.wakes,
    durability: "ephemeral",
    fork: "invalidate",
    emptyValue: [],
  },
  {
    key: KANA_SESSION_STATE_KEYS.goal,
    durability: "ephemeral",
    fork: "invalidate",
    emptyValue: INACTIVE_GOAL_STATE,
  },
];

export function parseKanaTodoState(value: unknown): readonly KanaTodoItem[] | undefined {
  try {
    const items = parseWithSchema(TODO_STATE_SCHEMA, value, "todo state");
    const normalized = normalizeKanaTodoItems(items);
    if (!normalized.every((item, index) => item.content === items[index]?.content)) {
      return undefined;
    }
    return normalized;
  } catch {
    return undefined;
  }
}

export function readPersistedTodoState(
  state: ReadonlyMap<string, unknown>,
): readonly KanaTodoItem[] {
  return parseKanaTodoState(state.get(KANA_SESSION_STATE_KEYS.todo)) ?? [];
}

export function resolveCommittedSessionStateToolResult(
  toolCall: ToolCallContent,
  committedStates: readonly KanaSessionStateEntry[],
): CommittedToolResultOverride | undefined {
  if (toolCall.name !== "todo_write") {
    return undefined;
  }
  const todoEntry = [...committedStates]
    .reverse()
    .find((entry) => entry.key === KANA_SESSION_STATE_KEYS.todo);
  if (!todoEntry) {
    return undefined;
  }
  const items = parseKanaTodoState(todoEntry.value);
  if (!items) {
    return undefined;
  }
  return {
    content: formatKanaTodoWriteAcknowledgement(items),
    result: { status: items.length === 0 ? "cleared" : "updated" },
    isError: false,
  };
}

export function planKanaSessionRecovery(options: {
  readonly reason: KanaSessionRecoveryReason;
  readonly state: ReadonlyMap<string, unknown>;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}): KanaSessionRecoveryPlan {
  const { reason, state } = options;
  const jobs = parseBackgroundJobsState(state.get(KANA_SESSION_STATE_KEYS.backgroundJobs));
  const persistedSubagents = parseSubagentsState(state.get(KANA_SESSION_STATE_KEYS.subagents));
  const persistedWakes = parseAgentWakesState(state.get(KANA_SESSION_STATE_KEYS.wakes));
  const persistedGoal = parseGoalState(state.get(KANA_SESSION_STATE_KEYS.goal));

  const subagents: RecoveredSubagent[] = persistedSubagents.map((subagent) => {
    const persistedOutcome =
      reason === "resume" && options.sessionId && options.cwd
        ? inspectPersistedKanaSubagentRun({
            sessionId: options.sessionId,
            agentId: subagent.id,
            expectedRunNumber: subagent.runNumber,
            cwd: options.cwd,
            env: options.env,
          })
        : undefined;
    return {
      ...subagent,
      ...(persistedOutcome === undefined ? {} : { persistedOutcome }),
    };
  });

  const goal =
    persistedGoal.status === "active" ? { objective: persistedGoal.objective } : undefined;

  const lines = formatRecoveryLines({
    reason,
    jobs,
    subagents,
    wakes: persistedWakes,
    goal,
  });

  const clearedEphemeralState = new Map<string, unknown>();
  if (jobs.length > 0) clearedEphemeralState.set(KANA_SESSION_STATE_KEYS.backgroundJobs, []);
  if (subagents.length > 0) clearedEphemeralState.set(KANA_SESSION_STATE_KEYS.subagents, []);
  if (persistedWakes.length > 0) clearedEphemeralState.set(KANA_SESSION_STATE_KEYS.wakes, []);
  if (goal !== undefined) {
    clearedEphemeralState.set(KANA_SESSION_STATE_KEYS.goal, INACTIVE_GOAL_STATE);
  }

  return {
    reason,
    jobs,
    subagents,
    wakes: persistedWakes,
    goal,
    lines,
    message: createRecoveryMessage(reason, lines),
    clearedEphemeralState,
  };
}

type SessionStateJournalSink = {
  readonly isPersisted: boolean;
  readonly activeTurnId: string | undefined;
  appendState(
    key: string,
    value: unknown,
    options?: {
      readonly turnId?: string;
      readonly toolCallId?: string;
      readonly parentToolCallId?: string;
    },
  ): KanaSessionTimelineEntry;
};

type KanaSessionStateControllerOptions = {
  readonly sessionId: string;
  readonly initialPersistedState: ReadonlyMap<string, unknown>;
  readonly backgroundJobs: BackgroundJobClient;
  readonly subagents: KanaSubagentClient;
  readonly wakeScheduler?: WakeScheduler;
  readonly journal?: SessionStateJournalSink;
  readonly logger: Logger;
  readonly initialRecovery?: KanaSessionRecoveryPlan;
  readonly onStatePersisted?: (entry: KanaSessionTimelineEntry) => void;
};

export class KanaSessionStateController {
  private todoItems: readonly KanaTodoItem[];
  private goalState: PersistedGoalState = INACTIVE_GOAL_STATE;
  private pendingRecoveryMessage?: UserMessage;
  private pendingRuntimeNotices: readonly string[];
  private inFlightNoticeCount = 0;
  private pendingClearedState?: ReadonlyMap<string, unknown>;
  private readonly dirtyPrePersistState = new Map<KanaSessionStateKey, unknown>();
  private readonly lastPersistedJson = new Map<KanaSessionStateKey, string>();
  private readonly unsubscribes: (() => void)[] = [];
  private detached = false;

  constructor(private readonly options: KanaSessionStateControllerOptions) {
    this.todoItems = readPersistedTodoState(options.initialPersistedState);
    this.pendingRuntimeNotices = parseRuntimeNoticesState(
      options.initialPersistedState.get(KANA_SESSION_STATE_KEYS.notices),
    );

    for (const policy of SESSION_STATE_POLICIES) {
      const value = options.initialPersistedState.has(policy.key)
        ? options.initialPersistedState.get(policy.key)
        : policy.emptyValue;
      this.lastPersistedJson.set(policy.key, JSON.stringify(value));
    }

    const recovery = options.initialRecovery;
    if (recovery) {
      this.pendingRecoveryMessage = recovery.message;
      if (recovery.clearedEphemeralState.size > 0) {
        this.pendingClearedState = recovery.clearedEphemeralState;
      }
    }

    this.attachListeners();
  }

  get todoState(): readonly KanaTodoItem[] {
    return this.todoItems;
  }

  resolveLeadingMessages(): AgentLeadingMessages | undefined {
    const messages: UserMessage[] = [];
    const recovery = this.pendingRecoveryMessage;
    if (recovery) {
      messages.push(recovery);
    }
    const deliveredNoticeCount = this.pendingRuntimeNotices.length;
    if (deliveredNoticeCount > 0) {
      messages.push(createRuntimeNoticeMessage(this.pendingRuntimeNotices));
    }
    if (messages.length === 0) return undefined;
    this.inFlightNoticeCount = deliveredNoticeCount;
    return {
      messages,
      commit: () => {
        if (recovery && this.pendingRecoveryMessage?.id === recovery.id) {
          this.pendingRecoveryMessage = undefined;
        }
        if (this.inFlightNoticeCount > 0) {
          this.pendingRuntimeNotices = this.pendingRuntimeNotices.slice(this.inFlightNoticeCount);
          this.inFlightNoticeCount = 0;
        }
      },
    };
  }

  recordRuntimeNotice(line: string): void {
    if (this.detached) return;
    const normalized = line.trim();
    if (!normalized) return;
    this.pendingRuntimeNotices = [...this.pendingRuntimeNotices, normalized];
    this.persistSlice(KANA_SESSION_STATE_KEYS.notices, this.pendingRuntimeNotices);
  }

  recordUserCancelledJob(job: BackgroundJobSummary): void {
    const label = job.label ? ` (${truncatePreview(job.label, MAX_PREVIEW_CHARS)})` : "";
    this.recordRuntimeNotice(
      `- Background job \`${job.id}\`${label}: was cancelled by the user. Do not automatically restart it without asking.`,
    );
  }

  recordUserCancelledSubagent(
    subagent: KanaSubagentSummary,
    detail: KanaSubagentUserCancellation = { reason: "cancelled" },
  ): void {
    const action =
      detail.reason === "approval_rejected"
        ? `was cancelled because the user rejected approval for \`${detail.toolName}\``
        : "was cancelled by the user";
    this.recordRuntimeNotice(
      `- Subagent \`${subagent.id}\` (${subagent.profile}): ${action}. Do not automatically restart or continue it without asking.`,
    );
  }

  recordUserCancelledWake(wake: WakeEvent): void {
    if (wake.origin !== "agent") return;
    const schedule = formatWakeSchedule(wake.dueAt.toISOString(), wake.everyMinutes);
    const descriptor = formatWakeDescriptor(wake.key, wake.message);
    this.recordRuntimeNotice(
      `- Scheduled wake \`${wake.id}\` (${schedule}, ${descriptor}): was cancelled by the user.`,
    );
  }

  commitTodo(
    change: KanaTodoStateChange,
    onTodoStateCommitted?: (change: KanaTodoStateChange) => void,
  ): void {
    const acceptedItems = normalizeKanaTodoItems(change.items);
    const journal = this.options.journal;
    if (journal) {
      const turnId = journal.activeTurnId;
      if (!turnId) {
        throw new Error("Cannot update todo state outside an active session turn.");
      }
      const entry = journal.appendState(KANA_SESSION_STATE_KEYS.todo, acceptedItems, {
        turnId,
        toolCallId: change.toolCallId,
        ...(change.parentToolCallId === undefined
          ? {}
          : { parentToolCallId: change.parentToolCallId }),
      });
      this.lastPersistedJson.set(KANA_SESSION_STATE_KEYS.todo, JSON.stringify(acceptedItems));
      this.dirtyPrePersistState.delete(KANA_SESSION_STATE_KEYS.todo);
      this.options.onStatePersisted?.(entry);
    }
    this.todoItems = acceptedItems;
    try {
      onTodoStateCommitted?.({
        toolCallId: change.toolCallId,
        ...(change.parentToolCallId === undefined
          ? {}
          : { parentToolCallId: change.parentToolCallId }),
        items: acceptedItems,
      });
    } catch (error) {
      this.options.logger.warn("session.todo_state_notification_failed", { error });
    }
    this.options.logger.debug("session.todo_state_committed", {
      itemCount: acceptedItems.length,
    });
  }

  recordGoal(goal: KanaGoalSnapshot | undefined, change?: ConversationGoalStateChange): void {
    if (this.detached) return;
    const next: PersistedGoalState =
      goal?.status === "active"
        ? { status: "active", objective: goal.objective }
        : INACTIVE_GOAL_STATE;
    this.goalState = next;
    this.persistSlice(KANA_SESSION_STATE_KEYS.goal, next);
    if (change === "cancelled" && goal) {
      const preview = truncatePreview(goal.objective, MAX_PREVIEW_CHARS);
      this.recordRuntimeNotice(`- Goal ("${preview}"): was cancelled by the user.`);
    }
  }

  // Called inside startRun immediately after startTurn persists the turn.
  flushOnTurnStart(turnId: string): void {
    const journal = this.options.journal;
    if (this.inFlightNoticeCount > 0) {
      this.pendingRuntimeNotices = this.pendingRuntimeNotices.slice(this.inFlightNoticeCount);
      this.inFlightNoticeCount = 0;
      this.dirtyPrePersistState.delete(KANA_SESSION_STATE_KEYS.notices);
      if (journal) {
        this.writeSliceEntry(KANA_SESSION_STATE_KEYS.notices, this.pendingRuntimeNotices, turnId);
      }
    }

    if (!journal) {
      this.pendingClearedState = undefined;
      this.dirtyPrePersistState.clear();
      return;
    }

    if (this.pendingClearedState) {
      for (const [key, value] of this.pendingClearedState) {
        const typedKey = key as KanaSessionStateKey;
        if (this.dirtyPrePersistState.has(typedKey)) continue;
        this.writeSliceEntry(typedKey, value, turnId);
      }
      this.pendingClearedState = undefined;
    }

    if (this.dirtyPrePersistState.size > 0) {
      const pending = [...this.dirtyPrePersistState.entries()];
      this.dirtyPrePersistState.clear();
      for (const [key, value] of pending) {
        this.writeSliceEntry(key, value, turnId);
      }
    }
  }

  collectInheritableForkState(): ReadonlyMap<string, unknown> {
    const inherited = new Map<string, unknown>();
    if (this.todoItems.length > 0) {
      inherited.set(KANA_SESSION_STATE_KEYS.todo, this.todoItems);
    }
    return inherited;
  }

  snapshotLiveState(): ReadonlyMap<string, unknown> {
    const snapshot = new Map<string, unknown>();
    snapshot.set(KANA_SESSION_STATE_KEYS.todo, this.todoItems);
    snapshot.set(
      KANA_SESSION_STATE_KEYS.backgroundJobs,
      serializeBackgroundJobs(this.options.backgroundJobs.context()),
    );
    snapshot.set(
      KANA_SESSION_STATE_KEYS.subagents,
      serializeSubagents(this.options.subagents.context()),
    );
    snapshot.set(
      KANA_SESSION_STATE_KEYS.wakes,
      serializeAgentWakes(this.options.wakeScheduler?.list(this.options.sessionId) ?? []),
    );
    snapshot.set(KANA_SESSION_STATE_KEYS.goal, this.goalState);
    return snapshot;
  }

  // Detach before session teardown cancels live jobs/subagents/wakes so
  // shutdown does not erase active runtime state needed on the next resume.
  detach(): void {
    if (this.detached) return;
    this.detached = true;
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    this.unsubscribes.length = 0;
  }

  private attachListeners(): void {
    this.unsubscribes.push(
      this.options.backgroundJobs.subscribe(() => {
        if (this.detached) return;
        this.persistSlice(
          KANA_SESSION_STATE_KEYS.backgroundJobs,
          serializeBackgroundJobs(this.options.backgroundJobs.context()),
        );
      }),
      this.options.subagents.subscribe(() => {
        if (this.detached) return;
        this.persistSlice(
          KANA_SESSION_STATE_KEYS.subagents,
          serializeSubagents(this.options.subagents.context()),
        );
      }),
    );

    if (this.options.wakeScheduler) {
      const scheduler = this.options.wakeScheduler;
      this.unsubscribes.push(
        scheduler.subscribeState(() => {
          if (this.detached) return;
          this.persistSlice(
            KANA_SESSION_STATE_KEYS.wakes,
            serializeAgentWakes(scheduler.list(this.options.sessionId)),
          );
        }),
      );
    }
  }

  private persistSlice(key: KanaSessionStateKey, value: unknown): void {
    const journal = this.options.journal;
    if (!journal) return;

    const encoded = JSON.stringify(value);
    if (this.lastPersistedJson.get(key) === encoded) {
      this.dirtyPrePersistState.delete(key);
      return;
    }

    // Preserve lazy file creation: hold pre-first-turn updates in memory until
    // startRun creates the session file.
    if (!journal.isPersisted && journal.activeTurnId === undefined) {
      this.dirtyPrePersistState.set(key, value);
      return;
    }

    // Do not write to a resumed session before the user starts a turn if we are
    // still holding uncommitted ephemeral invalidation entries.
    if (this.pendingClearedState && journal.activeTurnId === undefined) {
      this.dirtyPrePersistState.set(key, value);
      return;
    }

    try {
      this.writeSliceEntry(key, value, journal.activeTurnId);
    } catch (error) {
      this.options.logger.warn("session.state_write_failed", {
        stateKey: key,
        error,
      });
    }
  }

  private writeSliceEntry(
    key: KanaSessionStateKey,
    value: unknown,
    turnId: string | undefined,
  ): void {
    const journal = this.options.journal;
    if (!journal) return;
    const encoded = JSON.stringify(value);
    if (this.lastPersistedJson.get(key) === encoded) {
      return;
    }
    const entry = journal.appendState(key, value, turnId === undefined ? {} : { turnId });
    this.lastPersistedJson.set(key, encoded);
    this.options.onStatePersisted?.(entry);
  }
}

function serializeBackgroundJobs(jobs: readonly BackgroundJobSummary[]): PersistedBackgroundJob[] {
  return jobs.map((job) => ({
    id: job.id,
    kind: job.kind,
    label: job.label,
    ...(job.cwd === undefined ? {} : { cwd: job.cwd }),
    status: job.status,
    exitCode: job.exitCode,
  }));
}

function serializeSubagents(subagents: readonly KanaSubagentSummary[]): PersistedSubagent[] {
  return subagents.map((subagent) => ({
    id: subagent.id,
    runNumber: subagent.runNumber,
    profile: subagent.profile,
    label: subagent.label,
    status: subagent.status,
    ...(subagent.terminalReason === undefined ? {} : { terminalReason: subagent.terminalReason }),
  }));
}

function serializeAgentWakes(wakes: readonly WakeEvent[]): PersistedAgentWake[] {
  return wakes
    .filter((wake) => wake.origin === "agent")
    .map((wake) => ({
      id: wake.id,
      dueAt: wake.dueAt.toISOString(),
      message: wake.message,
      ...(wake.key === undefined ? {} : { key: wake.key }),
      ...(wake.everyMinutes === undefined ? {} : { everyMinutes: wake.everyMinutes }),
    }));
}

function parseRuntimeNoticesState(raw: unknown): readonly string[] {
  if (raw === undefined) return [];
  try {
    return parseWithSchema(RUNTIME_NOTICES_SCHEMA, raw, "notices state");
  } catch {
    return [];
  }
}

function parseBackgroundJobsState(raw: unknown): readonly PersistedBackgroundJob[] {
  if (raw === undefined) return [];
  try {
    return parseWithSchema(BACKGROUND_JOBS_SCHEMA, raw, "background-jobs state");
  } catch {
    return [];
  }
}

function parseSubagentsState(raw: unknown): readonly PersistedSubagent[] {
  if (raw === undefined) return [];
  try {
    return parseWithSchema(SUBAGENTS_SCHEMA, raw, "subagents state");
  } catch {
    return [];
  }
}

function parseAgentWakesState(raw: unknown): readonly PersistedAgentWake[] {
  if (raw === undefined) return [];
  try {
    return parseWithSchema(AGENT_WAKES_SCHEMA, raw, "wakes state");
  } catch {
    return [];
  }
}

function parseGoalState(raw: unknown): PersistedGoalState {
  if (raw === undefined) return INACTIVE_GOAL_STATE;
  try {
    return parseWithSchema(GOAL_STATE_SCHEMA, raw, "goal state");
  } catch {
    return INACTIVE_GOAL_STATE;
  }
}

function formatRecoveryLines(input: {
  readonly reason: KanaSessionRecoveryReason;
  readonly jobs: readonly PersistedBackgroundJob[];
  readonly subagents: readonly RecoveredSubagent[];
  readonly wakes: readonly PersistedAgentWake[];
  readonly goal?: { readonly objective: string };
}): string[] {
  const { reason, jobs, subagents, wakes, goal } = input;
  const lines: string[] = [];

  for (const job of jobs) {
    const label = job.label ? ` (${truncatePreview(job.label, MAX_PREVIEW_CHARS)})` : "";
    if (reason === "fork") {
      lines.push(
        `- Background job \`${job.id}\`${label}: belonged to the parent session and was not inherited in this fork.`,
      );
    } else if (isTerminalJobStatus(job.status)) {
      lines.push(
        `- Background job \`${job.id}\`${label}: exited (${formatJobTerminalStatus(job)}) before the previous process ended; its buffered output is no longer available.`,
      );
    } else {
      lines.push(
        `- Background job \`${job.id}\`${label}: no longer active from the previous process; outcome is unknown. Verify any side effects before retrying.`,
      );
    }
  }

  for (const subagent of subagents) {
    const profile = ` (${subagent.profile})`;
    if (reason === "fork") {
      lines.push(
        `- Subagent \`${subagent.id}\`${profile}: belonged to the parent session and was not inherited in this fork.`,
      );
    } else if (
      subagent.status === "running" &&
      subagent.persistedOutcome?.kind === "settled" &&
      subagent.persistedOutcome.outcome === "aborted"
    ) {
      lines.push(
        `- Subagent \`${subagent.id}\`${profile}: was still running when the previous process stopped and was aborted before completion; runtime handle is no longer active. Verify any side effects before spawning a replacement.`,
      );
    } else if (subagent.persistedOutcome?.kind === "settled") {
      const preview = subagent.persistedOutcome.outputPreview
        ? ` Final output: "${subagent.persistedOutcome.outputPreview}".`
        : "";
      lines.push(
        `- Subagent \`${subagent.id}\`${profile}: already ended (${subagent.persistedOutcome.outcome}) before the previous process exited; runtime handle is no longer active.${preview}`,
      );
    } else if (subagent.status !== "running") {
      const detail = subagent.terminalReason
        ? `${subagent.status}, ${subagent.terminalReason}`
        : subagent.status;
      lines.push(
        `- Subagent \`${subagent.id}\`${profile}: already ended (${detail}) before the previous process exited; runtime handle is no longer active.`,
      );
    } else {
      lines.push(
        `- Subagent \`${subagent.id}\`${profile}: no longer active from the previous process; outcome is unknown. Verify any side effects before spawning a replacement.`,
      );
    }
  }

  for (const wake of wakes) {
    const schedule = formatWakeSchedule(wake.dueAt, wake.everyMinutes);
    const descriptor = formatWakeDescriptor(wake.key, wake.message);
    lines.push(
      reason === "fork"
        ? `- Scheduled wake \`${wake.id}\` (${schedule}, ${descriptor}): belonged to the parent session and was not inherited in this fork.`
        : `- Scheduled wake \`${wake.id}\` (${schedule}, ${descriptor}): timer was discarded when the previous process ended.`,
    );
  }

  if (goal) {
    const preview = truncatePreview(goal.objective, MAX_PREVIEW_CHARS);
    lines.push(
      reason === "fork"
        ? `- Goal ("${preview}"): authorization belonged to the parent session and was not inherited in this fork; wait for the user to start a new /goal if needed.`
        : `- Goal ("${preview}"): was active in the previous process and is no longer authorized after resuming; wait for the user to start a new /goal if needed.`,
    );
  }

  return lines;
}

function createRuntimeNoticeMessage(lines: readonly string[]): UserMessage {
  return createUserMessage({
    provenance: { kind: "runtime_notice" },
    content: [
      "[Runtime notice]",
      "The user made the following runtime state changes since the previous turn:",
      ...lines,
    ].join("\n"),
  });
}

function formatWakeSchedule(dueAtIso: string, everyMinutes: number | undefined): string {
  return everyMinutes === undefined
    ? `one-shot due ${dueAtIso}`
    : `repeating every ${everyMinutes}m (next ${dueAtIso})`;
}

function formatWakeDescriptor(key: string | undefined, message: string): string {
  return key ? `key="${key}"` : `"${truncatePreview(message, MAX_PREVIEW_CHARS)}"`;
}

function createRecoveryMessage(
  reason: KanaSessionRecoveryReason,
  lines: readonly string[],
): UserMessage | undefined {
  if (lines.length === 0) return undefined;
  const header = reason === "fork" ? "[Session fork]" : "[Session recovery]";
  const intro =
    reason === "fork"
      ? "This session was forked from a parent session. The following runtime items from the parent session were not inherited:"
      : "This session was resumed in a new Kana process. The following runtime items from the previous process are no longer active:";
  return createUserMessage({
    provenance: { kind: "recovery" },
    content: [header, intro, ...lines].join("\n"),
  });
}

function isTerminalJobStatus(status: BackgroundJobStatus): boolean {
  return status !== "running" && status !== "stopping";
}

function formatJobTerminalStatus(job: PersistedBackgroundJob): string {
  return job.exitCode === null ? job.status : `${job.status}, exit code ${job.exitCode}`;
}

function truncatePreview(value: string, maxChars: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(0, maxChars - 1))}…`;
}
