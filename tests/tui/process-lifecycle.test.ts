import { describe, expect, test } from "bun:test";
import { AgentEventStream } from "../../src/agent";
import { KanaTuiApp } from "../../src/tui/app/app";
import type { Editor } from "../../src/tui/components";
import { registerTuiProcessSignals, type TuiSignalProcess } from "../../src/tui/process-lifecycle";
import { stripAnsi } from "../../src/tui/render";
import type { Tui } from "../../src/tui/runtime";
import { withAgentInboxForTest } from "../helpers/agent-inbox";
import { deferred, waitFor } from "../helpers/async-control";
import {
  createTuiAgentStub as createAgentStub,
  createTuiAppOptions as createOptions,
  createTerminalStub as createTerminal,
} from "./app/app-fixture";

describe("TUI process lifecycle", () => {
  test("maps the first process signal to one graceful shutdown", () => {
    const target = new FakeSignalProcess();
    const signals: string[] = [];
    const dispose = registerTuiProcessSignals((signal) => signals.push(signal), target);

    expect(target.listenerCount).toBe(3);
    target.emit("SIGTERM");
    target.emit("SIGINT");
    dispose();

    expect(signals).toEqual(["SIGTERM"]);
    expect(target.exitCode).toBe(143);
    expect(target.listenerCount).toBe(0);
  });

  test("can remove signal handlers without requesting shutdown", () => {
    const target = new FakeSignalProcess();
    const signals: string[] = [];
    const dispose = registerTuiProcessSignals((signal) => signals.push(signal), target);

    dispose();
    target.emit("SIGHUP");

    expect(signals).toEqual([]);
    expect(target.exitCode).toBeUndefined();
    expect(target.listenerCount).toBe(0);
  });
});

describe("Kana TUI shutdown", () => {
  test("cancels the active Agent before running host shutdown once", async () => {
    const events: string[] = [];
    let releaseIdle!: () => void;
    const idle = new Promise<void>((resolve) => {
      releaseIdle = resolve;
    });
    let shutdownRender = "";
    let app!: KanaTuiApp;
    app = new KanaTuiApp(
      () =>
        withAgentInboxForTest({
          state: createAgentState(),
          abort() {
            events.push("agent.abort");
          },
          async waitForIdle() {
            events.push("agent.waitForIdle");
            await idle;
          },
        }) as never,
      {
        ...createTerminal(),
        stop: () => events.push("terminal.stop"),
      },
      {
        ...createOptions(),
        memory: {
          ...createOptions().memory,
          activity: {
            getActivity: () => [{ scope: "project", status: "organizing" }],
            subscribe: () => () => {},
          },
        },
        lifecycle: {
          stop: async () => {
            app.showShutdownStatus("Closing MCP servers... 0/1");
            shutdownRender = stripAnsi(
              (app as unknown as { layout: { render(width: number): string[] } }).layout
                .render(80)
                .join("\n"),
            );
            events.push("host.stop");
          },
        },
      },
    );

    const firstStop = app.stop();
    const secondStop = app.stop();

    expect(secondStop).toBe(firstStop);
    expect(events).toEqual(["agent.abort", "agent.waitForIdle"]);
    const stopping = stripAnsi(
      (app as unknown as { layout: { render(width: number): string[] } }).layout
        .render(80)
        .join("\n"),
    );
    expect(stopping).toContain("Shutting down Kana...");
    expect(stopping).toContain("test-model");
    expect(stopping).not.toContain("Memory is still being organized.");

    releaseIdle();
    await firstStop;
    await app.waitForStop();

    expect(shutdownRender).toContain("Closing MCP servers... 0/1");
    expect(events).toEqual(["agent.abort", "agent.waitForIdle", "host.stop", "terminal.stop"]);
  });

  test("prints complete token usage without a monetary estimate on exit", async () => {
    let output = "";
    const app = new KanaTuiApp(
      () => createAgentStub(),
      {
        ...createTerminal(),
        write: (data) => {
          output += data;
        },
      },
      createOptions(),
    );
    const internal = app as unknown as {
      status: {
        recordUsage(usage: {
          promptTokens: number;
          completionTokens: number;
          totalTokens: number;
          promptCacheHitTokens?: number;
          promptCacheMissTokens?: number;
        }): void;
      };
    };

    internal.status.recordUsage({
      promptTokens: 30,
      completionTokens: 10,
      totalTokens: 40,
      promptCacheHitTokens: 20,
      promptCacheMissTokens: 10,
    });
    app.start();
    await app.stop();

    expect(output).toContain("Token usage: total=40 input=10 (+ 20 cached) output=10");
    expect(output).not.toContain("API cost");
  });

  test("uses the second Ctrl+C to force stop while graceful shutdown is pending", async () => {
    let handleInput!: (data: string) => void;
    let releaseShutdown!: () => void;
    const shutdown = new Promise<void>((resolve) => {
      releaseShutdown = resolve;
    });
    let forceStopCount = 0;
    const terminal = {
      ...createTerminal(),
      start: (onInput: (data: string) => void) => {
        handleInput = onInput;
      },
    };
    const app = new KanaTuiApp(() => createAgentStub(), terminal, {
      ...createOptions(),
      lifecycle: {
        stop: () => shutdown,
        forceStop: () => {
          forceStopCount += 1;
        },
      },
    });
    const internal = app as unknown as {
      layout: { render(width: number): string[] };
    };

    app.start();
    void app.stop();
    await Promise.resolve();

    expect(stripAnsi(internal.layout.render(80).join("\n"))).toContain(
      "Press Ctrl+C again to force quit.",
    );
    expect(forceStopCount).toBe(0);

    handleInput("\x03");
    expect(forceStopCount).toBe(1);

    releaseShutdown();
    await app.waitForStop();
  });

  for (const { keyName, input } of [
    { keyName: "Escape", input: "\x1b" },
    { keyName: "Ctrl+C", input: "\x03" },
  ]) {
    test(`${keyName} cancels MCP startup without exiting`, async () => {
      let handleInput!: (data: string) => void;
      let terminalStopCount = 0;
      const app = new KanaTuiApp(
        () => createAgentStub(),
        {
          ...createTerminal(),
          start: (onInput: (data: string) => void) => {
            handleInput = onInput;
          },
          stop: () => {
            terminalStopCount += 1;
          },
        },
        {
          ...createOptions(),
          mcp: {
            load: (_onProgress, signal) =>
              new Promise((_, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
              }),
          },
        },
      );
      const internal = app as unknown as {
        editor: Editor;
        transcript: { render(width: number): string[] };
      };

      app.start();
      expect(stripAnsi(internal.editor.render(80).join("\n"))).toContain("❯ (Loading...)");
      handleInput(input);
      await waitFor(() =>
        stripAnsi(internal.transcript.render(80).join("\n")).includes("MCP startup cancelled."),
      );

      expect(terminalStopCount).toBe(0);
      expect(internal.editor.render(80).join("\n")).not.toContain("(Loading...)");
      handleInput("\x03");
      await app.waitForStop();
      expect(terminalStopCount).toBe(1);
    });
  }

  for (const outcome of ["ready", "failed"] as const) {
    test(`shows the initial prompt with the editor disabled until MCP startup is ${outcome}`, async () => {
      let handleInput!: (data: string) => void;
      const pending = deferred();
      const calls: Array<{ input: unknown; stream: AgentEventStream }> = [];
      const app = new KanaTuiApp(
        () => {
          const agent = createAgentStub();
          agent.stream = (input) => {
            const stream = new AgentEventStream();
            calls.push({ input, stream });
            return stream;
          };
          return agent;
        },
        createTerminal((onInput) => {
          handleInput = onInput;
        }),
        {
          ...createOptions(),
          launch: { initialPrompt: "Initial task." },
          mcp: {
            load: async () => {
              await pending.promise;
              if (outcome === "failed") {
                throw new Error("MCP runtime initialization failed.");
              }
              return {};
            },
          },
        },
      );
      const internal = app as unknown as {
        editor: Editor;
        tui: Tui;
        transcript: { render(width: number): string[] };
        layout: { render(width: number): string[] };
      };

      app.start();

      expect(internal.editor.getText()).toBe("Initial task.");
      expect(stripAnsi(internal.layout.render(80).join("\n"))).toContain(
        "Initial task. (Loading...)",
      );
      expect(internal.tui.getFocus()).toBeUndefined();
      for (const input of ["ignored", "\x7f", "\r", "\t", "\x0f"]) {
        handleInput(input);
      }
      expect(internal.editor.getText()).toBe("Initial task.");
      expect(calls).toEqual([]);

      pending.resolve();
      if (outcome === "failed") {
        await waitFor(() =>
          stripAnsi(internal.transcript.render(80).join("\n")).includes(
            "Failed to start MCP servers: MCP runtime initialization failed.",
          ),
        );
        expect(internal.tui.getFocus()).toBe(internal.editor);
        expect(internal.editor.getText()).toBe("Initial task.");
        expect(internal.editor.render(80).join("\n")).not.toContain("(Loading...)");
        expect(calls).toEqual([]);
        handleInput(" Retry.");
        handleInput("\r");
      }
      await waitFor(() => calls.length === 1);

      expect(calls[0]?.input).toMatchObject({
        role: "user",
        content: outcome === "ready" ? "Initial task." : "Initial task. Retry.",
        provenance: { kind: "user_input" },
      });
      expect(internal.editor.getText()).toBe("");
      expect(internal.tui.getFocus()).toBe(internal.editor);
      expect(internal.editor.render(80).join("\n")).not.toContain("(Loading...)");
      calls[0]?.stream.end({ type: "agent_end", reason: "stop", messages: [] });
      await app.stop();
    });
  }

  test("submits the displayed initial prompt after MCP startup is cancelled", async () => {
    let handleInput!: (data: string) => void;
    const calls: Array<{ input: unknown; stream: AgentEventStream }> = [];
    const app = new KanaTuiApp(
      () =>
        withAgentInboxForTest({
          state: createAgentState(),
          abort() {},
          async waitForIdle() {},
          stream(input: unknown) {
            const stream = new AgentEventStream();
            calls.push({ input, stream });
            return stream;
          },
        }) as never,
      {
        ...createTerminal(),
        start: (onInput: (data: string) => void) => {
          handleInput = onInput;
        },
      },
      {
        ...createOptions(),
        launch: { initialPrompt: "Continue without MCP." },
        mcp: {
          load: (_onProgress, signal) =>
            new Promise((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            }),
        },
      },
    );
    const internal = app as unknown as { editor: Editor; tui: Tui };

    app.start();
    expect(internal.editor.getText()).toBe("Continue without MCP.");
    expect(internal.tui.getFocus()).toBeUndefined();
    handleInput("\x1b");
    await waitFor(() => calls.length === 1);

    expect(calls[0]?.input).toMatchObject({
      role: "user",
      content: "Continue without MCP.",
      provenance: { kind: "user_input" },
    });
    expect(internal.editor.getText()).toBe("");
    calls[0]?.stream.end({ type: "agent_end", reason: "stop", messages: [] });
    await app.stop();
  });

  test("clears a focused editor draft before idle Ctrl+C exits", async () => {
    let handleInput!: (data: string) => void;
    let terminalStopCount = 0;
    const terminal = {
      ...createTerminal(),
      start: (onInput: (data: string) => void) => {
        handleInput = onInput;
      },
      stop: () => {
        terminalStopCount += 1;
      },
    };
    const app = new KanaTuiApp(() => createAgentStub(), terminal, createOptions());
    const editor = (
      app as unknown as {
        editor: {
          attachImage(image: {
            mimeType: "image/png";
            data: string;
            width: number;
            height: number;
          }): void;
          getText(): string;
          hasDraft(): boolean;
          setText(value: string): void;
        };
      }
    ).editor;

    app.start();
    editor.setText("unfinished");
    editor.attachImage({ mimeType: "image/png", data: "eA==", width: 1, height: 1 });

    handleInput("\x03");

    expect(editor.getText()).toBe("");
    expect(editor.hasDraft()).toBe(false);
    expect(terminalStopCount).toBe(0);

    handleInput("\x03");
    await app.waitForStop();

    expect(terminalStopCount).toBe(1);
  });

  test("clears a focused editor draft before running Ctrl+C aborts", async () => {
    let handleInput!: (data: string) => void;
    let abortCount = 0;
    let terminalStopCount = 0;
    const calls: Array<{ input: unknown; stream: AgentEventStream }> = [];
    const terminal = {
      ...createTerminal(),
      start: (onInput: (data: string) => void) => {
        handleInput = onInput;
      },
      stop: () => {
        terminalStopCount += 1;
      },
    };
    const app = new KanaTuiApp(
      () =>
        withAgentInboxForTest({
          state: createAgentState(),
          abort() {
            abortCount += 1;
          },
          async waitForIdle() {},
          stream(input: unknown) {
            const stream = new AgentEventStream();
            calls.push({ input, stream });
            return stream;
          },
        }) as never,
      terminal,
      createOptions(),
    );
    const editor = (
      app as unknown as {
        editor: {
          attachImage(image: {
            mimeType: "image/png";
            data: string;
            width: number;
            height: number;
          }): void;
          getText(): string;
          hasDraft(): boolean;
          setText(value: string): void;
        };
      }
    ).editor;

    app.start();
    editor.setText("first");
    handleInput("\r");
    await waitFor(() => calls.length === 1);

    editor.setText("unfinished");
    editor.attachImage({ mimeType: "image/png", data: "eA==", width: 1, height: 1 });

    handleInput("\x03");

    expect(editor.getText()).toBe("");
    expect(editor.hasDraft()).toBe(false);
    expect(abortCount).toBe(0);
    expect(terminalStopCount).toBe(0);

    handleInput("\x03");

    expect(abortCount).toBe(1);
    expect(terminalStopCount).toBe(0);

    calls[0]?.stream.end({ type: "agent_end", reason: "aborted", messages: [] });
    await app.stop();
  });

  for (const trigger of ["/quit", "Ctrl+C"] as const) {
    test(`${trigger} confirms active memory, defaults to No, stay, and supports Yes, quit now`, async () => {
      let handleInput!: (data: string) => void;
      let terminalStopCount = 0;
      const options = createOptions();
      options.memory.activity = {
        getActivity: () => [{ scope: "project", status: "organizing" }],
        subscribe: () => () => {},
      };
      const app = new KanaTuiApp(
        () => createAgentStub(),
        {
          ...createTerminal((input) => {
            handleInput = input;
          }),
          stop: () => {
            terminalStopCount += 1;
          },
        },
        options,
      );
      const internal = app as unknown as {
        editor: Editor;
        layout: { render(width: number): string[] };
      };
      const render = () => stripAnsi(internal.layout.render(96).join("\n"));
      const requestExit = () => {
        if (trigger === "/quit") {
          internal.editor.setText("/quit");
          handleInput("\r");
        } else {
          handleInput("\x03");
        }
      };
      app.start();
      requestExit();
      expect(render()).toContain("Memory is still being organized.");
      expect(render()).toContain("› No, stay");
      expect(render()).toContain("Yes, quit now");
      expect(render()).not.toContain("Wait and quit");
      expect(terminalStopCount).toBe(0);

      handleInput("\x1b");
      expect(render()).toContain("Memory · organizing project");
      requestExit();
      handleInput("\r");
      expect(render()).not.toContain("Memory is still being organized.");
      expect(terminalStopCount).toBe(0);

      requestExit();
      handleInput("\x1b[B");
      handleInput("\r");
      await app.waitForStop();
      expect(terminalStopCount).toBe(1);
    });
  }

  test("forces exit on the second Ctrl+C while memory confirmation is open", async () => {
    let handleInput!: (data: string) => void;
    let forced = 0;
    let stopped = 0;
    const options = createOptions();
    options.memory.activity = {
      getActivity: () => [{ scope: "global", status: "queued" }],
      subscribe: () => () => {},
    };
    options.lifecycle = {
      stop: () => {
        stopped += 1;
      },
      forceStop: () => {
        forced += 1;
      },
    };
    const app = new KanaTuiApp(
      () => createAgentStub(),
      createTerminal((input) => {
        handleInput = input;
      }),
      options,
    );
    app.start();

    handleInput("\x03");
    expect(forced).toBe(0);
    expect(stopped).toBe(0);
    handleInput("\x03");
    expect(forced).toBe(1);
    expect(stopped).toBe(0);

    await app.stop();
  });
});

type SignalName = "SIGHUP" | "SIGINT" | "SIGTERM";

class FakeSignalProcess implements TuiSignalProcess {
  exitCode?: string | number;
  private readonly listeners = new Map<SignalName, Set<() => void>>();

  get listenerCount(): number {
    return [...this.listeners.values()].reduce((count, listeners) => count + listeners.size, 0);
  }

  once(signal: SignalName, listener: () => void): void {
    const listeners = this.listeners.get(signal) ?? new Set();
    listeners.add(listener);
    this.listeners.set(signal, listeners);
  }

  off(signal: SignalName, listener: () => void): void {
    this.listeners.get(signal)?.delete(listener);
  }

  emit(signal: SignalName): void {
    for (const listener of [...(this.listeners.get(signal) ?? [])]) {
      listener();
    }
  }
}

function createAgentState() {
  return {
    messages: [],
    model: {
      metadata: {
        provider: "test",
        model: "test-model",
        contextWindow: 1,
        maxOutputTokens: 1,
      },
    },
  };
}
