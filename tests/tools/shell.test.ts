import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { BackgroundJobManager } from "../../src/jobs";
import { createShellTool } from "../../src/tools/shell";
import { validateToolArguments } from "../../src/tools/validation";
import {
  createToolContext,
  createWorkspaceToolFixture,
  expectToolResult,
} from "./workspace-fixture";

const { cleanupTempRoots, createTempRoot } = createWorkspaceToolFixture();

describe("shell tool", () => {
  afterEach(cleanupTempRoots);

  test("bounds command timeouts inside its own execution deadline", () => {
    const shell = createShellTool();
    const deadlineMs = shell.execution?.deadlineMs;

    expect(deadlineMs).toBe(302_000);
    expect(shell.parameters.properties.timeoutMs).toMatchObject({
      description: expect.stringContaining("Defaults to 30000"),
    });
    expect(() => validateToolArguments(shell, { command: "echo hi", timeoutMs: 301_000 })).toThrow(
      "must be <= 300000",
    );
    expect(validateToolArguments(shell, { command: "echo hi", timeoutMs: 300_000 })).toMatchObject({
      timeoutMs: 300_000,
    });
  });

  test("uses a configured timeout ceiling for both validation and execution", async () => {
    const shell = createShellTool({ maxTimeoutMs: 1_800_000 });
    const command = "printf built; exit 7";
    expect(shell.execution?.deadlineMs).toBe(1_802_000);
    expect(() => validateToolArguments(shell, { command, timeoutMs: 1_800_001 })).toThrow(
      "must be <= 1800000",
    );
    const args = validateToolArguments(shell, { command, timeoutMs: 1_800_000 });
    const result = await shell.execute(args, createToolContext());

    expectToolResult(result);
    expect(result.result).toMatchObject({ exitCode: 7, stdout: "built", timedOut: false });
  });

  test("runs a command inside the workspace", async () => {
    const root = await createTempRoot();
    await writeFile(path.join(root, "notes.txt"), "hello\n");
    const shell = createShellTool({ root });
    const result = await shell.execute(
      {
        command: "cat notes.txt",
      },
      createToolContext(),
    );

    expectToolResult(result);
    expect(result.result).toEqual({
      exitCode: 0,
      stdout: "hello\n",
      stderr: "",
      timedOut: false,
    });
    expect(result.content).toBe("exitCode: 0\ntimedOut: false\n\nstdout:\nhello\n\n\nstderr:\n");
    expect(result.isError).toBe(false);
  });

  test("preserves non-zero command exits without marking the tool as an error", async () => {
    const root = await createTempRoot();
    const shell = createShellTool({ root });
    const result = await shell.execute(
      {
        command: "printf command-failed >&2; exit 7",
      },
      createToolContext(),
    );

    expectToolResult(result);
    expect(result.result).toMatchObject({
      exitCode: 7,
      stderr: "command-failed",
      timedOut: false,
    });
    expect(result.isError).toBe(false);
  });

  test("streams stdout before the command completes", async () => {
    const root = await createTempRoot();
    const updates: unknown[] = [];
    const shell = createShellTool({ root });
    let completed = false;
    const execution = Promise.resolve(
      shell.execute(
        {
          command: "printf start; sleep 1; printf end",
        },
        createToolContext(updates),
      ),
    ).finally(() => {
      completed = true;
    });

    await waitForCondition(() => updates.length > 0);

    expect(completed).toBe(false);
    expect(updates[0]).toEqual({
      stdout: "start",
      stderr: "",
    });

    const result = await execution;

    expectToolResult(result);
    expect(result.result).toMatchObject({
      exitCode: 0,
      stdout: "startend",
    });
  });

  test("streams stderr output", async () => {
    const root = await createTempRoot();
    const updates: unknown[] = [];
    const shell = createShellTool({ root });
    const result = await shell.execute(
      {
        command: "printf problem >&2",
      },
      createToolContext(updates),
    );

    expectToolResult(result);
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.at(-1)).toMatchObject({
      stderr: "problem",
    });
  });

  test("preserves complete final output and bounds live updates to a trailing snapshot", async () => {
    const root = await createTempRoot();
    const updates: unknown[] = [];
    const shell = createShellTool({ root });
    const fullStdout = `prefix-${"x".repeat(25_000)}-suffix`;
    const result = await shell.execute(
      {
        command: `printf %s ${shellQuote(fullStdout)}`,
      },
      createToolContext(updates),
    );

    expectToolResult(result);
    expect(result.result.stdout).toBe(fullStdout);
    expect(result.result).not.toHaveProperty("stdoutTruncated");
    expect(result.result).not.toHaveProperty("stderrTruncated");
    expect(updates.at(-1)).toMatchObject({
      stdout: fullStdout.slice(-20_000),
    });
    expect(updates.at(-1)).not.toHaveProperty("stdoutTruncated");
    expect(updates.at(-1)).not.toHaveProperty("stderrTruncated");
  });

  test("runs commands with stdin disconnected", async () => {
    const root = await createTempRoot();
    const shell = createShellTool({ root });
    const result = await shell.execute(
      {
        command: 'if read -t 1 value; then printf "read:%s" "$value"; else printf no-stdin; fi',
      },
      createToolContext(),
    );

    expectToolResult(result);
    expect(result.result).toMatchObject({
      exitCode: 0,
      stdout: "no-stdin",
    });
  });

  test("makes sudo non-interactive by default", async () => {
    const root = await createTempRoot();
    const sudoPath = path.join(root, "sudo");
    await writeFile(
      sudoPath,
      ["#!/usr/bin/env bash", 'printf "%s\\n" "$@" > sudo-args.txt', "printf fake-sudo", ""].join(
        "\n",
      ),
    );
    await chmod(sudoPath, 0o755);
    const shell = createShellTool({ root });
    const result = await shell.execute(
      {
        command: `PATH=${shellQuote(root)}:$PATH sudo id`,
      },
      createToolContext(),
    );

    expectToolResult(result);
    expect(result.result).toMatchObject({
      exitCode: 0,
      stdout: "fake-sudo",
    });
    expect(await readFile(path.join(root, "sudo-args.txt"), "utf8")).toBe("-n\nid\n");
  });

  test("can run commands through a configured shell", async () => {
    const root = await createTempRoot();
    const shellPath = path.join(root, "bash");
    await writeFile(
      shellPath,
      [
        "#!/usr/bin/env bash",
        "export KANA_CUSTOM_SHELL=from-custom-shell",
        'exec bash "$@"',
        "",
      ].join("\n"),
    );
    await chmod(shellPath, 0o755);
    const shell = createShellTool({ root, shell: shellPath });
    const result = await shell.execute(
      {
        command: 'printf %s "$KANA_CUSTOM_SHELL"',
      },
      createToolContext(),
    );

    expectToolResult(result);
    expect(result.result).toMatchObject({
      exitCode: 0,
      stdout: "from-custom-shell",
    });
  });

  test("runs with bash when SHELL selects an unsupported interpreter", async () => {
    const root = await createTempRoot();
    const previousShell = process.env.SHELL;
    try {
      process.env.SHELL = "/usr/bin/fish";
      const shell = createShellTool({ root });
      const result = await shell.execute(
        { command: 'printf %s "$BASH_VERSION"' },
        createToolContext(),
      );

      expectToolResult(result);
      expect(result.result.exitCode).toBe(0);
      expect(result.result.stdout).toMatch(/^\d+\./);
      expect(result.isError).toBe(false);
    } finally {
      if (previousShell === undefined) {
        delete process.env.SHELL;
      } else {
        process.env.SHELL = previousShell;
      }
    }
  });

  test("inherits environment variables added after process startup", async () => {
    const root = await createTempRoot();
    const envName = `KANA_TEST_SHELL_RUNTIME_${process.pid}`;
    const previous = process.env[envName];
    process.env[envName] = "from-runtime";

    try {
      const shell = createShellTool({ root });
      const result = await shell.execute(
        {
          command: `printf %s "$${envName}"`,
        },
        createToolContext(),
      );

      expectToolResult(result);
      expect(result.result).toMatchObject({
        exitCode: 0,
        stdout: "from-runtime",
      });
    } finally {
      if (previous === undefined) {
        delete process.env[envName];
      } else {
        process.env[envName] = previous;
      }
    }
  });

  test("runs from a workspace subdirectory", async () => {
    const root = await createTempRoot();
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src", "notes.txt"), "hello\n");
    const shell = createShellTool({ root });
    const result = await shell.execute(
      {
        command: "cat notes.txt",
        cwd: "src",
      },
      createToolContext(),
    );

    expectToolResult(result);
    expect(result.result).toMatchObject({
      stdout: "hello\n",
    });
  });

  test("allows shell control operators", async () => {
    const root = await createTempRoot();
    await writeFile(path.join(root, "notes.txt"), "hello\n");
    const shell = createShellTool({ root });
    const result = await shell.execute(
      {
        command: "cat notes.txt; printf done",
      },
      createToolContext(),
    );

    expectToolResult(result);
    expect(result.result).toMatchObject({
      exitCode: 0,
      stdout: "hello\ndone",
    });
  });

  test("allows arbitrary commands", async () => {
    const root = await createTempRoot();
    const filePath = path.join(root, "notes.txt");
    await writeFile(filePath, "hello\n");
    const shell = createShellTool({ root });
    const result = await shell.execute(
      {
        command: "rm notes.txt",
      },
      createToolContext(),
    );

    expectToolResult(result);
    expect(result.result).toMatchObject({
      exitCode: 0,
    });
    await expect(readFile(filePath, "utf8")).rejects.toThrow();
  });

  test("allows git history-changing commands", async () => {
    const root = await createTempRoot();
    const shell = createShellTool({ root });
    const result = await shell.execute(
      {
        command: "git reset --hard",
      },
      createToolContext(),
    );

    expectToolResult(result);
    expect(result.result).toMatchObject({
      exitCode: 128,
      timedOut: false,
    });
    expect(result.isError).toBe(false);
  });

  test("accepts cwd outside the workspace", async () => {
    const root = await createTempRoot();
    const outside = await createTempRoot();
    await writeFile(path.join(outside, "notes.txt"), "outside\n");
    const shell = createShellTool({ root });
    const result = await shell.execute(
      {
        command: "cat notes.txt",
        cwd: outside,
      },
      createToolContext(),
    );

    expectToolResult(result);
    expect(result.result).toMatchObject({
      stdout: "outside\n",
    });
  });

  test("allows redirected raw background processes to outlive shell exit", async () => {
    const root = await createTempRoot();
    const shell = createShellTool({ root });
    const pids: number[] = [];

    try {
      const okPidPath = path.join(root, "ok.pid");
      const okResult = await shell.execute(
        {
          command: `sleep 30 >/dev/null 2>&1 & printf %s "$!" > ${shellQuote(okPidPath)}; printf foreground`,
          timeoutMs: 5_000,
        },
        createToolContext(),
      );
      expectToolResult(okResult);
      expect(okResult.result).toMatchObject({
        exitCode: 0,
        stdout: "foreground",
        timedOut: false,
      });
      const okPid = Number(await readFile(okPidPath, "utf8"));
      pids.push(okPid);
      expect(isProcessRunning(okPid)).toBe(true);

      const nonZeroPidPath = path.join(root, "nonzero.pid");
      const nonZeroResult = await shell.execute(
        {
          command: `sleep 30 >/dev/null 2>&1 & printf %s "$!" > ${shellQuote(nonZeroPidPath)}; exit 7`,
          timeoutMs: 5_000,
        },
        createToolContext(),
      );
      expectToolResult(nonZeroResult);
      expect(nonZeroResult.result).toMatchObject({
        exitCode: 7,
        timedOut: false,
      });
      const nonZeroPid = Number(await readFile(nonZeroPidPath, "utf8"));
      pids.push(nonZeroPid);
      expect(isProcessRunning(nonZeroPid)).toBe(true);
    } finally {
      for (const pid of pids) {
        terminateTestProcess(pid);
      }
    }
  });

  test("returns after the drain window when a background child keeps pipes open", async () => {
    const root = await createTempRoot();
    const pidPath = path.join(root, "pipe.pid");
    const shell = createShellTool({ root });
    let pid: number | undefined;

    try {
      const startedAt = Date.now();
      const result = await shell.execute(
        {
          command: `sleep 30 & printf %s "$!" > ${shellQuote(pidPath)}; printf foreground`,
          timeoutMs: 5_000,
        },
        createToolContext(),
      );
      const elapsedMs = Date.now() - startedAt;

      expectToolResult(result);
      expect(result.result).toMatchObject({
        exitCode: 0,
        stdout: "foreground",
        timedOut: false,
      });
      expect(elapsedMs).toBeLessThan(2_000);
      pid = Number(await readFile(pidPath, "utf8"));
      expect(isProcessRunning(pid)).toBe(true);
    } finally {
      if (pid !== undefined) {
        terminateTestProcess(pid);
      }
    }
  });

  test("timeout terminates background children in the command process group", async () => {
    const root = await createTempRoot();
    const pidPath = path.join(root, "timeout.pid");
    const shell = createShellTool({ root });
    const result = await shell.execute(
      {
        command: `sleep 30 & printf %s "$!" > ${shellQuote(pidPath)}; wait`,
        timeoutMs: 100,
      },
      createToolContext(),
    );

    expectToolResult(result);
    expect(result.result).toMatchObject({
      exitCode: null,
      timedOut: true,
    });
    expect(result.isError).toBe(true);
    const pid = Number(await readFile(pidPath, "utf8"));
    await waitForCondition(() => !isProcessRunning(pid));
  });

  test("cancellation terminates background children in the command process group", async () => {
    const root = await createTempRoot();
    const pidPath = path.join(root, "background.pid");
    const shell = createShellTool({ root });
    const controller = new AbortController();
    const execution = shell.execute(
      {
        command: `sleep 30 & printf %s "$!" > ${shellQuote(pidPath)}; wait`,
      },
      {
        ...createToolContext(),
        signal: controller.signal,
      },
    );

    await waitForCondition(() => existsSync(pidPath));
    controller.abort();

    await expect(execution).rejects.toThrow("Command aborted.");
    const pid = Number(await readFile(pidPath, "utf8"));
    await waitForCondition(() => !isProcessRunning(pid));
  });

  test("reports timeouts", async () => {
    const root = await createTempRoot();
    const shell = createShellTool({ root });
    const result = await shell.execute(
      {
        command: "find .",
        timeoutMs: 1,
      },
      createToolContext(),
    );

    expectToolResult(result);
    expect(result.result).toMatchObject({
      exitCode: null,
      timedOut: true,
    });
    expect(result.isError).toBe(true);
  });

  test("moves a timed-out foreground command to a background Job and preserves output boundaries", async () => {
    const root = await createTempRoot();
    const manager = new BackgroundJobManager();
    const jobs = manager.bind(manager.createOwner("session-a"), { maxConcurrent: 2 });
    const shell = createShellTool({ root, backgroundJobs: jobs });
    const foregroundController = new AbortController();

    try {
      const result = await shell.execute(
        {
          command: "printf before; sleep 0.25; printf after",
          timeoutMs: 80,
        },
        {
          ...createToolContext(),
          signal: foregroundController.signal,
        },
      );

      expectToolResult(result);
      const jobId = result.result.backgroundJobId;
      expect(jobId).toBeDefined();
      expect(jobId).toStartWith("job_");
      expect(result.result).toEqual({
        exitCode: null,
        stdout: "before",
        stderr: "",
        timedOut: false,
        backgroundJobId: jobId,
      });
      expect(result.isError).toBe(false);
      expect(result.content).toStartWith(`status: backgrounded\nbackgroundJobId: ${jobId}\n`);
      expect(result.content).not.toContain("timedOut:");
      expect(result.content).not.toContain("job_output");
      expect(result.content).not.toContain("job_kill");

      // Aborting the finished foreground turn must not cancel the handed-off Job.
      foregroundController.abort();

      let unreadOutput = "";
      for (;;) {
        const snapshot = await jobs.read(jobId!, { waitMs: 1_000 });
        expect(snapshot).toBeDefined();
        unreadOutput += snapshot!.chunks.map((chunk) => chunk.text).join("");
        if (snapshot!.status !== "running" && snapshot!.status !== "stopping") {
          break;
        }
      }

      expect(unreadOutput).toBe("after");
      expect(
        jobs
          .peek(jobId!)
          .chunks.map((chunk) => chunk.text)
          .join(""),
      ).toBe("beforeafter");
      expect(jobs.list()[0]).toMatchObject({ id: jobId, status: "completed", exitCode: 0 });
    } finally {
      await manager.close();
    }
  });

  test("falls back to stopping on timeout for nested codemode calls and full Job capacity", async () => {
    const root = await createTempRoot();
    const manager = new BackgroundJobManager();
    const jobs = manager.bind(manager.createOwner("session-a"), { maxConcurrent: 1 });
    const shell = createShellTool({ root, backgroundJobs: jobs });

    try {
      const nestedPidPath = path.join(root, "nested.pid");
      const nestedResult = await shell.execute(
        {
          command: `sleep 30 & printf %s "$!" > ${shellQuote(nestedPidPath)}; wait`,
          timeoutMs: 80,
        },
        {
          ...createToolContext(),
          parentToolCallId: "run_code_1",
        },
      );
      expectToolResult(nestedResult);
      expect(nestedResult.result).toMatchObject({ exitCode: null, timedOut: true });
      expect(nestedResult.result.backgroundJobId).toBeUndefined();
      expect(nestedResult.isError).toBe(true);
      expect(jobs.list()).toEqual([]);
      const nestedPid = Number(await readFile(nestedPidPath, "utf8"));
      await waitForCondition(() => !isProcessRunning(nestedPid));

      // Fill the single concurrent Job slot, then verify timeout falls back to stopping.
      const firstResult = await shell.execute(
        { command: "sleep 30", timeoutMs: 40 },
        createToolContext(),
      );
      expectToolResult(firstResult);
      expect(firstResult.result.backgroundJobId).toBeDefined();

      const fullPidPath = path.join(root, "full.pid");
      const fullResult = await shell.execute(
        {
          command: `sleep 30 & printf %s "$!" > ${shellQuote(fullPidPath)}; wait`,
          timeoutMs: 80,
        },
        createToolContext(),
      );
      expectToolResult(fullResult);
      expect(fullResult.result).toMatchObject({ exitCode: null, timedOut: true });
      expect(fullResult.result.backgroundJobId).toBeUndefined();
      expect(fullResult.isError).toBe(true);
      const fullPid = Number(await readFile(fullPidPath, "utf8"));
      await waitForCondition(() => !isProcessRunning(fullPid));
    } finally {
      await manager.close();
    }
  });

  test("cancellation still aborts instead of moving to a background Job", async () => {
    const root = await createTempRoot();
    const pidPath = path.join(root, "aborted.pid");
    const manager = new BackgroundJobManager();
    const jobs = manager.bind(manager.createOwner("session-a"), { maxConcurrent: 1 });
    const shell = createShellTool({ root, backgroundJobs: jobs });
    const controller = new AbortController();

    try {
      const execution = shell.execute(
        {
          command: `sleep 30 & printf %s "$!" > ${shellQuote(pidPath)}; wait`,
          timeoutMs: 5_000,
        },
        {
          ...createToolContext(),
          signal: controller.signal,
        },
      );
      await waitForCondition(() => existsSync(pidPath));
      controller.abort();

      await expect(execution).rejects.toThrow("Command aborted.");
      expect(jobs.list()).toEqual([]);
      const pid = Number(await readFile(pidPath, "utf8"));
      await waitForCondition(() => !isProcessRunning(pid));
    } finally {
      await manager.close();
    }
  });
});

async function waitForCondition(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  throw new Error("Timed out waiting for condition.");
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function terminateTestProcess(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Process already exited.
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
