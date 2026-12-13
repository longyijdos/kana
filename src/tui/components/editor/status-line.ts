import { capitalize, color, truncateToWidth, visibleWidth } from "../../render";
import { tuiTheme } from "../../theme";
import { STATUS_SEPARATOR } from "../chrome";

export type StatusLineState = {
  phase: string;
  activeTool?: string;
  cleanMode?: boolean;
  contextUsedPercent?: number;
  running: boolean;
};

export function renderStatusLine(
  width: number,
  model: string | undefined,
  state: StatusLineState,
): string {
  const separator = color(STATUS_SEPARATOR, tuiTheme.welcomeBorder);
  const leftParts = [
    model ? color(model, tuiTheme.model) : undefined,
    state.cleanMode ? color("Clean", tuiTheme.command) : undefined,
    state.contextUsedPercent === undefined
      ? undefined
      : color(`Context ~${state.contextUsedPercent}% used`, tuiTheme.contextUsage),
    phaseText(state.phase),
    state.activeTool ? color(`Tool ${state.activeTool}`, tuiTheme.toolActive) : undefined,
  ].filter((part): part is string => Boolean(part));

  const left = leftParts.join(separator);
  const right = color(formatCwd(process.cwd()), tuiTheme.cwd);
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

function phaseText(phase: string): string {
  const text = phase === "turn_limit" ? "Turn limit" : capitalize(phase);

  switch (phase) {
    case "error":
    case "aborted":
    case "length":
      return color(text, tuiTheme.error);
    case "turn_limit":
      return color(text, tuiTheme.error);
    case "starting":
    case "compacting":
    case "working":
    case "searching":
    case "responding":
    case "tool":
      return color(text, tuiTheme.toolActive);
    default:
      return color(text, tuiTheme.statusIdle);
  }
}

function formatCwd(cwd: string): string {
  const home = process.env.HOME;

  if (home && (cwd === home || cwd.startsWith(`${home}/`))) {
    return `~${cwd.slice(home.length)}`;
  }

  return cwd;
}
