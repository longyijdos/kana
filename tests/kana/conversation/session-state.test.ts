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
  KanaUserTaskManager,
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
        ["user-tasks", []],
        ["goal", { status: "inactive" }],
      ]),
      userTasksEnabled: true,
    });

    expect(plan.lines).toEqual([]);
    expect(plan.message).toBeUndefined();
    expect(plan.clearedEphemeralState.size).toBe(0);
    expect(plan.revivableUserTasks).toEqual([]);
  });

  test("distinguishes running vs already-exited jobs, settled vs interrupted subagents, wakes, goal, and user tasks", () => {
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
      [
        "user-tasks",
        [{ id: "task_1", task: "Approve release", createdAt: "2026-08-01T00:00:00.000Z" }],
      ],
      ["goal", { status: "active", objective: "Finish release checklist" }],
    ]);

    const tuiPlan = planKanaSessionRecovery({
      reason: "resume",
      state: persistedState,
      sessionId: session.id,
      cwd,
      env,
      userTasksEnabled: true,
    });

    expect(tuiPlan.revivableUserTasks).toMatchObject([{ id: "task_1", task: "Approve release" }]);
    expect(tuiPlan.unavailableUserTasks).toEqual([]);
    expect(tuiPlan.message?.content).toContain("job_running");
    expect(tuiPlan.message?.content).toContain("outcome is unknown");
    expect(tuiPlan.message?.content).toContain("job_exited");
    expect(tuiPlan.message?.content).toContain("exit code 0");
    expect(tuiPlan.message?.content).toContain("All tests pass.");
    expect(tuiPlan.message?.content).toContain("agent_interrupted");
    expect(tuiPlan.message?.content).toContain("repeating every 5m");
    expect(tuiPlan.message?.content).toContain("Finish release checklist");
    expect(tuiPlan.message?.content).not.toContain("task_1");

    expect([...tuiPlan.clearedEphemeralState.entries()]).toEqual([
      ["background-jobs", []],
      ["subagents", []],
      ["wakes", []],
      ["goal", { status: "inactive" }],
    ]);

    // Headless resume reports pending user tasks as unavailable without clearing durable user-tasks state.
    const headlessPlan = planKanaSessionRecovery({
      reason: "resume",
      state: persistedState,
      sessionId: session.id,
      cwd,
      env,
      userTasksEnabled: false,
    });
    expect(headlessPlan.revivableUserTasks).toEqual([]);
    expect(headlessPlan.unavailableUserTasks).toHaveLength(1);
    expect(headlessPlan.message?.content).toContain("task_1");
    expect(headlessPlan.clearedEphemeralState.has("user-tasks")).toBe(false);

    // Fork invalidates all non-inheritable slices and produces a [Session fork] notice.
    const forkPlan = planKanaSessionRecovery({
      reason: "fork",
      state: persistedState,
      userTasksEnabled: false,
    });
    expect(forkPlan.message?.content).toStartWith("[Session fork]");
    expect(forkPlan.message?.content).toContain("task_1");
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
    const userTasks = new KanaUserTaskManager();
    const wakeScheduler = createWakeScheduler();

    const controller = new KanaSessionStateController({
      sessionId: session.id,
      initialPersistedState: new Map(),
      backgroundJobs,
      subagents,
      userTasks,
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
      const task = userTasks.create("Verify prod dashboard");
      journal.endTurn("t1", "stop");

      // Detach before teardown so shutdown cancellations preserve active state for resume.
      controller.detach();
      wakeScheduler.cancelSession(session.id);
      userTasks.close();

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
      expect(reloaded.state.get("user-tasks")).toEqual([
        {
          id: task.id,
          task: "Verify prod dashboard",
          createdAt: task.createdAt.toISOString(),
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
          userTasksEnabled: true,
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
});
