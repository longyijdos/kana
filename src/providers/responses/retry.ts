import type { AssistantEventStream, AssistantMessageBuilder } from "@/core";
import { type FetchWithRetriesOptions, type ProviderRequestSignal, readRequestId } from "../http";
import type { ProviderDiagnostics, ProviderRequestPhase } from "../lifecycle";
import { type ProviderRunResult, streamWithRetries } from "../run";
import { readSseJson } from "../sse";
import {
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
    retryOptions: Pick<
      FetchWithRetriesOptions,
      "maxRetries" | "initialAttempt" | "requestSignal" | "onRetry" | "onRetryEnd"
    >,
  ) => Promise<Response>;
};

// Shares one retry budget across HTTP retries, pre-output inactivity timeouts,
// and transient Responses stream recoveries.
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

  return streamWithRetries({
    stream,
    message,
    setPhase,
    diagnostics,
    requestSignal,
    maxRetries,
    sendRequest,
    normalizeStreamError: (error, response) =>
      error instanceof ResponsesStreamError ? error.withRequestId(readRequestId(response)) : error,
    consumeResponse: async (response, { markOutputStarted }) => {
      const state: ResponsesStreamState = {};
      const processor = new ResponsesStreamProcessor(stream, message, state, {
        ...processorOptions,
        onOutputStarted: () => {
          markOutputStarted();
          processorOptions.onOutputStarted?.();
        },
      });
      await readSseJson(
        response,
        label,
        (event) => processor.apply(event),
        requestSignal.refresh,
        requestSignal.signal,
      );
      if (state.stopReason === undefined) {
        throw new Error(`${label} stream ended before a terminal response event.`);
      }
      return { stopReason: state.stopReason, usage: state.usage };
    },
  });
}
