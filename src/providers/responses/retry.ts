import type { AssistantEventStream, AssistantMessageBuilder } from "@/core";
import {
  type FetchWithRetriesOptions,
  getExponentialBackoffDelayMs,
  getRetryAfterDelayMs,
  type ProviderRequestSignal,
  readRequestId,
  waitForProviderRetry,
} from "../http";
import type { ProviderDiagnostics, ProviderRequestPhase } from "../lifecycle";
import { createProviderRetryHooks, emitProviderRetryStart, type ProviderRunResult } from "../run";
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
  const retryHooks = createProviderRetryHooks(stream, diagnostics, maxRetries, () => {
    retriesUsed += 1;
    return retriesUsed;
  });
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
      ...retryHooks,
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
      const normalized =
        error instanceof ResponsesStreamError
          ? error.withRequestId(readRequestId(response))
          : error;
      if (
        requestSignal.signal?.aborted ||
        !isRetryableResponsesStreamError(normalized) ||
        processor.hasStartedOutput ||
        retriesUsed >= maxRetries
      ) {
        throw normalized;
      }
      const delayMs = getRetryAfterDelayMs(response) ?? getExponentialBackoffDelayMs(retriesUsed);
      retriesUsed += 1;
      pendingRecoveryAttempt = retriesUsed;
      diagnostics.streamRecoveryStarted({
        attempt: retriesUsed,
        delayMs,
        error: normalized,
        errorCode: "PROVIDER_STREAM_TRANSIENT_ERROR",
        eventType: normalized.eventType,
        ...(normalized.providerCode === undefined ? {} : { providerCode: normalized.providerCode }),
      });
      emitProviderRetryStart(stream, {
        attempt: retriesUsed,
        maxRetries,
        delayMs,
        errorCode: "PROVIDER_STREAM_TRANSIENT_ERROR",
        error: normalized,
      });
      await waitForProviderRetry(delayMs, requestSignal.signal);
      stream.push({ type: "retry_end", attempt: retriesUsed });
    }
  }
}
