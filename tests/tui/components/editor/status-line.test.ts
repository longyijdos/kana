import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Editor } from "@/tui/components";
import { color, stripAnsi } from "@/tui/render";
import { tuiTheme } from "@/tui/theme";
import { readGitBranch } from "@/tui/utils/git-branch";

describe("prompt editor status line", () => {
  test("renders model, context meter, approval mode, goal progress, and git branch", () => {
    const editor = new Editor({ model: "deepseek-v4-pro · high" });

    editor.updateStatus({
      contextUsage: { usedTokens: 180_000, limitTokens: 1_000_000, usedPercent: 18 },
      approvalMode: "unless_trusted",
      goalProgress: { round: 2, maxRounds: 5 },
      gitBranch: "feat/tui",
      cwd: "/tmp/kana",
    });

    const statusLine = editor.render(120).at(-1) ?? "";
    const rendered = stripAnsi(statusLine);

    expect(rendered).toStartWith(
      "deepseek-v4-pro · high │ ctx ━━──────── 180k/1M (18%) │ Goal 2/5",
    );
    expect(rendered).not.toContain("Ask");
    expect(rendered).toEndWith("/tmp/kana (feat/tui)");
    expect(rendered).not.toContain("Idle");
    expect(rendered).not.toContain("Ctrl+C exit");
    expect(statusLine).toContain(color("180k/1M (18%)", tuiTheme.info));
  });

  test("colors context usage by warning and error thresholds and highlights auto-approve", () => {
    const editor = new Editor({ model: "deepseek-v4-pro · high" });

    editor.updateStatus({
      contextUsage: { usedTokens: 152_000, limitTokens: 200_000, usedPercent: 76 },
      approvalMode: "never",
      cwd: "/tmp/kana",
    });
    const warningLine = editor.render(120).at(-1) ?? "";
    expect(warningLine).toContain(color("152k/200k (76%)", tuiTheme.warning));
    expect(warningLine).toContain(color("Auto-approve", tuiTheme.warning));

    editor.updateStatus({
      contextUsage: { usedTokens: 886_000, limitTokens: 1_000_000, usedPercent: 89 },
      approvalMode: "always",
      cwd: "/tmp/kana",
    });
    const errorLine = editor.render(120).at(-1) ?? "";
    expect(stripAnsi(errorLine)).toContain("ctx ━━━━━━━━━─ 886k/1M (89%)");
    expect(errorLine).toContain(color("886k/1M (89%)", tuiTheme.error));
    expect(stripAnsi(errorLine)).toContain("Always ask");
  });

  test("drops the context bar and branch gracefully on narrow terminals and long paths", () => {
    const editor = new Editor({ model: "deepseek-v4-pro · high" });
    editor.updateStatus({
      contextUsage: { usedTokens: 84_000, limitTokens: 200_000, usedPercent: 42 },
      approvalMode: "never",
      gitBranch: "feature/very-long-branch-name",
      cwd: "/tmp/kana",
    });

    const compact = stripAnsi(editor.render(78).at(-1) ?? "");
    expect(compact).toContain("ctx 84k/200k (42%)");
    expect(compact).toContain("Auto-approve");
    expect(compact).not.toContain("━━━━");

    const minimal = stripAnsi(editor.render(66).at(-1) ?? "");
    expect(minimal).toContain("ctx 42%");
    expect(minimal).toContain("Auto-approve");
    expect(minimal).not.toContain("feature/very-long-branch-name");

    editor.updateStatus({
      contextUsage: { usedTokens: 84_000, limitTokens: 200_000, usedPercent: 42 },
      approvalMode: "never",
      gitBranch: "main",
      cwd: "/Users/example/workspaces/very-deep-nested-directory-for-long-path-check/kana",
    });
    const longPath = stripAnsi(editor.render(120).at(-1) ?? "");
    expect(longPath).toContain("ctx 42%");
    expect(longPath.length).toBeLessThanOrEqual(120);
  });

  test("keeps clean mode visible in the status line", () => {
    const editor = new Editor({
      cleanMode: true,
      model: "deepseek-v4-pro · high",
    });

    const rendered = stripAnsi(editor.render(120).at(-1) ?? "");

    expect(rendered).toStartWith("deepseek-v4-pro · high │ Clean");
  });

  test("renders active Plan checklist below the status line and hides it when completed", () => {
    const editor = new Editor({ model: "deepseek-v4-pro · high" });
    editor.setTodoItems([
      { content: "Inspect architecture", status: "completed" },
      { content: "Refactor renderer", status: "in_progress" },
      { content: "Run full check", status: "pending" },
    ]);

    const lines = editor.render(120, 14).map(stripAnsi);
    expect(lines.some((line) => line.includes("Plan · 1/3 completed · 1 active"))).toBe(true);
    expect(lines.some((line) => line.includes("◉ Refactor renderer"))).toBe(true);

    editor.setTodoItems([
      { content: "Inspect architecture", status: "completed" },
      { content: "Refactor renderer", status: "completed" },
      { content: "Run full check", status: "completed" },
    ]);
    expect(editor.render(120, 14).map(stripAnsi).join("\n")).not.toContain("Plan ·");
  });

  test("hides status line and Plan while the slash command palette is open", () => {
    const editor = new Editor({ model: "deepseek-v4-pro · high" });
    editor.setTodoItems([{ content: "Active task", status: "in_progress" }]);

    editor.setText("/");
    const paletteView = stripAnsi(editor.render(120).join("\n"));
    expect(paletteView).not.toContain("deepseek-v4-pro · high");
    expect(paletteView).not.toContain("Plan ·");

    editor.setText("/quit ");
    const restoredView = stripAnsi(editor.render(120).join("\n"));
    expect(restoredView).toContain("deepseek-v4-pro · high");
    expect(restoredView).toContain("Plan ·");
  });

  test("reads git branch from .git directories, worktree gitdir files, and detached HEADs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kana-git-branch-"));
    try {
      expect(readGitBranch(root)).toBeUndefined();

      const repo = path.join(root, "repo");
      const nested = path.join(repo, "src", "tui");
      fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/feat/status\n");
      expect(readGitBranch(nested)).toBe("feat/status");

      fs.writeFileSync(
        path.join(repo, ".git", "HEAD"),
        "0123456789abcdef0123456789abcdef01234567\n",
      );
      expect(readGitBranch(nested)).toBe("0123456");

      const worktreeGitDir = path.join(root, "worktree-meta");
      const worktree = path.join(root, "worktree");
      fs.mkdirSync(worktreeGitDir, { recursive: true });
      fs.mkdirSync(worktree, { recursive: true });
      fs.writeFileSync(path.join(worktreeGitDir, "HEAD"), "ref: refs/heads/worktree-branch\n");
      fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);
      expect(readGitBranch(worktree)).toBe("worktree-branch");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
