import type { ModelMetadata } from "@/core";
import type { CustomProviderModelConfigBase } from "../http";

export type OpenAIResponsesModelConfig = CustomProviderModelConfigBase & {
  metadata: Omit<ModelMetadata, "provider" | "model" | "protocol" | "assistantReplayFields">;
};
