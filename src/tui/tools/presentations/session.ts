import { countKanaTodos, type KanaTodoItem } from "@/kana";
import { color, singleLine, visibleWidth, wrapPlainText } from "../../render";
import { tuiTheme } from "../../theme";
import {
  getArrayProperty,
  getBooleanProperty,
  getNumberProperty,
  getStringProperty,
} from "../properties";
import { buildWording, formatMutedStat, formatSanitizedArguments, pushSection } from "../text";
import type { ToolDetailSection, ToolPresentation } from "../types";

const STATUS_MARKERS: Record<KanaTodoItem["status"], string> = {
  pending: "○",
  in_progress: "◉",
  completed: "✓",
};

export function renderTodoState(items: readonly KanaTodoItem[], width: number): string[] {
  if (items.length === 0) {
    return [color("No todos.", tuiTheme.textSecondary)];
  }

  const lines = [
    ...wrapPlainText(formatTodoCounts(items), width).map((line) =>
      color(line, tuiTheme.textSecondary),
    ),
    "",
  ];
  for (const item of items) {
    const prefix = `${STATUS_MARKERS[item.status]} `;
    const content = singleLine(item.content);
    const wrapped = wrapPlainText(content, Math.max(1, width - visibleWidth(prefix)));
    lines.push(color(`${prefix}${wrapped[0] ?? ""}`, tuiTheme.textSecondary));
    for (const continuation of wrapped.slice(1)) {
      lines.push(color(`  ${continuation}`, tuiTheme.textSecondary));
    }
  }
  return lines;
}

function formatTodoCounts(items: readonly KanaTodoItem[]): string {
  const counts = countKanaTodos(items);
  return `${counts.in_progress} active · ${counts.pending} pending · ${counts.completed} completed`;
}

function formatTodoTarget(items: readonly KanaTodoItem[]): string | undefined {
  if (items.length === 0) {
    return undefined;
  }

  const active = items.find((item) => item.status === "in_progress");
  return [formatTodoCounts(items), active ? singleLine(active.content) : undefined]
    .filter((part): part is string => part !== undefined)
    .join(" · ");
}

function getTodoItems(
  value: unknown,
): Array<{ content: string; status: "pending" | "in_progress" | "completed" }> | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const items = (value as Record<string, unknown>).items;
  if (!Array.isArray(items)) {
    return undefined;
  }
  const parsed = items.filter(
    (item): item is { content: string; status: "pending" | "in_progress" | "completed" } =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as Record<string, unknown>).content === "string" &&
      ((item as Record<string, unknown>).status === "pending" ||
        (item as Record<string, unknown>).status === "in_progress" ||
        (item as Record<string, unknown>).status === "completed"),
  );
  return parsed.length === items.length ? parsed : undefined;
}

export const sessionPresentations: Readonly<Record<string, ToolPresentation>> = {
  todo_write: {
    detailTitle: "Todos",
    wording: ["update todos", "update todos?", "Updated todos", "updating todos"],
    target: (_toolCall, result) => formatTodoTarget(getTodoItems(result) ?? []),
    formatTitle: (_toolCall, state, result, elapsedSeconds) => {
      const items = getTodoItems(result);
      if (state === "running") {
        return {
          activity:
            elapsedSeconds === undefined ? "Updating todos" : `Updating todos (${elapsedSeconds}s)`,
          hint: elapsedSeconds === undefined ? undefined : "Esc to abort",
        };
      }
      if (state === "failed") {
        return { activity: "Failed to update todos" };
      }
      if (state === "cancelled") {
        return { activity: "Cancelled updating todos" };
      }
      if (items?.length === 0) {
        return { activity: "Cleared todos" };
      }
      return {
        activity: "Updated todos",
        target: items === undefined ? undefined : formatTodoTarget(items),
      };
    },
    detailSections: (args, { includeMaterial }) => {
      const sections: ToolDetailSection[] = [];
      if (includeMaterial) {
        pushSection(sections, "Proposed items", formatSanitizedArguments(args));
      }
      return sections;
    },
    includeMaterialInInspector: (_toolCall, _result, state) => state !== "done",
    formatFullOutput: (_toolCall, result, width) => {
      const items = getTodoItems(result);
      return items === undefined ? [] : renderTodoState(items, width);
    },
  },

  remember: {
    detailTitle: "Remember",
    wording: ["save memory", "save memory?", "Saved memory", "saving memory"],
    target: (toolCall, result) =>
      getStringProperty(result, "scope") ?? getStringProperty(toolCall.args, "scope") ?? "project",
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Content", getStringProperty(args, "content"));
      // Final execution semantics: an omitted scope defaults to project, so
      // the effective scope is always shown (matching rememberParameters /
      // appendKanaMemory).
      pushSection(sections, "Scope", getStringProperty(args, "scope") ?? "project");
      pushSection(sections, "Title", getStringProperty(args, "title"));
      pushSection(sections, "Reason", getStringProperty(args, "reason"));
      return sections;
    },
    formatFullOutput: () => [],
  },

  schedule_wake: {
    detailTitle: "Schedule wake",
    wording: ["schedule wake", "schedule a wake?", "Scheduled wake", "scheduling wake"],
    target: (toolCall) => {
      const afterMinutes = getNumberProperty(toolCall.args, "afterMinutes");
      const message = getStringProperty(toolCall.args, "message");
      if (afterMinutes === undefined) {
        return undefined;
      }
      const delay = `${getBooleanProperty(toolCall.args, "repeat") ? "every" : "in"} ${afterMinutes} ${afterMinutes === 1 ? "minute" : "minutes"}`;
      return message ? `${delay}\n${message}` : delay;
    },
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      const afterMinutes = getNumberProperty(args, "afterMinutes");
      if (afterMinutes !== undefined) {
        pushSection(
          sections,
          getBooleanProperty(args, "repeat") ? "Interval" : "Delay",
          `${afterMinutes} ${afterMinutes === 1 ? "minute" : "minutes"}`,
        );
      }
      pushSection(sections, "Message", getStringProperty(args, "message"));
      pushSection(sections, "Key", getStringProperty(args, "key"));
      return sections;
    },
    formatFullOutput: () => [],
  },

  list_wakes: {
    detailTitle: "Scheduled wakes",
    wording: [
      "list scheduled wakes",
      "list scheduled wakes?",
      "Listed scheduled wakes",
      "listing scheduled wakes",
    ],
    rowStat: (_toolCall, state, result) => {
      if (state !== "done") return undefined;
      const wakes = getArrayProperty(result, "wakes");
      if (!wakes) return undefined;
      return formatMutedStat(`${wakes.length} ${wakes.length === 1 ? "wake" : "wakes"}`);
    },
    detailSections: () => [],
  },

  cancel_wake: {
    detailTitle: "Cancel wake",
    wording: ["remove wake", "cancel scheduled wake?", "Removed wake", "removing wake"],
    target: (toolCall) => getStringProperty(toolCall.args, "id"),
    formatTitle: (toolCall, state, result) => {
      if (state === "done" && getBooleanProperty(result, "cancelled") === false) {
        const target = getStringProperty(toolCall.args, "id");
        return { activity: target ? "Wake not found ·" : "Wake not found", target };
      }
      return undefined;
    },
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Schedule ID", getStringProperty(args, "id"));
      return sections;
    },
  },

  update_goal: {
    detailTitle: "Update goal",
    wording: (args, requesterName) =>
      buildWording(
        [
          "update goal",
          "update the goal?",
          getStringProperty(args, "status") === "completed" ? "Completed goal" : "Blocked goal",
          "updating goal",
        ],
        requesterName,
      ),
    target: (toolCall) => getStringProperty(toolCall.args, "status"),
    detailSections: (args) => {
      const sections: ToolDetailSection[] = [];
      pushSection(sections, "Status", getStringProperty(args, "status"));
      pushSection(sections, "Detail", getStringProperty(args, "detail"));
      return sections;
    },
    formatFullOutput: () => [],
  },
};
