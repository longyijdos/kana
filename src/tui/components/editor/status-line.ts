import type { KanaToolApprovalMode } from "@/kana";
import { color, stripTerminalControlSequences, truncateToWidth, visibleWidth } from "../../render";
import { tuiTheme } from "../../theme";
import { STATUS_SEPARATOR } from "../chrome";

const CONTEXT_BAR_WIDTH = 8;

type StatusLineGoalProgress = {
  readonly round: number;
  readonly maxRounds: number;
};

export type StatusLineState = {
  cleanMode?: boolean;
  contextUsedPercent?: number;
  approvalMode?: KanaToolApprovalMode;
  goalProgress?: StatusLineGoalProgress;
  gitBranch?: string;
};

export function renderStatusLine(
  width: number,
  model: string | undefined,
  state: StatusLineState,
): string {
  const separator = color(STATUS_SEPARATOR, tuiTheme.border);
  const fullLeft = buildLeftSegment(model, state, separator, true);
  const compactLeft = buildLeftSegment(model, state, separator, false);
  const cwdRight = color(formatCwd(process.cwd()), tuiTheme.textMuted);
  const branchText = sanitizeBranch(state.gitBranch);
  const fullRight = branchText
    ? `${cwdRight} ${color(`(${branchText})`, tuiTheme.textSecondary)}`
    : cwdRight;

  if (!fullLeft) {
    return truncateToWidth(fullRight, width);
  }

  const fits = (left: string, right: string) =>
    visibleWidth(left) + 2 + visibleWidth(right) <= width;
  const join = (left: string, right: string) =>
    `${left}${" ".repeat(width - visibleWidth(left) - visibleWidth(right))}${right}`;

  if (fits(fullLeft, fullRight)) {
    return join(fullLeft, fullRight);
  }
  if (fits(compactLeft, fullRight)) {
    return join(compactLeft, fullRight);
  }
  if (branchText && fits(compactLeft, cwdRight)) {
    return join(compactLeft, cwdRight);
  }

  return truncateToWidth(`${compactLeft}${separator}${cwdRight}`, width);
}

function buildLeftSegment(
  model: string | undefined,
  state: StatusLineState,
  separator: string,
  includeBar: boolean,
): string {
  const parts = [
    model ? color(model, tuiTheme.accent) : undefined,
    state.cleanMode ? color("Clean", tuiTheme.command) : undefined,
    state.contextUsedPercent === undefined
      ? undefined
      : formatContextMeter(state.contextUsedPercent, includeBar),
    state.approvalMode ? formatApprovalBadge(state.approvalMode) : undefined,
    state.goalProgress
      ? color(`Goal ${state.goalProgress.round}/${state.goalProgress.maxRounds}`, tuiTheme.info)
      : undefined,
  ].filter((part): part is string => Boolean(part));

  return parts.join(separator);
}

function formatContextMeter(rawPercent: number, includeBar: boolean): string {
  const percent = Math.min(100, Math.max(0, Math.round(rawPercent)));
  const tone = percent >= 85 ? tuiTheme.error : percent >= 70 ? tuiTheme.warning : tuiTheme.info;
  const label = color(`${percent}% ctx`, tone);
  if (!includeBar) {
    return label;
  }

  const filled = Math.min(
    CONTEXT_BAR_WIDTH,
    Math.max(0, Math.round((percent / 100) * CONTEXT_BAR_WIDTH)),
  );
  const bar =
    color("━".repeat(filled), tone) +
    color("─".repeat(CONTEXT_BAR_WIDTH - filled), tuiTheme.border);
  return `${bar} ${label}`;
}

function formatApprovalBadge(mode: KanaToolApprovalMode): string {
  switch (mode) {
    case "never":
      return color("Auto-approve", tuiTheme.warning);
    case "always":
      return color("Always ask", tuiTheme.textSecondary);
    case "unless_trusted":
      return color("Ask", tuiTheme.textMuted);
  }
}

function sanitizeBranch(branch: string | undefined): string | undefined {
  if (!branch) {
    return undefined;
  }
  const clean = stripTerminalControlSequences(branch).replace(/\s+/g, " ").trim();
  return clean || undefined;
}

function formatCwd(cwd: string): string {
  const home = process.env.HOME;

  if (home && (cwd === home || cwd.startsWith(`${home}/`))) {
    return `~${cwd.slice(home.length)}`;
  }

  return cwd;
}
