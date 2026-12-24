import { bold, type Color, color, mapLines, truncateToWidth, wrapPlainText } from "../render";
import type { Component } from "../runtime";
import {
  isDown,
  isEnd,
  isEnter,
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
  cancelLabel?: string;
  highlight?: (line: string) => string;
  onSelect: (value: T) => void;
  onCancel?: () => void;
};

export type ConfirmationPromptOptions = {
  title: string;
  detail?: string;
  confirmLabel: string;
  cancelLabel?: string;
  escapeLabel?: string;
  tone?: "error" | "warning";
  onConfirm: () => void;
  onCancel: () => void;
};

export function createConfirmationPrompt(
  options: ConfirmationPromptOptions,
): ChoicePrompt<"no" | "yes"> {
  return new ChoicePrompt({
    title: options.title,
    detail: options.detail,
    options: [
      { value: "no", label: options.cancelLabel ?? "No, cancel" },
      { value: "yes", label: options.confirmLabel },
    ],
    defaultValue: "no",
    titleColor: options.tone === "warning" ? tuiTheme.warning : tuiTheme.error,
    cancelLabel: options.escapeLabel ?? "cancel",
    onSelect: (decision) => {
      if (decision === "yes") {
        options.onConfirm();
      } else {
        options.onCancel();
      }
    },
    onCancel: options.onCancel,
  });
}

export class ChoicePrompt<T extends string> implements Component {
  private selectedIndex: number;
  private readonly detailViewport = new ListViewport(1);
  private readonly optionsViewport = new ListViewport(1);
  private detailLength = 0;
  private detailPaged = false;
  private optionsPaged = false;

  constructor(private readonly options: ChoicePromptOptions<T>) {
    this.selectedIndex = Math.max(
      0,
      options.options.findIndex((option) => option.value === options.defaultValue),
    );
    this.optionsViewport.moveTo(this.selectedIndex, options.options.length);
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
    const totalOptions = this.options.options.length;
    const minOptionRows = Math.min(totalOptions, 3);
    const showFooter =
      availableHeight === undefined ||
      availableHeight >= titleLines.length + minOptionRows + (detailLines.length > 0 ? 2 : 1);
    const detail = this.renderDetail(
      detailLines,
      availableHeight,
      titleLines.length + minOptionRows + (showFooter ? 1 : 0),
    );
    this.detailPaged = detail.paged;
    const optionBudget =
      availableHeight === undefined
        ? undefined
        : Math.max(
            1,
            availableHeight - titleLines.length - detail.lines.length - (showFooter ? 1 : 0),
          );
    const optionsView = this.renderOptions(width, selectionColor, optionBudget);
    this.optionsPaged = optionsView.paged;
    const footerParts = [
      ...(totalOptions > 1 ? ["↑/↓ move"] : []),
      ...(detail.paged || optionsView.paged ? ["←/→ page"] : []),
      ...(totalOptions > 0 ? ["Enter select"] : []),
      ...(this.options.onCancel ? [`Esc ${this.options.cancelLabel ?? "cancel"}`] : []),
    ];
    const lines = [
      ...titleLines,
      ...detail.lines,
      ...optionsView.lines,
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
      if (this.detailPaged) {
        this.detailViewport.page(-1, this.detailLength);
      } else if (this.optionsPaged) {
        this.optionsViewport.movePage(-1, this.options.options.length);
        this.selectedIndex = this.optionsViewport.selectedIndex;
      }
      return;
    }

    if (isPageDown(data) || isRight(data)) {
      if (this.detailPaged) {
        this.detailViewport.page(1, this.detailLength);
      } else if (this.optionsPaged) {
        this.optionsViewport.movePage(1, this.options.options.length);
        this.selectedIndex = this.optionsViewport.selectedIndex;
      }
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

    if (isHome(data)) {
      this.moveTo(0);
      return;
    }

    if (isEnd(data)) {
      this.moveTo(this.options.options.length - 1);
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

    this.optionsViewport.move(delta, this.options.options.length);
    this.selectedIndex = this.optionsViewport.selectedIndex;
  }

  private moveTo(index: number): void {
    if (this.options.options.length === 0) {
      return;
    }

    this.optionsViewport.moveTo(index, this.options.options.length);
    this.selectedIndex = this.optionsViewport.selectedIndex;
  }

  private renderOptions(
    width: number,
    selectionColor: Color,
    availableRows: number | undefined,
  ): { lines: string[]; paged: boolean } {
    const total = this.options.options.length;
    if (total === 0) {
      return { lines: [], paged: false };
    }
    if (availableRows === undefined || total <= availableRows) {
      this.optionsViewport.setVisibleLimit(total, total);
      return {
        paged: false,
        lines: this.options.options.map((option, index) =>
          truncateToWidth(this.renderOption(option, index, selectionColor), width),
        ),
      };
    }

    const showIndicators = availableRows >= 3;
    const visibleLimit = showIndicators
      ? Math.max(1, availableRows - 2)
      : Math.max(1, availableRows);
    this.optionsViewport.setVisibleLimit(visibleLimit, total);
    this.optionsViewport.moveTo(this.selectedIndex, total);
    const viewport = this.optionsViewport.window(total);
    const renderedRows = this.options.options
      .slice(viewport.start, viewport.end)
      .map((option, offset) =>
        truncateToWidth(this.renderOption(option, viewport.start + offset, selectionColor), width),
      );

    return {
      paged: true,
      lines: [
        ...(showIndicators && viewport.hiddenBefore > 0
          ? [renderOverflowIndicator(viewport.hiddenBefore, "above", "options")]
          : []),
        ...renderedRows,
        ...(showIndicators && viewport.hiddenAfter > 0
          ? [renderOverflowIndicator(viewport.hiddenAfter, "below", "options")]
          : []),
      ],
    };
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
