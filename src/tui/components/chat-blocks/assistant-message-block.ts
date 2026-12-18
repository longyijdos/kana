import type { AssistantMessage } from "@/core";
import type { Component } from "../../runtime";
import { MarkdownBlock } from "./markdown-block";

type AssistantMessageBlockUpdateOptions = {
  complete?: boolean;
};

type AssistantMessageBlockOptions = {
  hyperlinks?: boolean;
  renderLatex?: boolean;
  renderMermaid?: boolean;
};

export class AssistantMessageBlock implements Component {
  private contentBlocks: MarkdownBlock[] = [];
  private cachedWidth?: number;
  private cachedLines?: string[];

  constructor(private readonly options: AssistantMessageBlockOptions = {}) {}

  update(message: AssistantMessage, options: AssistantMessageBlockUpdateOptions = {}): void {
    const contentBlocks: MarkdownBlock[] = [];
    const messageComplete = options.complete ?? true;

    for (const [index, content] of message.content.entries()) {
      if (content.type !== "text" || !content.text.trim()) {
        continue;
      }
      // Ordered content before the live tail is immutable even while the
      // overall assistant message continues with a tool call or another block.
      const blockComplete = messageComplete || index < message.content.length - 1;
      contentBlocks.push(
        new MarkdownBlock(content.text.trim(), {
          complete: blockComplete,
          hyperlinks: this.options.hyperlinks,
          renderLatex: this.options.renderLatex,
          renderMermaid: this.options.renderMermaid,
          trailingLineComplete: blockComplete || /(?:\r\n|\r|\n)\s*$/.test(content.text),
        }),
      );
    }

    this.contentBlocks = contentBlocks;
    this.invalidate();
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;

    for (const block of this.contentBlocks) {
      block.invalidate();
    }
  }

  render(width: number, availableHeight?: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }

    const lines: string[] = [];
    for (const block of this.contentBlocks) {
      const blockLines = block.render(width, availableHeight);
      if (blockLines.length === 0) {
        continue;
      }
      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(...blockLines);
    }

    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }
}
