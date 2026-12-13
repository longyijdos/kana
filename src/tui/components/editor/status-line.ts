import { color, truncateToWidth, visibleWidth } from "../../render";
import { tuiTheme } from "../../theme";
import { STATUS_SEPARATOR } from "../chrome";

export type StatusLineState = {
  cleanMode?: boolean;
  contextUsedPercent?: number;
};

export function renderStatusLine(
  width: number,
  model: string | undefined,
  state: StatusLineState,
): string {
  const separator = color(STATUS_SEPARATOR, tuiTheme.border);
  const leftParts = [
    model ? color(model, tuiTheme.accent) : undefined,
    state.cleanMode ? color("Clean", tuiTheme.command) : undefined,
    state.contextUsedPercent === undefined
      ? undefined
      : color(`Context ~${state.contextUsedPercent}% used`, tuiTheme.info),
  ].filter((part): part is string => Boolean(part));

  const left = leftParts.join(separator);
  const right = color(formatCwd(process.cwd()), tuiTheme.textMuted);
  if (!left) {
    return truncateToWidth(right, width);
  }

  const leftWidth = visibleWidth(left);
  const rightWidth = visibleWidth(right);
  if (leftWidth + 2 + rightWidth <= width) {
    return `${left}${" ".repeat(width - leftWidth - rightWidth)}${right}`;
  }

  return truncateToWidth(`${left}${separator}${right}`, width);
}

function formatCwd(cwd: string): string {
  const home = process.env.HOME;

  if (home && (cwd === home || cwd.startsWith(`${home}/`))) {
    return `~${cwd.slice(home.length)}`;
  }

  return cwd;
}
