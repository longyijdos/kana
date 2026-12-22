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
import {
  getArrayProperty,
  getBooleanProperty,
  getNumberProperty,
  getStringProperty,
} from "../properties";
import { formatMutedStat, pushSection, withOverwriteMarker } from "../text";
import type { ToolDetailSection, ToolPresentation } from "../types";

export const editPresentations: Readonly<Record<string, ToolPresentation>> = {
  write: {
    detailTitle: "Write",
    category: "edit",
    wording: (args, requesterName) => ({
      action: withOverwriteMarker("create", args),
      approvalTitle: withOverwriteMarker(`Allow ${requesterName} to create file?`, args),
      doneTitle: withOverwriteMarker("Created", args),
      runningActivity: withOverwriteMarker("creating", args),
    }),
    target: (toolCall, result) =>
      getStringProperty(result, "path") ?? getStringProperty(toolCall.args, "path") ?? "write",
    rowStat: (toolCall, state) => {
      if (state !== "done") return undefined;
      const content = getStringProperty(toolCall.args, "content");
      if (content === undefined) return undefined;
      const lineCount = content.length === 0 ? 0 : splitLines(content.trimEnd()).length;
      return formatMutedStat(`+${lineCount} ${lineCount === 1 ? "line" : "lines"}`);
    },
    detailSections: (args, { includeMaterial }) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Path", getStringProperty(args, "path"));
      if (includeMaterial) {
        pushSection(sections, "Content", getStringProperty(args, "content"), {
          preserveEmpty: true,
        });
      }
      if (getBooleanProperty(args, "overwrite") === true) {
        pushSection(sections, "Overwrite", "replaces the existing file");
      }
      return sections;
    },
    includeMaterialInInspector: (_toolCall, result, state) =>
      // A done write re-renders content from args unless result is missing/non-object.
      state !== "done" || result === null || typeof result !== "object",
    formatFullOutput: formatWriteOutput,
  },

  edit: {
    detailTitle: "Edit",
    category: "edit",
    wording: ["edit", "edit file?", "Edited", "editing"],
    target: (toolCall, result) =>
      getStringProperty(result, "path") ?? getStringProperty(toolCall.args, "path") ?? "edit",
    rowStat: (toolCall, state) => {
      if (state !== "done") return undefined;
      const diff = summarizeEditLineChanges(toolCall.args);
      if (!diff) return undefined;
      return (
        color("(", tuiTheme.textMuted) +
        color(`+${diff.added}`, tuiTheme.success) +
        " " +
        color(`-${diff.removed}`, tuiTheme.error) +
        color(")", tuiTheme.textMuted)
      );
    },
    detailSections: (args, { includeMaterial }) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Path", getStringProperty(args, "path"));
      if (includeMaterial) {
        for (const [index, edit] of (getArrayProperty(args, "edits") ?? []).entries()) {
          pushSection(sections, `edits[${index}] · Replace`, getStringProperty(edit, "oldText"), {
            preserveEmpty: true,
          });
          pushSection(sections, `edits[${index}] · With`, getStringProperty(edit, "newText"), {
            preserveEmpty: true,
          });
        }
      }
      return sections;
    },
    includeMaterialInInspector: (toolCall, _result, state) =>
      state !== "done" || getArrayProperty(toolCall.args, "edits") === undefined,
    formatFullOutput: formatEditOutput,
  },
};

function formatWriteOutput(toolCall: ToolCallContent, result: object, width: number): string[] {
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

function formatEditOutput(toolCall: ToolCallContent, result: object, width: number): string[] {
  const filePath = getStringProperty(result, "path");
  const replacements = getNumberProperty(result, "replacements");
  const diffGroups = buildDiffGroups(parseEdits(toolCall.args));
  const lines: string[] = [];

  if (replacements !== undefined) {
    lines.push(
      color(`${replacements} replacement${replacements === 1 ? "" : "s"}`, tuiTheme.textMuted),
    );
  }

  for (const group of diffGroups) {
    lines.push(
      ...renderDiffLines(group.lines, group.marker, group.lineBackground, filePath, width),
    );
  }

  return lines;
}

function summarizeEditLineChanges(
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
  filePath: string | undefined,
  width: number,
): string[] {
  const source = sourceLines.join("\n");
  const highlighted = highlightCodeSync(source, inferCodeLanguage(filePath));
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
