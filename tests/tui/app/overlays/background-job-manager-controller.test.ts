import { describe, expect, test } from "bun:test";
import { BackgroundJobManager } from "@/jobs";
import { AppLayout } from "../../../../src/tui/app/app-layout";
import { BottomAreaController } from "../../../../src/tui/app/bottom-area-controller";
import { BackgroundJobManagerController } from "../../../../src/tui/app/overlays/background-job-manager-controller";
import { Editor, Transcript } from "../../../../src/tui/components";
import { stripAnsi } from "../../../../src/tui/render";
import { deferred, waitFor } from "../../../helpers/async-control";
import { createTuiStub } from "../app-fixture";

describe("background Job manager controller", () => {
  test("opens with terminal Jobs without acknowledging their completion", async () => {
    const jobManager = new BackgroundJobManager();
    const jobs = jobManager.bind(jobManager.createOwner("session-a"), { maxConcurrent: 1 });
    const job = jobs.start({
      kind: "shell",
      label: "completed build",
      run: async () => ({ status: "completed", exitCode: 0 }),
    });
    await waitFor(() => jobs.list()[0]?.status === "completed");

    const editor = new Editor({ model: "test-model" });
    const layout = new AppLayout({ main: new Transcript(), bottom: editor });
    const tui = createTuiStub();
    const controller = new BackgroundJobManagerController({
      editor,
      bottomArea: new BottomAreaController({ layout, tui, fallback: editor }),
      tui,
      getJobs: () => jobs,
      showError: () => {},
      onClose: () => {},
    });

    controller.open();

    const rendered = stripAnsi(tui.getFocus()?.render(100).join("\n") ?? "");
    expect(rendered).toContain("completed");
    expect(rendered).toContain("output tail (non-consuming)");
    expect(jobs.context()).toMatchObject([{ id: job.id, status: "completed" }]);

    controller.close();
    await jobManager.close();
  });

  test("refreshes a terminal completion without consuming it while open", async () => {
    const jobManager = new BackgroundJobManager();
    const jobs = jobManager.bind(jobManager.createOwner("session-a"), { maxConcurrent: 1 });
    const completion = deferred<{ status: "completed"; exitCode: number }>();
    const job = jobs.start({
      kind: "shell",
      label: "delayed build",
      run: () => completion.promise,
    });
    const editor = new Editor({ model: "test-model" });
    const layout = new AppLayout({ main: new Transcript(), bottom: editor });
    const tui = createTuiStub();
    const controller = new BackgroundJobManagerController({
      editor,
      bottomArea: new BottomAreaController({ layout, tui, fallback: editor }),
      tui,
      getJobs: () => jobs,
      showError: () => {},
      onClose: () => {},
    });

    controller.open();
    expect(stripAnsi(tui.getFocus()?.render(100).join("\n") ?? "")).toContain("running");

    completion.resolve({ status: "completed", exitCode: 0 });
    await waitFor(() =>
      stripAnsi(tui.getFocus()?.render(100).join("\n") ?? "").includes("completed"),
    );

    expect(jobs.context()).toMatchObject([{ id: job.id, status: "completed" }]);
    controller.close();
    await jobManager.close();
  });

  test("peeks without consuming output, stops active work, and restores the editor", async () => {
    const jobManager = new BackgroundJobManager();
    const jobs = jobManager.bind(jobManager.createOwner("session-a"), { maxConcurrent: 1 });
    const job = jobs.start({
      kind: "shell",
      label: "bun run dev",
      run: ({ signal, write }) => {
        write("stdout", "server ready\n");
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve({ status: "cancelled", exitCode: null }), {
            once: true,
          });
        });
      },
    });
    const editor = new Editor({ model: "test-model" });
    const layout = new AppLayout({ main: new Transcript(), bottom: editor });
    const tui = createTuiStub();
    const errors: unknown[] = [];
    const notices: Array<{ text: string; tone?: "error" | "muted" }> = [];
    let closes = 0;
    const controller = new BackgroundJobManagerController({
      editor,
      bottomArea: new BottomAreaController({ layout, tui, fallback: editor }),
      tui,
      getJobs: () => jobs,
      showError: (error) => errors.push(error),
      showNotice: (text, tone) => notices.push({ text, tone }),
      onClose: () => {
        closes += 1;
      },
    });

    controller.open();
    expect(stripAnsi(tui.getFocus()?.render(100).join("\n") ?? "")).toContain("server ready");
    expect((await jobs.read(job.id))?.chunks).toEqual([
      { stream: "stdout", text: "server ready\n" },
    ]);

    tui.getFocus()?.handleInput?.("K");
    expect(stripAnsi(tui.getFocus()?.render(100).join("\n") ?? "")).toContain(
      "Stop background job?",
    );
    tui.getFocus()?.handleInput?.("\x1b");
    expect(jobs.list()[0]?.status).toBe("running");

    tui.getFocus()?.handleInput?.("K");
    tui.getFocus()?.handleInput?.("\x1b[B");
    tui.getFocus()?.handleInput?.("\r");
    await waitFor(() => jobs.list()[0]?.status === "cancelled");
    expect(stripAnsi(tui.getFocus()?.render(100).join("\n") ?? "")).toContain("cancelled");
    expect(notices.at(-1)?.text).toContain("cancelled.");
    expect(jobs.context()).toEqual([]);
    expect(jobs.list()).toMatchObject([{ id: job.id, status: "cancelled" }]);
    expect(errors).toEqual([]);

    tui.getFocus()?.handleInput?.("\x1b");
    expect(controller.active).toBe(false);
    expect(closes).toBe(1);
    expect(tui.getFocus()).toBe(editor);
    await jobManager.close();
  });
});
