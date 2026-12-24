import path from "node:path";
import type {
  KanaSubagentClient,
  KanaSubagentInspection,
  KanaSubagentSummary,
  LoadKanaSubagentProfilesResult,
} from "@/kana";
import { shortId } from "@/utils";
import {
  createConfirmationPrompt,
  type Editor,
  type SubagentInspectionOptions,
  SubagentManager,
  type SubagentManagerAction,
} from "../../components";
import { singleLine } from "../../render";
import type { Component, Tui } from "../../runtime";
import type { BottomAreaController } from "../bottom-area-controller";

export type SubagentManagerControllerOptions = {
  editor: Editor;
  bottomArea: BottomAreaController;
  tui: Tui;
  getSubagents: () => KanaSubagentClient | undefined;
  loadProfiles: () => LoadKanaSubagentProfilesResult;
  inspect: (inspection: KanaSubagentInspection, onBack: () => void) => void;
  showError: (error: unknown) => void;
  showNotice?: (text: string, tone?: "error" | "muted") => void;
  onClose: () => void;
  renderOptions?: SubagentInspectionOptions;
};

export class SubagentManagerController {
  private manager?: SubagentManager;
  private activeBottom?: Component;
  private subagents?: KanaSubagentClient;
  private unsubscribe?: () => void;
  private cancelling = false;

  constructor(private readonly options: SubagentManagerControllerOptions) {}

  get active(): boolean {
    return this.manager !== undefined;
  }

  open(): void {
    if (!this.manager) {
      this.options.editor.clear();
      this.subagents = this.options.getSubagents();
      this.manager = new SubagentManager(
        (action) => this.handle(action),
        this.options.renderOptions,
      );
      this.unsubscribe = this.subagents?.subscribe(() => this.refresh());
    }
    this.refresh();
    this.show(this.manager);
  }

  close(): void {
    if (!this.manager) return;
    const activeBottom = this.activeBottom;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.manager = undefined;
    this.activeBottom = undefined;
    this.subagents = undefined;
    if (activeBottom) {
      this.options.bottomArea.restore(activeBottom);
    }
    this.options.onClose();
  }

  private handle(action: SubagentManagerAction): void {
    switch (action.type) {
      case "close":
        this.close();
        break;
      case "refresh":
        this.refresh();
        break;
      case "select":
        this.refreshPreview(action.subagent.id);
        break;
      case "cancel":
        this.showStopConfirmation(action.subagent);
        break;
      case "inspect": {
        const inspection = this.subagents?.inspect(action.subagent.id);
        if (inspection) {
          this.options.inspect(inspection, () => this.open());
        }
        break;
      }
    }
  }

  private showStopConfirmation(subagent: KanaSubagentSummary): void {
    const prompt = createConfirmationPrompt({
      title: "Stop subagent?",
      detail: `${shortId(subagent.id)} · ${subagent.profile} · run ${subagent.runNumber} · ${singleLine(subagent.label)}`,
      cancelLabel: "No, keep running",
      confirmLabel: "Yes, stop",
      escapeLabel: "back",
      onConfirm: () => {
        this.returnToManager();
        void this.cancel(subagent);
      },
      onCancel: () => this.returnToManager(),
    });
    this.show(prompt);
  }

  private show(component: Component): void {
    if (!this.manager) return;
    this.activeBottom = component;
    this.options.bottomArea.show(component);
  }

  private returnToManager(): void {
    if (this.manager) {
      this.show(this.manager);
    }
  }

  private refresh(): void {
    if (!this.manager) return;
    try {
      const loaded = this.options.loadProfiles();
      this.manager.replace(
        loaded.profiles,
        this.subagents?.list() ?? [],
        this.subagents ? formatProfileDiagnostics(loaded) : "No active session.",
      );
      this.refreshPreview(this.manager.selectedSubagent?.id);
    } catch (error) {
      this.options.showError(error);
      this.manager.replace([], []);
    }
    this.options.tui.requestRender();
  }

  private refreshPreview(agentId: string | undefined): void {
    if (!this.manager) return;
    const inspection = agentId ? this.subagents?.inspect(agentId) : undefined;
    this.manager.replacePreview(inspection);
    this.options.tui.requestRender();
  }

  private async cancel(subagent: KanaSubagentSummary): Promise<void> {
    if (this.cancelling || !this.subagents) return;
    this.cancelling = true;
    try {
      const settlement = this.subagents.cancel(subagent.id, {
        source: "tui",
        reason: "Stopped from the /agents manager.",
      });
      this.refresh();
      this.options.showNotice?.(`Stopping ${shortId(subagent.id)}...`);
      const result = await settlement;
      this.refresh();
      this.options.showNotice?.(`${shortId(result.id)} ${result.status}.`);
    } catch (error) {
      this.options.showError(error);
      this.refresh();
    } finally {
      this.cancelling = false;
    }
  }
}

function formatProfileDiagnostics(loaded: LoadKanaSubagentProfilesResult): string | undefined {
  const [first] = loaded.diagnostics;
  if (!first) return undefined;
  const suffix = loaded.diagnostics.length > 1 ? ` (+${loaded.diagnostics.length - 1} more)` : "";
  return `Invalid profile ${path.basename(first.path)}: ${first.message}${suffix}`;
}
