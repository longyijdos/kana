import { color, setsEqual, singleLine, truncateToWidth } from "../render";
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

const MCP_SERVER_MANAGER_VISIBLE_LIMIT = 10;
const MCP_SERVER_MANAGER_RESERVED_ROWS = 5;

type McpServerManagerItemBase = {
  id: string;
  enabled: boolean;
};

export type McpServerOAuthStatus = {
  type: "oauth2";
  state: "unauthorized" | "authorized" | "expired";
  refreshable: boolean;
  expiresAt?: number;
};

export type McpServerManagerItem = McpServerManagerItemBase &
  (
    | {
        type: "stdio";
        command: string;
        args: string[];
      }
    | {
        type: "http";
        url: string;
        oauth?: McpServerOAuthStatus;
      }
  );

export type McpServerManagerDecision =
  | {
      type: "apply";
      enabledServerIds: string[];
      changed: boolean;
    }
  | {
      type: "cancel";
    }
  | {
      type: "manage_auth";
      serverId: string;
    };

export class McpServerManager implements Component {
  private readonly viewport: ListViewport;
  private readonly maximumVisibleServers: number;
  private readonly initialEnabledServerIds: Set<string>;

  constructor(
    private readonly servers: McpServerManagerItem[],
    private readonly finish: (decision: McpServerManagerDecision) => void,
    visibleLimit = MCP_SERVER_MANAGER_VISIBLE_LIMIT,
  ) {
    this.maximumVisibleServers = visibleLimit;
    this.viewport = new ListViewport(this.maximumVisibleServers);
    this.initialEnabledServerIds = new Set(
      servers.filter((server) => server.enabled).map((server) => server.id),
    );
  }

  markServerPersistedDisabled(serverId: string): void {
    this.initialEnabledServerIds.delete(serverId);
  }

  handleInput(data: string): void {
    if (isEscape(data)) {
      this.finish({ type: "cancel" });
      return;
    }

    if (isEnter(data)) {
      if (this.servers.length === 0) {
        return;
      }
      const enabledServerIds = this.servers
        .filter((server) => server.enabled)
        .map((server) => server.id);
      this.finish({
        type: "apply",
        enabledServerIds,
        changed: !setsEqual(this.initialEnabledServerIds, new Set(enabledServerIds)),
      });
      return;
    }

    if (data === " ") {
      const selected = this.servers[this.viewport.selectedIndex];
      if (selected) {
        selected.enabled = !selected.enabled;
      }
      return;
    }

    if (data === "a" || data === "A") {
      const selected = this.servers[this.viewport.selectedIndex];
      if (selected?.type === "http" && selected.oauth !== undefined) {
        this.finish({ type: "manage_auth", serverId: selected.id });
      }
      return;
    }

    if (this.viewport.handleNavigationKey(data, this.servers.length)) {
      return;
    }
  }

  render(width: number, availableHeight?: number): string[] {
    const lines = [truncateToWidth(renderPanelTitle("MCP servers"), width)];

    if (this.servers.length === 0) {
      lines.push(
        color("No MCP servers configured in mcp.json.", tuiTheme.textMuted),
        renderFooterHint(["Esc close"], width),
      );
      return lines;
    }

    this.viewport.setVisibleLimit(
      visibleLimitForHeight(
        this.maximumVisibleServers,
        availableHeight,
        MCP_SERVER_MANAGER_RESERVED_ROWS,
      ),
      this.servers.length,
    );
    const viewport = this.viewport.visible(this.servers);

    if (viewport.hiddenBefore > 0) {
      lines.push(renderOverflowIndicator(viewport.hiddenBefore, "earlier", "servers"));
    }

    for (const { item: server, selected } of viewport.rows) {
      const marker = selected ? SELECT_PREFIX : UNSELECT_PREFIX;
      const checkbox = server.enabled ? "[x]" : "[ ]";
      const label = `${marker}${checkbox} ${singleLine(server.id)}  ${server.type}`;

      lines.push(
        truncateToWidth(color(label, selected ? tuiTheme.accent : tuiTheme.textMuted), width),
      );

      if (selected) {
        lines.push(truncateToWidth(color(formatServerDetail(server), tuiTheme.textMuted), width));
      }
    }

    if (viewport.hiddenAfter > 0) {
      lines.push(renderOverflowIndicator(viewport.hiddenAfter, "more", "servers"));
    }

    const selected = this.servers[this.viewport.selectedIndex];
    const hasOAuth = selected?.type === "http" && selected.oauth !== undefined;
    lines.push(
      renderFooterHint(
        [
          "↑/↓ move",
          "←/→ page",
          "Space toggle",
          ...(hasOAuth ? ["A auth"] : []),
          "Enter apply",
          "Esc cancel",
        ],
        width,
      ),
    );
    return lines;
  }
}

function formatServerDetail(server: McpServerManagerItem): string {
  return server.type === "http"
    ? `  url: ${singleLine(server.url)}${
        server.oauth === undefined ? "" : ` · OAuth: ${formatOAuthStatus(server.oauth)}`
      }`
    : `  command: ${[server.command, ...server.args].map(singleLine).join(" ")}`;
}

function formatOAuthStatus(status: McpServerOAuthStatus): string {
  if (status.state === "expired" && status.refreshable) {
    return "expired (refresh available)";
  }
  return status.state;
}
