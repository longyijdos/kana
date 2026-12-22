import { describe, expect, test } from "bun:test";
import { createNoopLogger } from "@/logging";
import { LocalShellController } from "../../../src/tui/app/local-shell-controller";
import { collectTranscriptToolBlocks, Editor, Transcript } from "../../../src/tui/components";
import { stripAnsi } from "../../../src/tui/render";
import { type Terminal, type TerminalNotification, Tui } from "../../../src/tui/runtime";

class FakeTerminal implements Terminal {
  writes: string[] = [];
  input?: (data: string) => void;
  resize?: () => void;
  columns = 80;
  rows = 24;

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.input = onInput;
    this.resize = onResize;
  }

  stop(): void {}

  write(data: string): void {
    this.writes.push(data);
  }

  notify(_notification: TerminalNotification): void {}
}

describe("local shell controller", () => {
  test("runs user shell commands without requesting tool approval", async () => {
    const transcript = new Transcript();
    const editor = new Editor();
    const controller = new LocalShellController({
      getLogger: createNoopLogger,
      editor,
      transcript,
      tui: new Tui(new FakeTerminal()),
      onRunStart() {},
      onRunEnd() {},
    });

    await controller.submit("printf local-shell");

    const lines = transcript.render(100).map(stripAnsi);

    expect(lines[0]).toMatch(/^\$ printf local-shell · \d+ ms$/);
    expect(lines).toContain("  local-shell");
    expect(lines.join("\n")).not.toContain("exit 0");
    expect(lines.join("\n")).not.toContain("stdout:");
    expect(lines.join("\n")).not.toContain("stderr:");
    expect(lines).not.toContain("Allow Kana to run shell?");
    expect(collectTranscriptToolBlocks(transcript)).toEqual([]);

    editor.render(80);
    editor.handleInput("\x1b[A");
    expect(editor.getText()).toBe("");
  });
});
