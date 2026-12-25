export type BottomOverlay = {
  readonly active?: boolean;
  close(): void;
};

export type OverlayRegistrationOptions = {
  readonly blocksQueuedRuns?: boolean;
  readonly closeOnStop?: boolean;
};

type OverlayEntry = {
  readonly overlay: BottomOverlay;
  readonly blocksQueuedRuns: boolean;
  readonly closeOnStop: boolean;
};

export class OverlayRegistry {
  private readonly entries: OverlayEntry[] = [];

  register<T extends BottomOverlay>(overlay: T, options: OverlayRegistrationOptions = {}): T {
    this.entries.push({
      overlay,
      blocksQueuedRuns: options.blocksQueuedRuns ?? false,
      closeOnStop: options.closeOnStop ?? false,
    });
    return overlay;
  }

  // Bottom-area overlays are mutually exclusive. Overlays that reconfigure the
  // Agent (Skills, MCP) cannot open while a run is active.
  open<T = void>(
    target: BottomOverlay,
    open: () => T,
    options: { readonly idleOnly?: boolean; readonly isRunning?: boolean } = {},
  ): T | undefined {
    if (options.idleOnly && options.isRunning) {
      return undefined;
    }
    this.closeOthers(target);
    return open();
  }

  closeOthers(except?: BottomOverlay): void {
    for (const entry of this.entries) {
      if (entry.overlay !== except) {
        entry.overlay.close();
      }
    }
  }

  hasBlockingActive(): boolean {
    return this.entries.some((entry) => entry.blocksQueuedRuns && entry.overlay.active === true);
  }

  closeOnStop(): void {
    for (const entry of this.entries) {
      if (entry.closeOnStop) {
        entry.overlay.close();
      }
    }
  }
}
