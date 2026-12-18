import { BaseModel, type ModelContext } from "@/core";
import { isContextWindowFailure } from "../context-window";
import {
  createProviderRequestSignal,
  fetchWithRetries,
  MAX_PROVIDER_HTTP_ERROR_BODY_LENGTH,
  type ProviderHttpError,
} from "../http";
import { createProviderDiagnostics, type ProviderDiagnostics } from "../lifecycle";
import { ResponsesStreamError, streamResponsesWithRetries } from "../responses";
import { assertOutputLimit, streamProviderRequest, toContextWindowError } from "../run";
import {
  isOpenAICodexRetryable,
  isOpenAICodexStreamErrorRetryable,
  recoveryHint,
  resolveOpenAICodexUrl,
} from "./http";
import { getOpenAICodexModelMetadata } from "./metadata";
import { buildOpenAICodexRequest } from "./request";
import type { OpenAICodexModelConfig } from "./types";

const CONTEXT_WINDOW_MESSAGE =
  /context.{0,32}(length|window).{0,32}(exceed|too (?:long|large))|(?:input|prompt).{0,32}(?:token|length).{0,32}(?:exceed|too (?:long|large))/i;

export class OpenAICodexModel extends BaseModel {
  readonly metadata;
  private readonly diagnostics: ProviderDiagnostics;

  constructor(private readonly config: OpenAICodexModelConfig) {
    super();
    this.metadata = getOpenAICodexModelMetadata(config.model);
    this.diagnostics = createProviderDiagnostics(config.logger, {
      provider: "openai-codex",
      model: config.model,
      protocol: "responses",
    });
  }

  stream(context: ModelContext) {
    const { config, diagnostics } = this;
    return streamProviderRequest(
      context,
      { diagnostics, normalizeError: normalizeOpenAICodexError },
      async ({ stream, message, setPhase }) => {
        assertOutputLimit(
          `OpenAI Codex model "${config.model}"`,
          this.metadata.maxOutputTokens,
          config.maxOutputTokens,
          context.maxOutputTokens,
        );

        setPhase("authentication");
        const initialCredentials = await config.credentialProvider.getCredentials();
        if (initialCredentials === undefined) {
          throw new Error(
            "OpenAI Codex is not authorized. Run `kana auth login openai-codex` first.",
          );
        }
        let credentials = initialCredentials;

        setPhase("request_build");
        const body = JSON.stringify(buildOpenAICodexRequest(context, config));
        const requestSignal = createProviderRequestSignal({
          timeoutMs: config.timeoutMs,
          signal: context.signal,
          timeoutMessage: `OpenAI Codex request timed out after ${config.timeoutMs}ms of inactivity.`,
        });
        const createRequest = (accessToken: string): RequestInit => ({
          method: "POST",
          headers: {
            ...config.headers,
            accept: "text/event-stream",
            "content-type": "application/json",
            authorization: `Bearer ${accessToken}`,
            originator: "kana",
            "user-agent": "kana",
            ...(config.sessionId === undefined
              ? {}
              : { session_id: config.sessionId, "x-client-request-id": config.sessionId }),
          },
          body,
          signal: requestSignal.signal,
        });
        try {
          return await streamResponsesWithRetries({
            stream,
            message,
            setPhase,
            diagnostics,
            requestSignal,
            maxRetries: config.maxRetries ?? 0,
            label: "OpenAI Codex",
            processorOptions: {
              provider: "openai-codex",
              providerLabel: "OpenAI Codex",
              ignoredEventTypes: ["response.done"],
              isRetryableError: isOpenAICodexStreamErrorRetryable,
            },
            sendRequest: (retryOptions) =>
              fetchWithRetries(
                resolveOpenAICodexUrl(config.baseUrl),
                createRequest(credentials.accessToken),
                {
                  label: "OpenAI Codex",
                  fetch: config.fetch,
                  isRetryable: isOpenAICodexRetryable,
                  describeCode: recoveryHint,
                  refreshOn401: async () => {
                    setPhase("authentication");
                    diagnostics.authenticationRefreshStarted("http_401");
                    const refreshed = await this.refreshCredentials();
                    setPhase("http_request");
                    if (refreshed === undefined) return undefined;
                    credentials = refreshed;
                    return createRequest(refreshed.accessToken);
                  },
                  ...retryOptions,
                },
              ),
          });
        } finally {
          requestSignal.dispose();
        }
      },
    );
  }

  private async refreshCredentials() {
    try {
      const refreshed = await this.config.credentialProvider.refreshCredentials();
      this.diagnostics.authenticationRefreshEnded({
        outcome: refreshed === undefined ? "unauthorized" : "refreshed",
      });
      return refreshed;
    } catch (error) {
      this.diagnostics.authenticationRefreshEnded({
        outcome: "failed",
        error,
        errorCode: "PROVIDER_AUTHENTICATION_ERROR",
      });
      throw error;
    }
  }
}

function normalizeOpenAICodexError(error: unknown): unknown {
  if (error instanceof ResponsesStreamError) {
    const suffix =
      recoveryHint(error.providerCode) +
      (error.providerParam ? ` Parameter: ${error.providerParam}.` : "") +
      (error.requestId ? ` Request ID: ${error.requestId}.` : "");
    return error.withMessage(`${error.message}${suffix}`);
  }
  return toContextWindowError(error, "OpenAI Codex", (httpError: ProviderHttpError) =>
    isContextWindowFailure({
      status: httpError.status,
      message: httpError.body,
      messageLimit: MAX_PROVIDER_HTTP_ERROR_BODY_LENGTH,
      includeCommonMessageSignals: false,
      providerSignal: CONTEXT_WINDOW_MESSAGE.test(httpError.body),
    }),
  );
}
