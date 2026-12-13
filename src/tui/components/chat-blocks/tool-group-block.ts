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
import { META_SEPARATOR } from "../chrome";
import { AssistantMessageBlock } from "./assistant-message-block";
import { ToolCallBlock } from "./tool-call-block";
import { ToolPreparationBlock } from "./tool-preparation-block";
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

const MAX_VISIBLE_SETTLED_ENTRIES = 4;
const HEAD_ANCHOR_COUNT = 1;
const TAIL_RECENT_COUNT = 2;
const MAX_DETAIL_PREVIEW_LINES = 3;
const MAX_CLUSTER_SAMPLES = 3;

type ToolCategory = "read" | "search" | "edit" | "command" | "code" | "other";

type GroupEntry =
  | { readonly kind: "single"; readonly block: ToolCallBlock }
  | { readonly kind: "cluster"; readonly blocks: readonly ToolCallBlock[] };

export class ToolGroupBlock implements Component {
  private readonly blocks: ToolCallBlock[] = [];

  constructor(initialBlocks: readonly ToolCallBlock[] = []) {
    this.blocks.push(...initialBlocks);
  }

  addBlock(block: ToolCallBlock): void {
    this.blocks.push(block);
  }

  getBlocks(): readonly ToolCallBlock[] {
    return this.blocks;
  }

  invalidate(): void {
    for (const block of this.blocks) {
      block.invalidate();
    }
  }

  render(width: number, _availableHeight?: number): string[] {
    const entries = buildGroupEntries(this.blocks);
    if (entries.length === 0) {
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
      } else {
        lines.push(...renderSingleEntry(entry.block, width));
      }
    }
    flushHidden();

    return lines.map((line) => truncateToWidth(line, width));
  }
}

export function collectTranscriptToolBlocks(transcript: Transcript): ToolCallBlock[] {
  const collected: ToolCallBlock[] = [];
  for (const child of transcript.children) {
    if (child instanceof ToolCallBlock) {
      collected.push(child);
    } else if (child instanceof ToolGroupBlock) {
      collected.push(...child.getBlocks());
    }
  }
  return collected;
}

// Skips trailing empty assistant placeholders and active preparation markers
// so back-to-back tool turns collapse into one contiguous group.
export function findAppendableToolGroup(transcript: Transcript): ToolGroupBlock | undefined {
  for (let index = transcript.children.length - 1; index >= 0; index -= 1) {
    const child = transcript.children[index];
    if (child instanceof ToolPreparationBlock) {
      continue;
    }
    if (child instanceof AssistantMessageBlock && !child.hasVisibleContent()) {
      continue;
    }
    return child instanceof ToolGroupBlock ? child : undefined;
  }
  return undefined;
}

function buildGroupEntries(blocks: readonly ToolCallBlock[]): GroupEntry[] {
  const entries: GroupEntry[] = [];
  let explorationRun: ToolCallBlock[] = [];

  const flushExploration = () => {
    if (explorationRun.length === 0) {
      return;
    }
    if (explorationRun.length === 1) {
      entries.push({ kind: "single", block: explorationRun[0]! });
    } else {
      entries.push({ kind: "cluster", blocks: explorationRun });
    }
    explorationRun = [];
  };

  for (const block of blocks) {
    // Completed todo updates are reflected in the pinned live checklist, so
    // they stay inspectable via /tools without taking transcript lines.
    if (block.toolName === "todo_write" && block.state === "done") {
      continue;
    }

    if (block.state === "done" && EXPLORATION_TOOLS.has(block.toolName)) {
      explorationRun.push(block);
      continue;
    }

    flushExploration();
    entries.push({ kind: "single", block });
  }
  flushExploration();

  return entries;
}

function selectVisibleEntryIndices(entries: readonly GroupEntry[]): Set<number> {
  const visible = new Set<number>();
  const settledIndices: number[] = [];

  for (const [index, entry] of entries.entries()) {
    if (entry.kind === "single" && entry.block.state === "running") {
      visible.add(index);
    } else {
      settledIndices.push(index);
    }
  }

  // Keep a single contiguous collapsed window in the middle so past failures
  // never fragment the group or push the summary row out of the viewport.
  if (settledIndices.length <= MAX_VISIBLE_SETTLED_ENTRIES) {
    for (const index of settledIndices) {
      visible.add(index);
    }
  } else {
    for (const index of settledIndices.slice(0, HEAD_ANCHOR_COUNT)) {
      visible.add(index);
    }
    for (const index of settledIndices.slice(-TAIL_RECENT_COUNT)) {
      visible.add(index);
    }
  }

  return visible;
}

function renderSingleEntry(block: ToolCallBlock, width: number): string[] {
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
  } else if (state === "running" && block.hasPartialResult()) {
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
    if (elapsedSeconds !== undefined) {
      parts.push(color(`${META_SEPARATOR}${elapsedSeconds}s`, tuiTheme.textMuted));
      parts.push(color(" (Ctrl+O · Esc)", tuiTheme.command));
    } else {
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
  const readCount = blocks.filter(
    (b) => b.toolName === "read" || b.toolName === "view_image",
  ).length;
  const searchCount = blocks.filter((b) => b.toolName === "glob" || b.toolName === "grep").length;
  const listCount = blocks.filter((b) => b.toolName === "list").length;
  const mcpReadCount = blocks.length - readCount - searchCount - listCount;

  let heading: string;
  if (readCount === blocks.length) {
    heading = `Read ${readCount} ${readCount === 1 ? "file" : "files"}`;
  } else if (searchCount === blocks.length) {
    heading = `Searched ${searchCount} ${searchCount === 1 ? "pattern" : "patterns"}`;
  } else if (listCount === blocks.length) {
    heading = `Listed ${listCount} ${listCount === 1 ? "directory" : "directories"}`;
  } else {
    const breakdown = [
      readCount > 0 ? `${readCount} ${readCount === 1 ? "read" : "reads"}` : undefined,
      searchCount > 0 ? `${searchCount} ${searchCount === 1 ? "search" : "searches"}` : undefined,
      listCount > 0 ? `${listCount} ${listCount === 1 ? "list" : "lists"}` : undefined,
      mcpReadCount > 0 ? `${mcpReadCount} MCP` : undefined,
    ].filter((part): part is string => part !== undefined);
    heading = `Explored · ${breakdown.join(", ")}`;
  }

  const samples = collectClusterSamples(blocks);
  const sampleText = samples ? color(` (${samples})`, tuiTheme.textMuted) : "";
  return truncateToWidth(`${bold(color(`◆ ${heading}`, tuiTheme.success))}${sampleText}`, width);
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
  const blocks = hiddenEntries.flatMap((entry) =>
    entry.kind === "cluster" ? entry.blocks : [entry.block],
  );
  const counts: Record<ToolCategory, number> = {
    read: 0,
    search: 0,
    edit: 0,
    command: 0,
    code: 0,
    other: 0,
  };
  let totalActions = 0;
  let failedCount = 0;

  for (const block of blocks) {
    if (block.state === "failed") {
      failedCount += 1;
    }
    if (
      block.toolName === "run_code" &&
      isRunCodeResult(block.resultSnapshot) &&
      block.resultSnapshot.calls.length > 0
    ) {
      for (const call of block.resultSnapshot.calls) {
        counts[classifyTool(call.name)] += 1;
        totalActions += 1;
      }
      continue;
    }
    counts[classifyTool(block.toolName)] += 1;
    totalActions += 1;
  }

  const breakdown = [
    counts.read > 0 ? `${counts.read} ${counts.read === 1 ? "read" : "reads"}` : undefined,
    counts.search > 0
      ? `${counts.search} ${counts.search === 1 ? "search" : "searches"}`
      : undefined,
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
