import { editPresentations } from "./presentations/edit";
import { explorationPresentations } from "./presentations/exploration";
import { formatMcpFailure, mcpPresentations } from "./presentations/mcp";
import { runCodePresentations } from "./presentations/run-code";
import { sessionPresentations } from "./presentations/session";
import { shellPresentations } from "./presentations/shell";
import { subagentPresentations } from "./presentations/subagents";
import { buildWording, sanitizeToolDetailLabel } from "./text";
import type { ToolCategory, ToolExplorationKind, ToolPresentation, ToolWording } from "./types";

const PRESENTATIONS = new Map<string, ToolPresentation>(
  Object.entries({
    ...explorationPresentations,
    ...editPresentations,
    ...shellPresentations,
    ...runCodePresentations,
    ...subagentPresentations,
    ...sessionPresentations,
    ...mcpPresentations,
  }),
);

export function getToolPresentation(toolName: string): ToolPresentation | undefined {
  return PRESENTATIONS.get(toolName);
}

export function resolveToolWording(
  toolName: string,
  args?: unknown,
  requesterName = "Kana",
): ToolWording {
  const presentation = PRESENTATIONS.get(toolName);
  if (presentation) {
    return typeof presentation.wording === "function"
      ? presentation.wording(args, requesterName)
      : buildWording(presentation.wording, requesterName);
  }

  // Custom/unknown tool names are model/MCP-provided; only the approval title
  // sanitizes the identity because it renders on a fixed row.
  return buildWording(
    [
      `use ${toolName}`,
      `use ${sanitizeToolDetailLabel(toolName)}?`,
      `Used ${toolName}`,
      `using ${toolName}`,
    ],
    requesterName,
  );
}

export function getToolDetailTitle(toolName: string): string {
  return PRESENTATIONS.get(toolName)?.detailTitle ?? sanitizeToolDetailLabel(toolName);
}

export function getToolResultHeading(toolName: string): "Output" | "Result" {
  const presentation = PRESENTATIONS.get(toolName);
  if (!presentation) {
    return "Result";
  }
  return presentation.resultHeading ?? (presentation.detailTitle ? "Output" : "Result");
}

export function getToolExplorationKind(toolName: string): ToolExplorationKind | undefined {
  return PRESENTATIONS.get(toolName)?.explorationKind;
}

function getToolCategory(toolName: string): ToolCategory {
  return PRESENTATIONS.get(toolName)?.category ?? "other";
}

export function resolveCollapsedToolCategories(
  toolName: string,
  result: unknown,
): readonly ToolCategory[] {
  const nestedNames = PRESENTATIONS.get(toolName)?.collapsedCallNames?.(result);
  if (nestedNames && nestedNames.length > 0) {
    return nestedNames.map((name) => getToolCategory(name));
  }
  return [getToolCategory(toolName)];
}

export function formatToolClusterSample(toolName: string, cleanTarget: string): string | undefined {
  return PRESENTATIONS.get(toolName)?.clusterSample?.(cleanTarget);
}

export function formatDefaultMcpFailure(
  result: object,
  width: number,
  maxLines: number,
): string[] | undefined {
  return formatMcpFailure(result, width, maxLines);
}
