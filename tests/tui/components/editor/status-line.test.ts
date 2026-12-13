import { describe, expect, test } from "bun:test";
import { Editor } from "@/tui/components";
import { color, stripAnsi } from "@/tui/render";
import { tuiTheme } from "@/tui/theme";

describe("prompt editor status line", () => {
  test("renders model and context usage without run phase clutter", () => {
    const editor = new Editor({ model: "deepseek-v4-pro · high" });

    editor.updateStatus({
      contextUsedPercent: 12,
    });

    const statusLine = editor.render(120).at(-1) ?? "";
    const rendered = stripAnsi(statusLine);

    expect(rendered).toStartWith("deepseek-v4-pro · high │ Context ~12% used");
    expect(rendered).not.toContain("Idle");
    expect(rendered).not.toContain("Ctrl+C exit");
    expect(statusLine).toContain(color("Context ~12% used", tuiTheme.info));
  });

  test("keeps clean mode visible in the status line", () => {
    const editor = new Editor({
      cleanMode: true,
      model: "deepseek-v4-pro · high",
    });

    const rendered = stripAnsi(editor.render(120).at(-1) ?? "");

    expect(rendered).toStartWith("deepseek-v4-pro · high │ Clean");
  });

  test("renders active Plan checklist below the status line and hides it when completed", () => {
    const editor = new Editor({ model: "deepseek-v4-pro · high" });
    editor.setTodoItems([
      { content: "Inspect architecture", status: "completed" },
      { content: "Refactor renderer", status: "in_progress" },
      { content: "Run full check", status: "pending" },
    ]);

    const lines = editor.render(120, 14).map(stripAnsi);
    expect(lines.some((line) => line.includes("Plan · 1/3 completed · 1 active"))).toBe(true);
    expect(lines.some((line) => line.includes("◉ Refactor renderer"))).toBe(true);

    editor.setTodoItems([
      { content: "Inspect architecture", status: "completed" },
      { content: "Refactor renderer", status: "completed" },
      { content: "Run full check", status: "completed" },
    ]);
    expect(editor.render(120, 14).map(stripAnsi).join("\n")).not.toContain("Plan ·");
  });

  test("hides status line and Plan while the slash command palette is open", () => {
    const editor = new Editor({ model: "deepseek-v4-pro · high" });
    editor.setTodoItems([{ content: "Active task", status: "in_progress" }]);

    editor.setText("/");
    const paletteView = stripAnsi(editor.render(120).join("\n"));
    expect(paletteView).not.toContain("deepseek-v4-pro · high");
    expect(paletteView).not.toContain("Plan ·");

    editor.setText("/quit ");
    const restoredView = stripAnsi(editor.render(120).join("\n"));
    expect(restoredView).toContain("deepseek-v4-pro · high");
    expect(restoredView).toContain("Plan ·");
  });
});
