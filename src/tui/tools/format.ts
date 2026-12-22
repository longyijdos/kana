import { isToolResultArtifact, type ToolCallContent } from "@/core";
import { capitalize } from "../render";
import { tuiTheme } from "../theme";
import { renderCompactText } from "./compact";
import { buildFullToolDetail, formatFullToolDetail } from "./detail";
import { getStringProperty } from "./properties";
import { formatDefaultMcpFailure, getToolPresentation, resolveToolWording } from "./registry";
import {
  formatArtifactSummary,
  formatFullArtifactOutput,
  formatStatusActivity,
  renderWrappedText,
  sanitizeToolOutput,
  stringifyToolResult,
} from "./text";
import type { ToolApprovalSource, ToolApprovalText, ToolState, ToolTranscriptTitle } from "./types";

export function formatToolTranscriptTitle(
  toolCall: ToolCallContent,
  state: ToolState,
  result: unknown,
  elapsedSeconds?: number,
): ToolTranscriptTitle {
  const custom = getToolPresentation(toolCall.name)?.formatTitle?.(
    toolCall,
    state,
    result,
    elapsedSeconds,
  );
  if (custom) {
    return custom;
  }

  const target = resolveToolTarget(toolCall, result);
  const text = resolveToolWording(toolCall.name, toolCall.args);
  const runningActivity = capitalize(text.runningActivity);

  if (state === "running") {
    return {
      activity:
        elapsedSeconds === undefined
          ? runningActivity
          : formatStatusActivity(runningActivity, ` (${elapsedSeconds}s)`),
      hint: elapsedSeconds === undefined ? undefined : "Esc to abort",
      target,
    };
  }
  if (state === "failed") return { activity: `Failed to ${text.action}`, target };
  if (state === "cancelled") return { activity: `Cancelled ${text.runningActivity}`, target };
  return { activity: text.doneTitle, target };
}

export function formatToolRowStat(
  toolCall: ToolCallContent,
  state: ToolState,
  result: unknown,
): string | undefined {
  return getToolPresentation(toolCall.name)?.rowStat?.(toolCall, state, result);
}

export function formatToolApproval(
  toolCall: ToolCallContent,
  source?: ToolApprovalSource,
  requesterName = "Kana",
): ToolApprovalText {
  return {
    // The title stays approval-specific UI wording; the paged detail below
    // reuses the full-fidelity representation so approval never pre-summarizes
    // material data before it reaches the ChoicePrompt viewport.
    title:
      source?.kind === "mcp"
        ? `Allow ${requesterName} to use MCP tool?`
        : resolveToolWording(toolCall.name, toolCall.args, requesterName).approvalTitle,
    detail: formatFullToolDetail(buildFullToolDetail(toolCall, source)),
  };
}

/** Formats complete wrapped tool output for the Ctrl+O inspector view. */
export function formatFullToolOutput(
  toolCall: ToolCallContent,
  result: unknown,
  isError: boolean,
  width: number,
): string[] {
  const sanitizedResult = sanitizeToolOutput(result);

  if (isToolResultArtifact(sanitizedResult)) {
    return renderWrappedText(
      formatFullArtifactOutput(sanitizedResult),
      width,
      tuiTheme.textSecondary,
    );
  }

  if (!sanitizedResult || typeof sanitizedResult !== "object") {
    return renderWrappedText(
      sanitizedResult === undefined ? "" : String(sanitizedResult),
      width,
      tuiTheme.textSecondary,
    );
  }

  const error = getStringProperty(sanitizedResult, "error");
  if (isError && error !== undefined) {
    return renderWrappedText(error, width, tuiTheme.error);
  }

  const presentation = getToolPresentation(toolCall.name);
  if (presentation?.formatFullOutput) {
    return presentation.formatFullOutput(sanitizeToolCallOutput(toolCall), sanitizedResult, width);
  }

  return renderWrappedText(stringifyToolResult(sanitizedResult), width, tuiTheme.textSecondary);
}

/** Formats a bounded failure preview for failed grouped tool calls. */
export function formatToolFailure(
  toolCall: ToolCallContent,
  result: unknown,
  width: number,
  maxLines: number,
): string[] {
  if (maxLines <= 0) {
    return [];
  }

  const sanitizedResult = sanitizeToolOutput(result);

  if (isToolResultArtifact(sanitizedResult)) {
    return renderCompactText(
      formatArtifactSummary(sanitizedResult),
      width,
      tuiTheme.textSecondary,
      "head",
      maxLines,
    );
  }

  if (!sanitizedResult || typeof sanitizedResult !== "object") {
    return renderCompactText(
      sanitizedResult === undefined ? "" : String(sanitizedResult),
      width,
      tuiTheme.textSecondary,
      "head",
      maxLines,
    );
  }

  const customFailure = getToolPresentation(toolCall.name)?.formatFailure?.(
    sanitizedResult,
    width,
    maxLines,
  );
  if (customFailure !== undefined) {
    return customFailure;
  }

  const error = getStringProperty(sanitizedResult, "error");
  if (error !== undefined) {
    return renderCompactText(error, width, tuiTheme.error, "head", maxLines);
  }

  const mcpFailure = formatDefaultMcpFailure(sanitizedResult, width, maxLines);
  if (mcpFailure !== undefined) {
    return mcpFailure;
  }

  return renderCompactText(
    stringifyToolResult(sanitizedResult),
    width,
    tuiTheme.textSecondary,
    "head",
    maxLines,
  );
}

/** Extracts targets only for Kana-owned schemas; unknown tools remain name-only. */
export function resolveToolTarget(toolCall: ToolCallContent, result?: unknown): string | undefined {
  return getToolPresentation(toolCall.name)?.target?.(toolCall, result);
}

function sanitizeToolCallOutput(toolCall: ToolCallContent): ToolCallContent {
  return {
    ...toolCall,
    args: sanitizeToolOutput(toolCall.args),
  };
}
