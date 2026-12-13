import { describe, expect, test } from "bun:test";
import type { MemoryConsolidationEvent } from "@/kana";
import { KanaTuiApp } from "../../../src/tui/app/app";
import { InteractionErrorReporter } from "../../../src/tui/app/interaction-error-reporter";
import { Transcript } from "../../../src/tui/components";
import { stripAnsi } from "../../../src/tui/render";
import {
  createTerminalStub as createTerminal,
  createTuiAgentStub,
  createTuiAppOptions,
} from "./app-fixture";

describe("interaction error reporting", () => {
  test("appends interaction and run errors directly to the transcript", () => {
    const transcript = new Transcript();
    const reporter = new InteractionErrorReporter({ transcript });

    reporter.showInteractionError(new Error("Usage: /fork <prompt>"));
    reporter.showRunError(new Error("runtime failure"));

    const rendered = stripAnsi(transcript.render(120).join("\n"));
    expect(rendered).toContain("Usage: /fork <prompt>");
    expect(rendered).toContain("runtime failure");
  });

  test("adds background memory failures through the interaction error path", async () => {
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

    expect(renderTranscript(internal)).toContain(
      "Memory consolidation failed · global · Provider unavailable",
    );
    await app.stop();
  });

  test("reports clean-mode command unavailability in the transcript", () => {
    const internal = createStartedApp({ mode: "clean" });

    internal.handleCommand({ name: "skills", arguments: "", raw: "/skills" });

    expect(renderTranscript(internal)).toContain("Skills are unavailable in clean mode.");
  });

  test("reports slash command usage errors in the transcript", () => {
    const internal = createStartedApp();

    internal.handleCommand({ name: "fork", arguments: "", raw: "/fork" });

    expect(renderTranscript(internal)).toContain("Usage: /fork <prompt>");
  });
});

type AppInternals = {
  transcript: { render: (width: number) => string[] };
  handleCommand: (command: { name: "skills" | "fork"; arguments: string; raw: string }) => void;
};

function createStartedApp(launch: { mode?: "clean" } = {}): AppInternals {
  const options = createTuiAppOptions();
  const app = new KanaTuiApp(() => createTuiAgentStub(), createTerminal(), {
    ...options,
    launch,
  });

  app.start();

  return app as unknown as AppInternals;
}

function renderTranscript(internal: AppInternals): string {
  return stripAnsi(internal.transcript.render(120).join("\n"));
}
