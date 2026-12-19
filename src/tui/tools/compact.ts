import { type Color, color, splitLines, tailLines, truncateToWidth } from "../render";

const DEFAULT_PREVIEW_LINE_LIMIT = 8;

/**
 * Truncates each of at most `maxLines` source rows and marks omitted rows.
 */
export function renderCompactText(
  text: string,
  width: number,
  textColor: Color,
  keep: "head" | "tail" = "head",
  maxLines: number = DEFAULT_PREVIEW_LINE_LIMIT,
): string[] {
  if (!text) {
    return [];
  }

  const trimmed = text.trimEnd();
  const source = keep === "tail" ? tailLines(trimmed, maxLines) : headLines(trimmed, maxLines);

  return splitLines(source).map((line) => color(truncateToWidth(line, width), textColor));
}

function headLines(value: string, limit: number): string {
  const lines = splitLines(value);
  const visible = lines.slice(0, limit);
  const hidden = lines.length - visible.length;

  return hidden > 0 ? `${visible.join("\n")}\n… ${hidden} more lines` : visible.join("\n");
}
