import { describe, expect, test } from "bun:test";
import { AppLayout } from "../../../../src/tui/app/app-layout";
import { BottomAreaController } from "../../../../src/tui/app/bottom-area-controller";
import { McpServerManagerController } from "../../../../src/tui/app/overlays/mcp-server-manager-controller";
import { Editor, TextBlock, Transcript } from "../../../../src/tui/components";
import { stripAnsi } from "../../../../src/tui/render";
import { waitFor } from "../../../helpers/async-control";
import { createTuiStub } from "../app-fixture";

describe("MCP server manager controller", () => {
  test("saves and reloads once when an edited draft is applied with enter", () => {
    const harness = createHarness();

    harness.controller.open();
    harness.tui.getFocus()?.handleInput?.(" ");
    expect(harness.saved).toEqual([]);
    expect(harness.closed).toEqual([]);

    harness.tui.getFocus()?.handleInput?.("\r");

    expect(harness.saved).toEqual([["filesystem", "github"]]);
    expect(harness.closed).toEqual([true]);
    expect(harness.tui.getFocus()).toBe(harness.editor);
    expect(harness.layout.isBottom(harness.editor)).toBe(true);
  });

  test("discards an edited draft without saving or reloading on escape", () => {
    const harness = createHarness();

    harness.controller.open();
    harness.tui.getFocus()?.handleInput?.(" ");
    harness.tui.getFocus()?.handleInput?.("\x1b");

    expect(harness.saved).toEqual([]);
    expect(harness.closed).toEqual([false]);
  });

  test("closes an unchanged draft without saving or reloading on enter", () => {
    const harness = createHarness();

    harness.controller.open();
    harness.tui.getFocus()?.handleInput?.("\r");

    expect(harness.saved).toEqual([]);
    expect(harness.closed).toEqual([false]);
  });

  test("keeps the manager open when activation persistence fails", () => {
    const harness = createHarness(() => {
      throw new Error("activation write failed");
    });

    harness.controller.open();
    harness.tui.getFocus()?.handleInput?.(" ");
    harness.tui.getFocus()?.handleInput?.("\r");

    expect(harness.controller.active).toBe(true);
    expect(harness.closed).toEqual([]);
    expect(harness.tui.getFocus()).not.toBe(harness.editor);
    expect(stripAnsi(harness.transcript.render(80).join("\n"))).toContain(
      "activation write failed",
    );
  });

  test("runs browser authorization from the auth menu and reloads an enabled server", async () => {
    const editor = new Editor({ model: "test-model" });
    const transcript = new Transcript();
    const layout = new AppLayout({ main: transcript, bottom: editor });
    const tui = createTuiStub();
    const closed: boolean[] = [];
    let resolveAuthorization!: (status: { state: "authorized"; refreshable: boolean }) => void;
    const authorization = new Promise<{
      state: "authorized";
      refreshable: boolean;
    }>((resolve) => {
      resolveAuthorization = resolve;
    });
    const controller = new McpServerManagerController({
      editor,
      bottomArea: new BottomAreaController({ layout, tui, fallback: editor }),
      transcript,
      tui,
      loadServers: () => [
        {
          id: "github",
          type: "http",
          url: "https://example.com/mcp",
          enabled: true,
          oauth: { type: "oauth2", state: "unauthorized", refreshable: false },
        },
      ],
      saveEnabledServerIds: () => {
        throw new Error("Activation should not change during authorization.");
      },
      authorizeServer: async (serverId, onAuthorizationUrl, signal) => {
        expect(serverId).toBe("github");
        expect(signal.aborted).toBe(false);
        onAuthorizationUrl("https://auth.example.com/authorize?state=temporary");
        return authorization;
      },
      showError: (error) => {
        transcript.addChild(new TextBlock(error instanceof Error ? error.message : String(error)));
      },
      onClose: (changed) => closed.push(changed),
    });

    controller.open();
    tui.getFocus()?.handleInput?.("A");
    tui.getFocus()?.handleInput?.("\r");
    expect(stripAnsi(transcript.render(100).join("\n"))).toContain(
      "https://auth.example.com/authorize?state=temporary",
    );

    resolveAuthorization({ state: "authorized", refreshable: true });
    await waitFor(() =>
      stripAnsi(transcript.render(100).join("\n")).includes("MCP OAuth authorized: github."),
    );
    tui.getFocus()?.handleInput?.("\x1b");

    expect(closed).toEqual([true]);
    expect(tui.getFocus()).toBe(editor);
  });

  test("restores the server manager when MCP OAuth authorization fails", async () => {
    const editor = new Editor({ model: "test-model" });
    const transcript = new Transcript();
    const layout = new AppLayout({ main: transcript, bottom: editor });
    const tui = createTuiStub();
    const controller = new McpServerManagerController({
      editor,
      bottomArea: new BottomAreaController({ layout, tui, fallback: editor }),
      transcript,
      tui,
      loadServers: () => [
        {
          id: "github",
          type: "http",
          url: "https://example.com/mcp",
          enabled: true,
          oauth: { type: "oauth2", state: "unauthorized", refreshable: false },
        },
      ],
      saveEnabledServerIds: () => {},
      authorizeServer: async () => {
        throw new Error("authorization failed");
      },
      showError: (error) => {
        transcript.addChild(new TextBlock(error instanceof Error ? error.message : String(error)));
      },
      onClose: () => {},
    });

    controller.open();
    tui.getFocus()?.handleInput?.("A");
    tui.getFocus()?.handleInput?.("\r");

    await waitFor(() =>
      stripAnsi(transcript.render(100).join("\n")).includes("authorization failed"),
    );

    expect(stripAnsi(transcript.render(100).join("\n"))).toContain("authorization failed");
  });

  test("confirms MCP OAuth sign-out and persists disablement even when draft toggles are cancelled", async () => {
    const editor = new Editor({ model: "test-model" });
    const transcript = new Transcript();
    const layout = new AppLayout({ main: transcript, bottom: editor });
    const tui = createTuiStub();
    const saved: string[][] = [];
    const closed: boolean[] = [];
    const notices: string[] = [];
    let signOutCalls = 0;
    const controller = new McpServerManagerController({
      editor,
      bottomArea: new BottomAreaController({ layout, tui, fallback: editor }),
      transcript,
      tui,
      loadServers: () => [
        { id: "filesystem", type: "stdio", command: "npx", args: [], enabled: false },
        {
          id: "github",
          type: "http",
          url: "https://example.com/mcp",
          enabled: true,
          oauth: { type: "oauth2", state: "authorized", refreshable: true },
        },
      ],
      saveEnabledServerIds: (ids) => saved.push(ids),
      signOutServer: async () => {
        signOutCalls += 1;
        return { state: "unauthorized", refreshable: false };
      },
      showError: (error) => {
        transcript.addChild(new TextBlock(error instanceof Error ? error.message : String(error)));
      },
      showNotice: (text) => notices.push(text),
      onClose: (changed) => closed.push(changed),
    });

    controller.open();
    // Toggle filesystem in draft, then open OAuth actions on github.
    tui.getFocus()?.handleInput?.(" ");
    tui.getFocus()?.handleInput?.("\x1b[B");
    tui.getFocus()?.handleInput?.("A");
    tui.getFocus()?.handleInput?.("\x1b[B");
    tui.getFocus()?.handleInput?.("\r");

    // Sign-out shows confirmation defaulting to No.
    expect(stripAnsi(layout.render(80).join("\n"))).toContain("Sign out of MCP server?");
    tui.getFocus()?.handleInput?.("\x1b");
    expect(signOutCalls).toBe(0);
    expect(stripAnsi(layout.render(80).join("\n"))).toContain("Sign out and disable");

    // Confirm sign-out.
    tui.getFocus()?.handleInput?.("\r");
    tui.getFocus()?.handleInput?.("\x1b[B");
    tui.getFocus()?.handleInput?.("\r");
    await waitFor(() =>
      notices.includes("Signed out of MCP OAuth server github. The server has been disabled."),
    );
    expect(stripAnsi(transcript.render(100).join("\n"))).not.toContain("Signed out of MCP");
    expect(signOutCalls).toBe(1);
    expect(saved).toEqual([[]]);

    // Cancelling the manager discards the filesystem toggle but still reloads for the sign-out.
    tui.getFocus()?.handleInput?.("\x1b");
    expect(saved).toEqual([[]]);
    expect(closed).toEqual([true]);
  });
});

function createHarness(save?: (serverIds: string[]) => void) {
  const editor = new Editor({ model: "test-model" });
  const transcript = new Transcript();
  const layout = new AppLayout({ main: transcript, bottom: editor });
  const tui = createTuiStub();
  const saved: string[][] = [];
  const closed: boolean[] = [];
  const controller = new McpServerManagerController({
    editor,
    bottomArea: new BottomAreaController({ layout, tui, fallback: editor }),
    transcript,
    tui,
    loadServers: () => [
      { id: "filesystem", type: "stdio", command: "npx", args: ["-y"], enabled: false },
      { id: "github", type: "stdio", command: "github-mcp", args: [], enabled: true },
    ],
    saveEnabledServerIds: (serverIds) => {
      saved.push(serverIds);
      save?.(serverIds);
    },
    showError: (error) => {
      transcript.addChild(new TextBlock(error instanceof Error ? error.message : String(error)));
    },
    onClose: (changed) => closed.push(changed),
  });

  return { controller, editor, transcript, layout, tui, saved, closed };
}
