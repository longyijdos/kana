import type { CodemodeResult } from "@earendil-works/pi-codemode";
import { tuiTheme } from "../../theme";
import { renderCompactText } from "../compact";
import { getBooleanProperty, getStringProperty } from "../properties";
import { formatMutedStat, pushSection } from "../text";
import type { ToolDetailSection, ToolPresentation } from "../types";

const MAX_CALL_SUMMARY_NAMES = 3;

function isRunCodeResult(result: unknown): result is CodemodeResult {
  return getBooleanProperty(result, "ok") !== undefined;
}

function textOutput(result: CodemodeResult): string {
  return result.output
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

function buildRunCodeResultSections(result: CodemodeResult): ToolDetailSection[] {
  const sections: ToolDetailSection[] = [];
  const output = textOutput(result);
  if (output) sections.push({ label: "Output", content: output });
  if (result.ok) {
    if (result.value !== undefined) {
      sections.push({ label: "Return value", content: JSON.stringify(result.value, null, 2) });
    }
  } else {
    sections.push({ label: "Error", content: result.error.stack ?? result.error.message });
  }
  if (result.calls.length > 0) {
    sections.push({
      label: "Tool calls",
      content: result.calls
        .map((call) => `${call.name} · ${call.status} · ${Math.round(call.durationMs)} ms`)
        .join("\n"),
    });
  }
  return sections;
}

function summarizeRunCodeCalls(result: CodemodeResult): string | undefined {
  if (result.calls.length === 0) {
    return undefined;
  }

  const counts = new Map<string, number>();
  for (const call of result.calls) {
    counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  }

  const entries = [...counts.entries()];
  const visible = entries
    .slice(0, MAX_CALL_SUMMARY_NAMES)
    .map(([name, count]) => (count === 1 ? name : `${name} ×${count}`));
  const overflow = entries.length - visible.length;
  const text = overflow > 0 ? `${visible.join(", ")}, +${overflow}` : visible.join(", ");
  return formatMutedStat(text);
}

export const runCodePresentations: Readonly<Record<string, ToolPresentation>> = {
  run_code: {
    detailTitle: "Run code",
    category: "code",
    wording: ["run code", "run code?", "Ran code", "running code"],
    collapsedCallNames: (result) =>
      isRunCodeResult(result) && result.calls.length > 0
        ? result.calls.map((call) => call.name)
        : undefined,
    formatTitle: (_toolCall, state, result) => {
      if (state === "done" && isRunCodeResult(result)) {
        const count = result.calls.length;
        return { activity: `Ran code · ${count} ${count === 1 ? "call" : "calls"}` };
      }
      return undefined;
    },
    rowStat: (_toolCall, state, result) =>
      state === "done" && isRunCodeResult(result) ? summarizeRunCodeCalls(result) : undefined,
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Code", getStringProperty(args, "code"), { preserveEmpty: true });
      return sections;
    },
    inspectorSections: (result) =>
      isRunCodeResult(result) ? buildRunCodeResultSections(result) : undefined,
    formatFailure: (result, width, maxLines) => {
      if (isRunCodeResult(result) && !result.ok) {
        return renderCompactText(result.error.message, width, tuiTheme.error, "head", maxLines);
      }
      return undefined;
    },
  },
};
