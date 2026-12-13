import { color, truncateToWidth } from "../render";
import type { Component } from "../runtime";
import { isEnter, isEscape } from "../runtime";
import { tuiTheme } from "../theme";
import { ListViewport, visibleLimitForHeight } from "../utils/list-viewport";
import {
  renderFooterHint,
  renderOverflowIndicator,
  renderPanelTitle,
  SELECT_PREFIX,
  UNSELECT_PREFIX,
} from "./chrome";

const TOOL_HISTORY_PICKER_VISIBLE_LIMIT = 10;
const TOOL_HISTORY_PICKER_RESERVED_ROWS = 4;

// Picker rows are tool-agnostic: title plus an optional one-line summary.
// Tool-specific composition happens in ToolCallBlock / tools formatting, so
// this component never needs to understand Shell/Edit/Write schemas.
export type ToolHistoryEntry = {
  toolCallId: string;
  title: string;
  summary?: string;
};

export type ToolHistoryPickerDecision =
  | {
      type: "select";
      toolCallId: string;
    }
  | {
      type: "cancel";
    };

// Generic list picker over a snapshot of the session's tool calls. It only
// renders entries, tracks the selection, and reports Enter/Esc; opening the
// inspector is the controller's job.
export class ToolHistoryPicker implements Component {
  private readonly viewport: ListViewport;
  private readonly maximumVisibleEntries: number;

  constructor(
    private readonly entries: ToolHistoryEntry[],
    private readonly finish: (decision: ToolHistoryPickerDecision) => void,
    visibleLimit = TOOL_HISTORY_PICKER_VISIBLE_LIMIT,
  ) {
    this.maximumVisibleEntries = visibleLimit;
    this.viewport = new ListViewport(this.maximumVisibleEntries);
  }

  handleInput(data: string): void {
    if (isEscape(data)) {
      this.finish({ type: "cancel" });
      return;
    }

    if (isEnter(data)) {
      const entry = this.entries[this.viewport.selectedIndex];

      if (entry) {
        this.finish({
          type: "select",
          toolCallId: entry.toolCallId,
        });
      }
      return;
    }

    if (this.viewport.handleNavigationKey(data, this.entries.length)) {
      return;
    }
  }

  render(width: number, availableHeight?: number): string[] {
    const lines = [truncateToWidth(renderPanelTitle("Tool history"), width)];

    if (this.entries.length === 0) {
      lines.push(
        color("No tool calls in this session.", tuiTheme.textMuted),
        renderFooterHint(["Esc close"], width),
      );
      return lines;
    }

    this.viewport.setVisibleLimit(
      visibleLimitForHeight(
        this.maximumVisibleEntries,
        availableHeight,
        TOOL_HISTORY_PICKER_RESERVED_ROWS,
      ),
      this.entries.length,
    );
    const viewport = this.viewport.visible(this.entries);

    if (viewport.hiddenBefore > 0) {
      lines.push(renderOverflowIndicator(viewport.hiddenBefore, "earlier", "tools"));
    }

    for (const { item: entry, selected } of viewport.rows) {
      const marker = selected ? SELECT_PREFIX : UNSELECT_PREFIX;
      const label = `${marker}${formatEntry(entry)}`;
      const rendered = selected ? color(label, tuiTheme.accent) : color(label, tuiTheme.textMuted);

      lines.push(truncateToWidth(rendered, width));
    }

    if (viewport.hiddenAfter > 0) {
      lines.push(renderOverflowIndicator(viewport.hiddenAfter, "more", "tools"));
    }

    lines.push(renderFooterHint(["Enter inspect", "↑/↓ select", "←/→ page", "Esc close"], width));
    return lines;
  }
}

function formatEntry(entry: ToolHistoryEntry): string {
  return entry.summary === undefined ? entry.title : `${entry.title}  ${entry.summary}`;
}
