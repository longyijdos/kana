import { BaseModel, type HostedToolAction, type ModelContext } from "@/core";
import { normalizeOpenAIContextWindowError } from "../context-window";
import { createProviderRequestSignal, fetchWithRetries, joinUrl } from "../http";
import { createProviderDiagnostics, type ProviderDiagnostics } from "../lifecycle";
import { streamResponsesWithRetries } from "../responses";
import { assertOutputLimit, streamProviderRequest } from "../run";
import { type DeepSeekModelMetadata, getDeepSeekModelMetadata } from "./metadata";
import { buildDeepSeekRequest } from "./request";
import type { DeepSeekModelConfig } from "./types";

const DEFAULT_BASE_URL = "https://api.deepseek.com";

export class DeepSeekModel extends BaseModel {
  readonly metadata: DeepSeekModelMetadata;
  private readonly diagnostics: ProviderDiagnostics;

  constructor(private readonly config: DeepSeekModelConfig) {
    super();
    this.metadata = getDeepSeekModelMetadata(config.model);
    this.diagnostics = createProviderDiagnostics(config.logger, {
      provider: "deepseek",
      model: config.model,
      protocol: this.metadata.protocol,
    });
  }

  stream(context: ModelContext) {
    const config = this.config;
    return streamProviderRequest(
      context,
      {
        diagnostics: this.diagnostics,
        normalizeError: (error) => normalizeOpenAIContextWindowError(error, "DeepSeek"),
      },
      async ({ stream, message, setPhase }) => {
        assertOutputLimit(
          `DeepSeek model "${config.model}"`,
          this.metadata.maxOutputTokens,
          context.maxOutputTokens,
        );
        setPhase("request_build");
        const body = JSON.stringify(buildDeepSeekRequest(context, config));
        const requestSignal = createProviderRequestSignal({
          timeoutMs: config.timeoutMs,
          signal: context.signal,
          timeoutMessage: `DeepSeek request timed out after ${config.timeoutMs}ms.`,
        });
        const requestInit: RequestInit = {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            authorization: `Bearer ${config.apiKey}`,
          },
          body,
          signal: requestSignal.signal,
        };
        try {
          return await streamResponsesWithRetries({
            stream,
            message,
            setPhase,
            diagnostics: this.diagnostics,
            requestSignal,
            maxRetries: config.maxRetries ?? 0,
            label: "DeepSeek",
            processorOptions: {
              provider: "deepseek",
              providerLabel: "DeepSeek",
              normalizeHostedToolAction: normalizeDeepSeekHostedToolAction,
            },
            sendRequest: (retryOptions) =>
              fetchWithRetries(
                joinUrl(config.baseUrl ?? DEFAULT_BASE_URL, "/responses"),
                requestInit,
                {
                  label: "DeepSeek API",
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
}

function normalizeDeepSeekHostedToolAction(
  action: HostedToolAction,
  item: Readonly<Record<string, unknown>>,
): HostedToolAction {
  const itemId = typeof item.id === "string" ? item.id : undefined;
  if (itemId === undefined) {
    return action;
  }

  // DeepSeek appends its replay correlation marker to user-facing queries and
  // URL fragments. Keep it in providerState, but not in the semantic action.
  const marker = `ws_call_id=${itemId}`;
  const { query, queries, url, ...rest } = action;
  const visibleQueries = queries?.filter((candidate) => candidate !== marker);
  return {
    ...rest,
    ...(query === undefined || query === marker ? {} : { query }),
    ...(visibleQueries?.length ? { queries: visibleQueries } : {}),
    ...(url === undefined
      ? {}
      : { url: url.endsWith(`#${marker}`) ? url.slice(0, -(marker.length + 1)) : url }),
  };
}
