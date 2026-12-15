import type { ToolCallContent } from "@/core";
import type { KanaTodoItem } from "@/kana";
import { bold, color, truncateToWidth, visibleWidth } from "../../render";
import type { Component } from "../../runtime";
import { tuiTheme } from "../../theme";
import {
  buildFullToolDetail,
  formatToolInspector,
  formatToolOutput,
  formatToolTargetLine,
  formatToolTranscriptTitle,
  hasExpandableToolOutput,
  highlightOverwriteMarker,
  resolveToolTarget,
  sanitizeToolTargetText,
  type ToolOutputDetail,
  type ToolState,
} from "../../tools";
import { type Clock, ElapsedTimer } from "../../utils/elapsed-timer";
import type { ContentView } from "../content-viewer";
import type { ToolHistoryEntry } from "../tool-history-picker";

export class ToolCallBlock implements Component {
  private cancelled = false;
  private result?: unknown;
  private partialResult?: unknown;
  private todoState?: readonly KanaTodoItem[];
  private hasResult = false;
  private isError = false;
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
    private readonly options: { summaryOnly?: boolean } = {},
  ) {
    this.phaseTimer = new ElapsedTimer(now);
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
    this.invalidate();
  }

  updateResult(result: unknown, isError: boolean, durationMs?: number, cancelled = false): void {
    this.result = result;
    this.hasResult = true;
    this.isError = isError;
    this.durationMs = durationMs;
    this.cancelled = cancelled;
    this.partialResult = undefined;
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
    const lines = this.renderTitle(width, titleColor, elapsedSeconds);
    if (state !== "cancelled" && !this.options.summaryOnly) {
      lines.push(...this.renderOutput(width, "compact"));
    }

    const rendered = lines.map((line) => truncateToWidth(line, width));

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

  get elapsedDurationMs(): number | undefined {
    return this.hasResult ? this.durationMs : undefined;
  }

  get liveElapsedSeconds(): number | undefined {
    return this.currentState() === "running" && !this.options.summaryOnly
      ? this.phaseTimer.elapsedSeconds()
      : undefined;
  }

  get resultSnapshot(): unknown {
    return this.presentationResult();
  }

  hasPartialResult(): boolean {
    return this.partialResult !== undefined;
  }

  renderGroupDetailLines(width: number, maxLines: number): string[] {
    if (this.options.summaryOnly || maxLines <= 0) {
      return [];
    }
    const output = this.renderOutput(width, "compact");
    if (output.length <= maxLines) {
      return output;
    }
    const preferTail = this.currentState() === "running" || this.toolCall.name === "shell";
    return preferTail ? output.slice(-maxLines) : output.slice(0, maxLines);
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

  hasExpandableOutput(): boolean {
    if (!this.hasInspectableOutput()) {
      return false;
    }

    return hasExpandableToolOutput(
      this.toolCall,
      this.presentationResult(),
      this.isError,
      this.cachedWidth,
    );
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

  private hasInspectableOutput(): boolean {
    return this.hasResult || this.partialResult !== undefined;
  }

  private renderOutput(width: number, detail: ToolOutputDetail): string[] {
    const output = formatToolOutput(
      this.toolCall,
      this.presentationResult(),
      this.isError,
      detail,
      width,
    );
    return output;
  }

  private presentationResult(): unknown {
    return this.todoState === undefined
      ? (this.result ?? this.partialResult)
      : { items: this.todoState };
  }

  private renderTitle(
    width: number,
    titleColor: Parameters<typeof color>[1],
    elapsedSeconds: number | undefined,
  ): string[] {
    const title = formatToolTranscriptTitle(
      this.toolCall,
      this.currentState(),
      this.presentationResult(),
      elapsedSeconds,
    );
    if (this.hasResult && this.durationMs !== undefined) {
      title.activity += ` · ${Math.round(this.durationMs)} ms`;
    }
    const lines = [
      truncateToWidth(
        colorTitleWithShortcutHint(`◆ ${title.activity}`, title.hint, titleColor),
        width,
      ),
    ];
    const prefix = "  └ ";

    if (title.target) {
      // The target stays a single transcript row: flattened and horizontally
      // truncated instead of wrapping into arbitrarily many rows.
      lines.push(
        `${color(prefix, tuiTheme.border)}${color(
          formatToolTargetLine(title.target, width - visibleWidth(prefix)),
          tuiTheme.textSecondary,
        )}`,
      );
    }

    return lines;
  }
}

function colorTitleWithShortcutHint(
  activity: string,
  hint: string | undefined,
  titleColor: Parameters<typeof color>[1],
): string {
  return highlightOverwriteMarker(
    `${bold(color(activity, titleColor))}${hint ? color(` (${hint})`, tuiTheme.command) : ""}`,
  );
}
