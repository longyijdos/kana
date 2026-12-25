export const ANIMATION_FRAME_INTERVAL_MS = 75;
export const UNCOLORED_ANIMATION_FRAME_INTERVAL_MS = 600;

const ANIMATION_MARKER_PREFIX = "\x1b]kana;anim:";
const ANIMATION_MARKER_PATTERN = /\x1b\]kana;anim:(\d+)\x07/g;

type AnimationFrameState = {
  readonly phaseMs: number;
  readonly signatures: string[];
};

let activeAnimationFrame: AnimationFrameState | undefined;

// Runs a synchronous render pass while recording phase-independent signatures
// for lines that opted into animation, so Tui can freeze off-screen motion and
// drive its single timer in one render pass.
export function runAnimationFrame<T>(
  phaseMs: number,
  render: () => T,
): { result: T; signatures: readonly string[] } {
  const previous = activeAnimationFrame;
  const frame: AnimationFrameState = { phaseMs, signatures: [] };
  activeAnimationFrame = frame;
  try {
    const result = render();
    return { result, signatures: frame.signatures };
  } finally {
    activeAnimationFrame = previous;
  }
}

export function useAnimationPhase(): number | undefined {
  return activeAnimationFrame?.phaseMs;
}

export function markAnimatedLine(signature: string): string {
  if (!activeAnimationFrame) {
    return "";
  }
  const id = activeAnimationFrame.signatures.length;
  activeAnimationFrame.signatures.push(signature);
  return `${ANIMATION_MARKER_PREFIX}${id}\x07`;
}

export function extractAnimatedRows(
  lines: string[],
  signatures: readonly string[],
): Map<number, string> {
  const rows = new Map<number, string>();
  if (signatures.length === 0) {
    return rows;
  }
  for (let row = 0; row < lines.length; row += 1) {
    const line = lines[row]!;
    if (!line.includes(ANIMATION_MARKER_PREFIX)) {
      continue;
    }
    const rowSignatures: string[] = [];
    lines[row] = line.replace(ANIMATION_MARKER_PATTERN, (_match, rawId: string) => {
      const signature = signatures[Number(rawId)];
      if (signature !== undefined) {
        rowSignatures.push(signature);
      }
      return "";
    });
    if (rowSignatures.length > 0) {
      rows.set(row, rowSignatures.join("\u001f"));
    }
  }
  return rows;
}
