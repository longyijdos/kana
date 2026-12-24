import { describe, expect, spyOn, test } from "bun:test";
import { createMessageIdentity, type Message } from "@/core";
import type { KanaSessionTimelineEntry } from "@/kana";
import { addHistoryTimelineToTranscript } from "../../../src/tui/app/history";
import {
  collectTranscriptToolBlocks,
  Transcript,
  WorkingIndicator,
} from "../../../src/tui/components";
import { color, stripAnsi } from "../../../src/tui/render";
import { Tui } from "../../../src/tui/runtime";
import { tuiTheme } from "../../../src/tui/theme";
import { messageIdentityForTest } from "../../helpers/messages";
import { VirtualTerminal } from "../runtime/virtual-terminal";

describe("tui history transcript", () => {
  test("renders restored goal continuations without exposing the internal prompt", () => {
    const transcript = new Transcript();

    addHistoryTimelineToTranscript(
      transcript,
      timelineFromMessages([
        {
          ...createMessageIdentity({
            kind: "goal_continuation",
            goalId: "goal-1",
            round: 3,
          }),
          role: "user",
          content:
            "[Goal continuation]\nContinue the active goal using the authoritative runtime context.",
        },
      ]),
    );

    expect(transcript.render(80).map(stripAnsi)).toEqual(["Goal continuation · round 3"]);
  });

  test("preserves LaTeX source in restored messages when rendering is disabled", () => {
    const transcript = new Transcript();

    addHistoryTimelineToTranscript(
      transcript,
      timelineFromMessages([
        {
          ...messageIdentityForTest("assistant"),
          role: "assistant",
          content: [{ type: "text", text: "Result $x^2$" }],
        },
      ]),
      { renderLatex: false },
    );

    expect(transcript.render(80).map(stripAnsi)).toEqual(["Result $x^2$"]);
  });

  test("preserves Mermaid source in restored messages when rendering is disabled", () => {
    const transcript = new Transcript();

    addHistoryTimelineToTranscript(
      transcript,
      timelineFromMessages([
        {
          ...messageIdentityForTest("assistant"),
          role: "assistant",
          content: [
            {
              type: "text",
              text: ["```mermaid", "flowchart LR", "  A --> B", "```"].join("\n"),
            },
          ],
        },
      ]),
      { renderMermaid: false },
    );

    expect(transcript.render(80).map(stripAnsi)).toEqual(["    flowchart LR", "      A --> B"]);
  });

  test("renders restored user, assistant, and tool messages", () => {
    const transcript = new Transcript();
    const messages: Message[] = [
      {
        ...messageIdentityForTest("user"),
        role: "user",
        content: "show package",
      },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "toolUse",
        content: [
          {
            type: "thinking",
            text: "internal reasoning",
          },
          {
            type: "text",
            text: "I'll inspect it.",
          },
          {
            type: "tool_call",
            id: "call_1",
            name: "read",
            args: {
              path: "package.json",
            },
          },
        ],
      },
      {
        ...messageIdentityForTest("tool"),
        role: "tool",
        toolCallId: "call_1",
        toolName: "read",
        content: "file contents",
        durationMs: 12.5,
        result: {
          path: "package.json",
          content: '{\n  "private": true\n}',
          startLine: 1,
          endLine: 3,
          totalLines: 3,
          truncated: false,
        },
        isError: false,
      },
    ];

    addHistoryTimelineToTranscript(transcript, timelineFromMessages(messages));

    const lines = transcript.render(100).map(stripAnsi);

    expect(lines).toContain("❯ show package");
    expect(lines).toContain("I'll inspect it.");
    expect(lines.some((line) => line.includes("Working ("))).toBe(false);
    expect(lines).toContain("◆ Read package.json (3 lines) · 13 ms");
    expect(lines).not.toContain('  "private": true');
  });

  test("restores view_image results with their dedicated renderer", () => {
    const transcript = new Transcript();
    const messages: Message[] = [
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "call-view",
            name: "view_image",
            args: { path: "artifacts/screenshot.png" },
          },
        ],
      },
      {
        ...messageIdentityForTest("tool"),
        role: "tool",
        toolCallId: "call-view",
        toolName: "view_image",
        content: "Viewed screenshot",
        images: [{ mimeType: "image/png", data: "aW1hZ2U=", width: 1440, height: 832 }],
        result: {
          path: "artifacts/screenshot.png",
          mimeType: "image/png",
          width: 1440,
          height: 832,
          byteSize: 19 * 1024,
        },
        isError: false,
      },
    ];

    addHistoryTimelineToTranscript(transcript, timelineFromMessages(messages));

    const lines = transcript.render(100).map(stripAnsi);
    expect(lines).toContain("◆ Viewed artifacts/screenshot.png (PNG · 1440×832)");
    expect(lines.join("\n")).not.toContain('"byteSize"');
    const detail = collectTranscriptToolBlocks(transcript)[0]
      ?.getToolDetailView()
      .render(100)
      .map(stripAnsi);
    expect(detail).toContain("PNG · 1440×832 · 19 KB");
  });

  test.each(["result", "artifact", "content"] as const)(
    "renders restored tool output with %s as the preferred available source",
    (source) => {
      const transcript = new Transcript();
      const messages: Message[] = [
        {
          ...messageIdentityForTest("assistant"),
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "call-artifact",
              name: "shell",
              args: { command: "generate lots of output" },
            },
          ],
        },
        {
          ...messageIdentityForTest("tool"),
          role: "tool",
          toolCallId: "call-artifact",
          toolName: "shell",
          content: "MODEL_FACING_CONTENT_FALLBACK",
          ...(source === "result"
            ? { result: { stdout: "SAVED_RESULT_OUTPUT", exitCode: 0 } }
            : {}),
          ...(source !== "content"
            ? {
                artifact: {
                  kind: "text" as const,
                  locator: "/tmp/kana-artifacts/session/large-output.txt",
                  byteLength: 83 * 1_024,
                },
              }
            : {}),
          isError: false,
        },
      ];

      addHistoryTimelineToTranscript(transcript, timelineFromMessages(messages));

      const detail = collectTranscriptToolBlocks(transcript)[0]
        ?.getToolDetailView()
        .render(100)
        .map(stripAnsi)
        .join("\n");
      expect(detail?.includes("SAVED_RESULT_OUTPUT")).toBe(source === "result");
      expect(
        detail?.includes("Saved artifact (83 KB): /tmp/kana-artifacts/session/large-output.txt"),
      ).toBe(source === "artifact");
      expect(detail?.includes("MODEL_FACING_CONTENT_FALLBACK")).toBe(source === "content");
    },
  );

  test("uses distinct colors for user input and Markdown headings", () => {
    const transcript = new Transcript();

    addHistoryTimelineToTranscript(
      transcript,
      timelineFromMessages([
        {
          ...messageIdentityForTest("user"),
          role: "user",
          content: "Question",
        },
        {
          ...messageIdentityForTest("assistant"),
          role: "assistant",
          content: [{ type: "text", text: "# Answer" }],
        },
      ]),
    );

    const rendered = transcript.render(100);
    const userLine = rendered.find((line) => stripAnsi(line).includes("❯ Question")) ?? "";
    const headingLine = rendered.find((line) => stripAnsi(line) === "Answer") ?? "";

    expect(tuiTheme.accent).not.toEqual(tuiTheme.heading);
    expect(userLine).toContain(`\x1b[38;2;${tuiTheme.accent.join(";")}m❯ `);
    expect(userLine).not.toContain("\x1b[48;");
    expect(headingLine).toContain(color("Answer", tuiTheme.heading));
  });

  test("renders tool results even when the original tool call is missing", () => {
    const transcript = new Transcript();

    addHistoryTimelineToTranscript(
      transcript,
      timelineFromMessages([
        {
          ...messageIdentityForTest("tool"),
          role: "tool",
          toolCallId: "call_missing",
          toolName: "shell",
          content: "Tool call failed: no call",
          result: {
            error: "no call",
          },
          isError: true,
        },
      ]),
    );

    const lines = transcript.render(100).map(stripAnsi);

    expect(lines).toContain("◆ Failed to run shell");
    expect(lines).toContain("  └ no call");
  });

  test("renders restored scheduled input consistently with a live wake", () => {
    const transcript = new Transcript();

    addHistoryTimelineToTranscript(
      transcript,
      timelineFromMessages([
        {
          ...messageIdentityForTest("user", "scheduled"),
          role: "user",
          content: "[Scheduled wake event]\nCheck the long-running task.",
        },
      ]),
    );

    expect(transcript.render(100).map(stripAnsi)).toContain(
      "Scheduled wake: Check the long-running task.",
    );
  });

  test("replays todo tool blocks from their durable accepted snapshots", () => {
    const transcript = new Transcript();
    const assistant = {
      ...messageIdentityForTest("assistant"),
      role: "assistant" as const,
      stopReason: "toolUse" as const,
      content: [
        {
          type: "tool_call" as const,
          id: "call-todo-history",
          name: "todo_write",
          args: {
            items: [{ content: "Untrusted proposed text", status: "pending" }],
          },
        },
      ],
    };
    const result = {
      ...messageIdentityForTest("tool"),
      role: "tool" as const,
      toolCallId: "call-todo-history",
      toolName: "todo_write",
      content: "Todo list updated.",
      result: { status: "updated" },
      isError: false,
    };
    const timeline: KanaSessionTimelineEntry[] = [
      {
        type: "message",
        id: "assistant-entry",
        parentId: null,
        timestamp: "2026-08-24T00:00:00.000Z",
        message: assistant,
      },
      {
        type: "state",
        id: "todo-entry",
        parentId: "assistant-entry",
        timestamp: "2026-08-24T00:00:01.000Z",
        key: "todo",
        toolCallId: "call-todo-history",
        value: [
          { content: "Persist the accepted snapshot", status: "in_progress" },
          { content: "Replay it in the TUI", status: "completed" },
        ],
      },
      {
        type: "message",
        id: "result-entry",
        parentId: "todo-entry",
        timestamp: "2026-08-24T00:00:02.000Z",
        message: result,
      },
    ];

    addHistoryTimelineToTranscript(transcript, timeline);

    expect(transcript.render(100).map(stripAnsi)).toEqual([
      "◆ Updated todos 1 active · 0 pending · 1 completed · Persist the accepted snapshot",
    ]);
    const block = collectTranscriptToolBlocks(transcript)[0];
    expect(block?.getToolDetailView().render(100).map(stripAnsi)).toContain(
      "◉ Persist the accepted snapshot",
    );
    expect(block?.getToolDetailView().render(100).map(stripAnsi).join("\n")).not.toContain(
      "Untrusted proposed text",
    );
  });

  test("hides internal context messages from restored transcripts", () => {
    const transcript = new Transcript();

    addHistoryTimelineToTranscript(
      transcript,
      timelineFromMessages([
        {
          ...createMessageIdentity({ kind: "runtime_context", source: "environment" }),
          role: "user",
          content: '<runtime_context source="environment">hidden</runtime_context>',
        },
        {
          ...createMessageIdentity({ kind: "tool_result_policy", source: "repeated_tool_call" }),
          role: "user",
          content: "hidden repeated-call reminder",
        },
        {
          ...messageIdentityForTest("user"),
          role: "user",
          content: "Visible question",
        },
      ]),
    );

    const rendered = transcript.render(100).map(stripAnsi).join("\n");
    expect(rendered).toContain("Visible question");
    expect(rendered).not.toContain("runtime_context");
    expect(rendered).not.toContain("hidden");
    expect(rendered).not.toContain("repeated-call reminder");
  });

  test("renders recovery input as a muted marker and ignores turn boundaries", () => {
    const transcript = new Transcript();
    const timeline: KanaSessionTimelineEntry[] = [
      {
        type: "turn_start",
        id: "start-1",
        parentId: null,
        timestamp: "2026-07-30T00:00:00.000Z",
        turnId: "turn-1",
        kind: "agent",
      },
      {
        type: "message",
        id: "recovery-1",
        parentId: "start-1",
        timestamp: "2026-07-30T00:00:01.000Z",
        message: {
          ...messageIdentityForTest("user", "recovery"),
          role: "user",
          content: "[Session recovery]\nThe previous agent run was interrupted.",
        },
      },
      {
        type: "turn_end",
        id: "end-1",
        parentId: "recovery-1",
        timestamp: "2026-07-30T00:00:02.000Z",
        turnId: "turn-1",
        outcome: "interrupted",
      },
    ];

    addHistoryTimelineToTranscript(transcript, timeline);

    const rendered = transcript.render(100);
    const marker =
      rendered.find((line) => stripAnsi(line).includes("recorded history was recovered")) ?? "";

    expect(stripAnsi(marker)).toBe(
      "Previous agent run was interrupted; recorded history was recovered safely.",
    );
    expect(marker).toContain(`\x1b[38;2;${tuiTheme.textMuted.join(";")}m`);

    const syncTranscript = new Transcript();
    addHistoryTimelineToTranscript(
      syncTranscript,
      timelineFromMessages([
        {
          ...createMessageIdentity({ kind: "recovery" }),
          role: "user",
          content:
            "[Session recovery]\nThis session resumed in a new Kana process. The following runtime items from the previous process are no longer active:\n- Background Job job_1",
        },
        {
          ...createMessageIdentity({ kind: "recovery" }),
          role: "user",
          content:
            "[Session fork]\nThis session forked from an earlier conversation. Process-local runtime items from the parent session were not inherited:\n- Background Job job_1",
        },
        {
          ...createMessageIdentity({ kind: "runtime_notice" }),
          role: "user",
          content:
            "[Runtime notice]\nThe user made the following runtime state changes since the previous turn:\n- Background job `job_1` (sleep 600): was cancelled by the user.",
        },
      ]),
    );
    expect(syncTranscript.render(100).map(stripAnsi)).toEqual([
      "Session resumed; prior runtime state was synced.",
      "",
      "Forked session; prior background tasks from the parent session were not inherited.",
      "",
      "Runtime state updated by the user.",
    ]);
  });

  test("renders context compaction markers in timeline order", () => {
    const transcript = new Transcript();
    const [message] = timelineFromMessages([
      { ...messageIdentityForTest("user"), role: "user", content: "Before compact" },
    ]);

    expect(message).toBeDefined();
    addHistoryTimelineToTranscript(transcript, [
      message!,
      {
        type: "context_compaction",
        id: "compact-1",
        parentId: message!.id,
        timestamp: "2026-07-24T00:00:01.000Z",
        reason: "threshold",
        coversThroughId: message!.id,
        compactedMessageCount: 1,
        beforeTokens: 812_000,
        estimatedAfterTokens: 430_000,
        summary: {
          format: "kana-context-summary-v1",
          text: "Earlier context.",
        },
      },
    ]);

    const rendered = transcript.render(100);
    const marker = rendered.find((line) => stripAnsi(line).includes("Context compacted")) ?? "";

    expect(stripAnsi(marker)).toContain("Context compacted · 812k → ~430k tokens");
    expect(marker).toContain(`\x1b[38;2;${tuiTheme.textMuted.join(";")}m`);
  });

  test("strips internal LLM instructions from idle wake notifications and hides mid-work background completions", () => {
    const transcript = new Transcript();
    const messages: Message[] = [
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        content: [{ type: "text", text: "Started background work." }],
      },
      {
        ...createMessageIdentity({ kind: "subagent_completion", agentId: "sub-1" }),
        role: "user",
        content: [
          "[Subagent completion]",
          "Subagent sub-1 (research) run 1 reached completed.",
          "Use wait_subagent to read its latest result before deciding the next action.",
        ].join("\n"),
      },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        content: [{ type: "tool_call", id: "call-1", name: "read", args: { path: "src/a.ts" } }],
      },
      {
        ...messageIdentityForTest("tool"),
        role: "tool",
        toolCallId: "call-1",
        toolName: "read",
        content: "a",
        result: { path: "src/a.ts", content: "a" },
        isError: false,
      },
      {
        ...createMessageIdentity({ kind: "job_completion", jobId: "job-1" }),
        role: "user",
        content: [
          "[Background Job completion]",
          "Job job-1 reached exited.",
          "exitCode: 0",
          "Use job_output to consume any remaining output before deciding the next action.",
        ].join("\n"),
      },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        content: [
          { type: "tool_call", id: "call-2", name: "job_output", args: { jobId: "job-1" } },
        ],
      },
      {
        ...messageIdentityForTest("tool"),
        role: "tool",
        toolCallId: "call-2",
        toolName: "job_output",
        content: "ok",
        result: { stdout: "ok" },
        isError: false,
      },
    ];

    addHistoryTimelineToTranscript(transcript, timelineFromMessages(messages));
    const lines = transcript.render(100).map(stripAnsi);

    expect(lines).toEqual([
      "Started background work.",
      "",
      "Subagent sub-1 (research) run 1 reached completed.",
      "",
      "◆ Read src/a.ts",
      "◆ Read job job-1",
    ]);
  });

  test("uses turn_start and turn_end boundaries to distinguish idle wakeups from mid-run background completions", () => {
    const transcript = new Transcript();
    const toolCallMsg: Message = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [{ type: "tool_call", id: "call-1", name: "read", args: { path: "src/a.ts" } }],
    };
    const toolResultMsg: Message = {
      ...messageIdentityForTest("tool"),
      role: "tool",
      toolCallId: "call-1",
      toolName: "read",
      content: "a",
      result: { path: "src/a.ts", content: "a" },
      isError: false,
    };
    const wakeMsg: Message = {
      ...createMessageIdentity({ kind: "job_completion", jobId: "job-wake" }),
      role: "user",
      content: "[Background Job completion]\nJob job-wake reached exited.\nUse job_output to read.",
    };
    const replyBeforeMidNotice: Message = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [{ type: "text", text: "Checking result." }],
    };
    const midRunSubagent: Message = {
      ...createMessageIdentity({ kind: "subagent_completion", agentId: "sub-mid" }),
      role: "user",
      content: "[Subagent completion]\nSubagent sub-mid reached completed.",
    };

    const timeline: KanaSessionTimelineEntry[] = [
      {
        type: "turn_start",
        id: "t1-start",
        parentId: null,
        timestamp: "2026-07-24T00:00:00.000Z",
        turnId: "t1",
        kind: "agent",
      },
      {
        type: "message",
        id: "m1",
        parentId: "t1-start",
        timestamp: "2026-07-24T00:00:00.000Z",
        message: toolCallMsg,
      },
      {
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: "2026-07-24T00:00:00.000Z",
        message: toolResultMsg,
      },
      {
        type: "turn_end",
        id: "t1-end",
        parentId: "m2",
        timestamp: "2026-07-24T00:00:01.000Z",
        turnId: "t1",
        outcome: "stop",
      },
      {
        type: "turn_start",
        id: "t2-start",
        parentId: "t1-end",
        timestamp: "2026-07-24T00:00:02.000Z",
        turnId: "t2",
        kind: "agent",
      },
      {
        type: "message",
        id: "m3",
        parentId: "t2-start",
        timestamp: "2026-07-24T00:00:02.000Z",
        message: wakeMsg,
      },
      {
        type: "message",
        id: "m4",
        parentId: "m3",
        timestamp: "2026-07-24T00:00:03.000Z",
        message: replyBeforeMidNotice,
      },
      {
        type: "message",
        id: "m5",
        parentId: "m4",
        timestamp: "2026-07-24T00:00:04.000Z",
        message: midRunSubagent,
      },
      {
        type: "turn_end",
        id: "t2-end",
        parentId: "m5",
        timestamp: "2026-07-24T00:00:05.000Z",
        turnId: "t2",
        outcome: "stop",
      },
    ];

    addHistoryTimelineToTranscript(transcript, timeline);
    expect(transcript.render(100).map(stripAnsi)).toEqual([
      "◆ Read src/a.ts",
      "",
      "Job job-wake reached exited.",
      "",
      "Checking result.",
    ]);
  });

  test("replays off-screen unfinished hosted tools statically without triggering full redraws on timer ticks", async () => {
    let now = 10_000;
    const dateNow = spyOn(Date, "now").mockImplementation(() => now);
    const terminal = new VirtualTerminal({ columns: 100, rows: 20 });
    const tui = new Tui(terminal);
    const transcript = new Transcript();
    const working = new WorkingIndicator(() => now);

    try {
      const fillerMessages: Message[] = Array.from({ length: 16 }, (_, index) => ({
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        content: [{ type: "text", text: `Follow-up line ${index + 1}` }],
      }));
      const messages: Message[] = [
        {
          ...messageIdentityForTest("assistant"),
          role: "assistant",
          stopReason: "error",
          content: [
            {
              type: "hosted_tool",
              id: "legacy-in-progress",
              name: "web_search",
              status: "in_progress",
            },
            {
              type: "hosted_tool",
              id: "settled-interrupted",
              name: "web_search",
              status: "interrupted",
            },
          ],
        },
        ...fillerMessages,
      ];

      addHistoryTimelineToTranscript(transcript, timelineFromMessages(messages));

      const replayedLines = transcript.render(100).map(stripAnsi);
      expect(replayedLines.slice(0, 2)).toEqual([
        "◆ Searching the web",
        "◆ Web search interrupted",
      ]);
      expect(replayedLines.join("\n")).not.toContain("Esc to abort");

      working.start();
      tui.addChild(transcript);
      tui.addChild(working);
      tui.start();
      await Promise.resolve();

      const writesAfterInitialFrame = terminal.writes.length;
      for (const seconds of [1, 2, 3]) {
        now = 10_000 + seconds * 1_000;
        tui.requestRender();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      const tickOutput = terminal.writes.slice(writesAfterInitialFrame).join("");
      expect(tickOutput).not.toContain("\x1b[2J");
      expect(tickOutput).not.toContain("\x1b[3J");
      expect(terminal.screen.join("\n")).toContain("Working · 3s");
      expect(terminal.scrollback.join("\n")).toContain("◆ Searching the web");
      expect(terminal.scrollback.join("\n")).toContain("◆ Web search interrupted");
    } finally {
      tui.stop();
      dateNow.mockRestore();
    }
  });
});

function timelineFromMessages(messages: Message[]): KanaSessionTimelineEntry[] {
  return messages.map((message, index) => ({
    type: "message",
    id: `message-${index + 1}`,
    parentId: index === 0 ? null : `message-${index}`,
    timestamp: "2026-07-24T00:00:00.000Z",
    message,
  }));
}
