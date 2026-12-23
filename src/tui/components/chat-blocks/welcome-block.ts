import os from "node:os";
import type { KanaSessionMetadata } from "@/kana";
import { shortId } from "@/utils";
import { KANA_VERSION } from "@/version";
import { bold, color, padRightAnsi, truncateToWidth, visibleWidth } from "../../render";
import type { Component } from "../../runtime";
import { tuiTheme } from "../../theme";

type WelcomeBlockOptions = {
  logoLines: readonly string[] | (() => readonly string[]);
  recentSessions?: readonly KanaSessionMetadata[];
  savedSessionsAvailable?: boolean;
  username?: string;
};

const PANEL_MIN_WIDTH = 73;
const PANEL_MAX_WIDTH = 73;
const LEFT_SPAN = 35;
const COLUMN_PADDING = 1;

export class WelcomeBlock implements Component {
  constructor(private readonly options: WelcomeBlockOptions) {}

  render(width: number, _availableHeight?: number): string[] {
    if (width < PANEL_MIN_WIDTH) {
      return this.renderCompact(width);
    }

    return this.renderPanel(width);
  }

  private renderPanel(width: number): string[] {
    const panelWidth = Math.min(width, PANEL_MAX_WIDTH);
    const rightSpan = panelWidth - LEFT_SPAN - 3;
    const leftWidth = LEFT_SPAN - COLUMN_PADDING * 2;
    const rightWidth = rightSpan - COLUMN_PADDING * 2;
    const leftLines = this.leftColumn(leftWidth);
    const rightLines = this.rightColumn(rightWidth);
    const contentHeight = Math.max(leftLines.length, rightLines.length);
    const padding = " ".repeat(COLUMN_PADDING);
    const lines = [this.topBorder(panelWidth, rightSpan)];

    for (let index = 0; index < contentHeight; index += 1) {
      const left = padRightAnsi(leftLines[index] ?? "", leftWidth);
      const right = padRightAnsi(rightLines[index] ?? "", rightWidth);

      lines.push(
        [
          border("│"),
          padding,
          left,
          padding,
          border("│"),
          padding,
          right,
          padding,
          border("│"),
        ].join(""),
      );
    }

    lines.push(this.bottomBorder(rightSpan));

    return lines;
  }

  private renderCompact(width: number): string[] {
    const logoLines = this.resolveLogoLines();
    return [
      truncateToWidth(`${bold(title("Kana"))} ${muted(`v${KANA_VERSION}`)}`, width),
      ...logoLines.filter((line) => visibleWidth(line) <= width),
      truncateToWidth(muted("Plan, act, and follow through from here."), width),
    ];
  }

  private leftColumn(width: number): string[] {
    const logoLines = this.resolveLogoLines();
    const logoWidth = Math.max(...logoLines.map(visibleWidth), 0);
    const logoIndent = " ".repeat(Math.max(0, Math.floor((width - logoWidth) / 2)));
    const greeting = truncateToWidth(
      `Welcome back, ${this.options.username ?? os.userInfo().username}`,
      width,
    );
    const greetingIndent = " ".repeat(
      Math.max(0, Math.floor((width - visibleWidth(greeting)) / 2)),
    );

    return [
      "",
      `${greetingIndent}${text(greeting)}`,
      "",
      ...logoLines.map((line) => `${logoIndent}${line}`),
      "",
    ];
  }

  private resolveLogoLines(): readonly string[] {
    return typeof this.options.logoLines === "function"
      ? this.options.logoLines()
      : this.options.logoLines;
  }

  private rightColumn(width: number): string[] {
    const recentSessions = (this.options.recentSessions ?? []).slice(0, 3);
    const savedSessionsAvailable = this.options.savedSessionsAvailable !== false;
    const rows = [
      bold(title("Recent activity")),
      ...(recentSessions.length > 0
        ? recentSessions.map((session) => text(`  ${formatSessionTitle(session)}`))
        : savedSessionsAvailable
          ? [
              text("  No recent sessions yet"),
              text("  Start a conversation"),
              text("  Your work will appear here"),
            ]
          : [
              text("  Temporary clean session"),
              text("  Nothing will be saved"),
              text("  Discarded on exit"),
            ]),
      ...(savedSessionsAvailable ? [muted("  … /resume for more")] : []),
      "",
      bold(title("Highlights")),
      text("  Semantic themes & TUI refresh"),
      text("  Prompt cache stability"),
      text("  Shell timeout auto-background"),
      muted("  … /help for more"),
    ];

    return rows.map((row) => truncateToWidth(row, width));
  }

  private topBorder(width: number, rightSpan: number): string {
    const label = ` ${bold(title("Kana"))} ${muted(`v${KANA_VERSION}`)} `;
    const labelWidth = visibleWidth(label);
    const left = "─".repeat(2);
    const afterLabel = LEFT_SPAN - left.length - labelWidth;

    if (afterLabel >= 0) {
      return `${border(`╭${left}`)}${label}${border(`${"─".repeat(afterLabel)}┬${"─".repeat(rightSpan)}╮`)}`;
    }

    const right = "─".repeat(Math.max(0, width - left.length - labelWidth - 2));
    return `${border(`╭${left}`)}${label}${border(`${right}╮`)}`;
  }

  private bottomBorder(rightSpan: number): string {
    return border(`╰${"─".repeat(LEFT_SPAN)}┴${"─".repeat(rightSpan)}╯`);
  }
}

function border(value: string): string {
  return color(value, tuiTheme.border);
}

function title(value: string): string {
  return color(value, tuiTheme.heading);
}

function muted(value: string): string {
  return color(value, tuiTheme.textMuted);
}

function text(value: string): string {
  return color(value, tuiTheme.text);
}

function formatSessionTitle(session: KanaSessionMetadata): string {
  return session.title || shortId(session.id);
}
