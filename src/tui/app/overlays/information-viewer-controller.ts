import type { KanaUsageScope, KanaUsageSummary } from "@/kana";
import { type Editor, MarkdownBlock, UsageSummaryBlock } from "../../components";
import {
  formatPromptCommandHelpLine,
  formatPromptShortcutHelpLine,
  PROMPT_COMMANDS,
  PROMPT_COMMANDS_TITLE,
  PROMPT_HELP_TITLE,
  PROMPT_SHORTCUTS,
  PROMPT_SHORTCUTS_TITLE,
  PROMPT_SKILL_SHORTCUT,
  PROMPT_SKILLS_TITLE,
  PROMPT_TEMPLATE_SHORTCUT,
  PROMPT_TEMPLATES_TITLE,
} from "../../components/editor/commands";
import { bold, color, wrapPlainText } from "../../render";
import { tuiTheme } from "../../theme";
import type { MemoryScope } from "../memory-compact-controller";
import type { StatusProjectionController } from "../status-projection-controller";
import type { ContentViewerController } from "./content-viewer-controller";

export type InformationViewerControllerOptions = {
  editor: Editor;
  contentViewer: ContentViewerController;
  status: StatusProjectionController;
  cleanMode: boolean;
  hyperlinks: boolean;
  renderLatex: boolean;
  renderMermaid: boolean;
  loadMemory: (target: Exclude<MemoryScope, "both">) => string;
  loadUsage: (scope: KanaUsageScope) => KanaUsageSummary;
  renderTodos: (width: number) => string[];
  showError: (error: unknown) => void;
};

export class InformationViewerController {
  constructor(private readonly options: InformationViewerControllerOptions) {}

  openMemory(target: MemoryScope): void {
    const memoryTargets =
      target === "both" ? (["global", "project"] as const) : ([target] as const);
    const markdown = new MarkdownBlock(
      memoryTargets
        .flatMap((memoryTarget, index) => [
          ...(index > 0 ? [""] : []),
          `# ${memoryTarget === "global" ? "Global" : "Project"} memory`,
          "",
          this.options.loadMemory(memoryTarget).trim() || "No saved memory.",
        ])
        .join("\n"),
      {
        hyperlinks: this.options.hyperlinks,
        renderLatex: this.options.renderLatex,
        renderMermaid: this.options.renderMermaid,
      },
    );

    this.options.contentViewer.open({
      title: "Memory",
      render: (contentWidth) => markdown.render(contentWidth),
    });
  }

  openUsage(scope: KanaUsageScope): void {
    if (this.options.cleanMode && scope === "session") {
      this.options.showError(new Error("Session usage is unavailable in clean mode."));
      return;
    }

    const summary = this.options.loadUsage(scope);
    const usage = new UsageSummaryBlock(summary);
    this.options.editor.clear();
    this.options.contentViewer.open({
      title: `Usage · ${summary.scope}`,
      render: (contentWidth) => usage.render(contentWidth),
    });
    this.markIdle();
  }

  openHelp(): void {
    const sections = [
      {
        title: PROMPT_TEMPLATES_TITLE,
        entries: [formatPromptShortcutHelpLine(PROMPT_TEMPLATE_SHORTCUT)],
      },
      {
        title: PROMPT_SKILLS_TITLE,
        entries: [formatPromptShortcutHelpLine(PROMPT_SKILL_SHORTCUT)],
      },
      {
        title: PROMPT_COMMANDS_TITLE,
        entries: PROMPT_COMMANDS.map(formatPromptCommandHelpLine),
      },
      {
        title: PROMPT_SHORTCUTS_TITLE,
        entries: PROMPT_SHORTCUTS.map(formatPromptShortcutHelpLine),
      },
    ];

    this.options.editor.clear();
    this.options.contentViewer.open({
      title: PROMPT_HELP_TITLE,
      render: (contentWidth) =>
        sections.flatMap((section, index) => [
          ...(index > 0 ? [""] : []),
          bold(color(section.title, tuiTheme.markdownHeading)),
          ...section.entries.flatMap((entry) =>
            wrapPlainText(entry, contentWidth).map((line) => color(line, tuiTheme.muted)),
          ),
        ]),
    });
    this.markIdle();
  }

  openTodos(): void {
    this.options.contentViewer.open({
      title: "Todos",
      render: this.options.renderTodos,
    });
  }

  private markIdle(): void {
    if (!this.options.status.running) {
      this.options.status.update("idle", { activeTool: undefined });
    }
  }
}
