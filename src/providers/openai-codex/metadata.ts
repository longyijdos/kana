import type { ModelMetadata } from "@/core";

export type OpenAICodexModelMetadata = ModelMetadata;

const CODEX_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

function defineCodexModel<const TModel extends string>(
  model: TModel,
  defaultEffort: "low" | "medium",
) {
  return {
    provider: "openai-codex",
    model,
    protocol: "responses",
    contextWindow: 872_000,
    maxOutputTokens: 128_000,
    supportsParallelToolCalls: true,
    supportsHostedWebSearch: true,
    supportsImageInput: true,
    reasoning: {
      efforts: CODEX_REASONING_EFFORTS,
      defaultEffort,
    },
  } as const satisfies OpenAICodexModelMetadata;
}

export const OPENAI_CODEX_MODELS = {
  "gpt-6.2-sol": defineCodexModel("gpt-6.2-sol", "low"),
  "gpt-6.2-astra": defineCodexModel("gpt-6.2-astra", "low"),
  "gpt-6.1-terra": defineCodexModel("gpt-6.1-terra", "low"),
  "gpt-6.1-sol": defineCodexModel("gpt-6.1-sol", "low"),
  "gpt-6-astra": defineCodexModel("gpt-6-astra", "low"),
  "gpt-6-sol": defineCodexModel("gpt-6-sol", "medium"),
  "gpt-6-luna": defineCodexModel("gpt-6-luna", "medium"),
  "gpt-5.6-sol": defineCodexModel("gpt-5.6-sol", "low"),
  "gpt-5.6-terra": defineCodexModel("gpt-5.6-terra", "medium"),
  "gpt-5.6-luna": defineCodexModel("gpt-5.6-luna", "medium"),
} as const satisfies Record<string, OpenAICodexModelMetadata>;

export function getOpenAICodexModelMetadata(model: string): OpenAICodexModelMetadata {
  const metadata = OPENAI_CODEX_MODELS[model as keyof typeof OPENAI_CODEX_MODELS];
  if (!metadata) {
    throw new Error(`Unsupported OpenAI Codex model: ${model}`);
  }
  return metadata;
}
