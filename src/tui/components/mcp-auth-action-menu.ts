import { color, singleLine, truncateToWidth } from "../render";
import type { Component } from "../runtime";
import { isDown, isEnd, isEnter, isEscape, isHome, isUp } from "../runtime";
import { tuiTheme } from "../theme";
import { renderFooterHint, renderPanelTitle, SELECT_PREFIX, UNSELECT_PREFIX } from "./chrome";
import type { McpServerOAuthStatus } from "./mcp-server-manager";

export type McpAuthAction = "authorize" | "reauthorize" | "sign_out";

export type McpAuthActionMenuDecision =
  | { type: "action"; action: McpAuthAction }
  | { type: "back" }
  | { type: "cancel_operation" };

type McpAuthActionOption = {
  action: McpAuthAction;
  label: string;
};

export class McpAuthActionMenu implements Component {
  private readonly actions: McpAuthActionOption[];
  private selectedIndex = 0;
  private operation?: string;

  constructor(
    private readonly serverId: string,
    status: McpServerOAuthStatus,
    private readonly finish: (decision: McpAuthActionMenuDecision) => void,
  ) {
    this.actions =
      status.state === "unauthorized"
        ? [{ action: "authorize", label: "Authorize" }]
        : [
            { action: "reauthorize", label: "Reauthorize" },
            { action: "sign_out", label: "Sign out and disable" },
          ];
    this.status = { ...status };
  }

  private status: McpServerOAuthStatus;

  setOperation(operation: string | undefined): void {
    this.operation = operation;
  }

  handleInput(data: string): void {
    if (isEscape(data)) {
      this.finish({ type: this.operation === undefined ? "back" : "cancel_operation" });
      return;
    }
    if (this.operation !== undefined) {
      return;
    }
    if (isUp(data)) {
      this.move(-1);
      return;
    }
    if (isDown(data)) {
      this.move(1);
      return;
    }
    if (isHome(data)) {
      this.selectedIndex = 0;
      return;
    }
    if (isEnd(data)) {
      this.selectedIndex = Math.max(0, this.actions.length - 1);
      return;
    }
    if (isEnter(data)) {
      const selected = this.actions[this.selectedIndex];
      if (selected !== undefined) {
        this.finish({ type: "action", action: selected.action });
      }
    }
  }

  render(width: number): string[] {
    const lines = [
      renderPanelTitle("MCP OAuth", singleLine(this.serverId)),
      color(`Status: ${formatStatus(this.status)}`, tuiTheme.textMuted),
    ];

    if (this.operation !== undefined) {
      lines.push(color(this.operation, tuiTheme.accent), renderFooterHint(["Esc cancel"], width));
      return lines.map((line) => truncateToWidth(line, width));
    }

    for (const [index, action] of this.actions.entries()) {
      const selected = index === this.selectedIndex;
      const line = `${selected ? SELECT_PREFIX : UNSELECT_PREFIX}${action.label}`;
      lines.push(color(line, selected ? tuiTheme.accent : tuiTheme.textMuted));
    }
    lines.push(
      renderFooterHint(
        [...(this.actions.length > 1 ? ["↑/↓ move"] : []), "Enter select", "Esc back"],
        width,
      ),
    );
    return lines.map((line) => truncateToWidth(line, width));
  }

  private move(delta: number): void {
    this.selectedIndex = Math.max(0, Math.min(this.actions.length - 1, this.selectedIndex + delta));
  }
}

function formatStatus(status: McpServerOAuthStatus): string {
  return status.state === "expired" && status.refreshable
    ? "expired (refresh available)"
    : status.state;
}
