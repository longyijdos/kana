import { backgroundColor, getTerminalColorMode } from "../render";
import { tuiThemeAppearance } from "../theme";
import type { TuiThemeAppearance } from "../themes";

const PIXEL = "  ";
const VISIBLE_PIXEL = "██";

export const LOGO_COLORS = {
  l: [88, 184, 73],
  h: [158, 220, 91],
  s: [82, 167, 66],
} as const;

const LIGHT_LOGO_COLORS = {
  l: [46, 139, 58],
  h: [84, 178, 66],
  s: [34, 114, 48],
} as const;

export const LOGO_PIXELS = [
  "......h....",
  ".....hlh...",
  "...h..s....",
  "..hlsss.h..",
  "...h..sslh.",
  ".....s..h..",
  "....s......",
] as const;

export function renderWelcomeLogoLines(
  appearance: TuiThemeAppearance = tuiThemeAppearance,
): string[] {
  const colored = getTerminalColorMode() !== "uncolored";
  const palette = appearance === "light" ? LIGHT_LOGO_COLORS : LOGO_COLORS;
  return LOGO_PIXELS.map((row) =>
    [...row]
      .map((pixel) => {
        if (pixel === ".") {
          return PIXEL;
        }
        return colored
          ? backgroundColor(PIXEL, palette[pixel as keyof typeof LOGO_COLORS])
          : VISIBLE_PIXEL;
      })
      .join(""),
  );
}
