import type { ToolCallContent } from "@/core";
import { color, renderHighlightedLine, splitLines, wrapHighlightedLine } from "../../render";
import { tuiTheme } from "../../theme";
import { highlightCodeSync, inferCodeLanguage } from "../../utils/syntax-highlighter";
import { getNumberProperty, getStringProperty } from "../properties";

export function formatWriteOutput(
  toolCall: ToolCallContent,
  result: object,
  width: number,
): string[] {
  const content = getStringProperty(toolCall.args, "content");
  const bytesWritten = getNumberProperty(result, "bytesWritten");
  const header =
    bytesWritten === undefined ? undefined : color(`${bytesWritten} bytes`, tuiTheme.textSecondary);

  if (!content) return header ? [header] : [];

  const source = content.trimEnd();
  const language = inferCodeLanguage(getStringProperty(toolCall.args, "path"));
  const highlighted = highlightCodeSync(source, language);
  const lines = header ? [header] : [];

  for (const tokens of highlighted ?? splitLines(source).map((text) => [{ text }])) {
    for (const wrapped of wrapHighlightedLine(tokens, Math.max(1, width - 2))) {
      lines.push(
        renderHighlightedLine(wrapped, {
          prefix: "+ ",
          background: tuiTheme.diffInsertBg,
          clearToEnd: true,
        }),
      );
    }
  }

  return lines;
}
