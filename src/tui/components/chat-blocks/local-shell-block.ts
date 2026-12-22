import { bold, color, truncateToWidth, visibleWidth } from "../../render";
import type { Component } from "../../runtime";
import { tuiTheme } from "../../theme";
import {
  formatShellDoneStat,
  formatShellOutput,
  formatToolTargetLine,
  getStringProperty,
  renderCompactText,
  sanitizeToolOutput,
  type ToolState,
} from "../../tools";
import { type Clock, ElapsedTimer, formatWorkDuration } from "../../utils/elapsed-timer";
import { META_SEPARATOR } from "../chrome";

const OUTPUT_INDENT = "  ";
const MAX_OUTPUT_LINES = 8;

export class LocalShellBlock implements Component {
  private cancelled = false;
  private result?: unknown;
  private partialResult?: unknown;
  private hasResult = false;
  private isError = false;
  private durationMs?: number;
  private readonly timer: ElapsedTimer;
  private renderVersion = 0;
  private cachedWidth?: number;
  private cachedVersion?: number;
  private cachedElapsedSeconds?: number;
  private cachedLines?: string[];

  constructor(
    private readonly command: string,
    now: Clock = Date.now,
  ) {
    this.timer = new ElapsedTimer(now);
  }

  markExecutionStarted(): void {
    this.cancelled = false;
    this.timer.start();
    this.invalidate();
  }

  updatePartialResult(result: unknown): void {
    this.partialResult = result;
    this.invalidate();
  }

  updateResult(result: unknown, isError: boolean, durationMs?: number): void {
    this.result = result;
    this.hasResult = true;
    this.isError = isError;
    this.durationMs = durationMs;
    this.cancelled = false;
    this.partialResult = undefined;
    this.timer.stop();
    this.invalidate();
  }

  markCancelled(): void {
    if (this.hasResult) {
      return;
    }
    this.cancelled = true;
    this.partialResult = undefined;
    this.timer.stop();
    this.invalidate();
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
    const elapsedSeconds = state === "running" ? this.timer.elapsedSeconds() : undefined;

    if (
      this.cachedLines &&
      this.cachedWidth === width &&
      this.cachedVersion === this.renderVersion &&
      this.cachedElapsedSeconds === elapsedSeconds
    ) {
      return this.cachedLines;
    }

    const lines = [this.renderHeader(width, state, elapsedSeconds)];
    if (state !== "cancelled") {
      const contentWidth = Math.max(1, width - visibleWidth(OUTPUT_INDENT));
      for (const line of this.renderOutput(contentWidth)) {
        lines.push(`${OUTPUT_INDENT}${line}`);
      }
    }

    const rendered = lines.map((line) => truncateToWidth(line, width));
    this.cachedWidth = width;
    this.cachedVersion = this.renderVersion;
    this.cachedElapsedSeconds = elapsedSeconds;
    this.cachedLines = rendered;
    return rendered;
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

  private renderHeader(
    width: number,
    state: ToolState,
    elapsedSeconds: number | undefined,
  ): string {
    const prefixColor =
      state === "cancelled"
        ? tuiTheme.textMuted
        : state === "failed"
          ? tuiTheme.error
          : state === "done"
            ? tuiTheme.success
            : tuiTheme.warning;
    const prefix = bold(color("$", prefixColor));
    const suffix = this.formatSuffix(state, elapsedSeconds);
    const commandColor = state === "cancelled" ? tuiTheme.textMuted : tuiTheme.textSecondary;

    const prefixWidth = visibleWidth(prefix);
    const suffixWidth = visibleWidth(suffix);
    const availableForCommand = width - prefixWidth - suffixWidth - 1;
    if (availableForCommand >= 8) {
      const cmd = color(formatToolTargetLine(this.command, availableForCommand), commandColor);
      return truncateToWidth(`${prefix} ${cmd}${suffix}`, width);
    }

    const fallbackBudget = Math.max(1, width - prefixWidth - 1);
    const cmd = color(formatToolTargetLine(this.command, fallbackBudget), commandColor);
    return truncateToWidth(`${prefix} ${cmd}${suffix}`, width);
  }

  private formatSuffix(state: ToolState, elapsedSeconds: number | undefined): string {
    const parts: string[] = [];

    if (state === "running") {
      if (elapsedSeconds !== undefined && elapsedSeconds >= 1) {
        parts.push(
          color(`${META_SEPARATOR}${formatWorkDuration(elapsedSeconds)}`, tuiTheme.textMuted),
        );
      }
      parts.push(color(" (Esc to abort)", tuiTheme.command));
      return parts.join("");
    }

    if (state === "cancelled") {
      return color(`${META_SEPARATOR}cancelled`, tuiTheme.textMuted);
    }

    if (state === "done") {
      const stat = formatShellDoneStat(this.result);
      if (stat) {
        parts.push(` ${stat}`);
      }
    }

    if (this.durationMs !== undefined) {
      parts.push(color(`${META_SEPARATOR}${formatDuration(this.durationMs)}`, tuiTheme.textMuted));
    }

    return parts.join("");
  }

  private renderOutput(width: number): string[] {
    const payload = this.hasResult ? this.result : this.partialResult;
    const sanitized = sanitizeToolOutput(payload);
    if (sanitized === undefined || sanitized === null) {
      return [];
    }

    if (typeof sanitized !== "object") {
      return renderCompactText(
        String(sanitized),
        width,
        this.isError ? tuiTheme.error : tuiTheme.textSecondary,
        "tail",
        MAX_OUTPUT_LINES,
      );
    }

    const error = getStringProperty(sanitized, "error");
    if (this.isError && error !== undefined) {
      return renderCompactText(error, width, tuiTheme.error, "head", MAX_OUTPUT_LINES);
    }

    return renderCompactText(
      formatShellOutput(sanitized),
      width,
      this.isError ? tuiTheme.error : tuiTheme.textSecondary,
      "tail",
      MAX_OUTPUT_LINES,
    );
  }
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1_000) {
    return `${Math.round(durationMs)} ms`;
  }
  return `${(durationMs / 1_000).toFixed(1)} s`;
}
