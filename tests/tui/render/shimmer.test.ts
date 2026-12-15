import { afterEach, describe, expect, test } from "bun:test";
import {
  blendRgb,
  getTerminalColorMode,
  renderPulseGlyph,
  renderShimmerText,
  setTerminalColorMode,
  stripAnsi,
} from "../../../src/tui/render";

const BASE = [120, 120, 120] as const;
const HIGHLIGHT = [240, 240, 240] as const;

describe("shimmer and pulse rendering", () => {
  const initialMode = getTerminalColorMode();

  afterEach(() => {
    setTerminalColorMode(initialMode);
  });

  test("blends RGB colors and clamps ratio bounds", () => {
    expect(blendRgb(BASE, HIGHLIGHT, 0)).toEqual([120, 120, 120]);
    expect(blendRgb(BASE, HIGHLIGHT, 0.5)).toEqual([180, 180, 180]);
    expect(blendRgb(BASE, HIGHLIGHT, 1)).toEqual([240, 240, 240]);
    expect(blendRgb(BASE, HIGHLIGHT, -1)).toEqual([120, 120, 120]);
    expect(blendRgb(BASE, HIGHLIGHT, 2)).toEqual([240, 240, 240]);
  });

  test("sweeps truecolor highlight across graphemes while preserving visible text", () => {
    setTerminalColorMode("truecolor");

    const start = renderShimmerText("Working…", { base: BASE, highlight: HIGHLIGHT, phaseMs: 0 });
    const mid = renderShimmerText("Working…", { base: BASE, highlight: HIGHLIGHT, phaseMs: 900 });

    expect(stripAnsi(start)).toBe("Working…");
    expect(stripAnsi(mid)).toBe("Working…");
    expect(start).not.toBe(mid);
    expect(mid).toContain("\x1b[38;2;");
    // Coalesced output uses a single trailing reset instead of resetting every character.
    expect(mid.split("\x1b[0m").length - 1).toBe(1);
  });

  test("degrades gracefully in ansi256 and uncolored modes", () => {
    setTerminalColorMode("ansi256");
    const ansi256 = renderShimmerText("Compacting context…", {
      base: BASE,
      highlight: HIGHLIGHT,
      phaseMs: 900,
    });
    expect(stripAnsi(ansi256)).toBe("Compacting context…");
    expect(ansi256).toContain("\x1b[38;5;");
    expect(ansi256).not.toContain("\x1b[38;2;");

    setTerminalColorMode("uncolored");
    const uncolored = renderShimmerText("Compacting context…", {
      base: BASE,
      highlight: HIGHLIGHT,
      phaseMs: 900,
    });
    expect(uncolored).toBe("Compacting context…");
  });

  test("pulses glyph smoothly in truecolor and falls back cleanly without truecolor", () => {
    setTerminalColorMode("truecolor");
    const peak = renderPulseGlyph("◉", {
      base: BASE,
      highlight: HIGHLIGHT,
      phaseMs: 400,
      fallbackGlyph: "◌",
    });
    const trough = renderPulseGlyph("◉", {
      base: BASE,
      highlight: HIGHLIGHT,
      phaseMs: 1_200,
      fallbackGlyph: "◌",
    });
    expect(stripAnsi(peak)).toBe("◉");
    expect(stripAnsi(trough)).toBe("◉");
    expect(peak).not.toBe(trough);

    setTerminalColorMode("uncolored");
    expect(
      renderPulseGlyph("◉", { base: BASE, highlight: HIGHLIGHT, phaseMs: 0, fallbackGlyph: "◌" }),
    ).toBe("◉");
    expect(
      renderPulseGlyph("◉", {
        base: BASE,
        highlight: HIGHLIGHT,
        phaseMs: 600,
        fallbackGlyph: "◌",
      }),
    ).toBe("◌");
  });
});
