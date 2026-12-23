import { describe, expect, test } from "bun:test";
import { AgentEventStream } from "../../../src/agent";
import type { UserImage, UserMessage } from "../../../src/core";
import { createWakeScheduler, type KanaSessionMetadata } from "../../../src/kana";
import { KanaTuiApp } from "../../../src/tui/app/app";
import { SessionPicker } from "../../../src/tui/components";
import { stripAnsi } from "../../../src/tui/render";
import type { Component } from "../../../src/tui/runtime";
import { withAgentInboxForTest } from "../../helpers/agent-inbox";
import { waitFor } from "../../helpers/async-control";
import { messageIdentityForTest } from "../../helpers/messages";
import {
  createTuiAgentStub as createAgentStub,
  createTuiAppOptions as createOptions,
  createTerminalStub as createTerminal,
} from "./app-fixture";

describe("session-scoped agents", () => {
  test.each(["submit", "queue"] as const)(
    "passes %s images with the constructed message",
    async (delivery) => {
      const agent = createAgentStub({ supportsImageInput: true });
      const app = new KanaTuiApp(() => agent, createTerminal(), createOptions());
      let received: UserMessage | undefined;
      const internal = app as unknown as {
        submitPrompt(value: string, images: UserImage[]): Promise<void>;
        queuePrompt(value: string, images: UserImage[]): void;
        submitAgentInput(input: UserMessage): Promise<void>;
        conversation: { canSteer: boolean; queueInput(input: UserMessage): string };
      };
      Object.defineProperty(internal.conversation, "canSteer", { get: () => delivery === "queue" });
      internal.submitAgentInput = async (input) => {
        received = input;
      };
      internal.conversation.queueInput = (input) => {
        received = input;
        return input.id;
      };
      const images: UserImage[] = [
        { mimeType: "image/png", data: "original", width: 1, height: 1 },
      ];
      if (delivery === "submit") await internal.submitPrompt("Inspect image", images);
      else internal.queuePrompt("Inspect image", images);
      expect(received).toMatchObject({ content: "Inspect image", images });
    },
  );

  test("resets a temporary tool approval mode when the session changes", async () => {
    const app = new KanaTuiApp(() => createAgentStub(), createTerminal(), createOptions());
    const internal = app as unknown as {
      handleCommand(command: { name: "new"; arguments: string; raw: string }): void;
      toolApproval: {
        mode: string;
        setTemporaryMode(mode: "never"): void;
      };
    };

    internal.toolApproval.setTemporaryMode("never");
    expect(internal.toolApproval.mode).toBe("never");

    internal.handleCommand({ name: "new", arguments: "", raw: "/new" });

    await waitFor(() => internal.toolApproval.mode === "unless_trusted");
  });

  test("defers MCP startup until a resume-picker session is selected", async () => {
    const session: KanaSessionMetadata = {
      id: "session-a",
      createdAt: "2026-07-20T00:00:00.000Z",
      updatedAt: "2026-07-20T00:00:00.000Z",
      title: "Existing session",
      cwd: "/repo",
      path: "/sessions/session-a.jsonl",
    };
    let loadCount = 0;
    const appOptions = createOptions();
    const app = new KanaTuiApp(() => createAgentStub(), createTerminal(), {
      ...appOptions,
      launch: { startInResumePicker: true },
      conversation: {
        ...appOptions.conversation,
        listSessions: () => [session],
        loadSession: () => ({ id: session.id, messages: [], timeline: [] }),
      },
      mcp: {
        load: async () => {
          loadCount += 1;
          return {};
        },
      },
    });
    const internal = app as unknown as {
      tui: { getFocus(): { handleInput?(data: string): void } | undefined };
    };

    app.start();

    expect(loadCount).toBe(0);
    internal.tui.getFocus()?.handleInput?.("\r");
    await waitFor(() => loadCount === 1);

    expect(loadCount).toBe(1);
  });

  test("returns to the resume picker when the startup selection cannot be resumed", async () => {
    const session: KanaSessionMetadata = {
      id: "session-a",
      createdAt: "2026-07-20T00:00:00.000Z",
      updatedAt: "2026-07-20T00:00:00.000Z",
      title: "Owned elsewhere",
      cwd: "/repo",
      path: "/sessions/session-a.jsonl",
    };
    let attempts = 0;
    const appOptions = createOptions();
    const app = new KanaTuiApp(() => createAgentStub(), createTerminal(), {
      ...appOptions,
      launch: { startInResumePicker: true },
      conversation: {
        ...appOptions.conversation,
        listSessions: () => [session],
        loadSession: () => {
          attempts += 1;
          throw new Error("Kana session session-a is in use by another Kana conversation.");
        },
      },
    });
    const internal = app as unknown as {
      tui: { getFocus(): { handleInput?(data: string): void } | undefined };
      layout: { render(width: number, availableHeight?: number): string[] };
      transcript: { render(width: number): string[] };
    };

    app.start();
    internal.tui.getFocus()?.handleInput?.("\r");
    await waitFor(() => attempts === 1 && internal.tui.getFocus() instanceof SessionPicker);

    const layoutLines = internal.layout.render(100, 24).map(stripAnsi);
    expect(layoutLines.join("\n")).toContain("is in use by another Kana");
    expect(renderTranscript(internal.transcript)).toBe("");
  });

  test("keeps customization controls and MCP disabled in clean mode", async () => {
    let mcpStartCount = 0;
    let forkCount = 0;
    const appOptions = createOptions();
    const app = new KanaTuiApp(() => createAgentStub(), createTerminal(), {
      ...appOptions,
      launch: { mode: "clean" },
      ui: {
        ...appOptions.ui,
        promptTemplates: [
          {
            name: "review",
            description: "Review recent changes",
            body: "Review the diff.",
            arguments: [],
            sourcePath: "/tmp/review.md",
          },
        ],
      },
      conversation: {
        ...appOptions.conversation,
        forkSession: () => {
          forkCount += 1;
          return { id: "fork" };
        },
      },
      mcp: {
        load: async () => {
          mcpStartCount += 1;
          return {};
        },
      },
    });
    const internal = app as unknown as {
      editor: { setText(text: string): void; render(width: number): string[] };
      handleCommand(command: {
        name: "skills" | "mcp" | "memory" | "agents" | "fork" | "resume";
        arguments: string;
        raw: string;
      }): void;
      layout: { render(width: number): string[] };
      transcript: { render(width: number): string[] };
    };

    app.start();
    const renderLayout = () => stripAnsi(internal.layout.render(120).join("\n"));

    internal.editor.setText(":rev");
    expect(stripAnsi(internal.editor.render(120).join("\n"))).not.toContain(
      "Review recent changes",
    );
    internal.editor.setText("");

    internal.handleCommand({ name: "skills", arguments: "", raw: "/skills" });
    expect(renderLayout()).toContain("Skills are unavailable in clean mode.");
    internal.handleCommand({ name: "mcp", arguments: "", raw: "/mcp" });
    expect(renderLayout()).toContain("MCP management is unavailable in clean mode.");
    internal.handleCommand({ name: "memory", arguments: "", raw: "/memory" });
    expect(renderLayout()).toContain("Memory is unavailable in clean mode.");
    internal.handleCommand({ name: "agents", arguments: "", raw: "/agents" });
    expect(renderLayout()).toContain("Subagents are unavailable in clean mode.");
    internal.handleCommand({ name: "fork", arguments: "Try another path.", raw: "/fork" });
    expect(renderLayout()).toContain("Forking sessions is unavailable in clean mode.");
    internal.handleCommand({ name: "resume", arguments: "saved-session", raw: "/resume" });
    expect(renderLayout().match(/Saved sessions are unavailable in clean mode\./g)).toHaveLength(1);

    const transcript = renderTranscript(internal.transcript);
    expect(mcpStartCount).toBe(0);
    expect(forkCount).toBe(0);
    expect(transcript).toContain(
      "Clean mode · temporary session; customizations and saving are disabled.",
    );
    expect(renderLayout()).toContain("clean");
  });

  test("holds due wakes while the schedule manager is open and drains them on close", async () => {
    const timers = new Map<number | ReturnType<typeof setTimeout>, () => void>();
    const calls: Array<{ input: unknown; stream: AgentEventStream }> = [];
    const wakeScheduler = createWakeScheduler({
      setTimeout: (callback) => {
        timers.set(1, callback);
        return 1;
      },
      clearTimeout: (timer) => timers.delete(timer),
    });
    const appOptions = createOptions();
    const app = new KanaTuiApp(
      () =>
        withAgentInboxForTest({
          state: {
            messages: [],
            model: {
              metadata: {
                provider: "test",
                model: "test-model",
                contextWindow: 1,
                maxOutputTokens: 1,
              },
            },
          },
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
      },
    );
    const internal = app as unknown as {
      handleCommand(command: { name: "schedule"; arguments: string; raw: string }): void;
      tui: { getFocus(): Component | undefined };
    };

    internal.handleCommand({ name: "schedule", arguments: "", raw: "/schedule" });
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

  test("drains a wake queued during an auxiliary run when it becomes idle", async () => {
    const timers = new Map<number | ReturnType<typeof setTimeout>, () => void>();
    const calls: Array<{ input: unknown; stream: AgentEventStream }> = [];
    const wakeScheduler = createWakeScheduler({
      setTimeout: (callback) => {
        timers.set(1, callback);
        return 1;
      },
      clearTimeout: (timer) => timers.delete(timer),
    });
    const appOptions = createOptions();
    const app = new KanaTuiApp(
      () =>
        withAgentInboxForTest({
          state: {
            messages: [],
            model: {
              metadata: {
                provider: "test",
                model: "test-model",
                contextWindow: 1,
                maxOutputTokens: 1,
              },
            },
          },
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
      },
    );
    const internal = app as unknown as {
      status: { startRun(): void };
      finishAuxiliaryRun(): void;
    };

    internal.status.startRun();
    wakeScheduler.schedule({
      sessionId: "session-a",
      afterMinutes: 30,
      message: "Check the task.",
    });
    timers.get(1)?.();

    expect(calls).toHaveLength(0);
    internal.finishAuxiliaryRun();
    await waitFor(() => calls.length === 1);

    expect(calls[0]?.input).toMatchObject({
      provenance: { kind: "scheduled_input", origin: "agent" },
    });
    calls[0]?.stream.end({ type: "agent_end", reason: "stop", messages: [] });
    wakeScheduler.dispose();
  });

  test("updates approximate context from turn_end instead of raw response usage", async () => {
    const calls: AgentEventStream[] = [];
    const appOptions = createOptions();
    const app = new KanaTuiApp(
      () =>
        withAgentInboxForTest({
          state: {
            messages: [],
            estimatedContextTokens: 1_000,
            contextLimit: 100_000,
            model: {
              metadata: {
                provider: "test",
                model: "test-model",
                contextWindow: 100_000,
                maxOutputTokens: 1,
              },
            },
          },
          stream() {
            const stream = new AgentEventStream();
            calls.push(stream);
            return stream;
          },
        }) as never,
      createTerminal(),
      {
        ...appOptions,
        conversation: {
          ...appOptions.conversation,
          initialSession: { id: "session-a", messages: [], timeline: [] },
        },
      },
    );
    const internal = app as unknown as {
      submitPrompt(value: string): Promise<void>;
      layout: { render(width: number): string[] };
    };
    const message = {
      ...messageIdentityForTest("assistant"),
      role: "assistant" as const,
      stopReason: "stop" as const,
      usage: {
        promptTokens: 90_000,
        completionTokens: 100,
        totalTokens: 90_100,
      },
      content: [{ type: "text" as const, text: "Done" }],
    };

    const prompt = internal.submitPrompt("Start the task.");
    expect(calls).toHaveLength(1);
    calls[0]?.push({ type: "agent_start" });
    calls[0]?.push({ type: "turn_start", turn: 1 });
    calls[0]?.push({ type: "message_start", message });
    calls[0]?.push({ type: "message_end", message });
    calls[0]?.push({
      type: "turn_end",
      turn: 1,
      message,
      toolResults: [],
      estimatedContextTokens: 25_000,
    });

    await waitFor(() => stripAnsi(internal.layout.render(100).join("\n")).includes("25%"));
    expect(stripAnsi(internal.layout.render(100).join("\n"))).not.toContain("90%");

    calls[0]?.end({ type: "agent_end", reason: "stop", messages: [message] });
    await prompt;
  });
});

function renderTranscript(transcript: { render(width: number): string[] }): string {
  return stripAnsi(transcript.render(80).join("\n"));
}
