import { collapseWhitespace, color, setsEqual, truncateToWidth } from "../render";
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

const SKILL_MANAGER_VISIBLE_LIMIT = 10;
const SKILL_MANAGER_RESERVED_ROWS = 6;

export type SkillManagerItem = {
  name: string;
  description: string;
  scope: "project" | "global";
  enabled: boolean;
  mutable: boolean;
};

export type SkillManagerDecision = {
  type: "apply";
  enabledGlobalSkillNames: string[];
  changed: boolean;
};

export class SkillManager implements Component {
  private readonly viewport: ListViewport;
  private readonly maximumVisibleSkills: number;
  private readonly initialEnabledGlobalSkillNames: Set<string>;

  constructor(
    private readonly skills: SkillManagerItem[],
    private readonly finish: (decision: SkillManagerDecision) => void,
    visibleLimit = SKILL_MANAGER_VISIBLE_LIMIT,
  ) {
    this.maximumVisibleSkills = visibleLimit;
    this.viewport = new ListViewport(this.maximumVisibleSkills);
    this.initialEnabledGlobalSkillNames = new Set(
      skills
        .filter((skill) => skill.scope === "global" && skill.enabled)
        .map((skill) => skill.name),
    );
  }

  handleInput(data: string): void {
    if (isEscape(data)) {
      const enabledGlobalSkillNames = this.skills
        .filter((skill) => skill.scope === "global" && skill.enabled)
        .map((skill) => skill.name);
      this.finish({
        type: "apply",
        enabledGlobalSkillNames,
        changed: !setsEqual(this.initialEnabledGlobalSkillNames, new Set(enabledGlobalSkillNames)),
      });
      return;
    }

    if (isEnter(data)) {
      this.toggleSelected();
      return;
    }

    if (this.viewport.handleNavigationKey(data, this.skills.length)) {
      return;
    }
  }

  render(width: number, availableHeight?: number): string[] {
    const lines = [
      truncateToWidth(renderPanelTitle("Skills"), width),
      truncateToWidth(
        color(
          "Disabled Skills are manual-only; all Skills remain available through @.",
          tuiTheme.textMuted,
        ),
        width,
      ),
    ];

    if (this.skills.length === 0) {
      lines.push(
        color("No skills found for this workspace.", tuiTheme.textMuted),
        renderFooterHint(["Esc close"], width),
      );
      return lines;
    }

    this.viewport.setVisibleLimit(
      visibleLimitForHeight(
        this.maximumVisibleSkills,
        availableHeight,
        SKILL_MANAGER_RESERVED_ROWS,
      ),
      this.skills.length,
    );
    const viewport = this.viewport.visible(this.skills);

    if (viewport.hiddenBefore > 0) {
      lines.push(renderOverflowIndicator(viewport.hiddenBefore, "earlier", "skills"));
    }

    for (const { item: skill, selected } of viewport.rows) {
      const marker = selected ? SELECT_PREFIX : UNSELECT_PREFIX;
      const checkbox = skill.enabled ? "[x]" : "[ ]";
      const scope = skill.mutable ? "global" : "project";
      const lock = skill.mutable ? "" : " locked";
      const label = `${marker}${checkbox} ${skill.name}  ${scope}${lock}`;
      const rendered = selected
        ? color(label, skill.mutable ? tuiTheme.accent : tuiTheme.textMuted)
        : color(label, tuiTheme.textMuted);

      lines.push(truncateToWidth(rendered, width));

      if (selected && skill.description.trim()) {
        lines.push(
          truncateToWidth(
            color(`  ${collapseWhitespace(skill.description)}`, tuiTheme.textMuted),
            width,
          ),
        );
      }
    }

    if (viewport.hiddenAfter > 0) {
      lines.push(renderOverflowIndicator(viewport.hiddenAfter, "more", "skills"));
    }

    lines.push(
      renderFooterHint(
        ["Enter toggle automatic use", "↑/↓ select", "←/→ page", "Esc apply and close"],
        width,
      ),
    );
    return lines;
  }

  private toggleSelected(): void {
    const skill = this.skills[this.viewport.selectedIndex];

    if (!skill?.mutable) {
      return;
    }

    skill.enabled = !skill.enabled;
  }
}
