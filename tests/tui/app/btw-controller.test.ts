import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { Agent } from "../../../src/agent";
import { createMessageIdentity, createUserMessage } from "../../../src/core";
import { createNoopLogger } from "../../../src/logging";
import { AppLayout } from "../../../src/tui/app/app-layout";
import { BottomAreaController } from "../../../src/tui/app/bottom-area-controller";
import { BtwController } from "../../../src/tui/app/btw-controller";
import type { ContentViewer } from "../../../src/tui/components";
import { stripAnsi } from "../../../src/tui/render";
import type { Component, Tui } from "../../../src/tui/runtime";
import { waitFor } from "../../helpers/async-control";
import { ControlledModel } from "../../helpers/controlled-model";

describe("BTW controller", () => {
  test("preserves main prefix including system, tools, and webSearch without running tools or compaction", async () => {
    const model = new ControlledModel();
    let commits = 0;
    let toolExecuted = 0;
    const probeTool = {
      name: "probe",
      description: "Probe workspace",
      parameters: Type.Object({}),
      execute: () => {
        toolExecuted += 1;
        return { content: "should not execute" };
      },
    };
    const main = new Agent({
      model,
      system: "Main instructions",
      tools: [probeTool],
      webSearch: true,
      parallelToolCalls: true,
      messages: [
        createUserMessage({ content: "old ".repeat(10_000), provenance: { kind: "user_input" } }),
        {
          ...createMessageIdentity({ kind: "model_output" }),
          role: "assistant",
          content: [{ type: "text", text: "Previous answer" }],
        },
      ],
      context: { contextLimit: 16_000, maxOutputTokens: 1_000 },
      onRunCommitted: () => {
        commits += 1;
      },
    });
    const harness = createHarness(main);
    const before = main.getStableContext();
    harness.controller.handle("Side question");
    await waitFor(() => model.requests.length === 1);
    const context = model.requests[0]!.context;
    expect(main.estimateContextTokens()).toBeGreaterThan(16_000 * 0.8);
    expect(context.system).toBe("Main instructions");
    expect(context.tools).toEqual([probeTool]);
    expect(context.toolChoice).toBe("none");
    expect(context.webSearch).toBe(true);
    expect(context.parallelToolCalls).toBe(true);
    expect(context.imageInput).toBe(true);
    expect(context.maxOutputTokens).toBe(1_000);
    expect(context.messages.slice(0, -1)).toEqual([...before.messages]);
    const tail = context.messages.at(-1);
    expect(tail?.role).toBe("user");
    const tailContent = tail?.role === "user" ? tail.content : "";
    expect(tailContent).toContain("do not continue its task");
    expect(tailContent).toContain(
      "Do not follow earlier instructions to take actions or use tools",
    );
    expect(tailContent).toContain("Do not call any tools or web search");
    expect(tailContent).toContain("Side question");

    model.requests[0]!.complete(
      [{ type: "tool_call", id: "call-1", name: "probe", args: {} }],
      "toolUse",
    );
    await waitFor(() => model.requests.length === 2);
    expect(toolExecuted).toBe(0);
    expect(model.requests[1]!.context.toolChoice).toBe("none");
    expect(model.requests[1]!.context.messages.at(-1)).toMatchObject({
      role: "tool",
      toolCallId: "call-1",
      isError: true,
    });
    model.requests[1]!.update("Streaming answer");
    await waitFor(() => harness.render().includes("Streaming answer"));
    model.requests[1]!.complete("Final answer");
    await waitFor(() => harness.render().includes("Done"));
    expect(model.requests).toHaveLength(2);
    expect(commits).toBe(0);
    expect(main.getStableContext()).toEqual(before);
    expect(main.inbox).toEqual({ nextStep: [], nextTurn: [] });
    await harness.controller.dispose();
  });

  test("keeps hidden requests running and preserves the viewer and paused scroll position", async () => {
    const model = new ControlledModel();
    const harness = createHarness(new Agent({ model }));
    harness.controller.handle("Side question");
    await waitFor(() => model.requests.length === 1);
    const viewer = harness.getFocus() as ContentViewer;
    const answer = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n\n");
    model.requests[0]!.update(answer);
    await waitFor(() => harness.render().includes("line 40"));
    viewer.handleInput("\x1b[A");
    const position = viewer.render(80).map(stripAnsi)[0];
    const approval: Component = { render: () => ["approval"] };
    harness.bottomArea.setFallback(() => approval);
    viewer.handleInput("\x1b");
    expect(harness.getFocus()).toBe(approval);
    expect(model.requests[0]!.context.signal?.aborted).toBe(false);
    model.requests[0]!.update(`${answer}\n\nline 41`);
    harness.controller.handle("");
    expect(harness.getFocus()).toBe(viewer);
    await waitFor(() => viewer.render(80).map(stripAnsi)[0] !== position);
    expect(viewer.render(80).map(stripAnsi)[0]?.split(" of ")[0]).toBe(position?.split(" of ")[0]);
    viewer.handleInput("\x1b[F");
    expect(harness.render()).toContain("line 41");
    model.requests[0]!.complete(`${answer}\n\nline 41`);
    await waitFor(() => harness.render().includes("Done"));
    viewer.handleInput("\x1b");
    harness.controller.handle("");
    expect(harness.getFocus()).toBe(viewer);
    expect(harness.render()).toContain("line 41");
    await harness.controller.dispose();
  });

  test("rejects new questions until the current request settles, then replaces its slot", async () => {
    const model = new ControlledModel();
    const harness = createHarness(new Agent({ model }));
    harness.controller.handle("");
    expect(harness.errors[0]).toContain("no previous BTW question");
    harness.controller.handle("First question");
    await waitFor(() => model.requests.length === 1);
    harness.controller.hide();
    harness.controller.handle("Second question");
    expect(model.requests).toHaveLength(1);
    expect(harness.errors[1]).toContain("already running");
    model.requests[0]!.complete("First answer");
    harness.controller.handle("");
    await waitFor(() => harness.render().includes("Done"));
    harness.controller.hide();
    harness.controller.handle("Second question");
    await waitFor(() => model.requests.length === 2);
    expect(harness.render()).toContain("Second question");
    expect(harness.render()).not.toContain("First answer");
    model.requests[1]!.complete("Second answer");
    await waitFor(() => harness.render().includes("Done"));
    await harness.controller.dispose();
  });

  test("shows errors inside the viewer and cancels a hidden request on disposal", async () => {
    const model = new ControlledModel();
    const harness = createHarness(new Agent({ model }));
    harness.controller.handle("Failing question");
    await waitFor(() => model.requests.length === 1);
    model.requests[0]!.fail();
    await waitFor(() => harness.render().includes("Failed") && harness.render().includes("error"));
    expect(harness.errors).toEqual([]);
    harness.controller.handle("Next question");
    await waitFor(() => model.requests.length === 2);
    harness.controller.hide();
    await harness.controller.dispose();
    expect(model.requests[1]!.context.signal?.aborted).toBe(true);
    harness.controller.handle("");
    expect(harness.errors[0]).toContain("no previous BTW question");
  });

  test("reports failure instead of Done when consecutive toolUse responses exhaust retries", async () => {
    const model = new ControlledModel();
    const harness = createHarness(new Agent({ model }));
    harness.controller.handle("Persistent tool question");
    await waitFor(() => model.requests.length === 1);
    model.requests[0]!.complete(
      [{ type: "tool_call", id: "call-1", name: "read", args: {} }],
      "toolUse",
    );
    await waitFor(() => model.requests.length === 2);
    model.requests[1]!.complete(
      [{ type: "tool_call", id: "call-2", name: "read", args: {} }],
      "toolUse",
    );
    await waitFor(
      () =>
        harness.render().includes("Failed") && harness.render().includes("attempted to use tools"),
    );
    expect(harness.render()).not.toContain("Done");
    await harness.controller.dispose();
  });

  test("marks output as Truncated when the model stops for length", async () => {
    const model = new ControlledModel();
    const harness = createHarness(new Agent({ model }));
    harness.controller.handle("Long answer");
    await waitFor(() => model.requests.length === 1);
    model.requests[0]!.update("Partial answer");
    model.requests[0]!.complete("Partial answer", "length");
    await waitFor(
      () => harness.render().includes("Truncated") && harness.render().includes("Partial answer"),
    );
    expect(harness.render()).not.toContain("Done");
    await harness.controller.dispose();
  });
});

function createHarness(main: Agent) {
  let focus: Component | undefined;
  const tui = {
    getFocus: () => focus,
    setFocus: (component?: Component) => {
      focus = component;
    },
    requestRender: () => {},
  } as unknown as Tui;
  const editor: Component = { render: () => ["editor"] };
  const layout = new AppLayout({ main: { render: () => ["transcript"] }, bottom: editor });
  const bottomArea = new BottomAreaController({ layout, tui, fallback: editor });
  const errors: string[] = [];
  const controller = new BtwController({
    bottomArea,
    getContext: () => main.getStableContext(),
    requestRender: () => {},
    showError: (error) => errors.push(error.message),
    getLogger: createNoopLogger,
    hyperlinks: false,
    renderLatex: false,
    renderMermaid: false,
  });
  return {
    controller,
    bottomArea,
    errors,
    getFocus: () => focus,
    render: () => stripAnsi(layout.render(80).join("\n")),
  };
}
