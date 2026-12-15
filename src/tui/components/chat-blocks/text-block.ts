import { color, dim, truncateToWidth, visibleWidth, wrapPlainText } from "../../render";
import type { Component } from "../../runtime";
import { tuiTheme } from "../../theme";
import type { TuiThemeColorKey } from "../../themes/types";

type TextBlockColor = Parameters<typeof color>[1] | TuiThemeColorKey;

export class TextBlock implements Component {
  private cachedWidth?: number;
  private cachedLines?: string[];

  constructor(
    private text: string,
    private readonly options: {
      color?: TextBlockColor;
      dim?: boolean;
      prefix?: string;
    } = {},
  ) {}

  setText(text: string): void {
    this.text = text;
    this.invalidate();
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  render(width: number, _availableHeight?: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }

    const lines: string[] = [];
    const prefix = this.options.prefix ?? "";
    const contentWidth = Math.max(1, width - visibleWidth(prefix));

    for (const [index, line] of wrapPlainText(this.text, contentWidth).entries()) {
      const styled = style(`${index === 0 ? prefix : ""}${line}`, this.options);
      lines.push(truncateToWidth(styled, width));
    }

    const rendered = lines.length ? lines : [""];

    this.cachedWidth = width;
    this.cachedLines = rendered;

    return rendered;
  }
}

function style(
  text: string,
  options: {
    color?: TextBlockColor;
    dim?: boolean;
  },
): string {
  let next = text;

  if (options.color) {
    const resolved = isThemeColorKey(options.color) ? tuiTheme[options.color] : options.color;
    next = color(next, resolved);
  }

  if (options.dim) {
    next = dim(next);
  }

  return next;
}

function isThemeColorKey(value: TextBlockColor): value is TuiThemeColorKey {
  return typeof value === "string" && value in tuiTheme;
}
