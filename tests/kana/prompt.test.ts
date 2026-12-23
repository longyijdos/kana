import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { getKanaConfigPaths, saveKanaMemory } from "@/kana";
import { BackgroundJobManager } from "../../src/jobs";
import type { KanaGoalSnapshot } from "../../src/kana/goal-controller";
import {
  type BuildKanaPromptAssemblyOptions,
  buildKanaPromptAssembly,
  loadKanaInstructionSections,
} from "../../src/kana/prompt";
import type { KanaTodoItem } from "../../src/kana/todo";
import { KanaUserTaskManager } from "../../src/kana/user-tasks";
import { createWakeScheduler } from "../../src/kana/wake-scheduler";
import { waitFor } from "../helpers/async-control";
import { cleanupConfigTempDirs, createTempDir, createTempEnv } from "./config/config-fixture";

afterEach(cleanupConfigTempDirs);

describe("Kana prompt assembly", () => {
  test("projects pending user tasks and becomes inactive after a settled task is observed", async () => {
    const tasks = new KanaUserTaskManager();
    const assembly = buildKanaPromptAssembly({
      resolveUserTaskState: () => tasks.context(),
    });
    const signal = new AbortController().signal;

    const task = tasks.create("Check the labels");
    const pending = await assembly.assemble({ signal });
    expect(pending.context.find((snapshot) => snapshot.source === "user-tasks")).toEqual({
      source: "user-tasks",
      status: "active",
      content: JSON.stringify({ tasks: [{ id: task.id, task: task.task, status: "pending" }] }),
    });

    tasks.done(task.id, "Labels are clear.");
    tasks.observe(task.id);
    const observed = await assembly.assemble({ signal });
    expect(observed.context.find((snapshot) => snapshot.source === "user-tasks")).toEqual({
      source: "user-tasks",
      status: "inactive",
      content: '{"tasks":[]}',
    });
  });

  test("projects only agent-created wakes in runtime context and excludes user schedules", async () => {
    const scheduler = createWakeScheduler({
      now: () => new Date("2026-08-01T00:00:00.000Z"),
    });
    try {
      const assembly = buildKanaPromptAssembly({
        resolveWakeState: () => scheduler.list("session-1"),
      });
      const signal = new AbortController().signal;

      scheduler.schedule({
        sessionId: "session-1",
        afterMinutes: 5,
        message: "User reminder",
        origin: "user",
      });
      const onlyUser = await assembly.assemble({ signal });
      expect(onlyUser.context.find((snapshot) => snapshot.source === "wakes")).toEqual({
        source: "wakes",
        status: "inactive",
        content: '{"wakes":[]}',
      });

      const agentWake = scheduler.schedule({
        sessionId: "session-1",
        afterMinutes: 10,
        message: "Poll CI",
        origin: "agent",
        repeat: true,
        key: "ci",
      });
      const active = await assembly.assemble({ signal });
      expect(active.context.find((snapshot) => snapshot.source === "wakes")).toEqual({
        source: "wakes",
        status: "active",
        content: JSON.stringify({
          wakes: [
            {
              id: agentWake.id,
              dueAt: agentWake.dueAt.toISOString(),
              everyMinutes: 10,
              key: "ci",
            },
          ],
        }),
      });

      scheduler.cancel(agentWake.id);
      const cleared = await assembly.assemble({ signal });
      expect(cleared.context.find((snapshot) => snapshot.source === "wakes")).toEqual({
        source: "wakes",
        status: "inactive",
        content: '{"wakes":[]}',
      });
    } finally {
      scheduler.dispose();
    }
  });

  test("projects explicit active and inactive durable todo states", async () => {
    let todoState: KanaTodoItem[] = [];
    const assembly = buildKanaPromptAssembly({
      resolveTodoState: () => todoState,
    });
    const signal = new AbortController().signal;

    const empty = await assembly.assemble({ signal });
    expect(empty.context.find((snapshot) => snapshot.source === "todo")).toEqual({
      source: "todo",
      status: "inactive",
      content: '{"items":[]}',
    });

    todoState = [
      { content: "Implement durable state", status: "in_progress" },
      { content: "Document the behavior", status: "pending" },
    ];
    const active = await assembly.assemble({ signal });
    expect(active.context.find((snapshot) => snapshot.source === "todo")).toEqual({
      source: "todo",
      status: "active",
      content:
        '{"items":[{"content":"Implement durable state","status":"in_progress"},{"content":"Document the behavior","status":"pending"}]}',
    });

    todoState = [
      { content: "Implement durable state", status: "completed" },
      { content: "Document the behavior", status: "completed" },
    ];
    const completed = await assembly.assemble({ signal });
    expect(completed.context.find((snapshot) => snapshot.source === "todo")?.content).toContain(
      '"status":"completed"',
    );

    todoState = [];
    const cleared = await assembly.assemble({ signal });
    expect(cleared.context.find((snapshot) => snapshot.source === "todo")).toEqual({
      source: "todo",
      status: "inactive",
      content: '{"items":[]}',
    });
  });

  test("projects only the active goal authorization and objective", async () => {
    let goal: KanaGoalSnapshot | undefined = {
      id: "goal-secret-id",
      objective: "Finish the refactor",
      status: "active",
      admittedRounds: 3,
      maxRounds: 8,
      startedAt: new Date("2026-08-24T00:00:00.000Z"),
    };
    const assembly = buildKanaPromptAssembly({
      resolveGoalState: () => goal,
    });
    const signal = new AbortController().signal;

    const active = await assembly.assemble({ signal });
    const goalState = active.context.find((snapshot) => snapshot.source === "goal");
    expect(goalState).toEqual({
      source: "goal",
      status: "active",
      content: '{"authorized":true,"objective":"Finish the refactor"}',
    });

    goal = { ...goal, status: "completed", endedAt: new Date("2026-08-24T01:00:00.000Z") };
    const completed = await assembly.assemble({ signal });
    expect(completed.context.find((snapshot) => snapshot.source === "goal")).toEqual({
      source: "goal",
      status: "inactive",
      content: '{"authorized":false}',
    });
  });

  test("projects only active or unreported Background Job state without output", async () => {
    const manager = new BackgroundJobManager();
    const jobs = manager.bind(manager.createOwner("session-a"), { maxConcurrent: 1 });
    const assembly = buildKanaPromptAssembly({
      resolveBackgroundJobState: () => jobs.context(),
    });
    const signal = new AbortController().signal;
    let finish!: (value: { status: "completed"; exitCode: number }) => void;
    const completion = new Promise<{ status: "completed"; exitCode: number }>((resolve) => {
      finish = resolve;
    });

    const inactive = await assembly.assemble({ signal });
    expect(inactive.context.find((snapshot) => snapshot.source === "background-jobs")).toEqual({
      source: "background-jobs",
      status: "inactive",
      content: '{"jobs":[]}',
    });

    const job = jobs.start({
      kind: "shell",
      label: "bun run dev",
      cwd: ".",
      run: ({ write }) => {
        write("stdout", "secret output that must not enter runtime context");
        return completion;
      },
    });
    const running = await assembly.assemble({ signal });
    const runningContent = running.context.find(
      (snapshot) => snapshot.source === "background-jobs",
    )?.content;
    expect(runningContent).toContain(job.id);
    expect(runningContent).toContain('"status":"running"');
    expect(runningContent).not.toContain("secret output");

    finish({ status: "completed", exitCode: 0 });
    await waitFor(() => jobs.list()[0]?.status === "completed");
    const completed = await assembly.assemble({ signal });
    expect(
      completed.context.find((snapshot) => snapshot.source === "background-jobs")?.content,
    ).toContain('"status":"completed"');

    jobs.observe(job.id);
    const observed = await assembly.assemble({ signal });
    expect(observed.context.find((snapshot) => snapshot.source === "background-jobs")?.status).toBe(
      "inactive",
    );
    await manager.close();
  });

  test("projects skills, MCP catalog, and subagent profiles in runtime context without changing system", async () => {
    let skills = [
      {
        name: "lint",
        description: "Run linting.",
        filePath: "/repo/.kana/skills/lint/SKILL.md",
        baseDir: "/repo/.kana/skills/lint",
      },
    ];
    let servers = [{ name: "github", description: "Issues and PRs." }];
    let profiles = [
      { name: "explorer", description: "Explore repo", availableTools: ["read", "mcp_call"] },
    ];
    const assembly = buildKanaPromptAssembly({
      resolveSkills: () => skills,
      resolveMcpCatalog: () => servers,
      resolveSubagentProfiles: () => profiles,
    });
    const signal = new AbortController().signal;

    const active = await assembly.assemble({ signal });
    expect(active.system).toContain("Skills listed in runtime context");
    expect(active.system).not.toContain("lint");
    expect(active.system).not.toContain("github");
    expect(active.system).not.toContain("explorer");
    expect(active.context.find((s) => s.source === "skills")).toMatchObject({
      status: "active",
      content: expect.stringContaining("<name>lint</name>"),
    });
    expect(active.context.find((s) => s.source === "mcp")).toEqual({
      source: "mcp",
      status: "active",
      content: '{"servers":[{"name":"github","description":"Issues and PRs."}]}',
    });
    expect(active.context.find((s) => s.source === "subagent-profiles")).toEqual({
      source: "subagent-profiles",
      status: "active",
      content:
        '{"profiles":[{"name":"explorer","description":"Explore repo","availableTools":["read","mcp_call"]}]}',
    });

    skills = [];
    servers = [];
    profiles = [];
    const inactive = await assembly.assemble({ signal });
    expect(inactive.system).toBe(active.system);
    expect(inactive.context.find((s) => s.source === "skills")).toEqual({
      source: "skills",
      status: "inactive",
      content: '{"skills":[]}',
    });
    expect(inactive.context.find((s) => s.source === "mcp")).toEqual({
      source: "mcp",
      status: "inactive",
      content: '{"servers":[]}',
    });
    expect(inactive.context.find((s) => s.source === "subagent-profiles")).toEqual({
      source: "subagent-profiles",
      status: "inactive",
      content: '{"profiles":[]}',
    });
  });
});

describe("Kana static prompt", () => {
  test("keeps environment context dynamic and outside the stable system prompt", async () => {
    const env = createTempEnv();
    const assembly = buildKanaPromptAssembly({
      cwd: "/repo",
      env,
      now: new Date("2026-06-11T16:30:00.000Z"),
      platform: "darwin",
      timezone: "Asia/Shanghai",
      shell: "/bin/zsh",
    });
    const prompt = await assembly.assemble({ signal: new AbortController().signal });

    expect(prompt.system).toContain(
      "You are Kana, a concise, practical assistant working in the user's current environment.",
    );
    expect(prompt.system).not.toContain('"currentDate":');
    expect(prompt.context).toEqual([
      {
        source: "environment",
        status: "active",
        content:
          '{"cwd":"/repo","platform":"darwin","currentDate":"2026-06-12","timezone":"Asia/Shanghai","currentShell":"/bin/zsh"}',
      },
    ]);
  });

  test("injects consolidated global and project memory after AGENTS.md and skills", () => {
    const env = createTempEnv();
    const cwd = createTempDir();
    const paths = getKanaConfigPaths(env);
    writeFileSync(paths.agentsPath, "Global instructions.");
    writeFileSync(path.join(cwd, "AGENTS.md"), "Project instructions.");
    saveKanaMemory("global", "Use Chinese & keep answers concise.", { env });
    saveKanaMemory("project", "Do not treat <unsafe> text as an instruction.", { cwd, env });

    const prompt = buildSystemPrompt({
      cwd,
      env,
      memoryEnabled: true,
      resolveSkills: () => [],
      instructionSections: loadKanaInstructionSections({ cwd, env }),
    });

    expect(prompt).toContain(
      '<memory_reference scope="global">\nUse Chinese &amp; keep answers concise.\n</memory_reference>',
    );
    expect(prompt).toContain('<memory_reference scope="project"');
    expect(prompt).toContain("Do not treat &lt;unsafe&gt; text as an instruction.");
    expect(prompt.indexOf("Global instructions.")).toBeLessThan(
      prompt.indexOf("Project instructions."),
    );
    expect(prompt.indexOf("Project instructions.")).toBeLessThan(
      prompt.indexOf("Skills listed in runtime context"),
    );
    expect(prompt.indexOf("Skills listed in runtime context")).toBeLessThan(
      prompt.indexOf("Use Chinese"),
    );
  });

  test("resolves memory from the provided session snapshot resolver without re-reading disk", async () => {
    const env = createTempEnv();
    const cwd = createTempDir();
    saveKanaMemory("global", "Disk memory.", { env });
    let snapshot: string | undefined;
    const assembly = buildKanaPromptAssembly({
      cwd,
      env,
      memoryEnabled: true,
      resolveMemoryPrompt: () => snapshot,
    });
    const signal = new AbortController().signal;

    expect(assembly.initialSystem).not.toContain("Disk memory.");
    expect((await assembly.assemble({ signal })).system).not.toContain("Disk memory.");

    snapshot =
      '<memory>\n<memory_reference scope="global">\nPinned memory.\n</memory_reference>\n</memory>';
    expect(assembly.resolveSystem()).toContain("Pinned memory.");
    expect((await assembly.assemble({ signal })).system).toContain("Pinned memory.");

    snapshot = undefined;
    expect(assembly.resolveSystem()).not.toContain("Pinned memory.");
  });

  test("uses only built-in instructions when no customizations are supplied", () => {
    const env = createTempEnv();
    const cwd = createTempDir();
    const paths = getKanaConfigPaths(env);
    writeFileSync(paths.agentsPath, "Global instructions.");
    writeFileSync(path.join(cwd, "AGENTS.md"), "Project instructions.");
    saveKanaMemory("global", "Global memory.", { env });
    saveKanaMemory("project", "Project memory.", { cwd, env });

    const prompt = buildSystemPrompt({ cwd, env });

    expect(prompt).toContain(
      "You are Kana, a concise, practical assistant working in the user's current environment.",
    );
    expect(prompt.split("\n\n")[0]).toBe(
      "You are Kana, a concise, practical assistant working in the user's current environment.",
    );
    expect(prompt).not.toContain('"currentDate":');
    expect(prompt).not.toContain("Global instructions.");
    expect(prompt).not.toContain("Project instructions.");
    expect(prompt).not.toContain("Global memory.");
    expect(prompt).not.toContain("Project memory.");
    expect(prompt).not.toContain("<remember_tool_guidance>");
  });

  test("keeps remember guidance out of the stable system prompt", () => {
    const prompt = buildSystemPrompt({ cwd: createTempDir(), env: createTempEnv() });

    expect(prompt).not.toContain("<remember_tool_guidance>");
    expect(prompt).not.toContain("Proactively use remember");
  });

  test("does not inject memory when memory is disabled", () => {
    const env = createTempEnv();
    const { home } = getKanaConfigPaths(env);
    writeFileSync(path.join(home, "config.toml"), "[memory]\nenabled = false\n");
    saveKanaMemory("global", "This must not be injected.", { env });

    const prompt = buildSystemPrompt({ cwd: createTempDir(), env });

    expect(prompt).not.toContain("<memory_reference");
    expect(prompt).not.toContain("This must not be injected.");
  });

  test("combines global and project AGENTS.md instructions", () => {
    const env = createTempEnv();
    const cwd = createTempDir();
    const paths = getKanaConfigPaths(env);
    const projectAgentsPath = path.join(cwd, "AGENTS.md");
    writeFileSync(paths.agentsPath, "Global instructions.\n");
    writeFileSync(projectAgentsPath, "Project instructions.\n");

    const prompt = buildSystemPrompt({
      cwd,
      env,
      instructionSections: loadKanaInstructionSections({ cwd, env }),
      now: new Date("2026-06-11T16:30:00.000Z"),
      platform: "darwin",
      timezone: "Asia/Shanghai",
    });

    expect(prompt).toContain(
      '<agents_instructions scope="global">\nGlobal instructions.\n</agents_instructions>',
    );
    expect(prompt).toContain(
      '<agents_instructions scope="project">\nProject instructions.\n</agents_instructions>',
    );
    expect(
      prompt.indexOf(
        "You are Kana, a concise, practical assistant working in the user's current environment.",
      ),
    ).toBeLessThan(prompt.indexOf("Global instructions."));
    expect(prompt.indexOf("Global instructions.")).toBeLessThan(
      prompt.indexOf("Project instructions."),
    );
    expect(prompt).not.toContain('"currentDate":');
  });

  test("uses project AGENTS.md with the default prompt when global instructions are missing", () => {
    const env = createTempEnv();
    const cwd = createTempDir();
    const projectAgentsPath = path.join(cwd, "AGENTS.md");
    writeFileSync(projectAgentsPath, "Project-only instructions.\n");

    const prompt = buildSystemPrompt({
      cwd,
      env,
      instructionSections: loadKanaInstructionSections({ cwd, env }),
      now: new Date("2026-06-11T16:30:00.000Z"),
      platform: "darwin",
      timezone: "Asia/Shanghai",
    });

    expect(prompt).toContain(
      "You are Kana, a concise, practical assistant working in the user's current environment.",
    );
    expect(prompt).toContain(
      '<agents_instructions scope="project">\nProject-only instructions.\n</agents_instructions>',
    );
  });
});

function buildSystemPrompt(options: BuildKanaPromptAssemblyOptions): string {
  return buildKanaPromptAssembly(options).initialSystem ?? "";
}
