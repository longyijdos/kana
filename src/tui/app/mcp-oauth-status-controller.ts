import type { McpOAuthHttpDiagnosticEvent } from "@/mcp";
import { ActivityBlock, type Transcript } from "../components";
import { singleLine } from "../render";
import type { Tui } from "../runtime";

export type McpOAuthStatusControllerOptions = {
  transcript: Transcript;
  tui: Tui;
};

export class McpOAuthStatusController {
  private readonly blocks = new Map<string, ActivityBlock>();

  constructor(private readonly options: McpOAuthStatusControllerOptions) {}

  clear(): void {
    this.blocks.clear();
  }

  showAuthorization(serverId: string, authorizationUrl: string): void {
    const block = this.getBlock(serverId);
    block.setActive(`Authorizing MCP server ${singleLine(serverId)} in your browser.`, {
      bodyLines: ["If the browser did not open, use this temporary URL:", authorizationUrl],
    });
    this.options.tui.requestRender();
  }

  handleDiagnostic(serverId: string, diagnostic: McpOAuthHttpDiagnosticEvent): void {
    const block = this.blocks.get(serverId);
    if (!block) {
      return;
    }

    if (diagnostic.event === "oauth.authorization_succeeded") {
      block.setSettled(`MCP OAuth authorized: ${singleLine(serverId)}.`, "muted");
      this.options.tui.requestRender();
    } else if (diagnostic.event === "oauth.authorization_failed") {
      block.setSettled(
        `MCP OAuth authorization failed: ${singleLine(serverId)}. See logs for details.`,
        "error",
      );
      this.options.tui.requestRender();
    }
  }

  private getBlock(serverId: string): ActivityBlock {
    const existing = this.blocks.get(serverId);
    if (existing) {
      return existing;
    }

    const block = new ActivityBlock(`Authorizing MCP server ${singleLine(serverId)}…`);
    this.blocks.set(serverId, block);
    this.options.transcript.addChild(block);
    return block;
  }
}
