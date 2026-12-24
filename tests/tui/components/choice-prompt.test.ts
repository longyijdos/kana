import { describe, expect, test } from "bun:test";
import { ChoicePrompt, createConfirmationPrompt } from "../../../src/tui/components";
import { bold, color, stripAnsi } from "../../../src/tui/render";
import { tuiTheme } from "../../../src/tui/theme";

describe("choice prompt", () => {
  test("renders the default selection", () => {
    const prompt = new ChoicePrompt({
      title: "Delete session?",
      detail: "Example session",
      options: [
        { value: "no", label: "No, keep it" },
        { value: "yes", label: "Yes, delete" },
      ],
      defaultValue: "no",
      onSelect: () => {},
    });

    const rendered = prompt.render(80);

    expect(rendered.map(stripAnsi)).toEqual([
      "Delete session?",
      "Example session",
      "› No, keep it",
      "  Yes, delete",
      "↑/↓ move · Enter select",
    ]);
    expect(rendered[0]).toBe(bold(color("Delete session?", tuiTheme.heading)));
    expect(rendered[2]).toBe(color("› No, keep it", tuiTheme.accent));
  });

  test("colors a title hint separately and truncates the whole title line", () => {
    const prompt = new ChoicePrompt({
      title: "Allow tool?",
      titleHint: "Shift+Tab to stop asking",
      options: [
        { value: "yes", label: "Allow once" },
        { value: "no", label: "Deny" },
      ],
      defaultValue: "yes",
      onSelect: () => {},
    });

    expect(prompt.render(80)[0]).toBe(
      bold(color("Allow tool?", tuiTheme.heading)) +
        color(" (Shift+Tab to stop asking)", tuiTheme.command),
    );
    expect(stripAnsi(prompt.render(20)[0] ?? "")).toBe("Allow tool? (Shift+…");
  });

  test("wraps detail text instead of truncating it", () => {
    const prompt = new ChoicePrompt({
      title: "Run command?",
      detail: "bash -lc 'printf hello && printf world'",
      options: [
        { value: "yes", label: "Allow once" },
        { value: "no", label: "Deny" },
      ],
      defaultValue: "yes",
      onSelect: () => {},
    });

    const rendered = prompt.render(16).map(stripAnsi);

    expect(rendered).toEqual([
      "Run command?",
      "bash -lc 'printf",
      " hello && printf",
      " world'",
      "› Allow once",
      "  Deny",
      "↑/↓ move · Ente…",
    ]);
  });

  test("pages long detail within the available height while keeping options visible", () => {
    const prompt = new ChoicePrompt({
      title: "Run command?",
      detail: Array.from({ length: 10 }, (_, index) => `detail line ${index + 1}`).join("\n"),
      options: [
        { value: "yes", label: "Allow once" },
        { value: "no", label: "Deny" },
      ],
      defaultValue: "yes",
      onSelect: () => {},
    });

    const firstPage = prompt.render(40, 10).map(stripAnsi);

    expect(firstPage.length).toBeLessThanOrEqual(10);
    expect(firstPage).toContain("detail line 1");
    expect(firstPage).not.toContain("detail line 5");
    expect(firstPage).toContain("… 6 detail lines below");
    expect(firstPage.at(-1)).toContain("←/→ page");
    expect(firstPage).toContain("› Allow once");
    expect(firstPage).toContain("  Deny");

    prompt.handleInput("\x1b[C");

    const secondPage = prompt.render(40, 10).map(stripAnsi);

    expect(secondPage.length).toBeLessThanOrEqual(10);
    expect(secondPage).toContain("detail line 5");
    expect(secondPage).not.toContain("detail line 1");
    expect(secondPage).toContain("› Allow once");

    prompt.handleInput("\x1b[D");
    expect(prompt.render(40, 10).map(stripAnsi)).toContain("detail line 1");

    prompt.handleInput("\x1b[6~");
    expect(prompt.render(40, 10).map(stripAnsi)).toContain("detail line 5");
  });

  test("clamps at boundaries and supports Home/End without using left and right", () => {
    let selected: string | undefined;
    const prompt = new ChoicePrompt({
      title: "Delete session?",
      options: [
        { value: "no", label: "No, keep it" },
        { value: "yes", label: "Yes, delete" },
      ],
      defaultValue: "no",
      onSelect: (value) => {
        selected = value;
      },
    });

    // Pressing Up at the first option stays on the safe default rather than wrapping.
    prompt.handleInput("\x1b[A");
    prompt.handleInput("\x1b[C");
    prompt.handleInput("\r");
    expect(selected).toBe("no");

    prompt.handleInput("\x1b[F");
    prompt.handleInput("\r");
    expect(selected).toBe("yes");

    prompt.handleInput("\x1b[H");
    prompt.handleInput("\r");
    expect(selected).toBe("no");
  });

  test("cancels with escape when a cancel handler is provided", () => {
    let cancelled = false;
    const prompt = new ChoicePrompt({
      title: "Usage scope",
      options: [
        { value: "session", label: "Session" },
        { value: "project", label: "Project" },
      ],
      defaultValue: "session",
      onSelect: () => {},
      onCancel: () => {
        cancelled = true;
      },
    });

    prompt.handleInput("\x1b");

    expect(cancelled).toBe(true);
  });

  test("pages long option lists within availableHeight while keeping the selected option visible", () => {
    const options = Array.from({ length: 13 }, (_, index) => ({
      value: `theme-${index + 1}`,
      label: `theme-${index + 1}`,
    }));
    const prompt = new ChoicePrompt({
      title: "Select theme",
      options,
      defaultValue: "theme-1",
      onSelect: () => {},
      onCancel: () => {},
    });

    const firstPage = prompt.render(40, 6).map(stripAnsi);
    expect(firstPage.length).toBeLessThanOrEqual(6);
    expect(firstPage).toContain("› theme-1");
    expect(firstPage.some((line) => line.includes("options below"))).toBe(true);

    prompt.handleInput("\x1b[C");
    const nextPage = prompt.render(40, 6).map(stripAnsi);
    expect(nextPage.length).toBeLessThanOrEqual(6);
    expect(nextPage.some((line) => line.startsWith("› "))).toBe(true);
    expect(nextPage).not.toContain("› theme-1");
  });

  test("createConfirmationPrompt defaults safely to cancel and exposes the escape label", () => {
    const events: string[] = [];
    const prompt = createConfirmationPrompt({
      title: "Delete item?",
      detail: "Item details",
      cancelLabel: "No, keep it",
      confirmLabel: "Yes, delete",
      escapeLabel: "back",
      onConfirm: () => events.push("confirm"),
      onCancel: () => events.push("cancel"),
    });

    const rendered = prompt.render(80);
    expect(rendered[0]).toBe(bold(color("Delete item?", tuiTheme.error)));
    expect(rendered.map(stripAnsi)).toEqual([
      "Delete item?",
      "Item details",
      "› No, keep it",
      "  Yes, delete",
      "↑/↓ move · Enter select · Esc back",
    ]);

    prompt.handleInput("\x1b");
    prompt.handleInput("\x1b[B");
    prompt.handleInput("\r");
    expect(events).toEqual(["cancel", "confirm"]);
  });
});
