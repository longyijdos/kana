import type { AgentEvent } from "@/agent";
import type { AssistantMessage } from "@/core";
import type { KanaTodoStateChange } from "@/kana";
import {
  AssistantMessageBlock,
  appendToolGroupItem,
  HostedToolBlock,
  type LiveActivityDock,
  type LiveActivityKind,
  type StatusLineState,
  TextBlock,
  type Transcript,
  UserMessageBlock,
} from "../components";
import { stripTerminalControlSequences } from "../render";
import type { Tui } from "../runtime";
import { tuiTheme } from "../theme";
import { formatContextCompaction, formatUserMessage } from "./history";
import {
  phaseForAgentEndReason,
  phaseForAssistantMessage,
  phaseForStopReason,
  type RunPhase,
} from "./status-phase";
import { StreamingTextPresenter } from "./streaming-text-presenter";
import { ToolCallBlocks } from "./tool-call-blocks";

export type AgentEventRendererOptions = {
  transcript: Transcript;
  tui: Tui;
  activityDock?: LiveActivityDock;
  hyperlinks?: boolean;
  renderLatex?: boolean;
  renderMermaid?: boolean;
  smoothTextStreaming?: boolean;
  updateStatus: (phase: RunPhase, extra?: Partial<StatusLineState>) => void;
};

export class AgentEventRenderer {
  private readonly toolCallBlocks: ToolCallBlocks;
  private readonly textPresenter: StreamingTextPresenter;
  private readonly assistantTextBlocks = new Map<number, AssistantMessageBlock>();
  private readonly hostedToolBlocks = new Map<string, HostedToolBlock>();
  private messageStarted = false;
  private activityTimer?: ReturnType<typeof setInterval>;
  private readonly activeTools = new Map<string, string>();
  private toolErrorCount = 0;

  constructor(private readonly options: AgentEventRendererOptions) {
    this.toolCallBlocks = new ToolCallBlocks(options.transcript);
    this.textPresenter = new StreamingTextPresenter({
      onUpdate: (message, complete) => {
        this.renderAssistantMessage(message, complete);
      },
      onSettled: () => {
        // Provider abort snapshots can leave hosted tools in progress. Stop
        // activity timers before releasing the last mutable block references.
        this.stopHostedToolTimers();
        this.assistantTextBlocks.clear();
        this.hostedToolBlocks.clear();
        this.messageStarted = false;
      },
      requestRender: () => this.options.tui.requestRender(),
      smoothTextStreaming: options.smoothTextStreaming,
    });
  }

  prepareForToolInteraction(): void {
    this.textPresenter.catchUp();
    this.setActivity("awaiting_approval");
    this.updateActivityTimer();
    this.options.tui.requestRender();
  }

  handleTodoStateChange(change: KanaTodoStateChange): void {
    this.toolCallBlocks.updateTodoState(change.toolCallId, change.items);
    this.options.tui.requestRender();
  }

  resetRun(): void {
    this.textPresenter.flush();
    this.options.activityDock?.clearActivity();
    this.stopActiveTimers();
    this.assistantTextBlocks.clear();
    this.hostedToolBlocks.clear();
    this.messageStarted = false;
    this.toolCallBlocks.clear();
    this.activeTools.clear();
    this.toolErrorCount = 0;
  }

  handle(event: AgentEvent): void {
    switch (event.type) {
      case "agent_start":
        this.setActivity("working");
        this.options.updateStatus("starting");
        break;
      case "agent_end":
        if (event.reason === "aborted") {
          this.toolCallBlocks.markPendingCancelled();
        }
        this.options.activityDock?.clearActivity();
        this.stopActiveTimers();
        this.activeTools.clear();
        if (event.errorMessage !== undefined) {
          this.options.transcript.addChild(
            new TextBlock(stripTerminalControlSequences(event.errorMessage), {
              color: tuiTheme.error,
            }),
          );
        }
        this.options.updateStatus(phaseForAgentEndReason(event.reason), {
          activeTool: undefined,
        });
        break;
      case "turn_start":
        this.activeTools.clear();
        this.toolErrorCount = 0;
        this.textPresenter.flush();
        this.setActivity("working");
        this.options.updateStatus("working");
        break;
      case "turn_end":
        break;
      case "turn_input":
        this.options.transcript.addChild(
          event.message.provenance.kind === "user_input"
            ? new UserMessageBlock(event.message)
            : new TextBlock(formatUserMessage(event.message), { color: tuiTheme.textMuted }),
        );
        break;
      case "context_compaction_start":
        this.setActivity("compacting");
        this.options.updateStatus("compacting");
        break;
      case "context_compacted":
        this.options.transcript.addChild(
          new TextBlock(formatContextCompaction(event.beforeTokens, event.estimatedAfterTokens), {
            color: tuiTheme.textMuted,
          }),
        );
        if (event.reason === "manual") {
          this.options.activityDock?.clearActivity();
        } else {
          this.setActivity("working");
        }
        this.options.updateStatus(event.reason === "manual" ? "done" : "working", {
          contextUsedPercent: Math.min(
            100,
            Math.max(0, Math.round((event.estimatedAfterTokens / event.contextLimit) * 100)),
          ),
        });
        break;
      case "message_start":
        this.handleAssistantStart(event.message);
        break;
      case "message_update":
        this.handleAssistantUpdate(event);
        break;
      case "message_end":
        this.handleAssistantEnd(event.message);
        break;
      case "tool_execution_start":
        if (event.parentToolCallId !== undefined) return;
        this.handleToolStart(event.toolCallId, event.toolName, event.args);
        break;
      case "tool_execution_update":
        if (event.parentToolCallId !== undefined) return;
        this.toolCallBlocks.updatePartialResult(event.toolCallId, event.partialResult);
        this.updateToolStatus();
        break;
      case "tool_execution_pause":
        this.toolCallBlocks.pauseTimer(event.toolCallId);
        this.setActivity("awaiting_approval");
        break;
      case "tool_execution_resume":
        this.toolCallBlocks.resumeTimer(event.toolCallId);
        this.updateToolStatus();
        break;
      case "tool_execution_end":
        if (event.parentToolCallId !== undefined) return;
        this.toolCallBlocks.updateResult(
          event.toolCallId,
          event.result,
          event.isError,
          event.durationMs,
          event.cancelled,
        );
        this.activeTools.delete(event.toolCallId);
        this.toolErrorCount += event.isError && !event.cancelled ? 1 : 0;
        this.updateToolStatus();
        break;
    }

    this.updateActivityTimer();
    this.options.tui.requestRender();
  }

  private handleAssistantStart(message: AssistantMessage): void {
    this.textPresenter.flush();
    this.messageStarted = true;
    this.textPresenter.start(message);
    this.setActivity("working");
    this.options.updateStatus("working");
  }

  private handleAssistantUpdate(event: Extract<AgentEvent, { type: "message_update" }>): void {
    if (!this.messageStarted) {
      this.handleAssistantStart(event.message);
    }

    this.textPresenter.update(event.message, event.assistantMessageEvent.type === "text_delta");
    if (
      event.assistantMessageEvent.type === "toolcall_start" ||
      event.assistantMessageEvent.type === "hosted_tool_start"
    ) {
      this.textPresenter.catchUp();
    }
    const hasToolCalls = this.toolCallBlocks.createOrUpdateFromMessage(event.message);
    const phase = phaseForAssistantMessage(event.message);
    if (hasToolCalls && this.activeTools.size === 0) {
      this.setActivity("preparing_tools");
    } else if (phase === "searching") {
      this.setActivity("searching");
    } else if (phase === "responding") {
      this.setActivity("responding");
    } else if (this.activeTools.size === 0) {
      this.setActivity("working");
    }
    this.options.updateStatus(phase);
  }

  private handleAssistantEnd(message: AssistantMessage): void {
    if (this.activeTools.size === 0) {
      this.options.activityDock?.stopTimer();
    }
    this.textPresenter.finish(message, message.stopReason === "toolUse");
    this.options.updateStatus(phaseForStopReason(message.stopReason));
  }

  private setActivity(kind: LiveActivityKind, detail?: string): void {
    this.options.activityDock?.setActivity(kind, detail);
  }

  private updateActivityTimer(): void {
    const hasActiveActivity =
      this.options.activityDock?.hasActiveTimer() === true ||
      this.hasActiveHostedTools() ||
      this.toolCallBlocks.hasActiveTimers();

    if (hasActiveActivity && !this.activityTimer) {
      this.activityTimer = setInterval(() => this.options.tui.requestRender(), 1_000);
    } else if (!hasActiveActivity) {
      this.stopActivityTimer();
    }
  }

  private stopActiveTimers(): void {
    this.options.activityDock?.stopTimer();
    this.stopHostedToolTimers();
    this.toolCallBlocks.stopTimers();
    this.stopActivityTimer();
  }

  private createAssistantBlock(): AssistantMessageBlock {
    return new AssistantMessageBlock(Date.now, {
      hyperlinks: this.options.hyperlinks,
      renderLatex: this.options.renderLatex,
      renderMermaid: this.options.renderMermaid,
    });
  }

  private renderAssistantMessage(message: AssistantMessage, complete: boolean): void {
    for (const [index, content] of message.content.entries()) {
      if (content.type === "hosted_tool") {
        let block = this.hostedToolBlocks.get(content.id);
        if (block) {
          block.update(content);
        } else {
          block = new HostedToolBlock(content, Date.now);
          this.hostedToolBlocks.set(content.id, block);
          appendToolGroupItem(this.options.transcript, block);
        }
        continue;
      }

      if (content.type === "text" && content.text.trim()) {
        let block = this.assistantTextBlocks.get(index);
        if (!block) {
          block = this.createAssistantBlock();
          this.options.transcript.addChild(block);
          this.assistantTextBlocks.set(index, block);
        }
        const segmentComplete = complete || index < message.content.length - 1;
        block.update({ ...message, content: [content] }, { complete: segmentComplete });
      }
    }
  }

  private hasActiveHostedTools(): boolean {
    for (const block of this.hostedToolBlocks.values()) {
      if (block.hasActiveTimer()) {
        return true;
      }
    }
    return false;
  }

  private stopHostedToolTimers(): void {
    for (const block of this.hostedToolBlocks.values()) {
      block.stopTimer();
    }
  }

  private stopActivityTimer(): void {
    if (this.activityTimer) {
      clearInterval(this.activityTimer);
      this.activityTimer = undefined;
    }
  }

  private handleToolStart(toolCallId: string, toolName: string, args: unknown): void {
    this.textPresenter.catchUp();
    this.toolCallBlocks.markStarted(toolCallId, toolName, args);
    this.activeTools.set(toolCallId, toolName);
    this.updateToolStatus();
  }

  private updateToolStatus(): void {
    const activeTool = formatActiveTools(this.activeTools);
    if (activeTool) {
      this.setActivity("running_tools", activeTool);
    } else {
      this.setActivity("working");
    }
    this.options.updateStatus(this.toolErrorCount > 0 ? "error" : "tool", {
      activeTool,
    });
  }
}

function formatActiveTools(activeTools: ReadonlyMap<string, string>): string | undefined {
  const names = [...activeTools.values()];
  if (names.length === 0) {
    return undefined;
  }
  return names.length === 1 ? names[0] : `${names[0]} +${names.length - 1}`;
}
