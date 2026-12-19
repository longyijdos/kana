import {
  type AssistantContent,
  AssistantEventStream,
  type AssistantMessage,
  AssistantMessageBuilder,
  BaseModel,
  type ModelContext,
  type ModelMetadata,
  type ModelUsage,
  type ToolCallContent,
} from "../../src/core";
import { messageIdentityForTest } from "./messages";

export const TEST_MODEL_METADATA: ModelMetadata = {
  provider: "test",
  model: "test",
  contextWindow: 128_000,
  maxOutputTokens: 16_000,
  supportsParallelToolCalls: true,
  protocol: null,
  supportsHostedWebSearch: false,
  supportsImageInput: false,
};

export type TestModelHandler = (
  stream: AssistantEventStream,
  context: ModelContext,
  callIndex: number,
) => void;

export class TestModel extends BaseModel {
  readonly metadata: ModelMetadata;
  readonly contexts: ModelContext[] = [];

  constructor(
    private readonly onStream: TestModelHandler,
    metadata?: Partial<ModelMetadata>,
  ) {
    super();
    this.metadata = { ...TEST_MODEL_METADATA, ...metadata };
  }

  stream(context: ModelContext): AssistantEventStream {
    this.contexts.push({
      ...context,
      messages: [...context.messages],
      ...(context.tools ? { tools: [...context.tools] } : {}),
    });
    const stream = new AssistantEventStream();
    const callIndex = this.contexts.length;
    queueMicrotask(() => {
      this.onStream(stream, context, callIndex);
    });
    return stream;
  }
}

export function emitTextMessage(
  stream: AssistantEventStream,
  text: string,
  options: {
    usage?: ModelUsage;
    identity?: Pick<AssistantMessage, "id" | "provenance">;
  } = {},
): void {
  const empty: AssistantMessage = {
    ...(options.identity ?? messageIdentityForTest("assistant")),
    role: "assistant",
    content: [],
  };
  const message: AssistantMessage = {
    ...empty,
    content: [{ type: "text", text }],
  };
  stream.push({ type: "start", snapshot: empty });
  stream.push({ type: "text_start", contentIndex: 0, snapshot: message });
  stream.push({ type: "text_delta", contentIndex: 0, delta: text, snapshot: message });
  stream.push({ type: "text_end", contentIndex: 0, content: text, snapshot: message });
  stream.end({ type: "done", reason: "stop", message, usage: options.usage });
}

export function emitToolCallMessages(
  stream: AssistantEventStream,
  toolCalls: readonly (Omit<ToolCallContent, "type"> & { rawArgs?: string })[],
): void {
  const message = new AssistantMessageBuilder();
  stream.push({ type: "start", snapshot: message.snapshot() });
  for (const [index, call] of toolCalls.entries()) {
    const toolCall: ToolCallContent = {
      type: "tool_call",
      id: call.id,
      name: call.name,
      args: call.args,
      ...(call.rawArgs === undefined ? {} : { rawArgs: call.rawArgs }),
    };
    message.add(toolCall);
    stream.push({ type: "toolcall_start", contentIndex: index, snapshot: message.snapshot() });
    stream.push({
      type: "toolcall_end",
      contentIndex: index,
      toolCall,
      snapshot: message.snapshot(),
    });
  }
  stream.end({ type: "done", reason: "toolUse", message: message.snapshot() });
}

export function emitStreamError(
  stream: AssistantEventStream,
  reason: "aborted" | "error",
  error: unknown,
  content: AssistantContent[] = [],
): void {
  stream.error({
    type: "error",
    reason,
    error,
    snapshot: {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content,
    },
  });
}
