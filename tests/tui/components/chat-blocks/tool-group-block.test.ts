import { describe, expect, test } from "bun:test";
import {
  AssistantMessageBlock,
  collectTranscriptToolBlocks,
  findAppendableToolGroup,
  HostedToolBlock,
  ToolCallBlock,
  ToolGroupBlock,
  Transcript,
} from "../../../../src/tui/components";
import { stripAnsi } from "../../../../src/tui/render";
import { messageIdentityForTest } from "../../../helpers/messages";

describe("ToolGroupBlock", () => {
  test("clusters adjacent completed read-only exploration calls into one summary row", () => {
    const group = new ToolGroupBlock([
      completed("read", { path: "src/tui/theme.ts" }, { path: "src/tui/theme.ts" }),
      completed("read", { path: "src/tui/themes/types.ts" }, { path: "src/tui/themes/types.ts" }),
      completed("read", { path: "src/tui/themes/parser.ts" }, { path: "src/tui/themes/parser.ts" }),
      completed(
        "read",
        { path: "src/tui/themes/builtins.ts" },
        { path: "src/tui/themes/builtins.ts" },
      ),
    ]);

    expect(group.render(100).map(stripAnsi)).toEqual([
      "◆ Read 4 files (theme.ts, types.ts, parser.ts, +1)",
    ]);
  });

  test("renders mixed exploration clusters and compact edit/write stats", () => {
    const group = new ToolGroupBlock([
      completed("read", { path: "src/app.ts" }, { path: "src/app.ts" }),
      completed("grep", { pattern: "AppLayout" }, { matches: [] }),
      completed(
        "edit",
        {
          path: "src/app.ts",
          edits: [{ oldText: "a\nb", newText: "x\ny\nz" }],
        },
        { path: "src/app.ts", replacements: 1 },
        false,
        18,
      ),
      completed(
        "write",
        { path: "src/new.ts", content: "one\ntwo\nthree" },
        { path: "src/new.ts", bytesWritten: 13 },
        false,
        6,
      ),
    ]);

    expect(group.render(100).map(stripAnsi)).toEqual([
      "◆ Explored · 1 read, 1 search (app.ts, AppLayout)",
      "◆ Edited src/app.ts (+3 -2) · 18 ms",
      "◆ Created src/new.ts (+3 lines) · 6 ms",
    ]);
  });

  test("collapses long action bursts into one summary row while keeping running tools single-row", () => {
    const running = new ToolCallBlock({
      type: "tool_call",
      id: "call-running",
      name: "shell",
      args: { command: "bun run check" },
    });
    running.markExecutionStarted();
    running.updatePartialResult({ stdout: "running checks...\nstill going" });

    const group = new ToolGroupBlock([
      completed("shell", { command: "git status" }, { exitCode: 0 }, false, 120),
      completed("edit", { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] }, {}, false),
      completed("edit", { path: "src/b.ts", edits: [{ oldText: "a", newText: "b" }] }, {}, false),
      completed("read", { path: "src/c.ts" }, { path: "src/c.ts" }, false),
      completed("read", { path: "src/d.ts" }, { path: "src/d.ts" }, false),
      completed("shell", { command: "bun test" }, { error: "1 test failed" }, true, 1_400),
      completed("edit", { path: "src/e.ts", edits: [{ oldText: "a", newText: "b" }] }, {}, false),
      completed("edit", { path: "src/f.ts", edits: [{ oldText: "a", newText: "b" }] }, {}, false),
      running,
    ]);

    const lines = group.render(100).map(stripAnsi);
    expect(lines).toEqual([
      "◆ Ran git status · 120 ms",
      "… 6 more actions (2 reads, 3 edits, 1 command) · 1 failed",
      "◆ Edited src/f.ts (+1 -1)",
      "◆ Running bun run check",
    ]);
  });

  test("counts nested run_code calls in collapsed summaries and surfaces run_code error messages", () => {
    const failedRunCode = completed(
      "run_code",
      { code: "await grep({ pattern: '(' })" },
      {
        ok: false,
        output: [{ type: "text", text: "src/agent/loop.ts\nimport {\n  type AssistantContent,\n" }],
        error: { message: "Invalid grep pattern: missing )" },
        calls: [
          { name: "read", status: "ok", durationMs: 4 },
          { name: "grep", status: "error", durationMs: 2 },
        ],
      },
      true,
      38,
    );

    const group = new ToolGroupBlock([
      completed("shell", { command: "git status" }, { exitCode: 0 }, false, 20),
      completed(
        "run_code",
        { code: "inspect()" },
        {
          ok: true,
          output: [],
          calls: [
            { name: "read", status: "ok", durationMs: 3 },
            { name: "read", status: "ok", durationMs: 3 },
            { name: "grep", status: "ok", durationMs: 5 },
          ],
        },
        false,
        40,
      ),
      completed(
        "run_code",
        { code: "patch()" },
        {
          ok: true,
          output: [],
          calls: [{ name: "edit", status: "ok", durationMs: 6 }],
        },
        false,
        35,
      ),
      completed("shell", { command: "bun test" }, { exitCode: 0 }, false, 120),
      failedRunCode,
    ]);

    expect(group.render(100).map(stripAnsi)).toEqual([
      "◆ Ran git status · 20 ms",
      "… 4 more actions (2 reads, 1 search, 1 edit)",
      "◆ Ran bun test · 120 ms",
      "◆ Failed to run code · 38 ms",
      "  └ Invalid grep pattern: missing )",
    ]);
  });

  test("renders completed todo_write rows compactly while keeping them inspectable", () => {
    const transcript = new Transcript();
    const todo = completed(
      "todo_write",
      { items: [{ content: "Ship TUI", status: "in_progress" }] },
      { items: [{ content: "Ship TUI", status: "in_progress" }] },
      false,
    );
    const cleared = completed("todo_write", { items: [] }, { items: [] }, false);
    const group = new ToolGroupBlock([todo, cleared]);
    transcript.addChild(group);

    expect(transcript.render(100).map(stripAnsi)).toEqual([
      "◆ Updated todos 1 active · 0 pending · 0 completed · Ship TUI",
      "◆ Cleared todos",
    ]);
    expect(collectTranscriptToolBlocks(transcript)).toEqual([todo, cleared]);
  });

  test("formats built-in job, subagent, task, and wake tools with semantic wording", () => {
    const group = new ToolGroupBlock([
      completed("job_list", {}, []),
      completed("job_output", { jobId: "job-1" }, { status: "running", chunks: [] }),
      completed("job_kill", { jobId: "job-1" }, { status: "stopped" }),
      completed("spawn_subagent", { profile: "explorer", task: "Check docs" }, { agentId: "ag-1" }),
    ]);

    expect(group.render(100).map(stripAnsi)).toEqual([
      "◆ Listed background jobs",
      "◆ Read job job-1",
      "◆ Stopped job job-1",
      "◆ Spawned subagent explorer · Check docs",
    ]);

    const secondGroup = new ToolGroupBlock([
      completed("wait_subagent", { agentId: "ag-1" }, { status: "completed", output: "ok" }),
      completed("continue_subagent", { agentId: "ag-1", message: "Check tests" }, {}),
      completed("cancel_subagent", { agentId: "ag-1" }, { status: "cancelled" }),
      completed("delegate_user_task", { task: "Verify visual layout" }, { taskId: "task-1" }),
    ]);

    expect(secondGroup.render(100).map(stripAnsi)).toEqual([
      "◆ Checked subagent ag-1",
      "◆ Continued subagent ag-1 · Check tests",
      "◆ Stopped subagent ag-1",
      "◆ Delegated task Verify visual layout",
    ]);

    const wakeGroup = new ToolGroupBlock([
      completed("list_wakes", {}, { wakes: [] }),
      completed("cancel_wake", { id: "wake-1" }, { cancelled: true }),
    ]);

    expect(wakeGroup.render(100).map(stripAnsi)).toEqual([
      "◆ Listed scheduled wakes",
      "◆ Removed wake wake-1",
    ]);
  });

  test("appends across empty assistant placeholders but splits after visible assistant text", () => {
    const transcript = new Transcript();
    const group = new ToolGroupBlock([completed("read", { path: "a.ts" }, { path: "a.ts" })]);
    const emptyAssistant = new AssistantMessageBlock();
    transcript.addChild(group);
    transcript.addChild(emptyAssistant);

    expect(findAppendableToolGroup(transcript)).toBe(group);

    const visibleAssistant = new AssistantMessageBlock();
    visibleAssistant.update({
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      content: [{ type: "text", text: "Done inspecting." }],
    });
    transcript.addChild(visibleAssistant);

    expect(findAppendableToolGroup(transcript)).toBeUndefined();
  });

  test("unifies interleaved hosted web actions and local tools in one collapsible group", () => {
    const transcript = new Transcript();
    const localEdit = completed(
      "edit",
      { path: "src/app.ts", edits: [{ oldText: "a", newText: "b" }] },
      {},
      false,
      14,
    );
    const localShell = completed("shell", { command: "bun test" }, { exitCode: 0 }, false, 120);
    const group = new ToolGroupBlock([
      new HostedToolBlock({
        type: "hosted_tool",
        id: "ws-1",
        name: "web_search",
        status: "completed",
        action: { type: "search", query: "bun test timeout" },
      }),
      completed("read", { path: "src/app.ts" }, { path: "src/app.ts" }, false, 4),
      new HostedToolBlock({
        type: "hosted_tool",
        id: "ws-2",
        name: "web_search",
        status: "completed",
        action: { type: "open_page", url: "https://bun.sh/docs/test" },
      }),
      new HostedToolBlock({
        type: "hosted_tool",
        id: "ws-3",
        name: "web_search",
        status: "completed",
        action: { type: "search", query: "bun mock timer" },
      }),
      localEdit,
      localShell,
    ]);
    transcript.addChild(group);

    expect(group.render(100).map(stripAnsi)).toEqual([
      "◆ Searched the web · bun test timeout",
      "… 3 more actions (1 read, 1 web search, 1 page)",
      "◆ Edited src/app.ts (+1 -1) · 14 ms",
      "◆ Ran bun test · 120 ms",
    ]);
    expect(collectTranscriptToolBlocks(transcript)).toEqual([
      expect.objectContaining({ toolName: "read" }),
      localEdit,
      localShell,
    ]);
  });

  test("clusters active exploration calls in place without row bounce", () => {
    const first = new ToolCallBlock({
      type: "tool_call",
      id: "call-read-1",
      name: "read",
      args: { path: "src/a.ts" },
    });
    first.markExecutionStarted();
    const group = new ToolGroupBlock([first]);

    expect(group.render(100)).toHaveLength(1);
    first.updateResult({ path: "src/a.ts" }, false, 4);
    expect(group.render(100).map(stripAnsi)).toEqual(["◆ Read src/a.ts · 4 ms"]);

    const second = new ToolCallBlock({
      type: "tool_call",
      id: "call-read-2",
      name: "read",
      args: { path: "src/b.ts" },
    });
    second.markExecutionStarted();
    group.addBlock(second);

    const whileSecondRuns = group.render(100).map(stripAnsi);
    expect(whileSecondRuns).toHaveLength(1);
    expect(whileSecondRuns[0]).toContain("◆ Reading 2 files (a.ts, b.ts)");

    second.updateResult({ path: "src/b.ts" }, false, 5);
    expect(group.render(100).map(stripAnsi)).toEqual(["◆ Read 2 files (a.ts, b.ts)"]);
  });

  test("keeps collapsed window height flat as new tools start and settle", () => {
    const group = new ToolGroupBlock([
      completed("shell", { command: "step 1" }, { exitCode: 0 }, false, 10),
      completed("edit", { path: "src/1.ts", edits: [{ oldText: "a", newText: "b" }] }, {}, false),
      completed("edit", { path: "src/2.ts", edits: [{ oldText: "a", newText: "b" }] }, {}, false),
      completed("edit", { path: "src/3.ts", edits: [{ oldText: "a", newText: "b" }] }, {}, false),
    ]);
    expect(group.render(100)).toHaveLength(4);

    const fifth = new ToolCallBlock({
      type: "tool_call",
      id: "call-fifth",
      name: "edit",
      args: { path: "src/4.ts", edits: [{ oldText: "a", newText: "b" }] },
    });
    fifth.markExecutionStarted();
    group.addBlock(fifth);

    const runningFifth = group.render(100).map(stripAnsi);
    expect(runningFifth).toHaveLength(4);
    expect(runningFifth[0]).toBe("◆ Ran step 1 · 10 ms");
    expect(runningFifth[1]).toBe("… 2 more actions (2 edits)");
    expect(runningFifth[2]).toBe("◆ Edited src/3.ts (+1 -1)");
    expect(runningFifth[3]).toContain("◆ Editing src/4.ts");

    fifth.updateResult({}, false, 12);
    const settledFifth = group.render(100).map(stripAnsi);
    expect(settledFifth).toHaveLength(4);
    expect(settledFifth).toEqual([
      "◆ Ran step 1 · 10 ms",
      "… 2 more actions (2 edits)",
      "◆ Edited src/3.ts (+1 -1)",
      "◆ Edited src/4.ts (+1 -1) · 12 ms",
    ]);
  });

  test("renders Working footer below tools and settles in place to Worked", () => {
    let now = 0;
    const group = new ToolGroupBlock([], () => now);
    group.startWorking();
    expect(group.render(100).map(stripAnsi)).toEqual(["◉ Working (Esc to abort)"]);

    const shell = new ToolCallBlock(
      { type: "tool_call", id: "call-shell", name: "shell", args: { command: "git status" } },
      () => now,
    );
    shell.markExecutionStarted();
    shell.updatePartialResult({ stdout: "M a.ts\nM b.ts\n" });
    group.addBlock(shell);
    expect(group.render(100).map(stripAnsi)).toEqual([
      "◆ Running git status",
      "◉ Working (Esc to abort)",
    ]);

    now = 3_000;
    shell.updateResult({ exitCode: 0, stdout: "M a.ts" }, false, 18);
    expect(group.render(100).map(stripAnsi)).toEqual([
      "◆ Ran git status · 18 ms",
      "◉ Working · 3s (Esc to abort)",
    ]);

    group.settleWorked();
    expect(group.render(100).map(stripAnsi)).toEqual(["◆ Ran git status · 18 ms", "Worked for 3s"]);
  });

  test("renders live retry countdown in place and restores Working when cleared or elapsed", () => {
    let now = 1_000;
    const group = new ToolGroupBlock([], () => now);
    group.startWorking();

    group.setRetry({
      attempt: 2,
      maxRetries: 5,
      delayMs: 8_000,
      reason: "Rate limited (429)",
    });
    expect(group.render(100).map(stripAnsi)).toEqual([
      "◉ Retrying 2/5 in 8s · Rate limited (429) (Esc to abort)",
    ]);

    now = 4_200;
    expect(group.render(100).map(stripAnsi)).toEqual([
      "◉ Retrying 2/5 in 5s · Rate limited (429) (Esc to abort)",
    ]);

    now = 8_600;
    expect(group.render(100).map(stripAnsi)).toEqual([
      "◉ Retrying 2/5 in <1s · Rate limited (429) (Esc to abort)",
    ]);

    group.clearRetry();
    expect(group.render(100).map(stripAnsi)).toEqual(["◉ Working · 7s (Esc to abort)"]);

    group.settleWorked();
    expect(group.render(100).map(stripAnsi)).toEqual(["Worked for 7s"]);
  });

  test("caches settled render output until width, theme, or child version changes", () => {
    const read = completed("read", { path: "src/app.ts" }, { content: "x" }, false, 4);
    const group = new ToolGroupBlock([read]);
    group.startWorking();
    group.settleWorked();

    const first = group.render(100);
    const second = group.render(100);
    expect(second).toBe(first);

    const narrower = group.render(60);
    expect(narrower).not.toBe(first);

    group.invalidate();
    const afterInvalidate = group.render(60);
    expect(afterInvalidate).not.toBe(narrower);

    read.invalidate();
    const afterChildInvalidate = group.render(60);
    expect(afterChildInvalidate).not.toBe(afterInvalidate);
  });

  test("keeps a fixed 4-row window and counts running collapsed tools as parallel calls finish", () => {
    const jobs = Array.from({ length: 6 }, (_, index) => {
      const block = new ToolCallBlock({
        type: "tool_call",
        id: `job-${index + 1}`,
        name: "job_output",
        args: { jobId: `j${index + 1}` },
      });
      if (index === 1 || index === 3 || index === 5) {
        block.markExecutionStarted();
      } else if (index === 2) {
        block.updateResult({ error: "timed out" }, true, 10);
      } else {
        block.updateResult({ stdout: "ok" }, false, 10);
      }
      return block;
    });

    const group = new ToolGroupBlock(jobs);
    const initial = group.render(100).map(stripAnsi);
    expect(initial).toEqual([
      "◆ Read job j1 · 10 ms",
      "… 3 more actions (3 commands) · 2 running · 1 failed",
      "◆ Read job j5 · 10 ms",
      "◆ Reading job j6",
    ]);

    jobs[1]!.updateResult({ stdout: "ok" }, false, 12);
    expect(group.render(100).map(stripAnsi)).toEqual([
      "◆ Read job j1 · 10 ms",
      "… 3 more actions (3 commands) · 1 running · 1 failed",
      "◆ Read job j5 · 10 ms",
      "◆ Reading job j6",
    ]);

    jobs[3]!.updateResult({ stdout: "ok" }, false, 14);
    expect(group.render(100).map(stripAnsi)).toEqual([
      "◆ Read job j1 · 10 ms",
      "… 3 more actions (3 commands) · 1 failed",
      "◆ Read job j5 · 10 ms",
      "◆ Reading job j6",
    ]);

    jobs[5]!.updateResult({ stdout: "ok" }, false, 16);
    expect(group.render(100).map(stripAnsi)).toEqual([
      "◆ Read job j1 · 10 ms",
      "… 3 more actions (3 commands) · 1 failed",
      "◆ Read job j5 · 10 ms",
      "◆ Read job j6 · 16 ms",
    ]);
  });

  test("reflects declined delegate_user_task and missing cancel_wake outcomes in summaries", () => {
    const declined = completed(
      "delegate_user_task",
      { task: "Do it" },
      { status: "declined" },
      false,
    );
    const missing = completed("cancel_wake", { id: "missing" }, { cancelled: false }, false);
    const group = new ToolGroupBlock([declined, missing]);

    expect(group.render(100).map(stripAnsi)).toEqual([
      "◆ Task declined · Do it",
      "◆ Wake not found · missing",
    ]);
  });
});

let counter = 0;

function completed(
  name: string,
  args: unknown,
  result: unknown,
  isError = false,
  durationMs?: number,
): ToolCallBlock {
  const block = new ToolCallBlock({
    type: "tool_call",
    id: `call-${++counter}`,
    name,
    args,
  });
  block.updateResult(result, isError, durationMs);
  return block;
}
