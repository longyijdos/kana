import { describe, expect, test } from "bun:test";
import { ContextManager } from "@/agent";
import { ContextWindowExceededError } from "@/core";
import { OpenAIResponsesModel, type OpenAIResponsesModelConfig } from "../../../src/providers";
import { buildOpenAIResponsesRequest } from "../../../src/providers/openai-responses/request";
import { runTestLoop } from "../../helpers/agent-loop";
import { messageIdentityForTest } from "../../helpers/messages";
import { completedTextEvents, rateLimitEvent, responsesSse } from "../responses-sse";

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

  test("forwards session stickiness headers and prompt_cache_key with explicit user overrides", async () => {
    const observed: Array<{
      sessionId: string | null;
      xSessionId: string | null;
      promptCacheKey: unknown;
    }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, unknown>;
        observed.push({
          sessionId: request.headers.get("session_id"),
          xSessionId: request.headers.get("x-session-id"),
          promptCacheKey: body.prompt_cache_key,
        });
        return responsesSse(completedTextEvents("ok"));
      },
    });

    try {
      await createModel(server, { sessionId: "sess-1" }).generate({ messages: [] });
      await createModel(server, {
        sessionId: "sess-1",
        headers: { Session_Id: "custom-session", "X-Session-Id": "custom-x-session" },
        requestParams: { prompt_cache_key: "custom-cache-key" },
      }).generate({ messages: [] });

      expect(observed).toEqual([
        { sessionId: "sess-1", xSessionId: "sess-1", promptCacheKey: "sess-1" },
        {
          sessionId: "custom-session",
          xSessionId: "custom-x-session",
          promptCacheKey: "custom-cache-key",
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
