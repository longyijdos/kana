import { tuiTheme } from "../../theme";
import { renderCompactText } from "../compact";
import { getArrayProperty, getNumberProperty, getStringProperty } from "../properties";
import { buildWording, formatMutedStat } from "../text";
import type { ToolPresentation } from "../types";

function mcpToolName(args: unknown): string {
  return `${getStringProperty(args, "server") ?? "?"}/${getStringProperty(args, "tool") ?? "?"}`;
}

export function formatMcpFailure(
  result: object,
  width: number,
  maxLines: number,
): string[] | undefined {
  if (getStringProperty(result, "source") !== "mcp") {
    return undefined;
  }
  const content = getArrayProperty(result, "content");
  if (!content) {
    return undefined;
  }
  const text = content
    .map((item) =>
      getStringProperty(item, "type") === "text" ? getStringProperty(item, "text") : undefined,
    )
    .filter((entry): entry is string => Boolean(entry))
    .join("\n");
  return text ? renderCompactText(text, width, tuiTheme.error, "head", maxLines) : undefined;
}

export const mcpPresentations: Readonly<Record<string, ToolPresentation>> = {
  mcp_call: {
    resultHeading: "Result",
    wording: (args, requesterName) => {
      const name = mcpToolName(args);
      return buildWording(
        [`call MCP ${name}`, "use MCP tool?", `Called MCP ${name}`, `calling MCP ${name}`],
        requesterName,
      );
    },
    formatFailure: formatMcpFailure,
  },

  mcp_get_tool: {
    resultHeading: "Result",
    category: "search",
    explorationKind: "mcp",
    wording: (args, requesterName) => {
      const name = mcpToolName(args);
      return buildWording(
        [
          `describe MCP ${name}`,
          "read MCP tool details?",
          `Described MCP ${name}`,
          `describing MCP ${name}`,
        ],
        requesterName,
      );
    },
  },

  mcp_list_tools: {
    resultHeading: "Result",
    category: "search",
    explorationKind: "mcp",
    wording: (args, requesterName) => {
      const name = getStringProperty(args, "name") ?? "?";
      return buildWording(
        [
          `list MCP tools for ${name}`,
          "read MCP catalog?",
          `Listed MCP tools for ${name}`,
          `listing MCP tools for ${name}`,
        ],
        requesterName,
      );
    },
    rowStat: (_toolCall, state, result) => {
      if (state !== "done") return undefined;
      const tools = getArrayProperty(result, "tools");
      if (!tools) return undefined;
      const hasMore = getNumberProperty(result, "nextOffset") !== undefined;
      const count = `${tools.length}${hasMore ? "+" : ""}`;
      return formatMutedStat(`${count} ${tools.length === 1 && !hasMore ? "tool" : "tools"}`);
    },
  },
};
