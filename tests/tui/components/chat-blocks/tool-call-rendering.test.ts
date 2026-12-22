import { describe, expect, test } from "bun:test";
import { LocalShellBlock, ToolCallBlock, ToolGroupBlock } from "../../../../src/tui/components";
import { color, stripAnsi, visibleWidth } from "../../../../src/tui/render";
import { tuiTheme } from "../../../../src/tui/theme";
import { preloadSyntaxHighlighter } from "../../../../src/tui/utils/syntax-highlighter";

describe("tool call rendering", () => {
  test("renders run_code title with call count, failure preview in group, and complete inspector sections", () => {
    let now = 0;
    const code =
      'const result = await tools.read({ path: "data.json" });\ntext("finished");\nreturn result;';
    const block = new ToolCallBlock(
      { type: "tool_call", id: "code", name: "run_code", args: { code } },
      () => now,
    );
    block.markExecutionStarted();
    now = 2_000;
    expect(stripAnsi(block.render(80)[0]!)).toBe("◆ Running code (2s) (Esc to abort)");
    block.updateResult(
      {
        ok: true,
        value: { count: 48 },
        output: [
          {
            type: "text",
            text: Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"),
          },
        ],
        calls: [{ name: "read", status: "ok", durationMs: 12 }],
        storeWrites: { set: {}, delete: [] },
      },
      false,
    );
    expect(stripAnsi(block.render(80)[0]!)).toBe("◆ Ran code · 1 call");
    const full = block.getToolDetailView().render(80).map(stripAnsi).join("\n");
    expect(full).toContain('const result = await tools.read({ path: "data.json" });');
    expect(full).toContain("line 10");
    expect(full).toContain('"count": 48');
    expect(full).toContain("read · ok · 12 ms");

    const failed = new ToolCallBlock({
      type: "tool_call",
      id: "code-fail",
      name: "run_code",
      args: { code: "throw new Error('boom');" },
    });
    failed.updateResult(
      {
        ok: false,
        error: {
          kind: "script",
          message: "script failed",
          stack: "Error: script failed\n  at script:2",
        },
        output: [{ type: "text", text: "before failure" }],
        calls: [{ name: "read", status: "error", durationMs: 7 }],
      },
      true,
    );
    const groupLines = new ToolGroupBlock([failed]).render(80).map(stripAnsi);
    expect(groupLines).toEqual(["◆ Failed to run code", "  └ script failed"]);
  });

  test("renders exploration tool summaries in the inspector without dumping raw payloads", () => {
    const read = new ToolCallBlock({
      type: "tool_call",
      id: "call_read",
      name: "read",
      args: { path: "AGENTS.md" },
    });
    read.markExecutionStarted();
    const runningTitle = read.render(80)[0] ?? "";
    expect(stripAnsi(runningTitle)).toBe("◆ Reading (0s) (Esc to abort)");
    expect(runningTitle).toContain("\x1b[1m");
    expect(runningTitle).toContain(color(" (Esc to abort)", tuiTheme.command));
    read.updateResult(
      {
        path: "AGENTS.md",
        content: "line 1\nline 2",
        startLine: 1,
        endLine: 2,
        totalLines: 2,
        truncated: false,
      },
      false,
    );
    const readDetail = read.getToolDetailView().render(80).map(stripAnsi);
    expect(readDetail).toContain("AGENTS.md:1-2 of 2");
    expect(readDetail).not.toContain("line 2");

    const viewImage = new ToolCallBlock({
      type: "tool_call",
      id: "call_view",
      name: "view_image",
      args: { path: "artifacts/screenshot.png" },
    });
    viewImage.updateResult(
      {
        path: "artifacts/screenshot.png",
        mimeType: "image/png",
        width: 1440,
        height: 832,
        byteSize: 19 * 1024,
      },
      false,
    );
    const viewDetail = viewImage.getToolDetailView().render(80).map(stripAnsi);
    expect(viewDetail).toContain("PNG · 1440×832 · 19 KB");
    expect(viewDetail.join("\n")).not.toContain('"mimeType"');

    const list = new ToolCallBlock({
      type: "tool_call",
      id: "call_list",
      name: "list",
      args: { path: "." },
    });
    list.updateResult(
      {
        path: ".",
        entries: [
          { name: "AGENTS.md", path: "AGENTS.md", type: "file", size: 100 },
          { name: "src", path: "src", type: "directory", size: 128 },
        ],
        totalEntries: 2,
        truncated: false,
      },
      false,
    );
    expect(list.getToolDetailView().render(80).map(stripAnsi)).toContain(".: 2 of 2 entries");

    const glob = new ToolCallBlock({
      type: "tool_call",
      id: "call_glob",
      name: "glob",
      args: { pattern: "**/*.ts" },
    });
    glob.updateResult(
      {
        matches: [{ path: "src/main.ts", type: "file", size: 100 }],
        totalMatches: 2,
        truncated: true,
      },
      false,
    );
    expect(glob.getToolDetailView().render(80).map(stripAnsi)).toContain(
      "1 of 2 matches (truncated)",
    );

    const grep = new ToolCallBlock({
      type: "tool_call",
      id: "call_grep",
      name: "grep",
      args: { pattern: "autocompact|\\.compact\\b", path: "src/query.ts" },
    });
    grep.updateResult(
      {
        path: "src/query.ts",
        matches: [{ path: "src/query.ts", line: 1, column: 7, text: "const autocompact = true;" }],
        filesSearched: 1,
        truncated: false,
      },
      false,
    );
    expect(grep.getToolDetailView().render(80).map(stripAnsi)).toContain(
      "src/query.ts: 1 matches in 1 files",
    );
  });

  test("distinguishes write overwrite and job_start background markers in transcript titles", () => {
    const write = new ToolCallBlock({
      type: "tool_call",
      id: "call_1",
      name: "write",
      args: { path: "notes.txt", content: "replacement", overwrite: true },
    });
    write.markExecutionStarted();
    const writeRunning = write.render(80);
    expect(writeRunning.map(stripAnsi)[0]).toBe("◆ Creating (0s) [OVERWRITE] (Esc to abort)");
    expect(writeRunning[0]).toContain(color("[OVERWRITE]", tuiTheme.error));
    write.updateResult({ path: "notes.txt", bytesWritten: 11 }, false);
    const writeDone = write.render(80);
    expect(writeDone.map(stripAnsi)[0]).toBe("◆ Created [OVERWRITE]");
    expect(writeDone[0]).toContain(color("[OVERWRITE]", tuiTheme.error));

    const job = new ToolCallBlock({
      type: "tool_call",
      id: "call_background",
      name: "job_start",
      args: { command: "bun run dev" },
    });
    job.markExecutionStarted();
    const jobRunning = job.render(80);
    expect(jobRunning.map(stripAnsi)[0]).toBe("◆ Running (0s) [BACKGROUND] (Esc to abort)");
    expect(jobRunning[0]).toContain(color("[BACKGROUND]", tuiTheme.warning));
    job.updateResult({ jobId: "job_12345678", status: "running" }, false);
    const jobDone = job.render(80);
    expect(jobDone.map(stripAnsi).slice(0, 2)).toEqual(["◆ Ran [BACKGROUND]", "  └ bun run dev"]);
    expect(jobDone[0]).toContain(color("[BACKGROUND]", tuiTheme.warning));
  });

  test("sanitizes terminal control sequences from tool output and target rows", () => {
    const localShell = new LocalShellBlock(
      "echo safe\u001b[31mred\u001b[0m\u001b]0;owned\u0007tail",
    );
    localShell.updateResult(
      {
        exitCode: 0,
        stdout: "before \x1b[31mred\x1b[0m\x1b[2J\x1b[3J after\rhidden\u0007",
      },
      false,
    );

    const compact = localShell.render(80);
    const rawCompact = compact.join("\n");

    for (const seq of ["\x1b[31m", "\x1b[2J", "\x1b[3J", "\x1b]0;", "\r", "\u0007"]) {
      expect(rawCompact).not.toContain(seq);
    }
    expect(rawCompact).not.toContain("owned");
    expect(compact.map(stripAnsi)[0]).toBe("$ echo saferedtail");
    expect(stripAnsi(rawCompact)).toContain("before red afterhidden");
    expect(compact.every((line) => visibleWidth(line) <= 80)).toBe(true);

    const shell = new ToolCallBlock({
      type: "tool_call",
      id: "call_1",
      name: "shell",
      args: { command: "echo safe\u001b[31mred\u001b[0m\u001b]0;owned\u0007tail" },
    });
    shell.updateResult(
      {
        exitCode: 0,
        stdout: "before \x1b[31mred\x1b[0m\x1b[2J\x1b[3J after\rhidden\u0007",
      },
      false,
    );
    const full = shell.getToolDetailView().render(80).join("\n");
    expect(shell.render(80).map(stripAnsi)).toContain("  └ echo saferedtail");
    expect(full).not.toContain("\x1b[2J");
    expect(full).not.toContain("\x1b[3J");

    const cases = [
      {
        name: "read",
        args: { path: "src/\u001b[31mx\u001b[0m.ts" },
        result: {
          path: "src/\u001b[31mx\u001b[0m.ts",
          content: "",
          startLine: 1,
          endLine: 1,
          totalLines: 1,
        },
        target: "src/x.ts",
      },
      {
        name: "write",
        args: { path: "src/y\u001b]0;w\u0007.ts", content: "" },
        result: { path: "src/y\u001b]0;w\u0007.ts", bytesWritten: 0 },
        target: "src/y.ts",
      },
      {
        name: "edit",
        args: { path: "src/z\u001b]0;z\u0007.ts", edits: [{ oldText: "a", newText: "b" }] },
        result: { path: "src/z\u001b]0;z\u0007.ts", replacements: 1, bytesWritten: 1 },
        target: "src/z.ts",
      },
    ];
    for (const entry of cases) {
      const block = new ToolCallBlock({
        type: "tool_call",
        id: `call-${entry.name}`,
        name: entry.name,
        args: entry.args,
      });
      block.updateResult(entry.result, false);
      const rendered = block.render(80);
      expect(rendered.join("\n")).not.toContain("\u001b]0;");
      expect(rendered.map(stripAnsi)).toContain(`  └ ${entry.target}`);
    }
  });

  test.each([false, true])(
    "renders a schedule_wake target with repeat=%s and removes control sequences",
    (repeat) => {
      const block = new ToolCallBlock({
        type: "tool_call",
        id: "call_wake",
        name: "schedule_wake",
        args: {
          afterMinutes: 5,
          repeat,
          message: "first\u001b[31mred\u001b[0m\nsecond line\u0007",
        },
      });
      block.updateResult({ id: "wake_123", dueAt: "2026-08-23T00:00:00.000Z" }, false);

      const rendered = block.render(80);
      const raw = rendered.join("\n");

      expect(raw).not.toContain("\u001b[31m");
      expect(raw).not.toContain("\u0007");
      const targetRow = rendered.map(stripAnsi).find((line) => line.startsWith("  └ "));
      expect(targetRow).toBe(`  └ ${repeat ? "every" : "in"} 5 minutes firstred second line`);
      expect(targetRow).not.toContain("\n");
      expect(rendered.every((line) => visibleWidth(line) <= 80)).toBe(true);
    },
  );

  test("renders non-zero shell outcome stat and failed MCP message cleanly", () => {
    const shell = new ToolCallBlock({
      type: "tool_call",
      id: "call_1",
      name: "shell",
      args: { command: "printf before; printf failure >&2; false" },
    });
    shell.updateResult(
      { exitCode: 2, stdout: "before\n", stderr: "failure\n", timedOut: false },
      false,
    );
    const shellGroup = new ToolGroupBlock([shell]).render(100).map(stripAnsi);
    expect(shellGroup).toEqual(["◆ Ran printf before; printf failure >&2; false (exit 2)"]);
    expect(shell.state).toBe("done");

    const localShell = new LocalShellBlock("printf before; printf failure >&2; false");
    localShell.updateResult(
      { exitCode: 2, stdout: "before\n", stderr: "failure\n", timedOut: false },
      false,
    );
    const localLines = localShell.render(100).map(stripAnsi);
    expect(localLines).toEqual([
      "$ printf before; printf failure >&2; false (exit 2)",
      "  before",
      "  failure",
    ]);

    const mcp = new ToolCallBlock({
      type: "tool_call",
      id: "call_mcp",
      name: "filesystem_read_file",
      args: { path: "notes.txt" },
    });
    mcp.updateResult(
      {
        source: "mcp",
        serverId: "filesystem",
        remoteToolName: "read_file",
        content: [{ type: "text", text: "permission denied", truncated: false }],
        omittedContentItems: 0,
        contentTruncated: false,
      },
      true,
    );
    const mcpLines = new ToolGroupBlock([mcp]).render(100).map(stripAnsi);
    expect(mcpLines).toEqual(["◆ Failed to use filesystem_read_file", "  └ permission denied"]);
  });

  test("renders syntax-highlighted edit diffs and write content in the inspector", async () => {
    await preloadSyntaxHighlighter();

    const write = new ToolCallBlock({
      type: "tool_call",
      id: "write_1",
      name: "write",
      args: { path: "src/app.ts", content: "const value = 1;" },
    });
    write.updateResult({ path: "src/app.ts", bytesWritten: 16 }, false);

    const edit = new ToolCallBlock({
      type: "tool_call",
      id: "edit_1",
      name: "edit",
      args: {
        path: "src/app.ts",
        edits: [{ oldText: "const old = 1;", newText: "const next = 1;" }],
      },
    });
    edit.updateResult({ path: "src/app.ts", replacements: 1, bytesWritten: 15 }, false);

    const writeView = write.getToolDetailView().render(80);
    const editView = edit.getToolDetailView().render(80);
    const editLines = editView.map((line) => stripAnsi(line).trimEnd());

    expect(writeView.join("\n")).toContain("\x1b[38;2;");
    expect(editView.join("\n")).toContain("\x1b[38;2;");
    expect(editLines).toContain("- const old = 1;");
    expect(editLines).toContain("+ const next = 1;");
    expect(editView.some((line) => line.includes("\x1b[48;2;86;49;50"))).toBe(true);
    expect(editView.some((line) => line.includes("\x1b[48;2;28;68;40"))).toBe(true);
    expect(
      editView
        .filter((line) => stripAnsi(line).startsWith("- ") || stripAnsi(line).startsWith("+ "))
        .every((line) => line.endsWith("\x1b[K\x1b[0m")),
    ).toBe(true);
  });

  test("keeps failed multiline shell command titles on one flattened target row", () => {
    const block = new ToolCallBlock({
      type: "tool_call",
      id: "call_1",
      name: "shell",
      args: {
        command: 'git commit -m "feat: add something\n\nCo-authored-by: Name <email@example.com>"',
      },
    });

    block.updateResult({ error: "Tool call rejected by user." }, true);

    const lines = new ToolGroupBlock([block]).render(120).map(stripAnsi);

    expect(lines.every((line) => !line.includes("\n") && !line.includes("\r"))).toBe(true);
    expect(lines[0]).toContain('◆ Failed to run git commit -m "feat: add something');
    expect(lines[0]).toContain('Co-authored-by: Name <email@example.com>"');
    expect(lines[1]).toBe("  └ Tool call rejected by user.");
  });
});
