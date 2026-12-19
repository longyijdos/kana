import path from "node:path";
import type { BackgroundJobOutputStream, BackgroundJobTerminalStatus } from "@/jobs";
import { errorCode } from "@/utils";
import { resolveWorkspaceDirectory, type WorkspacePath } from "./workspace-path";

const PROCESS_GROUP_POLL_MS = 25;
const TERMINATE_GRACE_MS = 500;
const KILL_GRACE_MS = 1_000;
const OUTPUT_DRAIN_MS = 100;
export const COMMAND_PROCESS_STOP_BUDGET_MS =
  TERMINATE_GRACE_MS + KILL_GRACE_MS + OUTPUT_DRAIN_MS + 400;

// Keep sudo from prompting on the TUI's raw terminal. It exits immediately
// when credentials are required instead of competing with the editor for input.
export const NON_INTERACTIVE_COMMAND_PREFIX = 'sudo() { command sudo -n "$@"; }\n';

export function resolveShell(shell: string | undefined): string {
  const value = shell ?? process.env.SHELL;
  return value && ["sh", "bash", "zsh"].includes(path.basename(value)) ? value : "bash";
}

export type CommandProcessResult = {
  status: BackgroundJobTerminalStatus;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
};

type CommandOutputSink = (stream: BackgroundJobOutputStream, text: string) => void;

export type StartCommandProcessOptions = {
  command: string;
  cwd: string;
  shell: string;
  prefix?: string;
  onOutput: CommandOutputSink;
};

export async function prepareCommandInvocation(
  root: string,
  args: { command: string; cwd?: string },
  signal: AbortSignal | undefined,
): Promise<{ command: string; cwd: WorkspacePath }> {
  if (signal?.aborted) {
    throw new Error("Command aborted.");
  }
  const command = args.command.trim();
  if (!command) {
    throw new Error("Command is required.");
  }
  const cwd = await resolveWorkspaceDirectory(root, args.cwd ?? ".");
  if (signal?.aborted) {
    throw new Error("Command aborted.");
  }
  return { command, cwd };
}

export type RunningCommandProcess = {
  readonly done: Promise<CommandProcessResult>;
  isStopping(): boolean;
  stop(reason: "timeout"): void;
  setOutputSink(sink: CommandOutputSink): void;
  attachSignal(signal: AbortSignal | undefined): () => void;
};

export type RunCommandProcessOptions = StartCommandProcessOptions & {
  timeoutMs?: number;
  signal?: AbortSignal;
};

export function startCommandProcess(options: StartCommandProcessOptions): RunningCommandProcess {
  const proc = Bun.spawn([options.shell, "-c", `${options.prefix ?? ""}${options.command}`], {
    cwd: options.cwd,
    env: process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  let onOutput = options.onOutput;
  let exited = false;
  let stopReason: "timeout" | "abort" | "failure" | undefined;
  let stopPromise: Promise<boolean> | undefined;
  let detachCurrentSignal = (): void => undefined;

  const requestStop = (reason: "timeout" | "abort" | "failure"): void => {
    if (exited || stopReason) {
      return;
    }
    stopReason = reason;
    stopPromise = terminateProcessGroup(proc);
  };

  const outputController = new AbortController();
  let outputFailure: { reason: unknown } | undefined;
  const emitOutput: CommandOutputSink = (stream, text) => {
    onOutput(stream, text);
  };
  const outputPromises = [
    readCommandOutput(proc.stdout, "stdout", emitOutput, outputController.signal),
    readCommandOutput(proc.stderr, "stderr", emitOutput, outputController.signal),
  ].map((output) =>
    output.catch((error) => {
      outputFailure ??= { reason: error };
      requestStop("failure");
    }),
  );

  const attachSignal = (signal: AbortSignal | undefined): (() => void) => {
    detachCurrentSignal();
    if (!signal) {
      detachCurrentSignal = (): void => undefined;
      return detachCurrentSignal;
    }
    const onAbort = (): void => requestStop("abort");
    const detach = (): void => {
      signal.removeEventListener("abort", onAbort);
      if (detachCurrentSignal === detach) {
        detachCurrentSignal = (): void => undefined;
      }
    };
    detachCurrentSignal = detach;
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    return detach;
  };

  const done = (async (): Promise<CommandProcessResult> => {
    let exitCode: number | null = null;
    let exitKnown = true;
    try {
      exitCode = await proc.exited;
    } catch {
      exitKnown = false;
      requestStop("failure");
    }
    exited = true;

    const quiescent = stopPromise ? await stopPromise : true;
    detachCurrentSignal();

    await Promise.race([Promise.allSettled(outputPromises), delay(OUTPUT_DRAIN_MS)]);
    outputController.abort();
    await Promise.all(outputPromises);
    if (outputFailure) {
      throw outputFailure.reason;
    }

    if (!exitKnown || !quiescent) {
      return {
        status: "unknown",
        exitCode,
        timedOut: stopReason === "timeout",
        aborted: stopReason === "abort",
      };
    }
    if (stopReason === "abort") {
      return { status: "cancelled", exitCode, timedOut: false, aborted: true };
    }
    if (stopReason === "timeout") {
      return { status: "failed", exitCode: null, timedOut: true, aborted: false };
    }
    return {
      status: exitCode === 0 ? "completed" : "failed",
      exitCode,
      timedOut: false,
      aborted: false,
    };
  })();

  return {
    done,
    isStopping: () => stopReason !== undefined,
    stop: (reason) => requestStop(reason),
    setOutputSink: (sink) => {
      onOutput = sink;
    },
    attachSignal,
  };
}

export async function runCommandProcess(
  options: RunCommandProcessOptions,
): Promise<CommandProcessResult> {
  const handle = startCommandProcess(options);
  const detachSignal = handle.attachSignal(options.signal);
  const timeout =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => handle.stop("timeout"), options.timeoutMs);
  try {
    return await handle.done;
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
    detachSignal();
  }
}

async function readCommandOutput(
  stream: ReadableStream<Uint8Array>,
  name: BackgroundJobOutputStream,
  onOutput: (stream: BackgroundJobOutputStream, text: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const text = decoder.decode(value, { stream: true });
      if (text) {
        onOutput(name, text);
      }
    }
    const remaining = decoder.decode();
    if (remaining) {
      onOutput(name, remaining);
    }
  } catch (error) {
    if (!signal.aborted) {
      throw error;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

async function terminateProcessGroup(proc: ReturnType<typeof Bun.spawn>): Promise<boolean> {
  signalProcessGroup(proc, "SIGTERM");
  if (await waitForProcessGroupExit(proc.pid, TERMINATE_GRACE_MS)) {
    return true;
  }
  signalProcessGroup(proc, "SIGKILL");
  return waitForProcessGroupExit(proc.pid, KILL_GRACE_MS);
}

function signalProcessGroup(proc: ReturnType<typeof Bun.spawn>, signal: NodeJS.Signals): void {
  try {
    process.kill(-proc.pid, signal);
  } catch {
    try {
      proc.kill(signal);
    } catch {
      // The process group may have exited between the liveness check and signal.
    }
  }
}

async function waitForProcessGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessGroupRunning(pid)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(PROCESS_GROUP_POLL_MS);
  }
  return true;
}

function isProcessGroupRunning(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
