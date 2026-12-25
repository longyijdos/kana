import { describe, expect, test } from "bun:test";
import { AgentEventStream } from "../../../src/agent";
import { createWakeScheduler } from "../../../src/kana";
import { KanaTuiApp } from "../../../src/tui/app/app";
import { stripAnsi } from "../../../src/tui/render";
import type { Component } from "../../../src/tui/runtime";
import { waitFor } from "../../helpers/async-control";
import {
  createTuiAgentStub as createAgentStub,
  createTuiAppOptions as createOptions,
  createTerminalStub as createTerminal,
} from "./app-fixture";

describe("TUI MCP management", () => {
  test("applies one draft and rebuilds the Agent after reload", async () => {
    let reportProgress!: (status: string) => void;
    let resolveReload!: (result: { status: string; warnings: string[] }) => void;
    const reloadResult = new Promise<{ status: string; warnings: string[] }>((resolve) => {
      resolveReload = resolve;
    });
    const saved: string[][] = [];
    let toolsReady = false;
    const agentToolStates: boolean[] = [];
    const app = new KanaTuiApp(
      () => {
        agentToolStates.push(toolsReady);
        return createAgentStub() as never;
      },
      createTerminal(),
      {
        ...createOptions(),
        mcp: {
          management: {
            loadServers: () => [
              { id: "filesystem", type: "stdio", command: "npx", args: ["-y"], enabled: false },
            ],
            saveEnabledServerIds: (serverIds) => saved.push(serverIds),
            reload: (onProgress) => {
              reportProgress = onProgress;
              return reloadResult;
            },
          },
        },
      },
    );
    const internal = app as unknown as AppInternals;

    internal.handleCommand({ name: "mcp", arguments: "", raw: "/mcp" });
    internal.tui.getFocus()?.handleInput?.(" ");

    expect(saved).toEqual([]);
    expect(agentToolStates).toEqual([false]);

    internal.tui.getFocus()?.handleInput?.("\r");

    expect(saved).toEqual([["filesystem"]]);
    expect(internal.tui.getFocus()).toBeUndefined();
    expect(renderTranscript(internal.transcript)).toContain("Reloading MCP servers...");
    expect(stripAnsi(internal.editor.render(80).join("\n"))).toContain("❯ (Loading...)");

    reportProgress("[1/1] MCP server filesystem ready · 2 tools.");
    expect(renderTranscript(internal.transcript)).toContain(
      "[1/1] MCP server filesystem ready · 2 tools.",
    );

    toolsReady = true;
    resolveReload({
      status: "MCP reload complete: 1/1 servers ready · 2 tools",
      warnings: ["MCP server optional failed to start: unavailable"],
    });
    await waitFor(() => agentToolStates.length === 2);

    expect(agentToolStates).toEqual([false, true]);
    expect(renderTranscript(internal.transcript)).toContain(
      "MCP reload complete: 1/1 servers ready · 2 tools",
    );
    expect(renderTranscript(internal.transcript)).toContain(
      "MCP server optional failed to start: unavailable",
    );
    expect(internal.tui.getFocus()).toBe(internal.editor);
    expect(internal.editor.render(80).join("\n")).not.toContain("(Loading...)");
  });

  test("reloads MCP servers directly via /mcp reload after cancelling startup", async () => {
    let toolsReady = false;
    const agentToolStates: boolean[] = [];
    const app = new KanaTuiApp(
      () => {
        agentToolStates.push(toolsReady);
        return createAgentStub() as never;
      },
      createTerminal(),
      {
        ...createOptions(),
        mcp: {
          load: (_onProgress, signal) =>
            new Promise((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            }),
          management: {
            loadServers: () => [
              { id: "filesystem", type: "stdio", command: "npx", args: [], enabled: true },
            ],
            saveEnabledServerIds: () => {},
            reload: async () => {
              toolsReady = true;
              return {
                status: "MCP reload complete: 1/1 servers ready · 2 tools",
                warnings: [],
              };
            },
          },
        },
      },
    );
    const internal = app as unknown as AppInternals;

    app.start();
    await waitFor(() => renderTranscript(internal.transcript).includes("Starting MCP servers..."));
    internal.handleGlobalInput("\x1b");
    await waitFor(() => renderTranscript(internal.transcript).includes("MCP startup cancelled."));

    internal.handleCommand({ name: "mcp", arguments: "reload", raw: "/mcp reload" });
    await waitFor(() => agentToolStates.length === 3);

    expect(agentToolStates).toEqual([false, false, true]);
    expect(renderTranscript(internal.transcript)).toContain(
      "MCP reload complete: 1/1 servers ready · 2 tools",
    );
    expect(internal.tui.getFocus()).toBe(internal.editor);
    expect(internal.editor.render(80).join("\n")).not.toContain("(Loading...)");
  });

  test("closes the MCP manager when another overlay opens", () => {
    const app = new KanaTuiApp(() => createAgentStub() as never, createTerminal(), {
      ...createOptions(),
      mcp: {
        management: {
          loadServers: () => [],
          saveEnabledServerIds: () => {},
          reload: async () => ({ status: "", warnings: [] }),
        },
      },
    });
    const internal = app as unknown as AppInternals;

    internal.handleCommand({ name: "mcp", arguments: "", raw: "/mcp" });
    expect(stripAnsi(internal.layout.render(80).join("\n"))).toContain("MCP servers");

    internal.handleCommand({ name: "usage", arguments: "", raw: "/usage" });
    expect(stripAnsi(internal.layout.render(80).join("\n"))).toContain("Usage scope");
    expect(stripAnsi(internal.layout.render(80).join("\n"))).not.toContain("MCP servers");

    internal.handleCommand({ name: "resume", arguments: "", raw: "/resume" });
    expect(stripAnsi(internal.layout.render(80).join("\n"))).toContain("Sessions");
    expect(stripAnsi(internal.layout.render(80).join("\n"))).not.toContain("Usage scope");
  });

  test("recovers the editor with a rebuilt Agent after reload fails", async () => {
    const agentToolStates: boolean[] = [];
    const app = new KanaTuiApp(
      () => {
        agentToolStates.push(false);
        return createAgentStub() as never;
      },
      createTerminal(),
      {
        ...createOptions(),
        mcp: {
          management: {
            loadServers: () => [
              {
                id: "filesystem",
                type: "stdio",
                command: "filesystem-mcp",
                args: [],
                enabled: false,
              },
            ],
            saveEnabledServerIds: () => {},
            reload: async () => {
              throw new Error("MCP runtime initialization failed.");
            },
          },
        },
      },
    );
    const internal = app as unknown as AppInternals;

    internal.handleCommand({ name: "mcp", arguments: "", raw: "/mcp" });
    internal.tui.getFocus()?.handleInput?.(" ");
    internal.tui.getFocus()?.handleInput?.("\r");
    await waitFor(() => agentToolStates.length === 2);

    expect(renderTranscript(internal.transcript)).toContain(
      "Failed to reload MCP servers: MCP runtime initialization failed.",
    );
    expect(internal.tui.getFocus()).toBe(internal.editor);
    expect(internal.editor.render(80).join("\n")).not.toContain("(Loading...)");

    internal.handleCommand({ name: "mcp", arguments: "", raw: "/mcp" });
    expect(stripAnsi(internal.layout.render(80).join("\n"))).toContain("MCP servers");
  });

  test("cancels reload without a failure and rebuilds the idle Agent", async () => {
    const agentStates: string[] = [];
    const app = new KanaTuiApp(
      () => {
        agentStates.push("created");
        return createAgentStub() as never;
      },
      createTerminal(),
      {
        ...createOptions(),
        mcp: {
          management: {
            loadServers: () => [
              { id: "filesystem", type: "stdio", command: "npx", args: [], enabled: false },
            ],
            saveEnabledServerIds: () => {},
            reload: (_onProgress, signal) =>
              new Promise((_, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
              }),
          },
        },
      },
    );
    const internal = app as unknown as AppInternals;

    internal.handleCommand({ name: "mcp", arguments: "", raw: "/mcp" });
    internal.tui.getFocus()?.handleInput?.(" ");
    internal.tui.getFocus()?.handleInput?.("\r");
    await waitFor(() => renderTranscript(internal.transcript).includes("Reloading MCP servers..."));
    internal.handleGlobalInput("\x03");
    await waitFor(() => renderTranscript(internal.transcript).includes("MCP reload cancelled."));

    expect(agentStates).toEqual(["created", "created"]);
    expect(renderTranscript(internal.transcript)).not.toContain("Failed to reload MCP servers");
    expect(internal.tui.getFocus()).toBe(internal.editor);
    expect(internal.editor.render(80).join("\n")).not.toContain("(Loading...)");
  });

  test("queues scheduled wakes while the MCP manager is open", async () => {
    const timers = new Map<number | ReturnType<typeof setTimeout>, () => void>();
    const wakeScheduler = createWakeScheduler({
      setTimeout: (callback) => {
        timers.set(1, callback);
        return 1;
      },
      clearTimeout: (timer) => timers.delete(timer),
    });
    const calls: Array<{
      input: unknown;
      stream: AgentEventStream;
    }> = [];
    const appOptions = createOptions();
    const app = new KanaTuiApp(
      () =>
        ({
          ...createAgentStub(),
          stream(input: unknown) {
            const stream = new AgentEventStream();
            calls.push({ input, stream });
            return stream;
          },
        }) as never,
      createTerminal(),
      {
        ...appOptions,
        conversation: {
          ...appOptions.conversation,
          initialSession: { id: "session-a", messages: [], timeline: [] },
          wakeScheduler,
        },
        mcp: {
          management: {
            loadServers: () => [],
            saveEnabledServerIds: () => {},
            reload: async () => ({}),
          },
        },
      },
    );
    const internal = app as unknown as AppInternals;

    internal.handleCommand({ name: "mcp", arguments: "", raw: "/mcp" });
    wakeScheduler.schedule({
      sessionId: "session-a",
      afterMinutes: 30,
      message: "Check the task.",
    });
    timers.get(1)?.();
    expect(calls).toEqual([]);

    internal.tui.getFocus()?.handleInput?.("\x1b");
    await waitFor(() => calls.length === 1);

    expect(calls[0]?.input).toMatchObject({
      provenance: { kind: "scheduled_input", origin: "agent" },
    });
    calls[0]?.stream.end({ type: "agent_end", reason: "stop", messages: [] });
    wakeScheduler.dispose();
  });
});

type AppInternals = {
  handleCommand(command: {
    name: "mcp" | "resume" | "usage";
    arguments: string;
    raw: string;
  }): void;
  handleGlobalInput(data: string): void;
  transcript: { render(width: number): string[] };
  editor: Component;
  tui: { getFocus(): Component | undefined };
  layout: { render(width: number): string[] };
};

function renderTranscript(transcript: { render(width: number): string[] }): string {
  return stripAnsi(transcript.render(80).join("\n"));
}
