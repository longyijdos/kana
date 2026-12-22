import type { AgentEvent } from "@/agent";
import type { AssistantMessage } from "@/core";
import type { KanaTodoStateChange } from "@/kana";
import {
  ActivityBlock,
  AssistantMessageBlock,
  appendToolGroupItem,
  formatWorkedSummary,
  HostedToolBlock,
  TextBlock,
  type Transcript,
  UserMessageBlock,
  WorkingIndicator,
} from "../components";
import { stripTerminalControlSequences } from "../render";
import type { Component, Tui } from "../runtime";
import { type ContextUsageSnapshot, createContextUsageSnapshot } from "../utils/context-usage";
import {
  formatContextCompaction,
  formatUserMessage,
  isInternalBackgroundNotification,
} from "./history";
import { StreamingTextPresenter } from "./streaming-text-presenter";
import { ToolCallBlocks } from "./tool-call-blocks";

export type AgentEventRendererOptions = {
  transcript: Transcript;
  tui: Tui;
  workingIndicator?: WorkingIndicator;
  hyperlinks?: boolean;
  renderLatex?: boolean;
  renderMermaid?: boolean;
  smoothTextStreaming?: boolean;
  toolRevealDelayMs?: number;
  updateContextUsage?: (usage: ContextUsageSnapshot) => void;
};

export class AgentEventRenderer {
  readonly workingIndicator: WorkingIndicator;
  private readonly toolCallBlocks: ToolCallBlocks;
  private readonly textPresenter: StreamingTextPresenter;
  private readonly assistantTextBlocks = new Map<number, AssistantMessageBlock>();
  private readonly hostedToolBlocks = new Map<string, HostedToolBlock>();
  private compactionBlock?: ActivityBlock;
  private manualCompaction = false;
  private pendingWorkedSummary?: {
    readonly summary: string;
    readonly anchor?: Component;
  };
  private readonly pendingApprovals = new Set<string>();
  private readonly pausedTools = new Set<string>();
  private messageStarted = false;
  private activityTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: AgentEventRendererOptions) {
    this.workingIndicator = options.workingIndicator ?? new WorkingIndicator();
    this.toolCallBlocks = new ToolCallBlocks(options.transcript, {
      revealDelayMs: options.toolRevealDelayMs,
      onReveal: () => this.options.tui.requestRender(),
    });
    this.textPresenter = new StreamingTextPresenter({
      onUpdate: (message, complete) => {
        this.renderAssistantMessage(message, complete);
      },
      onSettled: () => {
        // Provider abort snapshots can leave hosted tools in progress. Stop
        // activity timers before releasing the last mutable block references.
        const anchor = this.lastAssistantTextBlock();
        this.stopHostedToolTimers();
        this.assistantTextBlocks.clear();
        this.hostedToolBlocks.clear();
        this.messageStarted = false;
        this.flushPendingWorkedSummary(anchor);
      },
      requestRender: () => this.options.tui.requestRender(),
      smoothTextStreaming: options.smoothTextStreaming,
    });
  }

  prepareForToolInteraction(toolCallId?: string): void {
    this.textPresenter.catchUp();
    if (toolCallId !== undefined) {
      this.pendingApprovals.add(toolCallId);
    }
    // Exclude time spent waiting on user approval from the working duration.
    this.workingIndicator.pause();
    this.updateActivityTimer();
    this.options.tui.requestRender();
  }

  finishToolInteraction(toolCallId: string): void {
    this.pendingApprovals.delete(toolCallId);
    this.updateActivityTimer();
  }

  handleTodoStateChange(change: KanaTodoStateChange): void {
    this.toolCallBlocks.updateTodoState(change.toolCallId, change.items);
    this.options.tui.requestRender();
  }

  beginManualCompaction(): void {
    this.manualCompaction = true;
    if (!this.compactionBlock) {
      this.compactionBlock = new ActivityBlock("Compacting context…", { hint: "Esc to abort" });
      this.options.transcript.addChild(this.compactionBlock);
    }
  }

  failManualCompaction(message: string): boolean {
    if (!this.manualCompaction || !this.compactionBlock) {
      return false;
    }
    this.compactionBlock.setSettled(message, "error");
    this.compactionBlock = undefined;
    this.manualCompaction = false;
    return true;
  }

  finishManualCompaction(): void {
    if (this.manualCompaction) {
      this.clearCompactionBlock();
    }
  }

  finishRun(flushText = false): void {
    if (flushText) {
      this.textPresenter.flush();
      this.flushPendingWorkedSummary();
    }
    this.pendingApprovals.clear();
    this.pausedTools.clear();
    this.clearCompactionBlock();
    this.settleRunWork(!flushText);
    this.stopActiveTimers();
  }

  resetRun(): void {
    this.textPresenter.flush();
    this.flushPendingWorkedSummary();
    this.pendingApprovals.clear();
    this.pausedTools.clear();
    if (!this.manualCompaction) {
      this.clearCompactionBlock();
    }
    this.settleRunWork(false);
    this.stopActiveTimers();
    this.assistantTextBlocks.clear();
    this.hostedToolBlocks.clear();
    this.messageStarted = false;
    this.toolCallBlocks.clear();
  }

  handle(event: AgentEvent): void {
    switch (event.type) {
      case "agent_start":
        this.ensureActiveRunWork();
        break;
      case "agent_end":
        this.handleAgentEnd(event);
        break;
      case "turn_start":
        this.textPresenter.flush();
        this.ensureActiveRunWork();
        this.resumeWorkingIfReady();
        break;
      case "turn_end":
        break;
      case "turn_input":
        if (isInternalBackgroundNotification(event.message)) {
          break;
        }
        this.textPresenter.flush();
        this.options.transcript.addChild(
          event.message.provenance.kind === "user_input"
            ? new UserMessageBlock(event.message)
            : new TextBlock(formatUserMessage(event.message), { color: "textMuted" }),
        );
        break;
      case "context_compaction_start":
        this.textPresenter.flush();
        if (event.reason !== "manual") {
          this.ensureActiveRunWork();
          this.workingIndicator.setHidden(true);
        }
        if (!this.compactionBlock) {
          this.compactionBlock = new ActivityBlock("Compacting context…", {
            hint: "Esc to abort",
          });
          this.options.transcript.addChild(this.compactionBlock);
        }
        break;
      case "context_compacted": {
        const summary = formatContextCompaction(event.beforeTokens, event.estimatedAfterTokens);
        if (this.compactionBlock) {
          this.compactionBlock.setSettled(summary, "muted");
          this.compactionBlock = undefined;
          this.manualCompaction = false;
        } else {
          this.options.transcript.addChild(new TextBlock(summary, { color: "textMuted" }));
        }
        const contextUsage = createContextUsageSnapshot(
          event.estimatedAfterTokens,
          event.contextLimit,
        );
        if (contextUsage) {
          this.options.updateContextUsage?.(contextUsage);
        }
        if (event.reason !== "manual") {
          this.ensureActiveRunWork();
          this.workingIndicator.setHidden(false);
        }
        break;
      }
      case "model_retry_start":
        this.ensureActiveRunWork();
        this.workingIndicator.setRetry(event);
        break;
      case "model_retry_end":
        this.workingIndicator.clearRetry();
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
        break;
      case "tool_execution_pause":
        this.pausedTools.add(event.toolCallId);
        this.toolCallBlocks.pauseTimer(event.toolCallId);
        this.workingIndicator.pause();
        break;
      case "tool_execution_resume":
        this.pausedTools.delete(event.toolCallId);
        this.toolCallBlocks.resumeTimer(event.toolCallId);
        this.resumeWorkingIfReady();
        break;
      case "tool_execution_end":
        if (event.parentToolCallId !== undefined) return;
        this.pendingApprovals.delete(event.toolCallId);
        this.pausedTools.delete(event.toolCallId);
        if (!event.cancelled) {
          this.resumeWorkingIfReady();
        }
        this.toolCallBlocks.updateResult(
          event.toolCallId,
          event.result,
          event.isError,
          event.durationMs,
          event.cancelled,
        );
        break;
    }

    this.updateActivityTimer();
    this.options.tui.requestRender();
  }

  private handleAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): void {
    const needsImmediateFlush = event.reason !== "stop" || event.errorMessage !== undefined;
    if (needsImmediateFlush) {
      this.textPresenter.flush();
    }
    this.pendingApprovals.clear();
    this.pausedTools.clear();
    this.clearCompactionBlock();
    if (event.reason === "aborted") {
      this.toolCallBlocks.markPendingCancelled();
    }
    this.settleRunWork(!needsImmediateFlush);
    this.stopActiveTimers();

    if (event.reason === "aborted") {
      this.options.transcript.addChild(new TextBlock("Aborted.", { color: "error" }));
    } else if (event.errorMessage !== undefined) {
      this.options.transcript.addChild(
        new TextBlock(stripTerminalControlSequences(event.errorMessage), {
          color: "error",
        }),
      );
    } else if (event.reason === "length") {
      this.options.transcript.addChild(
        new TextBlock("Stopped · reached output length limit.", {
          color: "error",
        }),
      );
    } else if (event.reason === "turn_limit") {
      this.options.transcript.addChild(
        new TextBlock("Stopped · reached turn limit.", {
          color: "error",
        }),
      );
    }
  }

  private handleAssistantStart(message: AssistantMessage): void {
    this.textPresenter.flush();
    this.messageStarted = true;
    this.textPresenter.start(message);
    this.ensureActiveRunWork();
    this.workingIndicator.clearRetry();
  }

  private handleAssistantUpdate(event: Extract<AgentEvent, { type: "message_update" }>): void {
    if (!this.messageStarted) {
      this.handleAssistantStart(event.message);
    }

    const isToolBoundary =
      event.assistantMessageEvent.type === "toolcall_start" ||
      event.assistantMessageEvent.type === "hosted_tool_start" ||
      event.assistantMessageEvent.type === "hosted_tool_end";
    if (isToolBoundary) {
      this.textPresenter.catchUp();
    }
    this.textPresenter.update(
      event.message,
      event.assistantMessageEvent.type === "text_delta",
      isToolBoundary,
    );
    this.toolCallBlocks.createOrUpdateFromMessage(event.message);
  }

  private handleAssistantEnd(message: AssistantMessage): void {
    this.textPresenter.finish(message, message.stopReason === "toolUse");
  }

  private ensureActiveRunWork(): void {
    this.workingIndicator.start();
  }

  private settleRunWork(deferWhileTextActive: boolean): void {
    if (deferWhileTextActive && this.textPresenter.isUnfolding) {
      const elapsedSeconds = this.workingIndicator.beginFinishing();
      if (elapsedSeconds !== undefined) {
        this.pendingWorkedSummary = {
          summary: formatWorkedSummary(elapsedSeconds),
          anchor: this.lastAssistantTextBlock() ?? this.options.transcript.children.at(-1),
        };
      }
      return;
    }
    const elapsedSeconds = this.workingIndicator.stop();
    if (elapsedSeconds === undefined) {
      return;
    }
    this.pendingWorkedSummary = undefined;
    this.options.transcript.addChild(
      new TextBlock(formatWorkedSummary(elapsedSeconds), { color: "textMuted" }),
    );
  }

  private flushPendingWorkedSummary(settledAnchor?: Component): void {
    if (this.pendingWorkedSummary === undefined) {
      return;
    }
    const { summary, anchor: fallbackAnchor } = this.pendingWorkedSummary;
    this.pendingWorkedSummary = undefined;
    this.workingIndicator.stop();
    const workedBlock = new TextBlock(summary, { color: "textMuted" });
    const anchor = settledAnchor ?? fallbackAnchor;
    if (anchor === undefined) {
      this.options.transcript.addChild(workedBlock);
    } else {
      // Skip stale summaries when the transcript was cleared mid-unfold.
      this.options.transcript.insertAfter(anchor, workedBlock);
    }
    this.options.tui.requestRender();
  }

  private lastAssistantTextBlock(): Component | undefined {
    let lastIndex = -1;
    let lastBlock: Component | undefined;
    for (const [index, block] of this.assistantTextBlocks.entries()) {
      if (index > lastIndex) {
        lastIndex = index;
        lastBlock = block;
      }
    }
    return lastBlock;
  }

  private updateActivityTimer(): void {
    const hasActiveActivity =
      this.workingIndicator.hasActiveTimer() ||
      this.hasActiveHostedTools() ||
      this.toolCallBlocks.hasActiveTimers();

    if (hasActiveActivity && !this.activityTimer) {
      this.activityTimer = setInterval(() => this.options.tui.requestRender(), 1_000);
    } else if (!hasActiveActivity) {
      this.stopActivityTimer();
    }
  }

  private stopActiveTimers(): void {
    this.workingIndicator.pause();
    this.stopHostedToolTimers();
    this.toolCallBlocks.stopTimers();
    this.stopActivityTimer();
  }

  private createAssistantBlock(): AssistantMessageBlock {
    return new AssistantMessageBlock({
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
          this.ensureActiveRunWork();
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
    this.pendingApprovals.delete(toolCallId);
    this.ensureActiveRunWork();
    this.resumeWorkingIfReady();
    this.toolCallBlocks.markStarted(toolCallId, toolName, args);
  }

  private resumeWorkingIfReady(): void {
    if (this.pendingApprovals.size === 0 && this.pausedTools.size === 0) {
      this.workingIndicator.resume();
    }
  }

  private clearCompactionBlock(): void {
    this.manualCompaction = false;
    if (!this.compactionBlock) {
      return;
    }
    this.options.transcript.removeChild(this.compactionBlock);
    this.compactionBlock = undefined;
    this.workingIndicator.setHidden(false);
  }
}
