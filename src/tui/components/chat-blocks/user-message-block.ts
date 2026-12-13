import { createUserMessage, type UserImage, type UserMessage } from "@/core";

import {
  base64ByteLength,
  formatByteSize,
  renderHighlightedLine,
  showControlCharacters,
  truncateToWidth,
  visibleWidth,
  wrapPlainText,
} from "../../render";
import type { Component } from "../../runtime";
import { tuiTheme } from "../../theme";
import { PROMPT_PREFIX, renderRule } from "../chrome";

export class UserMessageBlock implements Component {
  private cachedWidth?: number;
  private cachedLines?: string[];
  private readonly message: UserMessage;

  constructor(message: UserMessage | string) {
    this.message =
      typeof message === "string"
        ? createUserMessage({ content: message, provenance: { kind: "user_input" } })
        : message;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  render(width: number, _availableHeight?: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }

    const prefixWidth = visibleWidth(PROMPT_PREFIX);
    const messageLines = this.message.content
      ? wrapPlainText(showControlCharacters(this.message.content), width - prefixWidth - 1)
      : [];
    const imageRows = (this.message.images ?? []).map((image, index) => ({
      text: formatImage(image, index),
      color: tuiTheme.textMuted,
    }));
    const rows = [...imageRows, ...messageLines.map((text) => ({ text, color: tuiTheme.text }))];
    if (rows.length === 0) {
      rows.push({ text: "", color: tuiTheme.text });
    }
    const separator = renderRule(width);
    const lines = [
      separator,
      ...rows.map((row, index) => {
        const rendered = renderHighlightedLine([
          {
            text: index === 0 ? PROMPT_PREFIX : " ".repeat(prefixWidth),
            color: index === 0 ? tuiTheme.accent : undefined,
          },
          row,
        ]);
        return truncateToWidth(rendered, width);
      }),
      separator,
    ];

    this.cachedWidth = width;
    this.cachedLines = lines;

    return lines;
  }
}

function formatImage(image: UserImage, index: number): string {
  const format = image.mimeType.slice("image/".length).toUpperCase();
  return `[Image ${index + 1} · ${format} · ${image.width}×${image.height} · ${formatByteSize(
    base64ByteLength(image.data),
  )}]`;
}
