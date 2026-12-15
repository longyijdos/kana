import path from "node:path";
import {
  bold,
  color,
  splitLines,
  stripTerminalControlSequences,
  truncateToWidth,
  visibleWidth,
  wrapPlainText,
} from "../../render";
import type { Component } from "../../runtime";
import { tuiTheme } from "../../theme";
import {
  formatToolTargetLine,
  formatToolTranscriptTitle,
  highlightOverwriteMarker,
  isRunCodeResult,
  sanitizeToolTargetText,
  summarizeEditLineChanges,
} from "../../tools";
import { type Clock, ElapsedTimer } from "../../utils/elapsed-timer";
import {
  META_SEPARATOR,
  type RetryActivityState,
  renderActivityLine,
  renderRetryActivityLine,
} from "../chrome";
import { AssistantMessageBlock } from "./assistant-message-block";
import { HostedToolBlock } from "./hosted-tool-block";
import { ToolCallBlock } from "./tool-call-block";
import type { Transcript } from "./transcript";

const EXPLORATION_TOOLS = new Set([
  "read",
  "view_image",
  "list",
  "glob",
  "grep",
  "mcp_list_tools",
  "mcp_get_tool",
]);

const MAX_VISIBLE_ENTRIES = 4;
const HEAD_ANCHOR_COUNT = 1;
const TAIL_RECENT_COUNT = 2;
const MAX_DETAIL_PREVIEW_LINES = 3;
const MAX_CLUSTER_SAMPLES = 3;

type ToolCategory =
  | "read"
  | "search"
  | "edit"
  | "command"
  | "code"
  | "webSearch"
  | "webPage"
  | "other";

type ToolGroupItem = ToolCallBlock | HostedToolBlock;
type WorkStatus = "none" | "working" | "worked";

type GroupEntry =
  | { readonly kind: "local"; readonly block: ToolCallBlock }
  | { readonly kind: "hosted"; readonly block: HostedToolBlock }
  | { readonly kind: "cluster"; readonly blocks: readonly ToolCallBlock[] };

export class ToolGroupBlock implements Component {
  private readonly items: ToolGroupItem[] = [];
  private workTimer: ElapsedTimer;
  private readonly now: Clock;
  private workStatus: WorkStatus = "none";
  private retryStatus?: RetryActivityState;
  private groupVersion = 0;
  private cachedWidth?: number;
  private cachedGroupVersion?: number;
  private cachedItemVersions?: number[];
  private cachedLines?: string[];

  constructor(
    initialItems: readonly ToolGroupItem[] = [],
    now: Clock = Date.now,
    workTimer: ElapsedTimer = new ElapsedTimer(now),
  ) {
    this.items.push(...initialItems);
    this.now = now;
    this.workTimer = workTimer;
  }

  addBlock(item: ToolGroupItem): void {
    this.items.push(item);
    this.clearCache();
  }

  startWorking(): void {
    if (this.workStatus === "working") {
      return;
    }
    this.workStatus = "working";
    this.workTimer.start();
    this.clearCache();
  }

  setRetry(retry: {
    readonly attempt: number;
    readonly maxRetries: number;
    readonly delayMs: number;
    readonly reason: string;
  }): void {
    this.retryStatus = {
      attempt: retry.attempt,
      maxRetries: retry.maxRetries,
      retryAtMs: this.now() + Math.max(0, retry.delayMs),
      reason: retry.reason,
    };
    this.clearCache();
  }

  clearRetry(): void {
    if (this.retryStatus === undefined) {
      return;
    }
    this.retryStatus = undefined;
    this.clearCache();
  }

  settleWorked(): void {
    if (this.workStatus !== "working") {
      return;
    }
    this.workTimer.stop();
    this.retryStatus = undefined;
    this.workStatus = "worked";
    this.clearCache();
  }

  stopWorkingTimer(): void {
    this.workTimer.stop();
    this.clearCache();
  }

  resumeWorkingTimer(): void {
    if (this.workStatus === "working") {
      this.workTimer.resume();
      this.clearCache();
    }
  }

  hasActiveWorkingTimer(): boolean {
    return this.workStatus === "working" && this.workTimer.active;
  }

  get isWorking(): boolean {
    return this.workStatus === "working";
  }

  get isEmpty(): boolean {
    return this.items.length === 0;
  }

  get isSettled(): boolean {
    return this.workStatus === "worked";
  }

  // Moves the live Working footer, elapsed timer, and retry state to a fresh
  // trailing group when an out-of-band notice is inserted after existing tools.
  detachWorkingToContinuation(): ToolGroupBlock {
    const continuation = new ToolGroupBlock([], this.now, this.workTimer);
    continuation.workStatus = this.workStatus;
    continuation.retryStatus = this.retryStatus;
    this.workTimer = new ElapsedTimer(this.now);
    this.workStatus = "none";
    this.retryStatus = undefined;
    this.clearCache();
    return continuation;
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
    if (entries.length === 0 && this.workStatus === "none") {
      return [];
    }

    const visibleIndices = selectVisibleEntryIndices(entries);
    const lines: string[] = [];
    let hiddenBuffer: GroupEntry[] = [];

    const flushHidden = () => {
      if (hiddenBuffer.length === 0) {
        return;
      }
      lines.push(renderCollapsedSummary(hiddenBuffer, width));
      hiddenBuffer = [];
    };

    for (const [index, entry] of entries.entries()) {
      if (!visibleIndices.has(index)) {
        hiddenBuffer.push(entry);
        continue;
      }
      flushHidden();
      if (entry.kind === "cluster") {
        lines.push(renderClusterLine(entry.blocks, width));
      } else if (entry.kind === "hosted") {
        lines.push(...entry.block.render(width, availableHeight));
      } else {
        lines.push(...renderSingleLocalEntry(entry.block, width));
      }
    }
    flushHidden();

    if (this.workStatus !== "none") {
      lines.push(
        renderWorkFooter(
          this.workStatus,
          this.workTimer.elapsedSeconds(),
          this.workTimer.active,
          this.retryStatus,
          this.now(),
          width,
        ),
      );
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
    if (this.workStatus === "working") {
      return false;
    }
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

// Skips trailing empty assistant placeholders so back-to-back local and hosted
// tool turns collapse into one group until a segment settles.
export function findAppendableToolGroup(transcript: Transcript): ToolGroupBlock | undefined {
  for (let index = transcript.children.length - 1; index >= 0; index -= 1) {
    const child = transcript.children[index];
    if (child instanceof AssistantMessageBlock && !child.hasVisibleContent()) {
      continue;
    }
    return child instanceof ToolGroupBlock && !child.isSettled ? child : undefined;
  }
  return undefined;
}

function buildGroupEntries(items: readonly ToolGroupItem[]): GroupEntry[] {
  const entries: GroupEntry[] = [];
  let explorationRun: ToolCallBlock[] = [];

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

  for (const item of items) {
    if (item instanceof HostedToolBlock) {
      flushExploration();
      entries.push({ kind: "hosted", block: item });
      continue;
    }

    if (
      EXPLORATION_TOOLS.has(item.toolName) &&
      (item.state === "done" || item.state === "running")
    ) {
      explorationRun.push(item);
      continue;
    }

    flushExploration();
    entries.push({ kind: "local", block: item });
  }
  flushExploration();

  return entries;
}

function selectVisibleEntryIndices(entries: readonly GroupEntry[]): Set<number> {
  if (entries.length <= MAX_VISIBLE_ENTRIES) {
    return new Set(entries.keys());
  }

  const visible = new Set<number>();
  const settledIndices: number[] = [];
  let activeCount = 0;

  for (const [index, entry] of entries.entries()) {
    if (isEntryActive(entry)) {
      visible.add(index);
      activeCount += 1;
    } else {
      settledIndices.push(index);
    }
  }

  // Keep a single contiguous collapsed window whose tail slots accommodate
  // active entries in place so running→done transitions do not bounce height.
  if (settledIndices.length > 0 && !visible.has(0)) {
    for (const index of settledIndices.slice(0, HEAD_ANCHOR_COUNT)) {
      visible.add(index);
    }
  }
  const tailBudget = Math.max(0, TAIL_RECENT_COUNT - activeCount);
  if (tailBudget > 0) {
    for (const index of settledIndices.slice(-tailBudget)) {
      visible.add(index);
    }
  }

  return visible;
}

function isEntryActive(entry: GroupEntry): boolean {
  if (entry.kind === "local") {
    return entry.block.state === "running";
  }
  if (entry.kind === "hosted") {
    return entry.block.hostedContent.status === "in_progress";
  }
  return entry.blocks.some((block) => block.state === "running");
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
    lines.push(...renderIndentedDetail(block, width, MAX_DETAIL_PREVIEW_LINES));
  }

  return lines;
}

function renderIndentedDetail(block: ToolCallBlock, width: number, maxLines: number): string[] {
  const prefix = "  └ ";
  const indent = "    ";
  const contentWidth = Math.max(1, width - visibleWidth(prefix));
  const detailLines =
    block.toolName === "run_code" &&
    block.state === "failed" &&
    isRunCodeResult(block.resultSnapshot) &&
    !block.resultSnapshot.ok
      ? wrapPlainText(
          stripTerminalControlSequences(block.resultSnapshot.error.message),
          contentWidth,
        )
          .slice(0, maxLines)
          .map((line) => color(line, tuiTheme.error))
      : block.renderGroupDetailLines(contentWidth, maxLines);

  return detailLines.map((line, index) => {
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

  if (block.state === "running") {
    if (elapsedSeconds !== undefined && elapsedSeconds >= 1) {
      parts.push(
        color(`${META_SEPARATOR}${formatWorkDuration(elapsedSeconds)}`, tuiTheme.textMuted),
      );
      parts.push(color(" (Ctrl+O)", tuiTheme.command));
    }
    return parts.join("");
  }

  if (block.state === "done") {
    const stat = formatDoneStat(block);
    if (stat) {
      parts.push(` ${stat}`);
    }
  }

  if (block.elapsedDurationMs !== undefined) {
    parts.push(
      color(`${META_SEPARATOR}${formatDuration(block.elapsedDurationMs)}`, tuiTheme.textMuted),
    );
  }

  return parts.join("");
}

function formatDoneStat(block: ToolCallBlock): string | undefined {
  if (block.toolName === "edit") {
    const diff = summarizeEditLineChanges(block.toolCallSnapshot.args);
    if (!diff) {
      return undefined;
    }
    return (
      color("(", tuiTheme.textMuted) +
      color(`+${diff.added}`, tuiTheme.success) +
      " " +
      color(`-${diff.removed}`, tuiTheme.error) +
      color(")", tuiTheme.textMuted)
    );
  }

  if (block.toolName === "write") {
    const args = block.toolCallSnapshot.args;
    const content =
      args &&
      typeof args === "object" &&
      typeof (args as { content?: unknown }).content === "string"
        ? (args as { content: string }).content
        : undefined;
    if (content === undefined) {
      return undefined;
    }
    const lineCount = content.length === 0 ? 0 : splitLines(content.trimEnd()).length;
    return color(`(+${lineCount} ${lineCount === 1 ? "line" : "lines"})`, tuiTheme.textMuted);
  }

  return undefined;
}

function renderClusterLine(blocks: readonly ToolCallBlock[], width: number): string {
  const activeBlock = findLastRunningBlock(blocks);
  const readCount = blocks.filter(
    (b) => b.toolName === "read" || b.toolName === "view_image",
  ).length;
  const searchCount = blocks.filter((b) => b.toolName === "glob" || b.toolName === "grep").length;
  const listCount = blocks.filter((b) => b.toolName === "list").length;
  const mcpReadCount = blocks.length - readCount - searchCount - listCount;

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
  const unique: string[] = [];
  const seen = new Set<string>();

  for (const block of blocks) {
    const label = extractSampleLabel(block);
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
  const raw = formatToolTranscriptTitle(
    block.toolCallSnapshot,
    block.state,
    block.resultSnapshot,
    undefined,
  ).target;
  if (!raw) {
    return undefined;
  }
  const clean = sanitizeToolTargetText(raw);
  if (!clean) {
    return undefined;
  }
  if (block.toolName === "read" || block.toolName === "view_image") {
    return path.basename(clean) || clean;
  }
  return truncateToWidth(clean, 24);
}

function renderCollapsedSummary(hiddenEntries: readonly GroupEntry[], width: number): string {
  const items: ToolGroupItem[] = hiddenEntries.flatMap<ToolGroupItem>((entry) =>
    entry.kind === "cluster" ? entry.blocks : [entry.block],
  );
  const counts: Record<ToolCategory, number> = {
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
  let failedCount = 0;

  for (const item of items) {
    if (item instanceof HostedToolBlock) {
      counts[classifyHostedTool(item)] += 1;
      totalActions += 1;
      continue;
    }
    if (item.state === "failed") {
      failedCount += 1;
    }
    if (
      item.toolName === "run_code" &&
      isRunCodeResult(item.resultSnapshot) &&
      item.resultSnapshot.calls.length > 0
    ) {
      for (const call of item.resultSnapshot.calls) {
        counts[classifyTool(call.name)] += 1;
        totalActions += 1;
      }
      continue;
    }
    counts[classifyTool(item.toolName)] += 1;
    totalActions += 1;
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
  const failedSuffix =
    failedCount > 0 ? color(`${META_SEPARATOR}${failedCount} failed`, tuiTheme.error) : "";

  return truncateToWidth(
    `${color(`… ${countLabel}${detail}`, tuiTheme.textMuted)}${failedSuffix}`,
    width,
  );
}

function classifyHostedTool(block: HostedToolBlock): ToolCategory {
  const content = block.hostedContent;
  if (content.name !== "web_search") {
    return "other";
  }
  return content.action?.type === "open_page" ? "webPage" : "webSearch";
}

function classifyTool(toolName: string): ToolCategory {
  switch (toolName) {
    case "read":
    case "view_image":
    case "list":
      return "read";
    case "glob":
    case "grep":
    case "mcp_list_tools":
    case "mcp_get_tool":
      return "search";
    case "edit":
    case "write":
      return "edit";
    case "shell":
    case "job_start":
    case "job_list":
    case "job_output":
    case "job_kill":
      return "command";
    case "run_code":
      return "code";
    default:
      return "other";
  }
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1_000) {
    return `${Math.round(durationMs)} ms`;
  }
  return `${(durationMs / 1_000).toFixed(1)} s`;
}

function renderWorkFooter(
  status: Exclude<WorkStatus, "none">,
  elapsedSeconds: number,
  timerActive: boolean,
  retryStatus: RetryActivityState | undefined,
  nowMs: number,
  width: number,
): string {
  if (status === "working") {
    const retryLine =
      timerActive && retryStatus
        ? renderRetryActivityLine(retryStatus, nowMs, {
            hint: "Esc to abort",
            animated: true,
          })
        : undefined;
    return truncateToWidth(
      retryLine ??
        renderActivityLine("Working", {
          detail: elapsedSeconds >= 1 ? formatWorkDuration(elapsedSeconds) : undefined,
          hint: timerActive ? "Esc to abort" : undefined,
          animated: timerActive,
        }),
      width,
    );
  }

  return truncateToWidth(
    color(`Worked for ${formatWorkDuration(elapsedSeconds)}`, tuiTheme.textMuted),
    width,
  );
}

function formatWorkDuration(seconds: number): string {
  if (seconds < 1) {
    return "<1s";
  }
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder > 0 ? `${minutes}m ${remainder}s` : `${minutes}m`;
}
