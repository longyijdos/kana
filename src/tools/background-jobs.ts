import path from "node:path";
import { Type } from "typebox";

import type {
  BackgroundJobClient,
  BackgroundJobOutputChunk,
  BackgroundJobStatus,
  BackgroundJobSummary,
} from "@/jobs";
import { NON_INTERACTIVE_COMMAND_PREFIX, resolveShell, runCommandProcess } from "./command-process";
import { strictObject } from "./strict-object";
import type { Tool } from "./tool";
import { resolveWorkspaceDirectory } from "./workspace-path";

const MAX_WAIT_MS = 30_000;
const MAX_KILL_REASON_CHARS = 500;

const jobStatusSchema = Type.Union([
  Type.Literal("running"),
  Type.Literal("stopping"),
  Type.Literal("completed"),
  Type.Literal("failed"),
  Type.Literal("cancelled"),
  Type.Literal("unknown"),
]);
const jobSummarySchema = Type.Object({
  id: Type.String(),
  kind: Type.String(),
  label: Type.String(),
  cwd: Type.Optional(Type.String()),
  status: jobStatusSchema,
  startedAt: Type.String({ format: "date-time" }),
  finishedAt: Type.Optional(Type.String({ format: "date-time" })),
  exitCode: Type.Union([Type.Number(), Type.Null()]),
});

const jobStartParameters = strictObject({
  command: Type.String({ description: "Command to execute in the background." }),
  cwd: Type.Optional(
    Type.String({
      default: ".",
      description: "Working directory, relative to the workspace root or absolute.",
    }),
  ),
  timeoutMs: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 10 * 60 * 1000,
      description: "Command timeout in milliseconds. No timeout by default.",
    }),
  ),
});
const jobListParameters = strictObject({});
const jobOutputParameters = strictObject({
  jobId: Type.String({ minLength: 1, description: "Stable Background Job ID." }),
  waitMs: Type.Optional(
    Type.Integer({
      minimum: 0,
      maximum: MAX_WAIT_MS,
      default: 0,
      description:
        "Wait up to this many milliseconds for new output or a terminal state. A timeout does not stop the Job.",
    }),
  ),
});
const jobKillParameters = strictObject({
  jobId: Type.String({ minLength: 1, description: "Stable Background Job ID." }),
  reason: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: MAX_KILL_REASON_CHARS,
      description: "Optional reason for stopping the Job.",
    }),
  ),
});

type JobStartResult = {
  jobId: string;
  status: BackgroundJobStatus;
};

type JobOutputResult = {
  status: BackgroundJobStatus;
  chunks: readonly BackgroundJobOutputChunk[];
  droppedBytes: number;
  waitTimedOut: boolean;
  exitCode: number | null;
};

type JobKillResult = {
  status: BackgroundJobStatus;
  exitCode: number | null;
};

export function createJobStartTool(
  jobs: BackgroundJobClient,
  options: { root?: string; shell?: string } = {},
): Tool<typeof jobStartParameters, JobStartResult> {
  const root = path.resolve(options.root ?? process.cwd());
  const shell = resolveShell(options.shell);
  return {
    name: "job_start",
    description:
      "Start a session-owned background shell command and return immediately with its Job ID and launch status. Pass a foreground command without a trailing `&`; the command continues running after this call returns, and completion is delivered back to the parent Agent automatically, even after you end your turn. When you have no other independent work to do while waiting for it, reply briefly and end your turn without calling more tools—do not poll for status or output solely to detect completion.",
    parameters: jobStartParameters,
    outputSchema: Type.Object({
      jobId: Type.String(),
      status: jobStatusSchema,
    }),
    execute: async (args, context) => {
      if (context.signal?.aborted) {
        throw new Error("Command aborted.");
      }
      const command = args.command.trim();
      if (!command) {
        throw new Error("Command is required.");
      }
      const cwd = await resolveWorkspaceDirectory(root, args.cwd ?? ".");
      if (context.signal?.aborted) {
        throw new Error("Command aborted.");
      }
      const job = jobs.start({
        kind: "shell",
        label: command,
        cwd: cwd.relativePath,
        run: async ({ signal, write }) => {
          const result = await runCommandProcess({
            command,
            cwd: cwd.absolutePath,
            shell,
            prefix: NON_INTERACTIVE_COMMAND_PREFIX,
            timeoutMs: args.timeoutMs,
            signal,
            onOutput: write,
          });
          return { status: result.status, exitCode: result.exitCode };
        },
      });
      const result: JobStartResult = {
        jobId: job.id,
        status: job.status,
      };
      return { content: JSON.stringify(result, null, 2), result };
    },
  };
}

export function createJobListTool(
  jobs: BackgroundJobClient,
): Tool<typeof jobListParameters, BackgroundJobSummary[]> {
  return {
    name: "job_list",
    description:
      "List Background Jobs owned by the current session, including active and recently completed Jobs.",
    parameters: jobListParameters,
    outputSchema: Type.Array(jobSummarySchema),
    execution: { concurrency: "parallel" },
    execute: () => {
      const result = jobs.list();
      for (const job of result) {
        if (job.status !== "running" && job.status !== "stopping") {
          jobs.observe(job.id);
        }
      }
      return { content: JSON.stringify({ jobs: result }, null, 2), result };
    },
  };
}

export function createJobOutputTool(
  jobs: BackgroundJobClient,
): Tool<typeof jobOutputParameters, JobOutputResult> {
  return {
    name: "job_output",
    description:
      "Read currently unseen retained output from a Background Job. Repeated calls continue from the session's Agent cursor. Completed Jobs notify the parent Agent automatically, even after you end your turn, so do not poll job_output solely to detect completion. Use waitMs only for a brief one-off check for immediate output (for example, startup logs); if the Job is still running and you have no other independent work, end your turn and wait for the completion notification.",
    parameters: jobOutputParameters,
    outputSchema: Type.Object({
      status: jobStatusSchema,
      chunks: Type.Array(
        Type.Object({
          stream: Type.Union([Type.Literal("stdout"), Type.Literal("stderr")]),
          text: Type.String(),
        }),
      ),
      droppedBytes: Type.Number(),
      waitTimedOut: Type.Boolean(),
      exitCode: Type.Union([Type.Number(), Type.Null()]),
    }),
    execution: { concurrency: "parallel", deadlineMs: MAX_WAIT_MS + 1_000 },
    execute: async (args, context) => {
      const snapshot = await jobs.read(args.jobId, {
        waitMs: args.waitMs,
        signal: context.signal,
      });
      const result: JobOutputResult = {
        status: snapshot?.status ?? "unknown",
        chunks: snapshot?.chunks ?? [],
        droppedBytes: snapshot?.droppedBytes ?? 0,
        waitTimedOut: snapshot?.waitTimedOut ?? false,
        exitCode: snapshot?.exitCode ?? null,
      };
      return {
        content: formatJobOutput(result),
        result,
        isError: snapshot === undefined,
      };
    },
  };
}

export function createJobKillTool(
  jobs: BackgroundJobClient,
): Tool<typeof jobKillParameters, JobKillResult> {
  return {
    name: "job_kill",
    description:
      "Stop a Background Job owned by the current session and wait for its process group to become quiescent.",
    parameters: jobKillParameters,
    outputSchema: Type.Object({
      status: jobStatusSchema,
      exitCode: Type.Union([Type.Number(), Type.Null()]),
    }),
    execute: async (args) => {
      const summary = await jobs.kill(args.jobId, {
        source: "tool",
        reason: args.reason,
      });
      const result: JobKillResult = {
        status: summary?.status ?? "unknown",
        exitCode: summary?.exitCode ?? null,
      };
      return {
        content: JSON.stringify(result, null, 2),
        result,
        isError: summary === undefined,
      };
    },
  };
}

function formatJobOutput(snapshot: JobOutputResult): string {
  const output = formatOutputChunks(snapshot.chunks);
  const lines = [
    `status: ${snapshot.status}`,
    `exitCode: ${snapshot.exitCode}`,
    `droppedBytes: ${snapshot.droppedBytes}`,
    `waitTimedOut: ${snapshot.waitTimedOut}`,
  ];
  if (snapshot.status === "running" || snapshot.status === "stopping") {
    lines.push(
      "note: This Job is still active and will notify you automatically when it finishes, even after you end your turn. Do not poll job_output; end your turn if you have no other independent work.",
    );
  }
  lines.push("", output || "(no new output)");
  return lines.join("\n");
}

function formatOutputChunks(chunks: readonly BackgroundJobOutputChunk[]): string {
  let output = "";
  let currentStream: BackgroundJobOutputChunk["stream"] | undefined;
  for (const chunk of chunks) {
    if (chunk.stream !== currentStream) {
      currentStream = chunk.stream;
      if (output && !output.endsWith("\n")) {
        output += "\n";
      }
      output += `${currentStream}:\n`;
    }
    output += chunk.text;
  }
  return output;
}
