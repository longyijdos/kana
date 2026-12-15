import { formatError } from "@/utils";
import { type Editor, TextBlock, type Transcript } from "../components";
import type { Tui } from "../runtime";
import { tuiTheme } from "../theme";

const DEFAULT_NOTICE_DURATION_MS = 4_500;

export type InteractionErrorReporterOptions = {
  transcript: Transcript;
  editor: Editor;
  tui: Tui;
  isEditorVisible?: () => boolean;
  noticeDurationMs?: number;
};

export class InteractionErrorReporter {
  private noticeTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: InteractionErrorReporterOptions) {}

  showRunError(error: unknown): void {
    this.options.transcript.addChild(
      new TextBlock(formatError(error), {
        color: tuiTheme.error,
      }),
    );
  }

  showInteractionError(error: unknown): void {
    if (this.options.isEditorVisible && !this.options.isEditorVisible()) {
      this.showRunError(error);
      this.options.tui.requestRender();
      return;
    }
    this.showNotice(formatError(error), "error");
  }

  showNotice(text: string, tone: "error" | "muted" = "muted"): void {
    this.clearNoticeTimer();
    this.options.editor.setNotice({ text, tone });
    this.options.tui.requestRender();

    const durationMs = this.options.noticeDurationMs ?? DEFAULT_NOTICE_DURATION_MS;
    if (durationMs > 0) {
      this.noticeTimer = setTimeout(() => {
        this.noticeTimer = undefined;
        this.options.editor.clearNotice();
        this.options.tui.requestRender();
      }, durationMs);
      this.noticeTimer.unref?.();
    }
  }

  dispose(): void {
    this.clearNoticeTimer();
    this.options.editor.clearNotice();
  }

  private clearNoticeTimer(): void {
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = undefined;
    }
  }
}
