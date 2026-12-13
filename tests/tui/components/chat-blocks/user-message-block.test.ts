import { describe, expect, test } from "bun:test";
import { UserMessageBlock } from "../../../../src/tui/components";
import { bold, color, stripAnsi, visibleWidth } from "../../../../src/tui/render";
import { tuiTheme } from "../../../../src/tui/theme";
import { messageIdentityForTest } from "../../../helpers/messages";

describe("tui user message block", () => {
  test("renders clean borderless rows in the theme accent color", () => {
    const rendered = new UserMessageBlock("hello\nworld").render(20);

    expect(rendered.map(stripAnsi)).toEqual(["❯ hello", "  world"]);
    expect(rendered.join("\n")).not.toContain("\x1b[48;");
    expect(rendered.join("\n")).not.toContain("\x1b[K");
    expect(rendered[0]).toBe(
      `${bold(color("❯ ", tuiTheme.accent))}${color("hello", tuiTheme.accent)}`,
    );
    expect(rendered[1]).toBe(`  ${color("world", tuiTheme.accent)}`);
  });

  test("wraps by cell width and aligns continuation rows with the text", () => {
    const rendered = new UserMessageBlock("ab界cd").render(8);

    expect(rendered.map(stripAnsi)).toEqual(["❯ ab界c", "  d"]);
    expect(rendered.every((line) => visibleWidth(line) <= 8)).toBe(true);
  });

  test("displays control characters as text after a prompt is submitted", () => {
    const rendered = new UserMessageBlock("A\t\x1b[31m\r\nB").render(20);

    expect(rendered.map(stripAnsi)).toEqual(["❯ A␉␛[31m", "  B"]);
    expect(rendered.join("\n")).not.toContain("\x1b[31m");
  });

  test("renders image attachment metadata without exposing encoded bytes", () => {
    const rendered = new UserMessageBlock({
      ...messageIdentityForTest("user"),
      role: "user",
      content: "",
      images: [
        {
          mimeType: "image/png",
          data: "eA==",
          width: 32,
          height: 16,
        },
      ],
    }).render(48);
    const plain = rendered.map(stripAnsi);

    expect(plain).toContainEqual(expect.stringContaining("[Image 1 · PNG · 32×16 · 1 KB]"));
    expect(rendered.join("\n")).not.toContain("eA==");
  });
});
