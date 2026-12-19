import { mkdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import lockfile from "proper-lockfile";
import { errorCode } from "@/utils";

const LOCK_RETRY_SIGNAL = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

export type SyncFileLockOptions = {
  attempts: number;
  retryDelayMs: number;
  label?: string;
};

export function withSyncFileLock<T>(
  filePath: string,
  options: SyncFileLockOptions,
  operation: () => T,
): T {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const release = acquireSyncFileLock(filePath, options);
  try {
    return operation();
  } finally {
    release();
  }
}

export type SyncFileLease = {
  assertOwned(): void;
  release(): void;
};

export function acquireSyncFileLease(
  filePath: string,
  options: {
    onInUseError: () => Error;
    onLostError: (cause: Error) => Error;
  },
): SyncFileLease {
  mkdirSync(path.dirname(filePath), { recursive: true });
  let lost: Error | undefined;
  let unlock: (() => void) | undefined;
  try {
    unlock = lockfile.lockSync(filePath, {
      realpath: false,
      onCompromised: (error) => {
        lost = error;
      },
    });
  } catch (error) {
    if (errorCode(error) === "ELOCKED") {
      throw options.onInUseError();
    }
    throw error;
  }

  return {
    assertOwned() {
      if (lost !== undefined) {
        throw options.onLostError(lost);
      }
    },
    release() {
      const release = unlock;
      unlock = undefined;
      // proper-lockfile already forgot a compromised lock; unlocking it could
      // remove a directory that now belongs to another owner.
      if (release !== undefined && lost === undefined) {
        release();
      }
    },
  };
}

export type AsyncFileLease = {
  readonly signal: AbortSignal;
  readonly compromised: boolean;
  assertOwned(): void;
  release(): Promise<void>;
};

export async function acquireAsyncFileLease(
  filePath: string,
  options: {
    signal?: AbortSignal;
    retryDelayMs: number;
    staleMs?: number;
    updateMs?: number;
    onCompromised?: (error: Error) => void;
    onLostError: (cause: Error) => Error;
  },
): Promise<AsyncFileLease | undefined> {
  if (options.signal?.aborted) {
    return undefined;
  }

  await mkdir(path.dirname(filePath), { recursive: true });

  while (!options.signal?.aborted) {
    const controller = new AbortController();
    let lost: Error | undefined;
    try {
      const unlock = await lockfile.lock(filePath, {
        realpath: false,
        ...(options.staleMs !== undefined ? { stale: options.staleMs } : {}),
        ...(options.updateMs !== undefined ? { update: options.updateMs } : {}),
        onCompromised: (error) => {
          lost = error;
          options.onCompromised?.(error);
          controller.abort(options.onLostError(error));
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
            throw options.onLostError(lost);
          }
        },
        async release() {
          if (released) return;
          released = true;
          options.signal?.removeEventListener("abort", onExternalAbort);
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

    const waited = await waitForRetry(options.retryDelayMs, options.signal);
    if (!waited) {
      return undefined;
    }
  }

  return undefined;
}

export async function withAsyncFileLock<T>(
  filePath: string,
  options: {
    directoryPath?: string;
    directoryMode?: number;
    retries: { retries: number; minTimeout: number; maxTimeout: number };
    onLockError?: (error: unknown) => Error;
  },
  operation: () => Promise<T>,
): Promise<T> {
  await mkdir(options.directoryPath ?? path.dirname(filePath), {
    recursive: true,
    ...(options.directoryMode !== undefined ? { mode: options.directoryMode } : {}),
  });
  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(filePath, {
      realpath: false,
      retries: options.retries,
    });
  } catch (error) {
    throw options.onLockError ? options.onLockError(error) : error;
  }
  try {
    return await operation();
  } finally {
    await release();
  }
}

function acquireSyncFileLock(filePath: string, options: SyncFileLockOptions): () => void {
  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    try {
      return lockfile.lockSync(filePath, { realpath: false });
    } catch (error) {
      if (errorCode(error) !== "ELOCKED" || attempt === options.attempts) {
        throw error;
      }
      Atomics.wait(LOCK_RETRY_SIGNAL, 0, 0, options.retryDelayMs);
    }
  }

  throw new Error(`Could not lock ${options.label ?? "file"} ${filePath}.`);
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
