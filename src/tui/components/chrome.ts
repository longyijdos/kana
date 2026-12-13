import { bold, type Color, color, truncateToWidth } from "../render";
import { tuiTheme } from "../theme";

export const PROMPT_PREFIX = "❯ ";
export const SELECT_PREFIX = "› ";
export const UNSELECT_PREFIX = "  ";
export const META_SEPARATOR = " · ";
export const STATUS_SEPARATOR = " │ ";

export function renderRule(width: number, tone: Color = tuiTheme.border): string {
  return color("─".repeat(Math.max(1, width)), tone);
}

export function renderPanelTitle(
  label: string,
  meta?: string,
  tone: Color = tuiTheme.heading,
): string {
  const title = bold(color(label, tone));
  return meta ? `${title}${color(`${META_SEPARATOR}${meta}`, tuiTheme.textMuted)}` : title;
}

export function renderStripHeader(
  label: string,
  meta?: string,
  tone: Color = tuiTheme.heading,
): string {
  const heading = color(label, tone);
  return meta ? `${heading}${color(`${META_SEPARATOR}${meta}`, tuiTheme.textMuted)}` : heading;
}

export function renderFooterHint(parts: readonly string[], width: number): string {
  return truncateToWidth(color(parts.join(META_SEPARATOR), tuiTheme.textMuted), width);
}

export function renderOverflowIndicator(
  count: number,
  direction: "earlier" | "more" | "above" | "below",
  noun: string,
): string {
  const text =
    direction === "above" || direction === "below"
      ? `… ${count} ${noun} ${direction}`
      : `… ${count} ${direction} ${noun}`;
  return color(text, tuiTheme.textMuted);
}
