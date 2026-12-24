import {
  collectTranscriptToolBlocks,
  type Editor,
  type ToolHistoryEntry,
  ToolHistoryPicker,
  type ToolHistoryPickerDecision,
  type Transcript,
} from "../../components";
import type { BottomAreaController } from "../bottom-area-controller";
import type { ContentViewerController } from "./content-viewer-controller";

export type ToolHistoryControllerOptions = {
  editor: Editor;
  bottomArea: BottomAreaController;
  transcript: Transcript;
  contentViewer: ContentViewerController;
};

// /tools: a browsable picker over the current transcript's tool calls. It
// owns snapshotting and selection; the actual Tool Detail Inspector stays in
// ContentViewerController.
export class ToolHistoryController {
  private activePicker?: ToolHistoryPicker;

  constructor(private readonly options: ToolHistoryControllerOptions) {}

  get active(): boolean {
    return this.activePicker !== undefined;
  }

  open(): void {
    this.close();
    this.options.editor.clear();

    // Snapshot at open: later resize, compact-render churn, or new transcript
    // children must not change membership or ordering while the picker is up.
    const entries = this.collectEntries();

    const picker = new ToolHistoryPicker(entries, (decision) => {
      this.finish(decision);
    });

    this.activePicker = picker;
    this.options.bottomArea.show(picker);
  }

  close(): void {
    if (!this.activePicker) {
      return;
    }

    const picker = this.activePicker;
    this.activePicker = undefined;
    this.options.bottomArea.restore(picker);
  }

  private finish(decision: ToolHistoryPickerDecision): void {
    if (decision.type === "cancel") {
      this.close();
      return;
    }

    // Keep the picker instance alive so Esc from the inspector returns to the
    // same snapshot and selection without flashing the editor in between.
    const picker = this.activePicker;
    if (!picker) {
      return;
    }

    if (
      !this.options.contentViewer.openTool(decision.toolCallId, () => this.returnToPicker(picker))
    ) {
      this.close();
    }
  }

  private returnToPicker(picker: ToolHistoryPicker): void {
    if (this.activePicker !== picker) {
      return;
    }

    this.options.bottomArea.show(picker);
  }

  // Newest first mirrors Ctrl+O. Include every ToolCallBlock regardless of state,
  // output length, or schema; never include non-tool transcript children.
  private collectEntries(): ToolHistoryEntry[] {
    return collectTranscriptToolBlocks(this.options.transcript)
      .map((block) => block.getToolHistoryEntry())
      .reverse();
  }
}
