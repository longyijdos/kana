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
  getExponentialBackoffDelayMs,
  getRetryAfterDelayMs,
  isProviderInactivityTimeout,
  isRetryableProviderHttpStatus,
  ProviderHttpError,
  type ProviderRequestSignal,
  waitForProviderRetry,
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

const NON_RETRYABLE_STREAM_ERROR_CODES = new Set([
  "invalid_request_error",
  "invalid_parameter",
  "invalid_prompt",
  "unsupported_value",
  "authentication_error",
  "permission_error",
  "model_not_found",
  "not_found",
  "context_length_exceeded",
  "content_filter",
]);

const RETRYABLE_STREAM_ERROR_CODES = new Set([
  "internal_error",
  "server_error",
  "temporarily_unavailable",
  "service_unavailable",
  "overloaded",
  "overloaded_error",
  "rate_limit_exceeded",
  "rate_limit_error",
  "too_many_requests",
  "timeout",
  "request_timeout",
  "gateway_timeout",
  "bad_gateway",
]);

const TRANSIENT_STREAM_ERROR_MESSAGE =
  /(?:currently\s+)?overloaded|temporarily unavailable|try again later|rate limit(?:ed| exceeded| reached)?|too many requests/i;

export type ProviderStreamErrorDetails = {
  readonly code?: string;
  readonly type?: string;
  readonly status?: number;
  readonly providerCode?: string;
  readonly providerParam?: string;
};

export function readProviderStreamErrorDetails(
  error: Readonly<Record<string, unknown>>,
  fallback?: Readonly<Record<string, unknown>>,
): ProviderStreamErrorDetails {
  const code =
    readStreamErrorCode(error.code) ?? (fallback ? readStreamErrorCode(fallback.code) : undefined);
  const type = readTrimmedString(error.type);
  const status =
    readStreamErrorHttpStatus(error.status) ??
    (fallback ? readStreamErrorHttpStatus(fallback.status) : undefined);
  const providerCode = code ?? type ?? (status === undefined ? undefined : String(status));
  const providerParam = readTrimmedString(error.param);
  return {
    ...(code === undefined ? {} : { code }),
    ...(type === undefined ? {} : { type }),
    ...(status === undefined ? {} : { status }),
    ...(providerCode === undefined ? {} : { providerCode }),
    ...(providerParam === undefined ? {} : { providerParam }),
  };
}

export function isTransientProviderStreamError(
  message: string,
  details?: { code?: string; type?: string; status?: number },
): boolean {
  const candidates = [details?.code, details?.type]
    .map((value) =>
      value
        ?.trim()
        .toLowerCase()
        .replace(/[\s-]+/g, "_"),
    )
    .filter((value): value is string => Boolean(value));

  if (candidates.some((candidate) => NON_RETRYABLE_STREAM_ERROR_CODES.has(candidate))) {
    return false;
  }
  if (candidates.some((candidate) => RETRYABLE_STREAM_ERROR_CODES.has(candidate))) {
    return true;
  }
  const numericStatus = details?.status ?? readHttpStatusFromCodes(candidates);
  if (numericStatus !== undefined) {
    return isRetryableProviderHttpStatus(numericStatus);
  }
  return TRANSIENT_STREAM_ERROR_MESSAGE.test(message);
}

export type ProviderStreamRetryOptions = {
  stream: AssistantEventStream;
  message: AssistantMessageBuilder;
  setPhase: (phase: ProviderRequestPhase) => void;
  diagnostics: ProviderDiagnostics;
  requestSignal: ProviderRequestSignal;
  maxRetries: number;
  sendRequest: (
    retryOptions: Pick<
      FetchWithRetriesOptions,
      "maxRetries" | "initialAttempt" | "requestSignal" | "onRetry" | "onRetryEnd"
    >,
  ) => Promise<Response>;
  consumeResponse: (
    response: Response,
    hooks: { readonly markOutputStarted: () => void },
  ) => Promise<ProviderRunResult>;
  normalizeStreamError?: (error: unknown, response: Response) => unknown;
};

// Shares one retry budget across HTTP retries, pre-output inactivity timeouts,
// and transient stream errors. Recovery is only permitted before output starts.
export async function streamWithRetries(
  options: ProviderStreamRetryOptions,
): Promise<ProviderRunResult> {
  const {
    stream,
    message,
    setPhase,
    diagnostics,
    requestSignal,
    maxRetries,
    sendRequest,
    consumeResponse,
    normalizeStreamError,
  } = options;

  let retriesUsed = 0;
  let started = false;
  let pendingRecoveryAttempt: number | undefined;
  const retryHooks: Pick<FetchWithRetriesOptions, "onRetry" | "onRetryEnd"> = {
    onRetry: (details) => {
      retriesUsed = details.attempt;
      diagnostics.retrying(details);
      emitProviderRetryStart(stream, {
        attempt: details.attempt,
        maxRetries,
        delayMs: details.delayMs,
        errorCode: details.errorCode,
        httpStatus: details.httpStatus,
        error: details.error,
      });
    },
    onRetryEnd: (attempt) => {
      stream.push({ type: "retry_end", attempt });
    },
  };
  const markStreamStarted = (): void => {
    if (pendingRecoveryAttempt !== undefined) {
      diagnostics.streamRecoveryEnded(pendingRecoveryAttempt);
      pendingRecoveryAttempt = undefined;
    }
    if (!started) {
      started = true;
      stream.push({ type: "start", snapshot: message.snapshot() });
    }
  };

  for (;;) {
    setPhase("http_request");
    const response = await sendRequest({
      maxRetries,
      initialAttempt: retriesUsed,
      requestSignal,
      ...retryHooks,
    });

    setPhase("response_stream");
    let attemptStartedOutput = false;
    const markOutputStarted = (): void => {
      if (attemptStartedOutput) {
        return;
      }
      attemptStartedOutput = true;
      markStreamStarted();
    };
    try {
      const result = await consumeResponse(response, { markOutputStarted });
      markStreamStarted();
      return result;
    } catch (error) {
      const timedOut =
        !requestSignal.upstreamSignal?.aborted &&
        requestSignal.signal?.aborted === true &&
        isProviderInactivityTimeout(requestSignal.signal.reason);
      const rawError = timedOut ? requestSignal.signal.reason : error;
      const normalized = normalizeStreamError?.(rawError, response) ?? rawError;
      const retryableStreamError =
        normalized instanceof ProviderStreamError && normalized.retryable;
      if (
        requestSignal.upstreamSignal?.aborted ||
        attemptStartedOutput ||
        retriesUsed >= maxRetries ||
        (!retryableStreamError && !isProviderInactivityTimeout(normalized))
      ) {
        throw normalized;
      }

      const delayMs = getRetryAfterDelayMs(response) ?? getExponentialBackoffDelayMs(retriesUsed);
      retriesUsed += 1;
      pendingRecoveryAttempt = retriesUsed;
      const retryErrorCode = isProviderInactivityTimeout(normalized)
        ? "PROVIDER_INACTIVITY_TIMEOUT"
        : "PROVIDER_STREAM_TRANSIENT_ERROR";
      diagnostics.streamRecoveryStarted({
        attempt: retriesUsed,
        delayMs,
        error: normalized,
        errorCode: retryErrorCode,
        ...(normalized instanceof ProviderStreamError
          ? {
              eventType: normalized.eventType,
              ...(normalized.providerCode === undefined
                ? {}
                : { providerCode: normalized.providerCode }),
            }
          : {}),
      });
      emitProviderRetryStart(stream, {
        attempt: retriesUsed,
        maxRetries,
        delayMs,
        errorCode: retryErrorCode,
        error: normalized,
      });
      requestSignal.pause();
      await waitForProviderRetry(delayMs, requestSignal.upstreamSignal);
      stream.push({ type: "retry_end", attempt: retriesUsed });
    }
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
      const httpError =
        normalized instanceof ProviderHttpError
          ? normalized
          : error instanceof ProviderHttpError
            ? error
            : undefined;
      const streamError =
        normalized instanceof ProviderStreamError
          ? normalized
          : error instanceof ProviderStreamError
            ? error
            : undefined;
      diagnostics.requestFailed(
        formatProviderFailure(normalized, {
          phase,
          signal: context.signal,
          timedOut: isProviderInactivityTimeout(normalized) || isProviderInactivityTimeout(error),
          errorCode: classifyProviderError(error, normalized),
          ...(httpError
            ? { httpStatus: httpError.status, providerCode: httpError.providerCode }
            : {}),
          ...(streamError
            ? {
                eventType: streamError.eventType,
                ...(streamError.providerCode === undefined
                  ? {}
                  : { providerCode: streamError.providerCode }),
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

function emitProviderRetryStart(
  stream: AssistantEventStream,
  retry: {
    readonly attempt: number;
    readonly maxRetries: number;
    readonly delayMs: number;
    readonly errorCode:
      | "PROVIDER_HTTP_ERROR"
      | "PROVIDER_NETWORK_ERROR"
      | "PROVIDER_INACTIVITY_TIMEOUT"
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
    | "PROVIDER_INACTIVITY_TIMEOUT"
    | "PROVIDER_STREAM_TRANSIENT_ERROR";
  readonly httpStatus?: number;
  readonly timedOut?: boolean;
}): string {
  if (details.errorCode === "PROVIDER_INACTIVITY_TIMEOUT") {
    return "Connection timed out";
  }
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

function readStreamErrorCode(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function readStreamErrorHttpStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599
    ? value
    : undefined;
}

function readTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readHttpStatusFromCodes(candidates: readonly string[]): number | undefined {
  for (const candidate of candidates) {
    if (/^[45]\d{2}$/.test(candidate)) {
      return Number(candidate);
    }
  }
  return undefined;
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
