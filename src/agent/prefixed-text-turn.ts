import {
  type AssistantMessage,
  type AssistantMessageEvent,
  addModelUsage,
  createMessageIdentity,
  extractAssistantText,
  type Message,
  type Model,
  type ModelContext,
  type ModelUsage,
  type ToolCallContent,
  type ToolResultMessage,
  type UserMessage,
} from "@/core";

const TOOL_DISABLED_REFUSAL_MESSAGE =
  "Tools are unavailable for this request. Reply in plain text only without calling tools.";

export type PrefixedTextTurnPrefix = Omit<ModelContext, "signal">;

type PrefixedTextTurnRetry = Extract<AssistantMessageEvent, { type: "retry_start" }>["retry"];

type PrefixedTextTurnOptions = {
  readonly model: Model;
  readonly prefix: PrefixedTextTurnPrefix;
  readonly prompt: UserMessage;
  readonly signal?: AbortSignal;
  readonly maxToolRefusalRetries?: number;
  readonly onRetryStart?: (retry: PrefixedTextTurnRetry) => void;
  readonly onRetryEnd?: (attempt: number) => void;
  readonly onStreamStart?: () => void;
  readonly onText?: (text: string) => void;
};

type PrefixedTextTurnResult = {
  readonly text: string;
  readonly message: AssistantMessage;
  readonly usage?: ModelUsage;
};

// Runs a text-only turn on top of an existing model request prefix without
// mutating system instructions or tools, preserving provider prompt caches.
export async function runPrefixedTextTurn(
  options: PrefixedTextTurnOptions,
): Promise<PrefixedTextTurnResult> {
  const messages: Message[] = [...options.prefix.messages, options.prompt];
  const maxRetries = options.maxToolRefusalRetries ?? 1;
  let totalUsage: ModelUsage | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    options.signal?.throwIfAborted();
    const response = options.model.stream({
      ...options.prefix,
      toolChoice: "none",
      messages,
      signal: options.signal,
    });
    let completed:
      | {
          readonly reason: Extract<AssistantMessageEvent, { type: "done" }>["reason"];
          readonly message: AssistantMessage;
          readonly usage?: ModelUsage;
        }
      | undefined;

    for await (const event of response) {
      switch (event.type) {
        case "retry_start":
          options.onRetryStart?.(event.retry);
          break;
        case "retry_end":
          options.onRetryEnd?.(event.attempt);
          break;
        case "start":
          options.onStreamStart?.();
          break;
        case "text_start":
        case "text_delta":
        case "text_end":
          options.onText?.(extractAssistantText(event.snapshot));
          break;
        case "done":
          completed = {
            reason: event.reason,
            message: { ...event.message, stopReason: event.reason },
            usage: event.usage ?? event.message.usage,
          };
          break;
        case "error":
          throw event.error;
      }
    }

    if (!completed) {
      throw new Error("Model stream ended without a done or error event.");
    }

    if (completed.usage) {
      totalUsage = addModelUsage(totalUsage, completed.usage);
    }

    const text = extractAssistantText(completed.message);
    const toolCalls = completed.message.content.filter(
      (content): content is ToolCallContent => content.type === "tool_call",
    );
    if (completed.reason === "toolUse" && toolCalls.length > 0 && attempt < maxRetries) {
      if (text) {
        options.onText?.("");
      }
      messages.push(
        completed.message,
        ...toolCalls.map(
          (call): ToolResultMessage => ({
            ...createMessageIdentity({ kind: "tool_result" }),
            role: "tool",
            toolCallId: call.id,
            toolName: call.name,
            content: TOOL_DISABLED_REFUSAL_MESSAGE,
            isError: true,
          }),
        ),
      );
      continue;
    }

    options.onText?.(text);
    return {
      text,
      message: completed.message,
      usage: totalUsage,
    };
  }

  throw new Error("Prefixed text turn exhausted retries without completing.");
}
