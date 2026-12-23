import type {
  Agent,
  AgentEvent,
  AgentInboxSnapshot,
  BeforeToolExecutionHook,
  ContextCheckpoint,
} from "@/agent";
import type { Message, MessageId, UserMessage } from "@/core";
import type { BackgroundJobClient } from "@/jobs";
import { createNoopLogger, type Logger } from "@/logging";
import type { KanaGoalSnapshot, KanaGoalUpdate } from "../goal-controller";
import type { KanaSessionMetadata, KanaSessionTimelineEntry } from "../session";
import type { KanaSubagentClient } from "../subagents";
import type { KanaTodoItem, KanaTodoStateChange } from "../todo";
import { createWakeScheduler, type WakeEvent, type WakeScheduler } from "../wake-scheduler";
import {
  type ConversationGoalStateChange,
  ConversationInputCoordinator,
  type ConversationInputDisposition,
  type ConversationInputQueueSnapshot,
  type ConversationInputRunRequest,
  type ConversationInputRunResult,
  type ConversationInputRunSource,
  type ConversationScheduledInputCancellation,
} from "./input-coordinator";

export type {
  ConversationInputDisposition,
  ConversationInputQueueSnapshot,
  ConversationScheduledInputCancellation,
} from "./input-coordinator";

export type ConversationSessionSnapshot = {
  readonly id: string;
  readonly messages: readonly Message[];
  readonly timeline: readonly KanaSessionTimelineEntry[];
  readonly todoState?: readonly KanaTodoItem[];
  readonly contextCheckpoint?: ContextCheckpoint;
};

export type ConversationRunSource = ConversationInputRunSource | "compaction";

export type ConversationRuntimeEvent =
  | {
      readonly type: "run_start";
      readonly source: ConversationRunSource;
      readonly input?: UserMessage;
    }
  | {
      readonly type: "agent_event";
      readonly source: ConversationRunSource;
      readonly event: AgentEvent;
    }
  | {
      readonly type: "run_end";
      readonly source: ConversationRunSource;
      readonly event?: Extract<AgentEvent, { type: "agent_end" }>;
      readonly goal?: KanaGoalSnapshot;
    }
  | {
      readonly type: "run_error";
      readonly source: ConversationRunSource;
      readonly error: unknown;
    }
  | {
      readonly type: "session_changed";
      readonly action: "new" | "fork" | "resume";
      readonly session: ConversationSessionSnapshot;
    }
  | {
      readonly type: "input_queue_changed";
      readonly queue: ConversationInputQueueSnapshot;
    }
  | {
      readonly type: "todo_state_changed";
      readonly source: ConversationRunSource;
      readonly change: KanaTodoStateChange;
    }
  | {
      readonly type: "goal_state_changed";
      change:
        | "started"
        | "round_admitted"
        | "completed"
        | "blocked"
        | "cancelled"
        | "round_limit"
        | "discarded";
      readonly goal: KanaGoalSnapshot;
    };

export type ConversationRuntimeListener = (event: ConversationRuntimeEvent) => void;

export type ConversationAgentIdentity =
  | { id: string; label: string; kind: "main" }
  | { id: string; label: string; kind: "subagent"; profileName: string };

export type ConversationBeforeToolExecutionResult =
  | { type: "continue" }
  | { type: "cancel"; abortRun?: boolean; message?: string; cancelledByUser?: boolean };

type ConversationBeforeToolExecutionHook = (
  request: Parameters<BeforeToolExecutionHook>[0] & { agent: ConversationAgentIdentity },
) => Promise<ConversationBeforeToolExecutionResult> | ConversationBeforeToolExecutionResult;

export type ConversationBoundBeforeToolExecutionHook = (
  request: Parameters<BeforeToolExecutionHook>[0],
) => Promise<ConversationBeforeToolExecutionResult> | ConversationBeforeToolExecutionResult;

type CreateConversationAgentOptions<TConfiguration> = {
  beforeToolExecution: BeforeToolExecutionHook;
  bindBeforeToolExecution: (
    agent: ConversationAgentIdentity,
  ) => ConversationBoundBeforeToolExecutionHook;
  messages?: readonly Message[];
  inbox?: AgentInboxSnapshot;
  sessionId?: string;
  contextCheckpoint?: ContextCheckpoint;
  configuration?: TConfiguration;
  onTodoStateCommitted: (change: KanaTodoStateChange) => void;
  resolveGoal: () => KanaGoalSnapshot | undefined;
  updateGoal: (change: KanaGoalUpdate) => KanaGoalSnapshot;
};

export type ConversationRuntimeOptions<TConfiguration> = {
  initialSession?: ConversationSessionSnapshot;
  // Returns the latest committed timeline for the session.
  getSessionTimeline?: (sessionId: string) => readonly KanaSessionTimelineEntry[];
  createAgent: (options: CreateConversationAgentOptions<TConfiguration>) => Agent;
  createNewSession: () => { id: string };
  forkSession: (
    messages: readonly Message[],
    contextCheckpoint: ContextCheckpoint | undefined,
    prompt: string,
  ) => {
    id: string;
    messages?: readonly Message[];
    contextCheckpoint?: ContextCheckpoint;
    todoState?: readonly KanaTodoItem[];
  };
  loadSession: (sessionId: string) => ConversationSessionSnapshot;
  listSessions?: () => KanaSessionMetadata[];
  deleteSession?: (sessionId: string) => Promise<boolean> | boolean;
  getBackgroundJobs?: (sessionId: string) => BackgroundJobClient | undefined;
  getSubagents?: (sessionId: string) => KanaSubagentClient | undefined;
  onGoalStateChanged?: (
    sessionId: string | undefined,
    goal: KanaGoalSnapshot,
    change: ConversationGoalStateChange,
  ) => void;
  onAgentWakeCancelled?: (sessionId: string | undefined, wake: WakeEvent) => void;
  disposeSession?: (
    sessionId: string,
    source: "session_disposal" | "shutdown",
    foregroundSettled: Promise<void>,
  ) => Promise<void>;
  backgroundJobCompletionRuns?: boolean;
  subagentCompletionRuns?: boolean;
  wakeScheduler?: WakeScheduler;
  scheduledRuns?: boolean;
  canStartQueuedRun?: () => boolean;
  goalMaxRounds: number;
  getLogger?: () => Logger;
};

export class ConversationRuntime<TConfiguration = never> {
  private readonly listeners = new Set<ConversationRuntimeListener>();
  private readonly getLogger: () => Logger;
  private readonly inputCoordinator: ConversationInputCoordinator;
  private agent: Agent;
  private sessionData?: ConversationSessionSnapshot;
  private beforeToolExecution?: ConversationBeforeToolExecutionHook;
  private activeSource?: ConversationRunSource;
  private activeRunGoalId?: string;
  private terminalEvent?: Extract<AgentEvent, { type: "agent_end" }>;
  private changingSession = false;
  private stopping = false;
  private closePromise?: Promise<void>;

  constructor(private readonly options: ConversationRuntimeOptions<TConfiguration>) {
    this.sessionData = options.initialSession;
    this.getLogger = options.getLogger ?? createNoopLogger;
    this.inputCoordinator = new ConversationInputCoordinator({
      wakeScheduler: options.wakeScheduler ?? createWakeScheduler(),
      goalMaxRounds: options.goalMaxRounds,
      scheduledRuns: options.scheduledRuns,
      backgroundJobCompletionRuns: options.backgroundJobCompletionRuns,
      subagentCompletionRuns: options.subagentCompletionRuns,
      getBackgroundJobs: options.getBackgroundJobs,
      getSubagents: options.getSubagents,
      isRunActive: () => this.isRunning,
      canSteer: () => this.canSteer,
      canStartQueuedRun: options.canStartQueuedRun,
      requestRun: (request) => this.executeRun(request),
      onQueueChanged: (queue) => {
        this.emit({ type: "input_queue_changed", queue });
      },
      onAgentWakeCancelled: (wake) => {
        options.onAgentWakeCancelled?.(this.sessionData?.id, wake);
      },
      onGoalChanged: (change, goal, discardReason) => {
        if (change !== "discarded" || discardReason === "agent_reconfigured") {
          options.onGoalStateChanged?.(this.sessionData?.id, goal, change);
        }
        this.emit({
          type: "goal_state_changed",
          change,
          goal,
        });
      },
      getLogger: this.getLogger,
    });
    this.agent = this.buildAgent(this.sessionData?.messages, this.sessionData?.contextCheckpoint);
    this.inputCoordinator.initialize(this.agent, this.sessionData?.id);
  }

  get state(): Agent["state"] {
    return this.agent.state;
  }

  estimateContextTokens(): number | undefined {
    return this.agent.estimateContextTokens();
  }

  getStableContext(): ReturnType<Agent["getStableContext"]> {
    return this.agent.getStableContext();
  }

  get sessionId(): string | undefined {
    return this.sessionData?.id;
  }

  get session(): ConversationSessionSnapshot | undefined {
    const session = this.sessionData;
    if (!session) {
      return undefined;
    }

    const timeline = this.options.getSessionTimeline
      ? this.options.getSessionTimeline(session.id)
      : session.timeline;
    const state = this.agent.state;
    return {
      id: session.id,
      messages: state.messages,
      timeline,
      ...(session.todoState === undefined ? {} : { todoState: session.todoState }),
      contextCheckpoint: state.contextCheckpoint,
    };
  }

  get todoState(): readonly KanaTodoItem[] {
    return this.sessionData?.todoState ?? [];
  }

  get goal(): KanaGoalSnapshot | undefined {
    return this.inputCoordinator.goal;
  }

  get isRunning(): boolean {
    return this.changingSession || this.activeSource !== undefined || this.agent.state.isRunning;
  }

  get canSteer(): boolean {
    return (
      this.activeSource !== undefined &&
      this.activeSource !== "compaction" &&
      this.agent.state.isRunning
    );
  }

  get inputQueue(): ConversationInputQueueSnapshot {
    return this.inputCoordinator.queue;
  }

  setBeforeToolExecution(hook: ConversationBeforeToolExecutionHook): void {
    this.beforeToolExecution = hook;
  }

  subscribe(listener: ConversationRuntimeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async submit(
    input: UserMessage,
    source: Exclude<ConversationRunSource, "compaction"> = "user",
  ): Promise<void> {
    this.assertCanStartRun();
    const result = await this.inputCoordinator.submit(input, source);
    if (result.type === "failed") {
      throw result.error;
    }
  }

  async startGoal(objective: string): Promise<KanaGoalSnapshot> {
    this.assertCanStartRun();
    const { goal, input } = this.inputCoordinator.startGoal(objective);
    await this.submit(input, "goal");
    return this.inputCoordinator.goal ?? goal;
  }

  async compact(): Promise<ContextCheckpoint> {
    this.assertCanStartRun();
    this.activeSource = "compaction";
    this.emit({ type: "run_start", source: "compaction" });
    this.getLogger().info("conversation.compaction_started");
    const unsubscribe = this.agent.subscribe((event) => {
      this.handleAgentEvent(event);
    });

    try {
      const checkpoint = await this.agent.compact();
      this.emit({ type: "run_end", source: "compaction" });
      this.getLogger().info("conversation.compaction_completed", {
        reason: checkpoint.reason,
        beforeTokens: checkpoint.beforeTokens,
        estimatedAfterTokens: checkpoint.estimatedAfterTokens,
        compactedMessageCount: checkpoint.compactedMessageCount,
      });
      return checkpoint;
    } catch (error) {
      this.emit({ type: "run_error", source: "compaction", error });
      this.getLogger().error("conversation.compaction_failed", { error });
      throw error;
    } finally {
      unsubscribe();
      this.activeSource = undefined;
      this.inputCoordinator.notifyRunSettled();
    }
  }

  reconfigure(configuration?: TConfiguration): void {
    this.assertIdle("reconfigure the conversation");
    this.replaceAgent(this.agent.state.messages, this.agent.state.contextCheckpoint, configuration);
    this.inputCoordinator.discardGoal("agent_reconfigured");
    const { provider, model } = this.agent.state.model.metadata;
    this.getLogger().info("conversation.agent_reconfigured", { provider, model });
  }

  async startNewSession(): Promise<ConversationSessionSnapshot> {
    this.assertIdle("start a new session");
    const created = this.options.createNewSession();
    const session: ConversationSessionSnapshot = {
      id: created.id,
      messages: [],
      timeline: [],
      todoState: [],
    };
    await this.replaceSession("new", session);
    return this.session as ConversationSessionSnapshot;
  }

  async forkSession(prompt: string): Promise<ConversationSessionSnapshot> {
    this.assertIdle("fork the session");
    const state = this.agent.state;
    const created = this.options.forkSession(state.messages, state.contextCheckpoint, prompt);
    const session: ConversationSessionSnapshot = {
      id: created.id,
      messages: created.messages ?? state.messages,
      timeline: [],
      todoState: created.todoState ?? this.sessionData?.todoState ?? [],
      contextCheckpoint:
        "contextCheckpoint" in created ? created.contextCheckpoint : state.contextCheckpoint,
    };
    await this.replaceSession("fork", session);
    return this.session as ConversationSessionSnapshot;
  }

  async resumeSession(sessionId: string): Promise<ConversationSessionSnapshot> {
    this.assertIdle("resume a session");
    if (sessionId === this.sessionId) {
      throw new Error(`Session ${sessionId} is already the current session.`);
    }
    const session = this.options.loadSession(sessionId);
    await this.replaceSession("resume", session);
    return this.session as ConversationSessionSnapshot;
  }

  listSessions(): KanaSessionMetadata[] {
    const currentSessionId = this.sessionId;
    return (this.options.listSessions?.() ?? []).filter(
      (session) => session.id !== currentSessionId,
    );
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    if (sessionId === this.sessionId) {
      return false;
    }
    return (await this.options.deleteSession?.(sessionId)) ?? false;
  }

  /** Stops goal continuation without interrupting the current round. */
  cancelGoal(): boolean {
    return this.inputCoordinator.cancelGoal();
  }

  abort(): void {
    this.inputCoordinator.cancelGoal();
    this.agent.abort();
  }

  waitForIdle(): Promise<void> {
    return this.agent.waitForIdle();
  }

  notifyCanStartQueuedRun(): void {
    this.inputCoordinator.notifyCanStartRun();
  }

  queueInput(input: UserMessage): MessageId {
    return this.inputCoordinator.queueInput(input);
  }

  scheduleInput(
    afterMinutes: number,
    message: string,
    options?: { readonly repeat?: boolean },
  ): WakeEvent {
    return this.inputCoordinator.scheduleInput(afterMinutes, message, options);
  }

  cancelScheduledInput(id: string): ConversationScheduledInputCancellation {
    return this.inputCoordinator.cancelScheduledInput(id);
  }

  async steer(input: UserMessage): Promise<ConversationInputDisposition> {
    return this.inputCoordinator.steer(input);
  }

  close(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = this.closeInternal();
    }
    return this.closePromise;
  }

  private async closeInternal(): Promise<void> {
    this.stopping = true;
    const backgroundJobs = this.inputCoordinator.backgroundJobClient;
    const subagents = this.inputCoordinator.subagentClient;
    this.inputCoordinator.prepareForShutdown();
    this.agent.abort();
    await this.disposeHostedSession(
      this.sessionData?.id,
      "shutdown",
      this.agent.waitForIdle(),
      backgroundJobs,
      subagents,
    );
    this.inputCoordinator.finishShutdown();
    this.listeners.clear();
    this.getLogger().info("conversation.closed");
  }

  private buildAgent(
    messages?: readonly Message[],
    contextCheckpoint?: ContextCheckpoint,
    configuration?: TConfiguration,
    sessionId = this.sessionData?.id,
    inbox?: AgentInboxSnapshot,
  ): Agent {
    const bindBeforeToolExecution =
      (agent: ConversationAgentIdentity): ConversationBoundBeforeToolExecutionHook =>
      (request) =>
        this.beforeToolExecution?.({ ...request, agent }) ?? {
          type: "cancel",
          abortRun: true,
          message: "Tool approval is unavailable.",
        };
    const mainAgent = {
      id: sessionId === undefined ? "main:temporary" : `main:${sessionId}`,
      label: "main",
      kind: "main",
    } satisfies ConversationAgentIdentity;
    return this.options.createAgent({
      beforeToolExecution: bindBeforeToolExecution(mainAgent),
      bindBeforeToolExecution,
      messages,
      inbox,
      sessionId,
      contextCheckpoint,
      configuration,
      onTodoStateCommitted: (change) => this.handleTodoStateCommitted(sessionId, change),
      resolveGoal: () => this.inputCoordinator.resolveGoal(this.activeRunGoalId),
      updateGoal: (change) => this.inputCoordinator.updateGoal(change),
    });
  }

  private handleTodoStateCommitted(
    sessionId: string | undefined,
    change: KanaTodoStateChange,
  ): void {
    const source = this.activeSource;
    if (!source || !this.sessionData || sessionId !== this.sessionData.id) {
      return;
    }

    this.sessionData = { ...this.sessionData, todoState: change.items };
    this.emit({
      type: "todo_state_changed",
      source,
      change,
    });
  }

  private replaceAgent(
    messages?: readonly Message[],
    contextCheckpoint?: ContextCheckpoint,
    configuration?: TConfiguration,
  ): void {
    const previousAgent = this.agent;
    const nextAgent = this.buildAgent(
      messages,
      contextCheckpoint,
      configuration,
      this.sessionData?.id,
      this.agent.inbox,
    );

    this.agent = nextAgent;
    this.inputCoordinator.replaceAgent(nextAgent);
    previousAgent.abort();
  }

  private async replaceSession(
    action: Extract<ConversationRuntimeEvent, { type: "session_changed" }>["action"],
    session: ConversationSessionSnapshot,
  ): Promise<void> {
    // Build against the candidate session before mutating runtime state. A
    // provider/configuration failure must leave the current Agent usable.
    const nextSession = session;
    let nextAgent: Agent;
    try {
      nextAgent = this.buildAgent(
        nextSession.messages,
        nextSession.contextCheckpoint,
        undefined,
        nextSession.id,
      );
    } catch (error) {
      // The host registered the candidate before construction; disposing it
      // releases session ownership that would otherwise last until shutdown.
      await this.options
        .disposeSession?.(nextSession.id, "session_disposal", Promise.resolve())
        .catch((disposalError: unknown) => {
          this.getLogger().warn("conversation.session_candidate_disposal_failed", {
            error: disposalError,
          });
        });
      throw error;
    }
    const previousAgent = this.agent;
    const previousJobs = this.inputCoordinator.backgroundJobClient;
    const previousSubagents = this.inputCoordinator.subagentClient;
    const previousSessionId = this.sessionData?.id;
    this.changingSession = true;
    this.inputCoordinator.beginSessionChange();
    try {
      await this.disposeHostedSession(
        previousSessionId,
        "session_disposal",
        previousAgent.waitForIdle(),
        previousJobs,
        previousSubagents,
      );
    } catch (error) {
      // Disposal closes the previous session's Jobs, subagents, and ownership
      // before it can fail, so there is nothing to roll back to.
      this.getLogger().warn("conversation.session_disposal_failed", { error });
    } finally {
      this.changingSession = false;
    }
    if (this.stopping) {
      nextAgent.abort();
      await this.disposeHostedSession(
        nextSession.id,
        "shutdown",
        nextAgent.waitForIdle(),
        this.options.getBackgroundJobs?.(nextSession.id),
        this.options.getSubagents?.(nextSession.id),
      );
      throw new Error("Conversation runtime stopped while changing sessions.");
    }
    this.inputCoordinator.cancelCurrentSessionInputs();
    this.sessionData = nextSession;
    this.agent = nextAgent;
    this.inputCoordinator.adoptSession(nextAgent, nextSession.id);
    previousAgent.abort();
    this.emit({
      type: "session_changed",
      action,
      session: this.session as ConversationSessionSnapshot,
    });
    this.inputCoordinator.emitCurrentQueue();
    this.getLogger().info("conversation.session_changed", { action });
  }

  private async disposeHostedSession(
    sessionId: string | undefined,
    source: "session_disposal" | "shutdown",
    foregroundSettled: Promise<void>,
    backgroundJobs: BackgroundJobClient | undefined,
    subagents: KanaSubagentClient | undefined,
  ): Promise<void> {
    if (sessionId !== undefined && this.options.disposeSession) {
      await this.options.disposeSession(sessionId, source, foregroundSettled);
      return;
    }
    await Promise.all([
      foregroundSettled,
      backgroundJobs?.close(source) ?? Promise.resolve(),
      subagents?.close(source) ?? Promise.resolve(),
    ]);
  }

  private async executeRun(
    request: ConversationInputRunRequest,
  ): Promise<ConversationInputRunResult> {
    const { source, input, prompt } = request;
    this.assertCanStartRun();
    this.activeSource = source;
    this.activeRunGoalId = this.inputCoordinator.activeGoal?.id;
    this.terminalEvent = undefined;
    this.emit({
      type: "run_start",
      source,
      input,
    });
    this.getLogger().info("conversation.run_started", { source });

    // Agent awaits listeners before assembling the next prompt; consuming its
    // event stream here could acknowledge completion after model I/O starts.
    const unsubscribeCommittedInputs = this.agent.subscribe((event) => {
      if (event.type === "agent_start") {
        this.inputCoordinator.observeRunInputs(prompt);
      } else {
        this.inputCoordinator.observeAgentEvent(event);
      }
    });

    try {
      const stream = this.agent.stream(prompt);
      for await (const event of stream) {
        this.handleAgentEvent(event);
      }
      await stream.result();

      const terminalEvent = this.readTerminalEvent();
      if (!terminalEvent) {
        throw new Error("Conversation run finished without an agent_end event.");
      }
      if (
        source === "goal" &&
        (terminalEvent.reason === "error" || terminalEvent.reason === "aborted")
      ) {
        this.inputCoordinator.blockGoal(`The goal run ended with ${terminalEvent.reason}.`);
      }
      const runGoal = this.inputCoordinator.goalForRun(this.activeRunGoalId);
      this.emit({
        type: "run_end",
        source,
        event: terminalEvent,
        ...(runGoal === undefined ? {} : { goal: runGoal }),
      });
      this.getLogger().info("conversation.run_completed", {
        source,
        outcome: terminalEvent.reason,
      });
      return { type: "completed", event: terminalEvent };
    } catch (error) {
      if (source === "goal") {
        this.inputCoordinator.blockGoal("The goal run failed before it could continue.");
      }
      this.emit({ type: "run_error", source, error });
      this.getLogger().error("conversation.run_failed", { source, error });
      return { type: "failed", error };
    } finally {
      unsubscribeCommittedInputs();
      this.activeSource = undefined;
      this.activeRunGoalId = undefined;
      this.terminalEvent = undefined;
    }
  }

  private handleAgentEvent(event: AgentEvent): void {
    const source = this.activeSource;
    if (!source) {
      return;
    }
    if (event.type === "agent_end") {
      this.terminalEvent = event;
    }
    this.emit({
      type: "agent_event",
      source,
      event,
    });
  }

  private readTerminalEvent(): Extract<AgentEvent, { type: "agent_end" }> | undefined {
    return this.terminalEvent;
  }

  private assertCanStartRun(): void {
    if (this.stopping) {
      throw new Error("Conversation runtime is stopping.");
    }
    this.assertIdle("start another run");
  }

  private assertIdle(operation: string): void {
    if (this.changingSession) {
      throw new Error(`Cannot ${operation} while the conversation session is changing.`);
    }
    if (this.isRunning) {
      throw new Error(`Cannot ${operation} while a conversation run is active.`);
    }
  }

  private emit(event: ConversationRuntimeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.getLogger().warn("conversation.listener_failed", {
          eventType: event.type,
          error,
        });
      }
    }
  }
}
