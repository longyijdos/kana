import { afterEach, describe, expect, test } from "bun:test";
import { TextBlock } from "../../../../src/tui/components";
import { applyTuiTheme } from "../../../../src/tui/theme";
import { KANA_DARK_TUI_THEME, KANA_LIGHT_TUI_THEME } from "../../../../src/tui/themes";

describe("tui text block", () => {
  afterEach(() => {
    applyTuiTheme(KANA_DARK_TUI_THEME);
  });

  test("renders the prefix only on the first line", () => {
    expect(new TextBlock("hello\nworld", { prefix: "> " }).render(20)).toEqual([
      "> hello",
      "world",
    ]);
  });

  test("does not repeat the prefix on wrapped lines", () => {
    expect(new TextBlock("abcdef", { prefix: "> " }).render(5)).toEqual(["> abc", "def"]);
  });

  test("invalidates cached output when text changes", () => {
    const block = new TextBlock("before");

    expect(block.render(20)).toEqual(["before"]);

    block.setText("after");

    expect(block.render(20)).toEqual(["after"]);
  });

  test("resolves semantic theme color keys dynamically after a theme switch", () => {
    applyTuiTheme(KANA_DARK_TUI_THEME);
    const block = new TextBlock("Failed", { color: "error" });
    const darkLine = block.render(20)[0] ?? "";
    expect(darkLine).toContain(`\x1b[38;2;${KANA_DARK_TUI_THEME.colors.error.join(";")}m`);

    applyTuiTheme(KANA_LIGHT_TUI_THEME);
    block.invalidate();
    const lightLine = block.render(20)[0] ?? "";
    expect(lightLine).toContain(`\x1b[38;2;${KANA_LIGHT_TUI_THEME.colors.error.join(";")}m`);
    expect(lightLine).not.toBe(darkLine);
  });
});
