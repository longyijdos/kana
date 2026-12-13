import { bold, type Color, color, mapLines, truncateToWidth, wrapPlainText } from "../render";
import type { Component } from "../runtime";
import { isDown, isEnter, isEscape, isLeft, isPageDown, isPageUp, isRight, isUp } from "../runtime";
import { tuiTheme } from "../theme";
import { ListViewport, visibleLimitForHeight } from "../utils/list-viewport";
import {
  renderFooterHint,
  renderOverflowIndicator,
  SELECT_PREFIX,
  UNSELECT_PREFIX,
} from "./chrome";

export type ChoicePromptOption<T extends string> = {
  value: T;
  label: string;
};

export type ChoicePromptOptions<T extends string> = {
  title: string;
  titleHint?: string;
  detail?: string;
  dimDetail?: boolean;
  options: ChoicePromptOption<T>[];
  defaultValue: T;
  titleColor?: Color;
  selectionColor?: Color;
  highlight?: (line: string) => string;
  onSelect: (value: T) => void;
  onCancel?: () => void;
};

export class ChoicePrompt<T extends string> implements Component {
  private selectedIndex: number;
  private readonly detailViewport = new ListViewport(1);
  private detailLength = 0;

  constructor(private readonly options: ChoicePromptOptions<T>) {
    this.selectedIndex = Math.max(
      0,
      options.options.findIndex((option) => option.value === options.defaultValue),
    );
  }

  render(width: number, availableHeight?: number): string[] {
    const titleColor = this.options.titleColor ?? tuiTheme.heading;
    const selectionColor = this.options.selectionColor ?? tuiTheme.accent;
    const highlight = this.options.highlight ?? ((line: string) => line);
    const titleLines = mapLines(this.options.title, (line) =>
      highlight(bold(color(line, titleColor))),
    )
      .map((line, index, lines) =>
        index === lines.length - 1 && this.options.titleHint
          ? `${line}${color(` (${this.options.titleHint})`, tuiTheme.command)}`
          : line,
      )
      .map((line) => truncateToWidth(line, width));
    const detailLines = this.options.detail
      ? wrapPlainText(this.options.detail, width).map((line) =>
          highlight(this.options.dimDetail === false ? line : color(line, tuiTheme.textMuted)),
        )
      : [];
    const optionLines = this.options.options.map((option, index) =>
      truncateToWidth(this.renderOption(option, index, selectionColor), width),
    );
    const showFooter =
      availableHeight === undefined ||
      availableHeight >= titleLines.length + optionLines.length + (detailLines.length > 0 ? 2 : 1);
    const detail = this.renderDetail(
      detailLines,
      availableHeight,
      titleLines.length + optionLines.length + (showFooter ? 1 : 0),
    );
    const footerParts = detail.paged
      ? [
          ...(this.options.options.length > 0 ? ["Enter select"] : []),
          "←/→ page",
          ...(this.options.onCancel ? ["Esc cancel"] : []),
        ]
      : [
          ...(this.options.options.length > 0 ? ["Enter select", "↑/↓ select"] : []),
          ...(this.options.onCancel ? ["Esc cancel"] : []),
        ];
    const lines = [
      ...titleLines,
      ...detail.lines,
      ...optionLines,
      ...(showFooter && footerParts.length > 0 ? [renderFooterHint(footerParts, width)] : []),
    ];

    return lines.map((line) => truncateToWidth(line, width));
  }

  handleInput(data: string): void {
    if (isEscape(data) && this.options.onCancel) {
      this.options.onCancel();
      return;
    }

    if (isPageUp(data) || isLeft(data)) {
      this.detailViewport.page(-1, this.detailLength);
      return;
    }

    if (isPageDown(data) || isRight(data)) {
      this.detailViewport.page(1, this.detailLength);
      return;
    }

    if (isUp(data)) {
      this.move(-1);
      return;
    }

    if (isDown(data)) {
      this.move(1);
      return;
    }

    if (isEnter(data)) {
      const option = this.options.options[this.selectedIndex];

      if (option) {
        this.options.onSelect(option.value);
      }
    }
  }

  private move(delta: number): void {
    if (this.options.options.length === 0) {
      return;
    }

    this.selectedIndex =
      (this.selectedIndex + delta + this.options.options.length) % this.options.options.length;
  }

  private renderOption(
    option: ChoicePromptOption<T>,
    index: number,
    selectionColor: Color,
  ): string {
    const selected = index === this.selectedIndex;
    const line = `${selected ? SELECT_PREFIX : UNSELECT_PREFIX}${option.label}`;

    return color(line, selected ? selectionColor : tuiTheme.textMuted);
  }

  private renderDetail(
    detailLines: string[],
    availableHeight: number | undefined,
    fixedRows: number,
  ): { lines: string[]; paged: boolean } {
    this.detailLength = detailLines.length;

    if (detailLines.length === 0) {
      return { lines: [], paged: false };
    }

    this.detailViewport.setVisibleLimit(
      visibleLimitForHeight(detailLines.length, availableHeight, fixedRows + 2),
      detailLines.length,
    );
    const viewport = this.detailViewport.window(detailLines.length);

    if (viewport.hiddenBefore === 0 && viewport.hiddenAfter === 0) {
      return { lines: detailLines, paged: false };
    }

    return {
      paged: true,
      lines: [
        ...(viewport.hiddenBefore > 0
          ? [renderOverflowIndicator(viewport.hiddenBefore, "above", "detail lines")]
          : []),
        ...detailLines.slice(viewport.start, viewport.end),
        ...(viewport.hiddenAfter > 0
          ? [renderOverflowIndicator(viewport.hiddenAfter, "below", "detail lines")]
          : []),
      ],
    };
  }
}
