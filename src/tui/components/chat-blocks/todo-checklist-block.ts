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
  private cachedWidth?: number;
  private cachedLines?: string[];

  constructor(initialItems: readonly KanaTodoItem[] = []) {
    this.items = initialItems;
  }

  setItems(items: readonly KanaTodoItem[]): void {
    this.items = items;
    this.invalidate();
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  render(width: number, _availableHeight?: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }

    const lines = renderChecklist(this.items, width);
    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }
}

function renderChecklist(items: readonly KanaTodoItem[], width: number): string[] {
  if (items.length === 0) {
    return [];
  }

  const counts = countKanaTodos(items);
  if (counts.completed === items.length) {
    return [
      truncateToWidth(
        `${color("✓", tuiTheme.success)} ${bold(color("Plan", tuiTheme.textSecondary))}${color(
          `${META_SEPARATOR}${counts.completed}/${items.length} completed`,
          tuiTheme.textMuted,
        )}`,
        width,
      ),
    ];
  }

  const metaParts = [
    `${counts.completed}/${items.length} completed`,
    counts.in_progress > 0 ? `${counts.in_progress} active` : undefined,
  ].filter((part): part is string => part !== undefined);

  const lines = [
    truncateToWidth(
      renderStripHeader("Plan", metaParts.join(META_SEPARATOR), tuiTheme.heading),
      width,
    ),
  ];

  const { visible, hiddenCount } = selectVisibleWindow(items);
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

function selectVisibleWindow(items: readonly KanaTodoItem[]): {
  visible: readonly KanaTodoItem[];
  hiddenCount: number;
} {
  if (items.length <= MAX_VISIBLE_ITEMS) {
    return { visible: items, hiddenCount: 0 };
  }

  const focusIndex = findFocusIndex(items);
  const windowSize = MAX_VISIBLE_ITEMS - 1;
  const start = Math.max(0, Math.min(focusIndex - 1, items.length - windowSize));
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
