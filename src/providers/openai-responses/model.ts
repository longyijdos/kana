import { BaseModel, type ModelContext } from "@/core";
import { normalizeOpenAIContextWindowError } from "../context-window";
import {
  createCustomProviderRequestInit,
  createProviderRequestSignal,
  fetchWithRetries,
  joinUrl,
} from "../http";
import { createProviderDiagnostics, type ProviderDiagnostics } from "../lifecycle";
import { streamResponsesWithRetries } from "../responses";
import { assertOutputLimit, streamProviderRequest } from "../run";
import { buildOpenAIResponsesRequest, getOpenAIResponsesReplayOwner } from "./request";
import type { OpenAIResponsesModelConfig } from "./types";

const LABEL = "OpenAI Responses-compatible provider";

export class OpenAIResponsesModel extends BaseModel {
  readonly metadata;
  private readonly diagnostics: ProviderDiagnostics;

  constructor(private readonly config: OpenAIResponsesModelConfig) {
    super();
    this.metadata = {
      ...config.metadata,
      provider: config.provider,
      model: config.model,
      protocol: "responses" as const,
    };
    this.diagnostics = createProviderDiagnostics(config.logger, {
      provider: config.provider,
      model: config.model,
      protocol: "responses",
    });
  }

  stream(context: ModelContext) {
    const config = this.config;
    return streamProviderRequest(
      context,
      {
        diagnostics: this.diagnostics,
        normalizeError: (error) => normalizeOpenAIContextWindowError(error, config.provider),
      },
      async ({ stream, message, setPhase }) => {
        assertOutputLimit(
          `OpenAI Responses-compatible model "${config.provider}/${config.model}"`,
          this.metadata.maxOutputTokens,
          config.maxOutputTokens,
          context.maxOutputTokens,
        );
        const requestSignal = createProviderRequestSignal({
          timeoutMs: config.timeoutMs,
          signal: context.signal,
          timeoutMessage: `${LABEL} ${config.provider}/${config.model} timed out after ${config.timeoutMs}ms of inactivity.`,
        });
        try {
          setPhase("request_build");
          const body = JSON.stringify(buildOpenAIResponsesRequest(context, config));
          const requestInit = createCustomProviderRequestInit(
            config,
            body,
            requestSignal.signal,
            config.sessionId === undefined
              ? undefined
              : { session_id: config.sessionId, "x-session-id": config.sessionId },
          );
          return await streamResponsesWithRetries({
            stream,
            message,
            setPhase,
            diagnostics: this.diagnostics,
            requestSignal,
            maxRetries: config.maxRetries ?? 0,
            label: LABEL,
            processorOptions: {
              provider: getOpenAIResponsesReplayOwner(config),
              providerLabel: LABEL,
            },
            sendRequest: (retryOptions) =>
              fetchWithRetries(joinUrl(config.baseUrl, "/responses"), requestInit, {
                label: LABEL,
                ...retryOptions,
              }),
          });
        } finally {
          requestSignal.dispose();
        }
      },
    );
  }
}
