import { describe, expect, test } from "bun:test";
import { BackgroundJobManager, type BackgroundJobTerminalStatus } from "@/jobs";
import { createJobKillTool, createJobListTool, createJobOutputTool } from "@/tools";
import type { ToolResult } from "../../src/tools/tool";
import { deferred, waitFor } from "../helpers/async-control";

type ProducerResult = {
  status: BackgroundJobTerminalStatus;
  exitCode: number | null;
};

describe("Background Job tools", () => {
  test("lists Jobs and reads all unseen output", async () => {
    const manager = new BackgroundJobManager();
    const jobs = manager.bind(manager.createOwner("session-a"), { maxConcurrent: 1 });
    const completion = deferred<ProducerResult>();
    const job = jobs.start({
      kind: "test",
      label: "stream",
      run: ({ write }) => {
        write("stdout", "alpha\n");
        write("stderr", "beta\n");
        return completion.promise;
      },
    });
    const listTool = createJobListTool(jobs);
    const outputTool = createJobOutputTool(jobs);

    expect(outputTool.description.toLowerCase()).toContain("notify the parent agent automatically");
    expect(outputTool.description.toLowerCase()).toContain("solely to detect completion");

    const listed = await listTool.execute({}, createToolContext());
    expectToolResult(listed);
    expect(listed.result).toMatchObject([{ id: job.id, status: "running" }]);
    const first = await outputTool.execute({ jobId: job.id }, createToolContext());
    expectToolResult(first);
    expect(first.content).toContain("status: running");
    expect(first.content).toContain("end your turn");
    expect(first.content).toContain("stdout:\nalpha\n");
    expect(first.content).toContain("stderr:\nbeta\n");
    expect(first.result).toEqual({
      status: "running",
      chunks: [
        { stream: "stdout", text: "alpha\n" },
        { stream: "stderr", text: "beta\n" },
      ],
      droppedBytes: 0,
      waitTimedOut: false,
      exitCode: null,
    });
    expect(first.content).not.toContain("jobId:");
    const second = await outputTool.execute({ jobId: job.id }, createToolContext());
    expectToolResult(second);
    expect(second.content).toContain("(no new output)");

    completion.resolve({ status: "completed", exitCode: 0 });
    await waitFor(() => jobs.list()[0]?.status === "completed");
    expect(jobs.context()).toHaveLength(1);
    await listTool.execute({}, createToolContext());
    expect(jobs.context()).toEqual([]);
    await manager.close();
  });

  test("kills active Jobs and reports unknown IDs as tool errors", async () => {
    const manager = new BackgroundJobManager();
    const jobs = manager.bind(manager.createOwner("session-a"), { maxConcurrent: 1 });
    const job = jobs.start({
      kind: "test",
      label: "until cancelled",
      run: ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve({ status: "cancelled", exitCode: null }), {
            once: true,
          });
        }),
    });
    const killTool = createJobKillTool(jobs);
    const outputTool = createJobOutputTool(jobs);

    const killed = await killTool.execute(
      { jobId: job.id, reason: "No longer needed." },
      createToolContext(),
    );
    expectToolResult(killed);
    expect(killed.result).toEqual({ status: "cancelled", exitCode: null });
    expect(JSON.parse(killed.content)).toEqual(killed.result);
    expect(killed.isError).toBe(false);
    expect(jobs.context()).toEqual([]);

    const unknown = await outputTool.execute(
      { jobId: "job_missing", waitMs: 0 },
      createToolContext(),
    );
    expectToolResult(unknown);
    expect(unknown.result).toEqual({
      status: "unknown",
      chunks: [],
      droppedBytes: 0,
      waitTimedOut: false,
      exitCode: null,
    });
    expect(unknown.isError).toBe(true);

    const missingKill = await killTool.execute({ jobId: "job_missing" }, createToolContext());
    expectToolResult(missingKill);
    expect(missingKill.result).toEqual({ status: "unknown", exitCode: null });
    expect(missingKill.isError).toBe(true);
    await manager.close();
  });

  test("returns a known Job with an unknown process outcome without a tool error", async () => {
    const manager = new BackgroundJobManager();
    const jobs = manager.bind(manager.createOwner("session-a"), { maxConcurrent: 1 });
    const job = jobs.start({
      kind: "test",
      label: "unconfirmed outcome",
      run: async ({ write }) => {
        write("stderr", "Process group did not settle.\n");
        return { status: "unknown", exitCode: 1 };
      },
    });
    await waitFor(() => jobs.list()[0]?.status === "unknown");

    const output = await createJobOutputTool(jobs).execute({ jobId: job.id }, createToolContext());
    expectToolResult(output);
    expect(output.isError).toBe(false);
    expect(output.result).toMatchObject({
      status: "unknown",
      chunks: [{ stream: "stderr", text: "Process group did not settle.\n" }],
      exitCode: 1,
    });

    const killed = await createJobKillTool(jobs).execute({ jobId: job.id }, createToolContext());
    expectToolResult(killed);
    expect(killed.isError).toBe(false);
    expect(killed.result).toEqual({ status: "unknown", exitCode: 1 });
    await manager.close();
  });
});

function createToolContext() {
  return {
    toolCallId: "call-1",
    update: () => {},
    signal: new AbortController().signal,
  };
}

function expectToolResult<T>(value: unknown): asserts value is ToolResult<T> {
  expect(value).toBeObject();
  expect(value).toHaveProperty("content");
  expect(value).toHaveProperty("result");
}
