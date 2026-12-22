import type { ToolCallContent } from "@/core";
import { bold, color, splitLines, wrapPlainText } from "../render";
import { tuiTheme } from "../theme";
import { buildToolInspectorContext, formatFullToolDetail } from "./detail";
import { formatFullToolOutput } from "./format";
import { getToolPresentation, getToolResultHeading } from "./registry";
import { sanitizeToolOutput } from "./text";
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
  const presentation = getToolPresentation(toolCall.name);
  const includeMaterial = presentation?.includeMaterialInInspector
    ? presentation.includeMaterialInInspector(toolCall, result, state)
    : state !== "done";
  const sections = buildToolInspectorContext(toolCall, includeMaterial, result);
  const lines: string[] = [];

  if (sections.length > 0) {
    lines.push(...renderContextSections(formatFullToolDetail({ title: "", sections }), width));
  }

  if (state !== "done") {
    if (lines.length > 0) {
      lines.push("");
    }
    lines.push(bold(color("Status", tuiTheme.heading)));
    lines.push(`${CONTENT_INDENT}${color(TOOL_STATUS_LABELS[state], tuiTheme.textSecondary)}`);
  }

  if (presentation?.inspectorSections) {
    const resultSections = presentation.inspectorSections(sanitizeToolOutput(result));
    if (resultSections) {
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
  const output = formatFullToolOutput(toolCall, result, isError, width);

  if (output.length > 0) {
    if (lines.length > 0) {
      lines.push("");
    }
    lines.push(bold(color(getToolResultHeading(toolCall.name), tuiTheme.heading)));
    lines.push(...output);
  }

  return lines;
}

// Indented detail rows soft-wrap to the content width; continuation rows
// keep the section indent so a long command/path stays fully recoverable
// instead of being truncated by the viewer.
function renderContextSections(context: string, width: number): string[] {
  const lines: string[] = [];

  for (const row of splitLines(context)) {
    if (!row.startsWith(CONTENT_INDENT)) {
      lines.push(row === "" ? "" : bold(color(row, tuiTheme.heading)));
      continue;
    }

    const content = row.slice(CONTENT_INDENT.length);

    for (const wrapped of wrapPlainText(content, Math.max(1, width - CONTENT_INDENT.length))) {
      lines.push(
        wrapped === "" ? "" : `${CONTENT_INDENT}${color(wrapped, tuiTheme.textSecondary)}`,
      );
    }
  }

  return lines;
}
