import type { KanaTodoItem } from "@/kana";
import { color, stripTerminalControlSequences, truncateToWidth } from "../../render";
import type { Component } from "../../runtime";
import { tuiTheme } from "../../theme";
import { type Clock, ElapsedTimer } from "../../utils/elapsed-timer";
import { META_SEPARATOR } from "../chrome";
import { TodoChecklistBlock } from "./todo-checklist-block";

export type LiveActivityKind =
  | "working"
  | "compacting"
  | "preparing_tools"
  | "awaiting_approval"
  | "searching"
  | "running_tools"
  | "responding";

type ActivePhase = {
  readonly kind: LiveActivityKind;
  readonly detail?: string;
};

/** Pinned dock above the divider uniting transient run status and the active todo checklist. */
export class LiveActivityDock implements Component {
  private readonly checklist = new TodoChecklistBlock();
  private readonly timer: ElapsedTimer;
  private activity?: ActivePhase;

  constructor(now: Clock = Date.now) {
    this.timer = new ElapsedTimer(now);
  }

  setTodoItems(items: readonly KanaTodoItem[]): void {
    this.checklist.setItems(items);
  }

  setActivity(kind: LiveActivityKind, detail?: string): void {
    const previousKind = this.activity?.kind;
    const normalizedDetail = detail
      ? stripTerminalControlSequences(detail).replace(/\s+/g, " ").trim() || undefined
      : undefined;
    this.activity = { kind, detail: normalizedDetail };

    if (kind === "awaiting_approval") {
      this.timer.stop();
      return;
    }

    if (previousKind !== kind || !this.timer.active) {
      this.timer.start();
    }
  }

  clearActivity(): void {
    this.timer.stop();
    this.activity = undefined;
    this.checklist.setHeaderActivity(undefined);
  }

  stopTimer(): void {
    this.timer.stop();
  }

  hasActiveTimer(): boolean {
    return this.activity !== undefined && this.timer.active;
  }

  invalidate(): void {
    this.checklist.invalidate();
  }

  render(width: number, availableHeight?: number): string[] {
    const budget =
      availableHeight === undefined || !Number.isFinite(availableHeight)
        ? undefined
        : Math.max(0, Math.floor(availableHeight));
    if (budget !== undefined && budget <= 0) {
      return [];
    }

    const badge = this.formatActivityBadge(budget === 1);
    if (this.checklist.hasVisibleItems()) {
      this.checklist.setHeaderActivity(badge);
      return this.checklist.render(width, budget);
    }

    if (!badge) {
      return [];
    }
    return [truncateToWidth(badge, width)];
  }

  private formatActivityBadge(compact: boolean): string | undefined {
    if (!this.activity) {
      return undefined;
    }

    const { kind, detail } = this.activity;
    const label = formatActivityLabel(kind, detail);
    const glyph = color("◉", tuiTheme.warning);
    const labelText = color(label, tuiTheme.textSecondary);

    if (kind === "awaiting_approval") {
      return `${glyph} ${labelText}`;
    }

    const elapsed = color(`${META_SEPARATOR}${this.timer.elapsedSeconds()}s`, tuiTheme.textMuted);
    const hint =
      !compact && this.timer.active && kind !== "compacting"
        ? color(" (Esc to abort)", tuiTheme.command)
        : "";
    return `${glyph} ${labelText}${elapsed}${hint}`;
  }
}

function formatActivityLabel(kind: LiveActivityKind, detail: string | undefined): string {
  switch (kind) {
    case "working":
      return "Working";
    case "compacting":
      return "Compacting context";
    case "preparing_tools":
      return "Preparing tools";
    case "awaiting_approval":
      return "Waiting for approval";
    case "searching":
      return "Searching the web";
    case "running_tools":
      return detail ? `Running ${detail}` : "Running tools";
    case "responding":
      return "Responding";
  }
}
