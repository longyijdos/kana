import type { ToolCallContent } from "@/core";
import { bold, color, splitLines, wrapPlainText } from "../render";
import { tuiTheme } from "../theme";
import {
  buildToolInspectorContext,
  formatFullToolDetail,
  isBuiltInToolName,
  sanitizeToolOutput,
} from "./detail";
import { formatToolOutput } from "./format";
import { getArrayProperty } from "./properties";
import { buildRunCodeResultSections, isRunCodeResult } from "./renderers/run-code";
import type { ToolState } from "./types";

const CONTENT_INDENT = "  ";

const TOOL_STATUS_LABELS: Record<ToolState, string> = {
  running: "Running",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

// Context precedes non-terminal status and full output. Write/edit payloads stay in
// context only when rich output cannot show them, avoiding both loss and duplication.
export function formatToolInspector(
  toolCall: ToolCallContent,
  result: unknown,
  isError: boolean,
  state: ToolState,
  width: number,
): string[] {
  const sections = buildToolInspectorContext(
    toolCall,
    includeMaterial(toolCall, result, state),
    result,
  );
  const lines: string[] = [];

  if (sections.length > 0) {
    lines.push(...renderContextSections(formatFullToolDetail({ title: "", sections }), width));
  }

  if (state !== "done") {
    if (lines.length > 0) {
      lines.push("");
    }
    lines.push(bold(color("Status", tuiTheme.markdownHeading)));
    lines.push(`${CONTENT_INDENT}${color(TOOL_STATUS_LABELS[state], tuiTheme.toolOutput)}`);
  }

  if (toolCall.name === "run_code") {
    const sanitizedResult = sanitizeToolOutput(result);
    if (isRunCodeResult(sanitizedResult)) {
      const resultSections = buildRunCodeResultSections(sanitizedResult);
      if (resultSections.length > 0) {
        if (lines.length > 0) lines.push("");
        lines.push(
          ...renderContextSections(
            formatFullToolDetail({ title: "", sections: resultSections }),
            width,
          ),
        );
      }
      return lines;
    }
  }

  // Full output rows already soft-wrap to the viewer content width.
  const output = formatToolOutput(toolCall, result, isError, "full", width);

  if (output.length > 0) {
    if (lines.length > 0) {
      lines.push("");
    }
    lines.push(
      bold(color(isBuiltInToolName(toolCall.name) ? "Output" : "Result", tuiTheme.markdownHeading)),
    );
    lines.push(...output);
  }

  return lines;
}

// Write and edit output comes from arguments. Keep material in context only
// when those renderers cannot show it.
function includeMaterial(toolCall: ToolCallContent, result: unknown, state: ToolState): boolean {
  if (state !== "done") {
    return true;
  }

  if (toolCall.name === "edit") {
    return getArrayProperty(toolCall.args, "edits") === undefined;
  }

  // A done write always reaches the write renderer, which re-renders the
  // content from args; only a missing or non-object result falls through to
  // the generic plain-text output and would hide it.
  if (toolCall.name === "write" && (result === null || typeof result !== "object")) {
    return true;
  }

  return false;
}

// Indented detail rows soft-wrap to the content width; continuation rows
// keep the section indent so a long command/path stays fully recoverable
// instead of being truncated by the viewer.
function renderContextSections(context: string, width: number): string[] {
  const lines: string[] = [];

  for (const row of splitLines(context)) {
    if (!row.startsWith(CONTENT_INDENT)) {
      lines.push(row === "" ? "" : bold(color(row, tuiTheme.markdownHeading)));
      continue;
    }

    const content = row.slice(CONTENT_INDENT.length);

    for (const wrapped of wrapPlainText(content, Math.max(1, width - CONTENT_INDENT.length))) {
      lines.push(wrapped === "" ? "" : `${CONTENT_INDENT}${color(wrapped, tuiTheme.toolOutput)}`);
    }
  }

  return lines;
}
