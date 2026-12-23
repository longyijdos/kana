import path from "node:path";
import type { AgentConfig, AgentJournal, ContextCheckpoint } from "@/agent";
import type { Message } from "@/core";
import { type BackgroundJobClient, BackgroundJobManager } from "@/jobs";
import { createNoopLogger, createSessionLogger, type Logger, type LogLevel } from "@/logging";
import {
  auditKanaSessionArtifacts,
  cleanupOrphanedKanaSessionArtifacts,
  collectKanaSessionArtifactReferences,
  createPersistentKanaArtifactStore,
  createTemporaryKanaSessionArtifactStore,
  deleteUnreferencedKanaArtifacts,
  type KanaArtifactCleanupResult,
  type KanaSessionArtifactStore,
} from "../artifacts";
import type { KanaGoalSnapshot } from "../goal-controller";
import { formatKanaMemoryForPrompt } from "../memory";
import { getKanaSessionLogPath } from "../path";
import {
  acquireKanaSessionOwnership,
  createKanaSession,
  createKanaSessionJournal,
  deleteKanaSession,
  type KanaSessionMetadata,
  type KanaSessionOwnership,
  type LoadKanaSessionResult,
  listKanaSessions,
  openKanaSession,
} from "../session";
import { type KanaSubagentClient, KanaSubagentManager } from "../subagents";
import type { KanaTodoItem, KanaTodoStateChange } from "../todo";
import { KanaUserTaskManager } from "../user-tasks";
import type { WakeScheduler } from "../wake-scheduler";
import {
  createSessionAgentJournal,
  createSessionStateJournalSink,
  type JournaledHostedSession,
} from "./session-journal-adapter";
import {
  type KanaSessionRecoveryReason,
  KanaSessionStateController,
  planKanaSessionRecovery,
  resolveCommittedSessionStateToolResult,
} from "./session-state";

type HostedSessionSelection =
  | { type: "new" }
  | { type: "resume"; sessionId: string }
  | { type: "none" };

type HostedSessionIdentity = {
  id: string;
  cacheAffinityId: string;
  cwd: string;
  persistent: boolean;
};

export type HostedSessionAgentBinding = {
  session?: HostedSessionIdentity;
  logger: Logger;
  messages?: readonly Message[];
  contextCheckpoint?: ContextCheckpoint;
  artifactStore?: KanaSessionArtifactStore;
  backgroundJobs?: BackgroundJobClient;
  subagents?: KanaSubagentClient;
  userTasks?: KanaUserTaskManager;
  resolveLeadingMessages?: AgentConfig["resolveLeadingMessages"];
  journal?: AgentJournal;
  resolveMemoryPrompt?: () => string | undefined;
  resolveTodoState?: () => readonly KanaTodoItem[];
  commitTodoState: (change: KanaTodoStateChange) => void;
};

type HostedSessionDisposalSource = "session_disposal" | "shutdown";

type HostedSessionRegistryOptions = {
  env: NodeJS.ProcessEnv;
  // False in clean mode: sessions stay in memory and write no journal, log,
  // artifacts, or accounting.
  persistent: boolean;
  logLevel: LogLevel;
  getBackgroundJobMaxConcurrent: () => number;
  getSubagentMaxLive: () => number;
  isMemoryEnabled: () => boolean;
  enableUserTasks: boolean;
  wakeScheduler?: WakeScheduler;
};

type HostedSession = JournaledHostedSession & {
  artifactStore: KanaSessionArtifactStore;
  backgroundJobs: BackgroundJobClient;
  subagents: KanaSubagentClient;
  userTasks: KanaUserTaskManager;
  state: KanaSessionStateController;
  disposal?: Promise<void>;
  artifactCleanup?: Promise<void>;
};

export class HostedSessionRegistry {
  private readonly backgroundJobManager = new BackgroundJobManager();
  private readonly subagentManager = new KanaSubagentManager();
  private readonly sessions = new Map<string, HostedSession>();
  private readonly hostedSessions = new Set<HostedSession>();
  private readonly pendingDisposals = new Map<string, HostedSession[]>();
  private activeSession?: HostedSession;
  private resumableSessionId?: string;

  constructor(private readonly options: HostedSessionRegistryOptions) {}

  get resumeSessionId(): string | undefined {
    return this.resumableSessionId;
  }

  get activeId(): string | undefined {
    return this.activeSession?.data.metadata.id;
  }

  initialize(selection: HostedSessionSelection): LoadKanaSessionResult | undefined {
    const initialSession = this.loadInitialSession(selection);
    if (this.options.persistent) {
      this.logArtifactCleanup(
        initialSession?.logger,
        "orphan_cleanup",
        cleanupOrphanedKanaSessionArtifacts({
          cwd: process.cwd(),
          env: this.options.env,
          retainedLocators: this.collectRetainedArtifactLocators(),
        }),
      );
    }
    return initialSession === undefined ? undefined : initialSession.data;
  }

  getLogger(): Logger {
    return this.activeSession?.logger ?? createNoopLogger();
  }

  getSessionTimeline(sessionId: string): LoadKanaSessionResult["timeline"] {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Kana conversation host has no session ${sessionId}.`);
    }
    return session.data.timeline;
  }

  getBackgroundJobs(sessionId: string): BackgroundJobClient | undefined {
    return this.sessions.get(sessionId)?.backgroundJobs;
  }

  getSubagents(sessionId: string): KanaSubagentClient | undefined {
    return this.sessions.get(sessionId)?.subagents;
  }

  getUserTasks(sessionId: string): KanaUserTaskManager | undefined {
    return this.sessions.get(sessionId)?.userTasks;
  }

  recordGoalState(sessionId: string | undefined, goal: KanaGoalSnapshot): void {
    if (sessionId === undefined) return;
    this.sessions.get(sessionId)?.state.recordGoal(goal);
  }

  getActiveSession(): HostedSessionIdentity | undefined {
    return this.activeSession === undefined ? undefined : this.identityOf(this.activeSession);
  }

  createAgentBinding(
    sessionId: string | undefined,
    onTodoStateCommitted?: (change: KanaTodoStateChange) => void,
  ): HostedSessionAgentBinding {
    if (sessionId === undefined) {
      return {
        logger: createNoopLogger(),
        commitTodoState: () => {
          throw new Error("Cannot update todo state without an active session.");
        },
      };
    }

    const hostedSession = this.sessions.get(sessionId);
    if (!hostedSession) {
      throw new Error(`Kana conversation host has no session ${sessionId}.`);
    }

    return {
      session: this.identityOf(hostedSession),
      logger: hostedSession.logger,
      messages: hostedSession.data.messages,
      contextCheckpoint: hostedSession.data.contextCheckpoint,
      artifactStore: hostedSession.artifactStore,
      backgroundJobs: hostedSession.backgroundJobs,
      subagents: hostedSession.subagents,
      userTasks: hostedSession.userTasks,
      resolveLeadingMessages: () => hostedSession.state.resolveLeadingMessages(),
      journal:
        hostedSession.journal === undefined
          ? undefined
          : createSessionAgentJournal(
              hostedSession,
              hostedSession.journal,
              (id) => {
                this.resumableSessionId = id;
              },
              () => this.readCompactionMemoryPrompt(hostedSession.data.metadata.cwd),
              (runId) => hostedSession.state.flushOnTurnStart(runId),
            ),
      resolveMemoryPrompt: () => hostedSession.data.memoryPrompt,
      resolveTodoState: () => hostedSession.state.todoState,
      commitTodoState: (change) => hostedSession.state.commitTodo(change, onTodoStateCommitted),
    };
  }

  activate(sessionId: string | undefined): void {
    const nextSession = sessionId === undefined ? undefined : this.sessions.get(sessionId);
    if (this.activeSession && this.activeSession !== nextSession) {
      const pending = this.pendingDisposals.get(this.activeSession.data.metadata.id) ?? [];
      pending.push(this.activeSession);
      this.pendingDisposals.set(this.activeSession.data.metadata.id, pending);
    }
    this.activeSession = nextSession;
  }

  createNewSession(): { id: string } {
    const memoryPrompt = this.readInitialMemoryPrompt(process.cwd());
    const hosted = this.registerSession({
      metadata: this.createSessionMetadata(undefined, undefined, memoryPrompt),
      messages: [],
      timeline: [],
      state: new Map(),
      memoryPrompt,
    });
    hosted.logger.info("session.created");
    return { id: hosted.data.metadata.id };
  }

  forkSession(
    messages: readonly Message[],
    contextCheckpoint: ContextCheckpoint | undefined,
    prompt: string,
  ): {
    id: string;
    messages: readonly Message[];
    contextCheckpoint?: ContextCheckpoint;
    todoState: readonly KanaTodoItem[];
  } {
    this.assertForkingAvailable();
    let source = this.activeSession;
    if (!source) {
      const initialMemoryPrompt = this.readInitialMemoryPrompt(process.cwd());
      source = this.registerSession({
        metadata: this.createSessionMetadata(undefined, undefined, initialMemoryPrompt),
        messages: [],
        timeline: [],
        state: new Map(),
        memoryPrompt: initialMemoryPrompt,
      });
    }
    const cacheAffinityId = source.data.metadata.cacheAffinityId ?? source.data.metadata.id;
    const metadata = this.createSessionMetadata(
      source.data.metadata.path,
      prompt,
      source.data.memoryPrompt,
      cacheAffinityId,
    );
    const inheritedState = source.state.collectInheritableForkState();
    const forkSourceState = source.state.snapshotLiveState();
    const hosted = this.registerSession(
      {
        metadata,
        messages,
        timeline: [],
        state: inheritedState,
        contextCheckpoint,
        memoryPrompt: source.data.memoryPrompt,
      },
      { recoveryReason: "fork", forkSourceState },
    );
    if (this.options.persistent) {
      hosted.pendingForkMessages = messages;
      hosted.pendingForkCheckpoint =
        contextCheckpoint === undefined
          ? undefined
          : {
              ...contextCheckpoint,
              baseCompactionId: undefined,
            };
      hosted.pendingForkState = inheritedState;
    }
    hosted.logger.info("session.forked", {
      sourceSessionId: source.data.metadata.id,
    });
    return {
      id: hosted.data.metadata.id,
      messages,
      contextCheckpoint,
      todoState: hosted.state.todoState,
    };
  }

  loadSession(sessionId: string): LoadKanaSessionResult {
    this.assertSavedSessionsAvailable();
    const hosted = this.registerOpenedSession(sessionId);
    this.logLoadedSession(hosted, "session.resumed");
    return hosted.data;
  }

  listSessions(): KanaSessionMetadata[] {
    if (!this.options.persistent) {
      return [];
    }
    return listKanaSessions({ cwd: process.cwd(), env: this.options.env });
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    this.assertSavedSessionsAvailable();
    const hosted = this.sessions.get(sessionId);
    // Local records own the session until disposed, so they settle first and
    // release ownership; deletion then rejects only another process's owner.
    const disposals = await Promise.allSettled(
      [...this.hostedSessions]
        .filter((session) => session.data.metadata.id === sessionId)
        .map((session) => this.disposeHostedRecord(session, "session_disposal")),
    );
    for (const disposal of disposals) {
      if (disposal.status === "rejected") {
        (hosted?.logger ?? this.getLogger()).warn("session.cleanup_failed", {
          phase: "session_delete",
          error: disposal.reason,
        });
      }
    }
    const cwd = hosted?.data.metadata.cwd ?? process.cwd();
    const collected = collectKanaSessionArtifactReferences({
      sessionId,
      cwd,
      env: this.options.env,
    });
    const candidateArtifacts = new Set(collected.candidates);
    for (const message of hosted?.data.messages ?? []) {
      if (message.role === "tool" && message.artifact) {
        candidateArtifacts.add(path.resolve(message.artifact.locator));
      }
    }
    const deleted = deleteKanaSession(sessionId, {
      cwd: process.cwd(),
      env: this.options.env,
    });
    if (!deleted) {
      return false;
    }

    const cleanup = deleteUnreferencedKanaArtifacts({
      candidates: [...candidateArtifacts],
      retainedLocators: this.collectRetainedArtifactLocators(),
      cwd,
      env: this.options.env,
    });
    this.logArtifactCleanup(hosted?.logger ?? this.getLogger(), "session_delete", {
      removedFileCount: cleanup.removedFileCount,
      failures: [...collected.failures, ...cleanup.failures],
    });
    this.sessions.delete(sessionId);
    this.pendingDisposals.delete(sessionId);
    if (this.activeSession?.data.metadata.id === sessionId) {
      this.activeSession = undefined;
    }
    return true;
  }

  async disposeSession(
    sessionId: string,
    source: HostedSessionDisposalSource,
    foregroundSettled: Promise<void> = Promise.resolve(),
  ): Promise<void> {
    const session = this.takePendingDisposal(sessionId) ?? this.sessions.get(sessionId);
    if (!session) {
      await foregroundSettled;
      return;
    }
    await this.disposeHostedRecord(session, source, foregroundSettled);
  }

  private async disposeHostedRecord(
    session: HostedSession,
    source: HostedSessionDisposalSource,
    foregroundSettled: Promise<void> = Promise.resolve(),
  ): Promise<void> {
    if (!session.disposal) {
      session.disposal = this.disposeHostedSession(session, source, foregroundSettled);
    } else {
      await foregroundSettled;
    }
    try {
      await session.disposal;
    } finally {
      this.releaseOwnership(session);
      if (source === "session_disposal") {
        await this.cleanupArtifactStore(session, source);
        this.hostedSessions.delete(session);
        const sessionId = session.data.metadata.id;
        if (this.sessions.get(sessionId) === session) {
          this.sessions.delete(sessionId);
        }
        if (this.activeSession === session) {
          this.activeSession = undefined;
        }
      }
    }
  }

  async close(foregroundSettled: Promise<void> = Promise.resolve()): Promise<void> {
    const sessions = [...this.hostedSessions];
    for (const session of sessions) {
      session.state.detach();
    }
    try {
      await Promise.all([
        this.backgroundJobManager.close(),
        this.subagentManager.close(),
        foregroundSettled,
      ]);
    } finally {
      for (const session of sessions) {
        session.userTasks.close();
        this.releaseOwnership(session);
      }
      await Promise.all(sessions.map((session) => this.cleanupArtifactStore(session, "shutdown")));
      this.hostedSessions.clear();
      this.sessions.clear();
      this.pendingDisposals.clear();
      this.activeSession = undefined;
    }
  }

  private loadInitialSession(selection: HostedSessionSelection): HostedSession | undefined {
    if (selection.type === "none") {
      return undefined;
    }
    if (selection.type === "resume") {
      this.assertSavedSessionsAvailable();
      const hosted = this.registerOpenedSession(selection.sessionId);
      this.resumableSessionId = hosted.data.metadata.id;
      this.logLoadedSession(hosted, "session.started", { resumed: true });
      return hosted;
    }

    const memoryPrompt = this.readInitialMemoryPrompt(process.cwd());
    const hosted = this.registerSession({
      metadata: this.createSessionMetadata(undefined, undefined, memoryPrompt),
      messages: [],
      timeline: [],
      state: new Map(),
      memoryPrompt,
    });
    hosted.logger.info("session.started", {
      resumed: false,
      persistent: this.options.persistent,
    });
    return hosted;
  }

  private registerOpenedSession(sessionId: string): HostedSession {
    const { session, ownership } = openKanaSession(sessionId, {
      cwd: process.cwd(),
      env: this.options.env,
      recoverInterruptedTurn: ({ metadata, state }) => {
        const plan = planKanaSessionRecovery({
          reason: "resume",
          state,
          sessionId: metadata.id,
          cwd: metadata.cwd,
          env: this.options.env,
          userTasksEnabled: this.options.enableUserTasks,
        });
        return {
          resolveCommittedToolResult: resolveCommittedSessionStateToolResult,
          extraRecoveryLines: plan.lines,
          postRecoveryState: plan.clearedEphemeralState,
        };
      },
    });
    return this.registerSession(session, {
      openedOwnership: ownership,
      recoveryReason: "resume",
    });
  }

  private registerSession(
    data: LoadKanaSessionResult,
    options: {
      readonly openedOwnership?: KanaSessionOwnership;
      readonly recoveryReason?: KanaSessionRecoveryReason;
      readonly forkSourceState?: ReadonlyMap<string, unknown>;
    } = {},
  ): HostedSession {
    const ownership =
      options.openedOwnership ??
      (this.options.persistent ? acquireKanaSessionOwnership(data.metadata) : undefined);
    try {
      return this.createHostedSession(data, ownership, options);
    } catch (error) {
      ownership?.release();
      throw error;
    }
  }

  private createHostedSession(
    data: LoadKanaSessionResult,
    ownership: KanaSessionOwnership | undefined,
    options: {
      readonly recoveryReason?: KanaSessionRecoveryReason;
      readonly forkSourceState?: ReadonlyMap<string, unknown>;
    } = {},
  ): HostedSession {
    const { persistent } = this.options;
    const { recoveryReason, forkSourceState } = options;
    const logger = persistent
      ? createSessionLogger({
          path: getKanaSessionLogPath(data.metadata.id, {
            cwd: data.metadata.cwd,
            env: this.options.env,
          }),
          sessionId: data.metadata.id,
          level: this.options.logLevel,
        })
      : createNoopLogger();
    const userTasks = new KanaUserTaskManager();
    const backgroundJobs = this.backgroundJobManager.bind(
      this.backgroundJobManager.createOwner(data.metadata.id),
      {
        maxConcurrent: this.options.getBackgroundJobMaxConcurrent(),
        logger,
      },
    );
    const subagents = this.subagentManager.bind(
      this.subagentManager.createOwner({
        sessionId: data.metadata.id,
        cwd: data.metadata.cwd,
        persistent,
      }),
      {
        maxLive: this.options.getSubagentMaxLive(),
        logger,
      },
    );

    const recoveryPlan =
      recoveryReason === undefined
        ? undefined
        : planKanaSessionRecovery({
            reason: recoveryReason,
            state: recoveryReason === "fork" ? (forkSourceState ?? new Map()) : data.state,
            ...(recoveryReason === "resume"
              ? {
                  sessionId: data.metadata.id,
                  cwd: data.metadata.cwd,
                  env: this.options.env,
                  userTasksEnabled: this.options.enableUserTasks,
                  skipUnavailableUserTasks: data.recoveredInterruptedTurn !== undefined,
                }
              : {
                  userTasksEnabled: false,
                }),
          });
    if (
      recoveryPlan &&
      (recoveryPlan.jobs.length > 0 ||
        recoveryPlan.subagents.length > 0 ||
        recoveryPlan.wakes.length > 0 ||
        recoveryPlan.goal !== undefined ||
        recoveryPlan.revivableUserTasks.length > 0 ||
        recoveryPlan.unavailableUserTasks.length > 0)
    ) {
      logger.info("session.runtime_state_recovered", {
        reason: recoveryPlan.reason,
        staleJobCount: recoveryPlan.jobs.length,
        staleSubagentCount: recoveryPlan.subagents.length,
        settledSubagentCount: recoveryPlan.subagents.filter(
          (item) => item.persistedOutcome?.kind === "settled" || item.status !== "running",
        ).length,
        staleWakeCount: recoveryPlan.wakes.length,
        staleGoal: recoveryPlan.goal !== undefined,
        restoredUserTaskCount: recoveryPlan.revivableUserTasks.length,
        unavailableUserTaskCount: recoveryPlan.unavailableUserTasks.length,
      });
    }

    const journal = persistent ? createKanaSessionJournal(data.metadata, data.timeline) : undefined;
    // Temporary sessions retain normal identity but use process-scoped storage
    // so runtime correlation works without crossing the clean-mode boundary.
    const hosted: HostedSession = {
      data,
      artifactStore: persistent
        ? createPersistentKanaArtifactStore({
            cwd: data.metadata.cwd,
            env: this.options.env,
          })
        : createTemporaryKanaSessionArtifactStore(),
      backgroundJobs,
      subagents,
      userTasks,
      state: undefined as unknown as KanaSessionStateController,
      ...(journal ? { journal } : {}),
      ownership,
      logger,
    };
    hosted.state = new KanaSessionStateController({
      sessionId: data.metadata.id,
      initialPersistedState: data.state,
      backgroundJobs,
      subagents,
      userTasks,
      wakeScheduler: this.options.wakeScheduler,
      journal: journal ? createSessionStateJournalSink(hosted, journal) : undefined,
      logger,
      ...(recoveryPlan ? { initialRecovery: recoveryPlan } : {}),
    });
    this.sessions.set(hosted.data.metadata.id, hosted);
    this.hostedSessions.add(hosted);
    if (persistent) {
      const audit = auditKanaSessionArtifacts({
        messages: hosted.data.messages,
        cwd: hosted.data.metadata.cwd,
        env: this.options.env,
      });
      if (audit.missingCount > 0 || audit.invalidCount > 0) {
        hosted.logger.warn("session.artifact_references_invalid", {
          artifactCount: audit.artifactCount,
          missingCount: audit.missingCount,
          invalidCount: audit.invalidCount,
        });
      }
    }
    return hosted;
  }

  private async disposeHostedSession(
    session: HostedSession,
    source: HostedSessionDisposalSource,
    foregroundSettled: Promise<void>,
  ): Promise<void> {
    session.state.detach();
    const settlements = await Promise.allSettled([
      session.backgroundJobs.close(source),
      session.subagents.close(source),
      foregroundSettled,
    ]);
    session.userTasks.close();
    const failure = settlements.find((settlement) => settlement.status === "rejected");
    if (failure?.status === "rejected") {
      throw failure.reason;
    }
  }

  private releaseOwnership(session: HostedSession): void {
    const { ownership } = session;
    session.ownership = undefined;
    try {
      ownership?.release();
    } catch (error) {
      session.logger.warn("session.ownership_release_failed", { error });
    }
  }

  private cleanupArtifactStore(
    session: HostedSession,
    source: HostedSessionDisposalSource,
  ): Promise<void> {
    if (!session.artifactCleanup) {
      session.artifactCleanup = session.artifactStore.close().catch((error) => {
        session.logger.warn("session.artifact_cleanup_failed", {
          phase: source === "shutdown" ? "session_close" : "session_disposal",
          error,
        });
      });
    }
    return session.artifactCleanup;
  }

  private takePendingDisposal(sessionId: string): HostedSession | undefined {
    const pending = this.pendingDisposals.get(sessionId);
    const session = pending?.shift();
    if (pending?.length === 0) {
      this.pendingDisposals.delete(sessionId);
    }
    return session;
  }

  private logLoadedSession(
    hosted: HostedSession,
    event: string,
    metadata?: Record<string, unknown>,
  ): void {
    hosted.logger.info(event, {
      ...metadata,
      persistent: this.options.persistent,
    });
    if (hosted.data.recoveredInterruptedTurn) {
      hosted.logger.warn("session.interrupted_turn_recovered", {
        unknownToolCallCount: hosted.data.recoveredInterruptedTurn.unknownToolCallCount,
      });
    }
    if (hosted.data.truncatedTailBytes !== undefined) {
      hosted.logger.warn("session.incomplete_tail_recovered", {
        truncatedBytes: hosted.data.truncatedTailBytes,
      });
    }
  }

  private logArtifactCleanup(
    logger: Logger | undefined,
    phase: "orphan_cleanup" | "session_delete",
    result: KanaArtifactCleanupResult,
  ): void {
    if (result.removedFileCount > 0) {
      logger?.info("session.artifact_cleaned", {
        phase,
        fileCount: result.removedFileCount,
      });
    }
    for (const error of result.failures) {
      logger?.warn("session.artifact_cleanup_failed", {
        phase,
        error,
      });
    }
  }

  private collectRetainedArtifactLocators(): ReadonlySet<string> {
    const retained = new Set<string>();
    for (const session of this.hostedSessions) {
      for (const messages of [session.data.messages, session.pendingForkMessages]) {
        for (const message of messages ?? []) {
          if (message.role === "tool" && message.artifact) {
            retained.add(path.resolve(message.artifact.locator));
          }
        }
      }
    }
    return retained;
  }

  private identityOf(session: HostedSession): HostedSessionIdentity {
    const { id, cacheAffinityId, cwd } = session.data.metadata;
    return {
      id,
      cacheAffinityId: cacheAffinityId ?? id,
      cwd,
      persistent: this.options.persistent,
    };
  }

  private createSessionMetadata(
    parentSessionPath?: string,
    title?: string,
    memoryPrompt?: string,
    cacheAffinityId?: string,
  ): KanaSessionMetadata {
    return createKanaSession({
      env: this.options.env,
      title,
      parentSessionPath,
      memoryPrompt,
      cacheAffinityId,
    });
  }

  private readInitialMemoryPrompt(cwd: string): string | undefined {
    if (!this.options.persistent || !this.options.isMemoryEnabled()) {
      return undefined;
    }
    return formatKanaMemoryForPrompt({ cwd, env: this.options.env });
  }

  private readCompactionMemoryPrompt(cwd: string): string | undefined {
    if (!this.options.persistent || !this.options.isMemoryEnabled()) {
      return undefined;
    }
    return formatKanaMemoryForPrompt({ cwd, env: this.options.env }) ?? "";
  }

  private assertSavedSessionsAvailable(): void {
    if (!this.options.persistent) {
      throw new Error("Saved sessions are unavailable in clean mode.");
    }
  }

  private assertForkingAvailable(): void {
    if (!this.options.persistent) {
      throw new Error("Forking sessions is unavailable in clean mode.");
    }
  }
}
