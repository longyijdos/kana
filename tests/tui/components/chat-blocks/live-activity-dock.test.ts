import { describe, expect, test } from "bun:test";
import { LiveActivityDock } from "../../../../src/tui/components";
import { stripAnsi } from "../../../../src/tui/render";

describe("LiveActivityDock", () => {
  test("renders nothing when idle without incomplete todos", () => {
    const dock = new LiveActivityDock();
    expect(dock.render(80)).toEqual([]);

    dock.setTodoItems([{ content: "Done", status: "completed" }]);
    expect(dock.render(80)).toEqual([]);
  });

  test("updates standalone run phases in place on one row without resetting same-phase timers", () => {
    let now = 0;
    const dock = new LiveActivityDock(() => now);

    dock.setActivity("working");
    expect(dock.render(80).map(stripAnsi)).toEqual(["◉ Working · 0s (Esc to abort)"]);

    now = 2_000;
    dock.setActivity("working");
    expect(dock.render(80).map(stripAnsi)).toEqual(["◉ Working · 2s (Esc to abort)"]);

    dock.setActivity("preparing_tools");
    expect(dock.render(80).map(stripAnsi)).toEqual(["◉ Preparing tools · 0s (Esc to abort)"]);

    dock.setActivity("awaiting_approval");
    expect(dock.render(80).map(stripAnsi)).toEqual(["◉ Waiting for approval"]);
    expect(dock.hasActiveTimer()).toBe(false);

    now = 5_000;
    dock.setActivity("running_tools", "read +2");
    now = 6_000;
    expect(dock.render(80).map(stripAnsi)).toEqual(["◉ Running read +2 · 1s (Esc to abort)"]);

    dock.setActivity("running_tools", "grep");
    now = 7_000;
    expect(dock.render(80).map(stripAnsi)).toEqual(["◉ Running grep · 2s (Esc to abort)"]);

    dock.clearActivity();
    expect(dock.render(80)).toEqual([]);
  });

  test("merges live activity into the pinned Plan header and adapts to tight budgets", () => {
    let now = 0;
    const dock = new LiveActivityDock(() => now);
    dock.setTodoItems([
      { content: "Inspect architecture", status: "completed" },
      { content: "Refactor renderer", status: "in_progress" },
      { content: "Run full check", status: "pending" },
    ]);

    const idleLines = dock.render(100).map(stripAnsi);
    expect(idleLines).toHaveLength(4);
    expect(idleLines[0]).toBe("Plan · 1/3 completed · 1 active");

    dock.setActivity("running_tools", "shell");
    now = 3_000;
    const activeLines = dock.render(100).map(stripAnsi);
    expect(activeLines).toHaveLength(4);
    expect(activeLines[0]).toBe("Plan · 1/3 completed · ◉ Running shell · 3s (Esc to abort)");
    expect(activeLines.slice(1)).toEqual(idleLines.slice(1));

    expect(dock.render(100, 1).map(stripAnsi)).toEqual([
      "Plan · 1/3 completed · ◉ Running shell · 3s",
    ]);
    expect(dock.render(100, 0)).toEqual([]);
  });
});
