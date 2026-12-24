import { describe, expect, test } from "bun:test";
import { TextPrompt } from "../../../src/tui/components";
import { bold, color, stripAnsi } from "../../../src/tui/render";
import { CURSOR_MARKER, stripCursorMarker } from "../../../src/tui/runtime";
import { tuiTheme } from "../../../src/tui/theme";

describe("text prompt", () => {
  test("renders a title and editable input without a status line", () => {
    const prompt = new TextPrompt({
      title: "Compaction request (optional)",
      placeholder: "No additional request",
      onSubmit: () => {},
      onCancel: () => {},
    });

    const rendered = prompt.render(40, 8);
    const visible = rendered.map((line) => stripAnsi(stripCursorMarker(line)));

    expect(visible[0]).toBe("Compaction request (optional)");
    expect(rendered[0]).toBe(bold(color("Compaction request (optional)", tuiTheme.heading)));
    expect(visible.some((line) => line.includes("❯ No additional request"))).toBe(true);
    expect(visible.some((line) => line.includes("╭"))).toBe(false);
    expect(rendered.filter((line) => line.includes(CURSOR_MARKER))).toHaveLength(1);
    expect(visible.some((line) => line.includes("idle"))).toBe(false);
  });

  test("edits on grapheme boundaries and submits with enter", () => {
    const submitted: string[] = [];
    const prompt = new TextPrompt({
      title: "Request",
      initialValue: "A👨‍👩‍👧‍👦B",
      onSubmit: (value) => submitted.push(value),
      onCancel: () => {},
    });

    prompt.handleInput("\x1b[D");
    prompt.handleInput("\x7f");
    prompt.handleInput("\r");

    expect(submitted).toEqual(["AB"]);
  });

  test("normalizes fragmented bracketed paste and supports explicit newlines", () => {
    const submitted: string[] = [];
    const prompt = new TextPrompt({
      title: "Request",
      onSubmit: (value) => submitted.push(value),
      onCancel: () => {},
    });

    prompt.handleInput("\x1b[200~first\t\r\n");
    prompt.handleInput("second\x1b[201~");
    expect(stripAnsi(prompt.render(40).join("\n"))).toContain("❯ first␉");
    prompt.handleInput("\x1b[13;2u");
    prompt.handleInput("third");
    prompt.handleInput("\r");

    expect(submitted).toEqual(["first\t\nsecond\nthird"]);
  });

  test("shares configurable long-paste collapsing with the main editor", () => {
    const pastedText = "界".repeat(1_000);
    const collapsed = new TextPrompt({
      title: "Request",
      onSubmit: () => {},
      onCancel: () => {},
    });
    const expanded = new TextPrompt({
      title: "Request",
      collapseLongPastes: false,
      onSubmit: () => {},
      onCancel: () => {},
    });

    collapsed.handleInput(`\x1b[200~${pastedText}\x1b[201~`);
    expanded.handleInput(`\x1b[200~${pastedText}\x1b[201~`);

    expect(stripAnsi(collapsed.render(80).join("\n"))).toContain("[Pasted 1,000 chars]");
    expect(stripAnsi(expanded.render(80).join("\n"))).not.toContain("[Pasted");

    collapsed.handleInput("\x7f");
    expanded.handleInput("\x7f");

    expect(collapsed.getText()).toBe("");
    expect(expanded.getText()).toBe("界".repeat(999));
  });

  test("allows an empty submission and cancels with escape", () => {
    const submitted: string[] = [];
    let cancelled = false;
    const prompt = new TextPrompt({
      title: "Request",
      onSubmit: (value) => submitted.push(value),
      onCancel: () => {
        cancelled = true;
      },
    });

    prompt.handleInput("\r");
    prompt.handleInput("\x1b");

    expect(submitted).toEqual([""]);
    expect(cancelled).toBe(true);
  });

  test("keeps the cursor visible within a short available height", () => {
    const prompt = new TextPrompt({
      title: "Request",
      initialValue: "one two three four five six seven",
      onSubmit: () => {},
      onCancel: () => {},
    });

    const rendered = prompt.render(16, 4);

    expect(rendered).toHaveLength(4);
    expect(rendered.filter((line) => line.includes(CURSOR_MARKER))).toHaveLength(1);
    expect(stripAnsi(stripCursorMarker(rendered.join("\n")))).not.toContain("one two");
  });
});
