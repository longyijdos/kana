import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createUserMessage } from "@/core";
import { BackgroundJobManager } from "@/jobs";
import {
  createKanaSession,
  createKanaSessionJournal,
  createWakeScheduler,
  loadKanaSession,
} from "@/kana";
import { createNoopLogger } from "@/logging";
import {
  KanaSessionStateController,
  planKanaSessionRecovery,
  resolveCommittedSessionStateToolResult,
} from "../../../src/kana/conversation/session-state";
import { createKanaSubagentJournal, KanaSubagentManager } from "../../../src/kana/subagents";
import { messageIdentityForTest } from "../../helpers/messages";

const tempDirs: string[] = [];

function createTempEnv(): { env: NodeJS.ProcessEnv; cwd: string } {
  const root = mkdtempSync(path.join(tmpdir(), "kana-session-state-"));
  tempDirs.push(root);
  return {
    env: { HOME: root, KANA_HOME: path.join(root, ".kana") },
    cwd: path.join(root, "repo"),
  };
}

describe("Kana session state architecture", () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("produces no recovery notice for clean or empty persisted state", () => {
    const plan = planKanaSessionRecovery({
      reason: "resume",
      state: new Map<string, unknown>([
        ["todo", [{ content: "Keep working", status: "in_progress" }]],
        ["background-jobs", []],
        ["subagents", []],
        ["wakes", []],
        ["goal", { status: "inactive" }],
      ]),
    });

    expect(plan.lines).toEqual([]);
    expect(plan.message).toBeUndefined();
    expect(plan.clearedEphemeralState.size).toBe(0);
  });

  test("distinguishes running vs already-exited jobs, settled vs interrupted subagents, wakes, and goal", () => {
    const { env, cwd } = createTempEnv();
    const session = createKanaSession({ cwd, env, id: "state-recovery-matrix" });

    // Create one settled subagent journal and one interrupted subagent journal.
    const settledJournal = createKanaSubagentJournal({
      agentId: "agent_settled",
      owner: { sessionId: session.id, cwd, persistent: true },
      profile: {
        name: "reviewer",
        description: "Review",
        instructions: "Review.",
        tools: ["read"],
        digest: "d1",
      },
      task: "Review changes",
      spawnToolCallId: "call-1",
      env,
    })!;
    settledJournal.startRun({
      runId: "r1",
      messages: [createUserMessage({ content: "Review", provenance: { kind: "user_input" } })],
    });
    settledJournal.appendMessage({
      runId: "r1",
      message: {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "All tests pass." }],
      },
    });
    settledJournal.endRun({ runId: "r1", reason: "stop" });

    const interruptedJournal = createKanaSubagentJournal({
      agentId: "agent_interrupted",
      owner: { sessionId: session.id, cwd, persistent: true },
      profile: {
        name: "coder",
        description: "Code",
        instructions: "Code.",
        tools: ["edit"],
        digest: "d2",
      },
      task: "Patch file",
      spawnToolCallId: "call-2",
      env,
    })!;
    interruptedJournal.startRun({
      runId: "r1",
      messages: [createUserMessage({ content: "Patch", provenance: { kind: "user_input" } })],
    });
    // Left open (no endRun).

    // Subagent still running at /quit: parent state stays "running", child journal ends "aborted".
    const shutdownAbortedJournal = createKanaSubagentJournal({
      agentId: "agent_shutdown_aborted",
      owner: { sessionId: session.id, cwd, persistent: true },
      profile: {
        name: "runner",
        description: "Run",
        instructions: "Run.",
        tools: ["shell"],
        digest: "d3",
      },
      task: "Sleep",
      spawnToolCallId: "call-3",
      env,
    })!;
    shutdownAbortedJournal.startRun({
      runId: "r1",
      messages: [createUserMessage({ content: "Sleep", provenance: { kind: "user_input" } })],
    });
    shutdownAbortedJournal.endRun({ runId: "r1", reason: "aborted" });

    // Subagent manually cancelled before exit: parent state recorded "cancelled".
    const cancelledBeforeExitJournal = createKanaSubagentJournal({
      agentId: "agent_cancelled_before_exit",
      owner: { sessionId: session.id, cwd, persistent: true },
      profile: {
        name: "runner",
        description: "Run",
        instructions: "Run.",
        tools: ["shell"],
        digest: "d3",
      },
      task: "Old task",
      spawnToolCallId: "call-4",
      env,
    })!;
    cancelledBeforeExitJournal.startRun({
      runId: "r1",
      messages: [createUserMessage({ content: "Old task", provenance: { kind: "user_input" } })],
    });
    cancelledBeforeExitJournal.endRun({ runId: "r1", reason: "aborted" });

    const persistedState = new Map<string, unknown>([
      [
        "background-jobs",
        [
          {
            id: "job_running",
            kind: "shell",
            label: "bun test",
            status: "running",
            exitCode: null,
          },
          {
            id: "job_exited",
            kind: "shell",
            label: "bun run build",
            status: "completed",
            exitCode: 0,
          },
        ],
      ],
      [
        "subagents",
        [
          {
            id: "agent_settled",
            runNumber: 1,
            profile: "reviewer",
            label: "Review changes",
            status: "running",
          },
          {
            id: "agent_interrupted",
            runNumber: 1,
            profile: "coder",
            label: "Patch file",
            status: "running",
          },
          {
            id: "agent_shutdown_aborted",
            runNumber: 1,
            profile: "runner",
            label: "Sleep",
            status: "running",
          },
          {
            id: "agent_cancelled_before_exit",
            runNumber: 1,
            profile: "runner",
            label: "Old task",
            status: "cancelled",
            terminalReason: "aborted",
          },
        ],
      ],
      [
        "wakes",
        [
          {
            id: "wake_rep",
            dueAt: "2026-08-01T00:05:00.000Z",
            message: "Check CI",
            key: "ci",
            everyMinutes: 5,
          },
        ],
      ],
      ["goal", { status: "active", objective: "Finish release checklist" }],
    ]);

    const resumePlan = planKanaSessionRecovery({
      reason: "resume",
      state: persistedState,
      sessionId: session.id,
      cwd,
      env,
    });

    expect(resumePlan.message?.content).toContain("job_running");
    expect(resumePlan.message?.content).toContain("outcome is unknown");
    expect(resumePlan.message?.content).toContain("job_exited");
    expect(resumePlan.message?.content).toContain("exit code 0");
    expect(resumePlan.message?.content).toContain("All tests pass.");
    expect(resumePlan.message?.content).toContain("agent_interrupted");
    expect(resumePlan.message?.content).toContain(
      "Subagent `agent_shutdown_aborted` (runner): was still running when the previous process stopped and was aborted before completion; runtime handle is no longer active. Verify any side effects before spawning a replacement.",
    );
    expect(resumePlan.message?.content).toContain(
      "Subagent `agent_cancelled_before_exit` (runner): already ended (aborted) before the previous process exited; runtime handle is no longer active.",
    );
    expect(resumePlan.message?.content).toContain("repeating every 5m");
    expect(resumePlan.message?.content).toContain("Finish release checklist");

    expect([...resumePlan.clearedEphemeralState.entries()]).toEqual([
      ["background-jobs", []],
      ["subagents", []],
      ["wakes", []],
      ["goal", { status: "inactive" }],
    ]);

    // Fork invalidates all ephemeral slices and produces a [Session fork] notice.
    const forkPlan = planKanaSessionRecovery({
      reason: "fork",
      state: persistedState,
    });
    expect(forkPlan.message?.content).toStartWith("[Session fork]");
    expect(forkPlan.message?.content).toContain("job_running");
    expect(forkPlan.message?.content).toContain("Finish release checklist");
  });

  test("persists live slice transitions, preserves lazy file creation, and detaches before teardown", async () => {
    const { env, cwd } = createTempEnv();
    const session = createKanaSession({ cwd, env, id: "live-state-persistence" });
    const journal = createKanaSessionJournal(session);
    const jobManager = new BackgroundJobManager();
    const subagentManager = new KanaSubagentManager();
    const backgroundJobs = jobManager.bind(jobManager.createOwner(session.id), {
      maxConcurrent: 2,
    });
    const subagents = subagentManager.bind(
      subagentManager.createOwner({ sessionId: session.id, cwd, persistent: true }),
      { maxLive: 2 },
    );
    const wakeScheduler = createWakeScheduler();

    const controller = new KanaSessionStateController({
      sessionId: session.id,
      initialPersistedState: new Map(),
      backgroundJobs,
      subagents,
      wakeScheduler,
      journal,
      logger: createNoopLogger(),
    });

    try {
      // Pre-first-turn state updates stay in memory and do not create an empty file.
      controller.recordGoal({
        id: "g1",
        objective: "Verify lazy flush",
        status: "active",
        admittedRounds: 1,
        maxRounds: 5,
        startedAt: new Date(),
      });
      expect(journal.isPersisted).toBe(false);

      // Starting turn 1 creates the file and flushes pre-turn state.
      journal.startTurn("t1", [
        createUserMessage({ content: "Start", provenance: { kind: "user_input" } }),
      ]);
      controller.flushOnTurnStart("t1");
      expect(journal.isPersisted).toBe(true);

      // Agent wake persists; user wake does NOT persist into agent session state.
      const agentWake = wakeScheduler.schedule({
        sessionId: session.id,
        afterMinutes: 10,
        message: "Check deployment",
        origin: "agent",
      });
      wakeScheduler.schedule({
        sessionId: session.id,
        afterMinutes: 5,
        message: "User reminder",
        origin: "user",
      });
      journal.endTurn("t1", "stop");

      // Detach before teardown so shutdown cancellations preserve active state for resume.
      controller.detach();
      wakeScheduler.cancelSession(session.id);

      const reloaded = loadKanaSession(session.id, { env, cwd });
      expect(reloaded.state.get("goal")).toEqual({
        status: "active",
        objective: "Verify lazy flush",
      });
      expect(reloaded.state.get("wakes")).toEqual([
        {
          id: agentWake.id,
          dueAt: agentWake.dueAt.toISOString(),
          message: "Check deployment",
        },
      ]);
    } finally {
      wakeScheduler.dispose();
      await Promise.all([jobManager.close(), subagentManager.close()]);
    }
  });

  test("merges ephemeral invalidation into open-turn crash recovery and clears ephemeral state", () => {
    const { env, cwd } = createTempEnv();
    const session = createKanaSession({ cwd, env, id: "open-turn-state-recovery" });
    const journal = createKanaSessionJournal(session);

    journal.startTurn("t1", [
      createUserMessage({ content: "Start goal", provenance: { kind: "user_input" } }),
    ]);
    journal.appendState("goal", { status: "active", objective: "Migrate state" });
    journal.appendState("wakes", [
      { id: "w1", dueAt: "2026-08-01T00:10:00.000Z", message: "Poll status" },
    ]);

    const loaded = loadKanaSession(session.id, {
      env,
      cwd,
      recoverInterruptedTurn: ({ metadata, state }) => {
        const plan = planKanaSessionRecovery({
          reason: "resume",
          state,
          sessionId: metadata.id,
          cwd: metadata.cwd,
          env,
        });
        return {
          resolveCommittedToolResult: resolveCommittedSessionStateToolResult,
          extraRecoveryLines: plan.lines,
          postRecoveryState: plan.clearedEphemeralState,
        };
      },
    });

    expect(loaded.recoveredInterruptedTurn).toEqual({ turnId: "t1", unknownToolCallCount: 0 });
    const recovery = loaded.messages.at(-1);
    expect(recovery?.role).toBe("user");
    if (recovery?.role === "user") {
      expect(recovery.provenance.kind).toBe("recovery");
      expect(recovery.content).toContain("Migrate state");
      expect(recovery.content).toContain("Poll status");
    }
    expect(loaded.state.get("goal")).toEqual({ status: "inactive" });
    expect(loaded.state.get("wakes")).toEqual([]);
  });

  test("unifies user cancellations across job, subagent, agent wake, and goal into one persisted notice delivered once", async () => {
    const { env, cwd } = createTempEnv();
    const session = createKanaSession({ cwd, env, id: "unified-runtime-notices" });
    const journal = createKanaSessionJournal(session);
    const jobManager = new BackgroundJobManager();
    const subagentManager = new KanaSubagentManager();
    const backgroundJobs = jobManager.bind(jobManager.createOwner(session.id), {
      maxConcurrent: 2,
    });
    const subagents = subagentManager.bind(
      subagentManager.createOwner({ sessionId: session.id, cwd, persistent: true }),
      { maxLive: 2 },
    );
    const wakeScheduler = createWakeScheduler();

    const controller = new KanaSessionStateController({
      sessionId: session.id,
      initialPersistedState: new Map(),
      backgroundJobs,
      subagents,
      wakeScheduler,
      journal,
      logger: createNoopLogger(),
    });

    try {
      journal.startTurn("t1", [
        createUserMessage({ content: "Start work", provenance: { kind: "user_input" } }),
      ]);
      controller.flushOnTurnStart("t1");
      journal.endTurn("t1", "stop");

      controller.recordUserCancelledJob({
        id: "job_1",
        kind: "shell",
        label: "sleep 600",
        status: "cancelled",
        startedAt: new Date("2026-08-01T00:00:00.000Z"),
        exitCode: 143,
      });
      controller.recordUserCancelledSubagent({
        id: "agent_1",
        runNumber: 1,
        profile: "reviewer",
        label: "reviewer: check PR",
        status: "cancelled",
        startedAt: new Date("2026-08-01T00:00:00.000Z"),
        terminalReason: "aborted",
      });
      controller.recordUserCancelledSubagent(
        {
          id: "agent_2",
          runNumber: 1,
          profile: "builder",
          label: "builder: run tests",
          status: "cancelled",
          startedAt: new Date("2026-08-01T00:00:00.000Z"),
          terminalReason: "aborted",
        },
        { reason: "approval_rejected", toolName: "shell" },
      );
      const agentWake = wakeScheduler.schedule({
        sessionId: session.id,
        afterMinutes: 10,
        message: "Check CI",
        key: "ci",
        origin: "agent",
      });
      const userWake = wakeScheduler.schedule({
        sessionId: session.id,
        afterMinutes: 5,
        message: "User reminder",
        origin: "user",
      });
      controller.recordUserCancelledWake(agentWake);
      controller.recordUserCancelledWake(userWake);
      controller.recordGoal(
        {
          id: "g1",
          objective: "Finish migration",
          status: "cancelled",
          admittedRounds: 1,
          maxRounds: 4,
          startedAt: new Date("2026-08-01T00:00:00.000Z"),
          detail: "Cancelled by the user.",
        },
        "cancelled",
      );

      // Fork does not inherit parent pending runtime notices.
      expect(controller.collectInheritableForkState().has("notices")).toBe(false);

      // Notices survive reload and are delivered once on the next turn.
      controller.detach();
      const reloaded = loadKanaSession(session.id, { env, cwd });
      const resumedJournal = createKanaSessionJournal(reloaded.metadata, reloaded.timeline);
      const resumedController = new KanaSessionStateController({
        sessionId: session.id,
        initialPersistedState: reloaded.state,
        backgroundJobs,
        subagents,
        wakeScheduler,
        journal: resumedJournal,
        logger: createNoopLogger(),
      });

      const leading = resumedController.resolveLeadingMessages();
      expect(leading?.messages).toHaveLength(1);
      const notice = leading!.messages[0]!;
      expect(notice.provenance).toEqual({ kind: "runtime_notice" });
      expect(notice.content).toContain("[Runtime notice]");
      expect(notice.content).toContain(
        "Background job `job_1` (sleep 600): was cancelled by the user.",
      );
      expect(notice.content).toContain("Subagent `agent_1` (reviewer): was cancelled by the user.");
      expect(notice.content).toContain(
        "Subagent `agent_2` (builder): was cancelled because the user rejected approval for `shell`.",
      );
      expect(notice.content).toContain(`Scheduled wake \`${agentWake.id}\``);
      expect(notice.content).not.toContain("User reminder");
      expect(notice.content).toContain('Goal ("Finish migration"): was cancelled by the user.');

      resumedJournal.startTurn("t2", [
        ...leading!.messages,
        createUserMessage({ content: "Next", provenance: { kind: "user_input" } }),
      ]);
      resumedController.flushOnTurnStart("t2");
      leading!.commit?.();
      resumedJournal.endTurn("t2", "stop");

      expect(resumedController.resolveLeadingMessages()).toBeUndefined();
      resumedController.detach();

      const afterTurn = loadKanaSession(session.id, { env, cwd });
      expect(afterTurn.state.get("notices")).toEqual([]);
    } finally {
      wakeScheduler.dispose();
      await Promise.all([jobManager.close(), subagentManager.close()]);
    }
  });
});
