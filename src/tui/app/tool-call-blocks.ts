import type { AssistantMessage, ToolCallContent } from "@/core";
import type { KanaTodoItem } from "@/kana";
import { appendToolGroupItem, ToolCallBlock, type Transcript } from "../components";

// Delay showing a live running row so fast tools settle directly into their
// final state without flashing yellow/present-tense for a frame.
const TOOL_RUNNING_REVEAL_DELAY_MS = 150;

type ToolCallBlocksOptions = {
  revealDelayMs?: number;
  onReveal?: () => void;
};

export class ToolCallBlocks {
  private readonly pendingTools = new Map<string, ToolCallBlock>();
  // Streamed calls stay detached from the transcript until execution or a
  // terminal result establishes an actual per-tool lifecycle boundary.
  private readonly knownToolCalls = new Map<string, ToolCallContent>();
  private readonly revealTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly transcript: Transcript,
    private readonly options: ToolCallBlocksOptions = {},
  ) {}

  clear(): void {
    this.stopTimers();
    this.pendingTools.clear();
    this.knownToolCalls.clear();
  }

  hasActiveTimers(): boolean {
    return [...this.pendingTools.values()].some((block) => block.hasActiveTimer());
  }

  stopTimers(): void {
    this.clearRevealTimers();
    for (const block of this.pendingTools.values()) {
      block.stopTimer();
    }
  }

  markPendingCancelled(): void {
    this.clearRevealTimers();
    for (const block of this.pendingTools.values()) {
      block.markCancelled();
    }
    this.knownToolCalls.clear();
  }

  createOrUpdateFromMessage(message: AssistantMessage): boolean {
    let hasToolCall = false;

    for (const content of message.content) {
      if (content.type !== "tool_call") {
        continue;
      }

      hasToolCall = true;
      this.knownToolCalls.set(content.id, content);
      this.pendingTools.get(content.id)?.updateArgs(content.args);
    }

    return hasToolCall;
  }

  markStarted(toolCallId: string, toolName: string, args: unknown): void {
    const revealDelayMs = this.options.revealDelayMs ?? TOOL_RUNNING_REVEAL_DELAY_MS;
    const block = this.getOrCreate(toolCallId, toolName, args, revealDelayMs > 0);

    block.markExecutionStarted();
    if (!block.isVisible) {
      this.scheduleReveal(toolCallId, block, revealDelayMs);
    }
  }

  pauseTimer(toolCallId: string): void {
    this.clearRevealTimer(toolCallId);
    const block = this.pendingTools.get(toolCallId);
    block?.reveal();
    block?.stopTimer();
  }

  resumeTimer(toolCallId: string): void {
    this.pendingTools.get(toolCallId)?.resumeTimer();
  }

  updatePartialResult(toolCallId: string, result: unknown): void {
    this.clearRevealTimer(toolCallId);
    this.pendingTools.get(toolCallId)?.updatePartialResult(result);
  }

  updateTodoState(toolCallId: string, items: readonly KanaTodoItem[]): void {
    this.pendingTools.get(toolCallId)?.updateTodoState(items);
  }

  updateResult(
    toolCallId: string,
    result: unknown,
    isError: boolean,
    durationMs?: number,
    cancelled?: true,
  ): void {
    this.clearRevealTimer(toolCallId);
    const toolCall = this.knownToolCalls.get(toolCallId);
    const block =
      this.pendingTools.get(toolCallId) ??
      (toolCall ? this.getOrCreate(toolCall.id, toolCall.name, toolCall.args, false) : undefined);
    block?.updateResult(result, isError, durationMs, cancelled);
    this.pendingTools.delete(toolCallId);
    this.knownToolCalls.delete(toolCallId);
  }

  private getOrCreate(
    toolCallId: string,
    toolName: string,
    args: unknown,
    hiddenUntilRevealed: boolean,
  ): ToolCallBlock {
    let block = this.pendingTools.get(toolCallId);

    if (!block) {
      const knownToolCall = this.knownToolCalls.get(toolCallId);
      const toolCall: ToolCallContent = knownToolCall
        ? { ...knownToolCall, args }
        : {
            type: "tool_call",
            id: toolCallId,
            name: toolName,
            args,
          };
      block = new ToolCallBlock(toolCall, Date.now, { hiddenUntilRevealed });
      this.pendingTools.set(toolCallId, block);
      appendToolGroupItem(this.transcript, block);
    }

    return block;
  }

  private scheduleReveal(toolCallId: string, block: ToolCallBlock, delayMs: number): void {
    if (this.revealTimers.has(toolCallId)) {
      return;
    }
    const timer = setTimeout(() => {
      this.revealTimers.delete(toolCallId);
      if (block.reveal()) {
        this.options.onReveal?.();
      }
    }, delayMs);
    this.revealTimers.set(toolCallId, timer);
  }

  private clearRevealTimer(toolCallId: string): void {
    const timer = this.revealTimers.get(toolCallId);
    if (timer) {
      clearTimeout(timer);
      this.revealTimers.delete(toolCallId);
    }
  }

  private clearRevealTimers(): void {
    for (const timer of this.revealTimers.values()) {
      clearTimeout(timer);
    }
    this.revealTimers.clear();
  }
}
