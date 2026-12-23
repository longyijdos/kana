import type { Message } from "./messages";
import type { ToolSpec } from "./tool";

// Provider-facing invocation context. Static transport settings live in each
// adapter's config; per-Agent policy and signal belong to each invocation.
export type ModelContext = {
  readonly system?: string;
  readonly messages: readonly Message[];
  readonly tools?: readonly ToolSpec[];
  readonly toolChoice?: "auto" | "none";
  readonly webSearch?: boolean;
  readonly imageInput?: boolean;
  readonly parallelToolCalls?: boolean;
  // Per-request completion ceiling after the caller accounts for the prompt.
  // Providers decide whether and how their wire protocol can express it.
  readonly maxOutputTokens?: number;
  readonly signal?: AbortSignal;
};
