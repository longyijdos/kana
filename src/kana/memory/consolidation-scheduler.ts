import { createNoopLogger, type Logger } from "@/logging";
import { formatError, SerialTaskQueue } from "@/utils";
import type { KanaConfig, KanaCustomProviderSnapshot } from "../config";
import {
  type MemoryConsolidationResult,
  runIncrementalMemoryConsolidation,
} from "./consolidation-agent";
import { acquireKanaMemoryLock } from "./lock";
import {
  getKanaMemoryPaths,
  KANA_MEMORY_SCOPES,
  type KanaMemoryScope,
  type PendingKanaMemoryBatch,
  readPendingKanaMemoryBatch,
} from "./storage";

export type MemoryConsolidationActivity = {
  scope: KanaMemoryScope;
  status: "queued" | "organizing";
};

export type MemoryConsolidationEvent =
  | { type: "activity_changed" }
  | { type: "failed"; scope: KanaMemoryScope; error: string };

export type MemoryConsolidationActivitySource = {
  getActivity(): MemoryConsolidationActivity[];
  subscribe(listener: (event: MemoryConsolidationEvent) => void): () => void;
};

export type MemoryConsolidationScheduler = MemoryConsolidationActivitySource & {
  schedule(
    scopes: Iterable<KanaMemoryScope>,
    options?: ScheduleMemoryConsolidationOptions,
  ): Promise<void>;
  recover(options?: ScheduleMemoryConsolidationOptions): Promise<void>;
  close(): Promise<void>;
};

type ScheduleMemoryConsolidationOptions = {
  // Keep the logger of the triggering session, even if the active session changes.
  logger?: Logger;
  onCompleted?: (scope: KanaMemoryScope, result: MemoryConsolidationResult) => void;
};

export type MemoryConsolidationQueue = {
  enqueue<T>(
    scope: KanaMemoryScope,
    operation: () => Promise<T>,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
};

export type CreateMemoryConsolidationSchedulerOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  queue?: MemoryConsolidationQueue;
  runIncremental?: (
    scope: KanaMemoryScope,
    batch: PendingKanaMemoryBatch,
    logger: Logger,
    signal: AbortSignal,
  ) => Promise<MemoryConsolidationResult>;
  logger?: Logger;
  customProviderSnapshot?: KanaCustomProviderSnapshot;
};

export function createMemoryConsolidationQueue(): MemoryConsolidationQueue {
  const queues: Record<KanaMemoryScope, SerialTaskQueue> = {
    global: new SerialTaskQueue(),
    project: new SerialTaskQueue(),
  };
  return {
    enqueue: (scope, operation, options) => queues[scope].run(operation, options?.signal),
  };
}

export function createMemoryConsolidationScheduler(
  config: KanaConfig | (() => KanaConfig),
  options: CreateMemoryConsolidationSchedulerOptions = {},
): MemoryConsolidationScheduler {
  const getConfig = typeof config === "function" ? config : () => config;
  const defaultLogger = options.logger ?? createNoopLogger();
  const queue = options.queue ?? createMemoryConsolidationQueue();
  const shutdown = new AbortController();
  type ActiveScopeJob = {
    promise: Promise<void>;
    currentRequest: ScheduleMemoryConsolidationOptions;
    nextRequest?: ScheduleMemoryConsolidationOptions;
  };
  const active = new Map<KanaMemoryScope, ActiveScopeJob>();
  const activities = new Set<MemoryConsolidationActivity>();
  const listeners = new Set<(event: MemoryConsolidationEvent) => void>();
  const publish = (event: MemoryConsolidationEvent): void => {
    for (const listener of listeners) listener(event);
  };
  const loggerFor = (job: ActiveScopeJob): Logger => job.currentRequest.logger ?? defaultLogger;
  const adoptNextRequest = (job: ActiveScopeJob): void => {
    if (job.nextRequest === undefined) return;
    job.currentRequest = job.nextRequest;
    job.nextRequest = undefined;
  };
  let closePromise: Promise<void> | undefined;
  const runIncremental = (
    scope: KanaMemoryScope,
    batch: PendingKanaMemoryBatch,
    logger: Logger,
    signal: AbortSignal,
    assertLockOwned: () => void,
  ) =>
    options.runIncremental
      ? options.runIncremental(scope, batch, logger, signal)
      : runIncrementalMemoryConsolidation(getConfig(), {
          scope,
          batch,
          cwd: options.cwd,
          env: options.env,
          customProviderSnapshot: options.customProviderSnapshot,
          logger,
          signal,
          assertLockOwned,
        });

  async function drainLockedBatches(
    scope: KanaMemoryScope,
    job: ActiveScopeJob,
    activity: MemoryConsolidationActivity,
    recovery: boolean,
    lock: NonNullable<Awaited<ReturnType<typeof acquireKanaMemoryLock>>>,
  ): Promise<boolean> {
    while (!shutdown.signal.aborted) {
      adoptNextRequest(job);
      try {
        lock.assertOwned();
        const batch = readPendingKanaMemoryBatch(scope, options);
        if (!batch) return false;
        if (activity.status === "queued") {
          loggerFor(job).info("memory_consolidation.scheduled", {
            scope,
            origin: recovery ? "startup" : "remember",
          });
          activities.add(activity);
          activity.status = "organizing";
          publish({ type: "activity_changed" });
        }
        if (shutdown.signal.aborted) return false;
        const result = await runIncremental(scope, batch, loggerFor(job), lock.signal, () =>
          lock.assertOwned(),
        );
        if (shutdown.signal.aborted) return false;
        lock.assertOwned();
        job.currentRequest.onCompleted?.(scope, result);
        if (result.outcome === "updated" || result.outcome === "unchanged") continue;
        publish({
          type: "failed",
          scope,
          error:
            result.outcome === "error"
              ? result.error
              : `Consolidation ended with ${result.outcome}.`,
        });
        if (!job.nextRequest) return false;
      } catch (error) {
        if (shutdown.signal.aborted) return false;
        publish({ type: "failed", scope, error: formatError(error) });
        // Only a new trigger that arrived while running can retry a failed batch here.
        if (!job.nextRequest) throw error;
        loggerFor(job).warn("memory_consolidation.retry_requested", { scope, error });
        if (lock.compromised) return true;
      }
    }
    return false;
  }

  async function runScopeJob(
    scope: KanaMemoryScope,
    job: ActiveScopeJob,
    activity: MemoryConsolidationActivity,
    recovery: boolean,
  ): Promise<void> {
    while (!shutdown.signal.aborted) {
      adoptNextRequest(job);
      if (recovery && activity.status === "queued" && !readPendingKanaMemoryBatch(scope, options)) {
        return;
      }
      const { memoryPath } = getKanaMemoryPaths(scope, options);
      const lock = await acquireKanaMemoryLock(memoryPath, {
        scope,
        signal: shutdown.signal,
        logger: loggerFor(job),
      });
      if (!lock) return;

      let retryAfterLockLoss = false;
      try {
        retryAfterLockLoss = await drainLockedBatches(scope, job, activity, recovery, lock);
      } finally {
        await lock.release();
      }
      if (!retryAfterLockLoss) return;
    }
  }

  function scheduleScope(
    scope: KanaMemoryScope,
    request: ScheduleMemoryConsolidationOptions,
    recovery: boolean,
  ): Promise<void> {
    const running = active.get(scope);
    if (running) {
      if (!recovery) running.nextRequest = request;
      return running.promise;
    }

    const activity: MemoryConsolidationActivity = { scope, status: "queued" };
    const job: ActiveScopeJob = {
      promise: Promise.resolve(),
      currentRequest: request,
    };
    const promise = (async () => {
      try {
        await queue.enqueue(scope, () => runScopeJob(scope, job, activity, recovery), {
          signal: shutdown.signal,
        });
      } catch (error) {
        if (shutdown.signal.aborted) return;
        throw error;
      } finally {
        active.delete(scope);
        if (activities.delete(activity)) publish({ type: "activity_changed" });
      }
    })();
    job.promise = promise;
    active.set(scope, job);
    if (!recovery) {
      activities.add(activity);
      publish({ type: "activity_changed" });
    }
    return promise;
  }

  function schedule(
    scopes: Iterable<KanaMemoryScope>,
    request: ScheduleMemoryConsolidationOptions,
    recovery: boolean,
  ): Promise<void> {
    if (shutdown.signal.aborted) return Promise.resolve();
    return Promise.all(
      [...new Set(scopes)].map((scope) => scheduleScope(scope, request, recovery)),
    ).then(() => undefined);
  }

  return {
    getActivity: () => [...activities].map((activity) => ({ ...activity })),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    schedule: (scopes, request = {}) => schedule(scopes, request, false),
    recover: (request = {}) => schedule(KANA_MEMORY_SCOPES, request, true),
    close() {
      if (closePromise) return closePromise;
      const jobs = [...active.values()];
      const pendingByLogger = new Map<Logger, number>();
      for (const job of jobs) {
        const logger = loggerFor(job);
        pendingByLogger.set(logger, (pendingByLogger.get(logger) ?? 0) + 1);
      }
      for (const [logger, pendingScheduleCount] of pendingByLogger) {
        logger.info("memory_consolidation.shutdown_started", { pendingScheduleCount });
      }

      shutdown.abort(new Error("Memory consolidation scheduler is shutting down."));
      closePromise = Promise.allSettled(jobs.map(({ promise }) => promise)).then(() => {
        for (const [logger, pendingScheduleCount] of pendingByLogger) {
          logger.info("memory_consolidation.shutdown_ended", {
            pendingScheduleCount,
            outcome: "settled",
          });
        }
      });
      return closePromise;
    },
  };
}
