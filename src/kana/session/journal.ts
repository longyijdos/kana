import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";

import type { ContextCheckpoint } from "@/agent";
import {
  createMessageIdentity,
  createUserMessage,
  type Message,
  type MessageId,
  type ToolCallContent,
  type ToolResultMessage,
} from "@/core";
import {
  type AppendCompactionOptions,
  type AppendKanaSessionMessagesOptions,
  type AppendSnapshotOptions,
  type AppendStateOptions,
  contextCheckpointToEntry,
  createEntryId,
  createMessageEntry,
  type KanaSessionContextCompactionEntry,
  type KanaSessionMessageEntry,
  type KanaSessionMetadata,
  type KanaSessionStateEntry,
  type KanaSessionTimelineEntry,
  type KanaSessionTurnEndEntry,
  type KanaSessionTurnOutcome,
  type KanaSessionTurnStartEntry,
  metadataToHeader,
  normalizeSessionTitle,
} from "./format";

const INTERRUPTED_TOOL_RESULT =
  "Kana was interrupted before this tool result was recorded. The tool may have completed; do not retry it automatically.";

export type CommittedToolResultOverride = {
  readonly content: string;
  readonly result?: unknown;
  readonly isError: boolean;
};

export type RecoverInterruptedTurnOptions = {
  readonly resolveCommittedToolResult?: (
    toolCall: ToolCallContent,
    committedStates: readonly KanaSessionStateEntry[],
  ) => CommittedToolResultOverride | undefined;
  readonly extraRecoveryLines?: readonly string[];
  readonly postRecoveryState?: ReadonlyMap<string, unknown>;
};

type JournalState = {
  tailId: string | null;
  entryIds: Set<string>;
  turnIds: Set<string>;
  activeTurn?: KanaSessionTurnStartEntry;
  activeTurnMessages: Message[];
  messageIds: string[];
  messageIdSet: Set<string>;
  logicalMessageIds: Set<MessageId>;
  compactionIds: Set<string>;
  stateToolCallKeys: Set<string>;
  activeTurnToolStates: Map<string, KanaSessionStateEntry[]>;
};

export class KanaSessionJournal {
  // One journal instance owns the append position for an active session.
  // Cached ids avoid reparsing an increasingly large JSONL file per message.
  private readonly state: JournalState = {
    tailId: null,
    entryIds: new Set<string>(),
    turnIds: new Set<string>(),
    activeTurnMessages: [],
    messageIds: [],
    messageIdSet: new Set<string>(),
    logicalMessageIds: new Set<MessageId>(),
    compactionIds: new Set<string>(),
    stateToolCallKeys: new Set<string>(),
    activeTurnToolStates: new Map<string, KanaSessionStateEntry[]>(),
  };
  private fileCreated: boolean;
  private writeFailed = false;

  constructor(
    private session: KanaSessionMetadata,
    timeline: readonly KanaSessionTimelineEntry[] = [],
  ) {
    this.fileCreated = existsSync(session.path);
    for (const entry of timeline) {
      this.applyEntry(entry);
    }
  }

  get activeTurnId(): string | undefined {
    return this.state.activeTurn?.turnId;
  }

  get isPersisted(): boolean {
    return this.fileCreated;
  }

  startTurn(
    turnId: string,
    messages: readonly Extract<Message, { role: "user" }>[],
    options: AppendKanaSessionMessagesOptions = {},
  ): readonly KanaSessionTimelineEntry[] {
    if (this.state.activeTurn) {
      throw new Error(
        `Cannot start session turn ${turnId}; turn ${this.state.activeTurn.turnId} is still open.`,
      );
    }
    if (!turnId) {
      throw new Error("Session turn id cannot be empty.");
    }

    const timestamp = options.timestamp ?? new Date().toISOString();
    const entries: KanaSessionTimelineEntry[] = [];
    let parentId = this.state.tailId;
    const startEntry: KanaSessionTurnStartEntry = {
      type: "turn_start",
      id: createEntryId(),
      parentId,
      timestamp,
      turnId,
      kind: "agent",
    };
    entries.push(startEntry);
    parentId = startEntry.id;

    for (const message of messages) {
      const entry = createMessageEntry(message, parentId, timestamp);
      entries.push(entry);
      parentId = entry.id;
    }

    this.appendEntries(entries, messages);
    return entries;
  }

  appendMessage(
    turnId: string,
    message: Message,
    options: AppendKanaSessionMessagesOptions = {},
  ): KanaSessionMessageEntry {
    this.assertActiveTurn(turnId);
    const entry = createMessageEntry(
      message,
      this.state.tailId,
      options.timestamp ?? new Date().toISOString(),
    );

    this.appendEntries([entry]);
    return entry;
  }

  appendCompaction(
    checkpoint: ContextCheckpoint,
    options: AppendCompactionOptions = {},
  ): KanaSessionContextCompactionEntry {
    if (options.turnId !== undefined) {
      this.assertActiveTurn(options.turnId);
    } else if (this.state.activeTurn) {
      throw new Error(
        `Session turn ${this.state.activeTurn.turnId} must own compactions written while it is open.`,
      );
    }
    if (checkpoint.createdAfterMessageCount !== this.state.messageIds.length) {
      throw new Error(
        "Context compaction must be journaled immediately after the messages it was created from.",
      );
    }

    const entry = contextCheckpointToEntry(
      checkpoint,
      this.state.tailId,
      this.state.messageIds,
      this.state.compactionIds,
      options.memoryPrompt,
    );
    this.appendEntries([entry]);
    return entry;
  }

  appendState(
    key: string,
    value: unknown,
    options: AppendStateOptions = {},
  ): KanaSessionStateEntry {
    if (!key.trim()) {
      throw new Error("Session state key cannot be empty.");
    }
    if (options.turnId !== undefined) {
      this.assertActiveTurn(options.turnId);
    }
    if (options.parentToolCallId !== undefined && options.toolCallId === undefined) {
      throw new Error("Nested session state entry requires a toolCallId.");
    }
    if (options.toolCallId !== undefined) {
      if (!this.state.activeTurn) {
        throw new Error("Tool-scoped session state requires an active session turn.");
      }
      if (!options.toolCallId) {
        throw new Error("Session state tool call id cannot be empty.");
      }
      const dedupeKey = stateToolCallKey(key, options.toolCallId);
      if (this.state.stateToolCallKeys.has(dedupeKey)) {
        throw new Error(
          `Session state "${key}" for tool call ${options.toolCallId} has already been persisted.`,
        );
      }
      const ownerId = options.parentToolCallId ?? options.toolCallId;
      if (!findToolCall(this.state.activeTurnMessages, ownerId)) {
        throw new Error(`Session state "${key}" references unknown tool call ${ownerId}.`);
      }
    }

    const entry: KanaSessionStateEntry = {
      type: "state",
      id: createEntryId(),
      parentId: this.state.tailId,
      timestamp: options.timestamp ?? new Date().toISOString(),
      key,
      value,
      ...(options.toolCallId === undefined ? {} : { toolCallId: options.toolCallId }),
      ...(options.parentToolCallId === undefined
        ? {}
        : { parentToolCallId: options.parentToolCallId }),
    };
    this.appendEntries([entry]);
    return entry;
  }

  endTurn(
    turnId: string,
    outcome: KanaSessionTurnOutcome,
    options: AppendKanaSessionMessagesOptions = {},
  ): KanaSessionTurnEndEntry {
    this.assertActiveTurn(turnId);
    const entry: KanaSessionTurnEndEntry = {
      type: "turn_end",
      id: createEntryId(),
      parentId: this.state.tailId,
      timestamp: options.timestamp ?? new Date().toISOString(),
      turnId,
      outcome,
    };

    this.appendEntries([entry]);
    return entry;
  }

  appendSnapshot(
    messages: readonly Message[],
    options: AppendSnapshotOptions = {},
  ): readonly KanaSessionTimelineEntry[] {
    if (this.state.activeTurn) {
      throw new Error(
        `Cannot append a session snapshot while turn ${this.state.activeTurn.turnId} is open.`,
      );
    }

    const compactions = [...(options.compactions ?? [])].sort(
      (left, right) => left.createdAfterMessageCount - right.createdAfterMessageCount,
    );

    const timestamp = options.timestamp ?? new Date().toISOString();
    const turnId = randomUUID();
    const entries: KanaSessionTimelineEntry[] = [];
    const messageIds = [...this.state.messageIds];
    const knownCompactionIds = new Set(this.state.compactionIds);
    let messageCount = messageIds.length;
    let parentId = this.state.tailId;
    let compactionIndex = 0;

    const startEntry: KanaSessionTurnStartEntry = {
      type: "turn_start",
      id: createEntryId(),
      parentId,
      timestamp,
      turnId,
      kind: "snapshot",
    };
    entries.push(startEntry);
    parentId = startEntry.id;

    // Each checkpoint follows the message it was created after.
    const appendEligibleCompactions = (): void => {
      for (
        let checkpoint = compactions[compactionIndex];
        checkpoint && checkpoint.createdAfterMessageCount <= messageCount;
        checkpoint = compactions[compactionIndex]
      ) {
        if (checkpoint.createdAfterMessageCount < this.state.messageIds.length) {
          throw new Error("Context compaction predates the snapshot being appended.");
        }
        const entry = contextCheckpointToEntry(
          checkpoint,
          parentId,
          messageIds,
          knownCompactionIds,
        );
        entries.push(entry);
        parentId = entry.id;
        knownCompactionIds.add(entry.id);
        compactionIndex += 1;
      }
    };

    appendEligibleCompactions();
    for (const message of messages) {
      const entry = createMessageEntry(message, parentId, timestamp);
      entries.push(entry);
      parentId = entry.id;
      messageIds.push(entry.id);
      messageCount += 1;
      appendEligibleCompactions();
    }

    if (compactionIndex !== compactions.length) {
      throw new Error("Context compaction references messages that have not been persisted.");
    }

    if (options.state !== undefined) {
      for (const [key, value] of options.state) {
        const stateEntry: KanaSessionStateEntry = {
          type: "state",
          id: createEntryId(),
          parentId,
          timestamp,
          key,
          value,
        };
        entries.push(stateEntry);
        parentId = stateEntry.id;
      }
    }

    const endEntry: KanaSessionTurnEndEntry = {
      type: "turn_end",
      id: createEntryId(),
      parentId,
      timestamp,
      turnId,
      outcome: "snapshot",
    };
    entries.push(endEntry);

    this.appendEntries(entries, messages);
    return entries;
  }

  recoverInterruptedTurn(options: RecoverInterruptedTurnOptions = {}): {
    entries: readonly KanaSessionTimelineEntry[];
    turnId: string;
    unknownToolCallCount: number;
  } {
    const activeTurn = this.state.activeTurn;
    if (!activeTurn) {
      throw new Error("Cannot recover a session without an interrupted turn.");
    }

    const unresolvedToolCalls = findUnresolvedToolCalls(this.state.activeTurnMessages);
    const timestamp = new Date().toISOString();
    const entries: KanaSessionTimelineEntry[] = [];
    let parentId = this.state.tailId;

    let unknownToolCallCount = 0;
    for (const toolCall of unresolvedToolCalls) {
      // A missing result cannot distinguish "never started" from "completed
      // before the process exited". Record an unknown outcome unless a state
      // slice already committed the tool's effect atomically.
      const committedStates = this.state.activeTurnToolStates.get(toolCall.id) ?? [];
      const override =
        committedStates.length > 0
          ? options.resolveCommittedToolResult?.(toolCall, committedStates)
          : undefined;
      unknownToolCallCount += override ? 0 : 1;
      const message: ToolResultMessage = {
        ...createMessageIdentity({ kind: "tool_result" }),
        role: "tool",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        content: override ? override.content : INTERRUPTED_TOOL_RESULT,
        result: override
          ? override.result
          : {
              status: "unknown",
              message: INTERRUPTED_TOOL_RESULT,
            },
        isError: override ? override.isError : true,
      };
      const entry = createMessageEntry(message, parentId, timestamp);
      entries.push(entry);
      parentId = entry.id;
    }

    const summaryLine =
      unknownToolCallCount > 0
        ? `The previous agent run was interrupted. ${unknownToolCallCount} tool call outcome(s) are unknown and must not be retried automatically.`
        : "The previous agent run was interrupted. Continue only from messages that were fully recorded.";
    const extraLines = options.extraRecoveryLines ?? [];
    const recoveryMessage = createMessageEntry(
      createUserMessage({
        provenance: { kind: "recovery" },
        content: [
          "[Session recovery]",
          summaryLine,
          ...(extraLines.length > 0
            ? [
                "",
                "The following runtime items from the previous process are no longer active:",
                ...extraLines,
              ]
            : []),
        ].join("\n"),
      }),
      parentId,
      timestamp,
    );
    entries.push(recoveryMessage);
    parentId = recoveryMessage.id;

    if (options.postRecoveryState !== undefined) {
      for (const [key, value] of options.postRecoveryState) {
        const stateEntry: KanaSessionStateEntry = {
          type: "state",
          id: createEntryId(),
          parentId,
          timestamp,
          key,
          value,
        };
        entries.push(stateEntry);
        parentId = stateEntry.id;
      }
    }

    const endEntry: KanaSessionTurnEndEntry = {
      type: "turn_end",
      id: createEntryId(),
      parentId,
      timestamp,
      turnId: activeTurn.turnId,
      outcome: "interrupted",
    };
    entries.push(endEntry);

    this.appendEntries(entries);
    return {
      entries: entries,
      turnId: activeTurn.turnId,
      unknownToolCallCount,
    };
  }

  private appendEntries(
    entries: readonly KanaSessionTimelineEntry[],
    titleMessages: readonly Message[] = [],
  ): void {
    if (entries.length === 0) {
      return;
    }
    if (this.writeFailed) {
      throw new Error("Kana session journal requires a reload after its previous write failed.");
    }
    if (this.fileCreated && !existsSync(this.session.path)) {
      throw new Error(`Kana session file disappeared while it was open: ${this.session.path}`);
    }
    if (!this.fileCreated && existsSync(this.session.path)) {
      throw new Error(`Kana session file was created by another writer: ${this.session.path}`);
    }
    this.validateEntries(entries);

    const title = this.fileCreated
      ? this.session.title
      : normalizeSessionTitle(this.session.title, [...titleMessages]);
    const content = [
      ...(!this.fileCreated
        ? [
            JSON.stringify(
              metadataToHeader({
                ...this.session,
                title,
              }),
            ),
          ]
        : []),
      ...entries.map((entry) => JSON.stringify(entry)),
    ].join("\n");

    mkdirSync(path.dirname(this.session.path), { recursive: true });
    try {
      appendFileSync(this.session.path, `${content}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });

      this.session = { ...this.session, title };
      this.fileCreated = true;
      for (const entry of entries) {
        this.applyEntry(entry);
      }
    } catch (error) {
      // appendFileSync can fail after a partial write. Poison this cached
      // writer so only a reload with tail recovery can resume the session.
      this.writeFailed = true;
      throw error;
    }
  }

  private applyEntry(entry: KanaSessionTimelineEntry): void {
    if (entry.parentId !== this.state.tailId) {
      throw new Error(
        `Kana session entry ${entry.id} does not follow parent ${this.state.tailId ?? "null"}.`,
      );
    }
    if (this.state.entryIds.has(entry.id)) {
      throw new Error(`Duplicate Kana session entry id: ${entry.id}`);
    }

    switch (entry.type) {
      case "turn_start":
        if (this.state.activeTurn) {
          throw new Error(
            `Kana session turn ${entry.turnId} started before turn ${this.state.activeTurn.turnId} ended.`,
          );
        }
        if (this.state.turnIds.has(entry.turnId)) {
          throw new Error(`Duplicate Kana session turn id: ${entry.turnId}`);
        }
        this.state.activeTurn = entry;
        this.state.activeTurnMessages = [];
        this.state.activeTurnToolStates.clear();
        this.state.turnIds.add(entry.turnId);
        break;

      case "message":
        if (!this.state.activeTurn) {
          throw new Error(`Kana session message ${entry.id} is outside a turn.`);
        }
        if (this.state.logicalMessageIds.has(entry.message.id)) {
          throw new Error(`Duplicate Kana logical message id: ${entry.message.id}`);
        }
        this.state.messageIds.push(entry.id);
        this.state.messageIdSet.add(entry.id);
        this.state.logicalMessageIds.add(entry.message.id);
        this.state.activeTurnMessages.push(entry.message);
        break;

      case "context_compaction":
        if (!this.state.messageIdSet.has(entry.coversThroughId)) {
          throw new Error(
            `Kana session compaction ${entry.id} references unknown message ${entry.coversThroughId}.`,
          );
        }
        if (
          entry.baseCompactionId !== undefined &&
          !this.state.compactionIds.has(entry.baseCompactionId)
        ) {
          throw new Error(
            `Kana session compaction ${entry.id} references unknown checkpoint ${entry.baseCompactionId}.`,
          );
        }
        this.state.compactionIds.add(entry.id);
        break;

      case "state":
        if (entry.toolCallId !== undefined) {
          if (!this.state.activeTurn) {
            throw new Error(`Kana session state ${entry.id} with toolCallId is outside a turn.`);
          }
          const dedupeKey = stateToolCallKey(entry.key, entry.toolCallId);
          if (this.state.stateToolCallKeys.has(dedupeKey)) {
            throw new Error(
              `Duplicate Kana state "${entry.key}" tool call id: ${entry.toolCallId}`,
            );
          }
          const ownerId = entry.parentToolCallId ?? entry.toolCallId;
          if (!findToolCall(this.state.activeTurnMessages, ownerId)) {
            throw new Error(
              `Kana session state ${entry.id} references unknown tool call ${ownerId}.`,
            );
          }
          this.state.stateToolCallKeys.add(dedupeKey);
          const list = this.state.activeTurnToolStates.get(entry.toolCallId) ?? [];
          list.push(entry);
          this.state.activeTurnToolStates.set(entry.toolCallId, list);
        }
        break;

      case "turn_end":
        this.assertActiveTurn(entry.turnId);
        this.state.activeTurn = undefined;
        this.state.activeTurnMessages = [];
        this.state.activeTurnToolStates.clear();
        break;
    }

    this.state.entryIds.add(entry.id);
    this.state.tailId = entry.id;
  }

  private validateEntries(entries: readonly KanaSessionTimelineEntry[]): void {
    let tailId = this.state.tailId;
    let activeTurn = this.state.activeTurn;
    const batchEntryIds = new Set<string>();
    const batchTurnIds = new Set<string>();
    const batchMessageIds = new Set<string>();
    const batchLogicalMessageIds = new Set<MessageId>();
    const batchCompactionIds = new Set<string>();
    const batchStateToolCallKeys = new Set<string>();
    let activeTurnMessages: Message[] = [...this.state.activeTurnMessages];

    for (const entry of entries) {
      if (entry.parentId !== tailId) {
        throw new Error(
          `Kana session entry ${entry.id} does not follow parent ${tailId ?? "null"}.`,
        );
      }
      if (this.state.entryIds.has(entry.id) || batchEntryIds.has(entry.id)) {
        throw new Error(`Duplicate Kana session entry id: ${entry.id}`);
      }

      switch (entry.type) {
        case "turn_start":
          if (activeTurn) {
            throw new Error(
              `Kana session turn ${entry.turnId} started before turn ${activeTurn.turnId} ended.`,
            );
          }
          if (this.state.turnIds.has(entry.turnId) || batchTurnIds.has(entry.turnId)) {
            throw new Error(`Duplicate Kana session turn id: ${entry.turnId}`);
          }
          activeTurn = entry;
          activeTurnMessages = [];
          batchTurnIds.add(entry.turnId);
          break;

        case "message":
          if (!activeTurn) {
            throw new Error(`Kana session message ${entry.id} is outside a turn.`);
          }
          if (
            this.state.logicalMessageIds.has(entry.message.id) ||
            batchLogicalMessageIds.has(entry.message.id)
          ) {
            throw new Error(`Duplicate Kana logical message id: ${entry.message.id}`);
          }
          batchMessageIds.add(entry.id);
          batchLogicalMessageIds.add(entry.message.id);
          activeTurnMessages.push(entry.message);
          break;

        case "context_compaction":
          if (
            !this.state.messageIdSet.has(entry.coversThroughId) &&
            !batchMessageIds.has(entry.coversThroughId)
          ) {
            throw new Error(
              `Kana session compaction ${entry.id} references unknown message ${entry.coversThroughId}.`,
            );
          }
          if (
            entry.baseCompactionId !== undefined &&
            !this.state.compactionIds.has(entry.baseCompactionId) &&
            !batchCompactionIds.has(entry.baseCompactionId)
          ) {
            throw new Error(
              `Kana session compaction ${entry.id} references unknown checkpoint ${entry.baseCompactionId}.`,
            );
          }
          batchCompactionIds.add(entry.id);
          break;

        case "state":
          if (entry.toolCallId !== undefined) {
            if (!activeTurn) {
              throw new Error(`Kana session state ${entry.id} with toolCallId is outside a turn.`);
            }
            const dedupeKey = stateToolCallKey(entry.key, entry.toolCallId);
            if (
              this.state.stateToolCallKeys.has(dedupeKey) ||
              batchStateToolCallKeys.has(dedupeKey)
            ) {
              throw new Error(
                `Duplicate Kana state "${entry.key}" tool call id: ${entry.toolCallId}`,
              );
            }
            const ownerId = entry.parentToolCallId ?? entry.toolCallId;
            if (!findToolCall(activeTurnMessages, ownerId)) {
              throw new Error(
                `Kana session state ${entry.id} references unknown tool call ${ownerId}.`,
              );
            }
            batchStateToolCallKeys.add(dedupeKey);
          }
          break;

        case "turn_end":
          if (activeTurn?.turnId !== entry.turnId) {
            throw new Error(
              activeTurn
                ? `Session turn ${activeTurn.turnId} is active, not ${entry.turnId}.`
                : `Session turn ${entry.turnId} is not active.`,
            );
          }
          activeTurn = undefined;
          activeTurnMessages = [];
          break;
      }

      batchEntryIds.add(entry.id);
      tailId = entry.id;
    }
  }

  private assertActiveTurn(turnId: string): void {
    if (this.state.activeTurn?.turnId !== turnId) {
      throw new Error(
        this.state.activeTurn
          ? `Session turn ${this.state.activeTurn.turnId} is active, not ${turnId}.`
          : `Session turn ${turnId} is not active.`,
      );
    }
  }
}

export function createKanaSessionJournal(
  session: KanaSessionMetadata,
  timeline: readonly KanaSessionTimelineEntry[] = [],
): KanaSessionJournal {
  return new KanaSessionJournal(session, timeline);
}

function findUnresolvedToolCalls(messages: readonly Message[]): ToolCallContent[] {
  const unresolved = new Map<string, ToolCallContent>();

  for (const message of messages) {
    if (message.role === "assistant") {
      for (const content of message.content) {
        if (content.type === "tool_call") {
          unresolved.set(content.id, content);
        }
      }
      continue;
    }
    if (message.role === "tool") {
      unresolved.delete(message.toolCallId);
    }
  }

  return [...unresolved.values()];
}

function findToolCall(
  messages: readonly Message[],
  toolCallId: string,
): ToolCallContent | undefined {
  for (const message of messages) {
    if (message.role !== "assistant") {
      continue;
    }
    const toolCall = message.content.find(
      (content): content is ToolCallContent =>
        content.type === "tool_call" && content.id === toolCallId,
    );
    if (toolCall) {
      return toolCall;
    }
  }
  return undefined;
}

function stateToolCallKey(key: string, toolCallId: string): string {
  return `${key}\u0000${toolCallId}`;
}
