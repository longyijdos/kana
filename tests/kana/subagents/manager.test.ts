import { describe, expect, test } from "bun:test";
import type { Message } from "@/core";
import {
  type KanaSubagentEvent,
  KanaSubagentManager,
  type KanaSubagentProfile,
  type KanaSubagentRunResult,
} from "../../../src/kana/subagents";
import { deferred } from "../../helpers/async-control";
import { messageIdentityForTest } from "../../helpers/messages";

describe("Kana subagent manager", () => {
  test("pulls detached live inspections on demand and retains the settled transcript", async () => {
    const manager = new KanaSubagentManager();
    const client = manager.bind(
      manager.createOwner({ sessionId: "session-1", cwd: process.cwd(), persistent: false }),
      { maxLive: 1 },
    );
    const run = deferred<KanaSubagentRunResult>();
    const liveMessages: Message[] = [
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        content: [{ type: "text", text: "Partial reply" }],
      },
    ];
    let reads = 0;
    const started = client.start({
      profile: profile(),
      task: "Inspect the parser",
      spawnToolCallId: "call-spawn",
      run: ({ setLiveSnapshot }) => {
        setLiveSnapshot(() => {
          reads += 1;
          return { messages: liveMessages, model: { provider: "test", model: "live" } };
        });
        return run.promise;
      },
    });
    expect(client.inspect(started.id)?.messages).toEqual([]);
    await Promise.resolve();

    client.list();
    client.context();
    expect(await client.wait(started.id)).toMatchObject({ status: "running", output: "" });
    expect(reads).toBe(0);

    const first = client.inspect(started.id);
    expect(first).toMatchObject({
      messages: liveMessages,
      model: { provider: "test", model: "live" },
    });
    const latest: Message = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [{ type: "thinking", text: "Current thinking" }],
    };
    liveMessages.push(latest);
    const second = client.inspect(started.id);
    expect(second?.messages).toEqual(liveMessages);
    expect(reads).toBe(2);

    const finalized = [{ ...latest, content: [{ type: "text" as const, text: "Final reply" }] }];
    run.resolve({ ...result("Final reply"), messages: finalized });
    await client.wait(started.id, { waitMs: 100 });
    expect(client.inspect(started.id)).toMatchObject({
      status: "completed",
      output: "Final reply",
      messages: finalized,
    });
    expect(reads).toBe(2);
    await manager.close();
  });

  test("starts immediately, enforces the live limit, and supports bounded waiting", async () => {
    const manager = new KanaSubagentManager();
    const client = manager.bind(
      manager.createOwner({ sessionId: "session-1", cwd: process.cwd(), persistent: false }),
      { maxLive: 1 },
    );
    const run = deferred<KanaSubagentRunResult>();
    const started = client.start({
      profile: profile(),
      task: "Inspect the parser",
      spawnToolCallId: "call-spawn",
      run: () => run.promise,
    });

    expect(started.status).toBe("running");
    expect(started.id).toStartWith("agent_");
    expect(() =>
      client.start({
        profile: profile(),
        task: "A second task",
        spawnToolCallId: "call-second",
        run: () => Promise.resolve(result("second")),
      }),
    ).toThrow("Subagent limit reached (1/1).");
    await expect(client.wait(started.id, { waitMs: 1 })).resolves.toMatchObject({
      status: "running",
      waitTimedOut: true,
    });

    const transcript = [
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant" as const,
        stopReason: "stop" as const,
        content: [{ type: "text" as const, text: "parser result" }],
      },
    ];
    run.resolve({ ...result("parser result"), messages: transcript });
    await expect(client.wait(started.id, { waitMs: 100 })).resolves.toMatchObject({
      status: "completed",
      output: "parser result",
      waitTimedOut: false,
    });
    expect(client.context()).toEqual([]);
    expect(client.list()).toMatchObject([{ id: started.id, status: "completed" }]);
    expect(client.inspect(started.id)).toMatchObject({
      task: "Inspect the parser",
      output: "parser result",
      messages: transcript,
    });
  });

  test("continues retained children and enforces ownership and capacity", async () => {
    const manager = new KanaSubagentManager();
    const owner = { sessionId: "session-1", cwd: process.cwd(), persistent: false };
    const client = manager.bind(manager.createOwner(owner), { maxLive: 1 });
    const other = manager.bind(manager.createOwner(owner), { maxLive: 1 });
    const followUp = deferred<KanaSubagentRunResult>();
    const started = client.start({
      profile: profile(),
      task: "First question",
      spawnToolCallId: "spawn",
      run: async () => ({ ...result("first"), continuation: () => followUp.promise }),
    });
    expect(() => client.continue(started.id, "Too early")).toThrow("still running");
    expect(() => other.continue(started.id, "Not my child")).toThrow("Unknown subagent");
    await client.wait(started.id, { waitMs: 100 });

    const blocker = deferred<KanaSubagentRunResult>();
    const second = client.start({
      profile: profile(),
      task: "Occupy the slot",
      spawnToolCallId: "blocker",
      run: () => blocker.promise,
    });
    expect(() => client.continue(started.id, "Try later")).toThrow("Subagent limit reached");
    blocker.resolve(result("finished"));
    await client.wait(second.id, { waitMs: 100 });

    expect(client.continue(started.id, "Second question")).toMatchObject({
      id: started.id,
      runNumber: 2,
      status: "running",
    });
    expect(() => client.continue(started.id, "No queuing")).toThrow("still running");
    await expect(client.wait(started.id)).resolves.toMatchObject({
      runNumber: 2,
      status: "running",
      output: "",
    });
    followUp.resolve({
      ...result("second run failed"),
      status: "errored",
      terminalReason: "error",
    });
    await expect(client.wait(started.id, { waitMs: 100 })).resolves.toMatchObject({
      runNumber: 2,
      status: "errored",
      output: "second run failed",
    });
    expect(client.continue(started.id, "Explicitly try again")).toMatchObject({
      id: started.id,
      runNumber: 3,
      status: "running",
    });
    await client.wait(started.id, { waitMs: 100 });
    await client.close();
    await manager.close();
  });

  test("continues a child cancelled before its first prompt without replaying that prompt", async () => {
    const manager = new KanaSubagentManager();
    const client = manager.bind(
      manager.createOwner({ sessionId: "session-1", cwd: process.cwd(), persistent: false }),
      { maxLive: 1 },
    );
    const inputs: string[] = [];
    const { id } = client.start({
      profile: profile(),
      task: "Original prompt",
      spawnToolCallId: "spawn",
      run: async ({ message }) => {
        inputs.push(message);
        return result("done");
      },
    });
    await expect(client.cancel(id, { source: "tool" })).resolves.toMatchObject({
      status: "cancelled",
    });
    expect(inputs).toEqual([]);

    client.continue(id, "New prompt");
    await expect(client.wait(id, { waitMs: 100 })).resolves.toMatchObject({
      runNumber: 2,
      status: "completed",
    });
    expect(inputs).toEqual(["New prompt"]);
    await manager.close();
  });

  test("does not start an admitted follow-up after its owner starts closing", async () => {
    const manager = new KanaSubagentManager();
    const client = manager.bind(
      manager.createOwner({ sessionId: "session-1", cwd: process.cwd(), persistent: false }),
      { maxLive: 1 },
    );
    let continued = false;
    const started = client.start({
      profile: profile(),
      task: "First question",
      spawnToolCallId: "spawn",
      run: async () => ({
        ...result("first"),
        continuation: async () => {
          continued = true;
          return result("second");
        },
      }),
    });
    await client.wait(started.id, { waitMs: 100 });
    client.continue(started.id, "Follow-up");
    const closing = client.close();
    const settled = client.wait(started.id, { waitMs: 100 });
    await expect(settled).resolves.toMatchObject({ runNumber: 2, status: "cancelled" });
    await closing;
    expect(continued).toBe(false);
    expect(() => client.continue(started.id, "Try again")).toThrow("Unknown subagent");
    await manager.close();
  });

  test("keeps waiters pending until explicit cancellation settles and isolates owners", async () => {
    const manager = new KanaSubagentManager();
    const firstOwner = manager.createOwner({
      sessionId: "session-1",
      cwd: process.cwd(),
      persistent: false,
    });
    const secondOwner = manager.createOwner({
      sessionId: "session-1",
      cwd: process.cwd(),
      persistent: false,
    });
    const first = manager.bind(firstOwner, { maxLive: 1 });
    const second = manager.bind(secondOwner, { maxLive: 1 });
    const abortObserved = deferred<void>();
    const drained = deferred<KanaSubagentRunResult>();
    const started = first.start({
      profile: profile(),
      task: "Wait for cancellation",
      spawnToolCallId: "call-spawn",
      run: ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              abortObserved.resolve(undefined);
              void drained.promise.then(resolve);
            },
            { once: true },
          );
        }),
    });
    await Promise.resolve();

    expect(second.inspect(started.id)).toBeUndefined();
    await expect(second.wait(started.id)).resolves.toMatchObject({ status: "unknown" });

    let waitSettled = false;
    const waiting = first.wait(started.id, { waitMs: 100 });
    void waiting.then(() => {
      waitSettled = true;
    });
    const cancelling = first.cancel(started.id, {
      source: "tui",
      reason: "Stop from the TUI.",
    });
    await abortObserved.promise;
    await Promise.resolve();

    expect(waitSettled).toBe(false);
    expect(first.inspect(started.id)?.status).toBe("running");

    drained.resolve(result("cancelled after drain"));
    await expect(waiting).resolves.toMatchObject({
      status: "cancelled",
      waitTimedOut: false,
    });
    await expect(cancelling).resolves.toMatchObject({ status: "cancelled" });
  });

  test("suppresses auto-wake on TUI cancellation, notifies onUserCancelled, and retains result for wait", async () => {
    const manager = new KanaSubagentManager();
    const cancelledByUser: string[] = [];
    const client = manager.bind(
      manager.createOwner({ sessionId: "session-1", cwd: process.cwd(), persistent: false }),
      {
        maxLive: 1,
        onUserCancelled: (subagent) => cancelledByUser.push(subagent.id),
      },
    );
    const events: KanaSubagentEvent[] = [];
    client.subscribe((event) => events.push(event));
    const started = client.start({
      profile: profile(),
      task: "Cancel from the TUI",
      spawnToolCallId: "call-spawn",
      run: ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(result("partial output")), { once: true });
        }),
    });
    await Promise.resolve();

    await expect(
      client.cancel(started.id, { source: "tui", reason: "Stopped from /agents." }),
    ).resolves.toMatchObject({ status: "cancelled" });
    await Promise.resolve();

    expect(events.map((event) => event.type)).toEqual(["started", "observed"]);
    expect(cancelledByUser).toEqual([started.id]);
    expect(client.context()).toEqual([]);

    // Retained result stays readable through wait_subagent even after immediate observation.
    await expect(client.wait(started.id)).resolves.toMatchObject({
      id: started.id,
      status: "cancelled",
      output: "partial output",
    });
    await manager.close();
  });

  test("suppresses auto-wake and notifies onUserCancelled for user-rejected approval but not non-user aborts", async () => {
    const manager = new KanaSubagentManager();
    const cancelledDetails: Array<{ id: string; detail: unknown }> = [];
    const client = manager.bind(
      manager.createOwner({ sessionId: "session-1", cwd: process.cwd(), persistent: false }),
      {
        maxLive: 2,
        onUserCancelled: (subagent, detail) => cancelledDetails.push({ id: subagent.id, detail }),
      },
    );
    const events: KanaSubagentEvent[] = [];
    client.subscribe((event) => events.push(event));

    const userRejected = client.start({
      profile: profile(),
      task: "Run shell command",
      spawnToolCallId: "call-spawn-1",
      run: async () => ({
        status: "cancelled",
        output: "",
        messages: [],
        terminalReason: "aborted",
        error: "Tool call rejected by user.",
        userCancellation: { reason: "approval_rejected", toolName: "shell" },
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(events.map((event) => event.type)).toEqual(["started", "observed"]);
    expect(cancelledDetails).toEqual([
      { id: userRejected.id, detail: { reason: "approval_rejected", toolName: "shell" } },
    ]);
    expect(client.context()).toEqual([]);
    await expect(client.wait(userRejected.id)).resolves.toMatchObject({
      status: "cancelled",
      error: "Tool call rejected by user.",
    });

    events.length = 0;
    const headlessDenied = client.start({
      profile: profile(),
      task: "Run shell command headlessly",
      spawnToolCallId: "call-spawn-2",
      run: async () => ({
        status: "cancelled",
        output: "",
        messages: [],
        terminalReason: "aborted",
        error: "Tool shell requires interactive approval.",
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(events.map((event) => event.type)).toEqual(["started", "settled"]);
    expect(cancelledDetails).toHaveLength(1);
    await expect(client.wait(headlessDenied.id)).resolves.toMatchObject({
      status: "cancelled",
      error: "Tool shell requires interactive approval.",
    });
    await manager.close();
  });
});

function profile(): KanaSubagentProfile {
  return {
    name: "explorer",
    description: "Explore",
    instructions: "Inspect only.",
    tools: ["read"],
    digest: "profile-digest",
  };
}

function result(output: string): KanaSubagentRunResult {
  return {
    status: "completed",
    output,
    messages: [],
    terminalReason: "stop",
  };
}
