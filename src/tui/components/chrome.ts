import {
  blendRgb,
  bold,
  type Color,
  color,
  renderPulseGlyph,
  renderShimmerText,
  truncateToWidth,
} from "../render";
import { markAnimatedLine, useAnimationPhase } from "../runtime";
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
  const dynamicPhaseMs =
    options.phaseMs === undefined && options.animated ? useAnimationPhase() : undefined;
  const phaseMs = options.phaseMs ?? dynamicPhaseMs;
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
  const marker =
    dynamicPhaseMs !== undefined
      ? markAnimatedLine(`${label}\0${options.detail ?? ""}\0${options.hint ?? ""}`)
      : "";
  return `${marker}${glyph} ${title}${detail}${hint}`;
}

export type RetryActivityState = {
  readonly attempt: number;
  readonly maxRetries: number;
  readonly retryAtMs: number;
  readonly reason: string;
};

export function renderRetryActivityLine(
  retry: RetryActivityState,
  nowMs: number,
  options: { hint?: string; animated?: boolean } = {},
): string | undefined {
  const remainingMs = retry.retryAtMs - nowMs;
  if (remainingMs <= 0) {
    return undefined;
  }
  const countdown = remainingMs < 1_000 ? "<1s" : `${Math.ceil(remainingMs / 1_000)}s`;
  return renderActivityLine(`Retrying ${retry.attempt}/${retry.maxRetries} in ${countdown}`, {
    detail: retry.reason,
    hint: options.hint,
    animated: options.animated,
  });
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
