import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createKanaAgent,
  createWakeScheduler,
  DEFAULT_KANA_CONFIG,
  getKanaConfigPaths,
  type KanaConfig,
} from "@/kana";
import { loadKanaInstructionSections } from "../../src/kana/prompt";
import { cleanupConfigTempDirs, createTempEnv } from "./config/config-fixture";

afterEach(cleanupConfigTempDirs);

describe("Kana Agent configuration", () => {
  test("wires memory policy into Agent tools", () => {
    const env = createTempEnv({ KANA_DEEPSEEK_KEY: "secret" });
    const enabled = createAgentFromConfig(CONFIG_WITH_TEST_KEY, env);
    const disabled = createAgentFromConfig(
      {
        ...CONFIG_WITH_TEST_KEY,
        memory: {
          ...CONFIG_WITH_TEST_KEY.memory,
          enabled: false,
        },
      },
      env,
    );

    expect(enabled.state.tools.map((tool) => tool.name)).toContain("remember");
    expect(disabled.state.tools.map((tool) => tool.name)).not.toContain("remember");
  });

  test("uses the configured Agent runtime limits", () => {
    const env = createTempEnv({ KANA_DEEPSEEK_KEY: "secret" });
    const agent = createAgentFromConfig(
      {
        ...CONFIG_WITH_TEST_KEY,
        agent: {
          ...CONFIG_WITH_TEST_KEY.agent,
          toolDeadlineMs: 120_000,
          model: {
            ...CONFIG_WITH_TEST_KEY.agent.model,
            contextLimit: 200_000,
          },
        },
      },
      env,
    );

    expect(agent.settings.toolDeadlineMs).toBe(120_000);
    expect(agent.state.contextLimit).toBe(200_000);
  });

  test("passes configured prompt inputs to Agent construction", () => {
    const env = createTempEnv({ KANA_DEEPSEEK_KEY: "secret" });
    const paths = getKanaConfigPaths(env);
    writeFileSync(paths.agentsPath, "Custom system prompt.\n");

    const agent = createAgentFromConfig(CONFIG_WITH_TEST_KEY, env);

    expect(agent.state.system).toContain("Custom system prompt.");
  });

  test("fails agent creation when the configured API key is missing", () => {
    expect(() => createAgentFromConfig(CONFIG_WITH_TEST_KEY, createTempEnv())).toThrow(
      "Missing KANA_DEEPSEEK_KEY",
    );
  });

  test("routes model cache affinity with cacheAffinityId while binding wakes to sessionId", async () => {
    const env = createTempEnv();
    const { providersDirectory } = getKanaConfigPaths(env);
    mkdirSync(providersDirectory, { recursive: true });
    writeFileSync(
      path.join(providersDirectory, "responses.toml"),
      [
        'base_url = "https://example.invalid/v1"',
        "",
        "[[models]]",
        'name = "gpt-test"',
        'protocol = "responses"',
        "context_window = 32000",
        "max_output_tokens = 4000",
        "",
      ].join("\n"),
    );
    const wakeScheduler = createWakeScheduler();
    const agent = createKanaAgent(
      {
        ...DEFAULT_KANA_CONFIG.agent,
        model: { provider: "custom:responses", name: "gpt-test" },
      },
      { providers: DEFAULT_KANA_CONFIG.provider },
      {
        env,
        sessionId: "fork-session-id",
        cacheAffinityId: "root-session-id",
        wakeScheduler,
      },
    );

    const scheduleTool = agent.state.tools.find((tool) => tool.name === "schedule_wake");
    expect(scheduleTool).toBeDefined();
    await scheduleTool?.execute(
      { afterMinutes: 10, message: "ping" },
      { toolCallId: "wake-1", update() {} },
    );
    expect(wakeScheduler.list("fork-session-id")).toHaveLength(1);
    expect(wakeScheduler.list("root-session-id")).toHaveLength(0);
    wakeScheduler.dispose();

    const originalFetch = globalThis.fetch;
    let capturedHeaders: Headers | undefined;
    let capturedBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input, init) => {
      capturedHeaders = new Headers(init?.headers);
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        [
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":1,"total_tokens":11}}}\n\n',
        ].join(""),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;

    try {
      await agent.prompt("hi");
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(capturedBody?.prompt_cache_key).toBe("root-session-id");
    expect(capturedHeaders?.get("session_id")).toBe("root-session-id");
    expect(capturedHeaders?.get("x-session-id")).toBe("root-session-id");
  });
});

const CONFIG_WITH_TEST_KEY: KanaConfig = {
  ...DEFAULT_KANA_CONFIG,
  provider: {
    ...DEFAULT_KANA_CONFIG.provider,
    deepseek: {
      ...DEFAULT_KANA_CONFIG.provider.deepseek,
      apiKeyEnv: "KANA_DEEPSEEK_KEY",
    },
  },
};

function createAgentFromConfig(config: KanaConfig, env: NodeJS.ProcessEnv) {
  return createKanaAgent(
    config.agent,
    { providers: config.provider },
    {
      env,
      memoryEnabled: config.memory.enabled,
      instructionSections: loadKanaInstructionSections({ env }),
    },
  );
}
