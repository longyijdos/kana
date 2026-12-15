import type { WakeEventOrigin } from "@/kana";
import { color, pad2, singleLine, truncateToWidth } from "../render";
import type { Component } from "../runtime";
import { isEscape } from "../runtime";
import { tuiTheme } from "../theme";
import { ListViewport, visibleLimitForHeight } from "../utils/list-viewport";
import {
  renderFooterHint,
  renderOverflowIndicator,
  renderPanelTitle,
  SELECT_PREFIX,
  UNSELECT_PREFIX,
} from "./chrome";

const SCHEDULED_MESSAGE_VISIBLE_LIMIT = 10;
const SCHEDULED_MESSAGE_RESERVED_ROWS = 4;

export type ScheduledMessageManagerItem = {
  id: string;
  everyMinutes?: number;
  dueAt: Date;
  origin: WakeEventOrigin;
  message: string;
};

export type ScheduledMessageManagerAction =
  | { type: "add" }
  | { type: "delete"; item: ScheduledMessageManagerItem }
  | { type: "refresh" }
  | { type: "close" };

export class ScheduledMessageManager implements Component {
  private readonly viewport: ListViewport;
  private readonly maximumVisibleMessages: number;
  private items: ScheduledMessageManagerItem[] = [];
  private snapshotAt = new Date();
  private notice?: string;

  constructor(
    private readonly onAction: (action: ScheduledMessageManagerAction) => void,
    visibleLimit = SCHEDULED_MESSAGE_VISIBLE_LIMIT,
  ) {
    this.maximumVisibleMessages = visibleLimit;
    this.viewport = new ListViewport(this.maximumVisibleMessages);
  }

  replaceItems(items: ScheduledMessageManagerItem[], notice?: string): void {
    const selectedId = this.items[this.viewport.selectedIndex]?.id;
    const previousIndex = this.viewport.selectedIndex;

    this.items = items.map((item) => ({ ...item, dueAt: new Date(item.dueAt.getTime()) }));
    this.snapshotAt = new Date();
    this.notice = notice;

    const selectedIndex = selectedId ? this.items.findIndex((item) => item.id === selectedId) : -1;
    this.viewport.moveTo(
      selectedIndex >= 0 ? selectedIndex : Math.min(previousIndex, this.items.length - 1),
      this.items.length,
    );
  }

  handleInput(data: string): void {
    if (isEscape(data)) {
      this.onAction({ type: "close" });
      return;
    }

    if (data === "a" || data === "A") {
      this.onAction({ type: "add" });
      return;
    }

    if (data === "r" || data === "R") {
      this.onAction({ type: "refresh" });
      return;
    }

    if (data === "d" || data === "D") {
      const item = this.items[this.viewport.selectedIndex];
      if (item) {
        this.onAction({
          type: "delete",
          item: { ...item, dueAt: new Date(item.dueAt.getTime()) },
        });
      }
      return;
    }

    if (this.viewport.handleNavigationKey(data, this.items.length)) {
      return;
    }
  }

  render(width: number, availableHeight?: number): string[] {
    const lines = [truncateToWidth(renderPanelTitle("Scheduled messages", "process only"), width)];

    if (this.items.length === 0) {
      lines.push(
        color(this.notice ?? "No scheduled messages for this session.", tuiTheme.textMuted),
      );
      lines.push(renderFooterHint(["A add", "R refresh", "Esc close"], width));
      return lines;
    }

    this.viewport.setVisibleLimit(
      visibleLimitForHeight(
        this.maximumVisibleMessages,
        availableHeight,
        SCHEDULED_MESSAGE_RESERVED_ROWS,
      ),
      this.items.length,
    );
    const viewport = this.viewport.visible(this.items);

    if (viewport.hiddenBefore > 0) {
      lines.push(renderOverflowIndicator(viewport.hiddenBefore, "earlier", "messages"));
    }

    for (const { item, selected } of viewport.rows) {
      const marker = selected ? SELECT_PREFIX : UNSELECT_PREFIX;
      const state = formatDueAt(item.dueAt, this.snapshotAt);
      const frequency = item.everyMinutes === undefined ? "" : ` · every ${item.everyMinutes}m`;
      const origin = item.origin === "agent" ? "Kana" : "you";
      const label = `${marker}${state}${frequency} · ${origin} · ${singleLine(item.message)}`;

      lines.push(
        truncateToWidth(color(label, selected ? tuiTheme.accent : tuiTheme.textMuted), width),
      );
    }

    if (viewport.hiddenAfter > 0) {
      lines.push(renderOverflowIndicator(viewport.hiddenAfter, "more", "messages"));
    }
    if (this.notice) {
      lines.push(truncateToWidth(color(this.notice, tuiTheme.textMuted), width));
    }
    lines.push(
      renderFooterHint(
        ["↑/↓ select", "←/→ page", "A add", "D delete", "R refresh", "Esc close"],
        width,
      ),
    );
    return lines;
  }
}

function formatDueAt(dueAt: Date, snapshotAt: Date): string {
  const time = [dueAt.getHours(), dueAt.getMinutes(), dueAt.getSeconds()].map(pad2).join(":");
  if (sameLocalDate(dueAt, snapshotAt)) {
    return `today ${time}`;
  }

  const tomorrow = new Date(snapshotAt);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (sameLocalDate(dueAt, tomorrow)) {
    return `tomorrow ${time}`;
  }

  return `${dueAt.getFullYear()}-${pad2(dueAt.getMonth() + 1)}-${pad2(dueAt.getDate())} ${time}`;
}

function sameLocalDate(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}
