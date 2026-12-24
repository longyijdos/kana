import type { KanaSubagentInspection, KanaSubagentProfile, KanaSubagentSummary } from "@/kana";
import { shortId } from "@/utils";
import {
  color,
  singleLine,
  stripTerminalControlSequences,
  truncateToWidth,
  visibleWidth,
} from "../render";
import type { Component } from "../runtime";
import { isEnter, isEscape } from "../runtime";
import { tuiTheme } from "../theme";
import { ListViewport, visibleLimitForHeight } from "../utils/list-viewport";
import {
  renderFooterHint,
  renderOverflowIndicator,
  renderPanelTitle,
  SELECT_PREFIX,
  UNSELECT_PREFIX,
} from "./chrome";
import type { ContentView } from "./content-viewer";
import {
  createSubagentInspectionView,
  type SubagentInspectionOptions,
} from "./subagent-inspection";

const VISIBLE_LIMIT = 5;
const FIXED_ROWS = 4;

export type SubagentManagerAction =
  | { type: "close" }
  | { type: "cancel"; subagent: KanaSubagentSummary }
  | { type: "refresh" }
  | { type: "select"; subagent: KanaSubagentSummary }
  | { type: "inspect"; subagent: KanaSubagentSummary };

export class SubagentManager implements Component {
  private readonly viewport = new ListViewport(VISIBLE_LIMIT);
  private profiles: readonly KanaSubagentProfile[] = [];
  private subagents: readonly KanaSubagentSummary[] = [];
  private preview?: { id: string; view: ContentView };
  private diagnostic?: string;

  constructor(
    private readonly onAction: (action: SubagentManagerAction) => void,
    private readonly renderOptions: SubagentInspectionOptions = {},
  ) {}

  get selectedSubagent(): KanaSubagentSummary | undefined {
    const value = this.subagents[this.viewport.selectedIndex];
    return value ? value : undefined;
  }

  replace(
    profiles: readonly KanaSubagentProfile[],
    subagents: readonly KanaSubagentSummary[],
    diagnostic?: string,
  ): void {
    const selectedId = this.selectedSubagent?.id;
    const previousIndex = this.viewport.selectedIndex;
    this.profiles = profiles;
    this.subagents = subagents;
    this.diagnostic = diagnostic;
    const selectedIndex = selectedId
      ? this.subagents.findIndex((candidate) => candidate.id === selectedId)
      : -1;
    this.viewport.moveTo(
      selectedIndex >= 0 ? selectedIndex : Math.min(previousIndex, this.subagents.length - 1),
      this.subagents.length,
    );
    if (this.preview?.id !== this.selectedSubagent?.id) this.preview = undefined;
  }

  replacePreview(preview: KanaSubagentInspection | undefined): void {
    this.preview = preview
      ? { id: preview.id, view: createSubagentInspectionView(preview, this.renderOptions) }
      : undefined;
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
      const subagent = this.selectedSubagent;
      if (subagent?.status === "running") this.onAction({ type: "cancel", subagent });
      return;
    }
    if (isEnter(data)) {
      const subagent = this.selectedSubagent;
      if (subagent) this.onAction({ type: "inspect", subagent });
      return;
    }
    if (this.moveBy(() => this.viewport.handleNavigationKey(data, this.subagents.length))) {
      return;
    }
  }

  render(width: number, availableHeight?: number): string[] {
    const lines = [truncateToWidth(renderPanelTitle("Agents", "current session"), width)];
    lines.push(color(renderProfileSummary(this.profiles, width), tuiTheme.textMuted));
    lines.push(color("Runs", tuiTheme.textMuted));
    if (this.subagents.length === 0) {
      lines.push(color("  No subagent runs for this session.", tuiTheme.textMuted));
    } else {
      const window = this.configureViewport(availableHeight);
      if (window.hiddenBefore > 0) {
        lines.push(renderOverflowIndicator(window.hiddenBefore, "earlier", "runs"));
      }
      for (let index = window.start; index < window.end; index += 1) {
        const subagent = this.subagents[index] as KanaSubagentSummary;
        const selected = index === this.viewport.selectedIndex;
        const line = `${selected ? SELECT_PREFIX : UNSELECT_PREFIX}${shortId(subagent.id)} · ${subagent.profile} · run ${subagent.runNumber} · ${subagent.status} · ${singleLine(subagent.label)}`;
        lines.push(
          truncateToWidth(color(line, selected ? tuiTheme.accent : tuiTheme.textMuted), width),
        );
      }
      if (window.hiddenAfter > 0) {
        lines.push(renderOverflowIndicator(window.hiddenAfter, "more", "runs"));
      }
      lines.push(...this.renderPreview(width, availableHeight, lines.length));
    }
    if (this.diagnostic) {
      lines.push(truncateToWidth(color(this.diagnostic, tuiTheme.textMuted), width));
    }
    const selected = this.selectedSubagent;
    lines.push(
      renderFooterHint(
        this.subagents.length === 0
          ? ["R refresh", "Esc close"]
          : [
              "↑/↓ move",
              "←/→ page",
              "Enter transcript",
              ...(selected?.status === "running" ? ["K stop"] : []),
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
    if (previous !== this.viewport.selectedIndex) {
      const subagent = this.selectedSubagent;
      if (subagent) this.onAction({ type: "select", subagent });
    }
    return handled;
  }

  private configureViewport(availableHeight: number | undefined) {
    const reservedRows = FIXED_ROWS + (this.diagnostic ? 1 : 0);
    let visibleLimit = visibleLimitForHeight(VISIBLE_LIMIT, availableHeight, reservedRows);
    this.viewport.setVisibleLimit(visibleLimit, this.subagents.length);

    if (availableHeight === undefined || !Number.isFinite(availableHeight)) {
      return this.viewport.window(this.subagents.length);
    }

    const availableRows = Math.max(1, Math.floor(availableHeight) - reservedRows);
    while (visibleLimit > 1) {
      const window = this.viewport.window(this.subagents.length);
      const indicatorRows = Number(window.hiddenBefore > 0) + Number(window.hiddenAfter > 0);
      if (window.end - window.start + indicatorRows <= availableRows) return window;
      visibleLimit -= 1;
      this.viewport.setVisibleLimit(visibleLimit, this.subagents.length);
    }
    return this.viewport.window(this.subagents.length);
  }

  private renderPreview(
    width: number,
    availableHeight: number | undefined,
    usedRows: number,
  ): string[] {
    const maximum =
      availableHeight === undefined
        ? 3
        : Math.max(
            0,
            Math.min(3, Math.floor(availableHeight) - usedRows - 1 - (this.diagnostic ? 1 : 0)),
          );
    if (maximum === 0) return [];

    const selected = this.selectedSubagent;
    const preview = this.preview;
    if (!selected || !preview || preview.id !== selected.id) {
      return [color("(loading result)", tuiTheme.textMuted)];
    }
    const outputLines = preview.view
      .render(width)
      .flatMap((line) => stripTerminalControlSequences(line).split(/\r?\n/))
      .filter(Boolean);
    const visible = outputLines
      .slice(-maximum)
      .map((line) => truncateToWidth(color(line, tuiTheme.textMuted), width));
    if (visible.length === 0) return [color("(no visible activity)", tuiTheme.textMuted)];
    if (outputLines.length === visible.length) return visible;
    const marker = color("…", tuiTheme.textMuted);
    return maximum === 1 ? [marker] : [marker, ...visible.slice(-(maximum - 1))];
  }
}

function renderProfileSummary(profiles: readonly KanaSubagentProfile[], width: number): string {
  const names = profiles.map((profile) => singleLine(profile.name));
  if (names.length === 0) {
    return truncateToWidth("Profiles · none · add <KANA_HOME>/agents/<name>.md", width);
  }

  const complete = `Profiles · ${names.join(" · ")}`;
  if (visibleWidth(complete) <= width) return complete;

  for (let visibleCount = names.length - 1; visibleCount > 0; visibleCount -= 1) {
    const candidate = `Profiles · ${names.slice(0, visibleCount).join(" · ")} · +${names.length - visibleCount} more`;
    if (visibleWidth(candidate) <= width) return candidate;
  }

  const hidden = `+${names.length} more`;
  const separator = " · ";
  const prefixWidth = width - visibleWidth(separator) - visibleWidth(hidden);
  if (prefixWidth <= 0) return truncateToWidth(hidden, width);
  return `${truncateToWidth("Profiles", prefixWidth)}${separator}${hidden}`;
}
