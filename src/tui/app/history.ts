import type { AssistantMessage, Message, ToolCallContent } from "@/core";
import { type KanaSessionTimelineEntry, type KanaTodoItem, parseKanaTodoState } from "@/kana";
import {
  AssistantMessageBlock,
  appendToolGroupItem,
  HostedToolBlock,
  TextBlock,
  ToolCallBlock,
  ToolGroupBlock,
  type Transcript,
  UserMessageBlock,
} from "../components";

export function addHistoryTimelineToTranscript(
  transcript: Transcript,
  timeline: readonly KanaSessionTimelineEntry[],
  options: { hyperlinks?: boolean; renderLatex?: boolean; renderMermaid?: boolean } = {},
): void {
  const toolCalls = new Map<string, ToolCallContent>();
  const todoStates = new Map<string, readonly KanaTodoItem[]>();
  let inAgentRun = false;
  let hasRunOutput = false;

  for (const entry of timeline) {
    switch (entry.type) {
      case "message":
        addHistoryMessage(transcript, entry.message, toolCalls, todoStates, options, {
          inAgentRun,
          hasRunOutput,
        });
        if (inAgentRun && (entry.message.role === "assistant" || entry.message.role === "tool")) {
          hasRunOutput = true;
        }
        break;
      case "context_compaction":
        transcript.addChild(
          new TextBlock(formatContextCompaction(entry.beforeTokens, entry.estimatedAfterTokens), {
            color: "textMuted",
          }),
        );
        break;
      case "turn_start":
        inAgentRun = entry.kind === "agent";
        hasRunOutput = false;
        break;
      case "turn_end":
        inAgentRun = false;
        hasRunOutput = false;
        break;
      case "state":
        if (entry.key === "todo" && entry.toolCallId !== undefined) {
          const items = parseKanaTodoState(entry.value);
          if (items !== undefined) {
            todoStates.set(entry.toolCallId, items);
          }
        }
        break;
    }
  }
}

function addHistoryMessage(
  transcript: Transcript,
  message: Message,
  toolCalls: Map<string, ToolCallContent>,
  todoStates: Map<string, readonly KanaTodoItem[]>,
  options: { hyperlinks?: boolean; renderLatex?: boolean; renderMermaid?: boolean },
  runContext: { readonly inAgentRun: boolean; readonly hasRunOutput: boolean },
): void {
  switch (message.role) {
    case "user":
      if (
        message.provenance.kind === "runtime_context" ||
        message.provenance.kind === "tool_result_policy"
      ) {
        break;
      }
      if (
        isInternalBackgroundNotification(message) &&
        (runContext.inAgentRun
          ? runContext.hasRunOutput
          : transcript.children.at(-1) instanceof ToolGroupBlock)
      ) {
        break;
      }
      transcript.addChild(
        message.provenance.kind !== "user_input"
          ? new TextBlock(formatUserMessage(message), { color: "textMuted" })
          : new UserMessageBlock(message),
      );
      break;

    case "assistant":
      addAssistantMessage(transcript, message, toolCalls, options);
      break;

    case "tool":
      addToolResult(transcript, message, toolCalls, todoStates);
      break;
  }
}

export function isInternalBackgroundNotification(
  message: Extract<Message, { role: "user" }>,
): boolean {
  switch (message.provenance.kind) {
    case "job_completion":
    case "subagent_completion":
      return true;
    case "scheduled_input":
      return message.provenance.origin === "agent";
    default:
      return false;
  }
}

export function formatUserMessage(message: Extract<Message, { role: "user" }>): string {
  switch (message.provenance.kind) {
    case "scheduled_input":
      return `Scheduled wake: ${message.content.replace(/^\[Scheduled wake event\]\n?/, "")}`;
    case "goal_continuation":
      return `Goal continuation · round ${message.provenance.round}`;
    case "job_completion":
      return formatBackgroundCompletion(
        message.content,
        "[Background Job completion]",
        "Use job_output ",
      );
    case "subagent_completion":
      return formatBackgroundCompletion(
        message.content,
        "[Subagent completion]",
        "Use wait_subagent ",
      );
    case "recovery":
      if (message.content.startsWith("[Session fork]")) {
        return "Forked session; prior background tasks from the parent session were not inherited.";
      }
      if (message.content.includes("resumed in a new Kana process")) {
        return "Session resumed; prior runtime state was synced.";
      }
      return "Previous agent run was interrupted; recorded history was recovered safely.";
    case "runtime_notice":
      return "Runtime state updated by the user.";
    case "user_input":
      return message.content;
    case "runtime_context":
      return "Runtime context updated.";
    case "tool_result_policy":
      return "Tool result policy context updated.";
    case "compaction_request":
    case "context_summary":
      return message.content;
  }
}

function formatBackgroundCompletion(
  content: string,
  header: string,
  instructionPrefix: string,
): string {
  const body = content.startsWith(header) ? content.slice(header.length) : content;
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(instructionPrefix));
  return lines.join(" · ") || body.trim();
}

function addAssistantMessage(
  transcript: Transcript,
  message: AssistantMessage,
  toolCalls: Map<string, ToolCallContent>,
  options: { hyperlinks?: boolean; renderLatex?: boolean; renderMermaid?: boolean },
): void {
  for (const content of message.content) {
    if (content.type === "text" && content.text.trim()) {
      const block = new AssistantMessageBlock(options);
      block.update({ ...message, content: [content] });
      transcript.addChild(block);
    } else if (content.type === "hosted_tool") {
      appendToolGroupItem(
        transcript,
        new HostedToolBlock(content, Date.now, { summaryOnly: true }),
      );
    } else if (content.type === "tool_call") {
      toolCalls.set(content.id, content);
    }
  }
}

function addToolResult(
  transcript: Transcript,
  message: Extract<Message, { role: "tool" }>,
  toolCalls: Map<string, ToolCallContent>,
  todoStates: Map<string, readonly KanaTodoItem[]>,
): void {
  const block = new ToolCallBlock(
    toolCalls.get(message.toolCallId) ?? {
      type: "tool_call",
      id: message.toolCallId,
      name: message.toolName,
      args: undefined,
    },
  );
  const todoState = todoStates.get(message.toolCallId);
  if (todoState !== undefined) {
    block.updateTodoState(todoState);
    todoStates.delete(message.toolCallId);
  }

  block.updateResult(
    message.result ?? message.artifact ?? message.content,
    message.isError,
    message.durationMs,
    message.cancelled,
  );
  appendToolGroupItem(transcript, block);
}

export function formatContextCompaction(beforeTokens: number, afterTokens: number): string {
  return `Context compacted · ${formatTokenCount(beforeTokens)} → ~${formatTokenCount(afterTokens)} tokens`;
}

function formatTokenCount(tokens: number): string {
  if (tokens < 1_000) {
    return String(tokens);
  }
  if (tokens < 1_000_000) {
    return `${formatTokenUnit(tokens / 1_000)}k`;
  }
  return `${formatTokenUnit(tokens / 1_000_000)}m`;
}

function formatTokenUnit(value: number): string {
  return value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2);
}
