import type { AssistantEventStream, AssistantMessageBuilder } from "@/core";
import {
  type FetchWithRetriesOptions,
  getExponentialBackoffDelayMs,
  getRetryAfterDelayMs,
  type ProviderRequestSignal,
  waitForProviderRetry,
} from "../http";
import type { ProviderDiagnostics, ProviderRequestPhase } from "../lifecycle";
import { emitProviderRetryStart, type ProviderRunResult } from "../run";
import { readSseJson } from "../sse";
import {
  isRetryableResponsesStreamError,
  ResponsesStreamError,
  ResponsesStreamProcessor,
  type ResponsesStreamProcessorOptions,
  type ResponsesStreamState,
} from "./stream";

export type ResponsesStreamRetryOptions = {
  stream: AssistantEventStream;
  message: AssistantMessageBuilder;
  setPhase: (phase: ProviderRequestPhase) => void;
  diagnostics: ProviderDiagnostics;
  requestSignal: ProviderRequestSignal;
  maxRetries: number;
  label: string;
  processorOptions: ResponsesStreamProcessorOptions;
  sendRequest: (
    retryOptions: Pick<FetchWithRetriesOptions, "maxRetries" | "onRetry" | "onRetryEnd">,
  ) => Promise<Response>;
};

// Shares one retry budget across HTTP retries and transient Responses stream
// recoveries. Recovery is only permitted before any output item has started.
export async function streamResponsesWithRetries(
  options: ResponsesStreamRetryOptions,
): Promise<ProviderRunResult> {
  const {
    stream,
    message,
    setPhase,
    diagnostics,
    requestSignal,
    maxRetries,
    label,
    processorOptions,
    sendRequest,
  } = options;

  let retriesUsed = 0;
  let started = false;
  let pendingRecoveryAttempt: number | undefined;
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
      maxRetries: maxRetries - retriesUsed,
      onRetry: (details) => {
        retriesUsed += 1;
        diagnostics.retrying({ ...details, attempt: retriesUsed });
        emitProviderRetryStart(stream, {
          attempt: retriesUsed,
          maxRetries,
          delayMs: details.delayMs,
          errorCode: details.errorCode,
          httpStatus: details.httpStatus,
          error: details.error,
        });
      },
      onRetryEnd: () => {
        stream.push({ type: "retry_end", attempt: retriesUsed });
      },
    });
    requestSignal.refresh();

    setPhase("response_stream");
    const state: ResponsesStreamState = {};
    const processor = new ResponsesStreamProcessor(stream, message, state, {
      ...processorOptions,
      onOutputStarted: () => {
        markStreamStarted();
        processorOptions.onOutputStarted?.();
      },
    });
    try {
      await readSseJson(response, label, (event) => processor.apply(event), requestSignal.refresh);
      if (state.stopReason === undefined) {
        throw new Error(`${label} stream ended before a terminal response event.`);
      }
      markStreamStarted();
      return { stopReason: state.stopReason, usage: state.usage };
    } catch (error) {
      if (error instanceof ResponsesStreamError) {
        error.requestId =
          response.headers.get("x-request-id") ??
          response.headers.get("openai-request-id") ??
          undefined;
      }
      if (
        requestSignal.signal?.aborted ||
        !isRetryableResponsesStreamError(error) ||
        processor.hasStartedOutput ||
        retriesUsed >= maxRetries
      ) {
        throw error;
      }
      const delayMs = getRetryAfterDelayMs(response) ?? getExponentialBackoffDelayMs(retriesUsed);
      retriesUsed += 1;
      pendingRecoveryAttempt = retriesUsed;
      diagnostics.streamRecoveryStarted({
        attempt: retriesUsed,
        delayMs,
        error,
        errorCode: "PROVIDER_STREAM_TRANSIENT_ERROR",
        eventType: error.eventType,
        ...(error.providerCode === undefined ? {} : { providerCode: error.providerCode }),
      });
      emitProviderRetryStart(stream, {
        attempt: retriesUsed,
        maxRetries,
        delayMs,
        errorCode: "PROVIDER_STREAM_TRANSIENT_ERROR",
        error,
      });
      await waitForProviderRetry(delayMs, requestSignal.signal);
      stream.push({ type: "retry_end", attempt: retriesUsed });
    }
  }
}
