import type { ToolCallContent } from "@/core";
import type { KanaTodoItem } from "@/kana";
import { bold, color, truncateToWidth, visibleWidth } from "../../render";
import type { Component } from "../../runtime";
import { tuiTheme } from "../../theme";
import {
  buildFullToolDetail,
  formatToolFailure,
  formatToolInspector,
  formatToolRowStat,
  formatToolTargetLine,
  formatToolTranscriptTitle,
  highlightOverwriteMarker,
  resolveToolTarget,
  sanitizeToolTargetText,
  type ToolState,
} from "../../tools";
import { type Clock, ElapsedTimer, formatWorkDuration } from "../../utils/elapsed-timer";
import { META_SEPARATOR } from "../chrome";
import type { ContentView } from "../content-viewer";
import type { ToolHistoryEntry } from "../tool-history-picker";

const MAX_FAILURE_PREVIEW_LINES = 3;

export class ToolCallBlock implements Component {
  private cancelled = false;
  private result?: unknown;
  private partialResult?: unknown;
  private todoState?: readonly KanaTodoItem[];
  private hasResult = false;
  private isError = false;
  private revealed: boolean;
  private durationMs?: number;
  private readonly phaseTimer: ElapsedTimer;
  private renderVersion = 0;
  private cachedWidth?: number;
  private cachedVersion?: number;
  private cachedElapsedSeconds?: number;
  private cachedLines?: string[];

  constructor(
    private toolCall: ToolCallContent,
    now: Clock = Date.now,
    private readonly options: { summaryOnly?: boolean; hiddenUntilRevealed?: boolean } = {},
  ) {
    this.phaseTimer = new ElapsedTimer(now);
    this.revealed = !options.hiddenUntilRevealed;
  }

  updateArgs(args: unknown): void {
    this.toolCall = { ...this.toolCall, args };
    this.invalidate();
  }

  markExecutionStarted(): void {
    this.cancelled = false;
    if (!this.options.summaryOnly) this.phaseTimer.start();
    this.invalidate();
  }

  updatePartialResult(result: unknown): void {
    this.partialResult = result;
    this.revealed = true;
    this.invalidate();
  }

  updateResult(result: unknown, isError: boolean, durationMs?: number, cancelled = false): void {
    this.result = result;
    this.hasResult = true;
    this.isError = isError;
    this.durationMs = durationMs;
    this.cancelled = cancelled;
    this.partialResult = undefined;
    this.revealed = true;
    this.phaseTimer.stop();
    this.invalidate();
  }

  updateTodoState(items: readonly KanaTodoItem[]): void {
    if (this.toolCall.name !== "todo_write") {
      return;
    }
    this.todoState = items;
    this.invalidate();
  }

  reveal(): boolean {
    if (this.revealed) {
      return false;
    }
    this.revealed = true;
    this.invalidate();
    return true;
  }

  stopTimer(): void {
    if (!this.phaseTimer.active) {
      return;
    }
    this.phaseTimer.stop();
    this.invalidate();
  }

  resumeTimer(): void {
    if (this.options.summaryOnly || this.phaseTimer.active) {
      return;
    }
    this.phaseTimer.resume();
    this.invalidate();
  }

  markCancelled(): void {
    if (this.hasResult) {
      return;
    }

    this.cancelled = true;
    this.partialResult = undefined;
    this.revealed = true;
    this.phaseTimer.stop();
    this.invalidate();
  }

  hasActiveTimer(): boolean {
    return this.phaseTimer.active;
  }

  get version(): number {
    return this.renderVersion;
  }

  invalidate(): void {
    this.renderVersion += 1;
    this.cachedWidth = undefined;
    this.cachedVersion = undefined;
    this.cachedElapsedSeconds = undefined;
    this.cachedLines = undefined;
  }

  render(width: number, _availableHeight?: number): string[] {
    if (!this.revealed) {
      return [];
    }

    const state = this.currentState();
    const elapsedSeconds =
      state === "running" && !this.options.summaryOnly
        ? this.phaseTimer.elapsedSeconds()
        : undefined;

    if (
      this.cachedLines &&
      this.cachedWidth === width &&
      this.cachedVersion === this.renderVersion &&
      this.cachedElapsedSeconds === elapsedSeconds
    ) {
      return this.cachedLines;
    }

    const titleColor =
      state === "cancelled"
        ? tuiTheme.textMuted
        : this.isError
          ? tuiTheme.error
          : state === "done"
            ? tuiTheme.success
            : tuiTheme.warning;
    const rendered = this.renderCompactEntry(width, state, titleColor, elapsedSeconds).map((line) =>
      truncateToWidth(line, width),
    );

    this.cachedWidth = width;
    this.cachedVersion = this.renderVersion;
    this.cachedElapsedSeconds = elapsedSeconds;
    this.cachedLines = rendered;

    return rendered;
  }

  get toolCallId(): string {
    return this.toolCall.id;
  }

  get toolName(): string {
    return this.toolCall.name;
  }

  get toolCallSnapshot(): ToolCallContent {
    return this.toolCall;
  }

  get state(): ToolState {
    return this.currentState();
  }

  get isVisible(): boolean {
    return this.revealed;
  }

  get liveElapsedSeconds(): number | undefined {
    return this.currentState() === "running" && !this.options.summaryOnly
      ? this.phaseTimer.elapsedSeconds()
      : undefined;
  }

  get resultSnapshot(): unknown {
    return this.presentationResult();
  }

  // Every ToolCallBlock is inspectable: short output, missing results,
  // running/cancelled tools, read, and custom/unknown tools all open. The
  // view reads live block state on every render, so running tools keep
  // updating arguments and partial output while the inspector is open.
  getToolDetailView(): ContentView {
    return {
      title: buildFullToolDetail(this.toolCall).title,
      render: (width) =>
        formatToolInspector(
          this.toolCall,
          this.presentationResult(),
          this.isError,
          this.currentState(),
          width,
        ),
    };
  }

  // Sanitize Kana-owned targets before they enter picker rows. Unknown schemas stay
  // name-only so the TUI never guesses a target from arbitrary arguments.
  getToolHistoryEntry(): ToolHistoryEntry {
    const target = resolveToolTarget(this.toolCall, this.presentationResult());
    const summary = target === undefined ? undefined : sanitizeToolTargetText(target);

    return {
      toolCallId: this.toolCall.id,
      title: buildFullToolDetail(this.toolCall).title,
      // A target made only of control sequences sanitizes to nothing.
      summary: summary || undefined,
    };
  }

  private currentState(): ToolState {
    if (this.cancelled) {
      return "cancelled";
    }
    if (this.hasResult) {
      return this.isError ? "failed" : "done";
    }
    return "running";
  }

  private presentationResult(): unknown {
    return this.todoState === undefined
      ? (this.result ?? this.partialResult)
      : { items: this.todoState };
  }

  private renderCompactEntry(
    width: number,
    state: ToolState,
    titleColor: Parameters<typeof color>[1],
    elapsedSeconds: number | undefined,
  ): string[] {
    const result = this.presentationResult();
    const title = formatToolTranscriptTitle(this.toolCall, state, result);
    const prefix = highlightOverwriteMarker(bold(color(`◆ ${title.activity}`, titleColor)));
    const suffix = this.formatRowSuffix(state, result, elapsedSeconds);
    const lines = [composeCompactToolRow(prefix, title.target, suffix, width)];

    if (state === "failed" && !this.options.summaryOnly) {
      const gutter = "  └ ";
      const indent = "    ";
      const contentWidth = Math.max(1, width - visibleWidth(gutter));
      const failureLines = formatToolFailure(
        this.toolCall,
        result,
        contentWidth,
        MAX_FAILURE_PREVIEW_LINES,
      );
      for (const [index, line] of failureLines.entries()) {
        lines.push(`${index === 0 ? color(gutter, tuiTheme.border) : indent}${line}`);
      }
    }

    return lines;
  }

  private formatRowSuffix(
    state: ToolState,
    result: unknown,
    elapsedSeconds: number | undefined,
  ): string {
    const parts: string[] = [];
    const stat = formatToolRowStat(this.toolCall, state, result);
    if (stat) {
      parts.push(` ${stat}`);
    }

    if (state === "running") {
      if (elapsedSeconds !== undefined && elapsedSeconds >= 1) {
        parts.push(
          color(`${META_SEPARATOR}${formatWorkDuration(elapsedSeconds)}`, tuiTheme.textMuted),
        );
        parts.push(color(" (Ctrl+O)", tuiTheme.command));
      }
      return parts.join("");
    }

    if (this.hasResult && this.durationMs !== undefined) {
      parts.push(
        color(`${META_SEPARATOR}${formatToolDuration(this.durationMs)}`, tuiTheme.textMuted),
      );
    }

    return parts.join("");
  }
}

function composeCompactToolRow(
  prefix: string,
  target: string | undefined,
  suffix: string,
  width: number,
): string {
  if (!target) {
    return truncateToWidth(`${prefix}${suffix}`, width);
  }

  const prefixWidth = visibleWidth(prefix);
  const suffixWidth = visibleWidth(suffix);
  const availableForTarget = width - prefixWidth - suffixWidth - 1;
  if (availableForTarget >= 8) {
    const renderedTarget = color(
      formatToolTargetLine(target, availableForTarget),
      tuiTheme.textSecondary,
    );
    return truncateToWidth(`${prefix} ${renderedTarget}${suffix}`, width);
  }

  const fallbackBudget = Math.max(1, width - prefixWidth - 1);
  const renderedTarget = color(
    formatToolTargetLine(target, fallbackBudget),
    tuiTheme.textSecondary,
  );
  return truncateToWidth(`${prefix} ${renderedTarget}${suffix}`, width);
}

function formatToolDuration(durationMs: number): string {
  if (durationMs < 1_000) {
    return `${Math.round(durationMs)} ms`;
  }
  return `${(durationMs / 1_000).toFixed(1)} s`;
}
