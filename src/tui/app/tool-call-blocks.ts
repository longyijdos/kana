import type { AssistantMessage, ToolCallContent } from "@/core";
import type { KanaTodoItem } from "@/kana";
import { appendToolGroupItem, ToolCallBlock, type Transcript } from "../components";

export class ToolCallBlocks {
  private readonly pendingTools = new Map<string, ToolCallBlock>();
  // Streamed calls stay detached from the transcript until execution or a
  // terminal result establishes an actual per-tool lifecycle boundary.
  private readonly knownToolCalls = new Map<string, ToolCallContent>();

  constructor(private readonly transcript: Transcript) {}

  clear(): void {
    this.stopTimers();
    this.pendingTools.clear();
    this.knownToolCalls.clear();
  }

  hasActiveTimers(): boolean {
    return [...this.pendingTools.values()].some((block) => block.hasActiveTimer());
  }

  stopTimers(): void {
    for (const block of this.pendingTools.values()) {
      block.stopTimer();
    }
  }

  markPendingCancelled(): void {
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
    const block = this.getOrCreate(toolCallId, toolName, args);

    block.markExecutionStarted();
  }

  pauseTimer(toolCallId: string): void {
    this.pendingTools.get(toolCallId)?.stopTimer();
  }

  resumeTimer(toolCallId: string): void {
    this.pendingTools.get(toolCallId)?.resumeTimer();
  }

  updatePartialResult(toolCallId: string, result: unknown): void {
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
    const toolCall = this.knownToolCalls.get(toolCallId);
    const block =
      this.pendingTools.get(toolCallId) ??
      (toolCall ? this.getOrCreate(toolCall.id, toolCall.name, toolCall.args) : undefined);
    block?.updateResult(result, isError, durationMs, cancelled);
    this.pendingTools.delete(toolCallId);
    this.knownToolCalls.delete(toolCallId);
  }

  private getOrCreate(toolCallId: string, toolName: string, args: unknown): ToolCallBlock {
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
      block = new ToolCallBlock(toolCall);
      this.pendingTools.set(toolCallId, block);
      appendToolGroupItem(this.transcript, block);
    }

    return block;
  }
}
