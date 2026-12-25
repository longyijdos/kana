import type { BeforeToolExecutionHook } from "@/agent";
import { createUserMessage } from "@/core";
import {
  type ConversationRuntime,
  type createKanaConversationHost,
  type KanaToolApprovalConfig,
  type KanaToolApprovals,
  shouldRequestToolApproval,
} from "@/kana";
import type { Logger } from "@/logging";
import { HeadlessRunLifecycle } from "./run-lifecycle";
import {
  type HeadlessOutputStream,
  HeadlessRunOutputProjector,
  type HeadlessRunResult,
  type HeadlessWarning,
} from "./run-output";
import { assertValidHeadlessTimeoutMs } from "./timeout";

export type RunHeadlessConversationOptions = {
  runtime: ConversationRuntime;
  prompt: string;
  goal?: boolean;
  approvalConfig: KanaToolApprovalConfig;
  toolApprovals: KanaToolApprovals;
  allowAllTools?: boolean;
  json?: boolean;
  warnings?: readonly HeadlessWarning[];
  signal?: AbortSignal;
  timeoutMs?: number;
  logger?: Logger;
  stdout?: HeadlessOutputStream;
  stderr?: HeadlessOutputStream;
};

export async function runHeadlessConversation(
  options: RunHeadlessConversationOptions,
): Promise<HeadlessRunResult> {
  assertValidHeadlessTimeoutMs(options.timeoutMs);
  const lifecycle = new HeadlessRunLifecycle({
    runtime: options.runtime,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    logger: options.logger,
  });
  const output = new HeadlessRunOutputProjector({
    goal: options.goal ?? false,
    json: options.json ?? false,
    stdout: options.stdout ?? process.stdout,
    stderr: options.stderr ?? process.stderr,
    getTermination: () => lifecycle.termination,
    isRunning: () => options.runtime.isRunning,
    onWriteFailure: () => options.runtime.abort(),
  });
  output.startSession(options.runtime.sessionId);
  for (const warning of options.warnings ?? []) {
    output.warning(warning);
  }
  output.throwIfWriteFailed();

  options.runtime.setBeforeToolExecution(createHeadlessApprovalHook(options, output));
  lifecycle.connect();
  const unsubscribe = options.runtime.subscribe((event) => {
    output.handle(event);
  });

  try {
    lifecycle.startDeadline();
    output.startRun();
    output.throwIfWriteFailed();
    const submission = options.goal
      ? options.runtime.startGoal(options.prompt)
      : options.runtime.submit(
          createUserMessage({
            content: options.prompt,
            provenance: { kind: "user_input" },
          }),
        );
    lifecycle.abortIfSignaled();
    await submission;
    if (options.goal) {
      output.completeGoal(await output.waitForGoalCompletion());
    }
  } catch (error) {
    // Runtime failures normally publish run_error before rejecting submission.
    output.fail(error);
  } finally {
    unsubscribe();
    lifecycle.dispose();
  }

  output.throwIfWriteFailed();
  return output.result();
}

export function createHeadlessRuntime(
  host: ReturnType<typeof createKanaConversationHost>,
  backgroundCompletionRuns: boolean,
): ConversationRuntime {
  return host.createRuntime({
    backgroundJobCompletionRuns: backgroundCompletionRuns,
    subagentCompletionRuns: backgroundCompletionRuns,
    scheduledRuns: false,
  });
}

function createHeadlessApprovalHook(
  options: RunHeadlessConversationOptions,
  output: HeadlessRunOutputProjector,
): BeforeToolExecutionHook {
  return ({ toolCall }) => {
    if (
      options.allowAllTools ||
      !shouldRequestToolApproval(options.approvalConfig, options.toolApprovals, toolCall)
    ) {
      return { type: "continue" };
    }

    const message = `Tool ${toolCall.name} requires interactive approval. Re-run with --allow-all-tools to authorize it.`;
    output.approvalDenied(message);
    return {
      type: "cancel",
      abortRun: true,
      message,
    };
  };
}
