import type { ResolvedTuiTheme } from "./types";

export const KANA_DARK_TUI_THEME = {
  name: "kana-dark",
  source: "built-in",
  appearance: "dark",
  syntaxTheme: "github-dark-default",
  colors: {
    text: [230, 237, 243],
    textSecondary: [177, 186, 196],
    textMuted: [139, 148, 158],
    border: [72, 79, 88],
    rule: [48, 54, 61],
    accent: [88, 166, 255],
    heading: [121, 192, 255],
    command: [188, 140, 255],
    info: [57, 197, 207],
    success: [63, 185, 80],
    warning: [210, 153, 34],
    error: [255, 123, 114],
    diffInsertBg: [28, 68, 40],
    diffDeleteBg: [86, 49, 50],
  },
} satisfies ResolvedTuiTheme;

export const KANA_LIGHT_TUI_THEME = {
  name: "kana-light",
  source: "built-in",
  appearance: "light",
  syntaxTheme: "github-light-default",
  colors: {
    text: [31, 35, 40],
    textSecondary: [87, 96, 106],
    textMuted: [110, 119, 129],
    border: [175, 184, 193],
    rule: [208, 215, 222],
    accent: [9, 105, 218],
    heading: [9, 105, 218],
    command: [130, 80, 223],
    info: [27, 124, 131],
    success: [26, 127, 55],
    warning: [154, 103, 0],
    error: [207, 34, 46],
    diffInsertBg: [218, 251, 225],
    diffDeleteBg: [255, 235, 233],
  },
} satisfies ResolvedTuiTheme;

export const KANA_MOSS_TUI_THEME = {
  name: "kana-moss",
  source: "built-in",
  appearance: "dark",
  syntaxTheme: "everforest-dark",
  colors: {
    text: [211, 198, 170],
    textSecondary: [157, 169, 160],
    textMuted: [133, 146, 137],
    border: [86, 99, 95],
    rule: [66, 80, 71],
    accent: [167, 192, 128],
    heading: [131, 192, 146],
    command: [214, 153, 182],
    info: [127, 187, 179],
    success: [167, 192, 128],
    warning: [219, 188, 127],
    error: [230, 126, 128],
    diffInsertBg: [60, 72, 65],
    diffDeleteBg: [81, 64, 69],
  },
} satisfies ResolvedTuiTheme;

export const TOKYO_NIGHT_TUI_THEME = {
  name: "tokyo-night",
  source: "built-in",
  appearance: "dark",
  syntaxTheme: "tokyo-night",
  colors: {
    text: [192, 202, 245],
    textSecondary: [169, 177, 214],
    textMuted: [115, 122, 162],
    border: [65, 72, 104],
    rule: [41, 46, 66],
    accent: [122, 162, 247],
    heading: [125, 207, 255],
    command: [187, 154, 247],
    info: [42, 195, 222],
    success: [158, 206, 106],
    warning: [224, 175, 104],
    error: [247, 118, 142],
    diffInsertBg: [32, 48, 59],
    diffDeleteBg: [55, 34, 44],
  },
} satisfies ResolvedTuiTheme;

export const ROSE_PINE_TUI_THEME = {
  name: "rose-pine",
  source: "built-in",
  appearance: "dark",
  syntaxTheme: "rose-pine",
  colors: {
    text: [224, 222, 244],
    textSecondary: [144, 140, 170],
    textMuted: [126, 122, 150],
    border: [82, 79, 103],
    rule: [64, 61, 82],
    accent: [235, 188, 186],
    heading: [156, 207, 216],
    command: [196, 167, 231],
    info: [127, 181, 196],
    success: [140, 193, 184],
    warning: [246, 193, 119],
    error: [235, 111, 146],
    diffInsertBg: [40, 59, 66],
    diffDeleteBg: [67, 39, 56],
  },
} satisfies ResolvedTuiTheme;

export const BUILT_IN_TUI_THEMES: readonly ResolvedTuiTheme[] = [
  KANA_DARK_TUI_THEME,
  KANA_LIGHT_TUI_THEME,
  KANA_MOSS_TUI_THEME,
  TOKYO_NIGHT_TUI_THEME,
  ROSE_PINE_TUI_THEME,
];

const BUILT_IN_TUI_THEMES_BY_NAME = new Map<string, ResolvedTuiTheme>(
  BUILT_IN_TUI_THEMES.map((theme) => [theme.name, theme]),
);

export function getBuiltInTuiTheme(name: string): ResolvedTuiTheme | undefined {
  return BUILT_IN_TUI_THEMES_BY_NAME.get(name);
}
