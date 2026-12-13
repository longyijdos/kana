import { color, truncateToWidth, wrapPlainText } from "../../render";
import { type Component, useAnimationPhase } from "../../runtime";
import { tuiTheme } from "../../theme";
import { renderActivityLine } from "../chrome";

type ActivityBlockState =
  | {
      readonly kind: "active";
      readonly label: string;
      readonly detail?: string;
      readonly hint?: string;
      readonly bodyLines?: readonly string[];
    }
  | {
      readonly kind: "settled";
      readonly text: string;
      readonly tone: "muted" | "error";
    };

/** In-place transcript status row that transitions from an active `◉` line to a settled outcome. */
export class ActivityBlock implements Component {
  private state: ActivityBlockState;
  private cachedWidth?: number;
  private cachedLines?: string[];

  constructor(
    label: string,
    options: { detail?: string; hint?: string; bodyLines?: readonly string[] } = {},
  ) {
    this.state = {
      kind: "active",
      label,
      detail: options.detail,
      hint: options.hint,
      bodyLines: options.bodyLines,
    };
  }

  setActive(
    label: string,
    options: { detail?: string; hint?: string; bodyLines?: readonly string[] } = {},
  ): void {
    this.state = {
      kind: "active",
      label,
      detail: options.detail,
      hint: options.hint,
      bodyLines: options.bodyLines,
    };
    this.invalidate();
  }

  setSettled(text: string, tone: "muted" | "error" = "muted"): void {
    this.state = { kind: "settled", text, tone };
    this.invalidate();
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  render(width: number, _availableHeight?: number): string[] {
    const phaseMs = this.state.kind === "active" ? useAnimationPhase() : undefined;
    if (phaseMs === undefined && this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }

    const lines: string[] = [];
    if (this.state.kind === "active") {
      lines.push(
        truncateToWidth(
          renderActivityLine(this.state.label, {
            detail: this.state.detail,
            hint: this.state.hint,
            phaseMs,
          }),
          width,
        ),
      );
      for (const bodyLine of this.state.bodyLines ?? []) {
        for (const wrapped of wrapPlainText(bodyLine, Math.max(1, width))) {
          lines.push(truncateToWidth(color(wrapped, tuiTheme.textMuted), width));
        }
      }
    } else {
      const tone = this.state.tone === "error" ? tuiTheme.error : tuiTheme.textMuted;
      for (const wrapped of wrapPlainText(this.state.text, Math.max(1, width))) {
        lines.push(truncateToWidth(color(wrapped, tone), width));
      }
    }

    const rendered = lines.length > 0 ? lines : [""];
    if (phaseMs === undefined) {
      this.cachedWidth = width;
      this.cachedLines = rendered;
    }
    return rendered;
  }
}
