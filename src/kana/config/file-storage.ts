import { existsSync, readFileSync } from "node:fs";
import { withSyncFileLock } from "../file-lock";

const LOCK_ATTEMPTS = 10;
const LOCK_RETRY_DELAY_MS = 20;

export function withLockedConfigFile<T>(filePath: string, update: () => T): T {
  return withSyncFileLock(
    filePath,
    { attempts: LOCK_ATTEMPTS, retryDelayMs: LOCK_RETRY_DELAY_MS, label: "configuration file" },
    update,
  );
}

export function readOptionalConfigFile(filePath: string): string | undefined {
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : undefined;
}

export function mergeConfigStringSet(
  persisted: readonly string[],
  previousSnapshot: readonly string[],
  nextSnapshot: readonly string[],
): string[] {
  const previous = new Set(previousSnapshot);
  const next = new Set(nextSnapshot);
  const removed = new Set(previousSnapshot.filter((value) => !next.has(value)));
  const merged = persisted.filter((value) => !removed.has(value));
  const mergedSet = new Set(merged);

  for (const value of nextSnapshot) {
    if (!previous.has(value) && !mergedSet.has(value)) {
      merged.push(value);
      mergedSet.add(value);
    }
  }

  return merged;
}
