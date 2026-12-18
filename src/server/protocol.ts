import type { AssistantMessage, Message } from "@/core";
import type { KanaSessionTimelineEntry } from "@/kana";
import { stringifyJsonSafe, toErrorObject } from "@/utils";

export type ServerEventType =
  | "snapshot"
  | "run.started"
  | "run.completed"
  | "run.failed"
  | "session.changed"
  | "input.queue_changed"
  | "input.committed"
  | "todo.changed"
  | "goal.changed"
  | "assistant.started"
  | "assistant.delta"
  | "assistant.content"
  | "assistant.completed"
  | "model_turn.started"
  | "model_turn.completed"
  | "tool.started"
  | "tool.updated"
  | "tool.completed"
  | "tool.paused"
  | "tool.resumed"
  | "context.updated"
  | "context.compaction_started"
  | "context.compacted"
  | "approval.required"
  | "approval.resolved";

export type ServerEvent = {
  schema_version: 1;
  type: ServerEventType;
  session_id: string | null;
  run_id: string | null;
  data: unknown;
};

// Strips provider replay state, which is opaque and not part of the API.
export function projectMessage(message: Message) {
  if (message.role !== "assistant") return message;
  return {
    ...message,
    content: message.content.map(({ providerState: _providerState, ...content }) => content),
  };
}

export function projectTimelineEntry(entry: KanaSessionTimelineEntry) {
  if (entry.type !== "message") return entry;
  const { message, ...metadata } = entry;
  return { ...metadata, message_id: message.id };
}

export function projectAssistant(message: AssistantMessage) {
  return projectMessage(message);
}

export const stringifyJson = stringifyJsonSafe;
export const projectError = toErrorObject;
