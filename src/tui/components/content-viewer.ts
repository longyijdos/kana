import { color, summarizeText, truncateToWidth, visibleWidth, wrapAnsiText } from "../render";
import type { Component } from "../runtime";
import {
  isDown,
  isEnd,
  isEscape,
  isHome,
  isLeft,
  isPageDown,
  isPageUp,
  isRight,
  isUp,
} from "../runtime";
import { tuiTheme } from "../theme";
import { ListViewport, visibleLimitForHeight } from "../utils/list-viewport";
import {
  META_SEPARATOR,
  renderFooterHint,
  renderOverflowIndicator,
  renderPanelTitle,
} from "./chrome";

const TOOL_RESULT_VIEWER_VISIBLE_LIMIT = 18;
const INLINE_HEADER_RESERVED_ROWS = 4;
const STACKED_HEADER_RESERVED_ROWS = 5;

export type ContentView = {
  title: string;
  render: (width: number) => string[];
};

export type ContentViewerOptions = {
  onClose: () => void;
  onPrevious?: () => void;
  onNext?: () => void;
  visibleLimit?: number;
  followTail?: boolean;
  cancelLabel?: string;
};

export class ContentViewer implements Component {
  private readonly viewport: ListViewport;
  private readonly maximumVisibleLines: number;
  private contentLength = 0;
  private followingTail: boolean;

  constructor(
    private readonly view: ContentView,
    private readonly options: ContentViewerOptions,
  ) {
    this.maximumVisibleLines = options.visibleLimit ?? TOOL_RESULT_VIEWER_VISIBLE_LIMIT;
    this.viewport = new ListViewport(this.maximumVisibleLines);
    this.followingTail = options.followTail ?? false;
  }

  handleInput(data: string): void {
    if (isEscape(data)) {
      this.options.onClose();
      return;
    }

    if (isUp(data)) {
      this.followingTail = false;
      this.viewport.scroll(-1, this.contentLength);
      return;
    }

    if (isDown(data)) {
      this.viewport.scroll(1, this.contentLength);
      return;
    }

    if (isPageUp(data) || isLeft(data)) {
      this.followingTail = false;
      this.viewport.page(-1, this.contentLength);
      return;
    }

    if (isPageDown(data) || isRight(data)) {
      this.viewport.page(1, this.contentLength);
      return;
    }

    if (isHome(data)) {
      this.followingTail = false;
      this.viewport.moveTo(0, this.contentLength);
      return;
    }

    if (isEnd(data)) {
      this.followingTail = this.options.followTail ?? false;
      this.viewport.moveTo(this.contentLength - 1, this.contentLength);
      return;
    }

    if (data === "[") {
      this.options.onPrevious?.();
      return;
    }

    if (data === "]") {
      this.options.onNext?.();
    }
  }

  render(width: number, availableHeight?: number): string[] {
    const contentWidth = Math.max(1, width - 2);
    const content = this.view
      .render(contentWidth)
      .flatMap((line) => wrapAnsiText(line, contentWidth));
    this.contentLength = content.length;
    const rawTitle = formatViewerTitle(summarizeText(this.view.title));

    const cancelLabel = this.options.cancelLabel ?? "close";

    if (content.length === 0) {
      return [
        truncateToWidth(rawTitle, width),
        color("No output yet.", tuiTheme.textMuted),
        renderFooterHint([`Esc ${cancelLabel}`], width),
      ];
    }

    const maxCounterWidth = visibleWidth(
      `Lines ${content.length}-${content.length} of ${content.length}`,
    );
    const inlineHeader = visibleWidth(rawTitle) + 2 + maxCounterWidth <= width;
    this.viewport.setVisibleLimit(
      visibleLimitForHeight(
        this.maximumVisibleLines,
        availableHeight,
        inlineHeader ? INLINE_HEADER_RESERVED_ROWS : STACKED_HEADER_RESERVED_ROWS,
      ),
      content.length,
    );
    if (this.followingTail) {
      this.viewport.moveTo(content.length - 1, content.length);
    }
    const window = this.viewport.window(content.length);
    const counterText = `Lines ${window.start + 1}-${window.end} of ${content.length}`;
    const counter = color(counterText, tuiTheme.textMuted);
    const lines = inlineHeader
      ? [
          `${rawTitle}${" ".repeat(width - visibleWidth(rawTitle) - visibleWidth(counterText))}${counter}`,
        ]
      : [truncateToWidth(rawTitle, width), truncateToWidth(counter, width)];

    if (window.hiddenBefore > 0) {
      lines.push(renderOverflowIndicator(window.hiddenBefore, "above", "lines"));
    }

    for (let index = window.start; index < window.end; index += 1) {
      lines.push(truncateToWidth(`  ${content[index] ?? ""}`, width));
    }

    if (window.hiddenAfter > 0) {
      lines.push(renderOverflowIndicator(window.hiddenAfter, "below", "lines"));
    }

    const footerParts =
      this.options.onPrevious !== undefined || this.options.onNext !== undefined
        ? ["↑/↓ scroll", "←/→ page", "[/] tool", `Esc ${cancelLabel}`]
        : ["↑/↓ scroll", "←/→ page", `Esc ${cancelLabel}`];

    lines.push(renderFooterHint(footerParts, width));

    return lines;
  }
}

function formatViewerTitle(title: string): string {
  const splitIndex = title.indexOf(META_SEPARATOR);
  if (splitIndex < 0) {
    return renderPanelTitle(title);
  }
  return renderPanelTitle(
    title.slice(0, splitIndex),
    title.slice(splitIndex + META_SEPARATOR.length),
  );
}
