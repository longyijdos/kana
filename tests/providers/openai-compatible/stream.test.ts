import { describe, expect, test } from "bun:test";
import { AssistantMessageBuilder } from "@/core";
import { AssistantEventStream } from "../../../src/core";
import {
  applyOpenAICompatibleChunk,
  finishOpenAICompatibleAssistantReplay,
  finishOpenAICompatibleContent,
  finishOpenAICompatibleToolCalls,
  getOpenAICompatibleDoneReason,
} from "../../../src/providers/openai-compatible/stream";
import type { OpenAICompatibleStreamState } from "../../../src/providers/openai-compatible/types";
import { ProviderStreamError } from "../../../src/providers/run";
import { readSseJson } from "../../../src/providers/sse";

describe("OpenAI-compatible stream parsing", () => {
  test("reports raw stream activity for heartbeats and data frames", async () => {
    const encoder = new TextEncoder();
    let activityCount = 0;
    const chunks: unknown[] = [];
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(": heartbeat\n\n"));
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
          controller.close();
        },
      }),
    );

    await readSseJson(
      response,
      "OpenAI-compatible provider",
      (chunk) => chunks.push(chunk),
      () => {
        activityCount += 1;
      },
    );

    expect(activityCount).toBe(2);
    expect(chunks).toHaveLength(1);
  });

  test("emits text and tool call events in content order", async () => {
    const stream = new AssistantEventStream();
    const eventsPromise = collectEventTypes(stream);
    const message = createMessage();
    const state = createState();

    stream.push({ type: "start", snapshot: message.snapshot() });
    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [{ delta: { content: "answer" } }],
    });
    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                function: { name: "read", arguments: '{"path":"a' },
              },
            ],
          },
        },
      ],
    });
    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { arguments: '.ts"}' } }] },
          finish_reason: "tool_calls",
        },
      ],
    });
    finishOpenAICompatibleContent(stream, message, state);
    finishOpenAICompatibleToolCalls(stream, message, state);
    stream.end({
      type: "done",
      reason: getOpenAICompatibleDoneReason(state.finishReason),
      message: message.snapshot(),
    });

    expect(await eventsPromise).toEqual([
      "start",
      "text_start",
      "text_delta",
      "text_end",
      "toolcall_start",
      "toolcall_delta",
      "toolcall_delta",
      "toolcall_end",
      "done",
    ]);
    expect(message.content).toEqual([
      { type: "text", text: "answer" },
      {
        type: "tool_call",
        id: "call_1",
        name: "read",
        rawArgs: '{"path":"a.ts"}',
        args: { path: "a.ts" },
      },
    ]);
  });

  test("maps reasoning content to thinking events before visible text", async () => {
    const stream = new AssistantEventStream();
    const eventsPromise = collectEventTypes(stream);
    const message = createMessage();
    const state = createState();

    stream.push({ type: "start", snapshot: message.snapshot() });
    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [{ delta: { reasoning_content: "plan " } }],
    });
    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [{ delta: { reasoning_content: "steps" } }],
    });
    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [{ delta: { content: "answer" }, finish_reason: "stop" }],
    });
    finishOpenAICompatibleContent(stream, message, state);
    stream.end({ type: "done", reason: "stop", message: message.snapshot() });

    expect(await eventsPromise).toEqual([
      "start",
      "thinking_start",
      "thinking_delta",
      "thinking_delta",
      "thinking_end",
      "text_start",
      "text_delta",
      "text_end",
      "done",
    ]);
    expect(message.content).toEqual([
      { type: "thinking", text: "plan steps" },
      { type: "text", text: "answer" },
    ]);
  });

  test("preserves configured assistant fields with streamed delta semantics", () => {
    const stream = new AssistantEventStream();
    const message = createMessage();
    const state: OpenAICompatibleStreamState = {
      endedContentIndexes: new Set<number>(),
      toolCallContentIndexes: new Map<number, number>(),
      assistantReplay: {
        provider: "custom",
        model: "reasoning-model",
        baseUrl: "https://example.com/v1",
        fields: new Set(["reasoning", "reasoning_details"]),
        values: new Map(),
      },
    };

    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [
        {
          delta: {
            reasoning: "plan ",
            reasoning_details: [
              { index: 0, type: "reasoning.text", format: "unknown", text: "plan " },
            ],
            tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: "{}" } }],
          },
        },
      ],
    });
    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [
        {
          delta: {
            reasoning: "steps",
            reasoning_details: [
              { index: 0, type: "reasoning.text", format: "unknown", text: "steps" },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    });
    finishOpenAICompatibleToolCalls(stream, message, state);
    finishOpenAICompatibleAssistantReplay(message, state);

    expect(message.content).toEqual([
      {
        type: "tool_call",
        id: "call_1",
        name: "read",
        rawArgs: "{}",
        args: {},
        providerState: {
          provider: "custom",
          value: {
            type: "chat_completions_assistant_replay",
            model: "reasoning-model",
            baseUrl: "https://example.com/v1",
            fields: {
              reasoning: "plan steps",
              reasoning_details: [
                { index: 0, type: "reasoning.text", format: "unknown", text: "plan steps" },
              ],
            },
          },
        },
      },
    ]);
  });

  test("captures standard and detailed usage fields", () => {
    const stream = new AssistantEventStream();
    const message = createMessage();
    const state = createState();

    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 90 },
        completion_tokens_details: { reasoning_tokens: 5 },
      },
    });

    expect(state.usage).toEqual({
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      promptCacheHitTokens: 90,
      promptCacheMissTokens: 10,
      reasoningTokens: 5,
    });
  });

  test("tracks tool calls by provider index including non-zero starting indexes", async () => {
    const stream = new AssistantEventStream();
    const eventsPromise = collectEvents(stream);
    const message = createMessage();
    const state = createState();

    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [{ delta: { reasoning_content: "checking files" } }],
    });
    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 2,
                id: "call_2",
                function: { name: "read", arguments: '{"path":"a' },
              },
            ],
          },
        },
      ],
    });
    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [
        {
          delta: { tool_calls: [{ index: 2, function: { arguments: '.ts"}' } }] },
        },
      ],
    });
    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 5,
                id: "call_5",
                function: { name: "write", arguments: '{"path":"b.ts"}' },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    });
    finishOpenAICompatibleContent(stream, message, state);
    finishOpenAICompatibleToolCalls(stream, message, state);
    stream.end({
      type: "done",
      reason: getOpenAICompatibleDoneReason(state.finishReason),
      message: message.snapshot(),
    });

    const events = await eventsPromise;
    expect(events.map((event) => event.type)).toEqual([
      "thinking_start",
      "thinking_delta",
      "thinking_end",
      "toolcall_start",
      "toolcall_delta",
      "toolcall_delta",
      "toolcall_start",
      "toolcall_delta",
      "toolcall_end",
      "toolcall_end",
      "done",
    ]);
    expect(message.content).toEqual([
      { type: "thinking", text: "checking files" },
      {
        type: "tool_call",
        id: "call_2",
        name: "read",
        rawArgs: '{"path":"a.ts"}',
        args: { path: "a.ts" },
      },
      {
        type: "tool_call",
        id: "call_5",
        name: "write",
        rawArgs: '{"path":"b.ts"}',
        args: { path: "b.ts" },
      },
    ]);
  });

  test("accumulates interleaved tool call fragments and parses each call once at stream end", async () => {
    const stream = new AssistantEventStream();
    const eventsPromise = collectEvents(stream);
    const message = createMessage();
    const state = createState();

    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                function: { name: "read", arguments: '{"path":"a' },
              },
            ],
          },
        },
      ],
    });
    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 1,
                id: "call_2",
                function: { name: "read", arguments: '{"path":"b"}' },
              },
            ],
          },
        },
      ],
    });
    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { arguments: '.ts"}' } }] },
          finish_reason: "tool_calls",
        },
      ],
    });
    finishOpenAICompatibleToolCalls(stream, message, state);
    stream.end({
      type: "done",
      reason: getOpenAICompatibleDoneReason(state.finishReason),
      message: message.snapshot(),
    });

    const events = await eventsPromise;
    expect(events.map((event) => event.type)).toEqual([
      "toolcall_start",
      "toolcall_delta",
      "toolcall_start",
      "toolcall_delta",
      "toolcall_delta",
      "toolcall_end",
      "toolcall_end",
      "done",
    ]);
    expect(events.filter((event) => event.type === "toolcall_end")).toEqual([
      expect.objectContaining({
        type: "toolcall_end",
        contentIndex: 0,
        toolCall: expect.objectContaining({
          id: "call_1",
          rawArgs: '{"path":"a.ts"}',
          args: { path: "a.ts" },
        }),
      }),
      expect.objectContaining({
        type: "toolcall_end",
        contentIndex: 1,
        toolCall: expect.objectContaining({
          id: "call_2",
          rawArgs: '{"path":"b"}',
          args: { path: "b" },
        }),
      }),
    ]);
  });

  test("rejects unsupported finish reasons and incomplete tool calls", () => {
    const stream = new AssistantEventStream();
    const message = createMessage();
    const state = createState();

    expect(() =>
      applyOpenAICompatibleChunk(stream, message, state, {
        choices: [{ finish_reason: "content_filter" }],
      }),
    ).toThrow("unsupported reason content_filter");

    applyOpenAICompatibleChunk(stream, message, state, {
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] } }],
    });
    expect(() => finishOpenAICompatibleToolCalls(stream, message, state)).toThrow(
      "incomplete tool call",
    );
  });

  test("ignores null chunk errors and surfaces structured transient vs non-retryable stream errors", () => {
    const stream = new AssistantEventStream();
    const message = createMessage();
    const state = createState();

    applyOpenAICompatibleChunk(stream, message, state, {
      error: null,
      choices: [{ delta: { content: "ok" } }],
    });
    expect(message.content).toEqual([{ type: "text", text: "ok" }]);

    const transientCases: Array<{
      error: unknown;
      expectedMessage: string;
      expectedCode?: string;
    }> = [
      {
        error: {
          message: "Rate limit reached",
          type: "rate_limit_error",
          code: "rate_limit_exceeded",
        },
        expectedMessage: "Rate limit reached (rate_limit_exceeded)",
        expectedCode: "rate_limit_exceeded",
      },
      {
        error: { message: "Upstream busy", code: 429 },
        expectedMessage: "Upstream busy (429)",
        expectedCode: "429",
      },
      {
        error: { message: "Bad gateway", status: 502 },
        expectedMessage: "Bad gateway (502)",
        expectedCode: "502",
      },
      {
        error: "Server is currently overloaded",
        expectedMessage: "Server is currently overloaded",
      },
    ];
    for (const testCase of transientCases) {
      let caught: unknown;
      try {
        applyOpenAICompatibleChunk(stream, message, state, { error: testCase.error });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProviderStreamError);
      expect(caught).toMatchObject({
        eventType: "error",
        retryable: true,
        providerCode: testCase.expectedCode,
      });
      expect((caught as Error).message).toContain(testCase.expectedMessage);
    }

    const nonRetryableCases = [
      { message: "Invalid model", type: "invalid_request_error", code: "model_not_found" },
      { message: "Bad request", code: 400 },
      { message: "Blocked", code: "content_filter" },
    ];
    for (const payload of nonRetryableCases) {
      let caught: unknown;
      try {
        applyOpenAICompatibleChunk(stream, message, state, { error: payload });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProviderStreamError);
      expect((caught as ProviderStreamError).retryable).toBe(false);
    }
  });
});

function createMessage(): AssistantMessageBuilder {
  return new AssistantMessageBuilder();
}

function createState(): OpenAICompatibleStreamState {
  return {
    endedContentIndexes: new Set<number>(),
    toolCallContentIndexes: new Map<number, number>(),
  };
}

async function collectEventTypes(stream: AssistantEventStream): Promise<string[]> {
  const events: string[] = [];
  for await (const event of stream) {
    events.push(event.type);
  }
  return events;
}

async function collectEvents(stream: AssistantEventStream) {
  const events = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}
