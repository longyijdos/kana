import type { ToolCallContent } from "@/core";
import {
  type Color,
  color,
  renderHighlightedLine,
  splitLines,
  wrapHighlightedLine,
} from "../../render";
import { tuiTheme } from "../../theme";
import { highlightCodeSync, inferCodeLanguage } from "../../utils/syntax-highlighter";
import { getArrayProperty, getNumberProperty, getStringProperty } from "../properties";

export function formatEditOutput(
  toolCall: ToolCallContent,
  result: object,
  width: number,
): string[] {
  const path = getStringProperty(result, "path");
  const replacements = getNumberProperty(result, "replacements");
  const diffGroups = buildDiffGroups(parseEdits(toolCall.args));
  const lines: string[] = [];

  if (replacements !== undefined) {
    lines.push(
      color(`${replacements} replacement${replacements === 1 ? "" : "s"}`, tuiTheme.textMuted),
    );
  }

  for (const group of diffGroups) {
    lines.push(...renderDiffLines(group.lines, group.marker, group.lineBackground, path, width));
  }

  return lines;
}

export function summarizeEditLineChanges(
  args: unknown,
): { readonly added: number; readonly removed: number } | undefined {
  const edits = parseEdits(args);
  if (edits.length === 0) {
    return undefined;
  }

  let added = 0;
  let removed = 0;
  for (const edit of edits) {
    removed += edit.oldText.length === 0 ? 0 : diffSourceLines(edit.oldText).length;
    added += edit.newText.length === 0 ? 0 : diffSourceLines(edit.newText).length;
  }
  return { added, removed };
}

function parseEdits(args: unknown): Array<{ oldText: string; newText: string }> {
  const edits = getArrayProperty(args, "edits") ?? [];

  return edits.flatMap((edit) => {
    const oldText = getStringProperty(edit, "oldText");
    const newText = getStringProperty(edit, "newText");

    return oldText === undefined || newText === undefined ? [] : [{ oldText, newText }];
  });
}

type DiffGroup = {
  lines: string[];
  marker: "-" | "+";
  lineBackground: Color;
};

function buildDiffGroups(edits: Array<{ oldText: string; newText: string }>): DiffGroup[] {
  return edits.flatMap((edit) => [
    {
      lines: diffSourceLines(edit.oldText),
      marker: "-" as const,
      lineBackground: tuiTheme.diffDeleteBg,
    },
    {
      lines: diffSourceLines(edit.newText),
      marker: "+" as const,
      lineBackground: tuiTheme.diffInsertBg,
    },
  ]);
}

function diffSourceLines(value: string): string[] {
  const lines = splitLines(value.trimEnd());

  if (lines.at(-1) === "") {
    lines.pop();
  }

  return lines.length ? lines : [""];
}

function renderDiffLines(
  sourceLines: string[],
  marker: DiffGroup["marker"],
  lineBackground: DiffGroup["lineBackground"],
  path: string | undefined,
  width: number,
): string[] {
  const source = sourceLines.join("\n");
  const highlighted = highlightCodeSync(source, inferCodeLanguage(path));
  const rendered: string[] = [];

  for (const tokens of highlighted ?? sourceLines.map((text) => [{ text }])) {
    for (const wrapped of wrapHighlightedLine(tokens, Math.max(1, width - 2))) {
      rendered.push(
        renderHighlightedLine(wrapped, {
          prefix: `${marker} `,
          background: lineBackground,
          clearToEnd: true,
        }),
      );
    }
  }

  return rendered;
}
