import type { ToolCallContent } from "@/core";
import { getToolDetailTitle, getToolPresentation } from "./registry";
import { formatSanitizedArguments, pushSection, sanitizeToolDetailLabel } from "./text";
import type { ToolApprovalSource, ToolDetail, ToolDetailSection } from "./types";

// The optional `source` carries MCP provenance that does not live in
// ToolCallContent today.
export function buildFullToolDetail(
  toolCall: ToolCallContent,
  source?: ToolApprovalSource,
): ToolDetail {
  if (source?.kind === "mcp") {
    return {
      title: mcpDetailTitle(source),
      sections: [
        { label: "Server", content: sanitizeToolDetailLabel(source.serverId) },
        { label: "Tool", content: sanitizeToolDetailLabel(source.remoteToolName) },
        {
          label: "Arguments",
          content:
            formatSanitizedArguments(
              toolCall.name === "mcp_call"
                ? (toolCall.args as { arguments: unknown }).arguments
                : (toolCall.args ?? {}),
            ) ?? "{}",
        },
      ],
    };
  }

  return {
    title: getToolDetailTitle(toolCall.name),
    sections: buildToolSections(toolCall, true),
  };
}

// Only the caller knows whether rich output recovered write/edit payloads, so it
// explicitly decides whether the inspector context must retain that material.
export function buildToolInspectorContext(
  toolCall: ToolCallContent,
  includeMaterial: boolean,
  result?: unknown,
): ToolDetailSection[] {
  return buildToolSections(toolCall, includeMaterial, result);
}

// Label row per section, content rows indented, blank row between sections.
export function formatFullToolDetail(detail: ToolDetail): string {
  return detail.sections.map(formatSection).join("\n\n");
}

function mcpDetailTitle(source: ToolApprovalSource): string {
  return `MCP ${sanitizeToolDetailLabel(source.serverId)} · ${sanitizeToolDetailLabel(source.remoteToolName)}`;
}

function buildToolSections(
  toolCall: ToolCallContent,
  includeMaterial: boolean,
  result?: unknown,
): ToolDetailSection[] {
  const presentation = getToolPresentation(toolCall.name);
  if (presentation?.detailSections) {
    return presentation.detailSections(toolCall.args, { includeMaterial, result });
  }

  // Unknown/custom/MCP tool names are model/MCP-provided; keep the complete
  // sanitized identity recoverable in the body because fixed approval or
  // inspector titles truncate to the viewport width.
  const sections: ToolDetailSection[] = [];
  pushSection(sections, "Tool", sanitizeToolDetailLabel(toolCall.name));
  pushSection(sections, "Arguments", formatSanitizedArguments(toolCall.args));
  return sections;
}

function formatSection(section: ToolDetailSection): string {
  const body = section.content
    .split("\n")
    .map((line) => (line === "" ? "" : `  ${line}`))
    .join("\n");

  return `${section.label}\n${body}`;
}
