import { describe, expect, test } from "bun:test";
import { ActivityBlock, TextBlock, ToolGroupBlock, Transcript } from "../../../src/tui/components";
import { stripAnsi } from "../../../src/tui/render";
import { ANIMATION_FRAME_INTERVAL_MS, Tui } from "../../../src/tui/runtime";
import { VirtualTerminal } from "./virtual-terminal";

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Tui shared animation clock", () => {
  test("animates active activity blocks in place without full redraws and stops on settle", async () => {
    const terminal = new VirtualTerminal({ columns: 80, rows: 12 });
    let now = 1_000;
    const tui = new Tui(terminal, () => now);
    const activity = new ActivityBlock("Compacting context…");
    tui.addChild(activity);

    tui.start();
    await Promise.resolve();
    const initialWrites = terminal.writes.length;
    expect(terminal.screen[0]).toBe("◉ Compacting context…");

    now += 400;
    await wait(ANIMATION_FRAME_INTERVAL_MS + 35);
    expect(terminal.writes.length).toBeGreaterThan(initialWrites);
    const incrementalWrites = terminal.writes.slice(initialWrites);
    expect(incrementalWrites.some((write) => write.includes("\x1b[2J"))).toBe(false);
    expect(terminal.screen[0]).toBe("◉ Compacting context…");

    activity.setSettled("Compacted context.");
    tui.requestRender();
    await wait(30);
    const writesAfterSettle = terminal.writes.length;
    expect(terminal.screen[0]).toBe("Compacted context.");

    now += 400;
    await wait(ANIMATION_FRAME_INTERVAL_MS + 35);
    expect(terminal.writes.length).toBe(writesAfterSettle);

    tui.stop();
  });

  test("pauses animation when ToolGroupBlock working timer pauses for tool approval", async () => {
    const terminal = new VirtualTerminal({ columns: 80, rows: 12 });
    let now = 1_000;
    const tui = new Tui(terminal, () => now);
    const group = new ToolGroupBlock([], () => now);
    group.startWorking();
    tui.addChild(group);

    tui.start();
    await Promise.resolve();
    const initialWrites = terminal.writes.length;

    now += 350;
    await wait(ANIMATION_FRAME_INTERVAL_MS + 35);
    expect(terminal.writes.length).toBeGreaterThan(initialWrites);

    group.stopWorkingTimer();
    tui.requestRender();
    await wait(30);
    const writesAfterPause = terminal.writes.length;
    expect(stripAnsi(terminal.screen[0] ?? "")).toBe("◉ Working");

    now += 350;
    await wait(ANIMATION_FRAME_INTERVAL_MS + 35);
    expect(terminal.writes.length).toBe(writesAfterPause);

    tui.stop();
  });

  test("freezes off-screen animated rows so animation frames never trigger full redraws or clear scrollback", async () => {
    const terminal = new VirtualTerminal({ columns: 80, rows: 12 });
    let now = 1_000;
    const tui = new Tui(terminal, () => now);
    const transcript = new Transcript();
    const offscreenActivity = new ActivityBlock("Authorizing MCP server docs…", {
      bodyLines: ["Open https://example.com/oauth/authorize?code=very-long-token"],
    });
    transcript.addChild(offscreenActivity);
    for (let index = 0; index < 15; index += 1) {
      transcript.addChild(new TextBlock(`History line ${index + 1}`));
    }
    tui.addChild(transcript);

    tui.start();
    await Promise.resolve();
    const writesAfterFirstPaint = terminal.writes.length;

    for (let frame = 0; frame < 4; frame += 1) {
      now += 200;
      await wait(ANIMATION_FRAME_INTERVAL_MS + 25);
    }

    const animationWrites = terminal.writes.slice(writesAfterFirstPaint);
    expect(animationWrites.some((write) => write.includes("\x1b[2J"))).toBe(false);
    expect(animationWrites.some((write) => write.includes("\x1b[3J"))).toBe(false);

    // Real off-screen state changes still redraw when settled.
    offscreenActivity.setSettled("Authorized MCP server docs.");
    tui.requestRender();
    await wait(30);
    expect(terminal.writes.length).toBeGreaterThan(writesAfterFirstPaint);

    tui.stop();
  });

  test("preserves frozen off-screen animation phase across timer stop and subsequent renders", async () => {
    const terminal = new VirtualTerminal({ columns: 80, rows: 12 });
    let now = 1_000;
    const tui = new Tui(terminal, () => now);
    const transcript = new Transcript();
    const startupActivity = new ActivityBlock("Starting MCP servers…");
    transcript.addChild(startupActivity);
    tui.addChild(transcript);

    tui.start();
    await Promise.resolve();

    // Advance while the animated row is still visible on screen.
    now += 225;
    await wait(ANIMATION_FRAME_INTERVAL_MS + 25);

    // Push the animated row off-screen with a long OAuth authorization block.
    const longUrl = `https://example.com/oauth/authorize?state=${"a".repeat(380)}`;
    transcript.addChild(
      new TextBlock(`Authorize MCP server docs in your browser:\n${longUrl}\n\n\n\n\n\n\n`),
    );
    tui.requestRender();
    await wait(30);

    // Let one animation tick freeze the off-screen row and stop the timer.
    now += 150;
    await wait(ANIMATION_FRAME_INTERVAL_MS + 35);
    const writesAfterStop = terminal.writes.length;

    // A no-op render after the timer stopped must not clear screen or scrollback.
    tui.requestRender();
    await wait(30);
    const noOpWrites = terminal.writes.slice(writesAfterStop);
    expect(noOpWrites.some((write) => write.includes("\x1b[2J"))).toBe(false);
    expect(noOpWrites.some((write) => write.includes("\x1b[3J"))).toBe(false);

    // Updating an off-screen active progress row redraws once, then freezes again.
    startupActivity.setActive("[1/2] MCP server files ready · 2 tools.");
    tui.requestRender();
    await wait(30);
    const writesAfterProgress = terminal.writes.length;
    expect(
      terminal.writes
        .slice(writesAfterStop, writesAfterProgress)
        .some((write) => write.includes("[1/2] MCP server files ready · 2 tools.")),
    ).toBe(true);

    for (let frame = 0; frame < 4; frame += 1) {
      now += 150;
      await wait(ANIMATION_FRAME_INTERVAL_MS + 25);
    }
    const postProgressWrites = terminal.writes.slice(writesAfterProgress);
    expect(postProgressWrites.some((write) => write.includes("\x1b[2J"))).toBe(false);
    expect(postProgressWrites.some((write) => write.includes("\x1b[3J"))).toBe(false);

    // Settling the off-screen activity is a real content change and still redraws.
    startupActivity.setSettled("Started MCP servers.");
    tui.requestRender();
    await wait(30);
    const settleWrites = terminal.writes.slice(writesAfterProgress);
    expect(settleWrites.some((write) => write.includes("Started MCP servers."))).toBe(true);

    tui.stop();
  });
});
