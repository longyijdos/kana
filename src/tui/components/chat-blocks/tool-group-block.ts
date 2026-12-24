import { bold, color, truncateToWidth, visibleWidth } from "../../render";
import type { Component } from "../../runtime";
import { tuiTheme } from "../../theme";
import {
  formatToolClusterSample,
  formatToolRowStat,
  formatToolTargetLine,
  formatToolTranscriptTitle,
  getToolExplorationKind,
  highlightOverwriteMarker,
  resolveCollapsedToolCategories,
  resolveToolTarget,
  sanitizeToolTargetText,
  type ToolCategory,
} from "../../tools";
import { formatWorkDuration } from "../../utils/elapsed-timer";
import { META_SEPARATOR } from "../chrome";
import { HostedToolBlock } from "./hosted-tool-block";
import { ToolCallBlock } from "./tool-call-block";
import type { Transcript } from "./transcript";

const MAX_VISIBLE_ENTRIES = 4;
const HEAD_ANCHOR_COUNT = 1;
const TAIL_ANCHOR_COUNT = 2;
const MAX_FAILURE_PREVIEW_LINES = 3;
const MAX_CLUSTER_SAMPLES = 3;

type CollapsedCategory = ToolCategory | "webSearch" | "webPage";

type ToolGroupItem = ToolCallBlock | HostedToolBlock;

type GroupEntry =
  | { readonly kind: "local"; readonly block: ToolCallBlock }
  | { readonly kind: "hosted"; readonly block: HostedToolBlock }
  | { readonly kind: "cluster"; readonly blocks: readonly ToolCallBlock[] }
  | { readonly kind: "hostedCluster"; readonly blocks: readonly HostedToolBlock[] };

export class ToolGroupBlock implements Component {
  private readonly items: ToolGroupItem[] = [];
  private groupVersion = 0;
  private cachedWidth?: number;
  private cachedGroupVersion?: number;
  private cachedItemVersions?: number[];
  private cachedLines?: string[];

  constructor(initialItems: readonly ToolGroupItem[] = []) {
    this.items.push(...initialItems);
  }

  addBlock(item: ToolGroupItem): void {
    this.items.push(item);
    this.clearCache();
  }

  getToolCallBlocks(): ToolCallBlock[] {
    return this.items.filter((item): item is ToolCallBlock => item instanceof ToolCallBlock);
  }

  invalidate(): void {
    this.clearCache();
    for (const item of this.items) {
      item.invalidate();
    }
  }

  render(width: number, availableHeight?: number): string[] {
    if (this.canUseCache(width)) {
      return this.cachedLines!;
    }

    const entries = buildGroupEntries(this.items);
    if (entries.length === 0) {
      return [];
    }

    const lines: string[] = [];
    const appendEntry = (entry: GroupEntry) => {
      if (entry.kind === "cluster") {
        lines.push(renderClusterLine(entry.blocks, width));
      } else if (entry.kind === "hostedCluster") {
        lines.push(renderHostedClusterLine(entry.blocks, width));
      } else if (entry.kind === "hosted") {
        lines.push(...entry.block.render(width, availableHeight));
      } else {
        lines.push(...renderSingleLocalEntry(entry.block, width));
      }
    };

    if (entries.length <= MAX_VISIBLE_ENTRIES) {
      for (const entry of entries) {
        appendEntry(entry);
      }
    } else {
      for (const entry of entries.slice(0, HEAD_ANCHOR_COUNT)) {
        appendEntry(entry);
      }
      lines.push(
        renderCollapsedSummary(entries.slice(HEAD_ANCHOR_COUNT, -TAIL_ANCHOR_COUNT), width),
      );
      for (const entry of entries.slice(-TAIL_ANCHOR_COUNT)) {
        appendEntry(entry);
      }
    }

    const rendered = lines.map((line) => truncateToWidth(line, width));
    if (this.isCacheable()) {
      this.cachedWidth = width;
      this.cachedGroupVersion = this.groupVersion;
      this.cachedItemVersions = this.items.map((item) => item.version);
      this.cachedLines = rendered;
    }
    return rendered;
  }

  private clearCache(): void {
    this.groupVersion += 1;
    this.cachedWidth = undefined;
    this.cachedGroupVersion = undefined;
    this.cachedItemVersions = undefined;
    this.cachedLines = undefined;
  }

  private isCacheable(): boolean {
    for (const item of this.items) {
      if (item.hasActiveTimer()) {
        return false;
      }
    }
    return true;
  }

  private canUseCache(width: number): boolean {
    if (
      !this.cachedLines ||
      this.cachedWidth !== width ||
      this.cachedGroupVersion !== this.groupVersion ||
      !this.cachedItemVersions ||
      this.cachedItemVersions.length !== this.items.length ||
      !this.isCacheable()
    ) {
      return false;
    }
    for (let index = 0; index < this.items.length; index += 1) {
      if (this.cachedItemVersions[index] !== this.items[index]!.version) {
        return false;
      }
    }
    return true;
  }
}

export function collectTranscriptToolBlocks(transcript: Transcript): ToolCallBlock[] {
  const collected: ToolCallBlock[] = [];
  for (const child of transcript.children) {
    if (child instanceof ToolCallBlock) {
      collected.push(child);
    } else if (child instanceof ToolGroupBlock) {
      collected.push(...child.getToolCallBlocks());
    }
  }
  return collected;
}

export function appendToolGroupItem(transcript: Transcript, item: ToolGroupItem): ToolGroupBlock {
  const existing = findAppendableToolGroup(transcript);
  if (existing) {
    existing.addBlock(item);
    return existing;
  }
  const created = new ToolGroupBlock([item]);
  transcript.addChild(created);
  return created;
}

function findAppendableToolGroup(transcript: Transcript): ToolGroupBlock | undefined {
  const last = transcript.children.at(-1);
  return last instanceof ToolGroupBlock ? last : undefined;
}

function buildGroupEntries(items: readonly ToolGroupItem[]): GroupEntry[] {
  const entries: GroupEntry[] = [];
  let explorationRun: ToolCallBlock[] = [];
  let hostedWebRun: HostedToolBlock[] = [];

  const flushExploration = () => {
    if (explorationRun.length === 0) {
      return;
    }
    if (explorationRun.length === 1) {
      entries.push({ kind: "local", block: explorationRun[0]! });
    } else {
      entries.push({ kind: "cluster", blocks: explorationRun });
    }
    explorationRun = [];
  };

  const flushHostedWeb = () => {
    if (hostedWebRun.length === 0) {
      return;
    }
    if (hostedWebRun.length === 1) {
      entries.push({ kind: "hosted", block: hostedWebRun[0]! });
    } else {
      entries.push({ kind: "hostedCluster", blocks: hostedWebRun });
    }
    hostedWebRun = [];
  };

  for (const item of items) {
    if (item instanceof HostedToolBlock) {
      flushExploration();
      if (isClusterableHostedWeb(item)) {
        hostedWebRun.push(item);
        continue;
      }
      flushHostedWeb();
      entries.push({ kind: "hosted", block: item });
      continue;
    }

    flushHostedWeb();

    if (!item.isVisible) {
      // Keep non-exploration boundaries intact so parallel reads do not
      // temporarily cluster across a hidden command or edit.
      if (getToolExplorationKind(item.toolName) === undefined) {
        flushExploration();
      }
      continue;
    }

    if (
      getToolExplorationKind(item.toolName) !== undefined &&
      (item.state === "done" || item.state === "running")
    ) {
      explorationRun.push(item);
      continue;
    }

    flushExploration();
    entries.push({ kind: "local", block: item });
  }
  flushExploration();
  flushHostedWeb();

  return entries;
}

function isClusterableHostedWeb(block: HostedToolBlock): boolean {
  const { name, status } = block.hostedContent;
  return name === "web_search" && (status === "completed" || status === "in_progress");
}

function renderSingleLocalEntry(block: ToolCallBlock, width: number): string[] {
  const state = block.state;
  const elapsedSeconds = block.liveElapsedSeconds;
  const title = formatToolTranscriptTitle(
    block.toolCallSnapshot,
    state,
    block.resultSnapshot,
    undefined,
  );
  const titleColor =
    state === "cancelled"
      ? tuiTheme.textMuted
      : state === "failed"
        ? tuiTheme.error
        : state === "done"
          ? tuiTheme.success
          : tuiTheme.warning;

  const prefix = highlightOverwriteMarker(bold(color(`◆ ${title.activity}`, titleColor)));
  const suffix = formatEntrySuffix(block, elapsedSeconds);
  const headerLine = composeCompactRow(prefix, title.target, suffix, width);
  const lines = [headerLine];

  if (state === "failed") {
    lines.push(...renderIndentedFailure(block, width, MAX_FAILURE_PREVIEW_LINES));
  }

  return lines;
}

function renderIndentedFailure(block: ToolCallBlock, width: number, maxLines: number): string[] {
  const prefix = "  └ ";
  const indent = "    ";
  const contentWidth = Math.max(1, width - visibleWidth(prefix));
  const failureLines = block.renderFailureLines(contentWidth, maxLines);

  return failureLines.map((line, index) => {
    const gutter = index === 0 ? color(prefix, tuiTheme.border) : indent;
    return `${gutter}${line}`;
  });
}

function composeCompactRow(
  prefix: string,
  target: string | undefined,
  suffix: string,
  width: number,
): string {
  if (!target) {
    return truncateToWidth(`${prefix}${suffix}`, width);
  }

  const prefixWidth = visibleWidth(prefix);
  const suffixWidth = visibleWidth(suffix);
  const availableForTarget = width - prefixWidth - suffixWidth - 1;
  if (availableForTarget >= 8) {
    const renderedTarget = color(
      formatToolTargetLine(target, availableForTarget),
      tuiTheme.textSecondary,
    );
    return truncateToWidth(`${prefix} ${renderedTarget}${suffix}`, width);
  }

  const fallbackBudget = Math.max(1, width - prefixWidth - 1);
  const renderedTarget = color(
    formatToolTargetLine(target, fallbackBudget),
    tuiTheme.textSecondary,
  );
  return truncateToWidth(`${prefix} ${renderedTarget}${suffix}`, width);
}

function formatEntrySuffix(block: ToolCallBlock, elapsedSeconds: number | undefined): string {
  const parts: string[] = [];
  const stat = formatToolRowStat(block.toolCallSnapshot, block.state, block.resultSnapshot);
  if (stat) {
    parts.push(` ${stat}`);
  }

  if (block.state === "running") {
    if (elapsedSeconds !== undefined && elapsedSeconds >= 1) {
      parts.push(
        color(`${META_SEPARATOR}${formatWorkDuration(elapsedSeconds)}`, tuiTheme.textMuted),
      );
      parts.push(color(" (Ctrl+O)", tuiTheme.command));
    }
    return parts.join("");
  }

  if (block.elapsedDurationMs !== undefined) {
    parts.push(
      color(`${META_SEPARATOR}${formatDuration(block.elapsedDurationMs)}`, tuiTheme.textMuted),
    );
  }

  return parts.join("");
}

function renderClusterLine(blocks: readonly ToolCallBlock[], width: number): string {
  const activeBlock = findLastRunningBlock(blocks);
  let readCount = 0;
  let searchCount = 0;
  let listCount = 0;
  let mcpReadCount = 0;

  for (const block of blocks) {
    const kind = getToolExplorationKind(block.toolName);
    if (kind === "read") readCount += 1;
    else if (kind === "search") searchCount += 1;
    else if (kind === "list") listCount += 1;
    else mcpReadCount += 1;
  }

  let heading: string;
  if (readCount === blocks.length) {
    const verb = activeBlock ? "Reading" : "Read";
    heading = `${verb} ${readCount} ${readCount === 1 ? "file" : "files"}`;
  } else if (searchCount === blocks.length) {
    const verb = activeBlock ? "Searching" : "Searched";
    heading = `${verb} ${searchCount} ${searchCount === 1 ? "pattern" : "patterns"}`;
  } else if (listCount === blocks.length) {
    const verb = activeBlock ? "Listing" : "Listed";
    heading = `${verb} ${listCount} ${listCount === 1 ? "directory" : "directories"}`;
  } else {
    const breakdown = [
      readCount > 0 ? `${readCount} ${readCount === 1 ? "read" : "reads"}` : undefined,
      searchCount > 0 ? `${searchCount} ${searchCount === 1 ? "search" : "searches"}` : undefined,
      listCount > 0 ? `${listCount} ${listCount === 1 ? "list" : "lists"}` : undefined,
      mcpReadCount > 0 ? `${mcpReadCount} MCP` : undefined,
    ].filter((part): part is string => part !== undefined);
    heading = `${activeBlock ? "Exploring" : "Explored"} · ${breakdown.join(", ")}`;
  }

  const samples = collectClusterSamples(blocks);
  const sampleText = samples ? color(` (${samples})`, tuiTheme.textMuted) : "";
  const elapsedText =
    activeBlock?.liveElapsedSeconds !== undefined && activeBlock.liveElapsedSeconds >= 1
      ? color(
          `${META_SEPARATOR}${formatWorkDuration(activeBlock.liveElapsedSeconds)}`,
          tuiTheme.textMuted,
        )
      : "";
  const titleColor = activeBlock ? tuiTheme.warning : tuiTheme.success;
  return truncateToWidth(
    `${bold(color(`◆ ${heading}`, titleColor))}${sampleText}${elapsedText}`,
    width,
  );
}

function renderHostedClusterLine(blocks: readonly HostedToolBlock[], width: number): string {
  const activeBlock = findLastActiveHostedBlock(blocks);
  let searchCount = 0;
  let pageCount = 0;

  for (const block of blocks) {
    if (classifyHostedTool(block) === "webPage") {
      pageCount += 1;
    } else {
      searchCount += 1;
    }
  }

  let heading: string;
  if (pageCount === blocks.length) {
    const verb = activeBlock ? "Opening" : "Opened";
    heading = `${verb} ${pageCount} web ${pageCount === 1 ? "page" : "pages"}`;
  } else {
    const searchPart = `${searchCount} ${searchCount === 1 ? "search" : "searches"}`;
    const pagePart = pageCount > 0 ? `, ${pageCount} ${pageCount === 1 ? "page" : "pages"}` : "";
    heading = `${activeBlock ? "Searching" : "Searched"} the web · ${searchPart}${pagePart}`;
  }

  const samples = formatSampleList(blocks.flatMap((block) => block.getClusterSamples()));
  const sampleText = samples ? color(` (${samples})`, tuiTheme.textMuted) : "";
  const elapsedText =
    activeBlock?.liveElapsedSeconds !== undefined && activeBlock.liveElapsedSeconds >= 1
      ? color(
          `${META_SEPARATOR}${formatWorkDuration(activeBlock.liveElapsedSeconds)}`,
          tuiTheme.textMuted,
        )
      : "";
  const titleColor = activeBlock ? tuiTheme.warning : tuiTheme.success;
  return truncateToWidth(
    `${bold(color(`◆ ${heading}`, titleColor))}${sampleText}${elapsedText}`,
    width,
  );
}

function findLastActiveHostedBlock(
  blocks: readonly HostedToolBlock[],
): HostedToolBlock | undefined {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    if (block.hostedContent.status === "in_progress") {
      return block;
    }
  }
  return undefined;
}

function findLastRunningBlock(blocks: readonly ToolCallBlock[]): ToolCallBlock | undefined {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    if (block.state === "running") {
      return block;
    }
  }
  return undefined;
}

function collectClusterSamples(blocks: readonly ToolCallBlock[]): string | undefined {
  return formatSampleList(
    blocks
      .map((block) => extractSampleLabel(block))
      .filter((label): label is string => label !== undefined),
  );
}

function formatSampleList(labels: readonly string[]): string | undefined {
  const unique: string[] = [];
  const seen = new Set<string>();

  for (const label of labels) {
    if (!label || seen.has(label)) {
      continue;
    }
    seen.add(label);
    unique.push(label);
  }

  if (unique.length === 0) {
    return undefined;
  }
  const head = unique.slice(0, MAX_CLUSTER_SAMPLES);
  const overflow = unique.length - head.length;
  return overflow > 0 ? `${head.join(", ")}, +${overflow}` : head.join(", ");
}

function extractSampleLabel(block: ToolCallBlock): string | undefined {
  const raw = resolveToolTarget(block.toolCallSnapshot, block.resultSnapshot);
  if (!raw) {
    return undefined;
  }
  const clean = sanitizeToolTargetText(raw);
  if (!clean) {
    return undefined;
  }
  return formatToolClusterSample(block.toolName, clean) ?? truncateToWidth(clean, 24);
}

function renderCollapsedSummary(hiddenEntries: readonly GroupEntry[], width: number): string {
  const items: ToolGroupItem[] = hiddenEntries.flatMap<ToolGroupItem>((entry) =>
    entry.kind === "cluster" || entry.kind === "hostedCluster" ? entry.blocks : [entry.block],
  );
  const counts: Record<CollapsedCategory, number> = {
    read: 0,
    search: 0,
    edit: 0,
    command: 0,
    code: 0,
    webSearch: 0,
    webPage: 0,
    other: 0,
  };
  let totalActions = 0;
  let runningCount = 0;
  let interruptedCount = 0;
  let failedCount = 0;

  for (const item of items) {
    if (item instanceof HostedToolBlock) {
      if (item.hostedContent.status === "in_progress") {
        runningCount += 1;
      } else if (item.hostedContent.status === "interrupted") {
        interruptedCount += 1;
      }
      counts[classifyHostedTool(item)] += 1;
      totalActions += 1;
      continue;
    }
    if (item.state === "running") {
      runningCount += 1;
    } else if (item.state === "failed") {
      failedCount += 1;
    }
    for (const category of resolveCollapsedToolCategories(item.toolName, item.resultSnapshot)) {
      counts[category] += 1;
      totalActions += 1;
    }
  }

  const breakdown = [
    counts.read > 0 ? `${counts.read} ${counts.read === 1 ? "read" : "reads"}` : undefined,
    counts.search > 0
      ? `${counts.search} ${counts.search === 1 ? "search" : "searches"}`
      : undefined,
    counts.webSearch > 0
      ? `${counts.webSearch} ${counts.webSearch === 1 ? "web search" : "web searches"}`
      : undefined,
    counts.webPage > 0 ? `${counts.webPage} ${counts.webPage === 1 ? "page" : "pages"}` : undefined,
    counts.edit > 0 ? `${counts.edit} ${counts.edit === 1 ? "edit" : "edits"}` : undefined,
    counts.command > 0
      ? `${counts.command} ${counts.command === 1 ? "command" : "commands"}`
      : undefined,
    counts.code > 0 ? `${counts.code} ${counts.code === 1 ? "script" : "scripts"}` : undefined,
    counts.other > 0 ? `${counts.other} ${counts.other === 1 ? "tool" : "tools"}` : undefined,
  ].filter((part): part is string => part !== undefined);

  const countLabel = `${totalActions} more ${totalActions === 1 ? "action" : "actions"}`;
  const detail = breakdown.length > 0 ? ` (${breakdown.join(", ")})` : "";
  const runningSuffix =
    runningCount > 0 ? color(`${META_SEPARATOR}${runningCount} running`, tuiTheme.warning) : "";
  const interruptedSuffix =
    interruptedCount > 0
      ? color(`${META_SEPARATOR}${interruptedCount} interrupted`, tuiTheme.warning)
      : "";
  const failedSuffix =
    failedCount > 0 ? color(`${META_SEPARATOR}${failedCount} failed`, tuiTheme.error) : "";

  return truncateToWidth(
    `${color(`… ${countLabel}${detail}`, tuiTheme.textMuted)}${runningSuffix}${interruptedSuffix}${failedSuffix}`,
    width,
  );
}

function classifyHostedTool(block: HostedToolBlock): CollapsedCategory {
  const content = block.hostedContent;
  if (content.name !== "web_search") {
    return "other";
  }
  return content.action?.type === "open_page" ? "webPage" : "webSearch";
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1_000) {
    return `${Math.round(durationMs)} ms`;
  }
  return `${(durationMs / 1_000).toFixed(1)} s`;
}
