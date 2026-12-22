import path from "node:path";
import {
  DEFAULT_GLOB_LIMIT,
  DEFAULT_GREP_INCLUDE,
  DEFAULT_GREP_LIMIT,
  DEFAULT_LIST_LIMIT,
  DEFAULT_READ_LIMIT,
} from "@/tools";
import { formatByteSize } from "../../render";
import { tuiTheme } from "../../theme";
import {
  getArrayProperty,
  getBooleanProperty,
  getNumberProperty,
  getStringProperty,
} from "../properties";
import { formatMutedStat, formatNumber, pushSection, renderWrappedText } from "../text";
import type { ToolDetailSection, ToolPresentation } from "../types";

function basenameSample(cleanTarget: string): string {
  return path.basename(cleanTarget) || cleanTarget;
}

function formatPathTarget(toolName: string) {
  return (toolCall: { args: unknown }, result?: unknown): string =>
    getStringProperty(result, "path") ?? getStringProperty(toolCall.args, "path") ?? toolName;
}

function formatReadSummary(result: object): string {
  const filePath = getStringProperty(result, "path");
  const startLine = getNumberProperty(result, "startLine");
  const endLine = getNumberProperty(result, "endLine");
  const totalLines = getNumberProperty(result, "totalLines");
  const header =
    filePath && startLine !== undefined && endLine !== undefined && totalLines !== undefined
      ? `${filePath}:${startLine}-${endLine} of ${totalLines}`
      : filePath;

  return header ?? "";
}

function formatViewImageSummary(result: object, includeSize: boolean): string {
  const mimeType = getStringProperty(result, "mimeType");
  const width = getNumberProperty(result, "width");
  const height = getNumberProperty(result, "height");
  const byteSize = getNumberProperty(result, "byteSize");
  const format = mimeType?.startsWith("image/")
    ? mimeType.slice("image/".length).toUpperCase()
    : mimeType;
  const dimensions = width !== undefined && height !== undefined ? `${width}×${height}` : undefined;

  return [
    format,
    dimensions,
    includeSize && byteSize !== undefined ? formatByteSize(byteSize) : undefined,
  ]
    .filter((detail): detail is string => detail !== undefined)
    .join(" · ");
}

function formatListSummary(result: object): string {
  const dirPath = getStringProperty(result, "path");
  const totalEntries = getNumberProperty(result, "totalEntries");
  const entries = getArrayProperty(result, "entries")?.length;
  const truncated = getBooleanProperty(result, "truncated");

  if (!dirPath || totalEntries === undefined || entries === undefined) {
    return dirPath ?? "";
  }

  return `${dirPath}: ${entries} of ${totalEntries} entries${truncated ? " (truncated)" : ""}`;
}

function formatGlobSummary(result: object): string {
  const totalMatches = getNumberProperty(result, "totalMatches");
  const matches = getArrayProperty(result, "matches")?.length;
  const truncated = getBooleanProperty(result, "truncated");

  if (totalMatches === undefined || matches === undefined) {
    return "";
  }
  return `${matches} of ${totalMatches} matches${truncated ? " (truncated)" : ""}`;
}

function formatGrepSummary(result: object): string {
  const searchPath = getStringProperty(result, "path");
  const matches = getArrayProperty(result, "matches")?.length;
  const filesSearched = getNumberProperty(result, "filesSearched");
  const truncated = getBooleanProperty(result, "truncated");

  if (matches === undefined) {
    return searchPath ?? "";
  }

  const location = searchPath ? `${searchPath}: ` : "";
  const files = filesSearched === undefined ? "" : ` in ${filesSearched} files`;

  return `${location}${matches} matches${files}${truncated ? " (truncated)" : ""}`;
}

export const explorationPresentations: Readonly<Record<string, ToolPresentation>> = {
  read: {
    detailTitle: "Read",
    category: "read",
    explorationKind: "read",
    clusterSample: basenameSample,
    wording: ["read", "read file?", "Read", "reading"],
    target: formatPathTarget("read"),
    rowStat: (_toolCall, state, result) => {
      if (state !== "done") return undefined;
      const startLine = getNumberProperty(result, "startLine");
      const endLine = getNumberProperty(result, "endLine");
      const totalLines = getNumberProperty(result, "totalLines");
      if (startLine === undefined || endLine === undefined || totalLines === undefined) {
        return undefined;
      }
      if (startLine === 1 && endLine === totalLines) {
        return formatMutedStat(`${totalLines} ${totalLines === 1 ? "line" : "lines"}`);
      }
      return formatMutedStat(`${startLine}-${endLine}/${totalLines}`);
    },
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Path", getStringProperty(args, "path"));
      // Final execution semantics: offset defaults to 1 and an omitted limit
      // reads DEFAULT_READ_LIMIT lines — the runtime never reads "to the end
      // of the file", so the reachable range is always explicit.
      const offset = getNumberProperty(args, "offset") ?? 1;
      const limit = getNumberProperty(args, "limit") ?? DEFAULT_READ_LIMIT;
      pushSection(sections, "Lines", `${offset}-${offset + limit - 1}`);
      return sections;
    },
    formatFullOutput: (_toolCall, result, width) =>
      renderWrappedText(formatReadSummary(result), width, tuiTheme.textSecondary),
  },

  view_image: {
    detailTitle: "View image",
    category: "read",
    explorationKind: "read",
    clusterSample: basenameSample,
    wording: ["view", "view image?", "Viewed", "viewing"],
    target: formatPathTarget("view_image"),
    rowStat: (_toolCall, state, result) => {
      if (state !== "done" || !result || typeof result !== "object") return undefined;
      const summary = formatViewImageSummary(result, false);
      return summary ? formatMutedStat(summary) : undefined;
    },
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Path", getStringProperty(args, "path"));
      return sections;
    },
    formatFullOutput: (_toolCall, result, width) =>
      renderWrappedText(formatViewImageSummary(result, true), width, tuiTheme.textSecondary),
  },

  list: {
    detailTitle: "List",
    category: "read",
    explorationKind: "list",
    wording: ["list", "list directory?", "Listed", "listing"],
    target: formatPathTarget("list"),
    rowStat: (_toolCall, state, result) => {
      if (state !== "done") return undefined;
      const entries = getArrayProperty(result, "entries")?.length;
      const totalEntries = getNumberProperty(result, "totalEntries");
      if (entries === undefined) return undefined;
      const truncated = getBooleanProperty(result, "truncated") === true;
      if (totalEntries !== undefined && (truncated || entries < totalEntries)) {
        return formatMutedStat(`${entries}/${totalEntries} entries`);
      }
      return formatMutedStat(`${entries} ${entries === 1 ? "entry" : "entries"}`);
    },
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Path", getStringProperty(args, "path") ?? ".");
      // Final semantics: included unless the model explicitly excludes them.
      pushSection(
        sections,
        "Hidden entries",
        getBooleanProperty(args, "includeHidden") === false ? "excluded" : "included",
      );
      pushSection(
        sections,
        "Limit",
        formatNumber(getNumberProperty(args, "limit") ?? DEFAULT_LIST_LIMIT),
      );
      return sections;
    },
    formatFullOutput: (_toolCall, result, width) =>
      renderWrappedText(formatListSummary(result), width, tuiTheme.textSecondary),
  },

  glob: {
    detailTitle: "Glob",
    category: "search",
    explorationKind: "search",
    wording: ["match", "find paths?", "Matched", "matching"],
    target: (toolCall) => getStringProperty(toolCall.args, "pattern") ?? "glob",
    rowStat: (_toolCall, state, result) => {
      if (state !== "done") return undefined;
      const matches = getArrayProperty(result, "matches")?.length;
      const totalMatches = getNumberProperty(result, "totalMatches");
      if (matches === undefined) return undefined;
      const truncated = getBooleanProperty(result, "truncated") === true;
      if (totalMatches !== undefined && (truncated || matches < totalMatches)) {
        return formatMutedStat(`${matches}/${totalMatches} matches`);
      }
      return formatMutedStat(`${matches} ${matches === 1 ? "match" : "matches"}`);
    },
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Pattern", getStringProperty(args, "pattern"));
      pushSection(sections, "Directory", getStringProperty(args, "cwd") ?? ".");
      pushSection(sections, "Type", getStringProperty(args, "type") ?? "file");
      pushSection(sections, "Max depth", formatNumber(getNumberProperty(args, "maxDepth")));
      pushSection(
        sections,
        "Hidden entries",
        getBooleanProperty(args, "includeHidden") === true ? "included" : "excluded",
      );
      pushSection(
        sections,
        "Limit",
        formatNumber(getNumberProperty(args, "limit") ?? DEFAULT_GLOB_LIMIT),
      );
      return sections;
    },
    formatFullOutput: (_toolCall, result, width) =>
      renderWrappedText(formatGlobSummary(result), width, tuiTheme.textSecondary),
  },

  grep: {
    detailTitle: "Grep",
    category: "search",
    explorationKind: "search",
    wording: ["search", "search files?", "Searched", "searching"],
    target: (toolCall) => getStringProperty(toolCall.args, "pattern") ?? "grep",
    rowStat: (_toolCall, state, result) => {
      if (state !== "done") return undefined;
      const matches = getArrayProperty(result, "matches")?.length;
      if (matches === undefined) return undefined;
      const filesSearched = getNumberProperty(result, "filesSearched");
      const truncated = getBooleanProperty(result, "truncated") === true;
      const matchText = `${matches}${truncated ? "+" : ""} ${matches === 1 && !truncated ? "match" : "matches"}`;
      if (matches > 0 && filesSearched !== undefined) {
        return formatMutedStat(
          `${matchText}, ${filesSearched} ${filesSearched === 1 ? "file" : "files"}`,
        );
      }
      return formatMutedStat(matchText);
    },
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Pattern", getStringProperty(args, "pattern"));
      pushSection(sections, "Path", getStringProperty(args, "path") ?? ".");
      pushSection(sections, "Include", getStringProperty(args, "include") ?? DEFAULT_GREP_INCLUDE);
      pushSection(
        sections,
        "Match",
        getBooleanProperty(args, "literal") === true ? "literal text" : "regular expression",
      );
      pushSection(
        sections,
        "Case",
        getBooleanProperty(args, "caseSensitive") === false ? "insensitive" : "sensitive",
      );
      pushSection(
        sections,
        "Hidden entries",
        getBooleanProperty(args, "includeHidden") === true ? "included" : "excluded",
      );
      pushSection(
        sections,
        "Limit",
        formatNumber(getNumberProperty(args, "limit") ?? DEFAULT_GREP_LIMIT),
      );
      pushSection(sections, "Context", formatNumber(getNumberProperty(args, "context") ?? 0));
      return sections;
    },
    formatFullOutput: (_toolCall, result, width) =>
      renderWrappedText(formatGrepSummary(result), width, tuiTheme.textSecondary),
  },
};
