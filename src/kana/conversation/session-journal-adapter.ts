import type { AgentJournal, ContextCheckpoint } from "@/agent";
import type { Message } from "@/core";
import type { Logger } from "@/logging";
import type {
  KanaSessionJournal,
  KanaSessionOwnership,
  KanaSessionTimelineEntry,
  LoadKanaSessionResult,
} from "../session";

export type JournaledHostedSession = {
  data: LoadKanaSessionResult;
  journal?: KanaSessionJournal;
  ownership?: KanaSessionOwnership;
  logger: Logger;
  pendingForkMessages?: readonly Message[];
  pendingForkCheckpoint?: ContextCheckpoint;
  pendingForkState?: ReadonlyMap<string, unknown>;
};

export function createSessionAgentJournal(
  hostedSession: JournaledHostedSession,
  journal: KanaSessionJournal,
  onResumableSession: (sessionId: string) => void,
  readCompactionMemoryPrompt?: () => string | undefined,
  onTurnStarted?: (runId: string) => void,
): AgentJournal {
  return {
    startRun: ({ runId, messages }) => {
      if (hostedSession.pendingForkMessages) {
        const snapshotEntries = writeSessionJournal(hostedSession, "snapshot", () =>
          journal.appendSnapshot(hostedSession.pendingForkMessages ?? [], {
            compactions: hostedSession.pendingForkCheckpoint
              ? [hostedSession.pendingForkCheckpoint]
              : [],
            state: hostedSession.pendingForkState,
          }),
        );
        appendSessionTimeline(hostedSession, snapshotEntries);
        hostedSession.pendingForkMessages = undefined;
        hostedSession.pendingForkCheckpoint = undefined;
        hostedSession.pendingForkState = undefined;
      }

      const entries = writeSessionJournal(hostedSession, "start", () =>
        journal.startTurn(runId, messages),
      );
      appendSessionTimeline(hostedSession, entries);
      hostedSession.data = {
        ...hostedSession.data,
        messages: [...hostedSession.data.messages, ...messages],
      };
      onTurnStarted?.(runId);
      onResumableSession(hostedSession.data.metadata.id);
    },
    appendMessage: ({ runId, message }) => {
      const entry = writeSessionJournal(hostedSession, "message", () =>
        journal.appendMessage(runId, message),
      );
      appendSessionTimeline(hostedSession, [entry]);
      hostedSession.data = {
        ...hostedSession.data,
        messages: [...hostedSession.data.messages, message],
      };
    },
    appendCompaction: ({ runId, compaction }) => {
      const memoryPrompt = readCompactionMemoryPrompt?.();
      const entry = writeSessionJournal(hostedSession, "compaction", () =>
        journal.appendCompaction(compaction, { turnId: runId, memoryPrompt }),
      );
      appendSessionTimeline(hostedSession, [entry]);
      hostedSession.data = {
        ...hostedSession.data,
        contextCheckpoint: compaction,
        ...(memoryPrompt === undefined ? {} : { memoryPrompt: memoryPrompt || undefined }),
      };
    },
    endRun: ({ runId, reason }) => {
      const entry = writeSessionJournal(hostedSession, "end", () => journal.endTurn(runId, reason));
      appendSessionTimeline(hostedSession, [entry]);
    },
  };
}

export function createSessionStateJournalSink(
  getHostedSession: () => JournaledHostedSession,
  journal: KanaSessionJournal,
) {
  return {
    get isPersisted() {
      return journal.isPersisted;
    },
    get activeTurnId() {
      return journal.activeTurnId;
    },
    appendState: (
      key: string,
      value: unknown,
      options?: {
        readonly turnId?: string;
        readonly toolCallId?: string;
        readonly parentToolCallId?: string;
      },
    ): KanaSessionTimelineEntry => {
      const hostedSession = getHostedSession();
      const entry = writeSessionJournal(hostedSession, "state", () =>
        journal.appendState(key, value, options),
      );
      const nextState = new Map(hostedSession.data.state);
      nextState.set(key, value);
      hostedSession.data = {
        ...hostedSession.data,
        timeline: [...hostedSession.data.timeline, entry],
        state: nextState,
      };
      return entry;
    },
  };
}

function appendSessionTimeline(
  hostedSession: JournaledHostedSession,
  entries: LoadKanaSessionResult["timeline"],
): void {
  hostedSession.data = {
    ...hostedSession.data,
    timeline: [...hostedSession.data.timeline, ...entries],
  };
}

function writeSessionJournal<T>(
  hostedSession: JournaledHostedSession,
  phase: "start" | "message" | "compaction" | "state" | "end" | "snapshot",
  operation: () => T,
): T {
  try {
    if (hostedSession.ownership === undefined) {
      throw new Error(
        `Hosted session ${hostedSession.data.metadata.id} no longer owns its journal.`,
      );
    }
    hostedSession.ownership.assertOwned();
    return operation();
  } catch (error) {
    hostedSession.logger.error("session.journal_write_failed", {
      phase,
      error,
    });
    throw error;
  }
}
