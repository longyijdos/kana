import type { ModelContext } from "./context";
import type { AssistantMessage } from "./messages";
import type { ReadableAssistantEventStream } from "./stream";

export type { ModelUsage } from "./usage";

type ModelProtocol = "chat-completions" | "responses";

export type ModelReasoningMetadata = {
  readonly efforts: readonly [string, ...string[]];
  readonly defaultEffort: string;
};

export type ModelMetadata = {
  readonly provider: string;
  readonly model: string;
  // Shared wire codec used by the provider adapter. In-process or fully
  // provider-specific implementations use null.
  readonly protocol: ModelProtocol | null;
  readonly contextWindow: number;
  // Provider hard limit for one completion, distinct from the request budget.
  readonly maxOutputTokens: number;
  // Capability of the concrete model and wire protocol, not only the provider.
  readonly supportsParallelToolCalls: boolean;
  // Provider/model capability only; Agent policy may still disable it.
  readonly supportsHostedWebSearch: boolean;
  // Input modality capability only; Agent policy may still disable it.
  readonly supportsImageInput: boolean;
  // Extra streamed assistant fields that the owning Chat Completions adapter
  // may preserve and replay for the same endpoint and model.
  readonly assistantReplayFields?: readonly string[];
  // User-configurable reasoning controls. Omission does not imply that the
  // model cannot reason internally; it means Kana must not expose controls.
  readonly reasoning?: ModelReasoningMetadata;
};

export interface Model {
  readonly metadata: ModelMetadata;

  stream(context: ModelContext): ReadableAssistantEventStream;

  generate(context: ModelContext): Promise<AssistantMessage>;
}

export abstract class BaseModel implements Model {
  abstract readonly metadata: ModelMetadata;

  abstract stream(context: ModelContext): ReadableAssistantEventStream;

  generate(context: ModelContext): Promise<AssistantMessage> {
    // Keep one behavioral path: generate is just stream collection.
    return this.stream(context).result();
  }
}
