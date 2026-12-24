import { describe, expect, test } from "bun:test";

import {
  type SlashCommand,
  SlashCommandController,
} from "../../../src/tui/app/slash-command-controller";

describe("slash command controller", () => {
  test("routes validated commands to interaction actions", () => {
    const harness = createHarness();

    harness.handle("help");
    harness.handle("btw", "Side question");
    harness.handle("btw");
    harness.handle("fork", "Continue here");
    harness.handle("resume", "session-a");
    harness.handle("resume");
    harness.handle("mcp");
    harness.handle("mcp", "reload");
    harness.handle("approval");
    harness.handle("model");
    harness.handle("schedule");
    harness.handle("jobs");
    harness.handle("agents");
    harness.handle("goal", "Ship the feature");
    harness.handle("todo");
    harness.handle("tools");
    harness.handle("image", '"/tmp/image with spaces.png"');
    harness.handle("compact");

    expect(harness.events).toEqual([
      "help",
      "btw:Side question",
      "btw:",
      "fork:Continue here",
      "resume:session-a",
      "resume-picker",
      "mcp",
      "mcp-reload",
      "approval",
      "model",
      "schedule",
      "jobs",
      "agents",
      "goal:Ship the feature",
      "todo",
      "tools",
      'image:"/tmp/image with spaces.png"',
      "compact",
    ]);
  });

  test("reports usage errors without invoking the target action", () => {
    const harness = createHarness();

    harness.handle("help", "extra");
    harness.handle("fork");
    harness.handle("image");
    harness.handle("goal");
    harness.handle("mcp", "extra");
    harness.handle("approval", "never");
    harness.handle("usage", "global");
    harness.handle("todo", "extra");
    harness.handle("tools", "extra");

    expect(harness.events).toEqual([
      "error:Usage: /help",
      "error:Usage: /fork <prompt>",
      "error:Usage: /image <path>",
      "error:Usage: /goal <objective>",
      "error:Usage: /mcp [reload]",
      "error:Usage: /approval",
      "error:Usage: /usage",
      "error:Usage: /todo",
      "error:Usage: /tools",
    ]);
  });

  test("allows always-available commands while running", () => {
    const harness = createHarness(true);

    harness.handle("help");
    harness.handle("btw", "Side question");
    harness.handle("todo");
    harness.handle("tools");
    harness.handle("usage");
    harness.handle("image", '"/tmp/image with spaces.png"');
    harness.handle("schedule");
    harness.handle("jobs");
    harness.handle("agents");

    expect(harness.events).toEqual([
      "help",
      "btw:Side question",
      "todo",
      "tools",
      "usage",
      'image:"/tmp/image with spaces.png"',
      "schedule",
      "jobs",
      "agents",
    ]);
  });

  test("reports idle-only commands while running without invoking their actions", () => {
    const harness = createHarness(true);
    const commands: Array<[SlashCommand["name"], string?]> = [
      ["clear", "this transcript"],
      ["new"],
      ["fork", "Continue here"],
      ["resume", "session-a"],
      ["skills"],
      ["mcp"],
      ["mcp", "reload"],
      ["goal", "Ship the feature"],
      ["approval"],
      ["model"],
      ["memory"],
      ["compact"],
    ];

    for (const [name, arguments_] of commands) {
      harness.handle(name, arguments_);
    }

    expect(harness.events).toEqual(
      commands.map(([name]) => `error:/${name} is unavailable while Agent is running.`),
    );
  });

  test("preserves message fallbacks and permits quit while running", () => {
    const harness = createHarness(true);

    harness.handle("quit", "later");
    harness.handle("quit");

    expect(harness.events).toEqual(["submit:/quit later", "stop"]);
  });
});

function createHarness(running = false) {
  const events: string[] = [];
  const controller = new SlashCommandController({
    isRunning: () => running,
    stop: () => events.push("stop"),
    submitRaw: (raw) => events.push(`submit:${raw}`),
    showError: (error) => events.push(`error:${error.message}`),
    showHelp: () => events.push("help"),
    openBtw: (question) => events.push(`btw:${question}`),
    clear: () => events.push("clear"),
    startNewSession: () => events.push("new"),
    forkSession: (prompt) => events.push(`fork:${prompt}`),
    resumeSession: (sessionId) => events.push(`resume:${sessionId}`),
    openResumePicker: () => events.push("resume-picker"),
    openSkillManager: () => events.push("skills"),
    openMcpServerManager: () => events.push("mcp"),
    reloadMcpServers: () => events.push("mcp-reload"),
    openScheduledMessageManager: () => events.push("schedule"),
    openBackgroundJobManager: () => events.push("jobs"),
    openSubagentManager: () => events.push("agents"),
    startGoal: (objective) => events.push(`goal:${objective}`),
    openTodo: () => events.push("todo"),
    openToolHistory: () => events.push("tools"),
    attachImageFile: (path) => events.push(`image:${path}`),
    openApproval: () => events.push("approval"),
    openModel: () => {
      events.push("model");
      return true;
    },
    openMemory: () => events.push("memory"),
    compactContext: () => events.push("compact"),
    openUsage: () => events.push("usage"),
  });

  return {
    events,
    handle(name: SlashCommand["name"], arguments_ = "") {
      controller.handle({
        type: "command",
        name,
        arguments: arguments_,
        raw: `/${name}${arguments_ ? ` ${arguments_}` : ""}`,
      });
    },
  };
}
