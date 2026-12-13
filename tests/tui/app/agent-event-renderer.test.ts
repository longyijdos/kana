import { describe, expect, spyOn, test } from "bun:test";
import { type AssistantMessage, createMessageIdentity, type UserMessage } from "../../../src/core";
import { AgentEventRenderer } from "../../../src/tui/app/agent-event-renderer";
import { AppLayout } from "../../../src/tui/app/app-layout";
import type { RunPhase } from "../../../src/tui/app/status-phase";
import {
  collectTranscriptToolBlocks,
  LiveActivityDock,
  type StatusLineState,
  type Transcript,
  Transcript as TranscriptComponent,
} from "../../../src/tui/components";
import { stripAnsi } from "../../../src/tui/render";
import type { Tui } from "../../../src/tui/runtime";
import { tuiTheme } from "../../../src/tui/theme";
import { messageIdentityForTest } from "../../helpers/messages";

describe("AgentEventRenderer", () => {
  test.each([
    [
      "Background Job",
      {
        ...createMessageIdentity({ kind: "job_completion" as const, jobId: "job-1" }),
        role: "user" as const,
        content: "[Background Job completion]\nJob finished.",
      },
      "Job finished.",
    ],
    [
      "Subagent",
      {
        ...createMessageIdentity({ kind: "subagent_completion" as const, agentId: "agent-1" }),
        role: "user" as const,
        content: "[Subagent completion]\nSubagent finished.",
      },
      "Subagent finished.",
    ],
  ] satisfies Array<[string, UserMessage, string]>)(
    "renders live %s completion as muted automatic input",
    (_label, message, expected) => {
      const transcript = new TranscriptComponent();
      const renderer = new AgentEventRenderer({
        transcript,
        tui: { requestRender() {} } as unknown as Tui,
        updateStatus() {},
      });

      renderer.handle({ type: "turn_input", message });

      const rendered = transcript.render(80);
      expect(rendered.map(stripAnsi)).toEqual([expected]);
      expect(rendered[0]).toContain(`\x1b[38;2;${tuiTheme.textMuted.join(";")}m`);
    },
  );

  test("appends one provider error after partial assistant output", () => {
    const transcript = new TranscriptComponent();
    const phases: RunPhase[] = [];
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
      smoothTextStreaming: false,
      updateStatus: (phase) => phases.push(phase),
    });
    const message: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [],
    };
    const partial: AssistantMessage = {
      ...message,
      content: [{ type: "text", text: "Partial response" }],
      stopReason: "error",
    };
    const errorMessage = "Provider HTTP 429: quota reached";

    renderer.handle({ type: "message_start", message });
    renderer.handle({ type: "message_end", message: partial });
    renderer.handle({
      type: "agent_end",
      reason: "error",
      messages: [partial],
      errorMessage: `\x1b[2J${errorMessage}`,
    });

    const rendered = transcript.render(80);
    expect(rendered.map(stripAnsi)).toEqual(["Partial response", "", errorMessage]);
    expect(rendered.at(-1)).toContain(`\x1b[38;2;${tuiTheme.error.join(";")}m`);
    expect(rendered.at(-1)).not.toContain("\x1b[2J");
    expect(phases.at(-1)).toBe("error");
  });

  test("renders manual context compaction as a persistent transcript marker", () => {
    const transcript = new TranscriptComponent();
    const statuses: Array<{ phase: RunPhase; contextUsedPercent?: number }> = [];
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
      updateStatus: (phase, extra = {}) => {
        statuses.push({
          phase,
          contextUsedPercent: extra.contextUsedPercent,
        });
      },
    });

    renderer.handle({
      type: "context_compaction_start",
      reason: "manual",
      estimatedTokens: 60_800,
      contextLimit: 100_000,
    });
    renderer.handle({
      type: "context_compacted",
      reason: "manual",
      beforeTokens: 60_800,
      estimatedAfterTokens: 14_800,
      compactedMessageCount: 20,
      contextLimit: 100_000,
    });

    expect(stripAnsi(transcript.render(80).join("\n"))).toContain(
      "Context compacted · 60.8k → ~14.8k tokens",
    );
    expect(statuses).toEqual([
      { phase: "compacting", contextUsedPercent: undefined },
      { phase: "done", contextUsedPercent: 15 },
    ]);
  });

  test("preserves LaTeX source for live assistant text when rendering is disabled", () => {
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: {
        requestRender() {},
      } as unknown as Tui,
      renderLatex: false,
      smoothTextStreaming: false,
      updateStatus() {},
    });
    const message: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [{ type: "text", text: "Result $x^2$" }],
    };

    renderer.handle({
      type: "message_start",
      message: { ...messageIdentityForTest("assistant"), role: "assistant", content: [] },
    });
    renderer.handle({
      type: "message_update",
      message,
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "Result $x^2$",
        snapshot: message,
      },
    });

    expect(transcript.render(80).map(stripAnsi)).toEqual(["Result $x^2$"]);
    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
  });

  test("preserves Mermaid source for live assistant text when rendering is disabled", () => {
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: {
        requestRender() {},
      } as unknown as Tui,
      renderMermaid: false,
      smoothTextStreaming: false,
      updateStatus() {},
    });
    const text = ["```mermaid", "flowchart LR", "  A --> B", "```"].join("\n");
    const message: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [{ type: "text", text }],
    };

    renderer.handle({
      type: "message_start",
      message: { ...messageIdentityForTest("assistant"), role: "assistant", content: [] },
    });
    renderer.handle({
      type: "message_update",
      message,
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: text,
        snapshot: message,
      },
    });

    expect(transcript.render(80).map(stripAnsi)).toEqual(["    flowchart LR", "      A --> B"]);
    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
  });

  test("catches up buffered text before showing a tool call", () => {
    const transcript = new TranscriptComponent();
    const activityDock = new LiveActivityDock();
    const renderer = new AgentEventRenderer({
      transcript,
      activityDock,
      tui: {
        requestRender() {},
      } as unknown as Tui,
      updateStatus() {},
    });
    const text = "buffered assistant text ".repeat(8).trim();
    const textMessage: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [{ type: "text", text }],
    };
    const toolCall = {
      type: "tool_call" as const,
      id: "call-buffered",
      name: "read",
      args: { path: "AGENTS.md" },
    };
    const toolMessage: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [...textMessage.content, toolCall],
    };

    renderer.handle({
      type: "message_start",
      message: { ...messageIdentityForTest("assistant"), role: "assistant", content: [] },
    });
    renderer.handle({
      type: "message_update",
      message: textMessage,
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: text,
        snapshot: textMessage,
      },
    });
    expect(stripAnsi(transcript.children[0]?.render(500).join("") ?? "")).not.toBe(text);

    renderer.handle({
      type: "message_update",
      message: toolMessage,
      assistantMessageEvent: {
        type: "toolcall_start",
        contentIndex: 1,
        snapshot: toolMessage,
      },
    });

    expect(stripAnsi(transcript.children[0]?.render(500).join("") ?? "")).toBe(text);
    expect(transcript.children).toHaveLength(1);
    expect(stripAnsi(activityDock.render(80)[0] ?? "")).toBe(
      "◉ Preparing tools · 0s (Esc to abort)",
    );
    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
  });

  test("aggregates streamed tool preparation in the dock until individual tools start", () => {
    const transcript = new TranscriptComponent();
    const activityDock = new LiveActivityDock();
    const renderer = new AgentEventRenderer({
      transcript,
      activityDock,
      tui: {
        requestRender() {},
      } as unknown as Tui,
      updateStatus() {},
    });
    const firstToolCall = {
      type: "tool_call" as const,
      id: "call-read",
      name: "read",
      args: { path: "src/tools/read.ts" },
    };
    const secondToolCall = {
      type: "tool_call" as const,
      id: "call-grep",
      name: "grep",
      args: { pattern: "ToolCallBlock", path: "src" },
    };
    const firstMessage: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [firstToolCall],
    };
    const completeMessage: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [firstToolCall, secondToolCall],
    };

    renderer.handle({
      type: "message_start",
      message: { ...messageIdentityForTest("assistant"), role: "assistant", content: [] },
    });
    renderer.handle({
      type: "message_update",
      message: firstMessage,
      assistantMessageEvent: {
        type: "toolcall_start",
        contentIndex: 0,
        snapshot: firstMessage,
      },
    });
    renderer.handle({
      type: "message_update",
      message: completeMessage,
      assistantMessageEvent: {
        type: "toolcall_start",
        contentIndex: 1,
        snapshot: completeMessage,
      },
    });

    expect(transcript.children).toHaveLength(0);
    expect(stripAnsi(activityDock.render(120).join("\n"))).toContain("◉ Preparing tools · 0s");
    expect(stripAnsi(transcript.render(120).join("\n"))).not.toContain("src/tools/read.ts");

    renderer.handle({
      type: "message_end",
      message: { ...completeMessage, stopReason: "toolUse" },
    });
    renderer.handle({
      type: "tool_execution_start",
      toolCallId: firstToolCall.id,
      toolName: firstToolCall.name,
      args: firstToolCall.args,
    });

    expect(transcript.children).toHaveLength(1);
    expect(stripAnsi(activityDock.render(120).join("\n"))).toContain("◉ Running read · 0s");
    expect(stripAnsi(transcript.render(120).join("\n"))).toContain("src/tools/read.ts");

    renderer.handle({
      type: "tool_execution_start",
      toolCallId: secondToolCall.id,
      toolName: secondToolCall.name,
      args: secondToolCall.args,
    });
    expect(transcript.children).toHaveLength(1);
    expect(collectTranscriptToolBlocks(transcript)).toHaveLength(2);

    renderer.handle(toolEnd(firstToolCall.id, firstToolCall.name, false));
    renderer.handle(toolEnd(secondToolCall.id, secondToolCall.name, false));
    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
  });

  test("keeps parallel tools aggregated until all finish and retains error status", () => {
    const statuses: Array<{ phase: RunPhase; activeTool?: string }> = [];
    const renderer = new AgentEventRenderer({
      transcript: new TranscriptComponent() as Transcript,
      tui: {
        requestRender() {},
      } as unknown as Tui,
      updateStatus: (phase, extra: Partial<StatusLineState> = {}) => {
        statuses.push({
          phase,
          activeTool: extra.activeTool,
        });
      },
    });

    renderer.handle(toolStart("call-1", "read"));
    renderer.handle(toolStart("call-2", "read"));
    renderer.handle(toolStart("call-3", "grep"));

    expect(statuses.at(-1)).toEqual({
      phase: "tool",
      activeTool: "read +2",
    });

    renderer.handle(toolEnd("call-2", "read", true));

    expect(statuses.at(-1)).toEqual({
      phase: "error",
      activeTool: "read +1",
    });

    renderer.handle(toolEnd("call-1", "read", false));
    expect(statuses.at(-1)).toEqual({
      phase: "error",
      activeTool: "grep",
    });

    renderer.handle(toolEnd("call-3", "grep", false));
    expect(statuses.at(-1)).toEqual({
      phase: "error",
      activeTool: undefined,
    });

    renderer.handle({
      type: "agent_end",
      reason: "stop",
      messages: [],
    });
  });

  test("resumes run_code elapsed time and status after nested approval", () => {
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const transcript = new TranscriptComponent();
    let activeTool: string | undefined;
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
      updateStatus: (_phase, extra = {}) => {
        activeTool = extra.activeTool;
      },
    });
    const pause = {
      type: "tool_execution_pause" as const,
      toolCallId: "outer",
      toolName: "run_code",
      reason: "approval" as const,
    };
    try {
      renderer.handle(toolStart("outer", "run_code"));
      now = 2_000;
      renderer.handle(pause);
      activeTool = "shell";
      now = 15_000;
      expect(stripAnsi(transcript.render(80)[0]!)).toBe("◆ Running code · 2s (Ctrl+O · Esc)");
      renderer.handle({ ...pause, type: "tool_execution_resume" });
      expect(activeTool).toBe("run_code");
      now = 16_000;
      expect(stripAnsi(transcript.render(80)[0]!)).toBe("◆ Running code · 3s (Ctrl+O · Esc)");
      renderer.handle(pause);
      now = 30_000;
      expect(stripAnsi(transcript.render(80)[0]!)).toBe("◆ Running code · 3s (Ctrl+O · Esc)");
      renderer.handle({ ...toolEnd("outer", "run_code", false), durationMs: 3_200 });
      const completed = transcript.render(80);
      expect(stripAnsi(completed[0]!)).toContain("3.2 s");
      renderer.handle({ ...pause, type: "tool_execution_resume" });
      now = 60_000;
      expect(transcript.render(80)).toEqual(completed);
      expect(activeTool).toBeUndefined();
      expect(transcript.children).toHaveLength(1);
    } finally {
      renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
      clock.mockRestore();
    }
  });

  test("hides nested tool events without changing the outer block or error status", () => {
    const transcript = new TranscriptComponent();
    const statuses: Array<{ phase: RunPhase; activeTool?: string }> = [];
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
      updateStatus: (phase, extra = {}) => statuses.push({ phase, activeTool: extra.activeTool }),
    });
    renderer.handle(toolStart("outer", "run_code"));
    renderer.handle({ ...toolStart("inner", "read"), parentToolCallId: "outer" });
    renderer.handle({
      type: "tool_execution_update",
      toolCallId: "inner",
      parentToolCallId: "outer",
      toolName: "read",
      args: {},
      partialResult: "hidden partial output",
    });
    renderer.handle({ ...toolEnd("inner", "read", true), parentToolCallId: "outer" });
    expect(transcript.children).toHaveLength(1);
    expect(statuses).toEqual([{ phase: "tool", activeTool: "run_code" }]);
    expect(stripAnsi(transcript.render(80).join("\n"))).not.toContain("hidden partial output");

    renderer.handle(toolEnd("outer", "run_code", false));
    const completed = transcript.render(80);
    renderer.handle({ ...toolStart("late", "shell"), parentToolCallId: "outer" });
    renderer.handle({ ...toolEnd("late", "shell", true), parentToolCallId: "outer" });
    expect(transcript.render(80)).toEqual(completed);
    expect(statuses.at(-1)).toEqual({ phase: "tool", activeTool: undefined });

    renderer.handle(toolStart("direct", "read"));
    renderer.handle(toolEnd("direct", "read", false));
    expect(transcript.children).toHaveLength(1);
    expect(collectTranscriptToolBlocks(transcript)).toHaveLength(2);
    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
  });

  test("renders hosted web search as provider activity without a local tool block", () => {
    const transcript = new TranscriptComponent();
    const statuses: RunPhase[] = [];
    const renderer = new AgentEventRenderer({
      transcript,
      tui: {
        requestRender() {},
      } as unknown as Tui,
      updateStatus: (phase) => statuses.push(phase),
    });
    const searchingMessage: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [
        {
          type: "hosted_tool",
          id: "web-search-1",
          name: "web_search",
          status: "in_progress",
        },
      ],
    };

    renderer.handle({
      type: "message_start",
      message: { ...messageIdentityForTest("assistant"), role: "assistant", content: [] },
    });
    renderer.handle({
      type: "message_update",
      message: searchingMessage,
      assistantMessageEvent: {
        type: "hosted_tool_start",
        contentIndex: 0,
        snapshot: searchingMessage,
      },
    });

    expect(statuses.at(-1)).toBe("searching");
    expect(transcript.children).toHaveLength(1);
    expect(stripAnsi(transcript.render(100).join("\n"))).toContain("◆ Searching the web");

    renderer.handle({
      type: "message_end",
      message: {
        ...searchingMessage,
        stopReason: "toolUse",
        content: [
          {
            type: "hosted_tool",
            id: "web-search-1",
            name: "web_search",
            status: "completed",
            action: { type: "search", query: "kana tui" },
          },
          {
            type: "tool_call",
            id: "call-local-read",
            name: "read",
            args: { path: "src/app.ts" },
          },
        ],
      },
    });
    renderer.handle({
      type: "tool_execution_start",
      toolCallId: "call-local-read",
      toolName: "read",
      args: { path: "src/app.ts" },
    });
    renderer.handle(toolEnd("call-local-read", "read", false));

    expect(transcript.children).toHaveLength(1);
    expect(transcript.render(100).map(stripAnsi)).toEqual([
      "◆ Searched the web · kana tui",
      "◆ Read src/app.ts",
    ]);
    expect(collectTranscriptToolBlocks(transcript)).toHaveLength(1);

    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
  });

  test("stops an unfinished hosted tool timer when the Agent publishes cancellation", () => {
    let now = 0;
    const dateNow = spyOn(Date, "now").mockImplementation(() => now);
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: {
        requestRender() {},
      } as unknown as Tui,
      updateStatus() {},
    });
    const searchingMessage: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [
        {
          type: "hosted_tool",
          id: "web-search-aborted",
          name: "web_search",
          status: "in_progress",
        },
      ],
    };
    const cancelledMessage: AssistantMessage = {
      ...searchingMessage,
      stopReason: "aborted",
      content: searchingMessage.content.map((content) =>
        content.type === "hosted_tool" ? { ...content, status: "cancelled" } : content,
      ),
    };

    try {
      renderer.handle({
        type: "message_start",
        message: { ...messageIdentityForTest("assistant"), role: "assistant", content: [] },
      });
      renderer.handle({
        type: "message_update",
        message: searchingMessage,
        assistantMessageEvent: {
          type: "hosted_tool_start",
          contentIndex: 0,
          snapshot: searchingMessage,
        },
      });

      now = 2_000;
      expect(stripAnsi(transcript.render(80)[0] ?? "")).toBe(
        "◆ Searching the web (2s) (Esc to abort)",
      );

      renderer.handle({
        type: "message_end",
        message: cancelledMessage,
      });
      renderer.handle({ type: "agent_end", reason: "aborted", messages: [] });
      now = 7_000;

      expect(stripAnsi(transcript.render(80)[0] ?? "")).toBe("◆ Web search stopped");
    } finally {
      renderer.handle({ type: "agent_end", reason: "aborted", messages: [] });
      dateNow.mockRestore();
    }
  });

  test("clears dock preparation without materializing transcript calls when aborted", () => {
    const transcript = new TranscriptComponent();
    const activityDock = new LiveActivityDock();
    const renderer = new AgentEventRenderer({
      transcript,
      activityDock,
      tui: {
        requestRender() {},
      } as unknown as Tui,
      updateStatus() {},
    });
    const toolCall = {
      type: "tool_call" as const,
      id: "call-preparing-aborted",
      name: "edit",
      args: {
        path: "src/app.ts",
      },
    };
    const message: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [toolCall],
    };

    renderer.handle({
      type: "message_start",
      message: { ...messageIdentityForTest("assistant"), role: "assistant", content: [] },
    });
    renderer.handle({
      type: "message_update",
      message,
      assistantMessageEvent: {
        type: "toolcall_start",
        contentIndex: 0,
        snapshot: message,
      },
    });
    renderer.handle({ type: "message_end", message: { ...message, stopReason: "aborted" } });
    renderer.handle({ type: "agent_end", reason: "aborted", messages: [] });

    expect(transcript.render(80)).toEqual([]);
    expect(transcript.children).toHaveLength(0);
    expect(activityDock.render(80)).toEqual([]);
  });

  test("starts one working timer in the dock at turn start and keeps it through adjacent thinking items", () => {
    let now = 0;
    const dateNow = spyOn(Date, "now").mockImplementation(() => now);
    const transcript = new TranscriptComponent();
    const activityDock = new LiveActivityDock(() => now);
    const phases: RunPhase[] = [];
    const renderer = new AgentEventRenderer({
      transcript,
      activityDock,
      tui: {
        requestRender() {},
      } as unknown as Tui,
      updateStatus(phase) {
        phases.push(phase);
      },
    });
    const firstThinking: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [{ type: "thinking", text: "first" }],
    };
    const adjacentThinking: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [...firstThinking.content, { type: "thinking", text: "second" }],
    };
    const toolCall = {
      type: "tool_call" as const,
      id: "call-after-thinking",
      name: "read",
      args: { path: "AGENTS.md" },
    };
    const toolMessage: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [...adjacentThinking.content, toolCall],
    };

    try {
      renderer.handle({ type: "turn_start", turn: 1 });
      expect(stripAnsi(activityDock.render(80)[0] ?? "")).toBe("◉ Working · 0s (Esc to abort)");
      expect(transcript.children).toHaveLength(0);
      expect(phases.at(-1)).toBe("working");

      renderer.handle({
        type: "message_start",
        message: { ...messageIdentityForTest("assistant"), role: "assistant", content: [] },
      });
      renderer.handle({
        type: "message_update",
        message: firstThinking,
        assistantMessageEvent: {
          type: "thinking_start",
          contentIndex: 0,
          snapshot: firstThinking,
        },
      });

      now = 2_000;
      renderer.handle({
        type: "message_update",
        message: firstThinking,
        assistantMessageEvent: {
          type: "thinking_end",
          contentIndex: 0,
          content: "first",
          snapshot: firstThinking,
        },
      });
      expect(stripAnsi(activityDock.render(80)[0] ?? "")).toBe("◉ Working · 2s (Esc to abort)");

      now = 3_000;
      renderer.handle({
        type: "message_update",
        message: adjacentThinking,
        assistantMessageEvent: {
          type: "thinking_start",
          contentIndex: 1,
          snapshot: adjacentThinking,
        },
      });
      expect(stripAnsi(activityDock.render(80)[0] ?? "")).toBe("◉ Working · 3s (Esc to abort)");

      renderer.handle({
        type: "message_update",
        message: toolMessage,
        assistantMessageEvent: {
          type: "toolcall_start",
          contentIndex: 2,
          snapshot: toolMessage,
        },
      });
      expect(stripAnsi(activityDock.render(80)[0] ?? "")).toBe(
        "◉ Preparing tools · 0s (Esc to abort)",
      );
      expect(transcript.children).toHaveLength(0);
    } finally {
      renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
      dateNow.mockRestore();
    }
  });

  test("switches the dock to awaiting approval in place without altering transcript height", () => {
    const transcript = new TranscriptComponent();
    const activityDock = new LiveActivityDock();
    const renderer = new AgentEventRenderer({
      transcript,
      activityDock,
      tui: {
        requestRender() {},
      } as unknown as Tui,
      updateStatus() {},
    });
    const toolCall = {
      type: "tool_call" as const,
      id: "call-approval-freeze",
      name: "shell",
      args: { command: "pwd" },
    };
    const message: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [toolCall],
    };

    renderer.handle({
      type: "message_start",
      message: { ...messageIdentityForTest("assistant"), role: "assistant", content: [] },
    });
    renderer.handle({
      type: "message_update",
      message,
      assistantMessageEvent: {
        type: "toolcall_start",
        contentIndex: 0,
        snapshot: message,
      },
    });

    expect(transcript.children).toHaveLength(0);
    expect(stripAnsi(activityDock.render(120)[0] ?? "")).toBe(
      "◉ Preparing tools · 0s (Esc to abort)",
    );

    renderer.prepareForToolInteraction();

    expect(transcript.children).toHaveLength(0);
    expect(activityDock.render(120).map(stripAnsi)).toEqual(["◉ Waiting for approval"]);

    renderer.handle({
      type: "tool_execution_start",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      args: toolCall.args,
    });

    expect(stripAnsi(activityDock.render(120)[0] ?? "")).toContain("◉ Running shell");
    expect(stripAnsi(transcript.render(120).join("\n"))).toContain("◆ Running");
    expect(transcript.children).toHaveLength(1);

    renderer.handle(toolEnd(toolCall.id, toolCall.name, false));
    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
    expect(activityDock.render(120)).toEqual([]);
  });

  test("materializes a terminal block on denial without a start event", () => {
    const transcript = new TranscriptComponent();
    const activityDock = new LiveActivityDock();
    const renderer = new AgentEventRenderer({
      transcript,
      activityDock,
      tui: {
        requestRender() {},
      } as unknown as Tui,
      updateStatus() {},
    });
    const toolCall = {
      type: "tool_call" as const,
      id: "call-denied",
      name: "write",
      args: { path: "src/new.ts", content: "export {}" },
    };
    const message: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [toolCall],
    };

    renderer.handle({
      type: "message_start",
      message: { ...messageIdentityForTest("assistant"), role: "assistant", content: [] },
    });
    renderer.handle({
      type: "message_update",
      message,
      assistantMessageEvent: {
        type: "toolcall_start",
        contentIndex: 0,
        snapshot: message,
      },
    });
    renderer.prepareForToolInteraction();

    expect(activityDock.render(120).map(stripAnsi)).toEqual(["◉ Waiting for approval"]);

    // Denial/cancel publishes a terminal result without tool_execution_start.
    renderer.handle({
      type: "tool_execution_end",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      result: {},
      isError: true,
    });

    expect(transcript.children).toHaveLength(1);
    expect(collectTranscriptToolBlocks(transcript)).toHaveLength(1);

    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
    expect(activityDock.render(120)).toEqual([]);
  });

  test("keeps total layout height flat across back-to-back collapsed tool turns", () => {
    const transcript = new TranscriptComponent();
    const activityDock = new LiveActivityDock();
    const layout = new AppLayout({
      main: transcript,
      dock: activityDock,
      bottom: { render: () => ["editor", "status"] },
    });
    const renderer = new AgentEventRenderer({
      transcript,
      activityDock,
      tui: { requestRender() {} } as unknown as Tui,
      updateStatus() {},
    });

    const runEditTurn = (turn: number) => {
      const toolCall = {
        type: "tool_call" as const,
        id: `call-turn-${turn}`,
        name: "edit",
        args: { path: `src/f${turn}.ts`, edits: [{ oldText: "a", newText: "b" }] },
      };
      const message: AssistantMessage = {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        content: [toolCall],
      };

      const heights: number[] = [];
      renderer.handle({ type: "turn_start", turn });
      heights.push(layout.render(100, 30).length);
      renderer.handle({ type: "message_start", message: { ...message, content: [] } });
      heights.push(layout.render(100, 30).length);
      renderer.handle({
        type: "message_update",
        message,
        assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, snapshot: message },
      });
      heights.push(layout.render(100, 30).length);
      renderer.handle({ type: "message_end", message: { ...message, stopReason: "toolUse" } });
      heights.push(layout.render(100, 30).length);
      renderer.handle({
        type: "tool_execution_start",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        args: toolCall.args,
      });
      heights.push(layout.render(100, 30).length);
      renderer.handle(toolEnd(toolCall.id, toolCall.name, false));
      heights.push(layout.render(100, 30).length);
      return heights;
    };

    for (let turn = 1; turn <= 4; turn += 1) {
      runEditTurn(turn);
    }

    const steadyHeights = [...runEditTurn(5), ...runEditTurn(6), ...runEditTurn(7)];
    expect(new Set(steadyHeights).size).toBe(1);

    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
  });
});

function toolStart(toolCallId: string, toolName: string) {
  return {
    type: "tool_execution_start" as const,
    toolCallId,
    toolName,
    args: {},
  };
}

function toolEnd(toolCallId: string, toolName: string, isError: boolean) {
  return {
    type: "tool_execution_end" as const,
    toolCallId,
    toolName,
    result: {},
    isError,
  };
}
