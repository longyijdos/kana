import { describe, expect, test } from "bun:test";
import { McpServerManager, type McpServerManagerDecision } from "../../../src/tui/components";
import { bold, color, stripAnsi } from "../../../src/tui/render";
import { tuiTheme } from "../../../src/tui/theme";

describe("MCP server manager", () => {
  test("renders safe server details and interaction help", () => {
    const manager = new McpServerManager(
      [
        {
          id: "filesystem\nspoofed",
          type: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem\nspoofed", "\x1b[31m/workspace"],
          enabled: true,
        },
        {
          id: "github",
          type: "stdio",
          command: "/usr/local/bin/github-mcp",
          args: [],
          enabled: false,
        },
        {
          id: "remote",
          type: "http",
          url: "https://example.com/mcp\nspoofed",
          enabled: false,
          oauth: { type: "oauth2", state: "unauthorized", refreshable: false },
        },
      ],
      () => {},
    );

    const rawRendered = manager.render(80);
    const rendered = rawRendered.map(stripAnsi);

    expect(rawRendered[0]).toBe(bold(color("MCP servers", tuiTheme.heading)));
    expect(rendered).toContain("› [x] filesystem spoofed  stdio");
    expect(rendered).toContain(
      "  command: npx -y @modelcontextprotocol/server-filesystem spoofed /workspace",
    );
    expect(rendered).toContain("  [ ] github  stdio");
    expect(rendered).toContain("↑/↓ move · ←/→ page · Space toggle · Enter apply · Esc cancel");
    expect(rendered.every((line) => !line.includes("\n") && !line.includes("\r"))).toBe(true);

    manager.handleInput("\x1b[B");
    manager.handleInput("\x1b[B");
    const httpRendered = manager.render(80).map(stripAnsi);
    expect(httpRendered).toContain("› [ ] remote  http");
    expect(httpRendered).toContain("  url: https://example.com/mcp spoofed · OAuth: unauthorized");
    expect(httpRendered).toContain(
      "↑/↓ move · ←/→ page · Space toggle · A auth · Enter apply · Esc cancel",
    );
  });

  test("opens auth actions for the selected OAuth HTTP server", () => {
    const decisions: McpServerManagerDecision[] = [];
    const manager = new McpServerManager(
      [
        {
          id: "github",
          type: "http",
          url: "https://example.com/mcp",
          enabled: true,
          oauth: { type: "oauth2", state: "expired", refreshable: true },
        },
      ],
      (decision) => decisions.push(decision),
    );

    expect(manager.render(80).map(stripAnsi)).toContain(
      "  url: https://example.com/mcp · OAuth: expired (refresh available)",
    );
    manager.handleInput("A");
    expect(decisions).toEqual([{ type: "manage_auth", serverId: "github" }]);
  });

  test("keeps toggles as a draft until enter applies or escape cancels", () => {
    const decisions: McpServerManagerDecision[] = [];
    const manager = new McpServerManager(
      [
        { id: "filesystem", type: "stdio", command: "npx", args: ["-y"], enabled: false },
        { id: "github", type: "stdio", command: "github-mcp", args: [], enabled: true },
      ],
      (decision) => decisions.push(decision),
    );

    manager.handleInput(" ");
    manager.handleInput("\x1b[B");
    manager.handleInput(" ");
    expect(decisions).toEqual([]);

    manager.handleInput("\r");
    manager.handleInput("\x1b");
    expect(decisions).toEqual([
      {
        type: "apply",
        enabledServerIds: ["filesystem"],
        changed: true,
      },
      {
        type: "cancel",
      },
    ]);
  });

  test("pages by a full window and jumps to the ends", () => {
    const servers = Array.from({ length: 9 }, (_, index) => ({
      id: `server-${index + 1}`,
      type: "stdio" as const,
      command: "mcp",
      args: [] as string[],
      enabled: false,
    }));
    const manager = new McpServerManager(servers, () => {}, 3);

    manager.handleInput("\x1b[6~");
    expect(selectedServer(manager)).toBe("› [ ] server-4  stdio");

    manager.handleInput("\x1b[C");
    expect(selectedServer(manager)).toBe("› [ ] server-7  stdio");

    manager.handleInput("\x1b[4~");
    expect(selectedServer(manager)).toBe("› [ ] server-9  stdio");

    manager.handleInput("\x1b[D");
    expect(selectedServer(manager)).toBe("› [ ] server-6  stdio");

    manager.handleInput("\x1b[1~");
    expect(selectedServer(manager)).toBe("› [ ] server-1  stdio");

    manager.handleInput("\x1b[5~");
    expect(selectedServer(manager)).toBe("› [ ] server-1  stdio");
  });

  test("cancels an empty configuration with escape", () => {
    let decision: McpServerManagerDecision | undefined;
    const manager = new McpServerManager([], (nextDecision) => {
      decision = nextDecision;
    });

    expect(manager.render(80).map(stripAnsi)).toEqual([
      "MCP servers",
      "No MCP servers configured in mcp.json.",
      "Esc close",
    ]);

    manager.handleInput("\r");
    expect(decision).toBeUndefined();

    manager.handleInput("\x1b");
    expect(decision).toEqual({ type: "cancel" });
  });
});

function selectedServer(manager: McpServerManager): string | undefined {
  return manager
    .render(80)
    .map(stripAnsi)
    .find((line) => line.startsWith("› "));
}
