import { KANA_DARK_TUI_THEME } from "./themes/builtins";
import type { TuiPalette, TuiTheme, TuiThemeAppearance } from "./themes/types";

export let tuiTheme: TuiPalette = KANA_DARK_TUI_THEME.colors;
export let tuiThemeAppearance: TuiThemeAppearance = KANA_DARK_TUI_THEME.appearance;
export let activeTuiThemeName: string = KANA_DARK_TUI_THEME.name;

export function applyTuiTheme(theme: TuiTheme): void {
  tuiTheme = theme.colors;
  tuiThemeAppearance = theme.appearance;
  activeTuiThemeName = theme.name;
}
