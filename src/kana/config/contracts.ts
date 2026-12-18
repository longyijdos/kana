import type { AgentConfig } from "@/agent";
import type { LogLevel } from "@/logging";
import type { OpenAICodexReasoningSummary } from "@/providers";
import type { KanaConfigurableBuiltInToolName } from "../tools/names";

export const KANA_BUILT_IN_MODEL_PROVIDERS = ["deepseek", "openai-codex"] as const;
export const KANA_CUSTOM_MODEL_PROVIDER_PATTERN = "^custom:[a-z0-9][a-z0-9_-]{0,63}$";

export type KanaCustomModelProvider = `custom:${string}`;
export type KanaModelProvider =
  | (typeof KANA_BUILT_IN_MODEL_PROVIDERS)[number]
  | KanaCustomModelProvider;

const customModelProviderPattern = new RegExp(KANA_CUSTOM_MODEL_PROVIDER_PATTERN);

export function isKanaCustomModelProvider(value: string): value is KanaCustomModelProvider {
  return customModelProviderPattern.test(value);
}

export function isKanaModelProvider(value: string): value is KanaModelProvider {
  return (
    KANA_BUILT_IN_MODEL_PROVIDERS.some((provider) => provider === value) ||
    isKanaCustomModelProvider(value)
  );
}

export type KanaDeepSeekProviderConfig = {
  readonly apiKeyEnv: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
};

export type KanaOpenAICodexProviderConfig = {
  readonly reasoningSummary: OpenAICodexReasoningSummary;
  readonly timeoutMs: number;
  readonly maxRetries: number;
};

export type KanaProviderConfig = {
  readonly deepseek: KanaDeepSeekProviderConfig;
  readonly "openai-codex": KanaOpenAICodexProviderConfig;
};

export type KanaModelConfig = {
  readonly provider: KanaModelProvider;
  readonly name: string;
  readonly reasoningEffort?: string;
  readonly maxOutputTokens?: number;
  readonly contextLimit?: number;
};

export type KanaRepeatedToolCallsConfig = {
  readonly reminderThresholds: readonly number[];
  readonly excludedTools: readonly string[];
};

type KanaBackgroundJobsConfig = {
  readonly maxConcurrent: number;
};

type KanaSubagentsConfig = {
  readonly maxLive: number;
};

export type KanaAgentRuntimeConfig = {
  readonly webSearch: boolean;
  readonly imageInput: boolean;
  readonly maxTurns: number;
  readonly toolDeadlineMs: number;
  readonly parallelToolCalls: boolean;
  readonly maxParallelToolCalls: number;
};

export type KanaAgentConfig = KanaAgentRuntimeConfig & {
  readonly codemode: NonNullable<AgentConfig["codemode"]>;
  readonly runCodeDeadlineMs: number;
  readonly model: KanaModelConfig;
  readonly tools: readonly KanaConfigurableBuiltInToolName[];
  readonly goalMaxRounds: number;
  readonly shellMaxTimeoutMs: number;
  readonly toolResultArtifacts: boolean;
  readonly maxToolContentTokens: number;
  readonly backgroundJobs: KanaBackgroundJobsConfig;
  readonly subagents: KanaSubagentsConfig;
  readonly repeatedToolCalls: KanaRepeatedToolCallsConfig;
};

type KanaModelConfigOverride = Partial<KanaModelConfig>;

type KanaMemoryAgentConfig = KanaAgentRuntimeConfig & {
  readonly model: KanaModelConfigOverride;
};

export const KANA_TOOL_APPROVAL_MODES = ["always", "unless_trusted", "never"] as const;

export type KanaToolApprovalMode = (typeof KANA_TOOL_APPROVAL_MODES)[number];

export type KanaToolApprovalConfig = {
  readonly mode: KanaToolApprovalMode;
};

export const KANA_NOTIFICATION_BACKENDS = [
  "auto",
  "off",
  "bell",
  "osc9",
  "osc777",
  "kitty",
] as const;

export type KanaNotificationBackend = (typeof KANA_NOTIFICATION_BACKENDS)[number];

export type KanaNotificationConfig = {
  readonly backend: KanaNotificationBackend;
  readonly onAgentCompleted: boolean;
  readonly onApprovalRequired: boolean;
};

export type KanaTuiConfig = {
  readonly theme: string;
  readonly hyperlinks: boolean;
  readonly renderLatex: boolean;
  readonly renderMermaid: boolean;
  readonly smoothTextStreaming: boolean;
  readonly collapseLongPastes: boolean;
};

export const KANA_TUI_THEME_NAME_PATTERN = "^[a-z0-9][a-z0-9_-]{0,63}$";
const KANA_TUI_THEME_NAME_REGEX = new RegExp(KANA_TUI_THEME_NAME_PATTERN);

export function isKanaTuiThemeName(value: string): boolean {
  return KANA_TUI_THEME_NAME_REGEX.test(value);
}

type KanaMemoryConfig = {
  readonly enabled: boolean;
  readonly maxChars: number;
  readonly dailyRetentionDays?: number;
  readonly agent: KanaMemoryAgentConfig;
};

type KanaLoggingConfig = {
  readonly level: LogLevel;
};

export type KanaConfig = {
  readonly provider: KanaProviderConfig;
  readonly agent: KanaAgentConfig;
  readonly approval: KanaToolApprovalConfig;
  readonly notification: KanaNotificationConfig;
  readonly tui: KanaTuiConfig;
  readonly memory: KanaMemoryConfig;
  readonly logging: KanaLoggingConfig;
};

// A mutable copy handed to KanaConfigStore.update callbacks.
export type KanaConfigDraft = DeepMutable<KanaConfig>;

type DeepMutable<T> = T extends readonly (infer U)[]
  ? U[]
  : T extends object
    ? { -readonly [K in keyof T]: DeepMutable<T[K]> }
    : T;
