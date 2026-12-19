import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_KANA_CONFIG,
  getKanaConfigPaths,
  getKanaModelManagement,
  type KanaConfig,
} from "@/kana";
import {
  getKanaCustomProviderModel,
  loadKanaCustomProviderSnapshot,
  parseKanaCustomProvider,
} from "../../src/kana/config/custom-provider";
import { createKanaModel, selectKanaProviderConfig } from "../../src/kana/model";
import { messageIdentityForTest } from "../helpers/messages";

const tempDirs: string[] = [];
const originalKanaHome = process.env.KANA_HOME;
const originalCustomKey = process.env.KANA_CUSTOM_TEST_KEY;

afterEach(() => {
  restoreEnv("KANA_HOME", originalKanaHome);
  restoreEnv("KANA_CUSTOM_TEST_KEY", originalCustomKey);
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("Kana Custom provider", () => {
  test("parses the minimal provider definition with safe defaults", () => {
    expect(
      parseKanaCustomProvider({
        base_url: "http://127.0.0.1:8080/v1/",
        models: [
          {
            name: "local-model",
            context_window: 32_768,
            max_output_tokens: 4_096,
          },
        ],
      }),
    ).toEqual({
      baseUrl: "http://127.0.0.1:8080/v1",
      apiKeyEnv: undefined,
      headers: {},
      timeoutMs: 60_000,
      maxRetries: 1,
      models: [
        {
          name: "local-model",
          protocol: "chat-completions",
          metadata: {
            contextWindow: 32_768,
            maxOutputTokens: 4_096,
            supportsParallelToolCalls: false,
            supportsHostedWebSearch: false,
            supportsImageInput: false,
          },
        },
      ],
    });
  });

  test("parses HTTP endpoints and model reasoning metadata", () => {
    const provider = parseKanaCustomProvider({
      base_url: "http://models.example.com/v1",
      api_key_env: "LOCAL_MODEL_KEY",
      headers: { "X-Gateway-Route": "primary" },
      timeout_ms: 300_000,
      max_retries: 0,
      models: [
        {
          name: "reasoning-model",
          context_window: 32_768,
          max_output_tokens: 8_192,
          supports_parallel_tool_calls: true,
          supports_image_input: true,
          assistant_replay_fields: ["reasoning", "reasoning_details"],
          reasoning_efforts: ["none", "low", "high"],
          default_reasoning_effort: "low",
          params: { temperature: 0.2, cache: { enabled: true } },
        },
      ],
    });
    const model = getKanaCustomProviderModel(provider, "reasoning-model");

    expect(provider).toMatchObject({
      baseUrl: "http://models.example.com/v1",
      apiKeyEnv: "LOCAL_MODEL_KEY",
      headers: { "X-Gateway-Route": "primary" },
      timeoutMs: 300_000,
      maxRetries: 0,
    });
    expect(model.params).toEqual({ temperature: 0.2, cache: { enabled: true } });
    expect(model.metadata).toMatchObject({
      contextWindow: 32_768,
      maxOutputTokens: 8_192,
      supportsParallelToolCalls: true,
      supportsImageInput: true,
      assistantReplayFields: ["reasoning", "reasoning_details"],
      reasoning: { efforts: ["none", "low", "high"], defaultEffort: "low" },
    });
  });

  test("rejects unsafe endpoints and inconsistent model definitions", () => {
    const validModel = {
      name: "local-model",
      context_window: 8_192,
      max_output_tokens: 4_096,
    };
    const cases: Array<{ config: Record<string, unknown>; message: string }> = [
      {
        config: { base_url: "ftp://example.com/v1", models: [validModel] },
        message: "base_url must use HTTP or HTTPS.",
      },
      {
        config: {
          base_url: "https://example.com/v1",
          api_key_env: "BAD-NAME",
          models: [validModel],
        },
        message: "api_key_env must be a valid environment variable name.",
      },
      {
        config: { base_url: "https://example.com/v1", models: [] },
        message: "custom provider.models must contain at least one [[models]] table.",
      },
      {
        config: {
          base_url: "https://example.com/v1",
          models: [{ ...validModel, max_output_tokens: 16_384 }],
        },
        message: "models[0].max_output_tokens cannot exceed context_window.",
      },
      {
        config: {
          base_url: "https://example.com/v1",
          models: [
            {
              ...validModel,
              reasoning_efforts: ["none", "high"],
              default_reasoning_effort: "medium",
            },
          ],
        },
        message: "models[0].default_reasoning_effort must be listed in reasoning_efforts.",
      },
      {
        config: {
          base_url: "https://example.com/v1",
          models: [{ ...validModel, reasoning_efforts: ["off"] }],
        },
        message: 'models[0].reasoning_efforts uses "none" rather than "off"',
      },
      {
        config: {
          base_url: "https://example.com/v1",
          models: [{ ...validModel, assistant_replay_fields: ["reasoning", "reasoning"] }],
        },
        message: "models[0].assistant_replay_fields must be a non-empty array of distinct strings.",
      },
      {
        config: {
          base_url: "https://example.com/v1",
          models: [{ ...validModel, assistant_replay_fields: ["content"] }],
        },
        message: 'models[0].assistant_replay_fields cannot include Kana-managed field "content".',
      },
      {
        config: {
          base_url: "https://example.com/v1",
          models: [{ ...validModel, protocol: "messages" }],
        },
        message: "models[0].protocol must be chat-completions or responses.",
      },
      {
        config: {
          base_url: "https://example.com/v1",
          models: [{ ...validModel, supports_hosted_web_search: true }],
        },
        message: 'models[0].supports_hosted_web_search requires protocol "responses".',
      },
      {
        config: {
          base_url: "https://example.com/v1",
          models: [
            { ...validModel, protocol: "responses", assistant_replay_fields: ["reasoning"] },
          ],
        },
        message: 'models[0].assistant_replay_fields requires protocol "chat-completions".',
      },
      {
        config: {
          base_url: "https://example.com/v1",
          models: [{ ...validModel, params: { temperature: 0.2, max_tokens: 1 } }],
        },
        message: 'models[0].params cannot set Kana-managed request field "max_tokens".',
      },
      {
        config: {
          base_url: "https://example.com/v1",
          models: [{ ...validModel, protocol: "responses", params: { reasoning: {} } }],
        },
        message: 'models[0].params cannot set Kana-managed request field "reasoning".',
      },
      {
        config: {
          base_url: "https://example.com/v1",
          headers: { "Content-Type": "text/plain" },
          models: [validModel],
        },
        message: "headers cannot override transport header Content-Type.",
      },
      {
        config: {
          base_url: "https://example.com/v1",
          api_key_env: "LOCAL_MODEL_KEY",
          headers: { Authorization: "Bearer inline" },
          models: [validModel],
        },
        message: "headers cannot set Authorization when api_key_env is configured.",
      },
      {
        config: {
          base_url: "https://example.com/v1",
          headers: { "Bad Header": "value" },
          models: [validModel],
        },
        message: "headers contains invalid HTTP header Bad Header.",
      },
    ];

    for (const { config, message } of cases) {
      expect(() => parseKanaCustomProvider(config)).toThrow(message);
    }
  });

  test("creates the static Custom model and sends configured reasoning", async () => {
    let authorization = "";
    let gatewayRoute = "";
    let requestBody: Record<string, unknown> = {};
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        authorization = request.headers.get("authorization") ?? "";
        gatewayRoute = request.headers.get("x-gateway-route") ?? "";
        requestBody = (await request.json()) as Record<string, unknown>;
        return new Response(
          [
            'data: {"choices":[{"index":0,"delta":{"content":"answer"}}]}',
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
            'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}',
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    try {
      const kanaHome = createTempDir();
      process.env.KANA_HOME = kanaHome;
      process.env.KANA_CUSTOM_TEST_KEY = "test-key";
      const paths = getKanaConfigPaths();
      mkdirSync(paths.providersDirectory, { recursive: true });
      writeFileSync(
        path.join(paths.providersDirectory, "custom.toml"),
        [
          `base_url = "http://127.0.0.1:${server.port}/v1"`,
          'api_key_env = "KANA_CUSTOM_TEST_KEY"',
          "max_retries = 0",
          "",
          "[headers]",
          '"X-Gateway-Route" = "primary"',
          "",
          "[[models]]",
          'name = "local-model"',
          "context_window = 32768",
          "max_output_tokens = 4096",
          'reasoning_efforts = ["none", "high"]',
          'default_reasoning_effort = "none"',
          "",
          "[models.params]",
          "temperature = 0.2",
          "",
        ].join("\n"),
      );
      const config: KanaConfig = {
        ...DEFAULT_KANA_CONFIG,
        agent: {
          ...DEFAULT_KANA_CONFIG.agent,
          model: { provider: "custom:custom", name: "local-model", reasoningEffort: "high" },
        },
      };
      const management = getKanaModelManagement(config);
      const model = createKanaModel(
        config.agent.model,
        selectKanaProviderConfig(config.provider, "custom:custom"),
      );

      expect(management.model["custom:custom"]).toMatchObject({
        name: "local-model",
        reasoningEffort: "high",
        available: [
          {
            name: "local-model",
            reasoning: { efforts: ["none", "high"], defaultEffort: "none" },
          },
        ],
      });
      const message = await model.generate({
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "hello" }],
        maxOutputTokens: 512,
      });

      expect(model.metadata).toMatchObject({
        provider: "custom:custom",
        model: "local-model",
        protocol: "chat-completions",
        contextWindow: 32_768,
        maxOutputTokens: 4_096,
      });
      expect(authorization).toBe("Bearer test-key");
      expect(gatewayRoute).toBe("primary");
      expect(requestBody).toMatchObject({
        model: "local-model",
        max_tokens: 512,
        reasoning_effort: "high",
        temperature: 0.2,
      });
      expect(message).toMatchObject({
        stopReason: "stop",
        content: [{ type: "text", text: "answer" }],
        usage: { promptTokens: 3, completionTokens: 1, totalTokens: 4 },
      });
    } finally {
      server.stop(true);
    }
  });

  test("uses the named provider's endpoint, credentials, and Responses model when another provider offers the same model", async () => {
    let requestPath = "";
    let authorization = "";
    let sessionHeader = "";
    let xSessionHeader = "";
    let requestBody: Record<string, unknown> = {};
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        requestPath = new URL(request.url).pathname;
        authorization = request.headers.get("authorization") ?? "";
        sessionHeader = request.headers.get("session_id") ?? "";
        xSessionHeader = request.headers.get("x-session-id") ?? "";
        requestBody = (await request.json()) as Record<string, unknown>;
        return new Response(
          [
            'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg-1","type":"message","role":"assistant","content":[]}}',
            'data: {"type":"response.output_text.delta","output_index":0,"item_id":"msg-1","delta":"answer"}',
            'data: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg-1","type":"message","role":"assistant","content":[{"type":"output_text","text":"answer"}]}}',
            'data: {"type":"response.completed","response":{"usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}',
            "",
          ].join("\n\n"),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    try {
      const env = { KANA_HOME: createTempDir(), KANA_NAMED_TEST_KEY: "vertex-key" };
      const paths = getKanaConfigPaths(env);
      mkdirSync(paths.providersDirectory, { recursive: true });
      writeFileSync(
        path.join(paths.providersDirectory, "custom.toml"),
        customProviderToml("responses-model"),
      );
      writeFileSync(
        path.join(paths.providersDirectory, "vertex.toml"),
        [
          `base_url = "http://127.0.0.1:${server.port}/v1"`,
          'api_key_env = "KANA_NAMED_TEST_KEY"',
          "max_retries = 0",
          "",
          "[[models]]",
          'name = "responses-model"',
          'protocol = "responses"',
          "context_window = 32768",
          "max_output_tokens = 4096",
          "supports_hosted_web_search = true",
          "",
          "[models.params]",
          'prompt_cache_key = "kana"',
          "",
        ].join("\n"),
      );
      const model = createKanaModel(
        { provider: "custom:vertex", name: "responses-model" },
        selectKanaProviderConfig(DEFAULT_KANA_CONFIG.provider, "custom:vertex"),
        { env, sessionId: "session-vertex-1" },
      );
      const message = await model.generate({
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "hello" }],
        webSearch: true,
      });

      expect(model.metadata).toMatchObject({
        provider: "custom:vertex",
        model: "responses-model",
        protocol: "responses",
        supportsHostedWebSearch: true,
      });
      expect(requestPath).toBe("/v1/responses");
      expect(authorization).toBe("Bearer vertex-key");
      expect(sessionHeader).toBe("session-vertex-1");
      expect(xSessionHeader).toBe("session-vertex-1");
      expect(requestBody).toMatchObject({
        model: "responses-model",
        prompt_cache_key: "kana",
        tools: [{ type: "web_search" }],
      });
      expect(message).toMatchObject({
        stopReason: "stop",
        content: [{ type: "text", text: "answer" }],
      });
    } finally {
      server.stop(true);
    }
  });

  test("uses one Custom provider snapshot for model management and creation", () => {
    const env = { KANA_HOME: createTempDir() };
    const paths = getKanaConfigPaths(env);
    mkdirSync(paths.providersDirectory, { recursive: true });
    writeFileSync(
      path.join(paths.providersDirectory, "custom.toml"),
      customProviderToml("startup-model"),
    );
    const snapshot = loadKanaCustomProviderSnapshot(env);
    writeFileSync(
      path.join(paths.providersDirectory, "custom.toml"),
      customProviderToml("later-model"),
    );
    const config: KanaConfig = {
      ...DEFAULT_KANA_CONFIG,
      agent: {
        ...DEFAULT_KANA_CONFIG.agent,
        model: { provider: "custom:custom", name: "startup-model" },
      },
    };

    const management = getKanaModelManagement(config, env, snapshot);
    const model = createKanaModel(
      config.agent.model,
      selectKanaProviderConfig(config.provider, "custom:custom"),
      { env, customProviderSnapshot: snapshot },
    );

    expect(management.model["custom:custom"]?.available.map((candidate) => candidate.name)).toEqual(
      ["startup-model"],
    );
    expect(model.metadata.model).toBe("startup-model");
  });
});

function customProviderToml(model: string): string {
  return [
    'base_url = "http://127.0.0.1:8080/v1"',
    "",
    "[[models]]",
    `name = "${model}"`,
    "context_window = 32768",
    "max_output_tokens = 4096",
    "",
  ].join("\n");
}

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "kana-custom-provider-"));
  tempDirs.push(dir);
  return dir;
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}
