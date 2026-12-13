import type { AgentEvent } from "@/agent";
import type { AssistantMessage } from "@/core";
import type { KanaTodoStateChange } from "@/kana";
import {
  AssistantMessageBlock,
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
  hyperlinks?: boolean;
  renderLatex?: boolean;
  renderMermaid?: boolean;
  smoothTextStreaming?: boolean;
  updateStatus: (phase: RunPhase, extra?: Partial<StatusLineState>) => void;
};

export class AgentEventRenderer {
  private readonly toolCallBlocks: ToolCallBlocks;
  private readonly textPresenter: StreamingTextPresenter;
  private streamingAssistant?: AssistantMessageBlock;
  private assistantStarted = false;
  private activityTimer?: ReturnType<typeof setInterval>;
  private readonly activeTools = new Map<string, string>();
  private toolErrorCount = 0;

  constructor(private readonly options: AgentEventRendererOptions) {
    this.toolCallBlocks = new ToolCallBlocks(options.transcript);
    this.textPresenter = new StreamingTextPresenter({
      onUpdate: (message, complete) => {
        this.streamingAssistant?.update(message, { complete });
      },
      onSettled: () => {
        // Provider abort snapshots can leave hosted tools in progress. Stop
        // child activity timers before releasing the last mutable block reference.
        this.streamingAssistant?.stopActivityTimers();
        this.streamingAssistant = undefined;
        this.assistantStarted = false;
      },
      requestRender: () => this.options.tui.requestRender(),
      smoothTextStreaming: options.smoothTextStreaming,
    });
  }

  prepareForToolInteraction(): void {
    this.textPresenter.catchUp();
    // Freeze the preparation block instead of removing it: approval may wait
    // on user input, and deleting the block would shrink the transcript by the
    // single line plus the inter-block blank separator. The block stays visible
    // as `Prepared tools (Xs)` until the first real ToolCallBlock replaces it.
    this.toolCallBlocks.markPreparationPrepared();
  }

  handleTodoStateChange(change: KanaTodoStateChange): void {
    this.toolCallBlocks.updateTodoState(change.toolCallId, change.items);
    this.options.tui.requestRender();
  }

  resetRun(): void {
    this.textPresenter.flush();
    this.discardPendingAssistant();
    this.stopActivityTimer();
    this.streamingAssistant?.stopActivityTimers();
    this.streamingAssistant = undefined;
    this.assistantStarted = false;
    this.toolCallBlocks.clear();
    this.activeTools.clear();
    this.toolErrorCount = 0;
  }

  handle(event: AgentEvent): void {
    switch (event.type) {
      case "agent_start":
        this.options.updateStatus("starting");
        break;
      case "agent_end":
        if (event.reason === "aborted") {
          this.toolCallBlocks.markPendingCancelled();
        } else {
          this.toolCallBlocks.finishPreparation();
        }
        this.discardPendingAssistant();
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
        // Working is a client-observable pre-output phase, so start it at the
        // turn boundary instead of waiting for an optional reasoning event.
        this.beginWorking();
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
        // Keep the compaction summary before the eventual assistant block.
        this.discardPendingAssistant();
        this.options.updateStatus("compacting");
        break;
      case "context_compacted":
        this.options.transcript.addChild(
          new TextBlock(formatContextCompaction(event.beforeTokens, event.estimatedAfterTokens), {
            color: tuiTheme.textMuted,
          }),
        );
        if (event.reason !== "manual") {
          this.beginWorking();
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
    this.beginWorking();
    this.assistantStarted = true;
    this.textPresenter.start(message);
    this.options.updateStatus("working");
  }

  private handleAssistantUpdate(event: Extract<AgentEvent, { type: "message_update" }>): void {
    if (!this.streamingAssistant) {
      this.handleAssistantStart(event.message);
    }

    this.textPresenter.update(event.message, event.assistantMessageEvent.type === "text_delta");
    if (
      event.assistantMessageEvent.type === "toolcall_start" ||
      event.assistantMessageEvent.type === "hosted_tool_start"
    ) {
      this.textPresenter.catchUp();
    }
    this.toolCallBlocks.createOrUpdateFromMessage(event.message);
    const phase = phaseForAssistantMessage(event.message);
    this.streamingAssistant?.showWorking(phase === "working");
    this.options.updateStatus(phase);
  }

  private handleAssistantEnd(message: AssistantMessage): void {
    this.streamingAssistant?.showWorking(false);
    this.toolCallBlocks.stopPreparationTimer();
    this.textPresenter.finish(message, message.stopReason === "toolUse");
    this.options.updateStatus(phaseForStopReason(message.stopReason));
  }

  private updateActivityTimer(): void {
    const hasActiveActivity =
      this.streamingAssistant?.isWorking() === true ||
      this.streamingAssistant?.hasActiveHostedTools() === true ||
      this.toolCallBlocks.hasActiveTimers();

    if (hasActiveActivity && !this.activityTimer) {
      this.activityTimer = setInterval(() => this.options.tui.requestRender(), 1_000);
    } else if (!hasActiveActivity) {
      this.stopActivityTimer();
    }
  }

  private stopActiveTimers(): void {
    this.streamingAssistant?.stopActivityTimers();
    this.toolCallBlocks.stopTimers();
    this.stopActivityTimer();
  }

  private beginWorking(): void {
    if (!this.streamingAssistant) {
      this.streamingAssistant = new AssistantMessageBlock(Date.now, {
        hyperlinks: this.options.hyperlinks,
        renderLatex: this.options.renderLatex,
        renderMermaid: this.options.renderMermaid,
      });
      this.options.transcript.addChild(this.streamingAssistant);
    }
    this.streamingAssistant.showWorking(true);
  }

  private discardPendingAssistant(): void {
    if (!this.streamingAssistant || this.assistantStarted) {
      return;
    }
    this.streamingAssistant.stopActivityTimers();
    this.options.transcript.removeChild(this.streamingAssistant);
    this.streamingAssistant = undefined;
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
    this.options.updateStatus(this.toolErrorCount > 0 ? "error" : "tool", {
      activeTool: formatActiveTools(this.activeTools),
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
