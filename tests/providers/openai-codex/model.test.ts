import { describe, expect, test } from "bun:test";
import type { Logger } from "@/logging";
import { OpenAICodexModel } from "../../../src/providers/openai-codex/model";
import { createRecordingLogger, type RecordedLog } from "../../helpers/logging";
import { messageIdentityForTest } from "../../helpers/messages";
import { assistantMessageItem, completedTextEvents, responsesSse } from "../responses-sse";

describe("OpenAI Codex model", () => {
  test("does not retry a ChatGPT plan limit and preserves HTTP diagnostic details", async () => {
    let attempts = 0;
    const model = createModel(async () => {
      attempts += 1;
      return Response.json(
        {
          error: {
            code: "subscription_sharing_usage_limit_exceeded",
            message: "App limit reached",
            param: "model",
          },
        },
        { status: 429, headers: { "x-request-id": "request-limit" } },
      );
    }, 2);
    try {
      await model.generate(createInput());
      throw new Error("Expected a usage-limit failure");
    } catch (error) {
      expect(error).toMatchObject({
        status: 429,
        providerCode: "subscription_sharing_usage_limit_exceeded",
        providerParam: "model",
        requestId: "request-limit",
      });
      expect(String(error)).toContain("https://chatgpt.com/settings/usage");
    }
    expect(attempts).toBe(1);
  });

  test("reports a plan limit after streaming starts instead of accepting partial text", async () => {
    const model = createModel(async () =>
      responsesSse(
        [
          assistantMessageItem(),
          { type: "response.output_text.delta", output_index: 0, delta: "partial" },
          {
            type: "response.failed",
            response: {
              error: {
                code: "subscription_sharing_usage_limit_exceeded",
                message: "Try again later",
                param: "model",
              },
            },
          },
        ],
        { "x-request-id": "request-stream" },
      ),
    );
    await expect(model.generate(createInput())).rejects.toMatchObject({
      providerCode: "subscription_sharing_usage_limit_exceeded",
      providerParam: "model",
      requestId: "request-stream",
    });
  });

  test("retries temporary ChatGPT usage-check failures before output", async () => {
    let attempts = 0;
    const model = createModel(async () => {
      attempts += 1;
      return attempts === 1
        ? responsesSse(
            [
              {
                type: "response.failed",
                response: {
                  error: {
                    code: "subscription_sharing_usage_unavailable",
                    message: "Usage check failed",
                  },
                },
              },
            ],
            { "retry-after": "0" },
          )
        : responsesSse(completedTextEvents("hello"));
    }, 1);
    expect((await model.generate(createInput())).stopReason).toBe("stop");
    expect(attempts).toBe(2);
  });

  test("requires the public Responses terminal event", async () => {
    const model = createModel(async () =>
      responsesSse([{ type: "response.done", response: { status: "completed", output: [] } }]),
    );
    await expect(model.generate(createInput())).rejects.toThrow("terminal response event");
  });

  test("keeps session affinity across model turns and reconstructed models", async () => {
    const requests: Record<string, unknown>[] = [];
    const sessionId = "a45c7acb-90ce-4d49-9a9f-65b706e9f0f7";
    const config = {
      provider: "openai-codex" as const,
      model: "gpt-5.6-luna",
      sessionId,
      credentialProvider: {
        async getCredentials() {
          return { accessToken: "token" };
        },
        async refreshCredentials() {
          return undefined;
        },
      },
      fetch: (async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const headers = new Headers(init?.headers);
        expect(request.prompt_cache_key).toBe(sessionId);
        expect(headers.get("session_id")).toBe(sessionId);
        expect(headers.get("x-client-request-id")).toBe(sessionId);
        requests.push(request);
        return responsesSse(completedTextEvents("hello"));
      }) as typeof globalThis.fetch,
    };
    const model = new OpenAICodexModel(config);
    const input = createInput();
    const first = await model.generate(input);
    const nextInput = { ...input, messages: [...input.messages, first] };

    await model.generate(nextInput);
    await new OpenAICodexModel(config).generate(nextInput);

    expect(requests).toHaveLength(3);
    const firstInput = requests[0]?.input as unknown[];
    expect((requests[1]?.input as unknown[]).slice(0, firstInput.length)).toEqual(firstInput);
    expect(requests[2]).toEqual(requests[1]);
  });

  test("refreshes once after a 401 and streams the retried response", async () => {
    const authorizationHeaders: string[] = [];
    const accountHeaders: string[] = [];
    const responsesLiteHeaders: Array<string | null> = [];
    const requests: Record<string, unknown>[] = [];
    const logs: RecordedLog[] = [];
    let refreshCount = 0;
    const model = new OpenAICodexModel({
      provider: "openai-codex",
      model: "gpt-5.6-luna",
      sessionId: "a45c7acb-90ce-4d49-9a9f-65b706e9f0f7",
      credentialProvider: {
        async getCredentials() {
          return { accessToken: "expired-token", accountId: "account-id" };
        },
        async refreshCredentials() {
          refreshCount += 1;
          return { accessToken: "refreshed-token", accountId: "account-id" };
        },
      },
      reasoningEffort: "medium",
      reasoningSummary: "auto",
      maxRetries: 0,
      logger: createRecordingLogger(logs),
      fetch: (async (_input, init) => {
        expect(String(_input)).toBe("https://api.openai.com/v1/responses");
        const headers = new Headers(init?.headers);
        expect(headers.get("session_id")).toBe("a45c7acb-90ce-4d49-9a9f-65b706e9f0f7");
        expect(headers.get("x-client-request-id")).toBe("a45c7acb-90ce-4d49-9a9f-65b706e9f0f7");
        authorizationHeaders.push(headers.get("authorization") ?? "");
        accountHeaders.push(headers.get("chatgpt-account-id") ?? "");
        responsesLiteHeaders.push(headers.get("x-openai-internal-codex-responses-lite"));
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (authorizationHeaders.length === 1) {
          return new Response("", { status: 401 });
        }
        return responsesSse(completedTextEvents("hello"));
      }) as typeof globalThis.fetch,
    });

    const message = await model.generate({
      messages: [{ ...messageIdentityForTest("user"), role: "user", content: "hi" }],
      tools: [],
      parallelToolCalls: true,
    });

    expect(refreshCount).toBe(1);
    expect(authorizationHeaders).toEqual(["Bearer expired-token", "Bearer refreshed-token"]);
    expect(accountHeaders).toEqual(["", ""]);
    expect(responsesLiteHeaders).toEqual([null, null]);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({
      model: "gpt-5.6-luna",
      stream: true,
      store: false,
      prompt_cache_key: "a45c7acb-90ce-4d49-9a9f-65b706e9f0f7",
      parallel_tool_calls: true,
    });
    expect(message).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "hello" }],
      usage: {
        promptTokens: 4,
        completionTokens: 2,
        totalTokens: 6,
      },
    });
    expect(logs.map((record) => record.event)).toEqual([
      "provider.request_started",
      "provider.authentication_refresh_started",
      "provider.authentication_refresh_ended",
      "provider.request_completed",
    ]);
    expect(logs[1]).toEqual({
      level: "info",
      event: "provider.authentication_refresh_started",
      metadata: {
        provider: "openai-codex",
        model: "gpt-5.6-luna",
        protocol: "responses",
        phase: "authentication",
        outcome: "started",
        trigger: "http_401",
        httpStatus: 401,
      },
    });
    expect(logs[2]?.metadata).toMatchObject({
      provider: "openai-codex",
      model: "gpt-5.6-luna",
      protocol: "responses",
      phase: "authentication",
      outcome: "refreshed",
    });
  });

  test("records the authentication refresh error", async () => {
    const logs: RecordedLog[] = [];
    const model = new OpenAICodexModel({
      provider: "openai-codex",
      model: "gpt-5.6-luna",
      credentialProvider: {
        async getCredentials() {
          return { accessToken: "expired-token", accountId: "account-id" };
        },
        async refreshCredentials() {
          throw new Error("refresh endpoint unavailable");
        },
      },
      maxRetries: 0,
      logger: createRecordingLogger(logs),
      fetch: (async (_input, _init) =>
        new Response("", { status: 401 })) as typeof globalThis.fetch,
    });

    await expect(model.generate(createInput())).rejects.toThrow("refresh endpoint unavailable");

    expect(logs.map((record) => record.event)).toEqual([
      "provider.request_started",
      "provider.authentication_refresh_started",
      "provider.authentication_refresh_ended",
      "provider.request_failed",
    ]);
    expect(logs[2]).toEqual({
      level: "warn",
      event: "provider.authentication_refresh_ended",
      metadata: {
        provider: "openai-codex",
        model: "gpt-5.6-luna",
        protocol: "responses",
        phase: "authentication",
        outcome: "failed",
        errorCode: "PROVIDER_AUTHENTICATION_ERROR",
        error: expect.objectContaining({ message: "refresh endpoint unavailable" }),
      },
    });
    expect(logs.at(-1)?.metadata?.error).toMatchObject({ message: "refresh endpoint unavailable" });
  });
});

function createModel(
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  maxRetries = 1,
  logger?: Logger,
): OpenAICodexModel {
  return new OpenAICodexModel({
    provider: "openai-codex",
    model: "gpt-5.6-luna",
    credentialProvider: {
      async getCredentials() {
        return { accessToken: "token", accountId: "account-id" };
      },
      async refreshCredentials() {
        return undefined;
      },
    },
    maxRetries,
    logger,
    fetch: fetch as typeof globalThis.fetch,
  });
}

function createInput() {
  return {
    messages: [{ ...messageIdentityForTest("user"), role: "user" as const, content: "hi" }],
    tools: [],
    parallelToolCalls: false,
  };
}
