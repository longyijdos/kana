import { describe, expect, test } from "bun:test";
import { formatWorkedSummary, ToolCallBlock, WorkingIndicator } from "../../../src/tui/components";
import { stripAnsi } from "../../../src/tui/render";
import { ElapsedTimer } from "../../../src/tui/utils/elapsed-timer";

describe("tui elapsed timer", () => {
  test("reports whole elapsed seconds while active and after stopping", () => {
    let now = 0;
    const timer = new ElapsedTimer(() => now);

    timer.start();
    now = 1_999;
    expect(timer.elapsedSeconds()).toBe(1);

    timer.stop();
    now = 10_000;
    expect(timer.elapsedSeconds()).toBe(1);
  });

  test("excludes paused time and preserves fractional elapsed time across resumes", () => {
    let now = 0;
    const timer = new ElapsedTimer(() => now);
    timer.start();
    now = 1_900;
    timer.stop();
    now = 10_000;
    expect(timer.active).toBe(false);
    expect(timer.elapsedSeconds()).toBe(1);
    timer.resume();
    now = 10_150;
    expect(timer.active).toBe(true);
    expect(timer.elapsedSeconds()).toBe(2);
    timer.stop();
    now = 20_000;
    timer.resume();
    now = 21_000;
    timer.stop();
    expect(timer.elapsedSeconds()).toBe(3);
  });

  test("tracks Working elapsed seconds and retry countdown on WorkingIndicator", () => {
    let now = 0;
    const indicator = new WorkingIndicator(() => now);
    indicator.start();

    expect(stripAnsi(indicator.render(80)[0] ?? "")).toBe("◉ Working (Esc to abort)");

    now = 2_000;
    expect(stripAnsi(indicator.render(80)[0] ?? "")).toBe("◉ Working · 2s (Esc to abort)");

    indicator.setRetry({
      attempt: 2,
      maxRetries: 5,
      delayMs: 8_000,
      reason: "Rate limited (429)",
    });
    expect(stripAnsi(indicator.render(100)[0] ?? "")).toBe(
      "◉ Retrying 2/5 in 8s · Rate limited (429) (Esc to abort)",
    );

    now = 9_600;
    expect(stripAnsi(indicator.render(100)[0] ?? "")).toBe(
      "◉ Retrying 2/5 in <1s · Rate limited (429) (Esc to abort)",
    );

    indicator.clearRetry();
    expect(stripAnsi(indicator.render(80)[0] ?? "")).toBe("◉ Working · 9s (Esc to abort)");

    now = 65_000;
    const elapsedSeconds = indicator.stop();
    now = 90_000;
    expect(elapsedSeconds).toBe(65);
    expect(formatWorkedSummary(elapsedSeconds!)).toBe("Worked for 1m 5s");
    expect(indicator.render(80)).toEqual([]);
    expect(indicator.hasActiveTimer()).toBe(false);
  });

  test("tracks tool execution time independently on ToolCallBlock", () => {
    let now = 5_000;
    const block = new ToolCallBlock(
      {
        type: "tool_call",
        id: "call_1",
        name: "shell",
        args: { command: "pwd" },
      },
      () => now,
    );

    block.markExecutionStarted();
    now = 7_000;
    expect(stripAnsi(block.render(80)[0] ?? "")).toBe("◆ Running pwd · 2s (Ctrl+O)");

    block.updateResult({ exitCode: 0, stdout: "/tmp" }, false);
    expect(stripAnsi(block.render(80)[0] ?? "")).toBe("◆ Ran pwd");
  });
});
