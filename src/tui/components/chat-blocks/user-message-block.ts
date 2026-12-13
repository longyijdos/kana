import { createUserMessage, type UserImage, type UserMessage } from "@/core";

import {
  base64ByteLength,
  bold,
  color,
  formatByteSize,
  showControlCharacters,
  truncateToWidth,
  visibleWidth,
  wrapPlainText,
} from "../../render";
import type { Component } from "../../runtime";
import { tuiTheme } from "../../theme";
import { PROMPT_PREFIX } from "../chrome";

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
      muted: true,
    }));
    const rows = [...imageRows, ...messageLines.map((text) => ({ text, muted: false }))];
    if (rows.length === 0) {
      rows.push({ text: "", muted: false });
    }
    const indent = " ".repeat(prefixWidth);
    const lines = rows.map((row, index) => {
      const lead = index === 0 ? bold(color(PROMPT_PREFIX, tuiTheme.accent)) : indent;
      const body = row.muted
        ? color(row.text, tuiTheme.textMuted)
        : bold(color(row.text, tuiTheme.text));
      return truncateToWidth(`${lead}${body}`, width);
    });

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
