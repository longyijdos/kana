import { sanitizeToolDetailLabel } from "./detail";
import { getBooleanProperty, getStringProperty } from "./properties";

export const overwriteMarker = "[OVERWRITE]";
export const backgroundMarker = "[BACKGROUND]";

type ToolWording = {
  action: string;
  approvalTitle: string;
  doneTitle: string;
  runningActivity: string;
};

type StaticWordingSpec = readonly [
  action: string,
  approvalPhrase: string,
  doneTitle: string,
  runningActivity: string,
];

const STATIC_TOOL_WORDING: Readonly<Record<string, StaticWordingSpec>> = {
  run_code: ["run code", "run code?", "Ran code", "running code"],
  list: ["list", "list directory?", "Listed", "listing"],
  glob: ["match", "find paths?", "Matched", "matching"],
  grep: ["search", "search files?", "Searched", "searching"],
  read: ["read", "read file?", "Read", "reading"],
  view_image: ["view", "view image?", "Viewed", "viewing"],
  edit: ["edit", "edit file?", "Edited", "editing"],
  job_start: [
    `run ${backgroundMarker}`,
    `start background job? ${backgroundMarker}`,
    `Ran ${backgroundMarker}`,
    `running ${backgroundMarker}`,
  ],
  job_list: [
    "list background jobs",
    "list background jobs?",
    "Listed background jobs",
    "listing background jobs",
  ],
  job_output: ["read job", "read background job output?", "Read job", "reading job"],
  job_kill: ["stop job", "stop background job?", "Stopped job", "stopping job"],
  spawn_subagent: ["spawn subagent", "spawn subagent?", "Spawned subagent", "spawning subagent"],
  wait_subagent: ["check subagent", "check subagent?", "Checked subagent", "checking subagent"],
  continue_subagent: [
    "continue subagent",
    "continue subagent?",
    "Continued subagent",
    "continuing subagent",
  ],
  cancel_subagent: ["stop subagent", "stop subagent?", "Stopped subagent", "stopping subagent"],
  delegate_user_task: ["delegate task", "delegate a task?", "Delegated task", "delegating task"],
  shell: ["run", "run shell?", "Ran", "running"],
  remember: ["save memory", "save memory?", "Saved memory", "saving memory"],
  schedule_wake: ["schedule wake", "schedule a wake?", "Scheduled wake", "scheduling wake"],
  list_wakes: [
    "list scheduled wakes",
    "list scheduled wakes?",
    "Listed scheduled wakes",
    "listing scheduled wakes",
  ],
  cancel_wake: ["remove wake", "cancel scheduled wake?", "Removed wake", "removing wake"],
};

// Target-free per-tool wording for transcript rows and approval prompts.
export function toolText(toolName: string, args?: unknown, requesterName = "Kana"): ToolWording {
  const staticSpec = STATIC_TOOL_WORDING[toolName];
  if (staticSpec) {
    return buildWording(staticSpec, requesterName);
  }

  switch (toolName) {
    case "mcp_call": {
      const name = mcpToolName(args);
      return buildWording(
        [`call MCP ${name}`, "use MCP tool?", `Called MCP ${name}`, `calling MCP ${name}`],
        requesterName,
      );
    }
    case "mcp_get_tool": {
      const name = mcpToolName(args);
      return buildWording(
        [
          `describe MCP ${name}`,
          "read MCP tool details?",
          `Described MCP ${name}`,
          `describing MCP ${name}`,
        ],
        requesterName,
      );
    }
    case "mcp_list_tools": {
      const name = getStringProperty(args, "name") ?? "?";
      return buildWording(
        [
          `list MCP tools for ${name}`,
          "read MCP catalog?",
          `Listed MCP tools for ${name}`,
          `listing MCP tools for ${name}`,
        ],
        requesterName,
      );
    }
    case "write":
      return {
        action: withOverwriteMarker("create", args),
        approvalTitle: withOverwriteMarker(`Allow ${requesterName} to create file?`, args),
        doneTitle: withOverwriteMarker("Created", args),
        runningActivity: withOverwriteMarker("creating", args),
      };
    case "update_goal":
      return buildWording(
        [
          "update goal",
          "update the goal?",
          getStringProperty(args, "status") === "completed" ? "Completed goal" : "Blocked goal",
          "updating goal",
        ],
        requesterName,
      );
    default:
      // Custom/unknown tool names are model/MCP-provided; only the
      // approval title sanitizes the identity because it renders on a
      // fixed row.
      return buildWording(
        [
          `use ${toolName}`,
          `use ${sanitizeToolDetailLabel(toolName)}?`,
          `Used ${toolName}`,
          `using ${toolName}`,
        ],
        requesterName,
      );
  }
}

function buildWording(spec: StaticWordingSpec, requesterName: string): ToolWording {
  return {
    action: spec[0],
    approvalTitle: `Allow ${requesterName} to ${spec[1]}`,
    doneTitle: spec[2],
    runningActivity: spec[3],
  };
}

function mcpToolName(args: unknown): string {
  return `${getStringProperty(args, "server") ?? "?"}/${getStringProperty(args, "tool") ?? "?"}`;
}

function withOverwriteMarker(text: string, args: unknown): string {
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
