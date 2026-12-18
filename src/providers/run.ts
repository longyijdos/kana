import {
  AssistantEventStream,
  AssistantMessageBuilder,
  type AssistantStopReason,
  ContextWindowExceededError,
  type ModelContext,
  type ModelUsage,
} from "@/core";
import { errorCode } from "@/utils";
import {
  type FetchWithRetriesOptions,
  isProviderInactivityTimeout,
  ProviderHttpError,
} from "./http";
import {
  formatProviderFailure,
  isAbortError,
  type ProviderDiagnostics,
  type ProviderErrorCode,
  type ProviderRequestPhase,
} from "./lifecycle";

export class ProviderStreamError extends Error {
  constructor(
    readonly eventType: string,
    readonly retryable: boolean,
    message: string,
    readonly providerCode?: string,
    readonly providerParam?: string,
    readonly requestId?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export type ProviderRunContext = {
  stream: AssistantEventStream;
  message: AssistantMessageBuilder;
  // Records the phase that a failure will be attributed to.
  setPhase(phase: ProviderRequestPhase): void;
};

export type ProviderRunResult = {
  stopReason: Extract<AssistantStopReason, "stop" | "length" | "toolUse">;
  usage?: ModelUsage;
};

// The shared request lifecycle: each adapter supplies only the part that sends
// its request and parses the response into `message`.
export function streamProviderRequest(
  context: ModelContext,
  options: {
    diagnostics: ProviderDiagnostics;
    normalizeError?: (error: unknown) => unknown;
  },
  run: (run: ProviderRunContext) => Promise<ProviderRunResult>,
): AssistantEventStream {
  const stream = new AssistantEventStream();
  const message = new AssistantMessageBuilder();
  const { diagnostics } = options;
  let phase: ProviderRequestPhase = "validation";

  void (async () => {
    try {
      diagnostics.requestStarted();
      const { stopReason, usage } = await run({
        stream,
        message,
        setPhase: (next) => {
          phase = next;
        },
      });
      stream.end({ type: "done", reason: stopReason, message: message.snapshot(), usage });
      diagnostics.requestCompleted(stopReason);
    } catch (error) {
      const normalized = options.normalizeError?.(error) ?? error;
      diagnostics.requestFailed(
        formatProviderFailure(normalized, {
          phase,
          signal: context.signal,
          timedOut: isProviderInactivityTimeout(error),
          errorCode: classifyProviderError(error, normalized),
          ...(error instanceof ProviderHttpError
            ? { httpStatus: error.status, providerCode: error.providerCode }
            : {}),
          ...(error instanceof ProviderStreamError
            ? {
                eventType: error.eventType,
                ...(error.providerCode === undefined ? {} : { providerCode: error.providerCode }),
              }
            : {}),
        }),
      );
      stream.error({
        type: "error",
        reason: isAbortError(normalized) || context.signal?.aborted ? "aborted" : "error",
        error: normalized,
        snapshot: message.snapshot(),
      });
    }
  })();

  return stream;
}

export function toContextWindowError(
  error: unknown,
  providerLabel: string,
  isContextWindowFailure: (error: ProviderHttpError) => boolean,
): unknown {
  return error instanceof ProviderHttpError && isContextWindowFailure(error)
    ? new ContextWindowExceededError(
        `${providerLabel} rejected the request because its context window was exceeded.`,
        { cause: error },
      )
    : error;
}

export function assertOutputLimit(
  modelLabel: string,
  supported: number,
  ...requested: Array<number | undefined>
): void {
  if (requested.some((tokens) => tokens !== undefined && tokens > supported)) {
    throw new Error(`${modelLabel} supports at most ${supported} output tokens.`);
  }
}

export function createProviderRetryHooks(
  stream: AssistantEventStream,
  diagnostics: ProviderDiagnostics,
  maxRetries: number,
  nextAttempt?: () => number,
): Pick<FetchWithRetriesOptions, "onRetry" | "onRetryEnd"> {
  let lastAttempt = 0;
  return {
    onRetry: (details) => {
      const attempt = nextAttempt ? nextAttempt() : details.attempt;
      lastAttempt = attempt;
      diagnostics.retrying({ ...details, attempt });
      emitProviderRetryStart(stream, {
        attempt,
        maxRetries,
        delayMs: details.delayMs,
        errorCode: details.errorCode,
        httpStatus: details.httpStatus,
        error: details.error,
      });
    },
    onRetryEnd: (attempt) => {
      stream.push({ type: "retry_end", attempt: nextAttempt ? lastAttempt : attempt });
    },
  };
}

export function emitProviderRetryStart(
  stream: AssistantEventStream,
  retry: {
    readonly attempt: number;
    readonly maxRetries: number;
    readonly delayMs: number;
    readonly errorCode:
      | "PROVIDER_HTTP_ERROR"
      | "PROVIDER_NETWORK_ERROR"
      | "PROVIDER_STREAM_TRANSIENT_ERROR";
    readonly httpStatus?: number;
    readonly error?: unknown;
  },
): void {
  stream.push({
    type: "retry_start",
    retry: {
      attempt: retry.attempt,
      maxRetries: retry.maxRetries,
      delayMs: retry.delayMs,
      reason: formatProviderRetryReason({
        errorCode: retry.errorCode,
        httpStatus: retry.httpStatus,
        timedOut: isRetryTimeoutError(retry.error),
      }),
    },
  });
}

export function formatProviderRetryReason(details: {
  readonly errorCode:
    | "PROVIDER_HTTP_ERROR"
    | "PROVIDER_NETWORK_ERROR"
    | "PROVIDER_STREAM_TRANSIENT_ERROR";
  readonly httpStatus?: number;
  readonly timedOut?: boolean;
}): string {
  if (details.errorCode === "PROVIDER_STREAM_TRANSIENT_ERROR") {
    return "Stream interrupted";
  }
  if (details.errorCode === "PROVIDER_NETWORK_ERROR") {
    return details.timedOut ? "Connection timed out" : "Connection error";
  }
  switch (details.httpStatus) {
    case 408:
      return "Request timeout (408)";
    case 409:
      return "Conflict (409)";
    case 429:
      return "Rate limited (429)";
    case 502:
      return "Bad gateway (502)";
    case 503:
      return "Service unavailable (503)";
    case 504:
      return "Gateway timeout (504)";
    case 529:
      return "Overloaded (529)";
    default:
      if (details.httpStatus === undefined) {
        return "Request failed";
      }
      return details.httpStatus >= 500
        ? `Server error (${details.httpStatus})`
        : `HTTP ${details.httpStatus}`;
  }
}

function isRetryTimeoutError(error: unknown): boolean {
  if (isProviderInactivityTimeout(error)) {
    return true;
  }
  if (!(error instanceof Error)) {
    return false;
  }
  const code = errorCode(error);
  return (
    error.name === "TimeoutError" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT"
  );
}

function classifyProviderError(error: unknown, normalized: unknown): ProviderErrorCode | undefined {
  if (normalized instanceof ContextWindowExceededError) {
    return "PROVIDER_CONTEXT_WINDOW_EXCEEDED";
  }
  if (error instanceof ProviderHttpError) {
    return "PROVIDER_HTTP_ERROR";
  }
  if (error instanceof ProviderStreamError) {
    return error.retryable ? "PROVIDER_STREAM_TRANSIENT_ERROR" : "PROVIDER_STREAM_ERROR";
  }
  return undefined;
}
