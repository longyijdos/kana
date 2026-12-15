import { describe, expect, test } from "bun:test";
import { ContextManager } from "@/agent";
import { type AssistantMessageEvent, ContextWindowExceededError } from "@/core";
import { OpenAIResponsesModel, type OpenAIResponsesModelConfig } from "../../../src/providers";
import { buildOpenAIResponsesRequest } from "../../../src/providers/openai-responses/request";
import { runTestLoop } from "../../helpers/agent-loop";
import { createRecordingLogger, type RecordedLog } from "../../helpers/logging";
import { messageIdentityForTest } from "../../helpers/messages";

describe("OpenAIResponsesModel", () => {
  test("streams function calls and hosted web search from the configured endpoint", async () => {
    let requestPath = "";
    let authorization = "";
    let requestBody: Record<string, unknown> = {};
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        requestPath = new URL(request.url).pathname;
        authorization = request.headers.get("authorization") ?? "";
        requestBody = (await request.json()) as Record<string, unknown>;
        return responsesSse([
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { id: "ws-1", type: "web_search_call", status: "in_progress" },
          },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: {
              id: "ws-1",
              type: "web_search_call",
              status: "completed",
              action: { type: "search", query: "kana release" },
            },
          },
          {
            type: "response.output_item.added",
            output_index: 1,
            item: { id: "fc-1", type: "function_call", call_id: "call-1", name: "read" },
          },
          {
            type: "response.function_call_arguments.delta",
            output_index: 1,
            item_id: "fc-1",
            delta: '{"path":"a.ts"}',
          },
          {
            type: "response.output_item.done",
            output_index: 1,
            item: {
              id: "fc-1",
              type: "function_call",
              call_id: "call-1",
              name: "read",
              arguments: '{"path":"a.ts"}',
            },
          },
          {
            type: "response.completed",
            response: {
              usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
            },
          },
        ]);
      },
    });

    try {
      const model = createModel(server, { apiKey: "test-key" });
      const message = await model.generate({
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "search" }],
        tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
        webSearch: true,
      });

      expect(model.metadata).toMatchObject({
        provider: "custom",
        model: "responses-model",
        protocol: "responses",
        supportsHostedWebSearch: true,
      });
      expect(requestPath).toBe("/v1/responses");
      expect(authorization).toBe("Bearer test-key");
      expect(requestBody).toMatchObject({
        model: "responses-model",
        stream: true,
        tools: [{ type: "function", name: "read" }, { type: "web_search" }],
      });
      expect(message).toMatchObject({
        stopReason: "toolUse",
        content: [
          {
            type: "hosted_tool",
            id: "ws-1",
            name: "web_search",
            status: "completed",
            action: { type: "search", query: "kana release" },
          },
          { type: "tool_call", id: "call-1", name: "read", args: { path: "a.ts" } },
        ],
        usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
      });
    } finally {
      server.stop(true);
    }
  });

  test("maps a recognized context-limit response to ContextWindowExceededError", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          JSON.stringify({
            error: { code: "context_length_exceeded", message: "Too many tokens." },
          }),
          { status: 400 },
        ),
    });

    try {
      await expect(createModel(server).generate({ messages: [] })).rejects.toBeInstanceOf(
        ContextWindowExceededError,
      );
    } finally {
      server.stop(true);
    }
  });

  test("retries a transient SSE error before model output and surfaces retry progress", async () => {
    let requestCount = 0;
    const logs: RecordedLog[] = [];
    const server = Bun.serve({
      port: 0,
      fetch() {
        requestCount += 1;
        return requestCount === 1
          ? responsesSse([rateLimitEvent()], { "retry-after": "0" })
          : responsesSse(completedTextEvents("recovered"));
      },
    });

    try {
      const model = createModel(server, {
        maxRetries: 2,
        logger: createRecordingLogger(logs),
      });
      const events: AssistantMessageEvent[] = [];
      for await (const event of model.stream({ messages: [] })) {
        events.push(event);
      }

      expect(requestCount).toBe(2);
      expect(events.map((event) => event.type)).toEqual([
        "retry_start",
        "retry_end",
        "start",
        "text_start",
        "text_delta",
        "text_end",
        "done",
      ]);
      expect(events[0]).toEqual({
        type: "retry_start",
        retry: {
          attempt: 1,
          maxRetries: 2,
          delayMs: 0,
          reason: "Stream interrupted",
        },
      });
      expect(events[1]).toEqual({ type: "retry_end", attempt: 1 });
      expect(events.at(-1)).toMatchObject({
        type: "done",
        reason: "stop",
        message: { content: [{ type: "text", text: "recovered" }] },
      });
      expect(logs.map((record) => record.event)).toEqual([
        "provider.request_started",
        "provider.stream_recovery_started",
        "provider.stream_recovery_ended",
        "provider.request_completed",
      ]);
      expect(logs[1]?.metadata).toMatchObject({
        provider: "custom",
        model: "responses-model",
        protocol: "responses",
        phase: "response_stream",
        outcome: "retrying",
        attempt: 1,
        delayMs: 0,
        errorCode: "PROVIDER_STREAM_TRANSIENT_ERROR",
        eventType: "error",
        providerCode: "rate_limit_exceeded",
      });
      expect(logs[2]?.metadata).toMatchObject({
        phase: "response_stream",
        outcome: "recovered",
        attempt: 1,
      });
    } finally {
      server.stop(true);
    }
  });

  test("does not replay a transient SSE error after partial output", async () => {
    let requestCount = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requestCount += 1;
        return requestCount === 1
          ? responsesSse(
              [
                assistantMessageItem(),
                { type: "response.output_text.delta", output_index: 0, delta: "partial" },
                rateLimitEvent(),
              ],
              { "retry-after": "0" },
            )
          : responsesSse(completedTextEvents("duplicate"));
      },
    });

    try {
      const model = createModel(server, { maxRetries: 2 });
      await expect(model.generate({ messages: [] })).rejects.toThrow("Rate limit reached");
      expect(requestCount).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("stops after exhausting the shared HTTP and SSE retry budget", async () => {
    let requestCount = 0;
    const logs: RecordedLog[] = [];
    const server = Bun.serve({
      port: 0,
      fetch() {
        requestCount += 1;
        if (requestCount === 1) {
          return new Response("temporarily unavailable", {
            status: 503,
            headers: { "retry-after": "0" },
          });
        }
        return responsesSse([rateLimitEvent()], { "retry-after": "0" });
      },
    });

    try {
      const model = createModel(server, {
        maxRetries: 1,
        logger: createRecordingLogger(logs),
      });
      await expect(model.generate({ messages: [] })).rejects.toThrow("Rate limit reached");
      expect(requestCount).toBe(2);
      expect(logs.at(-1)?.metadata).toMatchObject({
        phase: "response_stream",
        outcome: "failed",
        errorCode: "PROVIDER_STREAM_TRANSIENT_ERROR",
        eventType: "error",
        providerCode: "rate_limit_exceeded",
      });
    } finally {
      server.stop(true);
    }
  });

  test("respects cancellation while waiting to retry a transient SSE error", async () => {
    let requestCount = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requestCount += 1;
        return responsesSse([rateLimitEvent()], { "retry-after": "10" });
      },
    });

    try {
      const controller = new AbortController();
      const model = createModel(server, { maxRetries: 2 });
      const events: AssistantMessageEvent[] = [];
      for await (const event of model.stream({ messages: [], signal: controller.signal })) {
        events.push(event);
        if (event.type === "retry_start") {
          controller.abort(new DOMException("Cancelled", "AbortError"));
        }
      }

      expect(requestCount).toBe(1);
      expect(events.map((event) => event.type)).toEqual(["retry_start", "error"]);
      expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted" });
    } finally {
      server.stop(true);
    }
  });

  test("fails immediately for non-retryable SSE errors", async () => {
    let requestCount = 0;
    const logs: RecordedLog[] = [];
    const server = Bun.serve({
      port: 0,
      fetch() {
        requestCount += 1;
        return responsesSse([
          {
            type: "error",
            error: { code: "invalid_request_error", message: "Invalid input payload." },
          },
        ]);
      },
    });

    try {
      const model = createModel(server, {
        maxRetries: 2,
        logger: createRecordingLogger(logs),
      });
      await expect(model.generate({ messages: [] })).rejects.toThrow("Invalid input payload.");
      expect(requestCount).toBe(1);
      expect(logs.at(-1)?.metadata).toMatchObject({
        phase: "response_stream",
        outcome: "failed",
        errorCode: "PROVIDER_STREAM_ERROR",
        eventType: "error",
        providerCode: "invalid_request_error",
      });
    } finally {
      server.stop(true);
    }
  });

  test("records stream recovery only after output begins and preserves its attempt number", async () => {
    let exhaustedCount = 0;
    const exhaustedLogs: RecordedLog[] = [];
    const exhaustedServer = Bun.serve({
      port: 0,
      fetch() {
        exhaustedCount += 1;
        return responsesSse([rateLimitEvent()], { "retry-after": "0" });
      },
    });

    let mixedCount = 0;
    const mixedLogs: RecordedLog[] = [];
    const mixedServer = Bun.serve({
      port: 0,
      fetch() {
        mixedCount += 1;
        if (mixedCount === 1) {
          return responsesSse([rateLimitEvent()], { "retry-after": "0" });
        }
        if (mixedCount === 2) {
          return new Response("temporarily unavailable", {
            status: 503,
            headers: { "retry-after": "0" },
          });
        }
        return responsesSse(completedTextEvents("recovered"));
      },
    });

    try {
      const exhaustedModel = createModel(exhaustedServer, {
        maxRetries: 1,
        logger: createRecordingLogger(exhaustedLogs),
      });
      await expect(exhaustedModel.generate({ messages: [] })).rejects.toThrow("Rate limit reached");
      expect(exhaustedCount).toBe(2);
      expect(exhaustedLogs.map((record) => record.event)).toEqual([
        "provider.request_started",
        "provider.stream_recovery_started",
        "provider.request_failed",
      ]);

      const mixedModel = createModel(mixedServer, {
        maxRetries: 2,
        logger: createRecordingLogger(mixedLogs),
      });
      const recovered = await mixedModel.generate({ messages: [] });
      expect(mixedCount).toBe(3);
      expect(recovered.content).toEqual([
        { type: "text", text: "recovered", providerState: expect.anything() },
      ]);
      expect(mixedLogs.map((record) => record.event)).toEqual([
        "provider.request_started",
        "provider.stream_recovery_started",
        "provider.retrying",
        "provider.stream_recovery_ended",
        "provider.request_completed",
      ]);
      expect(mixedLogs[1]?.metadata).toMatchObject({ attempt: 1 });
      expect(mixedLogs[2]?.metadata).toMatchObject({ attempt: 2, httpStatus: 503 });
      expect(mixedLogs[3]?.metadata).toMatchObject({ attempt: 1, outcome: "recovered" });
    } finally {
      exhaustedServer.stop(true);
      mixedServer.stop(true);
    }
  });

  test("allows Agent provider_limit compaction when a retried SSE stream hits a context limit before output", async () => {
    let requestCount = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requestCount += 1;
        if (requestCount === 1) {
          return responsesSse([rateLimitEvent()], { "retry-after": "0" });
        }
        if (requestCount === 2) {
          return new Response(
            JSON.stringify({
              error: { code: "context_length_exceeded", message: "Too many tokens." },
            }),
            { status: 400 },
          );
        }
        return responsesSse(completedTextEvents("compacted answer"));
      },
    });

    try {
      const model = createModel(server, { maxRetries: 1 });
      const manager = new ContextManager({
        contextLimit: 128_000,
        maxOutputTokens: 8_192,
        compactPolicy: () => ({ summary: "Earlier exchange completed." }),
      });
      const events: string[] = [];

      const messages = await runTestLoop(
        {
          messages: [
            { ...messageIdentityForTest("user"), role: "user", content: "Old question" },
            {
              ...messageIdentityForTest("assistant"),
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: "Old answer" }],
            },
            { ...messageIdentityForTest("user"), role: "user", content: "Current question" },
          ],
        },
        { model, contextManager: manager },
        (event) => {
          events.push(event.type);
        },
      );

      expect(requestCount).toBe(3);
      expect(manager.compactions).toHaveLength(1);
      expect(manager.compactions[0]?.reason).toBe("provider_limit");
      expect(events.filter((event) => event === "message_start")).toHaveLength(1);
      expect(events.filter((event) => event === "message_end")).toHaveLength(1);
      expect(messages).toMatchObject([
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "compacted answer" }],
        },
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("preserves web_search_call.id on replay when output_item.done omits id", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return responsesSse([
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { id: "ws-added", type: "web_search_call", status: "in_progress" },
          },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: {
              type: "web_search_call",
              status: "completed",
              action: { type: "search", query: "kana" },
            },
          },
          {
            type: "response.completed",
            response: {
              status: "completed",
              output: [],
              usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
            },
          },
        ]);
      },
    });

    try {
      const config: OpenAIResponsesModelConfig = {
        provider: "custom",
        model: "responses-model",
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        maxRetries: 0,
        metadata: {
          contextWindow: 128_000,
          maxOutputTokens: 8_192,
          supportsParallelToolCalls: false,
          supportsHostedWebSearch: true,
          supportsImageInput: false,
        },
      };
      const model = new OpenAIResponsesModel(config);
      const assistant = await model.generate({
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "search" }],
        webSearch: true,
      });

      const nextRequest = buildOpenAIResponsesRequest({ messages: [assistant] }, config);
      expect(nextRequest.input).toEqual([
        {
          id: "ws-added",
          type: "web_search_call",
          status: "completed",
          action: { type: "search", query: "kana" },
        },
      ]);
    } finally {
      server.stop(true);
    }
  });
});

function createModel(
  server: { port: number | undefined },
  overrides: Partial<OpenAIResponsesModelConfig> = {},
): OpenAIResponsesModel {
  return new OpenAIResponsesModel({
    provider: "custom",
    model: "responses-model",
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    maxRetries: 0,
    metadata: {
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      supportsParallelToolCalls: false,
      supportsHostedWebSearch: true,
      supportsImageInput: false,
    },
    ...overrides,
  });
}

function responsesSse(
  events: Record<string, unknown>[],
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream", ...extraHeaders },
  });
}

function rateLimitEvent(): Record<string, unknown> {
  return {
    type: "error",
    error: {
      code: "rate_limit_exceeded",
      message: "Rate limit reached. Please try again in 50ms.",
    },
  };
}

function assistantMessageItem(): Record<string, unknown> {
  return {
    type: "response.output_item.added",
    output_index: 0,
    item: { id: "msg-1", type: "message", role: "assistant", content: [] },
  };
}

function completedTextEvents(text: string): Record<string, unknown>[] {
  return [
    assistantMessageItem(),
    { type: "response.output_text.delta", output_index: 0, delta: text },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        id: "msg-1",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    },
    {
      type: "response.completed",
      response: {
        status: "completed",
        output: [],
        usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
      },
    },
  ];
}
