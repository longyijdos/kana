import type { ToolCallContent } from "@/core";
import type { Logger } from "@/logging";
import { normalizeToolResult, type Tool, validateToolArguments } from "@/tools";
import { formatError, SerialTaskQueue } from "@/utils";
import { createNestedToolInvoker } from "./nested";
import type { SerialEventQueue } from "./queues";
import {
  createCancelledToolResult,
  createErrorToolResult,
  createInterruptedToolResult,
  type ToolInterruption,
} from "./results";
import {
  type BeforeToolExecutionResult,
  combineAbortSignals,
  type ExecutedToolCall,
  findTool,
  type InvokeOptions,
  type ToolRuntimeConfig,
} from "./types";

type Settlement = { type: "fulfilled"; value: unknown } | { type: "rejected"; error: unknown };

type RunningInvocation = {
  settlement: Promise<Settlement>;
  interruption: Promise<ToolInterruption>;
  dispose(): void;
};

type InvokerSettings = {
  config: ToolRuntimeConfig;
  events: SerialEventQueue;
  logger: Logger;
  cancellationGraceMs: number;
  defaultDeadlineMs: number;
  maxParallelToolCalls: number;
};

// Runs one tool call from validation and approval through execution,
// deadline, cancellation grace and orphan reporting.
export class ToolInvoker {
  private readonly approvals = new SerialTaskQueue();
  // run_code pauses its own deadline while a nested call waits for approval.
  private readonly approvalWaitHandlers = new Map<string, (waiting: boolean) => void>();

  constructor(private readonly settings: InvokerSettings) {}

  async invoke(toolCall: ToolCallContent, options: InvokeOptions): Promise<ExecutedToolCall> {
    const executed = await this.execute(toolCall, options);
    await this.publishEnd(executed, options.parentToolCallId);
    return executed;
  }

  async publishEnd(executed: ExecutedToolCall, parentToolCallId?: string): Promise<void> {
    await this.settings.events.emit({
      type: "tool_execution_end",
      toolCallId: executed.toolCall.id,
      toolName: executed.toolCall.name,
      result: executed.result.result,
      isError: executed.isError,
      ...(executed.cancelled ? { cancelled: true } : {}),
      ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
      durationMs: executed.durationMs,
    });
  }

  async execute(toolCall: ToolCallContent, options: InvokeOptions): Promise<ExecutedToolCall> {
    const { config, events, logger, cancellationGraceMs } = this.settings;
    const { groupSignal, onAbortRun, parentToolCallId } = options;
    let durationMs = 0;
    const finish = (
      result: ExecutedToolCall["result"],
      lifecycle?: Pick<ExecutedToolCall, "abortRun" | "cancelled">,
    ): ExecutedToolCall => ({
      toolCall,
      result,
      isError: result.isError ?? false,
      durationMs,
      ...lifecycle,
    });

    const tool = findTool(options.tools ?? config.tools, toolCall.name);
    if (!tool) {
      return finish(createErrorToolResult(`Tool "${toolCall.name}" not found`));
    }

    let acceptsUpdates = false;
    let abortRun = false;
    try {
      const args = validateToolArguments(tool, toolCall.args);
      const executionSignal = combineAbortSignals(config.signal, groupSignal);
      const approval = await this.approve(toolCall, tool, args, executionSignal, parentToolCallId);

      if (approval.type === "cancel") {
        const shouldAbortRun = approval.abortRun ?? true;
        if (shouldAbortRun) {
          onAbortRun?.();
        }
        return finish(createCancelledToolResult(approval.message), {
          abortRun: shouldAbortRun,
          cancelled: true,
        });
      }
      if (executionSignal?.aborted) {
        onAbortRun?.();
        return finish(createCancelledToolResult(), { abortRun: true, cancelled: true });
      }

      const scope = parentToolCallId === undefined ? {} : { parentToolCallId };
      await events.emit({
        type: "tool_execution_start",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        args,
        ...scope,
      });

      acceptsUpdates = true;
      const invocation = this.start(
        toolCall,
        tool,
        args,
        groupSignal,
        (partialResult) => {
          if (acceptsUpdates) {
            events.push({
              type: "tool_execution_update",
              toolCallId: toolCall.id,
              toolName: toolCall.name,
              args,
              partialResult,
              ...scope,
            });
          }
        },
        (elapsedMs) => {
          durationMs = elapsedMs;
          options.onExecutionEnd?.(elapsedMs);
        },
        parentToolCallId,
      );
      const outcome = await Promise.race([
        invocation.settlement.then((settlement) => ({ type: "settled" as const, settlement })),
        invocation.interruption.then((interruption) => ({
          type: "interrupted" as const,
          interruption,
        })),
      ]);

      if (outcome.type === "interrupted") {
        acceptsUpdates = false;
        abortRun = true;
        // Stop the rolling pool before waiting for this invocation to drain;
        // otherwise another worker could claim queued work during cancellation grace.
        onAbortRun?.();
        const settlement = await settleWithin(invocation.settlement, cancellationGraceMs);
        invocation.dispose();
        await events.drain();
        const { reason } = outcome.interruption;
        if (settlement) {
          logger.info("tool.execution_cancellation_completed", {
            toolName: tool.name,
            reason,
            outcome: settlement.type,
          });
        } else {
          logger.warn("tool.execution_orphaned", {
            toolName: tool.name,
            reason,
            cancellationGraceMs,
          });
          void invocation.settlement.then((late) => {
            logger.info("tool.execution_orphan_settled", {
              toolName: tool.name,
              reason,
              outcome: late.type,
              ...(late.type === "rejected" ? { error: late.error } : {}),
            });
          });
        }
        return finish(
          createInterruptedToolResult(
            outcome.interruption,
            settlement ? undefined : cancellationGraceMs,
          ),
          {
            abortRun: true,
            ...(settlement && reason === "run_aborted" ? { cancelled: true } : {}),
          },
        );
      }

      invocation.dispose();
      acceptsUpdates = false;
      await events.drain();
      return outcome.settlement.type === "rejected"
        ? finish(createErrorToolResult(formatError(outcome.settlement.error)), { abortRun })
        : finish(normalizeToolResult(outcome.settlement.value));
    } catch (error) {
      acceptsUpdates = false;
      // An event delivery failure outranks the original error: it means the
      // frontend may have missed part of this call's lifecycle.
      const failure = await events.drain().then(
        () => error,
        (updateError: unknown) => updateError,
      );
      return finish(createErrorToolResult(formatError(failure)), { abortRun });
    }
  }

  private start(
    toolCall: ToolCallContent,
    tool: Tool,
    args: unknown,
    groupSignal: AbortSignal,
    update: (partialResult: unknown) => void,
    onExecutionEnd: (durationMs: number) => void,
    parentToolCallId?: string,
  ): RunningInvocation {
    const { config, events, logger } = this.settings;
    const deadlineMs = tool.execution?.deadlineMs ?? this.settings.defaultDeadlineMs;
    const invocationController = new AbortController();
    let interruptionValue: ToolInterruption | undefined;
    let resolveInterruption!: (interruption: ToolInterruption) => void;
    const interruption = new Promise<ToolInterruption>((resolve) => {
      resolveInterruption = resolve;
    });

    const clock = new ExecutionDeadlineClock(deadlineMs, onExecutionEnd, () =>
      interrupt({ reason: "deadline", deadlineMs }),
    );
    const interrupt = (value: ToolInterruption): void => {
      if (interruptionValue) {
        return;
      }
      interruptionValue = value;
      clock.finish();
      logger.warn("tool.execution_cancellation_requested", {
        toolName: tool.name,
        reason: value.reason,
        ...(value.reason === "deadline" ? { deadlineMs: value.deadlineMs } : {}),
      });
      invocationController.abort(
        new Error(
          value.reason === "deadline"
            ? `Tool execution exceeded its ${value.deadlineMs}ms deadline.`
            : "Agent run aborted.",
        ),
      );
      resolveInterruption(value);
    };

    const runSignal = combineAbortSignals(config.signal, groupSignal);
    const onRunAbort = (): void => interrupt({ reason: "run_aborted" });
    if (runSignal) {
      if (runSignal.aborted) {
        onRunAbort();
      } else {
        runSignal.addEventListener("abort", onRunAbort, { once: true });
      }
    }

    clock.startDeadline();

    const supportsNestedTools = tool.execution?.supportsNestedTools === true;
    if (supportsNestedTools) {
      this.approvalWaitHandlers.set(toolCall.id, (waiting) => {
        if (invocationController.signal.aborted) return;
        const transition = clock.setApprovalWaiting(waiting);
        if (transition === "paused") {
          events.push({
            type: "tool_execution_pause",
            toolCallId: toolCall.id,
            toolName: tool.name,
            reason: "approval",
          });
        } else if (transition === "resumed") {
          events.push({
            type: "tool_execution_resume",
            toolCallId: toolCall.id,
            toolName: tool.name,
            reason: "approval",
          });
        }
      });
    }

    const settlement = Promise.resolve()
      .then(() => {
        clock.markExecutionStarted();
        return tool.execute(args, {
          toolCallId: toolCall.id,
          ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
          signal: invocationController.signal,
          update,
          ...(supportsNestedTools
            ? {
                invokeTool: createNestedToolInvoker((call, options) => this.invoke(call, options), {
                  parentToolCallId: toolCall.id,
                  parentSignal: invocationController.signal,
                  tools: config.callableTools ?? config.tools,
                  limit:
                    config.parallelToolCalls === false ? 1 : this.settings.maxParallelToolCalls,
                  onAbortRun: () => interrupt({ reason: "run_aborted" }),
                }),
              }
            : {}),
        });
      })
      .then(
        (value): Settlement => {
          clock.finish();
          return { type: "fulfilled", value };
        },
        (error): Settlement => {
          clock.finish();
          return { type: "rejected", error };
        },
      );

    return {
      settlement,
      interruption,
      dispose: () => {
        this.approvalWaitHandlers.delete(toolCall.id);
        runSignal?.removeEventListener("abort", onRunAbort);
        clock.dispose();
      },
    };
  }

  // Approvals are serialized so concurrent calls never prompt at the same time.
  private async approve(
    toolCall: ToolCallContent,
    tool: Tool,
    args: unknown,
    signal: AbortSignal | undefined,
    parentToolCallId?: string,
  ): Promise<BeforeToolExecutionResult> {
    const hook = this.settings.config.beforeToolExecution;
    if (!hook) {
      return { type: "continue" };
    }

    const waiting =
      parentToolCallId === undefined ? undefined : this.approvalWaitHandlers.get(parentToolCallId);
    waiting?.(true);
    try {
      return await this.approvals.run(() =>
        signal?.aborted
          ? { type: "cancel", abortRun: true, message: "Tool call cancelled before approval." }
          : hook({ toolCall, tool, args, signal }),
      );
    } finally {
      waiting?.(false);
    }
  }
}

// Tracks active execution time and a pausable deadline so time spent waiting
// for nested tool approval is excluded from both duration and timeout budget.
class ExecutionDeadlineClock {
  private executionStartedAt?: number;
  private executionEndedAt?: number;
  private approvalStartedAt?: number;
  private approvalWaitMs = 0;
  private waitingApprovals = 0;
  private remainingDeadlineMs: number;
  private deadlineStartedAt = 0;
  private deadlineTimer?: ReturnType<typeof setTimeout>;

  constructor(
    deadlineMs: number,
    private readonly onExecutionEnd: (durationMs: number) => void,
    private readonly onDeadline: () => void,
  ) {
    this.remainingDeadlineMs = deadlineMs;
  }

  startDeadline(): void {
    this.deadlineStartedAt = performance.now();
    this.deadlineTimer = setTimeout(this.onDeadline, this.remainingDeadlineMs);
  }

  markExecutionStarted(): void {
    this.executionStartedAt = performance.now();
  }

  setApprovalWaiting(waiting: boolean): "paused" | "resumed" | undefined {
    this.waitingApprovals += waiting ? 1 : -1;
    if (waiting && this.waitingApprovals === 1) {
      this.approvalStartedAt = performance.now();
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = undefined;
      this.remainingDeadlineMs = Math.max(
        0,
        this.remainingDeadlineMs - (this.approvalStartedAt - this.deadlineStartedAt),
      );
      return "paused";
    }
    if (!waiting && this.waitingApprovals === 0 && this.approvalStartedAt !== undefined) {
      this.approvalWaitMs += performance.now() - this.approvalStartedAt;
      this.approvalStartedAt = undefined;
      this.startDeadline();
      return "resumed";
    }
    return undefined;
  }

  finish(): void {
    if (this.executionEndedAt !== undefined) return;
    this.executionEndedAt = performance.now();
    const waitingMs =
      this.approvalWaitMs +
      (this.approvalStartedAt === undefined ? 0 : this.executionEndedAt - this.approvalStartedAt);
    this.onExecutionEnd(
      this.executionStartedAt === undefined
        ? 0
        : Math.max(0, this.executionEndedAt - this.executionStartedAt - waitingMs),
    );
  }

  dispose(): void {
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = undefined;
  }
}

function settleWithin(
  settlement: Promise<Settlement>,
  timeoutMs: number,
): Promise<Settlement | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    void settlement.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}
