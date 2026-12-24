import { describe, expect, test } from "bun:test";
import { HostedToolBlock } from "../../../../src/tui/components";
import { color, stripAnsi } from "../../../../src/tui/render";
import { tuiTheme } from "../../../../src/tui/theme";

describe("hosted tool block", () => {
  test("freezes stopped hosted tool activity without an abort hint", () => {
    let now = 0;
    const block = new HostedToolBlock(
      {
        type: "hosted_tool",
        id: "web-search-active",
        name: "web_search",
        status: "in_progress",
      },
      () => now,
    );

    now = 2_000;
    expect(stripAnsi(block.render(80)[0] ?? "")).toBe("◆ Searching the web (2s) (Esc to abort)");

    block.stopTimer();
    now = 7_000;

    expect(stripAnsi(block.render(80)[0] ?? "")).toBe("◆ Searching the web (2s)");
  });

  test("renders cancelled hosted tool activity as stopped", () => {
    const block = new HostedToolBlock({
      type: "hosted_tool",
      id: "web-search-cancelled",
      name: "web_search",
      status: "cancelled",
    });

    const rendered = block.render(80)[0] ?? "";

    expect(stripAnsi(rendered)).toBe("◆ Web search stopped");
    expect(rendered).toContain(color("◆ Web search stopped", tuiTheme.textMuted));
  });

  test("renders interrupted hosted tool activity distinctly from completed and cancelled", () => {
    const searchBlock = new HostedToolBlock({
      type: "hosted_tool",
      id: "web-search-interrupted",
      name: "web_search",
      status: "interrupted",
    });
    const providerBlock = new HostedToolBlock({
      type: "hosted_tool",
      id: "provider-tool-interrupted",
      name: "code_interpreter",
      status: "interrupted",
    });

    const renderedSearch = searchBlock.render(80)[0] ?? "";
    const renderedProvider = providerBlock.render(80)[0] ?? "";

    expect(searchBlock.hasActiveTimer()).toBe(false);
    expect(stripAnsi(renderedSearch)).toBe("◆ Web search interrupted");
    expect(renderedSearch).toContain(color("◆ Web search interrupted", tuiTheme.warning));
    expect(stripAnsi(renderedProvider)).toBe("◆ Provider tool interrupted · code_interpreter");
  });

  test("keeps summary-only in-progress hosted tool blocks static without timers or abort hints", () => {
    let now = 0;
    const block = new HostedToolBlock(
      {
        type: "hosted_tool",
        id: "web-search-legacy",
        name: "web_search",
        status: "in_progress",
      },
      () => now,
      { summaryOnly: true },
    );

    expect(block.hasActiveTimer()).toBe(false);
    expect(stripAnsi(block.render(80)[0] ?? "")).toBe("◆ Searching the web");

    now = 5_000;
    expect(stripAnsi(block.render(80)[0] ?? "")).toBe("◆ Searching the web");
  });
});
