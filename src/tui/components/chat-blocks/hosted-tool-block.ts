import type { HostedToolContent } from "@/core";
import {
  bold,
  color,
  singleLine,
  summarizeText,
  truncateToWidth,
  visibleWidth,
} from "../../render";
import type { Component } from "../../runtime";
import { tuiTheme } from "../../theme";
import { formatToolTargetLine, sanitizeToolTargetText } from "../../tools";
import { type Clock, ElapsedTimer } from "../../utils/elapsed-timer";
import { META_SEPARATOR } from "../chrome";

export class HostedToolBlock implements Component {
  private readonly timer: ElapsedTimer;
  private renderVersion = 0;
  private cachedWidth?: number;
  private cachedVersion?: number;
  private cachedElapsedSeconds?: number;
  private cachedLines?: string[];

  constructor(
    private content: HostedToolContent,
    now: Clock = Date.now,
    private readonly options: { summaryOnly?: boolean } = {},
  ) {
    this.timer = new ElapsedTimer(now);
    if (content.status === "in_progress" && !this.options.summaryOnly) {
      this.timer.start();
    }
  }

  update(content: HostedToolContent): void {
    this.content = content;
    if (content.status !== "in_progress") {
      this.timer.stop();
    } else if (!this.timer.active && !this.options.summaryOnly) {
      this.timer.start();
    }
    this.invalidate();
  }

  get hostedContent(): HostedToolContent {
    return this.content;
  }

  hasActiveTimer(): boolean {
    return this.timer.active;
  }

  get liveElapsedSeconds(): number | undefined {
    return this.content.status === "in_progress" && !this.options.summaryOnly
      ? this.timer.elapsedSeconds()
      : undefined;
  }

  getClusterSamples(): string[] {
    return extractHostedToolSamples(this.content);
  }

  get version(): number {
    return this.renderVersion;
  }

  stopTimer(): void {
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
    const inProgress = this.content.status === "in_progress";
    const elapsedSeconds =
      inProgress && !this.options.summaryOnly ? this.timer.elapsedSeconds() : undefined;
    if (
      this.cachedLines &&
      this.cachedWidth === width &&
      this.cachedVersion === this.renderVersion &&
      this.cachedElapsedSeconds === elapsedSeconds
    ) {
      return this.cachedLines;
    }

    const title = formatHostedToolTitle(this.content);
    const titleColor =
      this.content.status === "cancelled"
        ? tuiTheme.textMuted
        : inProgress || this.content.status === "interrupted"
          ? tuiTheme.warning
          : tuiTheme.success;
    const elapsedText = elapsedSeconds === undefined ? "" : ` (${elapsedSeconds}s)`;
    const prefix = bold(color(`◆ ${title.activity}`, titleColor));
    const suffix = `${bold(color(elapsedText, titleColor))}${
      inProgress && this.timer.active ? color(" (Esc to abort)", tuiTheme.command) : ""
    }`;

    let line: string;
    if (title.target) {
      const separator = color(META_SEPARATOR, tuiTheme.textMuted);
      const targetBudget = Math.max(
        1,
        width - visibleWidth(prefix) - visibleWidth(separator) - visibleWidth(suffix),
      );
      const renderedTarget = color(
        formatToolTargetLine(title.target, targetBudget),
        tuiTheme.textSecondary,
      );
      line = truncateToWidth(`${prefix}${separator}${renderedTarget}${suffix}`, width);
    } else {
      line = truncateToWidth(`${prefix}${suffix}`, width);
    }

    const rendered = [line];
    this.cachedWidth = width;
    this.cachedVersion = this.renderVersion;
    this.cachedElapsedSeconds = elapsedSeconds;
    this.cachedLines = rendered;
    return rendered;
  }
}

function formatHostedToolTitle(content: HostedToolContent): {
  activity: string;
  target?: string;
} {
  if (content.name !== "web_search") {
    return {
      activity:
        content.status === "cancelled"
          ? "Provider tool stopped"
          : content.status === "interrupted"
            ? "Provider tool interrupted"
            : content.status === "in_progress"
              ? "Using provider tool"
              : "Used provider tool",
      target: safeText(content.name),
    };
  }
  if (content.status === "cancelled") {
    return { activity: "Web search stopped" };
  }
  if (content.status === "interrupted") {
    return { activity: "Web search interrupted" };
  }
  if (content.status === "in_progress") {
    return { activity: "Searching the web" };
  }

  switch (content.action?.type) {
    case "search":
      return {
        activity: "Searched the web",
        target: formatSearchQueries(content.action.queries, content.action.query),
      };
    case "open_page":
      return {
        activity: "Opened a web page",
        target: content.action.url ? formatUrl(content.action.url) : undefined,
      };
    case "find_in_page":
      return {
        activity: "Searched within a web page",
        target: formatFindTarget(content.action.pattern, content.action.url),
      };
    default:
      return { activity: "Used web search" };
  }
}

function formatSearchQueries(
  queries: readonly string[] | undefined,
  query: string | undefined,
): string | undefined {
  const values = queries?.length ? queries : query ? [query] : [];
  const normalized = [...new Set(values.map(safeText).filter(Boolean))];
  return normalized.length ? summarizeText(normalized.join(" · "), 240) : undefined;
}

function formatFindTarget(
  pattern: string | undefined,
  url: string | undefined,
): string | undefined {
  const safePattern = pattern ? safeText(pattern) : undefined;
  const safeUrl = url ? formatUrl(url) : undefined;
  if (safePattern && safeUrl) {
    return summarizeText(`“${safePattern}” · ${safeUrl}`, 240);
  }
  return safePattern ?? safeUrl;
}

function formatUrl(value: string): string {
  const safe = safeText(value);
  try {
    const url = new URL(safe);
    return summarizeText(`${url.hostname}${url.pathname === "/" ? "" : url.pathname}`, 180);
  } catch {
    return summarizeText(safe, 180);
  }
}

function extractHostedToolSamples(content: HostedToolContent): string[] {
  if (content.name !== "web_search") {
    return [];
  }
  const action = content.action;
  if (!action) {
    return [];
  }
  switch (action.type) {
    case "search": {
      const raw = action.queries?.length ? action.queries : action.query ? [action.query] : [];
      return raw
        .map((value) => sanitizeToolTargetText(value))
        .filter(Boolean)
        .map((value) => truncateToWidth(value, 24));
    }
    case "open_page": {
      if (!action.url) {
        return [];
      }
      const clean = sanitizeToolTargetText(formatUrl(action.url));
      return clean ? [truncateToWidth(clean, 24)] : [];
    }
    case "find_in_page": {
      const raw = action.pattern ?? (action.url ? formatUrl(action.url) : undefined);
      if (!raw) {
        return [];
      }
      const clean = sanitizeToolTargetText(raw);
      return clean ? [truncateToWidth(clean, 24)] : [];
    }
    default:
      return [];
  }
}

function safeText(value: string): string {
  return singleLine(value);
}
