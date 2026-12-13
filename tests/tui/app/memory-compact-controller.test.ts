import { describe, expect, test } from "bun:test";
import { createNoopLogger } from "@/logging";
import { MemoryCompactController } from "../../../src/tui/app/memory-compact-controller";
import { Editor, Transcript } from "../../../src/tui/components";
import { type Terminal, Tui } from "../../../src/tui/runtime";

class FakeTerminal implements Terminal {
  columns = 80;
  rows = 24;

  start(): void {}

  stop(): void {}

  write(): void {}

  notify(): void {}
}

describe("memory compact controller", () => {
  test("settles the in-place memory compaction row without adding commands to editor history", async () => {
    const editor = new Editor();
    const transcript = new Transcript();
    const compactCalls: Array<{ scope: string; request: string | undefined }> = [];
    const controller = new MemoryCompactController({
      getLogger: createNoopLogger,
      editor,
      transcript,
      tui: new Tui(new FakeTerminal()),
      onRunStart() {},
      onRunEnd() {},
      compactMemory: async (scope, request) => {
        compactCalls.push({ scope, request });
        return [{ target: "project", outcome: "unchanged" }];
      },
    });

    await controller.compact("project", "记录已完成的工作");

    expect(compactCalls).toEqual([{ scope: "project", request: "记录已完成的工作" }]);
    expect(transcript.children).toHaveLength(1);
    expect(transcript.render(80).map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""))).toEqual([
      "Memory compacted: project unchanged.",
    ]);
    editor.render(80);
    editor.handleInput("\x1b[A");
    expect(editor.getText()).toBe("");
  });
});
