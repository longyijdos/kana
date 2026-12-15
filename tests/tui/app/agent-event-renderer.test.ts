import { describe, expect, spyOn, test } from "bun:test";
import { type AssistantMessage, createMessageIdentity, type UserMessage } from "../../../src/core";
import { AgentEventRenderer } from "../../../src/tui/app/agent-event-renderer";
import { AppLayout } from "../../../src/tui/app/app-layout";
import {
  collectTranscriptToolBlocks,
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
    ],
    [
      "Subagent",
      {
        ...createMessageIdentity({ kind: "subagent_completion" as const, agentId: "agent-1" }),
        role: "user" as const,
        content: "[Subagent completion]\nSubagent finished.",
      },
    ],
    [
      "Agent-scheduled wake",
      {
        ...createMessageIdentity({ kind: "scheduled_input" as const, origin: "agent" as const }),
        role: "user" as const,
        content: "[Scheduled wake event]\nCheck status.",
      },
    ],
  ] satisfies Array<[string, UserMessage]>)(
    "keeps %s turn_input silent during active Working without splitting the work segment",
    (_label, message) => {
      const transcript = new TranscriptComponent();
      const renderer = new AgentEventRenderer({
        transcript,
        tui: { requestRender() {} } as unknown as Tui,
      });

      renderer.handle({ type: "turn_start", turn: 1 });
      renderer.handle({ type: "turn_input", message });

      expect(transcript.children).toHaveLength(1);
      expect(transcript.render(80).map(stripAnsi)).toEqual(["◉ Working (Esc to abort)"]);
    },
  );

  test.each([
    [
      "user-scheduled wake",
      {
        ...createMessageIdentity({ kind: "scheduled_input" as const, origin: "user" as const }),
        role: "user" as const,
        content: "[Scheduled wake event]\nCheck build status.",
      },
      "Scheduled wake: Check build status.",
    ],
    [
      "user task response",
      {
        ...createMessageIdentity({ kind: "user_task_completion" as const, taskId: "task-1" }),
        role: "user" as const,
        content: "[User task update]\nTask task-1 was done by the user.",
      },
      "Task task-1 was done by the user.",
    ],
  ] satisfies Array<[string, UserMessage, string]>)(
    "settles active Working before rendering human-origin %s turn_input",
    (_label, message, expected) => {
      const transcript = new TranscriptComponent();
      const renderer = new AgentEventRenderer({
        transcript,
        tui: { requestRender() {} } as unknown as Tui,
      });

      renderer.handle({ type: "turn_start", turn: 1 });
      renderer.handle({ type: "turn_input", message });

      const rendered = transcript.render(80);
      expect(rendered.map(stripAnsi)).toEqual(["Worked for <1s", "", expected]);
      expect(rendered.at(-1)).toContain(`\x1b[38;2;${tuiTheme.textMuted.join(";")}m`);
    },
  );

  test("appends one provider error after partial assistant output while keeping Worked intact", () => {
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
      smoothTextStreaming: false,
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
    expect(rendered.map(stripAnsi)).toEqual([
      "Worked for <1s",
      "",
      "Partial response",
      "",
      errorMessage,
    ]);
    expect(rendered.at(-1)).toContain(`\x1b[38;2;${tuiTheme.error.join(";")}m`);
    expect(rendered.at(-1)).not.toContain("\x1b[2J");
  });

  test("settles active Working to Worked before appending a provider error", () => {
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
    });

    try {
      renderer.handle({ type: "turn_start", turn: 1 });
      now = 3_000;
      renderer.handle({
        type: "agent_end",
        reason: "error",
        messages: [],
        errorMessage: "Provider timeout",
      });

      expect(transcript.render(80).map(stripAnsi)).toEqual([
        "Worked for 3s",
        "",
        "Provider timeout",
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  test("renders manual context compaction as a persistent transcript marker", () => {
    const transcript = new TranscriptComponent();
    const usages: Array<{ usedTokens: number; limitTokens: number; usedPercent: number }> = [];
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
      updateContextUsage: (usage) => usages.push(usage),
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
    expect(usages).toEqual([{ usedTokens: 14_800, limitTokens: 100_000, usedPercent: 15 }]);
  });

  test("renders automatic compaction as a distinct in-place phase between pre and post work segments", () => {
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
    });

    try {
      renderer.handle({ type: "turn_start", turn: 1 });
      now = 4_000;
      renderer.handle({
        type: "context_compaction_start",
        reason: "threshold",
        estimatedTokens: 82_000,
        contextLimit: 100_000,
      });

      expect(transcript.render(80).map(stripAnsi)).toEqual([
        "Worked for 4s",
        "",
        "◉ Compacting context… (Esc to abort)",
      ]);

      renderer.handle({
        type: "context_compacted",
        reason: "threshold",
        beforeTokens: 82_000,
        estimatedAfterTokens: 18_000,
        compactedMessageCount: 12,
        contextLimit: 100_000,
      });

      expect(transcript.render(80).map(stripAnsi)).toEqual([
        "Worked for 4s",
        "",
        "Context compacted · 82.0k → ~18.0k tokens",
        "",
        "◉ Working (Esc to abort)",
      ]);

      renderer.handle({
        type: "context_compaction_start",
        reason: "threshold",
        estimatedTokens: 85_000,
        contextLimit: 100_000,
      });
      renderer.handle({ type: "agent_end", reason: "aborted", messages: [] });
      expect(transcript.render(80).map(stripAnsi)).toEqual([
        "Worked for 4s",
        "",
        "Context compacted · 82.0k → ~18.0k tokens",
        "",
        "Worked for <1s",
        "",
        "Aborted.",
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  test("preserves LaTeX source for live assistant text when rendering is disabled", () => {
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
      renderLatex: false,
      smoothTextStreaming: false,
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

    expect(transcript.render(80).map(stripAnsi)).toEqual(["Worked for <1s", "", "Result $x^2$"]);
    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
  });

  test("preserves Mermaid source for live assistant text when rendering is disabled", () => {
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
      renderMermaid: false,
      smoothTextStreaming: false,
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

    expect(transcript.render(80).map(stripAnsi)).toEqual([
      "Worked for <1s",
      "",
      "    flowchart LR",
      "      A --> B",
    ]);
    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
  });

  test("catches up buffered text and starts a fresh Working segment when a tool call follows", () => {
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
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
    expect(stripAnsi(transcript.children[1]?.render(500).join("") ?? "")).not.toBe(text);

    renderer.handle({
      type: "message_update",
      message: toolMessage,
      assistantMessageEvent: {
        type: "toolcall_start",
        contentIndex: 1,
        snapshot: toolMessage,
      },
    });

    expect(stripAnsi(transcript.children[0]?.render(80)[0] ?? "")).toBe("Worked for <1s");
    expect(stripAnsi(transcript.children[1]?.render(500).join("") ?? "")).toBe(text);
    expect(stripAnsi(transcript.children[2]?.render(80)[0] ?? "")).toBe("◉ Working (Esc to abort)");
    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
  });

  test("keeps tools above the Working footer and settles each pre-reply work segment separately", () => {
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
      smoothTextStreaming: false,
    });

    try {
      // Segment 1: read + edit across two turns, then assistant reply 1.
      renderer.handle({ type: "turn_start", turn: 1 });
      renderer.handle(toolStart("c-read", "read", { path: "src/a.ts" }));
      now = 2_000;
      renderer.handle(toolEnd("c-read", "read", false));
      renderer.handle({ type: "turn_start", turn: 2 });
      renderer.handle(toolStart("c-edit", "edit", { path: "src/a.ts" }));
      now = 5_000;
      renderer.handle(toolEnd("c-edit", "edit", false));

      expect(transcript.render(100).map(stripAnsi)).toEqual([
        "◆ Read src/a.ts",
        "◆ Edited src/a.ts",
        "◉ Working · 5s (Esc to abort)",
      ]);

      const firstReply: AssistantMessage = {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        content: [{ type: "text", text: "First step done." }],
      };
      renderer.handle({ type: "message_start", message: { ...firstReply, content: [] } });
      renderer.handle({
        type: "message_update",
        message: firstReply,
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "First step done.",
          snapshot: firstReply,
        },
      });
      renderer.handle({ type: "message_end", message: { ...firstReply, stopReason: "toolUse" } });

      // Segment 2: shell test, then assistant reply 2.
      renderer.handle({ type: "turn_start", turn: 3 });
      renderer.handle(toolStart("c-shell", "shell", { command: "bun test" }));
      now = 8_000;
      renderer.handle(toolEnd("c-shell", "shell", false));

      const secondReply: AssistantMessage = {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        content: [{ type: "text", text: "All tests pass." }],
      };
      renderer.handle({ type: "message_start", message: { ...secondReply, content: [] } });
      renderer.handle({
        type: "message_update",
        message: secondReply,
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "All tests pass.",
          snapshot: secondReply,
        },
      });
      renderer.handle({ type: "message_end", message: { ...secondReply, stopReason: "stop" } });
      renderer.handle({ type: "agent_end", reason: "stop", messages: [] });

      expect(transcript.render(100).map(stripAnsi)).toEqual([
        "◆ Read src/a.ts",
        "◆ Edited src/a.ts",
        "Worked for 5s",
        "",
        "First step done.",
        "",
        "◆ Ran bun test",
        "Worked for 3s",
        "",
        "All tests pass.",
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  test("resumes run_code elapsed time after nested approval", () => {
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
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
      now = 15_000;
      expect(stripAnsi(transcript.render(80)[0]!)).toBe("◆ Running code · 2s (Ctrl+O)");
      renderer.handle({ ...pause, type: "tool_execution_resume" });
      now = 16_000;
      expect(stripAnsi(transcript.render(80)[0]!)).toBe("◆ Running code · 3s (Ctrl+O)");
      renderer.handle(pause);
      now = 30_000;
      expect(stripAnsi(transcript.render(80)[0]!)).toBe("◆ Running code · 3s (Ctrl+O)");
      renderer.handle({ ...toolEnd("outer", "run_code", false), durationMs: 3_200 });
      const completed = transcript.render(80);
      expect(stripAnsi(completed[0]!)).toContain("3.2 s");
      renderer.handle({ ...pause, type: "tool_execution_resume" });
      now = 60_000;
      expect(stripAnsi(transcript.render(80)[0]!)).toBe(stripAnsi(completed[0]!));
      expect(transcript.children).toHaveLength(1);
    } finally {
      renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
      clock.mockRestore();
    }
  });

  test("hides nested tool events without changing the outer block", () => {
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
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
    expect(stripAnsi(transcript.render(80).join("\n"))).not.toContain("hidden partial output");

    renderer.handle(toolEnd("outer", "run_code", false));
    const completed = transcript.render(80);
    renderer.handle({ ...toolStart("late", "shell"), parentToolCallId: "outer" });
    renderer.handle({ ...toolEnd("late", "shell", true), parentToolCallId: "outer" });
    expect(transcript.render(80)).toEqual(completed);

    renderer.handle(toolStart("direct", "read"));
    renderer.handle(toolEnd("direct", "read", false));
    expect(transcript.children).toHaveLength(1);
    expect(collectTranscriptToolBlocks(transcript)).toHaveLength(2);
    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
  });

  test("renders hosted web search alongside local tools inside one ToolGroupBlock", () => {
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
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
    renderer.handle(toolStart("call-local-read", "read", { path: "src/app.ts" }));
    renderer.handle(toolEnd("call-local-read", "read", false));
    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });

    expect(transcript.children).toHaveLength(1);
    expect(transcript.render(100).map(stripAnsi)).toEqual([
      "◆ Searched the web · kana tui",
      "◆ Read src/app.ts",
      "Worked for <1s",
    ]);
    expect(collectTranscriptToolBlocks(transcript)).toHaveLength(1);
  });

  test("stops an unfinished hosted tool timer and settles Working to Aborted on cancellation", () => {
    let now = 0;
    const dateNow = spyOn(Date, "now").mockImplementation(() => now);
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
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

      renderer.handle({ type: "message_end", message: cancelledMessage });
      renderer.handle({ type: "agent_end", reason: "aborted", messages: [] });
      now = 7_000;

      expect(transcript.render(80).map(stripAnsi)).toEqual([
        "◆ Web search stopped",
        "Worked for 2s",
        "",
        "Aborted.",
      ]);
    } finally {
      dateNow.mockRestore();
    }
  });

  test("appends Aborted after partial streaming text when aborted mid-reply", () => {
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
      smoothTextStreaming: false,
    });
    const reply: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [{ type: "text", text: "Halfway through..." }],
    };

    renderer.handle({ type: "message_start", message: { ...reply, content: [] } });
    renderer.handle({
      type: "message_update",
      message: reply,
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "Halfway through...",
        snapshot: reply,
      },
    });
    renderer.handle({ type: "message_end", message: { ...reply, stopReason: "aborted" } });
    renderer.handle({ type: "agent_end", reason: "aborted", messages: [] });

    expect(transcript.render(80).map(stripAnsi)).toEqual([
      "Worked for <1s",
      "",
      "Halfway through...",
      "",
      "Aborted.",
    ]);
  });

  test("renders concise transcript notices for length and turn_limit terminal reasons", () => {
    for (const [reason, expected] of [
      ["length", "Stopped · reached output length limit."],
      ["turn_limit", "Stopped · reached turn limit."],
    ] as const) {
      const transcript = new TranscriptComponent();
      const renderer = new AgentEventRenderer({
        transcript,
        tui: { requestRender() {} } as unknown as Tui,
      });

      renderer.handle({ type: "turn_start", turn: 1 });
      renderer.handle({ type: "agent_end", reason, messages: [] });

      expect(transcript.render(80).map(stripAnsi)).toEqual(["Worked for <1s", "", expected]);
    }
  });

  test("shows provider retry countdown in place, restores Working, and settles cleanly on abort", () => {
    let now = 1_000;
    const dateNow = spyOn(Date, "now").mockImplementation(() => now);
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
    });

    try {
      renderer.handle({ type: "turn_start", turn: 1 });
      expect(transcript.children).toHaveLength(1);
      expect(transcript.render(80).map(stripAnsi)).toEqual(["◉ Working (Esc to abort)"]);

      renderer.handle({
        type: "model_retry_start",
        attempt: 1,
        maxRetries: 5,
        delayMs: 4_000,
        reason: "Rate limited (429)",
      });
      expect(transcript.children).toHaveLength(1);
      expect(transcript.render(80).map(stripAnsi)).toEqual([
        "◉ Retrying 1/5 in 4s · Rate limited (429) (Esc to abort)",
      ]);

      now = 3_000;
      expect(transcript.render(80).map(stripAnsi)).toEqual([
        "◉ Retrying 1/5 in 2s · Rate limited (429) (Esc to abort)",
      ]);

      now = 5_000;
      renderer.handle({ type: "model_retry_end", attempt: 1 });
      expect(transcript.children).toHaveLength(1);
      expect(transcript.render(80).map(stripAnsi)).toEqual(["◉ Working · 4s (Esc to abort)"]);

      renderer.handle({
        type: "model_retry_start",
        attempt: 2,
        maxRetries: 5,
        delayMs: 8_000,
        reason: "Service unavailable (503)",
      });
      now = 7_000;
      renderer.handle({ type: "agent_end", reason: "aborted", messages: [] });
      expect(transcript.render(80).map(stripAnsi)).toEqual(["Worked for 6s", "", "Aborted."]);
    } finally {
      dateNow.mockRestore();
    }
  });

  test("starts one Working timer at turn start and keeps it through adjacent thinking and tool streaming", () => {
    let now = 0;
    const dateNow = spyOn(Date, "now").mockImplementation(() => now);
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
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
      expect(stripAnsi(transcript.render(80)[0] ?? "")).toBe("◉ Working (Esc to abort)");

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
      expect(stripAnsi(transcript.render(80)[0] ?? "")).toBe("◉ Working · 2s (Esc to abort)");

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
      expect(stripAnsi(transcript.render(80)[0] ?? "")).toBe("◉ Working · 3s (Esc to abort)");

      now = 4_000;
      renderer.handle({
        type: "message_update",
        message: toolMessage,
        assistantMessageEvent: {
          type: "toolcall_start",
          contentIndex: 2,
          snapshot: toolMessage,
        },
      });
      expect(transcript.children).toHaveLength(1);
      expect(stripAnsi(transcript.render(80)[0] ?? "")).toBe("◉ Working · 4s (Esc to abort)");
    } finally {
      renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
      dateNow.mockRestore();
    }
  });

  test("pauses Working elapsed time during tool approval and resumes once execution starts", () => {
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
    });
    const toolCall = {
      type: "tool_call" as const,
      id: "call-approval-pause",
      name: "shell",
      args: { command: "pwd" },
    };
    const message: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [toolCall],
    };

    try {
      renderer.handle({ type: "turn_start", turn: 1 });
      renderer.handle({ type: "message_start", message: { ...message, content: [] } });
      renderer.handle({
        type: "message_update",
        message,
        assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, snapshot: message },
      });

      now = 2_000;
      renderer.prepareForToolInteraction();
      expect(stripAnsi(transcript.render(80)[0] ?? "")).toBe("◉ Working · 2s");

      // Waiting 30 seconds for user approval must not inflate Working time.
      now = 32_000;
      expect(stripAnsi(transcript.render(80)[0] ?? "")).toBe("◉ Working · 2s");

      renderer.handle(toolStart(toolCall.id, toolCall.name, toolCall.args));
      now = 34_000;
      expect(stripAnsi(transcript.render(80)[1] ?? "")).toBe("◉ Working · 4s (Esc to abort)");

      renderer.handle(toolEnd(toolCall.id, toolCall.name, false));
      renderer.handle({ type: "agent_end", reason: "stop", messages: [] });
      expect(stripAnsi(transcript.render(80)[1] ?? "")).toBe("Worked for 4s");
    } finally {
      clock.mockRestore();
    }
  });

  test("materializes a terminal block on denial without a start event", () => {
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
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
  });

  test("keeps total layout height flat across back-to-back collapsed tool turns", () => {
    const transcript = new TranscriptComponent();
    const layout = new AppLayout({
      main: transcript,
      bottom: { render: () => ["editor", "status"] },
    });
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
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
      renderer.handle(toolStart(toolCall.id, toolCall.name, toolCall.args));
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

  test("preserves text-before-web-search order even when text arrives without text_delta", () => {
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
      smoothTextStreaming: true,
    });
    const base = { ...messageIdentityForTest("assistant"), role: "assistant" as const };
    const textOnly: AssistantMessage = {
      ...base,
      content: [{ type: "text", text: "Checking the docs now." }],
    };
    const textAndSearch: AssistantMessage = {
      ...base,
      content: [
        { type: "text", text: "Checking the docs now." },
        {
          type: "hosted_tool",
          id: "ws-1",
          name: "web_search",
          status: "completed",
          action: { type: "search", query: "docs" },
        },
      ],
    };

    renderer.handle({ type: "message_start", message: { ...base, content: [] } });
    renderer.handle({
      type: "message_update",
      message: textOnly,
      assistantMessageEvent: {
        type: "text_end",
        contentIndex: 0,
        content: "Checking the docs now.",
        snapshot: textOnly,
      },
    });
    renderer.handle({
      type: "message_update",
      message: textAndSearch,
      assistantMessageEvent: {
        type: "hosted_tool_start",
        contentIndex: 1,
        snapshot: textAndSearch,
      },
    });
    renderer.handle({ type: "message_end", message: { ...textAndSearch, stopReason: "stop" } });
    renderer.handle({ type: "agent_end", reason: "stop", messages: [] });

    const lines = transcript.render(80).map(stripAnsi);
    expect(lines.indexOf("Checking the docs now.")).toBeGreaterThan(-1);
    expect(lines.indexOf("◆ Searched the web · docs")).toBeGreaterThan(
      lines.indexOf("Checking the docs now."),
    );
  });

  test("keeps Working paused while a sibling parallel tool is still waiting for approval", () => {
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
    });

    try {
      renderer.handle({ type: "turn_start", turn: 1 });
      renderer.prepareForToolInteraction("call-1");
      renderer.prepareForToolInteraction("call-2");

      // Approving call-1 starts and finishes it while call-2 is still awaiting approval.
      renderer.finishToolInteraction("call-1");
      renderer.handle(toolStart("call-1", "read", { path: "src/a.ts" }));
      renderer.handle(toolEnd("call-1", "read", false));

      now = 5_000;
      expect(transcript.render(80).map(stripAnsi).at(-1)).toBe("◉ Working");

      // Approving call-2 clears the last pending approval and resumes Working.
      renderer.finishToolInteraction("call-2");
      renderer.handle(toolStart("call-2", "read", { path: "src/b.ts" }));
      renderer.handle(toolEnd("call-2", "read", false));
      now = 5_200;
      renderer.handle({ type: "agent_end", reason: "stop", messages: [] });

      expect(transcript.render(80).map(stripAnsi).at(-1)).toBe("Worked for <1s");
    } finally {
      clock.mockRestore();
    }
  });

  test("allows smooth text streaming to unfold after normal stop without flushing immediately", async () => {
    const transcript = new TranscriptComponent();
    const renderer = new AgentEventRenderer({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
      smoothTextStreaming: true,
    });
    const fullText = "A".repeat(120);
    const message: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [{ type: "text", text: fullText }],
    };

    renderer.handle({ type: "message_start", message: { ...message, content: [] } });
    renderer.handle({
      type: "message_update",
      message,
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: fullText,
        snapshot: message,
      },
    });
    renderer.handle({ type: "message_end", message: { ...message, stopReason: "stop" } });
    renderer.handle({ type: "agent_end", reason: "stop", messages: [message] });
    renderer.finishRun(false);

    const immediate = stripAnsi(transcript.render(200).join("\n"));
    expect(immediate).not.toContain(fullText);

    await new Promise((resolve) => setTimeout(resolve, 60));
    const mid = stripAnsi(transcript.render(200).join("\n"));
    expect(mid.length).toBeGreaterThan(immediate.length);

    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (stripAnsi(transcript.render(200).join("\n")).includes(fullText)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(stripAnsi(transcript.render(200).join("\n"))).toContain(fullText);
  });
});

function toolStart(toolCallId: string, toolName: string, args: unknown = {}) {
  return {
    type: "tool_execution_start" as const,
    toolCallId,
    toolName,
    args,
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
