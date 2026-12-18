import type { Logger } from "@/logging";
import { type AsyncFileLease, acquireAsyncFileLease, withSyncFileLock } from "../file-lock";

const DAILY_LOCK_ATTEMPTS = 50;
const DAILY_LOCK_RETRY_DELAY_MS = 10;
const MEMORY_LOCK_RETRY_DELAY_MS = 250;

export class KanaMemoryLockLostError extends Error {
  constructor(scope: string, options?: ErrorOptions) {
    super(`Kana ${scope} memory consolidation lost its lock before committing.`, options);
    this.name = "KanaMemoryLockLostError";
  }
}

type AcquireKanaMemoryLockOptions = {
  scope: string;
  signal?: AbortSignal;
  logger?: Logger;
  retryDelayMs?: number;
  staleMs?: number;
  updateMs?: number;
};

export function withDailyMemoryWriteLock<T>(dailyPath: string, write: () => T): T {
  return withSyncFileLock(
    dailyPath,
    {
      attempts: DAILY_LOCK_ATTEMPTS,
      retryDelayMs: DAILY_LOCK_RETRY_DELAY_MS,
      label: "daily memory file",
    },
    write,
  );
}

export function acquireKanaMemoryLock(
  memoryPath: string,
  options: AcquireKanaMemoryLockOptions,
): Promise<AsyncFileLease | undefined> {
  return acquireAsyncFileLease(memoryPath, {
    signal: options.signal,
    retryDelayMs: options.retryDelayMs ?? MEMORY_LOCK_RETRY_DELAY_MS,
    staleMs: options.staleMs,
    updateMs: options.updateMs,
    onCompromised: (error) => {
      options.logger?.warn("memory_consolidation.lock_compromised", {
        scope: options.scope,
        error,
      });
    },
    onLostError: (cause) => new KanaMemoryLockLostError(options.scope, { cause }),
  });
}
