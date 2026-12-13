import type { BundledTheme } from "shiki";

export const TUI_THEME_COLOR_KEYS = [
  "text",
  "textSecondary",
  "textMuted",
  "border",
  "rule",
  "accent",
  "heading",
  "command",
  "info",
  "success",
  "warning",
  "error",
  "diffInsertBg",
  "diffDeleteBg",
] as const;

export type TuiThemeColorKey = (typeof TUI_THEME_COLOR_KEYS)[number];
export type TuiThemeAppearance = "dark" | "light";
type TuiThemeColor = readonly [red: number, green: number, blue: number];
export type TuiPalette = Readonly<Record<TuiThemeColorKey, TuiThemeColor>>;

export type TuiTheme = {
  readonly name: string;
  readonly appearance: TuiThemeAppearance;
  readonly syntaxTheme: BundledTheme;
  readonly colors: TuiPalette;
};

export type ResolvedTuiTheme = TuiTheme & {
  readonly source: "built-in" | "user";
};

export type TuiThemeOption = {
  readonly name: string;
  readonly source: "built-in" | "user";
};
