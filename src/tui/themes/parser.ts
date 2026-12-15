import { type BundledTheme, bundledThemes } from "shiki";
import { Type } from "typebox";
import { parseWithSchema, strictObject } from "@/utils";
import { BUILT_IN_TUI_THEMES, getBuiltInTuiTheme } from "./builtins";
import {
  TUI_THEME_COLOR_KEYS,
  type TuiPalette,
  type TuiTheme,
  type TuiThemeAppearance,
  type TuiThemeColorKey,
} from "./types";

const HEX_COLOR = Type.String({
  pattern: "^#[0-9a-fA-F]{6}$",
  errorMessage: "must use #rrggbb format",
});

const APPEARANCE = Type.String({
  enum: ["dark", "light"],
  errorMessage: 'must be "dark" or "light"',
});

const SYNTAX_THEME = Type.String({
  enum: Object.keys(bundledThemes),
  errorMessage: "must name a bundled Shiki theme",
});

const EXTENDS = Type.String({
  enum: BUILT_IN_TUI_THEMES.map((theme) => theme.name),
  errorMessage: "must name a built-in Kana theme",
});

const FULL_COLORS = strictObject(
  Object.fromEntries(TUI_THEME_COLOR_KEYS.map((key) => [key, HEX_COLOR])) as Record<
    TuiThemeColorKey,
    typeof HEX_COLOR
  >,
);

const PARTIAL_COLORS = strictObject(
  Object.fromEntries(TUI_THEME_COLOR_KEYS.map((key) => [key, Type.Optional(HEX_COLOR)])) as Record<
    TuiThemeColorKey,
    ReturnType<typeof Type.Optional<typeof HEX_COLOR>>
  >,
);

const STANDALONE_THEME_SCHEMA = strictObject({
  appearance: Type.Optional(APPEARANCE),
  syntaxTheme: SYNTAX_THEME,
  colors: FULL_COLORS,
});

const EXTENDED_THEME_SCHEMA = strictObject({
  extends: EXTENDS,
  appearance: Type.Optional(APPEARANCE),
  syntaxTheme: Type.Optional(SYNTAX_THEME),
  colors: Type.Optional(PARTIAL_COLORS),
});

export function parseUserTuiTheme(name: string, value: unknown): TuiTheme {
  const hasExtends =
    typeof value === "object" && value !== null && !Array.isArray(value) && "extends" in value;

  if (hasExtends) {
    const theme = parseWithSchema(EXTENDED_THEME_SCHEMA, value, `TUI theme ${name}`);
    const base = getBuiltInTuiTheme(theme.extends)!;
    const colors = { ...base.colors } as Record<TuiThemeColorKey, TuiPalette[TuiThemeColorKey]>;
    for (const key of TUI_THEME_COLOR_KEYS) {
      const hex = theme.colors?.[key];
      if (hex !== undefined) {
        colors[key] = parseHexColor(hex);
      }
    }
    return {
      name,
      appearance: (theme.appearance as TuiThemeAppearance | undefined) ?? base.appearance,
      syntaxTheme: (theme.syntaxTheme as BundledTheme | undefined) ?? base.syntaxTheme,
      colors,
    };
  }

  const theme = parseWithSchema(STANDALONE_THEME_SCHEMA, value, `TUI theme ${name}`);
  const colors = {} as Record<TuiThemeColorKey, TuiPalette[TuiThemeColorKey]>;
  for (const key of TUI_THEME_COLOR_KEYS) {
    colors[key] = parseHexColor(theme.colors[key]);
  }
  return {
    name,
    appearance: (theme.appearance as TuiThemeAppearance | undefined) ?? "dark",
    syntaxTheme: theme.syntaxTheme as BundledTheme,
    colors,
  };
}

function parseHexColor(hex: string): TuiPalette[TuiThemeColorKey] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}
