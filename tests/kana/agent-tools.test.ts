import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BackgroundJobManager } from "@/jobs";
import {
  createKanaAgent,
  createWakeScheduler,
  DEFAULT_KANA_CONFIG,
  KANA_BUILT_IN_TOOL_NAMES,
  type KanaGoalSnapshot,
} from "@/kana";
import { createRegisteredMcpTool, type McpToolRegistry } from "@/mcp";
import { KanaSubagentManager, type KanaSubagentProfile } from "../../src/kana/subagents";
import { KanaUserTaskManager } from "../../src/kana/user-tasks";

const tempDirs: string[] = [];

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("Kana Agent tools", () => {
  test("creates all available built-ins including the MCP gateways", () => {
    const wakeScheduler = createWakeScheduler();
    const backgroundJobManager = new BackgroundJobManager();
    const backgroundJobs = backgroundJobManager.bind(
      backgroundJobManager.createOwner("session-1"),
      { maxConcurrent: 4 },
    );
    const subagentManager = new KanaSubagentManager();
    const subagents = subagentManager.bind(
      subagentManager.createOwner({
        sessionId: "session-1",
        cwd: process.cwd(),
        persistent: false,
      }),
      { maxLive: 4 },
    );

    try {
      const goal = createGoal("active");
      const agent = withKanaAgentEnvironment(() =>
        createAgentForTest(modelTestConfig(), {
          resolveMcp: () => createMcpRegistry(),
          backgroundJobs,
          wakeScheduler,
          sessionId: "session-1",
          subagents,
          subagentProfiles: [subagentProfile()],
          runSubagent: async () => ({ status: "completed", output: "", messages: [] }),
          resolveGoal: () => goal,
          updateGoal: (change) => ({ ...goal, status: change.status }),
          userTasks: new KanaUserTaskManager(),
        }),
      );

      expect(agent.state.tools.map((tool) => tool.name)).toEqual([...KANA_BUILT_IN_TOOL_NAMES]);
      for (const tool of agent.state.tools) {
        if (tool.name !== "mcp_call") expect(tool.outputSchema).toBeDefined();
      }
    } finally {
      wakeScheduler.dispose();
    }
  });

  test("enables view_image only when the active model and configuration support images", () => {
    const enabled = withKanaAgentEnvironment(() => createAgentForTest(modelTestConfig()));
    const disabledByConfig = withKanaAgentEnvironment(() =>
      createAgentForTest(modelTestConfig({ imageInput: false })),
    );
    const unsupportedModel = withKanaAgentEnvironment(() =>
      createAgentForTest(modelTestConfig({ model: "deepseek-v4-pro" })),
    );

    expect(enabled.state.tools.some((tool) => tool.name === "view_image")).toBe(true);
    expect(disabledByConfig.state.tools.some((tool) => tool.name === "view_image")).toBe(false);
    expect(unsupportedModel.state.tools.some((tool) => tool.name === "view_image")).toBe(false);
  });

  test("shares the configured foreground shell ceiling with subagents", () => {
    const config = testConfig();
    config.agent = { ...config.agent, toolDeadlineMs: 120_000, shellMaxTimeoutMs: 3_600_000 };
    const parent = withKanaAgentEnvironment(() => createAgentForTest(config));
    const child = withKanaAgentEnvironment(() =>
      createAgentForTest(config, { subagentProfile: { ...subagentProfile(), tools: ["shell"] } }),
    );

    for (const agent of [parent, child]) {
      expect(agent.state.tools.find((tool) => tool.name === "shell")).toMatchObject({
        parameters: { properties: { timeoutMs: { maximum: 3_600_000 } } },
        execution: { deadlineMs: 3_602_000 },
      });
    }
  });

  test.each(["mixed", "only"] as const)(
    "applies %s mode within configured and role-card tool limits",
    (codemode) => {
      const config = testConfig();
      config.agent = {
        ...config.agent,
        codemode,
        runCodeDeadlineMs: 1_800_000,
        tools: ["read", "shell"],
      };
      const parent = withKanaAgentEnvironment(() => createAgentForTest(config));
      const child = withKanaAgentEnvironment(() =>
        createAgentForTest(config, { subagentProfile: subagentProfile() }),
      );

      expect(parent.state.tools.map((tool) => tool.name)).toEqual(
        codemode === "mixed" ? ["read", "shell", "run_code"] : ["run_code"],
      );
      expect(child.state.tools.map((tool) => tool.name)).toEqual(
        codemode === "mixed" ? ["read", "run_code"] : ["run_code"],
      );
      for (const agent of [parent, child]) {
        expect(agent.state.tools.find((tool) => tool.name === "run_code")?.execution).toMatchObject(
          {
            deadlineMs: 1_800_000,
          },
        );
      }
      const description = child.state.tools.find((tool) => tool.name === "run_code")!.description;
      expect(description).toContain("read");
      expect(description).not.toContain("shell:");
      expect(description).not.toContain("shell(args:");
    },
  );

  test("offers user-task delegation only with a task manager and tool selection", () => {
    const tasks = new KanaUserTaskManager();
    const config = testConfig();
    const withoutManager = withKanaAgentEnvironment(() => createAgentForTest(config));
    const enabled = withKanaAgentEnvironment(() =>
      createAgentForTest(config, { userTasks: tasks }),
    );
    const disabledByConfig = withKanaAgentEnvironment(() =>
      createAgentForTest(
        {
          ...config,
          agent: { ...config.agent, tools: ["read"] },
        },
        { userTasks: tasks },
      ),
    );

    expect(withoutManager.state.tools.some((tool) => tool.name === "delegate_user_task")).toBe(
      false,
    );
    expect(enabled.state.tools.some((tool) => tool.name === "delegate_user_task")).toBe(true);
    expect(disabledByConfig.state.tools.map((tool) => tool.name)).toEqual(["read"]);
  });

  test("keeps spawn_subagent description static and exposes profile tools via runtime context", async () => {
    const config = testConfig();
    const subagentManager = new KanaSubagentManager();
    const subagents = subagentManager.bind(
      subagentManager.createOwner({
        sessionId: "session-1",
        cwd: process.cwd(),
        persistent: false,
      }),
      { maxLive: 4 },
    );
    const profile: KanaSubagentProfile = {
      ...subagentProfile(),
      tools: ["read", "view_image", "shell", "mcp_call"],
    };
    const agent = withKanaAgentEnvironment(() =>
      createKanaAgent(
        {
          ...config.agent,
          tools: [
            "read",
            "spawn_subagent",
            "wait_subagent",
            "continue_subagent",
            "cancel_subagent",
            "mcp_call",
          ],
        },
        { providers: config.provider },
        {
          memoryEnabled: config.memory.enabled,
          resolveMcp: () => createMcpRegistry(),
          subagents,
          subagentProfiles: [profile],
          runSubagent: async () => ({ status: "completed", output: "", messages: [] }),
        },
      ),
    );

    const spawn = agent.state.tools.find((tool) => tool.name === "spawn_subagent");
    expect(spawn?.description).toContain("Choose only a profile listed in runtime context.");
    expect(spawn?.description).not.toContain("explorer");
    expect(agent.state.tools.map((tool) => tool.name)).toContain("continue_subagent");
  });

  test("keeps subagent tools statically registered even when no profile is configured", () => {
    const config = testConfig();
    const subagentManager = new KanaSubagentManager();
    const subagents = subagentManager.bind(
      subagentManager.createOwner({
        sessionId: "session-1",
        cwd: process.cwd(),
        persistent: false,
      }),
      { maxLive: 4 },
    );
    const agent = withKanaAgentEnvironment(() =>
      createKanaAgent(
        {
          ...config.agent,
          tools: [
            "read",
            "spawn_subagent",
            "wait_subagent",
            "continue_subagent",
            "cancel_subagent",
          ],
        },
        { providers: config.provider },
        {
          subagents,
          subagentProfiles: [],
          runSubagent: async () => ({ status: "completed", output: "", messages: [] }),
        },
      ),
    );

    expect(agent.state.tools.map((tool) => tool.name)).toEqual([
      "read",
      "spawn_subagent",
      "wait_subagent",
      "continue_subagent",
      "cancel_subagent",
    ]);
    const spawn = agent.state.tools.find((tool) => tool.name === "spawn_subagent")!;
    expect(() =>
      spawn.execute({ profile: "explorer", task: "Inspect" }, { toolCallId: "c1", update() {} }),
    ).toThrow("No subagent profiles are configured.");
  });

  test("filters MCP gateways with built-ins while keeping active update_goal available", async () => {
    const goal = createGoal("active");
    const config = testConfig();
    const wakeScheduler = createWakeScheduler();
    const backgroundJobManager = new BackgroundJobManager();
    const backgroundJobs = backgroundJobManager.bind(
      backgroundJobManager.createOwner("session-1"),
      { maxConcurrent: 4 },
    );
    try {
      const agent = withKanaAgentEnvironment(() =>
        createKanaAgent(
          {
            ...config.agent,
            tools: ["read"],
          },
          { providers: config.provider },
          {
            resolveMcp: () => createMcpRegistry(),
            backgroundJobs,
            wakeScheduler,
            sessionId: "session-1",
            resolveGoal: () => goal,
            updateGoal: (change) => ({ ...goal, status: change.status }),
          },
        ),
      );

      expect(agent.state.tools.map((tool) => tool.name)).toEqual(["read", "update_goal"]);
    } finally {
      wakeScheduler.dispose();
      await backgroundJobManager.close();
    }
  });

  test("keeps update_goal statically registered across active and inactive goals", () => {
    const activeGoal = createGoal("active");
    const completedGoal = createGoal("completed");
    const active = withKanaAgentEnvironment(() =>
      createAgentForTest(testConfig(), {
        resolveGoal: () => activeGoal,
        updateGoal: (change) => ({ ...activeGoal, status: change.status }),
      }),
    );
    const completed = withKanaAgentEnvironment(() =>
      createAgentForTest(testConfig(), {
        resolveGoal: () => completedGoal,
        updateGoal: () => {
          throw new Error("There is no active goal to update.");
        },
      }),
    );

    expect(active.state.tools.map((tool) => tool.name)).toContain("update_goal");
    expect(completed.state.tools.map((tool) => tool.name)).toContain("update_goal");
    const completedTool = completed.state.tools.find((tool) => tool.name === "update_goal")!;
    expect(() =>
      completedTool.execute({ status: "completed" }, { toolCallId: "g1", update() {} }),
    ).toThrow("There is no active goal to update.");
  });

  test("keeps MCP gateways statically registered when MCP capability and tool selection allow them", () => {
    for (const hasResolver of [true, false]) {
      for (const tools of [
        [],
        ["read"],
        ["read", "mcp_list_tools", "mcp_get_tool", "mcp_call"],
      ] as const) {
        const config = testConfig();
        const agent = withKanaAgentEnvironment(() =>
          createAgentForTest(
            {
              ...config,
              agent: { ...config.agent, tools: [...tools] },
            },
            hasResolver ? { resolveMcp: () => undefined } : {},
          ),
        );
        expect(agent.state.tools.map((tool) => tool.name)).toEqual(
          tools.filter((name) => hasResolver || !name.startsWith("mcp_")),
        );
      }
    }
  });

  test("keeps only core session tools and scheduled wakes in clean mode", () => {
    const wakeScheduler = createWakeScheduler();

    try {
      const agent = withKanaAgentEnvironment(() =>
        createAgentForTest(testConfig(), {
          memoryEnabled: false,
          wakeScheduler,
          sessionId: "session-1",
        }),
      );

      expect(agent.state.tools.map((tool) => tool.name)).toEqual([
        "list",
        "glob",
        "grep",
        "read",
        "view_image",
        "write",
        "edit",
        "shell",
        "todo_write",
        "schedule_wake",
        "list_wakes",
        "cancel_wake",
      ]);
      expect(agent.state.tools.some((tool) => tool.name === "job_start")).toBe(false);
    } finally {
      wakeScheduler.dispose();
    }
  });

  test("enables shell timeout auto-backgrounding only when Job inspection and kill tools are enabled", async () => {
    const manager = new BackgroundJobManager();
    const backgroundJobs = manager.bind(manager.createOwner("session-1"), { maxConcurrent: 2 });
    const context = { toolCallId: "shell-1", update: () => {} };
    try {
      const enabledAgent = withKanaAgentEnvironment(() =>
        createAgentForTest(
          {
            ...testConfig(),
            agent: { ...testConfig().agent, tools: ["shell", "job_output", "job_kill"] },
          },
          { backgroundJobs },
        ),
      );
      const enabledShell = enabledAgent.state.tools.find((tool) => tool.name === "shell");
      const enabledOutcome = await enabledShell?.execute(
        { command: "sleep 30", timeoutMs: 40 },
        context,
      );
      expect(enabledOutcome).toMatchObject({
        isError: false,
        result: { timedOut: false, backgroundJobId: expect.stringMatching(/^job_/) },
      });

      const withoutKillAgent = withKanaAgentEnvironment(() =>
        createAgentForTest(
          {
            ...testConfig(),
            agent: { ...testConfig().agent, tools: ["shell", "job_output"] },
          },
          { backgroundJobs },
        ),
      );
      const withoutKillShell = withoutKillAgent.state.tools.find((tool) => tool.name === "shell");
      const withoutKillOutcome = await withoutKillShell?.execute(
        { command: "sleep 30", timeoutMs: 40 },
        context,
      );
      expect(withoutKillOutcome).toMatchObject({
        isError: true,
        result: { exitCode: null, timedOut: true },
      });

      const childAgent = withKanaAgentEnvironment(() =>
        createAgentForTest(testConfig(), {
          backgroundJobs,
          subagentProfile: { ...subagentProfile(), tools: ["shell"] },
        }),
      );
      const childShell = childAgent.state.tools.find((tool) => tool.name === "shell");
      const childOutcome = await childShell?.execute(
        { command: "sleep 30", timeoutMs: 40 },
        context,
      );
      expect(childOutcome).toMatchObject({
        isError: true,
        result: { exitCode: null, timedOut: true },
      });
    } finally {
      await manager.close();
    }
  });

  test("restricts a child to its role-card tools and excludes orchestration tools", () => {
    const profile: KanaSubagentProfile = {
      ...subagentProfile(),
      instructions: "Inspect only and report evidence.",
      tools: [
        "read",
        "job_start",
        "todo_write",
        "remember",
        "schedule_wake",
        "list_wakes",
        "cancel_wake",
        "spawn_subagent",
        "mcp_list_tools",
        "mcp_call",
      ],
    };
    const agent = withKanaAgentEnvironment(() =>
      createAgentForTest(testConfig(), {
        subagentProfile: profile,
        resolveMcp: () => createMcpRegistry(),
      }),
    );

    expect(agent.state.tools.map((tool) => tool.name)).toEqual([
      "read",
      "mcp_list_tools",
      "mcp_call",
    ]);
    expect(agent.state.system).toContain("Inspect only and report evidence.");
    const noMcpChild = withKanaAgentEnvironment(() =>
      createAgentForTest(testConfig(), {
        subagentProfile: { ...profile, tools: ["read"] },
        resolveMcp: () => createMcpRegistry(),
      }),
    );
    expect(noMcpChild.state.system).toBe("Inspect only and report evidence.");
    const config = testConfig();
    const restricted = withKanaAgentEnvironment(() =>
      createAgentForTest(
        {
          ...config,
          agent: { ...config.agent, tools: ["read", "mcp_list_tools"] },
        },
        { subagentProfile: profile, resolveMcp: () => createMcpRegistry() },
      ),
    );
    expect(restricted.state.tools.map((tool) => tool.name)).toEqual(["read", "mcp_list_tools"]);
  });
});

function createMcpRegistry(): McpToolRegistry {
  const tools = ["read", "mcp_call"].map((name) =>
    createRegisteredMcpTool({
      serverId: "fixture",
      tool: { name, inputSchema: { type: "object" } },
      caller: {
        async callTool() {
          return { content: [] };
        },
      },
    }),
  );
  return {
    catalog: [{ name: "fixture", description: "Fixture MCP." }],
    listTools: (serverId) => tools.filter((tool) => tool.source.serverId === serverId),
    getTool: (serverId, name) =>
      tools.find((tool) => tool.source.serverId === serverId && tool.name === name),
  };
}

function createGoal(status: KanaGoalSnapshot["status"]): KanaGoalSnapshot {
  return {
    id: "goal-1",
    objective: "Finish the feature",
    status,
    admittedRounds: 1,
    maxRounds: 8,
    startedAt: new Date("2026-08-24T00:00:00.000Z"),
  };
}

function subagentProfile(): KanaSubagentProfile {
  return {
    name: "explorer",
    description: "Explore the repository",
    instructions: "Inspect only.",
    tools: ["read"],
    digest: "profile-digest",
  };
}

function testConfig() {
  return {
    ...DEFAULT_KANA_CONFIG,
    provider: {
      ...DEFAULT_KANA_CONFIG.provider,
      deepseek: {
        ...DEFAULT_KANA_CONFIG.provider.deepseek,
        apiKeyEnv: "KANA_TEST_DEEPSEEK_KEY",
      },
    },
  };
}

function modelTestConfig(
  overrides: { imageInput?: boolean; model?: "deepseek-flash" | "deepseek-v4-pro" } = {},
) {
  const config = testConfig();
  return {
    ...config,
    agent: {
      ...config.agent,
      imageInput: overrides.imageInput ?? config.agent.imageInput,
      model: {
        ...config.agent.model,
        name: overrides.model ?? "deepseek-flash",
      },
    },
  };
}

function createAgentForTest(
  config: ReturnType<typeof testConfig>,
  options: Parameters<typeof createKanaAgent>[2] = {},
) {
  return createKanaAgent(
    config.agent,
    { providers: config.provider },
    { memoryEnabled: config.memory.enabled, ...options },
  );
}

function withKanaAgentEnvironment<T>(run: () => T): T {
  const home = mkdtempSync(path.join(tmpdir(), "kana-agent-tools-"));
  tempDirs.push(home);
  const previousHome = process.env.KANA_HOME;
  const previousKey = process.env.KANA_TEST_DEEPSEEK_KEY;
  process.env.KANA_HOME = home;
  process.env.KANA_TEST_DEEPSEEK_KEY = "secret";

  try {
    return run();
  } finally {
    restoreEnvironment("KANA_HOME", previousHome);
    restoreEnvironment("KANA_TEST_DEEPSEEK_KEY", previousKey);
  }
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}
