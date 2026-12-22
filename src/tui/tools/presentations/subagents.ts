import { tuiTheme } from "../../theme";
import { renderCompactText } from "../compact";
import { getBooleanProperty, getNumberProperty, getStringProperty } from "../properties";
import { formatMutedStat, formatNumber, pushSection } from "../text";
import type { ToolDetailSection, ToolPresentation } from "../types";

function joinNonEmpty(parts: Array<string | undefined>): string | undefined {
  return parts.filter((part): part is string => Boolean(part)).join(" · ") || undefined;
}

export const subagentPresentations: Readonly<Record<string, ToolPresentation>> = {
  spawn_subagent: {
    detailTitle: "Spawn subagent",
    wording: ["spawn subagent", "spawn subagent?", "Spawned subagent", "spawning subagent"],
    target: (toolCall) =>
      joinNonEmpty([
        getStringProperty(toolCall.args, "profile"),
        getStringProperty(toolCall.args, "task"),
      ]),
    detailSections: (args, { result }) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Profile", getStringProperty(args, "profile"));
      pushSection(sections, "Task", getStringProperty(args, "task"));
      pushSection(sections, "Agent ID", getStringProperty(result, "agentId"));
      pushSection(sections, "Status", getStringProperty(result, "status"));
      return sections;
    },
  },

  wait_subagent: {
    detailTitle: "Check subagent",
    wording: ["check subagent", "check subagent?", "Checked subagent", "checking subagent"],
    target: (toolCall) => getStringProperty(toolCall.args, "agentId"),
    rowStat: (_toolCall, state, result) => {
      if (state !== "done") return undefined;
      const status = getStringProperty(result, "status");
      if (!status) return undefined;
      if (status === "running" && getBooleanProperty(result, "waitTimedOut") === true) {
        return formatMutedStat("running, timed out");
      }
      return formatMutedStat(status);
    },
    formatFailure: (result, width, maxLines) => {
      if (getStringProperty(result, "error") !== undefined) return undefined;
      if (getStringProperty(result, "status") === "unknown") {
        return renderCompactText("Subagent not found.", width, tuiTheme.error, "head", maxLines);
      }
      return undefined;
    },
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Agent ID", getStringProperty(args, "agentId"));
      pushSection(sections, "Timeout", formatNumber(getNumberProperty(args, "timeoutMs"), " ms"));
      return sections;
    },
  },

  continue_subagent: {
    detailTitle: "Continue subagent",
    wording: [
      "continue subagent",
      "continue subagent?",
      "Continued subagent",
      "continuing subagent",
    ],
    target: (toolCall) =>
      joinNonEmpty([
        getStringProperty(toolCall.args, "agentId"),
        getStringProperty(toolCall.args, "message"),
      ]),
    formatFailure: (result, width, maxLines) => {
      if (getStringProperty(result, "error") !== undefined) return undefined;
      if (getStringProperty(result, "status") === "unknown") {
        return renderCompactText("Subagent not found.", width, tuiTheme.error, "head", maxLines);
      }
      return undefined;
    },
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Agent ID", getStringProperty(args, "agentId"));
      pushSection(sections, "Message", getStringProperty(args, "message"));
      return sections;
    },
  },

  cancel_subagent: {
    detailTitle: "Stop subagent",
    wording: ["stop subagent", "stop subagent?", "Stopped subagent", "stopping subagent"],
    target: (toolCall) => getStringProperty(toolCall.args, "agentId"),
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Agent ID", getStringProperty(args, "agentId"));
      pushSection(sections, "Reason", getStringProperty(args, "reason"));
      return sections;
    },
  },

  delegate_user_task: {
    detailTitle: "Delegate task",
    wording: ["delegate task", "delegate a task?", "Delegated task", "delegating task"],
    target: (toolCall) => getStringProperty(toolCall.args, "task"),
    formatTitle: (toolCall, state, result) => {
      if (state === "done" && getStringProperty(result, "status") === "declined") {
        const target = getStringProperty(toolCall.args, "task");
        return { activity: target ? "Task declined ·" : "Task declined", target };
      }
      return undefined;
    },
    detailSections: (args, { result }) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Task", getStringProperty(args, "task"));
      pushSection(sections, "Task ID", getStringProperty(result, "taskId"));
      return sections;
    },
  },
};
