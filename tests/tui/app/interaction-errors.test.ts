import { describe, expect, test } from "bun:test";
import type { MemoryConsolidationEvent } from "@/kana";
import { KanaTuiApp } from "../../../src/tui/app/app";
import { AppLayout } from "../../../src/tui/app/app-layout";
import { InteractionErrorReporter } from "../../../src/tui/app/interaction-error-reporter";
import { Editor, TextBlock, Transcript } from "../../../src/tui/components";
import { stripAnsi } from "../../../src/tui/render";
import type { Tui } from "../../../src/tui/runtime";
import {
  createTerminalStub as createTerminal,
  createTuiAgentStub,
  createTuiAppOptions,
} from "./app-fixture";

describe("interaction error reporting", () => {
  test("routes interaction errors to the ephemeral editor notice and run errors to the transcript", async () => {
    const transcript = new Transcript();
    const editor = new Editor();
    let renderCount = 0;
    const reporter = new InteractionErrorReporter({
      transcript,
      editor,
      tui: {
        requestRender: () => {
          renderCount += 1;
        },
      } as unknown as Tui,
      noticeDurationMs: 20,
    });

    reporter.showInteractionError(new Error("Usage: /fork <prompt>"));
    reporter.showRunError(new Error("runtime failure"));

    const renderedTranscript = stripAnsi(transcript.render(120).join("\n"));
    const renderedEditor = stripAnsi(editor.render(120).join("\n"));
    expect(renderedTranscript).not.toContain("Usage: /fork <prompt>");
    expect(renderedTranscript).toContain("runtime failure");
    expect(renderedEditor).toContain("Usage: /fork <prompt>");
    expect(renderCount).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(stripAnsi(editor.render(120).join("\n"))).not.toContain("Usage: /fork <prompt>");
    expect(renderCount).toBe(2);

    reporter.showNotice("Switched theme to kana-moss.");
    expect(stripAnsi(editor.render(120).join("\n"))).toContain("Switched theme to kana-moss.");
    editor.handleInput("a");
    expect(stripAnsi(editor.render(120).join("\n"))).not.toContain("Switched theme to kana-moss.");
    reporter.dispose();
  });

  test("shows background memory failures in the editor notice without polluting the transcript", async () => {
    let publish!: (event: MemoryConsolidationEvent) => void;
    const options = createTuiAppOptions();
    options.memory.activity = {
      getActivity: () => [],
      subscribe: (listener) => {
        publish = listener;
        return () => {};
      },
    };
    const app = new KanaTuiApp(() => createTuiAgentStub(), createTerminal(), options);
    const internal = app as unknown as AppInternals;
    app.start();
    publish({ type: "failed", scope: "global", error: "Provider unavailable" });

    expect(renderEditor(internal)).toContain(
      "Memory consolidation failed · global · Provider unavailable",
    );
    expect(renderTranscript(internal)).not.toContain("Memory consolidation failed");
    await app.stop();
  });

  test("reports clean-mode command unavailability in the editor notice", async () => {
    const { app, internal } = createStartedApp({ mode: "clean" });

    internal.handleCommand({ name: "skills", arguments: "", raw: "/skills" });

    expect(renderEditor(internal)).toContain("Skills are unavailable in clean mode.");
    expect(renderTranscript(internal)).not.toContain("Skills are unavailable in clean mode.");
    await app.stop();
  });

  test("reports slash command usage errors in the editor notice", async () => {
    const { app, internal } = createStartedApp();

    internal.handleCommand({ name: "fork", arguments: "", raw: "/fork" });

    expect(renderEditor(internal)).toContain("Usage: /fork <prompt>");
    expect(renderTranscript(internal)).not.toContain("Usage: /fork <prompt>");
    await app.stop();
  });

  test("dismisses the command palette so errors appear when submitting slash commands via Enter", async () => {
    let sendInput!: (data: string) => void;
    const options = createTuiAppOptions();
    const app = new KanaTuiApp(
      () => createTuiAgentStub(),
      createTerminal((onInput) => {
        sendInput = onInput;
      }),
      options,
    );
    const internal = app as unknown as AppInternals;
    app.start();

    for (const ch of "/fork") {
      sendInput(ch);
    }
    expect(renderEditor(internal)).toContain("/fork <prompt>");

    sendInput("\r");
    const afterForkEnter = renderEditor(internal);
    expect(afterForkEnter).toContain("/fork");
    expect(afterForkEnter).toContain("Usage: /fork <prompt>");

    // Typing again clears the notice and restores palette completion for slash prefixes.
    sendInput("\x7f");
    expect(renderEditor(internal)).not.toContain("Usage: /fork <prompt>");
    expect(renderEditor(internal)).toContain("/fork <prompt>");

    internal.editor.setText("");
    internal.status.startRun();
    for (const ch of "/theme") {
      sendInput(ch);
    }
    sendInput("\r");
    const afterThemeEnter = renderEditor(internal);
    expect(afterThemeEnter).toContain("/theme is unavailable while Agent is running.");

    await app.stop();
  });

  test("keeps palette visible on async notices and never submits hidden incomplete commands", async () => {
    let sendInput!: (data: string) => void;
    let publish!: (event: MemoryConsolidationEvent) => void;
    const options = createTuiAppOptions();
    options.memory.activity = {
      getActivity: () => [],
      subscribe: (listener) => {
        publish = listener;
        return () => {};
      },
    };
    const app = new KanaTuiApp(
      () => createTuiAgentStub(),
      createTerminal((onInput) => {
        sendInput = onInput;
      }),
      options,
    );
    const internal = app as unknown as AppInternals;
    app.start();

    // Typing "/" opens the palette; an async memory failure shows its notice without hiding /quit.
    sendInput("/");
    publish({ type: "failed", scope: "global", error: "Provider unavailable" });
    const withAsyncNotice = renderEditor(internal);
    expect(withAsyncNotice).toContain(
      "Memory consolidation failed · global · Provider unavailable",
    );
    expect(withAsyncNotice).toContain("/quit");

    // Submitting an incomplete prefix "/f" dismisses the palette to show usage;
    // pressing Enter again restores the palette instead of executing a hidden suggestion.
    sendInput("f");
    sendInput("\r");
    const afterIncompleteError = renderEditor(internal);
    expect(afterIncompleteError).toContain("Usage: /fork <prompt>");
    expect(afterIncompleteError).not.toContain("/fork <prompt>\n");

    sendInput("\r");
    const afterSecondEnter = renderEditor(internal);
    expect(afterSecondEnter).not.toContain("Usage: /fork <prompt>");
    expect(afterSecondEnter).toContain("/fork <prompt>");

    await app.stop();
  });

  test("renders interaction errors directly below active overlays inside fixed bottom height", () => {
    const transcript = new Transcript();
    const editor = new Editor();
    const overlay = new TextBlock("Sessions · 1\n› demo");
    const layout = new AppLayout({ main: transcript, bottom: overlay, editor });
    const reporter = new InteractionErrorReporter({
      transcript,
      editor,
      layout,
      tui: { requestRender() {} } as unknown as Tui,
      noticeDurationMs: 0,
    });

    const baselineHeight = layout.render(80, 24).length;
    reporter.showInteractionError(new Error("Session is locked."));
    const withNotice = layout.render(80, 24).map(stripAnsi);

    expect(withNotice).toHaveLength(baselineHeight);
    expect(withNotice.indexOf("Session is locked.")).toBeGreaterThan(withNotice.indexOf("› demo"));
    expect(transcript.render(80)).toEqual([]);
    reporter.dispose();
  });
});

type AppInternals = {
  transcript: { render: (width: number) => string[] };
  editor: { render: (width: number) => string[]; setText: (text: string) => void };
  status: { startRun: () => void };
  handleCommand: (command: { name: "skills" | "fork"; arguments: string; raw: string }) => void;
};

function createStartedApp(launch: { mode?: "clean" } = {}): {
  app: KanaTuiApp;
  internal: AppInternals;
} {
  const options = createTuiAppOptions();
  const app = new KanaTuiApp(() => createTuiAgentStub(), createTerminal(), {
    ...options,
    launch,
  });

  app.start();

  return { app, internal: app as unknown as AppInternals };
}

function renderTranscript(internal: AppInternals): string {
  return stripAnsi(internal.transcript.render(120).join("\n"));
}

function renderEditor(internal: AppInternals): string {
  return stripAnsi(internal.editor.render(120).join("\n"));
}
