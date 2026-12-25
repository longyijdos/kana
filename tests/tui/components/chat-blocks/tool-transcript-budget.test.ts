import { describe, expect, test } from "bun:test";
import type { ToolCallContent } from "../../../../src/core";
import {
  HostedToolBlock,
  LocalShellBlock,
  ToolCallBlock,
  ToolGroupBlock,
} from "../../../../src/tui/components";
import { stripAnsi, visibleWidth } from "../../../../src/tui/render";

const WIDTH = 80;
// Bounded preview block shape: 1 title row + 1 target row + at most 9 preview rows.
const MAX_TOOL_ROWS = 11;

describe("tool transcript bounds", () => {
  test("keeps a very long Shell target bounded without mutating canonical arguments", () => {
    const command = `python -c '${"print(1);".repeat(20_000)}' > result.json`;
    const toolCall: ToolCallContent = {
      type: "tool_call",
      id: "long-shell-target",
      name: "shell",
      args: { command },
    };
    const block = new ToolCallBlock(toolCall);

    block.markExecutionStarted();
    const compact = block.render(WIDTH).map(stripAnsi);

    expect(compact.length).toBe(1);
    expect(compact[0]).toContain("…");
    expect(compact.every((line) => visibleWidth(line) <= WIDTH)).toBe(true);
    expect((toolCall.args as { command: string }).command).toBe(command);

    block.updateResult({ exitCode: 0, stdout: "" }, false);
    const completed = block.render(WIDTH).map(stripAnsi);

    expect(completed.length).toBe(1);
    expect(completed[0]).toContain("…");
    expect(completed.every((line) => visibleWidth(line) <= WIDTH)).toBe(true);
  });

  test("bounds a one-line multi-megabyte Shell stdout while the full result view keeps it complete", () => {
    const stdout = "x".repeat(2 * 1_024 * 1_024);
    const block = completedBlock("shell", { command: "generate" }, { exitCode: 0, stdout });

    const compact = block.render(WIDTH).map(stripAnsi);

    expect(compact.length).toBeLessThanOrEqual(3);
    expect(compact.every((line) => visibleWidth(line) <= WIDTH)).toBe(true);

    const full = block.getToolDetailView().render(WIDTH).map(stripAnsi).join("");
    expect(full).toContain(stdout);
  }, 20_000);

  test("marks omitted multi-line local shell output with a trailing preview indicator", () => {
    const stdout = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n");
    const localShell = new LocalShellBlock("count");
    localShell.updateResult({ exitCode: 0, stdout }, false);

    const compact = localShell.render(WIDTH).map(stripAnsi);

    expect(compact.length).toBeLessThanOrEqual(MAX_TOOL_ROWS);
    expect(compact).toContain("  … 92 more lines");
    expect(compact).toContain("  line 93");
    expect(compact).toContain("  line 100");
    expect(compact).not.toContain("  line 92");

    const block = completedBlock("shell", { command: "count" }, { exitCode: 0, stdout });
    const full = block.getToolDetailView().render(WIDTH).map(stripAnsi);
    expect(full).toContain("line 1");
  });

  test("renders complete wrapped write and edit outputs in the full result view", () => {
    const content = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n");
    const writeBlock = completedBlock(
      "write",
      { path: "src/data.ts", content },
      { path: "src/data.ts", bytesWritten: Buffer.byteLength(content) },
    );

    const fullWrite = writeBlock.getToolDetailView().render(WIDTH).map(stripAnsi);
    expect(fullWrite).toContain("+ line 1");
    expect(fullWrite).toContain("+ line 30");

    const oldText = "o".repeat(1_000);
    const newText = "n".repeat(1_000);
    const editBlock = completedBlock(
      "edit",
      { path: "src/app.ts", edits: [{ oldText, newText }] },
      { path: "src/app.ts", replacements: 1, bytesWritten: 1000 },
    );

    const fullEdit = editBlock.getToolDetailView().render(WIDTH).map(stripAnsi);
    expect(fullEdit.length).toBeGreaterThan(2);
    expect(fullEdit.every((line) => visibleWidth(line) <= WIDTH)).toBe(true);
    const diffRows = fullEdit.filter((line) => line.startsWith("- ") || line.startsWith("+ "));
    expect(diffRows.join("").split("o").length - 1).toBe(1_000);
    expect(diffRows.join("").split("n").length - 1).toBe(1_000);
  });

  test("bounds huge generic MCP/custom fallback JSON, primitive, and error failure previews", () => {
    const result = {
      items: Array.from({ length: 10_000 }, (_, index) => ({
        index,
        text: "payload".repeat(100),
      })),
    };
    const jsonBlock = completedBlock("mcp__server__large_result", {}, result, true);
    const jsonPreview = new ToolGroupBlock([jsonBlock]).render(WIDTH).map(stripAnsi);

    expect(jsonPreview.length).toBeLessThanOrEqual(5);
    expect(jsonPreview.join("\n")).toMatch(/… \d+ more lines/);
    expect(result.items).toHaveLength(10_000);

    const fullJson = jsonBlock.getToolDetailView().render(WIDTH).map(stripAnsi).join("\n");
    expect(fullJson).toContain('"index": 9999');

    const primitiveBlock = completedBlock("custom_primitive", {}, "primitive".repeat(30_000), true);
    const errorBlock = completedBlock(
      "custom_error",
      {},
      { error: "failure".repeat(30_000) },
      true,
    );

    for (const block of [primitiveBlock, errorBlock]) {
      const preview = new ToolGroupBlock([block]).render(WIDTH).map(stripAnsi);
      expect(preview.length).toBeLessThanOrEqual(5);
      expect(preview.every((line) => visibleWidth(line) <= WIDTH)).toBe(true);

      const full = block.getToolDetailView().render(WIDTH).map(stripAnsi);
      expect(full.length).toBeGreaterThan(MAX_TOOL_ROWS);
    }
  });

  test("shows the full tool name for unknown tools in every state without a target row", () => {
    const block = new ToolCallBlock({
      type: "tool_call",
      id: "call_unknown",
      name: "mcp__server__lookup",
      args: { path: "/outside/file", command: "make build" },
    });

    block.markExecutionStarted();
    const running = block.render(80).map(stripAnsi);

    expect(running.some((line) => line.startsWith("◆ Using mcp__server__lookup"))).toBe(true);
    expect(running.join("\n")).not.toContain("  └ ");

    block.updateResult({ ok: true }, false);
    const done = block.render(80).map(stripAnsi);

    expect(done).toContain("◆ Used mcp__server__lookup");
    expect(done.join("\n")).not.toContain("  └ ");

    const failedBlock = new ToolCallBlock({
      type: "tool_call",
      id: "call_unknown_failed",
      name: "mcp__server__lookup",
      args: { path: "/outside/file", command: "make build" },
    });
    failedBlock.updateResult({ error: "boom" }, true);

    const failed = failedBlock.render(80).map(stripAnsi);

    expect(failed).toEqual(["◆ Failed to use mcp__server__lookup", "  └ boom"]);
    expect(failed[0]).not.toContain("/outside/file");
    expect(block.getToolDetailView().title).toBe("mcp__server__lookup");
  });

  test("keeps targets inline for built-in tools", () => {
    const cases = [
      {
        name: "shell",
        args: { command: "npm test" },
        result: { exitCode: 0, stdout: "" },
        target: "npm test",
      },
      {
        name: "read",
        args: { path: "src/app.ts" },
        result: { path: "src/app.ts", content: "", startLine: 1, endLine: 1, totalLines: 1 },
        target: "src/app.ts",
      },
      {
        name: "write",
        args: { path: "src/out.ts", content: "" },
        result: { path: "src/out.ts", bytesWritten: 0 },
        target: "src/out.ts",
      },
      {
        name: "edit",
        args: { path: "src/app.ts", edits: [{ oldText: "a", newText: "b" }] },
        result: { path: "src/app.ts", replacements: 1, bytesWritten: 1 },
        target: "src/app.ts",
      },
    ];

    for (const entry of cases) {
      const block = completedBlock(entry.name, entry.args, entry.result);
      const lines = block.render(80).map(stripAnsi);

      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(entry.target);
    }
  });

  test("applies the same single-row target bound to hosted provider tools", () => {
    const block = new HostedToolBlock({
      type: "hosted_tool",
      id: "hosted-long-target",
      name: "provider_".repeat(20_000),
      status: "in_progress",
    });

    const compact = block.render(WIDTH).map(stripAnsi);

    expect(compact.length).toBeLessThanOrEqual(2);
    expect(compact.join("\n")).toContain("…");
    expect(compact.every((line) => visibleWidth(line) <= WIDTH)).toBe(true);
  });
});

function completedBlock(
  name: string,
  args: unknown,
  result: unknown,
  isError = false,
): ToolCallBlock {
  const block = new ToolCallBlock({
    type: "tool_call",
    id: `call-${name}`,
    name,
    args,
  });
  block.updateResult(result, isError);
  return block;
}
