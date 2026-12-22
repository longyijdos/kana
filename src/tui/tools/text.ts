import type { ToolResultArtifact } from "@/core";
import {
  color,
  formatByteSize,
  singleLine,
  stripTerminalControlSequences,
  truncateToWidth,
  wrapPlainText,
} from "../render";
import { tuiTheme } from "../theme";
import { getBooleanProperty } from "./properties";
import type { StaticWordingSpec, ToolDetailSection, ToolWording } from "./types";

const overwriteMarker = "[OVERWRITE]";
export const backgroundMarker = "[BACKGROUND]";

export function highlightOverwriteMarker(text: string): string {
  return text
    .replaceAll(overwriteMarker, color(overwriteMarker, tuiTheme.error))
    .replaceAll(backgroundMarker, color(backgroundMarker, tuiTheme.warning));
}

export function buildWording(spec: StaticWordingSpec, requesterName = "Kana"): ToolWording {
  return {
    action: spec[0],
    approvalTitle: `Allow ${requesterName} to ${spec[1]}`,
    doneTitle: spec[2],
    runningActivity: spec[3],
  };
}

export function withOverwriteMarker(text: string, args?: unknown): string {
  return getBooleanProperty(args, "overwrite") ? `${text} ${overwriteMarker}` : text;
}

export function formatStatusActivity(activity: string, suffix: string): string {
  const marker = [overwriteMarker, backgroundMarker].find((candidate) =>
    activity.endsWith(` ${candidate}`),
  );
  if (!marker) {
    return `${activity}${suffix}`;
  }

  return `${activity.slice(0, -marker.length - 1)}${suffix} ${marker}`;
}

export function sanitizeToolOutput(value: unknown): unknown {
  if (typeof value === "string") {
    return stripTerminalControlSequences(value);
  }

  if (Array.isArray(value)) {
    return value.map(sanitizeToolOutput);
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, sanitizeToolOutput(entry)]),
  );
}

// Provenance labels (server id, remote tool name) also collapse line breaks
// since they render on one row.
export function sanitizeToolDetailLabel(value: string): string {
  return stripTerminalControlSequences(value).replace(/[\r\n]+/g, " ");
}

// Strip terminal controls before collapsing whitespace so schema-owned targets cannot
// inject escapes. The transcript and picker share this untruncated representation.
export function sanitizeToolTargetText(target: string): string {
  return singleLine(target);
}

export function formatToolTargetLine(target: string, width: number): string {
  return truncateToWidth(sanitizeToolTargetText(target), Math.max(1, width));
}

export function pushSection(
  sections: ToolDetailSection[],
  label: string,
  content: string | undefined,
  options?: { preserveEmpty?: boolean },
): void {
  if (content === undefined) {
    return;
  }

  if (content === "") {
    // Preserve genuinely empty write/edit payloads so they are not mistaken for missing.
    // A blank value is unambiguous here and cannot collide with a sentinel string.
    if (options?.preserveEmpty) {
      sections.push({ label, content: "" });
    }
    return;
  }

  sections.push({ label, content: stripTerminalControlSequences(content) });
}

export function formatNumber(value: number | undefined, suffix = ""): string | undefined {
  return value === undefined ? undefined : `${value}${suffix}`;
}

// Pretty-prints sanitized args as JSON; undefined when there are no args.
export function formatSanitizedArguments(args: unknown): string | undefined {
  if (args === undefined) {
    return undefined;
  }

  try {
    const formatted = JSON.stringify(sanitizeToolOutput(args), null, 2);

    return formatted === undefined ? sanitizeToolDetailLabel(String(args)) : formatted;
  } catch {
    // A non-serializable value still must not leak control sequences.
    return sanitizeToolDetailLabel(String(args));
  }
}

export function renderWrappedText(
  text: string,
  width: number,
  textColor: Parameters<typeof color>[1],
): string[] {
  if (!text) {
    return [];
  }

  return wrapPlainText(text, width).map((line) => color(line, textColor));
}

export function stringifyToolResult(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export function formatMutedStat(text: string): string {
  return color(`(${text})`, tuiTheme.textMuted);
}

export function formatArtifactSummary(artifact: ToolResultArtifact): string {
  return `Original output unavailable · ${formatArtifactSize(artifact)}`;
}

export function formatFullArtifactOutput(artifact: ToolResultArtifact): string {
  return [
    "Original tool output is not available in session history.",
    `Saved artifact (${formatArtifactSize(artifact)}): ${artifact.locator}`,
  ].join("\n");
}

function formatArtifactSize(artifact: ToolResultArtifact): string {
  return artifact.byteLength < 1_024
    ? `${artifact.byteLength} bytes`
    : formatByteSize(artifact.byteLength);
}
