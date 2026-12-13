import { countKanaTodos, type KanaTodoItem } from "@/kana";
import {
  bold,
  color,
  stripTerminalControlSequences,
  truncateToWidth,
  visibleWidth,
} from "../../render";
import type { Component } from "../../runtime";
import { tuiTheme } from "../../theme";
import { META_SEPARATOR, renderStripHeader } from "../chrome";

const MAX_VISIBLE_ITEMS = 5;

export class TodoChecklistBlock implements Component {
  private items: readonly KanaTodoItem[] = [];
  private headerActivity?: string;
  private cachedWidth?: number;
  private cachedHeight?: number;
  private cachedHeaderActivity?: string;
  private cachedLines?: string[];

  constructor(initialItems: readonly KanaTodoItem[] = []) {
    this.items = initialItems;
  }

  setItems(items: readonly KanaTodoItem[]): void {
    this.items = items;
    this.invalidate();
  }

  setHeaderActivity(activity: string | undefined): void {
    if (this.headerActivity === activity) {
      return;
    }
    this.headerActivity = activity;
    this.invalidate();
  }

  hasVisibleItems(): boolean {
    if (this.items.length === 0) {
      return false;
    }
    return countKanaTodos(this.items).completed < this.items.length;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedHeight = undefined;
    this.cachedHeaderActivity = undefined;
    this.cachedLines = undefined;
  }

  render(width: number, availableHeight?: number): string[] {
    const budget =
      availableHeight === undefined || !Number.isFinite(availableHeight)
        ? undefined
        : Math.max(0, Math.floor(availableHeight));
    if (
      this.cachedLines &&
      this.cachedWidth === width &&
      this.cachedHeight === budget &&
      this.cachedHeaderActivity === this.headerActivity
    ) {
      return this.cachedLines;
    }

    const lines = renderChecklist(this.items, width, budget, this.headerActivity);
    this.cachedWidth = width;
    this.cachedHeight = budget;
    this.cachedHeaderActivity = this.headerActivity;
    this.cachedLines = lines;
    return lines;
  }
}

function renderChecklist(
  items: readonly KanaTodoItem[],
  width: number,
  availableHeight: number | undefined,
  headerActivity: string | undefined,
): string[] {
  if (items.length === 0 || (availableHeight !== undefined && availableHeight <= 0)) {
    return [];
  }

  const counts = countKanaTodos(items);
  if (counts.completed === items.length) {
    return [];
  }

  if (availableHeight === 1) {
    return [renderSingleLineSummary(items, counts.completed, width, headerActivity)];
  }

  const baseHeader = renderStripHeader(
    "Plan",
    `${counts.completed}/${items.length} completed`,
    tuiTheme.heading,
  );
  const header = headerActivity
    ? `${baseHeader}${color(META_SEPARATOR, tuiTheme.textMuted)}${headerActivity}`
    : renderStripHeader(
        "Plan",
        [
          `${counts.completed}/${items.length} completed`,
          counts.in_progress > 0 ? `${counts.in_progress} active` : undefined,
        ]
          .filter((part): part is string => part !== undefined)
          .join(META_SEPARATOR),
        tuiTheme.heading,
      );

  const lines = [truncateToWidth(header, width)];

  const maxRows =
    availableHeight === undefined
      ? MAX_VISIBLE_ITEMS
      : Math.min(MAX_VISIBLE_ITEMS, Math.max(1, availableHeight - 1));
  const { visible, hiddenCount } = selectVisibleWindow(items, maxRows);
  const firstGutter = "  └ ";
  const nextGutter = "    ";
  const textBudget = Math.max(1, width - visibleWidth(firstGutter) - 2);

  for (const [index, item] of visible.entries()) {
    const gutter = index === 0 ? color(firstGutter, tuiTheme.border) : nextGutter;
    const label = truncateToWidth(normalizeContent(item.content), textBudget);
    lines.push(truncateToWidth(`${gutter}${renderItem(item.status, label)}`, width));
  }

  if (hiddenCount > 0) {
    lines.push(
      truncateToWidth(
        `${nextGutter}${color(`… ${hiddenCount} more${META_SEPARATOR}/todo`, tuiTheme.textMuted)}`,
        width,
      ),
    );
  }

  return lines;
}

function renderSingleLineSummary(
  items: readonly KanaTodoItem[],
  completed: number,
  width: number,
  headerActivity: string | undefined,
): string {
  const base = renderStripHeader(
    "Plan",
    `${completed}/${items.length} completed`,
    tuiTheme.heading,
  );
  const sep = color(META_SEPARATOR, tuiTheme.textMuted);
  if (headerActivity) {
    return truncateToWidth(`${base}${sep}${headerActivity}`, width);
  }
  const focus = items[findFocusIndex(items)];
  if (!focus) {
    return truncateToWidth(base, width);
  }
  const label = normalizeContent(focus.content);
  return truncateToWidth(`${base}${sep}${renderItem(focus.status, label)}`, width);
}

function selectVisibleWindow(
  items: readonly KanaTodoItem[],
  maxRows: number,
): {
  visible: readonly KanaTodoItem[];
  hiddenCount: number;
} {
  if (items.length <= maxRows) {
    return { visible: items, hiddenCount: 0 };
  }

  const focusIndex = findFocusIndex(items);
  const windowSize = Math.max(1, maxRows - 1);
  const anchorOffset = windowSize > 1 ? 1 : 0;
  const start = Math.max(0, Math.min(focusIndex - anchorOffset, items.length - windowSize));
  const visible = items.slice(start, start + windowSize);
  return { visible, hiddenCount: items.length - visible.length };
}

function findFocusIndex(items: readonly KanaTodoItem[]): number {
  const activeIndex = items.findIndex((item) => item.status === "in_progress");
  if (activeIndex >= 0) {
    return activeIndex;
  }
  const pendingIndex = items.findIndex((item) => item.status === "pending");
  return pendingIndex >= 0 ? pendingIndex : items.length - 1;
}

function renderItem(status: KanaTodoItem["status"], label: string): string {
  switch (status) {
    case "completed":
      return `${color("✓", tuiTheme.success)} ${color(label, tuiTheme.textMuted)}`;
    case "in_progress":
      return `${color("◉", tuiTheme.warning)} ${bold(color(label, tuiTheme.text))}`;
    case "pending":
      return `${color("○", tuiTheme.textMuted)} ${color(label, tuiTheme.textSecondary)}`;
  }
}

function normalizeContent(value: string): string {
  return stripTerminalControlSequences(value).replace(/\s+/g, " ").trim();
}
