import { describe, expect, test } from "bun:test";
import {
  type AssistantMessage,
  type AssistantMessageEvent,
  ContextWindowExceededError,
} from "@/core";
import { OpenAICompatibleModel, type OpenAICompatibleModelConfig } from "../../../src/providers";
import { buildOpenAICompatibleRequest } from "../../../src/providers/openai-compatible/request";
import { createRecordingLogger, type RecordedLog } from "../../helpers/logging";
import { messageIdentityForTest } from "../../helpers/messages";

describe("OpenAICompatibleModel", () => {
  test("streams Chat Completions text and usage from the configured endpoint", async () => {
    let requestPath = "";
    let authorization = "";
    let requestBody: Record<string, unknown> = {};
    const logs: RecordedLog[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        requestPath = new URL(request.url).pathname;
        authorization = request.headers.get("authorization") ?? "";
        requestBody = (await request.json()) as Record<string, unknown>;
        return completionSse([
          { choices: [{ index: 0, delta: { content: "answer" } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          {
            choices: [],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 2,
              total_tokens: 12,
              prompt_tokens_details: { cached_tokens: 4 },
            },
          },
        ]);
      },
    });

    try {
      const model = createModel(server, {
        apiKey: "test-key",
        logger: createRecordingLogger(logs),
      });
      const message = await model.generate({
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "hello" }],
        maxOutputTokens: 1_024,
      });

      expect(model.metadata).toMatchObject({
        provider: "compatible",
        model: "compatible-model",
        protocol: "chat-completions",
      });
      expect(requestPath).toBe("/v1/chat/completions");
      expect(authorization).toBe("Bearer test-key");
      expect(requestBody).toMatchObject({
        model: "compatible-model",
        stream: true,
        max_tokens: 1_024,
      });
      expect(message).toMatchObject({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "answer" }],
        usage: {
          promptTokens: 10,
          completionTokens: 2,
          totalTokens: 12,
          promptCacheHitTokens: 4,
          promptCacheMissTokens: 6,
        },
      });
      expect(logs).toEqual([
        {
          level: "debug",
          event: "provider.request_started",
          metadata: {
            provider: "compatible",
            model: "compatible-model",
            protocol: "chat-completions",
            phase: "validation",
            outcome: "started",
          },
        },
        {
          level: "debug",
          event: "provider.request_completed",
          metadata: {
            provider: "compatible",
            model: "compatible-model",
            protocol: "chat-completions",
            phase: "response_stream",
            outcome: "completed",
            stopReason: "stop",
          },
        },
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("maps recognized context-limit responses without hiding other client errors", async () => {
    const contextServer = createErrorServer(
      JSON.stringify({
        error: {
          code: "context_length_exceeded",
          message: "Maximum context length exceeded.",
        },
      }),
    );
    const parameterServer = createErrorServer(
      JSON.stringify({ error: { code: "invalid_request", message: "Invalid temperature." } }),
    );

    try {
      await expect(createModel(contextServer).generate({ messages: [] })).rejects.toBeInstanceOf(
        ContextWindowExceededError,
      );
      const error = await createModel(parameterServer)
        .generate({ messages: [] })
        .catch((caught) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ContextWindowExceededError);
      expect(String(error)).toContain("400");
    } finally {
      contextServer.stop(true);
      parameterServer.stop(true);
    }
  });

  test("rejects output limits above model metadata before network I/O", async () => {
    let requestCount = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requestCount += 1;
        return completionSse([]);
      },
    });

    try {
      const model = createModel(server, { maxOutputTokens: 16_384 });
      await expect(model.generate({ messages: [] })).rejects.toThrow("at most 8192 output tokens");
      expect(requestCount).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("preserves settled replay fields on abort without leaking partial fields or dropping finish-frame fields", async () => {
    const nextAfterTextAbort = await runAbortedReplayCase({
      chunks: [
        {
          choices: [
            {
              index: 0,
              delta: {
                reasoning_details: [{ index: 0, type: "reasoning.text", text: "complete plan" }],
              },
            },
          ],
        },
        { choices: [{ index: 0, delta: { content: "partial answer" } }] },
      ],
      shouldAbortOnEvent: (event) => event.type === "text_delta",
      followUp: "continue",
    });
    expect(nextAfterTextAbort).toEqual([
      { role: "user", content: "question" },
      {
        role: "assistant",
        content: "partial answer",
        reasoning_details: [{ index: 0, type: "reasoning.text", text: "complete plan" }],
      },
      { role: "user", content: "continue" },
    ]);

    const nextAfterReasoningAbort = await runAbortedReplayCase({
      chunks: [
        {
          choices: [
            {
              index: 0,
              delta: {
                reasoning_content: "half thought",
                reasoning_details: [{ index: 0, type: "reasoning.text", text: "half thought" }],
              },
            },
          ],
        },
      ],
      shouldAbortOnEvent: (event) => event.type === "thinking_delta",
      followUp: "retry",
    });
    expect(nextAfterReasoningAbort).toEqual([
      { role: "user", content: "question" },
      { role: "user", content: "retry" },
    ]);

    const nextAfterInterleavedPartialAbort = await runAbortedReplayCase({
      chunks: [
        {
          choices: [
            {
              index: 0,
              delta: {
                reasoning_details: [{ index: 0, type: "reasoning.text", text: "complete zero" }],
              },
            },
          ],
        },
        { choices: [{ index: 0, delta: { content: "A" } }] },
        {
          choices: [
            {
              index: 0,
              delta: {
                reasoning_details: [{ index: 1, type: "reasoning.encrypted", data: "part-" }],
              },
            },
          ],
        },
        { choices: [{ index: 0, delta: { content: "B" } }] },
      ],
      shouldAbortOnEvent: (event) => event.type === "text_delta" && event.delta === "B",
      followUp: "continue",
    });
    expect(nextAfterInterleavedPartialAbort).toEqual([
      { role: "user", content: "question" },
      {
        role: "assistant",
        content: "AB",
        reasoning_details: [{ index: 0, type: "reasoning.text", text: "complete zero" }],
      },
      { role: "user", content: "continue" },
    ]);

    const nextAfterFinishFrameAbort = await runAbortedReplayCase({
      chunks: [
        { choices: [{ index: 0, delta: { content: "final answer" } }] },
        {
          choices: [
            {
              index: 0,
              delta: {
                reasoning_details: [{ index: 0, type: "reasoning.text", text: "final summary" }],
              },
              finish_reason: "stop",
            },
          ],
        },
      ],
      shouldAbortOnEvent: (event) => event.type === "text_delta",
      followUp: "continue",
    });
    expect(nextAfterFinishFrameAbort).toEqual([
      { role: "user", content: "question" },
      {
        role: "assistant",
        content: "final answer",
        reasoning_details: [{ index: 0, type: "reasoning.text", text: "final summary" }],
      },
      { role: "user", content: "continue" },
    ]);
  });

  test("retries transient SSE chunk errors before output using the shared maxRetries budget", async () => {
    let requestCount = 0;
    const logs: RecordedLog[] = [];
    const server = Bun.serve({
      port: 0,
      fetch() {
        requestCount += 1;
        if (requestCount === 1) {
          return new Response("upstream busy", {
            status: 503,
            headers: { "retry-after": "0" },
          });
        }
        if (requestCount === 2) {
          return completionSse(
            [
              {
                error: {
                  message: "Rate limit exceeded",
                  type: "rate_limit_error",
                  code: "rate_limit_exceeded",
                },
              },
            ],
            { "retry-after": "0" },
          );
        }
        return completionSse([
          { choices: [{ index: 0, delta: { content: "recovered" } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ]);
      },
    });

    try {
      const events: AssistantMessageEvent[] = [];
      for await (const event of createModel(server, {
        maxRetries: 2,
        logger: createRecordingLogger(logs),
      }).stream({ messages: [] })) {
        events.push(event);
      }

      expect(requestCount).toBe(3);
      expect(events.map((event) => event.type)).toEqual([
        "retry_start",
        "retry_end",
        "retry_start",
        "retry_end",
        "start",
        "text_start",
        "text_delta",
        "text_end",
        "done",
      ]);
      expect(events.at(-1)).toMatchObject({
        type: "done",
        message: { content: [{ type: "text", text: "recovered" }] },
      });
      expect(logs.map((record) => record.event)).toEqual([
        "provider.request_started",
        "provider.retrying",
        "provider.stream_recovery_started",
        "provider.stream_recovery_ended",
        "provider.request_completed",
      ]);
      expect(logs[2]?.metadata).toMatchObject({
        attempt: 2,
        errorCode: "PROVIDER_STREAM_TRANSIENT_ERROR",
        eventType: "error",
        providerCode: "rate_limit_exceeded",
      });
    } finally {
      server.stop(true);
    }
  });

  test("does not retry SSE chunk errors after output starts or when non-retryable", async () => {
    let postOutputCount = 0;
    const postOutputServer = Bun.serve({
      port: 0,
      fetch() {
        postOutputCount += 1;
        return completionSse(
          [
            { choices: [{ index: 0, delta: { content: "partial" } }] },
            { error: { message: "Overloaded", code: 429 } },
          ],
          { "retry-after": "0" },
        );
      },
    });
    let nonRetryableCount = 0;
    const nonRetryableLogs: RecordedLog[] = [];
    const nonRetryableServer = Bun.serve({
      port: 0,
      fetch() {
        nonRetryableCount += 1;
        return completionSse([{ error: { message: "Invalid model", code: "model_not_found" } }], {
          "retry-after": "0",
        });
      },
    });

    try {
      await expect(
        createModel(postOutputServer, { maxRetries: 2 }).generate({ messages: [] }),
      ).rejects.toThrow("Overloaded (429)");
      expect(postOutputCount).toBe(1);

      await expect(
        createModel(nonRetryableServer, {
          maxRetries: 2,
          logger: createRecordingLogger(nonRetryableLogs),
        }).generate({ messages: [] }),
      ).rejects.toThrow("Invalid model (model_not_found)");
      expect(nonRetryableCount).toBe(1);
      expect(nonRetryableLogs.at(-1)?.metadata).toMatchObject({
        phase: "response_stream",
        outcome: "failed",
        errorCode: "PROVIDER_STREAM_ERROR",
        eventType: "error",
        providerCode: "model_not_found",
      });
    } finally {
      postOutputServer.stop(true);
      nonRetryableServer.stop(true);
    }
  });
});

async function runAbortedReplayCase(options: {
  chunks: Record<string, unknown>[];
  shouldAbortOnEvent: (event: AssistantMessageEvent) => boolean;
  followUp: string;
}): Promise<unknown> {
  const encoder = new TextEncoder();
  const payload = options.chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response(
        new ReadableStream({
          start(streamController) {
            streamController.enqueue(encoder.encode(payload));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });

  try {
    const config = createConfig(server, {
      metadata: {
        contextWindow: 32_768,
        maxOutputTokens: 8_192,
        supportsParallelToolCalls: true,
        supportsHostedWebSearch: false,
        supportsImageInput: false,
        assistantReplayFields: ["reasoning_details"],
      },
    });
    const controller = new AbortController();
    let abortedSnapshot: AssistantMessage | undefined;
    for await (const event of new OpenAICompatibleModel(config).stream({
      messages: [{ ...messageIdentityForTest("user"), role: "user", content: "question" }],
      signal: controller.signal,
    })) {
      if (options.shouldAbortOnEvent(event) && !controller.signal.aborted) {
        controller.abort(new DOMException("Cancelled", "AbortError"));
      } else if (event.type === "error") {
        expect(event.reason).toBe("aborted");
        abortedSnapshot = event.snapshot;
      }
    }
    if (!abortedSnapshot) {
      throw new Error("Expected aborted assistant snapshot.");
    }

    return buildOpenAICompatibleRequest(
      {
        messages: [
          { ...messageIdentityForTest("user"), role: "user", content: "question" },
          { ...abortedSnapshot, stopReason: "aborted" },
          { ...messageIdentityForTest("user"), role: "user", content: options.followUp },
        ],
      },
      config,
    ).messages;
  } finally {
    server.stop(true);
  }
}

function createConfig(
  server: Bun.Server<undefined>,
  overrides: Partial<OpenAICompatibleModelConfig> = {},
): OpenAICompatibleModelConfig {
  return {
    provider: "compatible",
    model: "compatible-model",
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    metadata: {
      contextWindow: 32_768,
      maxOutputTokens: 8_192,
      supportsParallelToolCalls: true,
      supportsHostedWebSearch: false,
      supportsImageInput: false,
    },
    maxRetries: 0,
    ...overrides,
  };
}

function createModel(
  server: Bun.Server<undefined>,
  overrides: Partial<OpenAICompatibleModelConfig> = {},
): OpenAICompatibleModel {
  return new OpenAICompatibleModel(createConfig(server, overrides));
}

function completionSse(
  chunks: Record<string, unknown>[],
  headers: Record<string, string> = {},
): Response {
  return new Response(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream", ...headers } },
  );
}

function createErrorServer(body: string): Bun.Server<undefined> {
  return Bun.serve({
    port: 0,
    fetch: () =>
      new Response(body, { status: 400, headers: { "content-type": "application/json" } }),
  });
}
