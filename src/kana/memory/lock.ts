import { mkdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import lockfile from "proper-lockfile";
import type { Logger } from "@/logging";
import { errorCode } from "@/utils";

const DAILY_LOCK_ATTEMPTS = 50;
const DAILY_LOCK_RETRY_DELAY_MS = 10;
const DAILY_LOCK_RETRY_SIGNAL = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
const MEMORY_LOCK_RETRY_DELAY_MS = 250;

export class KanaMemoryLockLostError extends Error {
  constructor(scope: string, options?: ErrorOptions) {
    super(`Kana ${scope} memory consolidation lost its lock before committing.`, options);
    this.name = "KanaMemoryLockLostError";
  }
}

type KanaMemoryLock = {
  readonly signal: AbortSignal;
  readonly compromised: boolean;
  assertOwned(): void;
  release(): Promise<void>;
};

type AcquireKanaMemoryLockOptions = {
  scope: string;
  signal?: AbortSignal;
  logger?: Logger;
  retryDelayMs?: number;
  staleMs?: number;
  updateMs?: number;
};

export function withDailyMemoryWriteLock<T>(dailyPath: string, write: () => T): T {
  mkdirSync(path.dirname(dailyPath), { recursive: true });
  const release = acquireDailyMemoryWriteLock(dailyPath);
  try {
    return write();
  } finally {
    release();
  }
}

export async function acquireKanaMemoryLock(
  memoryPath: string,
  options: AcquireKanaMemoryLockOptions,
): Promise<KanaMemoryLock | undefined> {
  if (options.signal?.aborted) {
    return undefined;
  }

  await mkdir(path.dirname(memoryPath), { recursive: true });
  const retryDelayMs = options.retryDelayMs ?? MEMORY_LOCK_RETRY_DELAY_MS;

  while (!options.signal?.aborted) {
    const controller = new AbortController();
    let lost: Error | undefined;
    try {
      const unlock = await lockfile.lock(memoryPath, {
        realpath: false,
        ...(options.staleMs !== undefined ? { stale: options.staleMs } : {}),
        ...(options.updateMs !== undefined ? { update: options.updateMs } : {}),
        onCompromised: (error) => {
          lost = error;
          options.logger?.warn("memory_consolidation.lock_compromised", {
            scope: options.scope,
            error,
          });
          controller.abort(new KanaMemoryLockLostError(options.scope, { cause: error }));
        },
      });

      if (options.signal?.aborted) {
        if (lost === undefined) {
          await unlock().catch(() => undefined);
        }
        return undefined;
      }

      const onExternalAbort = () => controller.abort(options.signal?.reason);
      options.signal?.addEventListener("abort", onExternalAbort, { once: true });
      let released = false;

      return {
        signal: controller.signal,
        get compromised() {
          return lost !== undefined;
        },
        assertOwned() {
          if (lost !== undefined) {
            throw new KanaMemoryLockLostError(options.scope, { cause: lost });
          }
        },
        async release() {
          if (released) return;
          released = true;
          options.signal?.removeEventListener("abort", onExternalAbort);
          // proper-lockfile already forgot a compromised lock; unlocking could remove another owner's lock.
          if (lost === undefined) {
            await unlock();
          }
        },
      };
    } catch (error) {
      if (errorCode(error) !== "ELOCKED") {
        throw error;
      }
    }

    const waited = await waitForRetry(retryDelayMs, options.signal);
    if (!waited) {
      return undefined;
    }
  }

  return undefined;
}

function acquireDailyMemoryWriteLock(dailyPath: string): () => void {
  for (let attempt = 1; attempt <= DAILY_LOCK_ATTEMPTS; attempt += 1) {
    try {
      return lockfile.lockSync(dailyPath, { realpath: false });
    } catch (error) {
      if (errorCode(error) !== "ELOCKED" || attempt === DAILY_LOCK_ATTEMPTS) {
        throw error;
      }
      Atomics.wait(DAILY_LOCK_RETRY_SIGNAL, 0, 0, DAILY_LOCK_RETRY_DELAY_MS);
    }
  }

  throw new Error(`Could not lock daily memory file ${dailyPath}.`);
}

function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
