import { DEFAULT_TIMEOUT_MS } from "@/tools";
import { color } from "../../render";
import { tuiTheme } from "../../theme";
import { renderCompactText } from "../compact";
import { getBooleanProperty, getNumberProperty, getStringProperty } from "../properties";
import {
  backgroundMarker,
  formatMutedStat,
  formatNumber,
  pushSection,
  renderWrappedText,
} from "../text";
import type { ToolDetailSection, ToolPresentation } from "../types";

export function formatShellOutput(result: object): string {
  const stdout = getStringProperty(result, "stdout");
  const stderr = getStringProperty(result, "stderr");
  const backgroundJobId = getStringProperty(result, "backgroundJobId");
  const output = joinOutputStreams(stdout, stderr).trimEnd();
  if (!backgroundJobId) {
    return output;
  }
  const notice = `Moved to background Job ${backgroundJobId}.`;
  return output ? `${output}\n${notice}` : notice;
}

export function formatShellDoneStat(result: unknown): string | undefined {
  const backgroundJobId = getStringProperty(result, "backgroundJobId");
  if (backgroundJobId) {
    return formatMutedStat(`bg ${backgroundJobId}`);
  }
  const exitCode = getNumberProperty(result, "exitCode");
  if (exitCode !== undefined && exitCode !== 0) {
    return color(`(exit ${exitCode})`, tuiTheme.warning);
  }
  return undefined;
}

function joinOutputStreams(stdout: string | undefined, stderr: string | undefined): string {
  if (!stdout) {
    return stderr ?? "";
  }
  if (!stderr) {
    return stdout;
  }
  return `${stdout}${stdout.endsWith("\n") ? "" : "\n"}${stderr}`;
}

export const shellPresentations: Readonly<Record<string, ToolPresentation>> = {
  shell: {
    detailTitle: "Shell",
    category: "command",
    wording: ["run", "run shell?", "Ran", "running"],
    target: (toolCall) => getStringProperty(toolCall.args, "command") ?? "shell",
    rowStat: (_toolCall, state, result) =>
      state === "done" ? formatShellDoneStat(result) : undefined,
    detailSections: (args, { result }) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Command", getStringProperty(args, "command"));
      pushSection(sections, "Working directory", getStringProperty(args, "cwd") ?? ".");
      pushSection(
        sections,
        "Timeout",
        formatNumber(getNumberProperty(args, "timeoutMs") ?? DEFAULT_TIMEOUT_MS, " ms"),
      );
      pushSection(sections, "Background Job ID", getStringProperty(result, "backgroundJobId"));
      return sections;
    },
    formatFullOutput: (_toolCall, result, width) =>
      renderWrappedText(formatShellOutput(result), width, tuiTheme.textSecondary),
    formatFailure: (result, width, maxLines) => {
      if (getStringProperty(result, "error") !== undefined) {
        return undefined;
      }
      const output = formatShellOutput(result);
      return output
        ? renderCompactText(output, width, tuiTheme.textSecondary, "tail", maxLines)
        : undefined;
    },
  },

  job_start: {
    detailTitle: "Background Job",
    category: "command",
    wording: [
      `run ${backgroundMarker}`,
      `start background job? ${backgroundMarker}`,
      `Ran ${backgroundMarker}`,
      `running ${backgroundMarker}`,
    ],
    target: (toolCall) => getStringProperty(toolCall.args, "command") ?? "job_start",
    rowStat: (_toolCall, state, result) => {
      if (state !== "done") return undefined;
      const jobId = getStringProperty(result, "jobId");
      return jobId ? formatMutedStat(jobId) : undefined;
    },
    detailSections: (args, { result }) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Command", getStringProperty(args, "command"));
      pushSection(sections, "Working directory", getStringProperty(args, "cwd") ?? ".");
      const timeoutMs = getNumberProperty(args, "timeoutMs");
      pushSection(
        sections,
        "Timeout",
        timeoutMs === undefined ? "None" : formatNumber(timeoutMs, " ms"),
      );
      pushSection(sections, "Job ID", getStringProperty(result, "jobId"));
      pushSection(sections, "Launch status", getStringProperty(result, "status"));
      return sections;
    },
  },

  job_list: {
    detailTitle: "Background Jobs",
    category: "command",
    wording: [
      "list background jobs",
      "list background jobs?",
      "Listed background jobs",
      "listing background jobs",
    ],
    rowStat: (_toolCall, state, result) => {
      if (state !== "done" || !Array.isArray(result)) return undefined;
      return formatMutedStat(`${result.length} ${result.length === 1 ? "job" : "jobs"}`);
    },
    detailSections: () => [],
  },

  job_output: {
    detailTitle: "Job output",
    category: "command",
    wording: ["read job", "read background job output?", "Read job", "reading job"],
    target: (toolCall) => getStringProperty(toolCall.args, "jobId"),
    rowStat: (_toolCall, state, result) => {
      if (state !== "done") return undefined;
      const status = getStringProperty(result, "status");
      if (!status) return undefined;
      const exitCode = getNumberProperty(result, "exitCode");
      if (status === "exited" && exitCode !== undefined) {
        return exitCode === 0
          ? formatMutedStat("exited 0")
          : color(`(exited ${exitCode})`, tuiTheme.warning);
      }
      if (status === "running" && getBooleanProperty(result, "waitTimedOut") === true) {
        return formatMutedStat("running, timed out");
      }
      return formatMutedStat(status);
    },
    formatFailure: (result, width, maxLines) => {
      if (getStringProperty(result, "error") !== undefined) return undefined;
      if (getStringProperty(result, "status") === "unknown") {
        return renderCompactText("Job not found.", width, tuiTheme.error, "head", maxLines);
      }
      return undefined;
    },
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Job ID", getStringProperty(args, "jobId"));
      pushSection(sections, "Wait", formatNumber(getNumberProperty(args, "waitMs"), " ms"));
      return sections;
    },
  },

  job_kill: {
    detailTitle: "Stop job",
    category: "command",
    wording: ["stop job", "stop background job?", "Stopped job", "stopping job"],
    target: (toolCall) => getStringProperty(toolCall.args, "jobId"),
    formatFailure: (result, width, maxLines) => {
      if (getStringProperty(result, "error") !== undefined) return undefined;
      if (getStringProperty(result, "status") === "unknown") {
        return renderCompactText("Job not found.", width, tuiTheme.error, "head", maxLines);
      }
      return undefined;
    },
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Job ID", getStringProperty(args, "jobId"));
      pushSection(sections, "Reason", getStringProperty(args, "reason"));
      return sections;
    },
  },
};
