import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

import { DEFAULT_KANA_CONFIG, getKanaConfigPaths, type KanaConfig, loadKanaMemory } from "@/kana";
import { createLogger } from "@/logging";
import { Agent } from "../../../src/agent";
import {
  acquireKanaMemoryLock,
  appendKanaMemory,
  createMemoryConsolidationQueue,
  createMemoryConsolidationScheduler,
  createMemoryConsolidationTransaction,
  getKanaMemoryPaths,
  KanaMemoryLockLostError,
  type KanaMemoryScope,
  type PendingKanaMemoryBatch,
  readKanaDailyMemory,
  readPendingKanaMemoryBatch,
  runFullMemoryConsolidation,
} from "../../../src/kana/memory";
import {
  type MemoryConsolidationResult,
  runIncrementalMemoryConsolidation,
} from "../../../src/kana/memory/consolidation-agent";
import { MockModel } from "../../../src/providers/mock";
import { deferred, waitFor } from "../../helpers/async-control";
import {
  cleanupTempKanaHomes,
  createTempKanaHomeEnv as createTempEnv,
} from "../../helpers/temp-kana-home";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");

const LOCK_OWNER_SOURCE = `
  import { acquireKanaMemoryLock, getKanaMemoryPaths } from "./src/kana/memory/index.ts";
  const [scope, cwd] = process.argv.slice(-2);
  const { memoryPath } = getKanaMemoryPaths(scope, { cwd });
  const lock = await acquireKanaMemoryLock(memoryPath, { scope });
  if (!lock) process.exit(1);
  process.send("ready");
  process.on("message", async () => {
    await lock.release();
    process.exit(0);
  });
`;

const APPEND_WORKER_SOURCE = `
  import { appendKanaMemory } from "./src/kana/memory/index.ts";
  const [workerId, countRaw, cwd] = process.argv.slice(-3);
  const count = Number(countRaw);
  const payload = "x".repeat(4096);
  for (let i = 0; i < count; i += 1) {
    appendKanaMemory({
      scope: "project",
      cwd,
      id: \`mem_\${workerId}_\${i}\`,
      content: \`\${workerId}-\${i}-\${payload}\`,
      now: new Date(2026, 5, 20, 12, 0, 0),
    });
  }
`;

afterEach(cleanupTempKanaHomes);

describe("Kana memory cross-process locking", () => {
  test("serializes concurrent remember appends across processes without corrupting JSONL", async () => {
    const env = createTempEnv();
    const cwd = path.join(env.KANA_HOME, "workspace");
    const workerCount = 4;
    const perWorker = 15;

    const children = Array.from({ length: workerCount }, (_, index) =>
      Bun.spawn(
        [process.execPath, "-e", APPEND_WORKER_SOURCE, `w${index}`, String(perWorker), cwd],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, ...env },
          stdout: "ignore",
          stderr: "inherit",
        },
      ),
    );

    const exitCodes = await Promise.all(children.map((child) => child.exited));
    expect(exitCodes).toEqual(Array(workerCount).fill(0));

    const entries = readKanaDailyMemory("project", "2026-06-20", { cwd, env });
    expect(entries).toHaveLength(workerCount * perWorker);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(workerCount * perWorker);
  });

  test("waits for another process holding the scope lock and takes over stale locks after a crash", async () => {
    const env = createTempEnv();
    const cwd = path.join(env.KANA_HOME, "workspace");
    const { memoryPath } = getKanaMemoryPaths("project", { cwd, env });

    const owner = await startLockOwner("project", cwd, env);
    let acquired = false;
    const waiting = acquireKanaMemoryLock(memoryPath, {
      scope: "project",
      retryDelayMs: 25,
    }).then((lock) => {
      acquired = true;
      return lock;
    });

    await Bun.sleep(60);
    expect(acquired).toBe(false);

    owner.send("release");
    await owner.exited;

    const lock = await waiting;
    expect(lock).toBeDefined();
    await lock?.release();

    const crashedOwner = await startLockOwner("project", cwd, env);
    crashedOwner.kill("SIGKILL");
    await crashedOwner.exited;

    const lockPath = `${memoryPath}.lock`;
    expect(existsSync(lockPath)).toBe(true);
    const stale = new Date(Date.now() - 60_000);
    utimesSync(lockPath, stale, stale);

    const recovered = await acquireKanaMemoryLock(memoryPath, {
      scope: "project",
      retryDelayMs: 25,
    });
    expect(recovered).toBeDefined();
    await recovered?.release();
  });

  test("prevents concurrent schedulers from overwriting each other and skips already-drained work", async () => {
    const env = createTempEnv();
    const cwd = path.join(env.KANA_HOME, "workspace");
    const firstGate = deferred();
    const aRuns: string[][] = [];
    const bRuns: string[][] = [];

    const schedulerA = createMemoryConsolidationScheduler(DEFAULT_KANA_CONFIG, {
      cwd,
      env,
      runIncremental: async (scope, batch) => {
        aRuns.push(batch.entries.map((entry) => entry.id));
        const tx = createMemoryConsolidationTransaction({ scope, cwd, env });
        if (aRuns.length === 1) {
          await firstGate.promise;
        }
        const appended = batch.entries.map((entry) => `- ${entry.content}`).join("\n");
        tx.replace([tx.content.trim(), appended].filter(Boolean).join("\n"));
        tx.commit(batch.checkpoint);
        return consolidationResult("updated");
      },
    });
    const schedulerB = createMemoryConsolidationScheduler(DEFAULT_KANA_CONFIG, {
      cwd,
      env,
      runIncremental: async (scope, batch) => {
        bRuns.push(batch.entries.map((entry) => entry.id));
        const tx = createMemoryConsolidationTransaction({ scope, cwd, env });
        const appended = batch.entries.map((entry) => `- ${entry.content}`).join("\n");
        tx.replace([tx.content.trim(), appended].filter(Boolean).join("\n"));
        tx.commit(batch.checkpoint);
        return consolidationResult("updated");
      },
    });

    appendKanaMemory({ scope: "project", cwd, env, id: "A", content: "Fact A" });
    const runA = schedulerA.schedule(["project"]);
    await waitFor(() => aRuns.length === 1);

    appendKanaMemory({ scope: "project", cwd, env, id: "B", content: "Fact B" });
    const runB = schedulerB.schedule(["project"]);
    expect(schedulerB.getActivity()).toEqual([{ scope: "project", status: "queued" }]);

    firstGate.resolve();
    await Promise.all([runA, runB]);

    // Scheduler A drained B before releasing the lock, so B sees nothing pending and does zero LLM work.
    expect(aRuns).toEqual([["A"], ["B"]]);
    expect(bRuns).toEqual([]);
    expect(loadKanaMemory("project", { cwd, env })).toBe("- Fact A\n- Fact B\n");
    expect(readPendingKanaMemoryBatch("project", { cwd, env })).toBeUndefined();
    expect(schedulerB.getActivity()).toEqual([]);
  });

  test("serializes Full Compact behind an active lock and aborts immediately while waiting", async () => {
    const env = createTempEnv();
    const cwd = path.join(env.KANA_HOME, "workspace");
    const { memoryPath } = getKanaMemoryPaths("project", { cwd, env });
    const server = startMockMemoryServer([
      toolCall("replace_memory", { content: "Compacted after waiting" }),
      finish("stop"),
    ]);

    try {
      const config = createMockMemoryConfig(env, server.port);
      const held = await acquireKanaMemoryLock(memoryPath, { scope: "project" });
      if (!held) throw new Error("Expected initial lock");

      const cancel = new AbortController();
      const abortedRun = runFullMemoryConsolidation(config, {
        scope: "project",
        cwd,
        env,
        signal: cancel.signal,
      });
      await Bun.sleep(40);
      cancel.abort();
      expect((await abortedRun).outcome).toBe("aborted");

      let completed = false;
      const queuedRun = runFullMemoryConsolidation(config, {
        scope: "project",
        cwd,
        env,
      }).then((result) => {
        completed = true;
        return result;
      });
      await Bun.sleep(60);
      expect(completed).toBe(false);

      await held.release();
      const result = await queuedRun;
      expect(result.outcome).toBe("updated");
      expect(loadKanaMemory("project", { cwd, env })).toBe("Compacted after waiting\n");
    } finally {
      server.stop(true);
    }
  });

  test("aborts and refuses to commit when the lock is compromised without removing the new owner's lock", async () => {
    const env = createTempEnv();
    const cwd = path.join(env.KANA_HOME, "workspace");
    const { memoryPath } = getKanaMemoryPaths("project", { cwd, env });
    const lockPath = `${memoryPath}.lock`;
    const logs: string[] = [];
    const logger = createLogger((_level, event) => logs.push(event));

    const lock = await acquireKanaMemoryLock(memoryPath, {
      scope: "project",
      logger,
      staleMs: 2_000,
      updateMs: 1_000,
    });
    if (!lock) throw new Error("Expected lock");

    // Simulate another process taking over the lock directory while this holder is still alive.
    rmSync(lockPath, { recursive: true, force: true });
    mkdirSync(lockPath);
    const replacementTime = new Date(Date.now() + 5_000);
    utimesSync(lockPath, replacementTime, replacementTime);

    await waitFor(() => lock.compromised, 3_000);
    expect(lock.signal.aborted).toBe(true);
    expect(() => lock.assertOwned()).toThrow(KanaMemoryLockLostError);
    expect(logs).toContain("memory_consolidation.lock_compromised");

    const entry = appendKanaMemory({
      scope: "project",
      cwd,
      env,
      id: "lost",
      content: "Do not commit",
    });
    const batch: PendingKanaMemoryBatch = {
      entries: [entry],
      checkpoint: ["2026-06-20", entry.id],
    };
    const server = startMockMemoryServer([]);
    try {
      const config = createMockMemoryConfig(env, server.port);
      await expect(
        runIncrementalMemoryConsolidation(config, {
          scope: "project",
          cwd,
          env,
          batch,
          signal: lock.signal,
          assertLockOwned: () => lock.assertOwned(),
        }),
      ).rejects.toThrow(KanaMemoryLockLostError);
      expect(loadKanaMemory("project", { cwd, env })).toBe("");
    } finally {
      server.stop(true);
    }

    await lock.release();
    // Releasing a compromised lock must leave the replacement lock directory untouched.
    expect(existsSync(lockPath)).toBe(true);
  });

  test("cancels scheduler shutdown cleanly while waiting on an in-process queue", async () => {
    const env = createTempEnv();
    const cwd = path.join(env.KANA_HOME, "workspace");
    const queue = createMemoryConsolidationQueue();
    const blocker = deferred();
    const blocking = queue.enqueue("project", () => blocker.promise);
    let ran = false;

    const scheduler = createMemoryConsolidationScheduler(DEFAULT_KANA_CONFIG, {
      cwd,
      env,
      queue,
      runIncremental: async () => {
        ran = true;
        return consolidationResult("unchanged");
      },
    });
    appendKanaMemory({ scope: "project", cwd, env, id: "queued", content: "Queued item" });
    const pending = scheduler.schedule(["project"]);
    expect(scheduler.getActivity()).toEqual([{ scope: "project", status: "queued" }]);

    await scheduler.close();
    await pending;
    expect(ran).toBe(false);
    expect(scheduler.getActivity()).toEqual([]);

    blocker.resolve();
    await blocking;
  });
});

function consolidationResult(
  outcome: Exclude<MemoryConsolidationResult["outcome"], "error">,
): MemoryConsolidationResult {
  return {
    outcome,
    state: new Agent({ model: new MockModel({ provider: "mock", model: "mock" }) }).state,
  };
}

async function startLockOwner(scope: KanaMemoryScope, cwd: string, env: NodeJS.ProcessEnv) {
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const child = Bun.spawn([process.execPath, "-e", LOCK_OWNER_SOURCE, scope, cwd], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdout: "ignore",
    stderr: "inherit",
    ipc(message) {
      if (message === "ready") markReady();
    },
  });
  await Promise.race([
    ready,
    child.exited.then((code) => {
      throw new Error(`Memory lock owner exited before it was ready: ${code}`);
    }),
  ]);
  return child;
}

function createMockMemoryConfig(env: NodeJS.ProcessEnv, port: number | undefined): KanaConfig {
  if (port === undefined) throw new Error("Expected mock server port.");
  const { providersDirectory } = getKanaConfigPaths(env);
  mkdirSync(providersDirectory, { recursive: true });
  writeFileSync(
    path.join(providersDirectory, "memory-lock-test.toml"),
    [
      `base_url = "http://127.0.0.1:${port}/v1"`,
      "max_retries = 0",
      "[[models]]",
      'name = "test"',
      "context_window = 32768",
      "max_output_tokens = 4096",
    ].join("\n"),
  );
  return {
    ...DEFAULT_KANA_CONFIG,
    memory: {
      ...DEFAULT_KANA_CONFIG.memory,
      agent: {
        ...DEFAULT_KANA_CONFIG.memory.agent,
        model: { provider: "custom:memory-lock-test", name: "test" },
      },
    },
  };
}

function startMockMemoryServer(responses: Array<Array<{ delta: object; finish_reason?: string }>>) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      const response = responses.shift();
      if (!response) return new Response("Unexpected request", { status: 500 });
      return new Response(
        [
          ...response.map(
            (data) => `data: ${JSON.stringify({ choices: [{ index: 0, ...data }] })}`,
          ),
          "data: [DONE]",
          "",
        ].join("\n\n"),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
}

function finish(reason: "stop" | "length" | "tool_calls") {
  return [{ delta: {}, finish_reason: reason }];
}

function toolCall(name: string, args: object) {
  return [
    {
      delta: {
        tool_calls: [
          {
            index: 0,
            id: `call_${name}`,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
    },
    ...finish("tool_calls"),
  ];
}
