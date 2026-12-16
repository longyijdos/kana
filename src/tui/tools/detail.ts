import type { ToolCallContent } from "@/core";
import {
  DEFAULT_GLOB_LIMIT,
  DEFAULT_GREP_INCLUDE,
  DEFAULT_GREP_LIMIT,
  DEFAULT_LIST_LIMIT,
  DEFAULT_READ_LIMIT,
  DEFAULT_TIMEOUT_MS,
} from "@/tools";
import { stripTerminalControlSequences } from "../render";
import {
  getArrayProperty,
  getBooleanProperty,
  getNumberProperty,
  getStringProperty,
} from "./properties";

export type ToolApprovalSource = {
  kind: "mcp";
  serverId: string;
  remoteToolName: string;
};

// Full-fidelity detail: content is never summarized or truncated here;
// wrapping/paging/truncation stay in the consuming component.
export type ToolDetailSection = {
  label: string;
  content: string;
};

export type ToolDetail = {
  title: string;
  sections: ToolDetailSection[];
};

// The optional `source` carries MCP provenance that does not live in
// ToolCallContent today.
export function buildFullToolDetail(
  toolCall: ToolCallContent,
  source?: ToolApprovalSource,
): ToolDetail {
  if (source?.kind === "mcp") {
    return {
      title: mcpDetailTitle(source),
      sections: [
        buildSection("Server", sanitizeToolDetailLabel(source.serverId)),
        buildSection("Tool", sanitizeToolDetailLabel(source.remoteToolName)),
        buildSection(
          "Arguments",
          formatSanitizedArguments(
            toolCall.name === "mcp_call"
              ? (toolCall.args as { arguments: unknown }).arguments
              : (toolCall.args ?? {}),
          ) ?? "{}",
        ),
      ],
    };
  }

  return {
    title: toolDetailTitle(toolCall.name),
    sections: buildToolSections(toolCall, true),
  };
}

// Only the caller knows whether rich output recovered write/edit payloads, so it
// explicitly decides whether the inspector context must retain that material.
export function buildToolInspectorContext(
  toolCall: ToolCallContent,
  includeMaterial: boolean,
  result?: unknown,
): ToolDetailSection[] {
  return buildToolSections(toolCall, includeMaterial, result);
}

// Label row per section, content rows indented, blank row between sections.
export function formatFullToolDetail(detail: ToolDetail): string {
  return detail.sections.map(formatSection).join("\n\n");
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

function toolDetailTitle(toolName: string): string {
  // Unknown/custom tool names are model/MCP-provided and must be sanitized
  // before they become a renderable title.
  return BUILT_IN_TOOL_TITLES.get(toolName) ?? sanitizeToolDetailLabel(toolName);
}

// Single source of truth for Kana-owned tool names: the inspector renders
// their raw result through "Output", while custom/unknown results are the
// generic payload under "Result".
export function isBuiltInToolName(toolName: string): boolean {
  return BUILT_IN_TOOL_TITLES.has(toolName);
}

const BUILT_IN_TOOL_TITLES = new Map<string, string>([
  ["shell", "Shell"],
  ["job_start", "Background Job"],
  ["job_list", "Background Jobs"],
  ["job_output", "Job output"],
  ["job_kill", "Stop job"],
  ["spawn_subagent", "Spawn subagent"],
  ["wait_subagent", "Check subagent"],
  ["continue_subagent", "Continue subagent"],
  ["cancel_subagent", "Stop subagent"],
  ["delegate_user_task", "Delegate task"],
  ["list", "List"],
  ["glob", "Glob"],
  ["grep", "Grep"],
  ["read", "Read"],
  ["write", "Write"],
  ["edit", "Edit"],
  ["view_image", "View image"],
  ["run_code", "Run code"],
  ["remember", "Remember"],
  ["schedule_wake", "Schedule wake"],
  ["list_wakes", "Scheduled wakes"],
  ["cancel_wake", "Cancel wake"],
  ["todo_write", "Todos"],
  ["update_goal", "Update goal"],
]);

function mcpDetailTitle(source: ToolApprovalSource): string {
  return `MCP ${sanitizeToolDetailLabel(source.serverId)} · ${sanitizeToolDetailLabel(source.remoteToolName)}`;
}

function buildToolSections(
  toolCall: ToolCallContent,
  includeMaterial: boolean,
  result?: unknown,
): ToolDetailSection[] {
  const args = toolCall.args;
  const sections: ToolDetailSection[] = [];

  switch (toolCall.name) {
    case "run_code": {
      pushSection(sections, "Code", getStringProperty(args, "code"), { preserveEmpty: true });
      break;
    }
    case "shell": {
      pushSection(sections, "Command", getStringProperty(args, "command"));
      pushSection(sections, "Working directory", getStringProperty(args, "cwd") ?? ".");
      pushSection(
        sections,
        "Timeout",
        formatNumber(getNumberProperty(args, "timeoutMs") ?? DEFAULT_TIMEOUT_MS, " ms"),
      );
      pushSection(sections, "Background Job ID", getStringProperty(result, "backgroundJobId"));
      break;
    }

    case "job_start": {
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
      break;
    }

    case "job_list":
    case "list_wakes":
      break;

    case "job_output": {
      pushSection(sections, "Job ID", getStringProperty(args, "jobId"));
      pushSection(sections, "Wait", formatNumber(getNumberProperty(args, "waitMs"), " ms"));
      break;
    }

    case "job_kill": {
      pushSection(sections, "Job ID", getStringProperty(args, "jobId"));
      pushSection(sections, "Reason", getStringProperty(args, "reason"));
      break;
    }

    case "spawn_subagent": {
      pushSection(sections, "Profile", getStringProperty(args, "profile"));
      pushSection(sections, "Task", getStringProperty(args, "task"));
      pushSection(sections, "Agent ID", getStringProperty(result, "agentId"));
      pushSection(sections, "Status", getStringProperty(result, "status"));
      break;
    }

    case "wait_subagent": {
      pushSection(sections, "Agent ID", getStringProperty(args, "agentId"));
      pushSection(sections, "Timeout", formatNumber(getNumberProperty(args, "timeoutMs"), " ms"));
      break;
    }

    case "continue_subagent": {
      pushSection(sections, "Agent ID", getStringProperty(args, "agentId"));
      pushSection(sections, "Message", getStringProperty(args, "message"));
      break;
    }

    case "cancel_subagent": {
      pushSection(sections, "Agent ID", getStringProperty(args, "agentId"));
      pushSection(sections, "Reason", getStringProperty(args, "reason"));
      break;
    }

    case "delegate_user_task": {
      pushSection(sections, "Task", getStringProperty(args, "task"));
      pushSection(sections, "Task ID", getStringProperty(result, "taskId"));
      break;
    }

    case "cancel_wake": {
      pushSection(sections, "Schedule ID", getStringProperty(args, "id"));
      break;
    }

    case "write": {
      pushSection(sections, "Path", getStringProperty(args, "path"));
      if (includeMaterial) {
        pushSection(sections, "Content", getStringProperty(args, "content"), {
          preserveEmpty: true,
        });
      }
      if (getBooleanProperty(args, "overwrite") === true) {
        pushSection(sections, "Overwrite", "replaces the existing file");
      }
      break;
    }

    case "edit": {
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
      break;
    }

    case "read": {
      pushSection(sections, "Path", getStringProperty(args, "path"));
      // Final execution semantics: offset defaults to 1 and an omitted limit
      // reads DEFAULT_READ_LIMIT lines — the runtime never reads "to the end
      // of the file", so the reachable range is always explicit.
      const offset = getNumberProperty(args, "offset") ?? 1;
      const limit = getNumberProperty(args, "limit") ?? DEFAULT_READ_LIMIT;

      pushSection(sections, "Lines", `${offset}-${offset + limit - 1}`);
      break;
    }

    case "view_image": {
      pushSection(sections, "Path", getStringProperty(args, "path"));
      break;
    }

    case "list": {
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
      break;
    }

    case "glob": {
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
      break;
    }

    case "grep": {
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
      break;
    }

    case "remember": {
      pushSection(sections, "Content", getStringProperty(args, "content"));
      // Final execution semantics: an omitted scope defaults to project, so
      // the effective scope is always shown (matching rememberParameters /
      // appendKanaMemory).
      pushSection(sections, "Scope", getStringProperty(args, "scope") ?? "project");
      pushSection(sections, "Title", getStringProperty(args, "title"));
      pushSection(sections, "Reason", getStringProperty(args, "reason"));
      break;
    }

    case "schedule_wake": {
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
      break;
    }

    case "update_goal": {
      pushSection(sections, "Status", getStringProperty(args, "status"));
      pushSection(sections, "Detail", getStringProperty(args, "detail"));
      break;
    }

    case "todo_write": {
      if (includeMaterial) {
        pushSection(sections, "Proposed items", formatSanitizedArguments(args));
      }
      break;
    }

    default: {
      // Unknown/custom tool names are model/MCP-provided; keep the complete
      // sanitized identity recoverable in the body because fixed approval or
      // inspector titles truncate to the viewport width.
      pushSection(sections, "Tool", sanitizeToolDetailLabel(toolCall.name));
      pushSection(sections, "Arguments", formatSanitizedArguments(args));
      break;
    }
  }

  return sections;
}

function pushSection(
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

function buildSection(label: string, content: string): ToolDetailSection {
  return { label, content };
}

function formatNumber(value: number | undefined, suffix = ""): string | undefined {
  return value === undefined ? undefined : `${value}${suffix}`;
}

// Pretty-prints sanitized args as JSON; undefined when there are no args.
function formatSanitizedArguments(args: unknown): string | undefined {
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

function formatSection(section: ToolDetailSection): string {
  const body = section.content
    .split("\n")
    .map((line) => (line === "" ? "" : `  ${line}`))
    .join("\n");

  return `${section.label}\n${body}`;
}
