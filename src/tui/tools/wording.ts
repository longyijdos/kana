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

// Target-free per-tool wording for transcript rows and approval prompts.
export function toolText(toolName: string, args?: unknown, requesterName = "Kana"): ToolWording {
  switch (toolName) {
    case "run_code":
      return {
        action: "run code",
        approvalTitle: `Allow ${requesterName} to run code?`,
        doneTitle: "Ran code",
        runningActivity: "running code",
      };
    case "mcp_call": {
      const name = `${getStringProperty(args, "server") ?? "?"}/${getStringProperty(args, "tool") ?? "?"}`;
      return {
        action: `call MCP ${name}`,
        approvalTitle: `Allow ${requesterName} to use MCP tool?`,
        doneTitle: `Called MCP ${name}`,
        runningActivity: `calling MCP ${name}`,
      };
    }
    case "mcp_get_tool": {
      const name = `${getStringProperty(args, "server") ?? "?"}/${getStringProperty(args, "tool") ?? "?"}`;
      return {
        action: `describe MCP ${name}`,
        approvalTitle: `Allow ${requesterName} to read MCP tool details?`,
        doneTitle: `Described MCP ${name}`,
        runningActivity: `describing MCP ${name}`,
      };
    }
    case "mcp_list_tools": {
      const name = getStringProperty(args, "name") ?? "?";
      return {
        action: `list MCP tools for ${name}`,
        approvalTitle: `Allow ${requesterName} to read MCP catalog?`,
        doneTitle: `Listed MCP tools for ${name}`,
        runningActivity: `listing MCP tools for ${name}`,
      };
    }
    case "list":
      return {
        action: "list",
        approvalTitle: `Allow ${requesterName} to list directory?`,
        doneTitle: "Listed",
        runningActivity: "listing",
      };
    case "glob":
      return {
        action: "match",
        approvalTitle: `Allow ${requesterName} to find paths?`,
        doneTitle: "Matched",
        runningActivity: "matching",
      };
    case "grep":
      return {
        action: "search",
        approvalTitle: `Allow ${requesterName} to search files?`,
        doneTitle: "Searched",
        runningActivity: "searching",
      };
    case "read":
      return {
        action: "read",
        approvalTitle: `Allow ${requesterName} to read file?`,
        doneTitle: "Read",
        runningActivity: "reading",
      };
    case "view_image":
      return {
        action: "view",
        approvalTitle: `Allow ${requesterName} to view image?`,
        doneTitle: "Viewed",
        runningActivity: "viewing",
      };
    case "write":
      return {
        action: withOverwriteMarker("create", args),
        approvalTitle: withOverwriteMarker(`Allow ${requesterName} to create file?`, args),
        doneTitle: withOverwriteMarker("Created", args),
        runningActivity: withOverwriteMarker("creating", args),
      };
    case "edit":
      return {
        action: "edit",
        approvalTitle: `Allow ${requesterName} to edit file?`,
        doneTitle: "Edited",
        runningActivity: "editing",
      };
    case "job_start":
      return {
        action: `run ${backgroundMarker}`,
        approvalTitle: `Allow ${requesterName} to start background job? ${backgroundMarker}`,
        doneTitle: `Ran ${backgroundMarker}`,
        runningActivity: `running ${backgroundMarker}`,
      };
    case "job_list":
      return {
        action: "list background jobs",
        approvalTitle: `Allow ${requesterName} to list background jobs?`,
        doneTitle: "Listed background jobs",
        runningActivity: "listing background jobs",
      };
    case "job_output":
      return {
        action: "read job",
        approvalTitle: `Allow ${requesterName} to read background job output?`,
        doneTitle: "Read job",
        runningActivity: "reading job",
      };
    case "job_kill":
      return {
        action: "stop job",
        approvalTitle: `Allow ${requesterName} to stop background job?`,
        doneTitle: "Stopped job",
        runningActivity: "stopping job",
      };
    case "spawn_subagent":
      return {
        action: "spawn subagent",
        approvalTitle: `Allow ${requesterName} to spawn subagent?`,
        doneTitle: "Spawned subagent",
        runningActivity: "spawning subagent",
      };
    case "wait_subagent":
      return {
        action: "check subagent",
        approvalTitle: `Allow ${requesterName} to check subagent?`,
        doneTitle: "Checked subagent",
        runningActivity: "checking subagent",
      };
    case "continue_subagent":
      return {
        action: "continue subagent",
        approvalTitle: `Allow ${requesterName} to continue subagent?`,
        doneTitle: "Continued subagent",
        runningActivity: "continuing subagent",
      };
    case "cancel_subagent":
      return {
        action: "stop subagent",
        approvalTitle: `Allow ${requesterName} to stop subagent?`,
        doneTitle: "Stopped subagent",
        runningActivity: "stopping subagent",
      };
    case "delegate_user_task":
      return {
        action: "delegate task",
        approvalTitle: `Allow ${requesterName} to delegate a task?`,
        doneTitle: "Delegated task",
        runningActivity: "delegating task",
      };
    case "shell":
      return {
        action: "run",
        approvalTitle: `Allow ${requesterName} to run shell?`,
        doneTitle: "Ran",
        runningActivity: "running",
      };
    case "remember":
      return {
        action: "save memory",
        approvalTitle: `Allow ${requesterName} to save memory?`,
        doneTitle: "Saved memory",
        runningActivity: "saving memory",
      };
    case "schedule_wake":
      return {
        action: "schedule wake",
        approvalTitle: `Allow ${requesterName} to schedule a wake?`,
        doneTitle: "Scheduled wake",
        runningActivity: "scheduling wake",
      };
    case "list_wakes":
      return {
        action: "list scheduled wakes",
        approvalTitle: `Allow ${requesterName} to list scheduled wakes?`,
        doneTitle: "Listed scheduled wakes",
        runningActivity: "listing scheduled wakes",
      };
    case "cancel_wake":
      return {
        action: "remove wake",
        approvalTitle: `Allow ${requesterName} to cancel scheduled wake?`,
        doneTitle: "Removed wake",
        runningActivity: "removing wake",
      };
    case "update_goal":
      return {
        action: "update goal",
        approvalTitle: `Allow ${requesterName} to update the goal?`,
        doneTitle:
          getStringProperty(args, "status") === "completed" ? "Completed goal" : "Blocked goal",
        runningActivity: "updating goal",
      };
    default:
      return {
        action: `use ${toolName}`,
        // Custom/unknown tool names are model/MCP-provided; only the
        // approval title sanitizes the identity because it renders on a
        // fixed row.
        approvalTitle: `Allow ${requesterName} to use ${sanitizeToolDetailLabel(toolName)}?`,
        doneTitle: `Used ${toolName}`,
        runningActivity: `using ${toolName}`,
      };
  }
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
