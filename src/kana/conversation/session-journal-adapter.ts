import type { AgentJournal, ContextCheckpoint } from "@/agent";
import type { Message } from "@/core";
import type { Logger } from "@/logging";
import type { KanaSessionJournal, KanaSessionOwnership, LoadKanaSessionResult } from "../session";
import type { KanaTodoItem, KanaTodoStateChange } from "../todo";

export type JournaledHostedSession = {
  data: LoadKanaSessionResult;
  journal?: KanaSessionJournal;
  ownership?: KanaSessionOwnership;
  logger: Logger;
  pendingForkMessages?: readonly Message[];
  pendingForkCheckpoint?: ContextCheckpoint;
  pendingForkTodoState?: readonly KanaTodoItem[];
};

export function createSessionAgentJournal(
  hostedSession: JournaledHostedSession,
  journal: KanaSessionJournal,
  onResumableSession: (sessionId: string) => void,
  readCompactionMemoryPrompt?: () => string | undefined,
): AgentJournal {
  return {
    startRun: ({ runId, messages }) => {
      if (hostedSession.pendingForkMessages) {
        const snapshotEntries = writeSessionJournal(hostedSession, "snapshot", () =>
          journal.appendSnapshot(hostedSession.pendingForkMessages ?? [], {
            compactions: hostedSession.pendingForkCheckpoint
              ? [hostedSession.pendingForkCheckpoint]
              : [],
            todoState: hostedSession.pendingForkTodoState,
          }),
        );
        appendSessionTimeline(hostedSession, snapshotEntries);
        hostedSession.pendingForkMessages = undefined;
        hostedSession.pendingForkCheckpoint = undefined;
        hostedSession.pendingForkTodoState = undefined;
      }

      const entries = writeSessionJournal(hostedSession, "start", () =>
        journal.startTurn(runId, messages),
      );
      appendSessionTimeline(hostedSession, entries);
      hostedSession.data = {
        ...hostedSession.data,
        messages: [...hostedSession.data.messages, ...messages],
      };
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

export function commitSessionTodoState(
  hostedSession: JournaledHostedSession,
  { toolCallId, parentToolCallId, items }: KanaTodoStateChange,
  onTodoStateCommitted?: (change: KanaTodoStateChange) => void,
): void {
  const acceptedItems = items;
  const journal = hostedSession.journal;
  if (journal) {
    const turnId = journal.activeTurnId;
    if (!turnId) {
      throw new Error("Cannot update todo state outside an active session turn.");
    }
    const entry = writeSessionJournal(hostedSession, "todo", () =>
      journal.appendTodoState(turnId, toolCallId, acceptedItems, { parentToolCallId }),
    );
    appendSessionTimeline(hostedSession, [entry]);
  }
  hostedSession.data = { ...hostedSession.data, todoState: acceptedItems };
  try {
    onTodoStateCommitted?.({
      toolCallId,
      ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
      items: acceptedItems,
    });
  } catch (error) {
    hostedSession.logger.warn("session.todo_state_notification_failed", {
      error,
    });
  }
  hostedSession.logger.debug("session.todo_state_committed", {
    itemCount: acceptedItems.length,
  });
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
  phase: "start" | "message" | "compaction" | "todo" | "end" | "snapshot",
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
