import { describe, expect, test } from "bun:test";
import { AssistantMessageBuilder } from "@/core";
import type { HostedToolAction } from "../../../src/core";
import { AssistantEventStream } from "../../../src/core";
import {
  ResponsesStreamProcessor,
  type ResponsesStreamState,
} from "../../../src/providers/responses";
import { readSseJson } from "../../../src/providers/sse";

const CODEX_STREAM_OPTIONS = {
  provider: "openai-codex",
  providerLabel: "OpenAI Codex",
  ignoredEventTypes: ["response.done"],
};

describe("OpenAI Codex stream parsing", () => {
  test("retains partial frames and dispatches multiple SSE events from one body read", async () => {
    const encoder = new TextEncoder();
    const events: Record<string, unknown>[] = [];
    let activityCount = 0;
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"type":"response.output_'));
          controller.enqueue(
            encoder.encode(
              'text.delta","delta":"a"}\n\ndata: {"type":"response.output_text.delta","delta":"b"}\n\n',
            ),
          );
          controller.close();
        },
      }),
    );

    await readSseJson(
      response,
      "OpenAI Codex",
      (event) => events.push(event),
      () => {
        activityCount += 1;
      },
    );

    expect(activityCount).toBe(2);
    expect(events).toEqual([
      { type: "response.output_text.delta", delta: "a" },
      { type: "response.output_text.delta", delta: "b" },
    ]);
  });

  test("emits reasoning and text events in response output order", async () => {
    const stream = new AssistantEventStream();
    const eventsPromise = collectEvents(stream);
    const message = new AssistantMessageBuilder();
    const state: ResponsesStreamState = {};
    const processor = new ResponsesStreamProcessor(stream, message, state, CODEX_STREAM_OPTIONS);

    processor.apply({
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "reasoning-1", type: "reasoning", summary: [] },
    });
    processor.apply({
      type: "response.reasoning_summary_text.delta",
      output_index: 0,
      delta: "summary",
    });
    processor.apply({
      type: "response.reasoning_summary_part.done",
      output_index: 0,
    });
    processor.apply({
      type: "response.output_item.done",
      output_index: 0,
      item: {
        id: "reasoning-1",
        type: "reasoning",
        encrypted_content: "opaque",
        summary: [{ type: "summary_text", text: "summary" }],
      },
    });
    processor.apply({
      type: "response.output_item.added",
      output_index: 1,
      item: { id: "message-1", type: "message", role: "assistant", content: [] },
    });
    processor.apply({
      type: "response.output_text.delta",
      output_index: 1,
      delta: "hel",
    });
    processor.apply({
      type: "response.output_text.delta",
      output_index: 1,
      delta: "lo",
    });
    processor.apply({
      type: "response.output_item.done",
      output_index: 1,
      item: {
        id: "message-1",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [
          {
            type: "output_text",
            text: "hello",
            annotations: [
              {
                type: "url_citation",
                url: "https://example.com/source",
                title: "Example source",
                start_index: 0,
                end_index: 5,
              },
            ],
          },
        ],
      },
    });
    processor.apply({
      type: "response.completed",
      response: {
        status: "completed",
        output: [],
        usage: {
          input_tokens: 10,
          output_tokens: 6,
          total_tokens: 16,
          input_tokens_details: { cached_tokens: 4 },
          output_tokens_details: { reasoning_tokens: 1 },
        },
      },
    });
    stream.end({
      type: "done",
      reason: state.stopReason ?? "stop",
      message: message.snapshot(),
      usage: state.usage,
    });

    const events = await eventsPromise;
    expect(events.map((event) => event.type)).toEqual([
      "thinking_start",
      "thinking_delta",
      "thinking_delta",
      "thinking_end",
      "text_start",
      "text_delta",
      "text_delta",
      "text_end",
      "done",
    ]);
    expect(message.content).toEqual([
      {
        type: "thinking",
        text: "summary",
        providerState: {
          provider: "openai-codex",
          value: {
            id: "reasoning-1",
            type: "reasoning",
            encrypted_content: "opaque",
            summary: [{ type: "summary_text", text: "summary" }],
          },
        },
      },
      {
        type: "text",
        text: "hello",
        providerState: {
          provider: "openai-codex",
          value: {
            id: "message-1",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: "hello",
                annotations: [
                  {
                    type: "url_citation",
                    url: "https://example.com/source",
                    title: "Example source",
                    start_index: 0,
                    end_index: 5,
                  },
                ],
              },
            ],
          },
        },
      },
    ]);
    expect(state).toEqual({
      stopReason: "stop",
      usage: {
        promptTokens: 10,
        completionTokens: 6,
        totalTokens: 16,
        promptCacheHitTokens: 4,
        promptCacheMissTokens: 6,
        reasoningTokens: 1,
      },
    });
  });

  test("correlates interleaved parallel function-call arguments by output index", async () => {
    const stream = new AssistantEventStream();
    const eventsPromise = collectEvents(stream);
    const message = new AssistantMessageBuilder();
    const state: ResponsesStreamState = {};
    const processor = new ResponsesStreamProcessor(stream, message, state, CODEX_STREAM_OPTIONS);

    processor.apply({
      type: "response.output_item.added",
      output_index: 0,
      item: {
        id: "item-1",
        type: "function_call",
        call_id: "call-1",
        name: "read",
        arguments: "",
      },
    });
    processor.apply({
      type: "response.output_item.added",
      output_index: 1,
      item: {
        id: "item-2",
        type: "function_call",
        call_id: "call-2",
        name: "read",
        arguments: "",
      },
    });
    processor.apply({
      type: "response.function_call_arguments.delta",
      output_index: 1,
      delta: '{"path":"b',
    });
    processor.apply({
      type: "response.function_call_arguments.delta",
      output_index: 0,
      delta: '{"path":"a"}',
    });
    processor.apply({
      type: "response.function_call_arguments.delta",
      output_index: 1,
      delta: '"}',
    });
    processor.apply({
      type: "response.output_item.done",
      output_index: 1,
      item: {
        id: "item-2",
        type: "function_call",
        call_id: "call-2",
        name: "read",
        arguments: '{"path":"b"}',
      },
    });
    processor.apply({
      type: "response.output_item.done",
      output_index: 0,
      item: {
        id: "item-1",
        type: "function_call",
        call_id: "call-1",
        name: "read",
        arguments: '{"path":"a"}',
      },
    });
    processor.apply({
      type: "response.completed",
      response: {
        status: "completed",
        output: [],
      },
    });
    stream.end({
      type: "done",
      reason: state.stopReason ?? "stop",
      message: message.snapshot(),
    });

    const events = await eventsPromise;

    expect(message.content).toEqual([
      expect.objectContaining({
        type: "tool_call",
        id: "call-1",
        args: { path: "a" },
      }),
      expect.objectContaining({
        type: "tool_call",
        id: "call-2",
        args: { path: "b" },
      }),
    ]);
    expect(events.filter((event) => event.type === "toolcall_end")).toHaveLength(2);
    expect(state.stopReason).toBe("toolUse");
  });

  test("emits provider-hosted web search actions without entering local tool use", async () => {
    const stream = new AssistantEventStream();
    const eventsPromise = collectEvents(stream);
    const message = new AssistantMessageBuilder();
    const state: ResponsesStreamState = {};
    const processor = new ResponsesStreamProcessor(stream, message, state, CODEX_STREAM_OPTIONS);
    const actions: HostedToolAction[] = [
      {
        type: "search",
        query: "current release",
        queries: ["current release", "official announcement"],
      },
      {
        type: "open_page",
        url: "https://example.com/releases",
      },
      {
        type: "find_in_page",
        url: "https://example.com/releases",
        pattern: "Responses API",
      },
    ];

    for (const [outputIndex, action] of actions.entries()) {
      processor.apply({
        type: "response.output_item.added",
        output_index: outputIndex,
        item: {
          id: `web-search-${outputIndex}`,
          type: "web_search_call",
          status: "in_progress",
        },
      });
      processor.apply({
        type: "response.output_item.done",
        output_index: outputIndex,
        item: {
          id: `web-search-${outputIndex}`,
          type: "web_search_call",
          status: "completed",
          action,
        },
      });
    }
    processor.apply({
      type: "response.completed",
      response: {
        status: "completed",
        output: [],
      },
    });
    stream.end({
      type: "done",
      reason: state.stopReason ?? "stop",
      message: message.snapshot(),
    });

    const events = await eventsPromise;

    expect(events.map((event) => event.type)).toEqual([
      "hosted_tool_start",
      "hosted_tool_end",
      "hosted_tool_start",
      "hosted_tool_end",
      "hosted_tool_start",
      "hosted_tool_end",
      "done",
    ]);
    expect(message.content).toEqual(
      actions.map((action, outputIndex) => ({
        type: "hosted_tool",
        id: `web-search-${outputIndex}`,
        name: "web_search",
        status: "completed",
        providerState: {
          provider: "openai-codex",
          value: {
            id: `web-search-${outputIndex}`,
            type: "web_search_call",
            status: "completed",
            action,
          },
        },
        action,
      })),
    );
    expect(state.stopReason).toBe("stop");
  });

  test("surfaces nested Responses stream error details", () => {
    const processor = new ResponsesStreamProcessor(
      new AssistantEventStream(),
      new AssistantMessageBuilder(),
      {},
      CODEX_STREAM_OPTIONS,
    );

    expect(() =>
      processor.apply({
        type: "error",
        error: {
          code: "server_overloaded",
          message: "Our servers are currently overloaded. Please try again later.",
        },
      }),
    ).toThrow("Our servers are currently overloaded. Please try again later.");
  });

  test("does not collide synthetic indices with pending output_index 0 on response.completed", () => {
    const stream = new AssistantEventStream();
    const message = new AssistantMessageBuilder();
    const state: ResponsesStreamState = {};
    const processor = new ResponsesStreamProcessor(stream, message, state, CODEX_STREAM_OPTIONS);

    processor.apply({
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "msg-pending", type: "message", role: "assistant", content: [] },
    });
    processor.apply({
      type: "response.output_text.delta",
      output_index: 0,
      delta: "streamed",
    });
    processor.apply({
      type: "response.completed",
      response: {
        status: "completed",
        output: [
          {
            id: "msg-unstreamed",
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "from-completed" }],
          },
        ],
      },
    });

    expect(message.content.map((block) => (block.type === "text" ? block.text : ""))).toEqual([
      "streamed",
      "from-completed",
    ]);
    expect(state.stopReason).toBe("stop");
  });

  test("correlates and deduplicates function calls by call_id when item.id is omitted", async () => {
    const stream = new AssistantEventStream();
    const eventsPromise = collectEvents(stream);
    const message = new AssistantMessageBuilder();
    const state: ResponsesStreamState = {};
    const processor = new ResponsesStreamProcessor(stream, message, state, CODEX_STREAM_OPTIONS);

    processor.apply({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", call_id: "call_1", name: "example", arguments: "" },
    });
    processor.apply({
      type: "response.function_call_arguments.delta",
      output_index: 0,
      delta: '{"path":"a.ts"}',
    });
    processor.apply({
      type: "response.completed",
      response: {
        status: "completed",
        output: [
          {
            type: "function_call",
            call_id: "call_1",
            name: "example",
            arguments: '{"path":"a.ts"}',
          },
        ],
      },
    });
    stream.end({
      type: "done",
      reason: state.stopReason ?? "stop",
      message: message.snapshot(),
    });

    const events = await eventsPromise;
    expect(message.content).toEqual([
      expect.objectContaining({
        type: "tool_call",
        id: "call_1",
        name: "example",
        rawArgs: '{"path":"a.ts"}',
        args: { path: "a.ts" },
      }),
    ]);
    expect(events.map((event) => event.type)).toEqual([
      "toolcall_start",
      "toolcall_delta",
      "toolcall_end",
      "done",
    ]);
    expect(state.stopReason).toBe("toolUse");
  });

  test("deduplicates already completed function calls without item.id on response.completed", () => {
    const stream = new AssistantEventStream();
    const message = new AssistantMessageBuilder();
    const state: ResponsesStreamState = {};
    const processor = new ResponsesStreamProcessor(stream, message, state, CODEX_STREAM_OPTIONS);

    processor.apply({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", call_id: "call_1", name: "example", arguments: "" },
    });
    processor.apply({
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "function_call", call_id: "call_1", name: "example", arguments: "{}" },
    });
    processor.apply({
      type: "response.completed",
      response: {
        status: "completed",
        output: [{ type: "function_call", call_id: "call_1", name: "example", arguments: "{}" }],
      },
    });

    expect(message.content).toEqual([
      expect.objectContaining({
        type: "tool_call",
        id: "call_1",
        name: "example",
        rawArgs: "{}",
        args: {},
      }),
    ]);
    expect(state.stopReason).toBe("toolUse");
  });
});

async function collectEvents(stream: AssistantEventStream) {
  const events = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}
