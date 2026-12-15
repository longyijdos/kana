import { describe, expect, test } from "bun:test";
import { ContextCompactController } from "../../../src/tui/app/context-compact-controller";
import { Transcript } from "../../../src/tui/components";
import { stripAnsi } from "../../../src/tui/render";
import type { Tui } from "../../../src/tui/runtime";
import { deferred } from "../../helpers/async-control";

describe("context compact controller", () => {
  test("settles the active compaction row in place when compaction completes", async () => {
    const pending = deferred();
    const transcript = new Transcript();
    let renderCount = 0;
    const controller = new ContextCompactController({
      transcript,
      tui: {
        requestRender: () => {
          renderCount += 1;
        },
      } as unknown as Tui,
      canCompact: () => true,
      compact: () => pending.promise,
    });

    const operation = controller.compact();

    expect(renderTranscript(transcript)).toBe("◉ Compacting context… (Esc to abort)");
    expect(renderCount).toBe(1);

    expect(controller.handleCompacted("Context compacted · 60.8k → ~14.8k tokens")).toBe(true);
    expect(renderTranscript(transcript)).toBe("Context compacted · 60.8k → ~14.8k tokens");

    pending.resolve();
    await operation;

    expect(renderTranscript(transcript)).toBe("Context compacted · 60.8k → ~14.8k tokens");
    expect(transcript.children).toHaveLength(1);
    expect(renderCount).toBe(2);
  });

  test("settles the active row in place when compaction reports an error", async () => {
    const transcript = new Transcript();
    const controller = new ContextCompactController({
      transcript,
      tui: { requestRender() {} } as unknown as Tui,
      canCompact: () => true,
      compact: async () => {
        controller.handleError("compaction failed");
        throw new Error("compaction failed");
      },
    });

    await expect(controller.compact()).resolves.toBeUndefined();

    expect(renderTranscript(transcript)).toBe("compaction failed");
    expect(transcript.children).toHaveLength(1);
  });
});

function renderTranscript(transcript: Transcript): string {
  return stripAnsi(transcript.render(80).join("\n"));
}
