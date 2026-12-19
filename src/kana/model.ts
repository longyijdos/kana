import type { Model, ModelMetadata, ModelReasoningMetadata } from "@/core";
import { createNoopLogger, type Logger } from "@/logging";
import {
  DEEPSEEK_MODELS,
  DeepSeekModel,
  type DeepSeekReasoningEffort,
  OPENAI_CODEX_MODELS,
  type OpenAICodexCredentialProvider,
  OpenAICodexModel,
  type OpenAICodexReasoningEffort,
  OpenAICompatibleModel,
  OpenAIResponsesModel,
} from "@/providers";
import { KanaOpenAICodexAuth } from "./auth/openai-codex";
import {
  getKanaCustomProviderEntry,
  getKanaCustomProviderModel,
  type KanaAgentRuntimeConfig,
  type KanaCustomProviderSnapshot,
  type KanaDeepSeekProviderConfig,
  type KanaModelConfig,
  type KanaModelProvider,
  type KanaOpenAICodexProviderConfig,
  type KanaProviderConfig,
  loadKanaCustomProviderSnapshot,
} from "./config";
import type { KanaCustomModelProvider } from "./config/contracts";
import { getKanaConfigPaths } from "./path";

export type KanaSelectedProviderConfig =
  | { provider: "deepseek"; config: KanaDeepSeekProviderConfig }
  | { provider: "openai-codex"; config: KanaOpenAICodexProviderConfig }
  | { provider: KanaCustomModelProvider };

export type CreateKanaModelOptions = {
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  sessionId?: string;
  openAICodexCredentialProvider?: OpenAICodexCredentialProvider;
  customProviderSnapshot?: KanaCustomProviderSnapshot;
};

export type KanaAgentModelRuntime = {
  model: Model;
  webSearch: boolean;
  imageInput: boolean;
  parallelToolCalls: boolean;
  maxOutputTokens: number;
  contextLimit: number;
};

export function createKanaAgentModelRuntime(
  config: KanaAgentRuntimeConfig & { model: KanaModelConfig },
  providers: KanaProviderConfig,
  options: CreateKanaModelOptions = {},
): KanaAgentModelRuntime {
  const model = createKanaModel(
    config.model,
    selectKanaProviderConfig(providers, config.model.provider),
    options,
  );

  return {
    model,
    webSearch: config.webSearch && model.metadata.supportsHostedWebSearch,
    imageInput: config.imageInput && model.metadata.supportsImageInput,
    parallelToolCalls: config.parallelToolCalls && model.metadata.supportsParallelToolCalls,
    maxOutputTokens: Math.min(
      config.model.maxOutputTokens ?? model.metadata.maxOutputTokens,
      model.metadata.maxOutputTokens,
    ),
    contextLimit: Math.min(
      config.model.contextLimit ?? model.metadata.contextWindow,
      model.metadata.contextWindow,
    ),
  };
}

export function selectKanaProviderConfig(
  config: KanaProviderConfig,
  provider: KanaModelProvider,
): KanaSelectedProviderConfig {
  switch (provider) {
    case "deepseek":
      return { provider, config: config.deepseek };
    case "openai-codex":
      return { provider, config: config["openai-codex"] };
    default:
      return { provider };
  }
}

export function createKanaModel(
  modelConfig: KanaModelConfig,
  providerConfig: KanaSelectedProviderConfig,
  options: CreateKanaModelOptions = {},
): Model {
  if (modelConfig.provider !== providerConfig.provider) {
    throw new Error(
      `Model provider ${modelConfig.provider} does not match ${providerConfig.provider} configuration.`,
    );
  }

  const env = options.env ?? process.env;
  switch (providerConfig.provider) {
    case "deepseek": {
      const metadata = DEEPSEEK_MODELS[modelConfig.name as keyof typeof DEEPSEEK_MODELS];
      if (!metadata) {
        throw new Error(`Unsupported DeepSeek model: ${modelConfig.name}`);
      }
      const apiKey = env[providerConfig.config.apiKeyEnv];
      if (!apiKey) {
        throw new Error(
          `Missing ${providerConfig.config.apiKeyEnv}. Set it in your environment or update ${getKanaConfigPaths(env).configPath}.`,
        );
      }
      const reasoningEffort = resolveKanaModelReasoning(
        metadata.reasoning,
        modelConfig.reasoningEffort,
        `DeepSeek model "${modelConfig.name}"`,
      ) as DeepSeekReasoningEffort | undefined;

      return new DeepSeekModel({
        provider: "deepseek",
        model: modelConfig.name,
        apiKey,
        reasoningEffort,
        timeoutMs: providerConfig.config.timeoutMs,
        maxRetries: providerConfig.config.maxRetries,
        logger: options.logger,
      });
    }
    case "openai-codex": {
      const metadata = OPENAI_CODEX_MODELS[modelConfig.name as keyof typeof OPENAI_CODEX_MODELS];
      if (!metadata) {
        throw new Error(`Unsupported OpenAI Codex model: ${modelConfig.name}`);
      }
      const credentialProvider =
        options.openAICodexCredentialProvider ??
        new KanaOpenAICodexAuth({
          env,
          getLogger: () => options.logger ?? createNoopLogger(),
        });
      const reasoningEffort = resolveKanaModelReasoning(
        metadata.reasoning,
        modelConfig.reasoningEffort,
        `OpenAI Codex model "${modelConfig.name}"`,
      ) as OpenAICodexReasoningEffort | undefined;

      return new OpenAICodexModel({
        provider: "openai-codex",
        model: modelConfig.name,
        sessionId: options.sessionId,
        credentialProvider,
        reasoningEffort,
        reasoningSummary: providerConfig.config.reasoningSummary,
        timeoutMs: providerConfig.config.timeoutMs,
        maxRetries: providerConfig.config.maxRetries,
        logger: options.logger,
      });
    }
    default: {
      const id = providerConfig.provider;
      try {
        const { provider, error, filePath } = getKanaCustomProviderEntry(
          options.customProviderSnapshot ?? loadKanaCustomProviderSnapshot(env),
          id,
        );
        if (error) throw error;
        const model = getKanaCustomProviderModel(provider, modelConfig.name);
        const reasoningEffort = resolveKanaModelReasoning(
          model.metadata.reasoning,
          modelConfig.reasoningEffort,
          `Custom model "${model.name}"`,
        );
        const apiKey = provider.apiKeyEnv ? env[provider.apiKeyEnv] : undefined;
        if (provider.apiKeyEnv && !apiKey) {
          throw new Error(
            `Missing ${provider.apiKeyEnv}. Set it in your environment or update ${filePath}.`,
          );
        }

        const config = {
          provider: id,
          model: model.name,
          baseUrl: provider.baseUrl,
          apiKey,
          headers: provider.headers,
          requestParams: model.params,
          metadata: model.metadata,
          reasoningEffort,
          timeoutMs: provider.timeoutMs,
          maxRetries: provider.maxRetries,
          logger: options.logger,
        };
        return model.protocol === "responses"
          ? new OpenAIResponsesModel({ ...config, sessionId: options.sessionId })
          : new OpenAICompatibleModel(config);
      } catch (error) {
        options.logger?.error("custom_provider.initialization_failed", {
          component: "custom_provider",
          phase: "initialize",
          errorCode: "CUSTOM_PROVIDER_INITIALIZATION_ERROR",
          provider: id,
          model: modelConfig.name,
          error,
        });
        throw error;
      }
    }
  }
}

export function resolveKanaModelMetadata(
  provider: KanaModelProvider,
  name: string,
  options: Pick<CreateKanaModelOptions, "env" | "customProviderSnapshot"> = {},
): ModelMetadata | undefined {
  switch (provider) {
    case "deepseek":
      return DEEPSEEK_MODELS[name as keyof typeof DEEPSEEK_MODELS];
    case "openai-codex":
      return OPENAI_CODEX_MODELS[name as keyof typeof OPENAI_CODEX_MODELS];
    default: {
      try {
        const snapshot =
          options.customProviderSnapshot ?? loadKanaCustomProviderSnapshot(options.env);
        const { provider: customProvider, error } = getKanaCustomProviderEntry(snapshot, provider);
        if (error) return undefined;
        const model = getKanaCustomProviderModel(customProvider, name);
        return {
          ...model.metadata,
          provider,
          model: model.name,
          protocol: model.protocol,
        };
      } catch {
        return undefined;
      }
    }
  }
}

export function resolveKanaModelReasoning(
  reasoning: ModelReasoningMetadata | undefined,
  configuredEffort?: string,
  modelLabel = "Selected model",
): string | undefined {
  if (!reasoning) {
    if (configuredEffort !== undefined) {
      throw new Error(`${modelLabel} does not expose reasoning controls.`);
    }
    return undefined;
  }

  const effort = configuredEffort ?? reasoning.defaultEffort;
  if (!reasoning.efforts.includes(effort)) {
    throw new Error(
      `${modelLabel} reasoning_effort must be one of: ${reasoning.efforts.join(", ")}.`,
    );
  }
  return effort;
}
