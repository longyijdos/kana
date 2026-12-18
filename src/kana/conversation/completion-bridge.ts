import type { AgentInputDelivery } from "@/agent";
import { createUserMessage, type UserMessage } from "@/core";
import type { BackgroundJobSummary, OwnedTaskEvent } from "@/jobs";
import type { KanaSubagentSummary } from "../subagents";
import type { KanaUserTaskManager } from "../user-tasks";

export type CompletionKind = "job" | "subagent" | "user_task";

export type Completion = {
  readonly id: string;
  readonly outcome: string;
  readonly content: string;
  readonly runNumber?: number;
};

// A producer of asynchronous results that are reported back to the Agent as
// queued input. `observed` fires when the owner consumed a result directly.
export type CompletionSource = {
  readonly kind: CompletionKind;
  subscribe(handlers: {
    settled(completion: Completion): void;
    observed(id: string, runNumber?: number): void;
  }): () => void;
  observe(id: string, runNumber?: number): void;
};

export const COMPLETION_LABELS: Record<CompletionKind, string> = {
  job: "Background Job",
  subagent: "Subagent",
  user_task: "User task",
};

export const COMPLETION_LOG_NAMES: Record<CompletionKind, string> = {
  job: "background_job",
  subagent: "subagent",
  user_task: "user_task",
};

export const COMPLETION_ID_FIELDS: Record<CompletionKind, string> = {
  job: "jobId",
  subagent: "agentId",
  user_task: "taskId",
};

export function formatBackgroundJobCompletion(job: BackgroundJobSummary): string {
  return [
    "[Background Job completion]",
    `Job ${job.id} reached ${job.status}.`,
    `exitCode: ${job.exitCode}`,
    "Use job_output to consume any remaining output before deciding the next action.",
  ].join("\n");
}

export function formatSubagentCompletion(subagent: KanaSubagentSummary): string {
  return [
    "[Subagent completion]",
    `Subagent ${subagent.id} (${subagent.profile}) run ${subagent.runNumber} reached ${subagent.status}.`,
    "Use wait_subagent to read its latest result before deciding the next action.",
  ].join("\n");
}

export function ownedTaskCompletions<
  TSummary extends { readonly id: string; readonly status: string; readonly runNumber?: number },
>(
  kind: CompletionKind,
  client: {
    subscribe(listener: (event: OwnedTaskEvent<unknown, TSummary>) => void): () => void;
    observe(id: string, runNumber?: number): void;
  },
  format: (summary: TSummary) => string,
): CompletionSource {
  return {
    kind,
    observe: (id, runNumber) => client.observe(id, runNumber),
    subscribe: (handlers) =>
      client.subscribe((event) => {
        if (event.type === "settled") {
          handlers.settled({
            id: event.task.id,
            outcome: event.task.status,
            content: format(event.task),
            runNumber: event.task.runNumber,
          });
        } else if (event.type === "observed") {
          handlers.observed(event.task.id, event.task.runNumber);
        }
      }),
  };
}

export function userTaskCompletions(tasks: KanaUserTaskManager): CompletionSource {
  return {
    kind: "user_task",
    observe: (id) => tasks.observe(id),
    subscribe: (handlers) =>
      tasks.subscribe(({ task, response }) =>
        handlers.settled({
          id: task.id,
          outcome: task.status,
          content: [
            "[User task update]",
            `Task ${task.id} was ${task.status} by the user.`,
            `Task:\n${task.task}`,
            response ? `User response:\n${response}` : "The user returned the task to you.",
          ].join("\n"),
        }),
      ),
  };
}

export function createCompletionInput(
  kind: CompletionKind,
  { id, content, runNumber }: Completion,
  displayContent: string,
): { message: UserMessage; delivery: AgentInputDelivery } {
  switch (kind) {
    case "job":
      return {
        message: createUserMessage({ content, provenance: { kind: "job_completion", jobId: id } }),
        delivery: { kind, displayContent, jobId: id },
      };
    case "subagent":
      return {
        message: createUserMessage({
          content,
          provenance: { kind: "subagent_completion", agentId: id, runNumber },
        }),
        delivery: { kind, displayContent, agentId: id },
      };
    case "user_task":
      return {
        message: createUserMessage({
          content,
          provenance: { kind: "user_task_completion", taskId: id },
        }),
        delivery: { kind, displayContent, taskId: id },
      };
  }
}

export function readCompletionId(delivery: AgentInputDelivery): string | undefined {
  switch (delivery.kind) {
    case "job":
      return delivery.jobId;
    case "subagent":
      return delivery.agentId;
    case "user_task":
      return delivery.taskId;
    default:
      return undefined;
  }
}
