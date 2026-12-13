import { describe, expect, test } from "bun:test";
import { LiveActivityDock, ToolCallBlock } from "../../../src/tui/components";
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

  test("updates live activity dock elapsed seconds and freezes when stopped", () => {
    let now = 0;
    const dock = new LiveActivityDock(() => now);
    dock.setActivity("working");

    expect(stripAnsi(dock.render(80)[0] ?? "")).toBe("◉ Working · 0s (Esc to abort)");

    now = 2_000;
    expect(stripAnsi(dock.render(80)[0] ?? "")).toBe("◉ Working · 2s (Esc to abort)");

    dock.setActivity("preparing_tools");
    expect(stripAnsi(dock.render(80)[0] ?? "")).toBe("◉ Preparing tools · 0s (Esc to abort)");

    now = 5_000;
    dock.stopTimer();
    now = 10_000;
    expect(stripAnsi(dock.render(80)[0] ?? "")).toBe("◉ Preparing tools · 3s");
    expect(dock.hasActiveTimer()).toBe(false);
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
    expect(stripAnsi(block.render(80)[0] ?? "")).toBe("◆ Running (2s) (Esc to abort)");

    block.updateResult({ exitCode: 0, stdout: "/tmp" }, false);
    expect(stripAnsi(block.render(80)[0] ?? "")).toBe("◆ Ran");
  });
});
