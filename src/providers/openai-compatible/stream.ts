import type { AssistantEventStream, AssistantMessageBuilder, ToolCallContent } from "@/core";
import { isRecord } from "@/utils";
import { parseToolArguments } from "../tool-arguments";
import type {
  OpenAICompatibleChunk,
  OpenAICompatibleDelta,
  OpenAICompatibleFinishReason,
  OpenAICompatibleStreamState,
  OpenAICompatibleToolCallDelta,
  PendingOpenAICompatibleToolCall,
} from "./types";
import { OPENAI_COMPATIBLE_ASSISTANT_REPLAY_TYPE } from "./types";

export function applyOpenAICompatibleChunk(
  stream: AssistantEventStream,
  message: AssistantMessageBuilder,
  state: OpenAICompatibleStreamState,
  chunk: OpenAICompatibleChunk,
): void {
  if (chunk.error !== undefined) {
    throw new Error("OpenAI-compatible provider returned an error event in its completion stream.");
  }
  // Some proxies attach a partial usage object to every streamed chunk and only
  // fill in total_tokens on the final one. Ignore incomplete snapshots instead
  // of failing the whole turn.
  if (chunk.usage && typeof chunk.usage.total_tokens === "number") {
    state.usage = toModelUsage(chunk.usage);
  }

  for (const choice of chunk.choices ?? []) {
    // Kana requests one completion. Ignore defensive extra choices instead of
    // interleaving independent assistant messages into one core message.
    if ((choice.index ?? 0) !== 0) {
      continue;
    }

    captureAssistantReplayDelta(state, choice.delta);
    if (choice.delta?.reasoning_content) {
      applyThinkingDelta(stream, message, state, choice.delta.reasoning_content);
    }
    if (choice.delta?.content) {
      applyTextDelta(stream, message, state, choice.delta.content);
    }
    for (const toolCallDelta of choice.delta?.tool_calls ?? []) {
      applyToolCallDelta(stream, message, state, toolCallDelta);
    }
    if (choice.finish_reason) {
      if (!isSupportedFinishReason(choice.finish_reason)) {
        throw new Error(
          `OpenAI-compatible provider stream finished with unsupported reason ${choice.finish_reason}.`,
        );
      }
      state.finishReason = choice.finish_reason;
      settleAssistantReplay(state);
    }
  }
}

export function finishOpenAICompatibleAssistantReplay(
  message: AssistantMessageBuilder,
  state: OpenAICompatibleStreamState,
  options?: { settledOnly?: boolean },
): void {
  const replay = state.assistantReplay;
  const values = options?.settledOnly ? replay?.settledValues : replay?.values;
  if (!replay || !values || values.size === 0 || message.content.length === 0) {
    return;
  }

  const carrierIndex = options?.settledOnly
    ? message.content.findIndex((block) => block.type === "text")
    : 0;
  if (carrierIndex === -1) {
    return;
  }

  message.update(carrierIndex, (carrier) => ({
    ...carrier,
    providerState: {
      provider: replay.provider,
      value: {
        type: OPENAI_COMPATIBLE_ASSISTANT_REPLAY_TYPE,
        model: replay.model,
        baseUrl: replay.baseUrl,
        fields: Object.fromEntries(values),
      },
    },
  }));
}

export function finishOpenAICompatibleContent(
  stream: AssistantEventStream,
  message: AssistantMessageBuilder,
  state: OpenAICompatibleStreamState,
): void {
  for (const [contentIndex, content] of message.content.entries()) {
    if (state.endedContentIndexes.has(contentIndex)) {
      continue;
    }
    if (content.type === "thinking" || content.type === "text") {
      finishContentAtIndex(stream, message, state, contentIndex);
    }
  }
}

export function finishOpenAICompatibleToolCalls(
  stream: AssistantEventStream,
  message: AssistantMessageBuilder,
  state: OpenAICompatibleStreamState,
): void {
  for (const [contentIndex, content] of message.content.entries()) {
    if (content.type === "tool_call" && !state.endedContentIndexes.has(contentIndex)) {
      finishToolCall(stream, message, state, contentIndex, content);
    }
  }
}

export function getOpenAICompatibleDoneReason(
  finishReason: OpenAICompatibleFinishReason | undefined,
): "stop" | "length" | "toolUse" {
  switch (finishReason) {
    case "length":
      return "length";
    case "tool_calls":
      return "toolUse";
    case "stop":
    case undefined:
      return "stop";
  }
}

function settleAssistantReplay(state: OpenAICompatibleStreamState): void {
  const replay = state.assistantReplay;
  if (replay && replay.values.size > 0) {
    replay.settledValues = new Map(replay.values);
  }
}

function captureAssistantReplayDelta(
  state: OpenAICompatibleStreamState,
  delta: OpenAICompatibleDelta | undefined,
): void {
  const replay = state.assistantReplay;
  if (!replay || !delta) {
    return;
  }

  for (const field of replay.fields) {
    const value = delta[field];
    if (value === undefined || value === null) {
      continue;
    }
    replay.values.set(field, mergeAssistantReplayDelta(replay.values.get(field), value, field));
  }
}

function mergeAssistantReplayDelta(current: unknown, delta: unknown, key: string): unknown {
  if (current === undefined) {
    return delta;
  }
  if (typeof current === "string" && typeof delta === "string") {
    return isStableReplayMetadataKey(key) ? delta : current + delta;
  }
  if (Array.isArray(current) && Array.isArray(delta)) {
    const merged = [...current];
    for (const item of delta) {
      const index = readReplayIndex(item);
      if (index === undefined) {
        merged.push(item);
        continue;
      }
      const position = merged.findIndex((candidate) => readReplayIndex(candidate) === index);
      if (position === -1) {
        merged.push(item);
      } else {
        merged[position] = mergeAssistantReplayDelta(merged[position], item, key);
      }
    }
    return merged;
  }
  if (isRecord(current) && isRecord(delta)) {
    const merged = { ...current };
    for (const [field, value] of Object.entries(delta)) {
      merged[field] = mergeAssistantReplayDelta(merged[field], value, field);
    }
    return merged;
  }
  return delta;
}

function readReplayIndex(value: unknown): number | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return typeof value.index === "number" && Number.isInteger(value.index) ? value.index : undefined;
}

function isStableReplayMetadataKey(key: string): boolean {
  return key === "type" || key === "format" || key === "role" || key === "id";
}

function applyThinkingDelta(
  stream: AssistantEventStream,
  message: AssistantMessageBuilder,
  state: OpenAICompatibleStreamState,
  delta: string,
): void {
  let contentIndex = findOpenContentIndex(message, state, "thinking");
  if (contentIndex === -1) {
    contentIndex = message.add({ type: "thinking", text: "" });
    stream.push({ type: "thinking_start", contentIndex, snapshot: message.snapshot() });
  }
  message.appendText(contentIndex, delta);
  stream.push({
    type: "thinking_delta",
    contentIndex,
    delta,
    snapshot: message.snapshot(),
  });
}

function applyTextDelta(
  stream: AssistantEventStream,
  message: AssistantMessageBuilder,
  state: OpenAICompatibleStreamState,
  delta: string,
): void {
  // Reasoning and visible text are separate ordered content blocks. The first
  // visible token establishes the end of the current reasoning block.
  finishContentOfType(stream, message, state, "thinking");

  let contentIndex = findOpenContentIndex(message, state, "text");
  if (contentIndex === -1) {
    settleAssistantReplay(state);
    contentIndex = message.add({ type: "text", text: "" });
    stream.push({ type: "text_start", contentIndex, snapshot: message.snapshot() });
  }
  message.appendText(contentIndex, delta);
  stream.push({
    type: "text_delta",
    contentIndex,
    delta,
    snapshot: message.snapshot(),
  });
}

function applyToolCallDelta(
  stream: AssistantEventStream,
  message: AssistantMessageBuilder,
  state: OpenAICompatibleStreamState,
  delta: OpenAICompatibleToolCallDelta,
): void {
  finishOpenAICompatibleContent(stream, message, state);
  const toolCallIndex = delta.index ?? 0;
  const pending = getPendingToolCall(message, state, toolCallIndex);
  message.update<ToolCallContent>(pending.contentIndex, (call) => ({
    ...call,
    id: delta.id || call.id,
    name: call.name + (delta.function?.name ?? ""),
  }));
  if (pending.isNew) {
    stream.push({
      type: "toolcall_start",
      contentIndex: pending.contentIndex,
      snapshot: message.snapshot(),
    });
  }
  const argumentsDelta = delta.function?.arguments;
  if (argumentsDelta) {
    message.update<ToolCallContent>(pending.contentIndex, (call) => ({
      ...call,
      rawArgs: (call.rawArgs ?? "") + argumentsDelta,
    }));
    stream.push({
      type: "toolcall_delta",
      contentIndex: pending.contentIndex,
      delta: argumentsDelta,
      snapshot: message.snapshot(),
    });
  }
}

function findOpenContentIndex(
  message: AssistantMessageBuilder,
  state: OpenAICompatibleStreamState,
  type: "thinking" | "text",
): number {
  return message.content.findIndex(
    (content, contentIndex) =>
      content.type === type && !state.endedContentIndexes.has(contentIndex),
  );
}

function finishContentOfType(
  stream: AssistantEventStream,
  message: AssistantMessageBuilder,
  state: OpenAICompatibleStreamState,
  type: "thinking" | "text",
): void {
  for (let contentIndex = 0; contentIndex < message.content.length; contentIndex += 1) {
    if (
      !state.endedContentIndexes.has(contentIndex) &&
      message.content[contentIndex]?.type === type
    ) {
      finishContentAtIndex(stream, message, state, contentIndex);
    }
  }
}

function finishContentAtIndex(
  stream: AssistantEventStream,
  message: AssistantMessageBuilder,
  state: OpenAICompatibleStreamState,
  contentIndex: number,
): void {
  const content = message.content[contentIndex];
  if (content?.type === "thinking") {
    stream.push({
      type: "thinking_end",
      contentIndex,
      content: content.text,
      snapshot: message.snapshot(),
    });
  } else if (content?.type === "text") {
    stream.push({
      type: "text_end",
      contentIndex,
      content: content.text,
      snapshot: message.snapshot(),
    });
  } else {
    return;
  }
  state.endedContentIndexes.add(contentIndex);
}

function finishToolCall(
  stream: AssistantEventStream,
  message: AssistantMessageBuilder,
  state: OpenAICompatibleStreamState,
  contentIndex: number,
  toolCall: ToolCallContent,
): void {
  if (!toolCall.id || !toolCall.name) {
    throw new Error("OpenAI-compatible provider returned an incomplete tool call.");
  }
  const completed = message.update<ToolCallContent>(contentIndex, (call) => ({
    ...call,
    args: parseToolArguments(call.rawArgs ?? ""),
  }));
  stream.push({
    type: "toolcall_end",
    contentIndex,
    toolCall: completed,
    snapshot: message.snapshot(),
  });
  state.endedContentIndexes.add(contentIndex);
}

function getPendingToolCall(
  message: AssistantMessageBuilder,
  state: OpenAICompatibleStreamState,
  toolCallIndex: number,
): PendingOpenAICompatibleToolCall {
  const existingContentIndex = state.toolCallContentIndexes.get(toolCallIndex);
  if (existingContentIndex !== undefined) {
    return { contentIndex: existingContentIndex, isNew: false };
  }
  const contentIndex = message.add({
    type: "tool_call",
    id: "",
    name: "",
    args: undefined,
    rawArgs: "",
  });
  state.toolCallContentIndexes.set(toolCallIndex, contentIndex);
  return { contentIndex, isNew: true };
}

function toModelUsage(
  usage: NonNullable<OpenAICompatibleChunk["usage"]>,
): OpenAICompatibleStreamState["usage"] {
  const promptTokens = readTokenCount(usage.prompt_tokens, "prompt_tokens");
  const completionTokens = readTokenCount(usage.completion_tokens, "completion_tokens");
  const totalTokens = readTokenCount(usage.total_tokens, "total_tokens");
  const cachedTokens = readOptionalTokenCount(
    usage.prompt_tokens_details?.cached_tokens,
    "prompt_tokens_details.cached_tokens",
  );

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(cachedTokens === undefined
      ? {}
      : {
          promptCacheHitTokens: cachedTokens,
          promptCacheMissTokens: Math.max(0, promptTokens - cachedTokens),
        }),
    reasoningTokens: readOptionalTokenCount(
      usage.completion_tokens_details?.reasoning_tokens,
      "completion_tokens_details.reasoning_tokens",
    ),
  };
}

function readTokenCount(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`OpenAI-compatible provider returned invalid usage.${name}.`);
  }
  return value;
}

function readOptionalTokenCount(value: unknown, name: string): number | undefined {
  return value === undefined ? undefined : readTokenCount(value, name);
}

function isSupportedFinishReason(value: string): value is OpenAICompatibleFinishReason {
  return value === "stop" || value === "length" || value === "tool_calls";
}
