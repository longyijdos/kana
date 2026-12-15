export const ANIMATION_FRAME_INTERVAL_MS = 75;
export const UNCOLORED_ANIMATION_FRAME_INTERVAL_MS = 600;

type AnimationFrameState = {
  readonly phaseMs: number;
  requested: boolean;
};

let activeAnimationFrame: AnimationFrameState | undefined;

// Runs a synchronous render pass while tracking whether any visible component
// opted into motion, so Tui keeps a single timer only when needed.
export function runAnimationFrame<T>(
  phaseMs: number,
  render: () => T,
): { result: T; needsAnimation: boolean } {
  const previous = activeAnimationFrame;
  const frame: AnimationFrameState = { phaseMs, requested: false };
  activeAnimationFrame = frame;
  try {
    const result = render();
    return { result, needsAnimation: frame.requested };
  } finally {
    activeAnimationFrame = previous;
  }
}

export function useAnimationPhase(): number | undefined {
  if (!activeAnimationFrame) {
    return undefined;
  }
  activeAnimationFrame.requested = true;
  return activeAnimationFrame.phaseMs;
}
