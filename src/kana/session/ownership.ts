import { acquireSyncFileLease, type SyncFileLease } from "../file-lock";
import type { KanaSessionMetadata } from "./format";

export class KanaSessionInUseError extends Error {
  constructor(sessionId: string) {
    super(`Kana session ${sessionId} is in use by another Kana conversation.`);
    this.name = "KanaSessionInUseError";
  }
}

class KanaSessionOwnershipLostError extends Error {
  constructor(sessionId: string, options: ErrorOptions) {
    super(`Kana session ${sessionId} lost its ownership lock; reload it to continue.`, options);
    this.name = "KanaSessionOwnershipLostError";
  }
}

export type KanaSessionOwnership = SyncFileLease;

// The lock directory's mtime is refreshed while this process lives. A crashed
// owner stops refreshing it, so a later acquisition treats it as stale instead
// of blocking the session forever.
export function acquireKanaSessionOwnership(
  session: Pick<KanaSessionMetadata, "id" | "path">,
): KanaSessionOwnership {
  return acquireSyncFileLease(session.path, {
    onInUseError: () => new KanaSessionInUseError(session.id),
    onLostError: (cause) => new KanaSessionOwnershipLostError(session.id, { cause }),
  });
}
