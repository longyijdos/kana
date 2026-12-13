import {
  blendRgb,
  bold,
  type Color,
  color,
  renderPulseGlyph,
  renderShimmerText,
  truncateToWidth,
} from "../render";
import { useAnimationPhase } from "../runtime";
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

export function renderActivityLine(
  label: string,
  options: { detail?: string; hint?: string; animated?: boolean; phaseMs?: number } = {},
): string {
  const phaseMs = options.phaseMs ?? (options.animated ? useAnimationPhase() : undefined);
  const glyph =
    phaseMs !== undefined
      ? renderPulseGlyph("◉", {
          base: tuiTheme.textMuted,
          highlight: tuiTheme.warning,
          phaseMs,
          fallbackGlyph: "◌",
        })
      : color("◉", tuiTheme.warning);
  const title =
    phaseMs !== undefined
      ? renderShimmerText(label, {
          base: blendRgb(tuiTheme.textMuted, tuiTheme.textSecondary, 0.35),
          highlight: tuiTheme.text,
          phaseMs,
        })
      : color(label, tuiTheme.textSecondary);
  const detail = options.detail
    ? color(`${META_SEPARATOR}${options.detail}`, tuiTheme.textMuted)
    : "";
  const hint = options.hint ? color(` (${options.hint})`, tuiTheme.command) : "";
  return `${glyph} ${title}${detail}${hint}`;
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
