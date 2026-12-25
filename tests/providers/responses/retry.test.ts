import { describe, expect, test } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent } from "@/core";
import { createNoopLogger, type Logger } from "@/logging";
import { createProviderRequestSignal, fetchWithRetries } from "../../../src/providers/http";
import { createProviderDiagnostics } from "../../../src/providers/lifecycle";
import { streamResponsesWithRetries } from "../../../src/providers/responses/retry";
import { streamProviderRequest } from "../../../src/providers/run";
import { createRecordingLogger, type RecordedLog } from "../../helpers/logging";
import {
  assistantMessageItem,
  completedTextEvents,
  hostedSearchItem,
  overloadEvent,
  rateLimitEvent,
  responsesSse,
} from "../responses-sse";

type FetchHandler = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response;

function streamTestResponses(options: {
  fetch: FetchHandler;
  maxRetries?: number;
  timeoutMs?: number;
  logger?: Logger;
  signal?: AbortSignal;
}) {
  const maxRetries = options.maxRetries ?? 1;
  const diagnostics = createProviderDiagnostics(options.logger ?? createNoopLogger(), {
    provider: "custom",
    model: "responses-model",
    protocol: "responses",
  });
  return streamProviderRequest(
    { messages: [], signal: options.signal },
    { diagnostics },
    async ({ stream, message, setPhase }) => {
      const requestSignal = createProviderRequestSignal({
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 10_000,
        timeoutMessage: "Responses request timed out.",
      });
      try {
        return await streamResponsesWithRetries({
          stream,
          message,
          setPhase,
          diagnostics,
          requestSignal,
          maxRetries,
          label: "Responses",
          processorOptions: { provider: "custom", providerLabel: "Responses" },
          sendRequest: (retryOptions) =>
            fetchWithRetries(
              "https://example.invalid/v1/responses",
              { method: "POST", signal: requestSignal.signal },
              {
                label: "Responses",
                fetch: options.fetch as typeof globalThis.fetch,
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

async function generateTestResponses(
  options: Parameters<typeof streamTestResponses>[0],
): Promise<AssistantMessage> {
  return streamTestResponses(options).result();
}

describe("streamResponsesWithRetries", () => {
  test("retries a transient SSE error before output and surfaces retry progress", async () => {
    let requestCount = 0;
    const logs: RecordedLog[] = [];
    const events: AssistantMessageEvent[] = [];

    for await (const event of streamTestResponses({
      maxRetries: 2,
      logger: createRecordingLogger(logs),
      fetch() {
        requestCount += 1;
        return requestCount === 1
          ? responsesSse([rateLimitEvent()], { "retry-after": "0" })
          : responsesSse(completedTextEvents("recovered"));
      },
    })) {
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
      retry: { attempt: 1, maxRetries: 2, delayMs: 0, reason: "Stream interrupted" },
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
  });

  test("does not retry a transient SSE error after partial text or hosted tool output starts", async () => {
    for (const prefixEvents of [
      [
        assistantMessageItem(),
        { type: "response.output_text.delta", output_index: 0, delta: "partial" },
      ],
      [hostedSearchItem()],
    ]) {
      let requestCount = 0;
      await expect(
        generateTestResponses({
          maxRetries: 2,
          fetch() {
            requestCount += 1;
            return requestCount === 1
              ? responsesSse([...prefixEvents, overloadEvent()], { "retry-after": "0" })
              : responsesSse(completedTextEvents("duplicate"));
          },
        }),
      ).rejects.toThrow("Our servers are currently overloaded. Please try again later.");
      expect(requestCount).toBe(1);
    }
  });

  test("stops after exhausting the shared HTTP and SSE retry budget", async () => {
    let requestCount = 0;
    const logs: RecordedLog[] = [];
    await expect(
      generateTestResponses({
        maxRetries: 1,
        logger: createRecordingLogger(logs),
        fetch() {
          requestCount += 1;
          return requestCount === 1
            ? new Response("temporarily unavailable", {
                status: 503,
                headers: { "retry-after": "0" },
              })
            : responsesSse([rateLimitEvent()], { "retry-after": "0" });
        },
      }),
    ).rejects.toThrow("Rate limit reached");
    expect(requestCount).toBe(2);
    expect(logs.at(-1)?.metadata).toMatchObject({
      phase: "response_stream",
      outcome: "failed",
      errorCode: "PROVIDER_STREAM_TRANSIENT_ERROR",
      eventType: "error",
      providerCode: "rate_limit_exceeded",
    });
  });

  test("respects cancellation while waiting to retry a transient SSE error", async () => {
    let requestCount = 0;
    const controller = new AbortController();
    const events: AssistantMessageEvent[] = [];

    for await (const event of streamTestResponses({
      maxRetries: 2,
      signal: controller.signal,
      fetch() {
        requestCount += 1;
        return responsesSse([rateLimitEvent()], { "retry-after": "10" });
      },
    })) {
      events.push(event);
      if (event.type === "retry_start") {
        controller.abort(new DOMException("Cancelled", "AbortError"));
      }
    }

    expect(requestCount).toBe(1);
    expect(events.map((event) => event.type)).toEqual(["retry_start", "error"]);
    expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted" });
  });

  test("fails immediately for non-retryable SSE errors", async () => {
    let requestCount = 0;
    const logs: RecordedLog[] = [];
    await expect(
      generateTestResponses({
        maxRetries: 2,
        logger: createRecordingLogger(logs),
        fetch() {
          requestCount += 1;
          return responsesSse([
            {
              type: "error",
              error: { code: "invalid_request_error", message: "Invalid input payload." },
            },
          ]);
        },
      }),
    ).rejects.toThrow("Invalid input payload.");
    expect(requestCount).toBe(1);
    expect(logs.at(-1)?.metadata).toMatchObject({
      phase: "response_stream",
      outcome: "failed",
      errorCode: "PROVIDER_STREAM_ERROR",
      eventType: "error",
      providerCode: "invalid_request_error",
    });
  });

  test("records stream recovery only after output begins and preserves its attempt number", async () => {
    let exhaustedCount = 0;
    const exhaustedLogs: RecordedLog[] = [];
    await expect(
      generateTestResponses({
        maxRetries: 1,
        logger: createRecordingLogger(exhaustedLogs),
        fetch() {
          exhaustedCount += 1;
          return responsesSse([rateLimitEvent()], { "retry-after": "0" });
        },
      }),
    ).rejects.toThrow("Rate limit reached");
    expect(exhaustedCount).toBe(2);
    expect(exhaustedLogs.map((record) => record.event)).toEqual([
      "provider.request_started",
      "provider.stream_recovery_started",
      "provider.request_failed",
    ]);

    let mixedCount = 0;
    const mixedLogs: RecordedLog[] = [];
    const recovered = await generateTestResponses({
      maxRetries: 2,
      logger: createRecordingLogger(mixedLogs),
      fetch() {
        mixedCount += 1;
        if (mixedCount === 1) return responsesSse([rateLimitEvent()], { "retry-after": "0" });
        if (mixedCount === 2) {
          return new Response("temporarily unavailable", {
            status: 503,
            headers: { "retry-after": "0" },
          });
        }
        return responsesSse(completedTextEvents("recovered"));
      },
    });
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
  });

  test("retries pre-output stream inactivity timeouts and fails timed out streams after output starts", async () => {
    let preOutputAttempts = 0;
    const preOutputLogs: RecordedLog[] = [];
    const recovered = await generateTestResponses({
      maxRetries: 1,
      timeoutMs: 40,
      logger: createRecordingLogger(preOutputLogs),
      fetch() {
        preOutputAttempts += 1;
        if (preOutputAttempts === 1) {
          return new Response(new ReadableStream({ start() {} }), {
            headers: { "content-type": "text/event-stream", "retry-after": "0" },
          });
        }
        return responsesSse(completedTextEvents("after-timeout"));
      },
    });
    expect(preOutputAttempts).toBe(2);
    expect(recovered.content).toEqual([
      { type: "text", text: "after-timeout", providerState: expect.anything() },
    ]);
    expect(preOutputLogs.map((record) => record.event)).toEqual([
      "provider.request_started",
      "provider.stream_recovery_started",
      "provider.stream_recovery_ended",
      "provider.request_completed",
    ]);
    expect(preOutputLogs[1]?.metadata).toMatchObject({
      phase: "response_stream",
      outcome: "retrying",
      attempt: 1,
      errorCode: "PROVIDER_INACTIVITY_TIMEOUT",
    });

    const encoder = new TextEncoder();
    let postOutputAttempts = 0;
    const postOutputLogs: RecordedLog[] = [];
    await expect(
      generateTestResponses({
        maxRetries: 2,
        timeoutMs: 40,
        logger: createRecordingLogger(postOutputLogs),
        fetch() {
          postOutputAttempts += 1;
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify(assistantMessageItem())}\n\ndata: ${JSON.stringify({
                      type: "response.output_text.delta",
                      output_index: 0,
                      delta: "partial",
                    })}\n\n`,
                  ),
                );
              },
            }),
            { headers: { "content-type": "text/event-stream", "retry-after": "0" } },
          );
        },
      }),
    ).rejects.toThrow("Responses request timed out.");
    expect(postOutputAttempts).toBe(1);
    expect(postOutputLogs.at(-1)?.metadata).toMatchObject({
      phase: "response_stream",
      outcome: "timed_out",
      errorCode: "PROVIDER_INACTIVITY_TIMEOUT",
    });
  });

  test("continues exponential backoff across stream recovery into subsequent HTTP retries", async () => {
    let requestCount = 0;
    const controller = new AbortController();
    const retryEvents: Array<{ attempt: number; delayMs: number }> = [];

    for await (const event of streamTestResponses({
      maxRetries: 2,
      signal: controller.signal,
      fetch() {
        requestCount += 1;
        if (requestCount === 1) {
          return responsesSse([rateLimitEvent()], { "retry-after": "0" });
        }
        return new Response("temporarily unavailable", { status: 503 });
      },
    })) {
      if (event.type === "retry_start") {
        retryEvents.push({ attempt: event.retry.attempt, delayMs: event.retry.delayMs });
        if (event.retry.attempt === 2) {
          controller.abort(new DOMException("Cancelled", "AbortError"));
        }
      }
    }

    expect(retryEvents).toEqual([
      { attempt: 1, delayMs: 0 },
      { attempt: 2, delayMs: 2_000 },
    ]);
  });
});
