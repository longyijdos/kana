import { describe, expect, test } from "bun:test";
import { TodoChecklistBlock } from "../../../../src/tui/components";
import { stripAnsi } from "../../../../src/tui/render";

describe("TodoChecklistBlock", () => {
  test("renders nothing when the todo list is empty", () => {
    const block = new TodoChecklistBlock();
    expect(block.render(80)).toEqual([]);
  });

  test("renders a compact tree while items are active or pending", () => {
    const block = new TodoChecklistBlock([
      { content: "Build shared chrome", status: "completed" },
      { content: "Implement tool grouping", status: "in_progress" },
      { content: "Run full checks", status: "pending" },
    ]);

    expect(block.render(80).map(stripAnsi)).toEqual([
      "Plan · 1/3 completed · 1 active",
      "  └ ✓ Build shared chrome",
      "    ◉ Implement tool grouping",
      "    ○ Run full checks",
    ]);
  });

  test("windows long checklists around the active item and hints /todo", () => {
    const block = new TodoChecklistBlock([
      { content: "Step 1", status: "completed" },
      { content: "Step 2", status: "completed" },
      { content: "Step 3", status: "completed" },
      { content: "Step 4", status: "in_progress" },
      { content: "Step 5", status: "pending" },
      { content: "Step 6", status: "pending" },
      { content: "Step 7", status: "pending" },
    ]);

    expect(block.render(80).map(stripAnsi)).toEqual([
      "Plan · 3/7 completed · 1 active",
      "  └ ✓ Step 3",
      "    ◉ Step 4",
      "    ○ Step 5",
      "    ○ Step 6",
      "    … 3 more · /todo",
    ]);
  });

  test("hides automatically when every item is completed", () => {
    const block = new TodoChecklistBlock([
      { content: "First step", status: "completed" },
      { content: "Second step", status: "completed" },
    ]);

    expect(block.render(80)).toEqual([]);
  });

  test("adapts to constrained height budgets by collapsing to one row or hiding", () => {
    const block = new TodoChecklistBlock([
      { content: "Build shared chrome", status: "completed" },
      { content: "Implement tool grouping", status: "in_progress" },
      { content: "Run full checks", status: "pending" },
    ]);

    expect(block.render(80, 0)).toEqual([]);
    expect(block.render(80, 1).map(stripAnsi)).toEqual([
      "Plan · 1/3 completed · ◉ Implement tool grouping",
    ]);
    const twoRow = block.render(80, 2).map(stripAnsi);
    expect(twoRow).toHaveLength(2);
    expect(twoRow[0]).toContain("Plan · 1/3 completed");
    expect(twoRow[1]).toContain("◉ Implement tool grouping");
    expect(block.render(80, 3).map(stripAnsi)).toEqual([
      "Plan · 1/3 completed · 1 active",
      "  └ ◉ Implement tool grouping",
      "    … 2 more · /todo",
    ]);
  });
});
