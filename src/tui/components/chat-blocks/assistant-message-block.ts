import type { AssistantMessage } from "@/core";
import { color, truncateToWidth } from "../../render";
import type { Component } from "../../runtime";
import { tuiTheme } from "../../theme";
import { type Clock, ElapsedTimer } from "../../utils/elapsed-timer";
import { HostedToolBlock } from "./hosted-tool-block";
import { MarkdownBlock } from "./markdown-block";

const MAX_VISIBLE_SETTLED_HOSTED_TOOLS = 4;
const HOSTED_HEAD_ANCHOR_COUNT = 1;
const HOSTED_TAIL_RECENT_COUNT = 2;

type AssistantMessageBlockUpdateOptions = {
  complete?: boolean;
};

type AssistantMessageBlockOptions = {
  hyperlinks?: boolean;
  renderLatex?: boolean;
  renderMermaid?: boolean;
};

export class AssistantMessageBlock implements Component {
  private workingVisible = false;
  private contentBlocks: (HostedToolBlock | MarkdownBlock)[] = [];
  private readonly hostedToolBlocks = new Map<string, HostedToolBlock>();
  private readonly workingTimer: ElapsedTimer;
  private cachedWidth?: number;
  private cachedLines?: string[];
  private cachedWorkingElapsedSeconds?: number;

  constructor(
    private readonly now: Clock = Date.now,
    private readonly options: AssistantMessageBlockOptions = {},
  ) {
    this.workingTimer = new ElapsedTimer(now);
  }

  update(message: AssistantMessage, options: AssistantMessageBlockUpdateOptions = {}): void {
    const contentBlocks: (HostedToolBlock | MarkdownBlock)[] = [];
    const hostedToolIds = new Set<string>();
    const messageComplete = options.complete ?? true;

    for (const [index, content] of message.content.entries()) {
      if (content.type === "text" && content.text.trim()) {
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
      } else if (content.type === "hosted_tool") {
        hostedToolIds.add(content.id);
        let block = this.hostedToolBlocks.get(content.id);
        if (block) {
          block.update(content);
        } else {
          block = new HostedToolBlock(content, this.now);
          this.hostedToolBlocks.set(content.id, block);
        }
        contentBlocks.push(block);
      }
    }

    for (const [id, block] of this.hostedToolBlocks) {
      if (!hostedToolIds.has(id)) {
        block.stopTimer();
        this.hostedToolBlocks.delete(id);
      }
    }
    this.contentBlocks = contentBlocks;

    this.invalidate();
  }

  showWorking(value: boolean): void {
    if (this.workingVisible === value) {
      return;
    }

    this.workingVisible = value;
    if (value) {
      this.workingTimer.start();
    } else {
      this.workingTimer.stop();
    }
    this.invalidate();
  }

  isWorking(): boolean {
    return this.workingVisible;
  }

  hasVisibleContent(): boolean {
    return this.contentBlocks.length > 0 || this.workingVisible;
  }

  hasActiveHostedTools(): boolean {
    return [...this.hostedToolBlocks.values()].some((block) => block.hasActiveTimer());
  }

  stopActivityTimers(): void {
    this.showWorking(false);
    for (const block of this.hostedToolBlocks.values()) {
      block.stopTimer();
    }
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.cachedWorkingElapsedSeconds = undefined;

    for (const block of this.contentBlocks) {
      block.invalidate();
    }
  }

  render(width: number, availableHeight?: number): string[] {
    const workingElapsedSeconds = this.workingVisible
      ? this.workingTimer.elapsedSeconds()
      : undefined;
    const hasActiveHostedTools = this.hasActiveHostedTools();

    if (
      this.cachedLines &&
      !hasActiveHostedTools &&
      this.cachedWidth === width &&
      this.cachedWorkingElapsedSeconds === workingElapsedSeconds
    ) {
      return this.cachedLines;
    }

    const lines: string[] = [];
    let hasRenderedContentBlock = false;
    let hostedRun: HostedToolBlock[] = [];

    const flushHostedRun = () => {
      if (hostedRun.length === 0) {
        return;
      }
      const runLines = renderHostedToolRun(hostedRun, width, availableHeight);
      hostedRun = [];
      if (runLines.length === 0) {
        return;
      }
      if (hasRenderedContentBlock) {
        lines.push("");
      }
      lines.push(...runLines);
      hasRenderedContentBlock = true;
    };

    for (const block of this.contentBlocks) {
      if (block instanceof HostedToolBlock) {
        hostedRun.push(block);
        continue;
      }
      flushHostedRun();
      const blockLines = block.render(width, availableHeight);
      if (blockLines.length === 0) {
        continue;
      }
      // Hosted tools and text share one assistant component so they retain
      // provider order. Mirror Transcript spacing at this internal boundary.
      if (hasRenderedContentBlock) {
        lines.push("");
      }
      lines.push(...blockLines);
      hasRenderedContentBlock = true;
    }
    flushHostedRun();

    if (this.workingVisible) {
      if (hasRenderedContentBlock) {
        lines.push("");
      }
      lines.push(
        `${color(`Working (${workingElapsedSeconds}s)`, tuiTheme.textMuted)}` +
          color(" (Esc to abort)", tuiTheme.command),
      );
    }

    this.cachedWidth = width;
    this.cachedLines = lines;
    this.cachedWorkingElapsedSeconds = workingElapsedSeconds;

    return lines;
  }
}

function renderHostedToolRun(
  blocks: readonly HostedToolBlock[],
  width: number,
  availableHeight?: number,
): string[] {
  const visible = new Set<number>();
  const settledIndices: number[] = [];

  for (const [index, block] of blocks.entries()) {
    if (block.hostedContent.status === "in_progress") {
      visible.add(index);
    } else {
      settledIndices.push(index);
    }
  }

  if (settledIndices.length <= MAX_VISIBLE_SETTLED_HOSTED_TOOLS) {
    for (const index of settledIndices) {
      visible.add(index);
    }
  } else {
    for (const index of settledIndices.slice(0, HOSTED_HEAD_ANCHOR_COUNT)) {
      visible.add(index);
    }
    for (const index of settledIndices.slice(-HOSTED_TAIL_RECENT_COUNT)) {
      visible.add(index);
    }
  }

  const lines: string[] = [];
  let hiddenBuffer: HostedToolBlock[] = [];

  const flushHidden = () => {
    if (hiddenBuffer.length === 0) {
      return;
    }
    lines.push(renderCollapsedHostedTools(hiddenBuffer, width));
    hiddenBuffer = [];
  };

  for (const [index, block] of blocks.entries()) {
    if (!visible.has(index)) {
      hiddenBuffer.push(block);
      continue;
    }
    flushHidden();
    lines.push(...block.render(width, availableHeight));
  }
  flushHidden();

  return lines;
}

function renderCollapsedHostedTools(blocks: readonly HostedToolBlock[], width: number): string {
  let searches = 0;
  let pages = 0;
  let other = 0;

  for (const block of blocks) {
    const content = block.hostedContent;
    if (content.name !== "web_search") {
      other += 1;
      continue;
    }
    if (content.action?.type === "open_page") {
      pages += 1;
    } else {
      searches += 1;
    }
  }

  const breakdown = [
    searches > 0 ? `${searches} ${searches === 1 ? "search" : "searches"}` : undefined,
    pages > 0 ? `${pages} ${pages === 1 ? "page" : "pages"}` : undefined,
    other > 0 ? `${other} ${other === 1 ? "tool" : "tools"}` : undefined,
  ].filter((part): part is string => part !== undefined);

  const label = `${blocks.length} more web ${blocks.length === 1 ? "action" : "actions"}`;
  const detail = breakdown.length > 0 ? ` (${breakdown.join(", ")})` : "";
  return truncateToWidth(color(`… ${label}${detail}`, tuiTheme.textMuted), width);
}
