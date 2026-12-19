import { describe, expect, test } from "bun:test";
import { type BottomOverlay, OverlayRegistry } from "../../../src/tui/app/overlay-registry";

type MockOverlay = BottomOverlay & {
  active: boolean;
  closeCount: number;
};

function createOverlay(active = false): MockOverlay {
  return {
    active,
    closeCount: 0,
    close() {
      this.active = false;
      this.closeCount += 1;
    },
  };
}

describe("OverlayRegistry", () => {
  test("closes other overlays when opening a target and enforces idleOnly", () => {
    const registry = new OverlayRegistry();
    const first = registry.register(createOverlay(true));
    const second = registry.register(createOverlay(false));
    let opened = 0;

    registry.open(
      second,
      () => {
        opened += 1;
      },
      { idleOnly: true, isRunning: true },
    );
    expect(opened).toBe(0);
    expect(first.closeCount).toBe(0);

    registry.open(
      second,
      () => {
        second.active = true;
        opened += 1;
      },
      { idleOnly: true, isRunning: false },
    );
    expect(opened).toBe(1);
    expect(first.closeCount).toBe(1);
    expect(second.closeCount).toBe(0);
  });

  test("tracks queued-run blocking and stop cleanup per registration", () => {
    const registry = new OverlayRegistry();
    const passive = registry.register(createOverlay(true));
    const blocking = registry.register(createOverlay(false), {
      blocksQueuedRuns: true,
      closeOnStop: true,
    });

    expect(registry.hasBlockingActive()).toBe(false);
    blocking.active = true;
    expect(registry.hasBlockingActive()).toBe(true);

    registry.closeOnStop();
    expect(blocking.closeCount).toBe(1);
    expect(blocking.active).toBe(false);
    expect(passive.closeCount).toBe(0);
    expect(registry.hasBlockingActive()).toBe(false);
  });

  test("closeOthers skips only the excluded overlay", () => {
    const registry = new OverlayRegistry();
    const first = registry.register(createOverlay(true));
    const second = registry.register(createOverlay(true));

    registry.closeOthers(first);
    expect(first.closeCount).toBe(0);
    expect(second.closeCount).toBe(1);
  });
});
