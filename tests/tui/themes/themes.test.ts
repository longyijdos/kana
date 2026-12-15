import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getKanaConfigPaths } from "@/kana";
import {
  activeTuiThemeName,
  applyTuiTheme,
  tuiTheme,
  tuiThemeAppearance,
} from "../../../src/tui/theme";
import {
  BUILT_IN_TUI_THEMES,
  KANA_DARK_TUI_THEME,
  KANA_LIGHT_TUI_THEME,
  KANA_MOSS_TUI_THEME,
  listAvailableTuiThemes,
  loadTuiTheme,
  parseUserTuiTheme,
  ROSE_PINE_TUI_THEME,
  TOKYO_NIGHT_TUI_THEME,
  TUI_THEME_COLOR_KEYS,
} from "../../../src/tui/themes";
import { cleanupTempKanaHomes, createTempKanaHomeEnv } from "../../helpers/temp-kana-home";

afterEach(() => {
  applyTuiTheme(KANA_DARK_TUI_THEME);
  cleanupTempKanaHomes();
});

describe("TUI themes", () => {
  test("provides the curated built-in semantic themes", () => {
    expect(BUILT_IN_TUI_THEMES.map((theme) => theme.name)).toEqual([
      "kana-dark",
      "kana-light",
      "kana-moss",
      "tokyo-night",
      "rose-pine",
    ]);
    expect(KANA_DARK_TUI_THEME).toMatchObject({
      name: "kana-dark",
      source: "built-in",
      appearance: "dark",
      syntaxTheme: "github-dark-default",
      colors: {
        text: [230, 237, 243],
        accent: [88, 166, 255],
        success: [63, 185, 80],
        error: [255, 123, 114],
      },
    });
    expect(KANA_LIGHT_TUI_THEME).toMatchObject({
      name: "kana-light",
      source: "built-in",
      appearance: "light",
      syntaxTheme: "github-light-default",
      colors: {
        text: [31, 35, 40],
        accent: [9, 105, 218],
        success: [26, 127, 55],
        error: [207, 34, 46],
      },
    });
    expect(KANA_MOSS_TUI_THEME.syntaxTheme).toBe("everforest-dark");
    expect(TOKYO_NIGHT_TUI_THEME.syntaxTheme).toBe("tokyo-night");
    expect(ROSE_PINE_TUI_THEME.syntaxTheme).toBe("rose-pine");
  });

  test("switches the active palette and appearance at runtime", () => {
    applyTuiTheme(KANA_LIGHT_TUI_THEME);

    expect(tuiTheme).toBe(KANA_LIGHT_TUI_THEME.colors);
    expect(tuiThemeAppearance).toBe("light");
    expect(activeTuiThemeName).toBe("kana-light");

    applyTuiTheme(KANA_MOSS_TUI_THEME);

    expect(tuiTheme).toBe(KANA_MOSS_TUI_THEME.colors);
    expect(tuiThemeAppearance).toBe("dark");
    expect(activeTuiThemeName).toBe("kana-moss");
  });

  test("loads a standalone user theme from KANA_HOME without parsing sibling files", () => {
    const env = createTempKanaHomeEnv();
    const { themesDirectory } = getKanaConfigPaths(env);
    mkdirSync(themesDirectory, { recursive: true });
    writeFileSync(path.join(themesDirectory, "broken.json"), "{");
    writeFileSync(
      path.join(themesDirectory, "ocean.json"),
      `${JSON.stringify(themeDocument({ accent: "#123AbC" }))}\n`,
    );

    const theme = loadTuiTheme("ocean", env);

    expect(theme.name).toBe("ocean");
    expect(theme.source).toBe("user");
    expect(theme.appearance).toBe("dark");
    expect(theme.syntaxTheme).toBe("tokyo-night");
    expect(theme.colors.accent).toEqual([18, 58, 188]);
  });

  test("supports extending a built-in theme with partial overrides", () => {
    const theme = parseUserTuiTheme("ocean-light", {
      extends: "kana-light",
      syntaxTheme: "vitesse-light",
      colors: {
        accent: "#0055cc",
      },
    });

    expect(theme.appearance).toBe("light");
    expect(theme.syntaxTheme).toBe("vitesse-light");
    expect(theme.colors.accent).toEqual([0, 85, 204]);
    expect(theme.colors.text).toEqual(KANA_LIGHT_TUI_THEME.colors.text);
    expect(theme.colors.border).toEqual(KANA_LIGHT_TUI_THEME.colors.border);
  });

  test("lists built-in themes before valid sorted user themes", () => {
    const env = createTempKanaHomeEnv();
    const { themesDirectory } = getKanaConfigPaths(env);
    mkdirSync(themesDirectory, { recursive: true });
    writeFileSync(path.join(themesDirectory, "zebra.json"), "{}");
    writeFileSync(path.join(themesDirectory, "amber.json"), "{}");
    writeFileSync(path.join(themesDirectory, "tokyo-night.json"), "{}");
    writeFileSync(path.join(themesDirectory, "Invalid.json"), "{}");
    writeFileSync(path.join(themesDirectory, "notes.txt"), "ignored");

    expect(listAvailableTuiThemes(env)).toEqual([
      { name: "kana-dark", source: "built-in" },
      { name: "kana-light", source: "built-in" },
      { name: "kana-moss", source: "built-in" },
      { name: "tokyo-night", source: "built-in" },
      { name: "rose-pine", source: "built-in" },
      { name: "amber", source: "user" },
      { name: "zebra", source: "user" },
    ]);
  });

  test("reserves built-in names without reading a same-named user file", () => {
    const env = createTempKanaHomeEnv();
    const { themesDirectory } = getKanaConfigPaths(env);
    mkdirSync(themesDirectory, { recursive: true });
    writeFileSync(path.join(themesDirectory, "tokyo-night.json"), "{");

    expect(loadTuiTheme("kana-dark", env)).toBe(KANA_DARK_TUI_THEME);
    expect(loadTuiTheme("tokyo-night", env)).toBe(TOKYO_NIGHT_TUI_THEME);
  });

  test("does not confuse object prototype names with built-in themes", () => {
    const env = createTempKanaHomeEnv();
    const { themesDirectory } = getKanaConfigPaths(env);
    mkdirSync(themesDirectory, { recursive: true });
    writeFileSync(
      path.join(themesDirectory, "constructor.json"),
      `${JSON.stringify(themeDocument())}\n`,
    );

    expect(loadTuiTheme("constructor", env).source).toBe("user");
  });

  test("rejects malformed JSON and missing user themes with their paths", () => {
    const env = createTempKanaHomeEnv();
    const { themesDirectory } = getKanaConfigPaths(env);
    mkdirSync(themesDirectory, { recursive: true });
    writeFileSync(path.join(themesDirectory, "broken.json"), "{");

    expect(() => loadTuiTheme("broken", env)).toThrow(
      `Failed to parse TUI theme broken from ${path.join(themesDirectory, "broken.json")}.`,
    );
    expect(() => loadTuiTheme("missing", env)).toThrow(
      `Failed to read TUI theme missing from ${path.join(themesDirectory, "missing.json")}.`,
    );
  });

  test.each(["", ".", "..", "../ocean", "ocean/dark", "Ocean", "-ocean"])(
    "rejects unsafe theme name %j before reading the filesystem",
    (name) => {
      expect(() => loadTuiTheme(name, createTempKanaHomeEnv())).toThrow(
        `Invalid TUI theme name: ${name}.`,
      );
    },
  );

  test("requires every semantic color in a standalone theme", () => {
    const document = themeDocument();
    delete document.colors.text;

    expect(() => parseUserTuiTheme("incomplete", document)).toThrow(
      "TUI theme incomplete.colors.text is required.",
    );
  });

  test("rejects invalid colors, unsupported extends/syntax themes, and unknown fields", () => {
    expect(() => parseUserTuiTheme("invalid-color", themeDocument({ text: "red" }))).toThrow(
      "TUI theme invalid-color.colors.text must use #rrggbb format.",
    );
    expect(() =>
      parseUserTuiTheme("invalid-syntax", {
        ...themeDocument(),
        syntaxTheme: "not-a-shiki-theme",
      }),
    ).toThrow("TUI theme invalid-syntax.syntaxTheme must name a bundled Shiki theme.");
    expect(() =>
      parseUserTuiTheme("invalid-extends", {
        extends: "not-a-builtin",
      }),
    ).toThrow("TUI theme invalid-extends.extends must name a built-in Kana theme.");
    expect(() =>
      parseUserTuiTheme("unknown", {
        ...themeDocument(),
        extra: true,
      }),
    ).toThrow("TUI theme unknown contains unknown field extra.");
  });
});

type ThemeDocument = {
  syntaxTheme: string;
  colors: Record<string, string>;
};

function themeDocument(colors: Record<string, string> = {}): ThemeDocument {
  return {
    syntaxTheme: "tokyo-night",
    colors: {
      ...Object.fromEntries(TUI_THEME_COLOR_KEYS.map((key) => [key, "#010203"])),
      ...colors,
    },
  };
}
