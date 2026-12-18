import type { ModelMetadata, ModelUsage } from "@/core";
import type { CustomProviderModelConfigBase } from "../http";

export type OpenAICompatibleFinishReason = "stop" | "length" | "tool_calls";

export type OpenAICompatibleModelConfig = CustomProviderModelConfigBase & {
  metadata: Omit<ModelMetadata, "provider" | "model" | "protocol">;
};

export const OPENAI_COMPATIBLE_ASSISTANT_REPLAY_TYPE = "chat_completions_assistant_replay";

type OpenAICompatibleAssistantReplayState = {
  provider: string;
  model: string;
  baseUrl: string;
  fields: ReadonlySet<string>;
  values: Map<string, unknown>;
  // Snapshot of replay fields settled when visible text starts or the choice finishes.
  settledValues?: Map<string, unknown>;
};

export type OpenAICompatibleStreamState = {
  finishReason?: OpenAICompatibleFinishReason;
  endedContentIndexes: Set<number>;
  toolCallContentIndexes: Map<number, number>;
  assistantReplay?: OpenAICompatibleAssistantReplayState;
  usage?: ModelUsage;
};

export type PendingOpenAICompatibleToolCall = {
  contentIndex: number;
  isNew: boolean;
};
