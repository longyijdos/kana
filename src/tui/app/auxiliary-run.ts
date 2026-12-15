import type { Tui } from "../runtime";

export type AuxiliaryRunOptions = {
  tui: Tui;
  onRunStart: () => void;
  onRunEnd: () => void;
};

// A user-started run outside the Agent, such as a local shell command or
// manual memory compaction. One may be active at a time per owner.
export class AuxiliaryRun {
  private controller?: AbortController;

  constructor(private readonly options: AuxiliaryRunOptions) {}

  get active(): boolean {
    return this.controller !== undefined;
  }

  abort(): boolean {
    if (!this.controller) {
      return false;
    }
    this.controller.abort();
    return true;
  }

  async run(task: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    this.options.onRunStart();
    this.options.tui.requestRender();
    try {
      await task(controller.signal);
    } finally {
      if (this.controller === controller) {
        this.controller = undefined;
      }
      this.options.onRunEnd();
      this.options.tui.requestRender();
    }
  }
}
