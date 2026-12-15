import { color, getTerminalColorMode, RESET, type RgbColor } from "./ansi";
import { graphemeSegments } from "./graphemes";

const DEFAULT_SWEEP_MS = 1_800;
const DEFAULT_SWEEP_PADDING = 6;
const DEFAULT_BAND_HALF_WIDTH = 3.5;
const DEFAULT_PULSE_PERIOD_MS = 1_600;
const FALLBACK_BLINK_MS = 600;
const ANSI256_HIGHLIGHT_THRESHOLD = 0.55;

type ShimmerTextOptions = {
  readonly base: RgbColor;
  readonly highlight: RgbColor;
  readonly phaseMs: number;
  readonly sweepMs?: number;
  readonly padding?: number;
  readonly bandHalfWidth?: number;
};

type PulseGlyphOptions = {
  readonly base: RgbColor;
  readonly highlight: RgbColor;
  readonly phaseMs: number;
  readonly periodMs?: number;
  readonly fallbackGlyph?: string;
};

export function blendRgb(from: RgbColor, to: RgbColor, ratio: number): RgbColor {
  const t = Math.max(0, Math.min(1, ratio));
  return [
    Math.round(from[0] + (to[0] - from[0]) * t),
    Math.round(from[1] + (to[1] - from[1]) * t),
    Math.round(from[2] + (to[2] - from[2]) * t),
  ];
}

export function renderShimmerText(text: string, options: ShimmerTextOptions): string {
  if (!text) {
    return "";
  }

  const mode = getTerminalColorMode();
  if (mode === "uncolored") {
    return text;
  }

  const segments = graphemeSegments(text);
  const sweepMs = Math.max(1, options.sweepMs ?? DEFAULT_SWEEP_MS);
  const padding = options.padding ?? DEFAULT_SWEEP_PADDING;
  const bandHalfWidth = Math.max(0.5, options.bandHalfWidth ?? DEFAULT_BAND_HALF_WIDTH);
  const period = segments.length + padding * 2;
  const normalizedPhase = ((options.phaseMs % sweepMs) + sweepMs) % sweepMs;
  const waveCenter = (normalizedPhase / sweepMs) * period - padding;

  let output = "";
  let currentKey: string | undefined;

  for (let index = 0; index < segments.length; index += 1) {
    const distance = Math.abs(index - waveCenter);
    const intensity =
      distance <= bandHalfWidth ? 0.5 * (1 + Math.cos((Math.PI * distance) / bandHalfWidth)) : 0;

    const rgb =
      mode === "truecolor"
        ? blendRgb(options.base, options.highlight, intensity)
        : intensity >= ANSI256_HIGHLIGHT_THRESHOLD
          ? options.highlight
          : options.base;
    const key = `${rgb[0]},${rgb[1]},${rgb[2]}`;

    if (key !== currentKey) {
      // Strip trailing reset from color() so consecutive styled runs share one reset.
      const styled = color("", rgb);
      output += styled.endsWith(RESET) ? styled.slice(0, -RESET.length) : styled;
      currentKey = key;
    }

    output += segments[index]!.segment;
  }

  return currentKey === undefined ? text : `${output}${RESET}`;
}

export function renderPulseGlyph(glyph: string, options: PulseGlyphOptions): string {
  const mode = getTerminalColorMode();
  const phaseMs = Math.max(0, options.phaseMs);
  const fallbackGlyph = options.fallbackGlyph ?? glyph;

  if (mode === "truecolor") {
    const periodMs = Math.max(1, options.periodMs ?? DEFAULT_PULSE_PERIOD_MS);
    const wave = 0.5 * (1 + Math.sin((2 * Math.PI * phaseMs) / periodMs));
    return color(glyph, blendRgb(options.base, options.highlight, 0.45 + 0.55 * wave));
  }

  const brightBeat = Math.floor(phaseMs / FALLBACK_BLINK_MS) % 2 === 0;
  if (mode === "uncolored") {
    return brightBeat ? glyph : fallbackGlyph;
  }

  return brightBeat ? color(glyph, options.highlight) : color(fallbackGlyph, options.base);
}
