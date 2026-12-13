import { describe, expect, test } from "bun:test";
import { ActivityBlock, ToolGroupBlock } from "../../../src/tui/components";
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
});
