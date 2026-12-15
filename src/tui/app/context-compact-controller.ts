import { ActivityBlock, type Transcript } from "../components";
import type { Tui } from "../runtime";

export type ContextCompactControllerOptions = {
  transcript: Transcript;
  tui: Tui;
  canCompact: () => boolean;
  compact: () => Promise<unknown>;
};

export class ContextCompactController {
  private activeBlock?: ActivityBlock;

  constructor(private readonly options: ContextCompactControllerOptions) {}

  get active(): boolean {
    return this.activeBlock !== undefined;
  }

  handleCompacted(summary?: string): boolean {
    if (!this.activeBlock) {
      return false;
    }
    if (summary !== undefined) {
      this.activeBlock.setSettled(summary, "muted");
    } else {
      this.options.transcript.removeChild(this.activeBlock);
    }
    this.activeBlock = undefined;
    return true;
  }

  handleError(message: string): boolean {
    if (!this.activeBlock) {
      return false;
    }
    this.activeBlock.setSettled(message, "error");
    this.activeBlock = undefined;
    return true;
  }

  async compact(): Promise<void> {
    if (!this.options.canCompact()) {
      return;
    }

    const block = new ActivityBlock("Compacting context…", { hint: "Esc to abort" });
    this.activeBlock = block;
    this.options.transcript.addChild(block);
    this.options.tui.requestRender();

    try {
      await this.options.compact();
    } catch {
      // The runtime publishes run_error before rejecting the compact promise.
    } finally {
      if (this.activeBlock === block) {
        this.options.transcript.removeChild(block);
        this.activeBlock = undefined;
      }
      this.options.tui.requestRender();
    }
  }
}
