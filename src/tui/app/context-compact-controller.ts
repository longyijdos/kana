import type { Tui } from "../runtime";

export type ContextCompactControllerOptions = {
  tui: Tui;
  canCompact: () => boolean;
  onStart: () => void;
  onFinally: () => void;
  compact: () => Promise<unknown>;
};

export class ContextCompactController {
  constructor(private readonly options: ContextCompactControllerOptions) {}

  async compact(): Promise<void> {
    if (!this.options.canCompact()) {
      return;
    }

    this.options.onStart();
    this.options.tui.requestRender();

    try {
      await this.options.compact();
    } catch {
      // The runtime publishes run_error before rejecting the compact promise.
    } finally {
      this.options.onFinally();
      this.options.tui.requestRender();
    }
  }
}
