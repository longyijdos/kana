import type { BackgroundJobClient, BackgroundJobSummary } from "@/jobs";
import { shortId } from "@/utils";
import {
  BackgroundJobManager,
  type BackgroundJobManagerAction,
  createConfirmationPrompt,
  type Editor,
} from "../../components";
import { singleLine } from "../../render";
import type { Component, Tui } from "../../runtime";
import type { BottomAreaController } from "../bottom-area-controller";

export type BackgroundJobManagerControllerOptions = {
  editor: Editor;
  bottomArea: BottomAreaController;
  tui: Tui;
  getJobs: () => BackgroundJobClient | undefined;
  showError: (error: unknown) => void;
  showNotice?: (text: string, tone?: "error" | "muted") => void;
  onClose: () => void;
};

export class BackgroundJobManagerController {
  private manager?: BackgroundJobManager;
  private activeBottom?: Component;
  private jobs?: BackgroundJobClient;
  private unsubscribe?: () => void;
  private killing = false;

  constructor(private readonly options: BackgroundJobManagerControllerOptions) {}

  get active(): boolean {
    return this.manager !== undefined;
  }

  open(): void {
    if (this.manager) {
      return;
    }
    this.options.editor.clear();
    this.jobs = this.options.getJobs();
    this.manager = new BackgroundJobManager((action) => this.handleAction(action));
    this.unsubscribe = this.jobs?.subscribe(() => this.refresh());
    this.refresh();
    this.show(this.manager);
  }

  close(): void {
    if (!this.manager) {
      return;
    }
    const activeBottom = this.activeBottom;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.manager = undefined;
    this.activeBottom = undefined;
    this.jobs = undefined;
    if (activeBottom) {
      this.options.bottomArea.restore(activeBottom);
    }
    this.options.onClose();
  }

  private handleAction(action: BackgroundJobManagerAction): void {
    switch (action.type) {
      case "close":
        this.close();
        break;
      case "kill":
        this.showKillConfirmation(action.job);
        break;
      case "refresh":
        this.refresh();
        break;
      case "select":
        this.refreshPreview(action.job.id);
        break;
    }
  }

  private showKillConfirmation(job: BackgroundJobSummary): void {
    const prompt = createConfirmationPrompt({
      title: "Stop background job?",
      detail: `${shortId(job.id)} · ${singleLine(job.label)}`,
      cancelLabel: "No, keep running",
      confirmLabel: "Yes, stop",
      escapeLabel: "back",
      onConfirm: () => {
        this.returnToManager();
        void this.kill(job);
      },
      onCancel: () => this.returnToManager(),
    });
    this.show(prompt);
  }

  private show(component: Component): void {
    if (!this.manager) {
      return;
    }
    this.activeBottom = component;
    this.options.bottomArea.show(component);
  }

  private returnToManager(): void {
    if (this.manager) {
      this.show(this.manager);
    }
  }

  private refresh(): void {
    const manager = this.manager;
    if (!manager) {
      return;
    }
    try {
      const jobs = this.jobs?.list() ?? [];
      manager.replaceJobs(jobs, this.jobs ? undefined : "No active session.");
      this.refreshPreview(manager.selectedJob?.id);
    } catch (error) {
      this.options.showError(error);
      manager.replaceJobs([]);
    }
    this.options.tui.requestRender();
  }

  private refreshPreview(jobId: string | undefined): void {
    const manager = this.manager;
    if (!manager) {
      return;
    }
    try {
      manager.replacePreview(jobId ? this.jobs?.peek(jobId) : undefined);
    } catch (error) {
      this.options.showError(error);
      manager.replacePreview(undefined);
    }
    this.options.tui.requestRender();
  }

  private async kill(job: BackgroundJobSummary): Promise<void> {
    if (this.killing || !this.jobs) {
      return;
    }
    this.killing = true;
    try {
      const settlement = this.jobs.kill(job.id, {
        source: "tui",
        reason: "Stopped from the /jobs manager.",
      });
      this.refresh();
      this.options.showNotice?.(`Stopping ${shortId(job.id)}...`);
      const result = await settlement;
      this.refresh();
      this.options.showNotice?.(
        result ? `${shortId(result.id)} ${result.status}.` : "Background Job no longer available.",
        result ? "muted" : "error",
      );
    } catch (error) {
      this.options.showError(error);
      this.refresh();
    } finally {
      this.killing = false;
    }
  }
}
