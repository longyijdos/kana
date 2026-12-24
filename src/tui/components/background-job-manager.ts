import type { BackgroundJobPeekSnapshot, BackgroundJobSummary } from "@/jobs";
import { shortId } from "@/utils";
import { color, singleLine, stripTerminalControlSequences, truncateToWidth } from "../render";
import type { Component } from "../runtime";
import { isEscape } from "../runtime";
import { tuiTheme } from "../theme";
import { ListViewport, visibleLimitForHeight } from "../utils/list-viewport";
import {
  renderFooterHint,
  renderOverflowIndicator,
  renderPanelTitle,
  SELECT_PREFIX,
  UNSELECT_PREFIX,
} from "./chrome";

const JOB_VISIBLE_LIMIT = 5;
const JOB_RESERVED_ROWS = 7;

export type BackgroundJobManagerAction =
  | { type: "close" }
  | { type: "kill"; job: BackgroundJobSummary }
  | { type: "refresh" }
  | { type: "select"; job: BackgroundJobSummary };

export class BackgroundJobManager implements Component {
  private readonly viewport = new ListViewport(JOB_VISIBLE_LIMIT);
  private jobs: readonly BackgroundJobSummary[] = [];
  private preview?: BackgroundJobPeekSnapshot;
  private notice?: string;

  constructor(private readonly onAction: (action: BackgroundJobManagerAction) => void) {}

  get selectedJob(): BackgroundJobSummary | undefined {
    const job = this.jobs[this.viewport.selectedIndex];
    return job ? job : undefined;
  }

  replaceJobs(jobs: BackgroundJobSummary[], notice?: string): void {
    const selectedId = this.selectedJob?.id;
    const previousIndex = this.viewport.selectedIndex;
    this.jobs = jobs;
    this.notice = notice;

    const selectedIndex = selectedId
      ? this.jobs.findIndex((candidate) => candidate.id === selectedId)
      : -1;
    this.viewport.moveTo(
      selectedIndex >= 0 ? selectedIndex : Math.min(previousIndex, this.jobs.length - 1),
      this.jobs.length,
    );
    if (this.preview?.jobId !== this.selectedJob?.id) {
      this.preview = undefined;
    }
  }

  replacePreview(preview: BackgroundJobPeekSnapshot | undefined): void {
    this.preview = preview;
  }

  handleInput(data: string): void {
    if (isEscape(data)) {
      this.onAction({ type: "close" });
      return;
    }
    if (data === "r" || data === "R") {
      this.onAction({ type: "refresh" });
      return;
    }
    if (data === "k" || data === "K") {
      const job = this.selectedJob;
      if (job && isActive(job)) {
        this.onAction({ type: "kill", job });
      }
      return;
    }
    if (this.moveBy(() => this.viewport.handleNavigationKey(data, this.jobs.length))) {
      return;
    }
  }

  render(width: number, availableHeight?: number): string[] {
    const lines = [truncateToWidth(renderPanelTitle("Background Jobs", "current session"), width)];
    if (this.jobs.length === 0) {
      lines.push(color(this.notice ?? "No Background Jobs for this session.", tuiTheme.textMuted));
      lines.push(renderFooterHint(["R refresh", "Esc close"], width));
      return lines;
    }

    this.viewport.setVisibleLimit(
      visibleLimitForHeight(JOB_VISIBLE_LIMIT, availableHeight, JOB_RESERVED_ROWS),
      this.jobs.length,
    );
    const viewport = this.viewport.visible(this.jobs);
    if (viewport.hiddenBefore > 0) {
      lines.push(renderOverflowIndicator(viewport.hiddenBefore, "earlier", "Jobs"));
    }
    for (const { item: job, selected } of viewport.rows) {
      const marker = selected ? SELECT_PREFIX : UNSELECT_PREFIX;
      const label = `${marker}${shortId(job.id)} · ${job.status} · ${singleLine(job.label)}`;
      lines.push(
        truncateToWidth(color(label, selected ? tuiTheme.accent : tuiTheme.textMuted), width),
      );
    }
    if (viewport.hiddenAfter > 0) {
      lines.push(renderOverflowIndicator(viewport.hiddenAfter, "more", "Jobs"));
    }

    const selected = this.selectedJob;
    if (selected) {
      lines.push(
        truncateToWidth(
          color(`${shortId(selected.id)} output tail (non-consuming)`, tuiTheme.textMuted),
          width,
        ),
      );
      lines.push(...this.renderPreview(width, availableHeight, lines.length));
    }
    if (this.notice) {
      lines.push(truncateToWidth(color(this.notice, tuiTheme.textMuted), width));
    }
    lines.push(
      renderFooterHint(
        [
          "↑/↓ move",
          "←/→ page",
          ...(selected && isActive(selected) ? ["K stop"] : []),
          "R refresh",
          "Esc close",
        ],
        width,
      ),
    );
    return lines;
  }

  private moveBy(apply: () => boolean): boolean {
    const previous = this.viewport.selectedIndex;
    const handled = apply();
    if (this.viewport.selectedIndex !== previous) {
      const job = this.selectedJob;
      if (job) {
        this.onAction({ type: "select", job });
      }
    }
    return handled;
  }

  private renderPreview(
    width: number,
    availableHeight: number | undefined,
    usedRows: number,
  ): string[] {
    const preview = this.preview;
    if (!preview || preview.jobId !== this.selectedJob?.id) {
      return [color("(loading output)", tuiTheme.textMuted)];
    }
    const text = stripTerminalControlSequences(preview.chunks.map((chunk) => chunk.text).join(""));
    const outputLines = text.split(/\r?\n/);
    if (outputLines.at(-1) === "") {
      outputLines.pop();
    }
    const maximum =
      availableHeight === undefined
        ? 4
        : Math.max(1, Math.min(4, Math.floor(availableHeight) - usedRows - 1));
    const visible = outputLines
      .slice(-maximum)
      .map((line) => truncateToWidth(color(line, tuiTheme.textMuted), width));
    const truncated = preview.truncated || outputLines.length > visible.length;
    if (visible.length === 0) {
      return [color("(no output)", tuiTheme.textMuted)];
    }
    if (!truncated) {
      return visible;
    }
    const marker = color("…", tuiTheme.textMuted);
    return maximum === 1 ? [marker] : [marker, ...visible.slice(-(maximum - 1))];
  }
}

function isActive(job: BackgroundJobSummary): boolean {
  return job.status === "running" || job.status === "stopping";
}
