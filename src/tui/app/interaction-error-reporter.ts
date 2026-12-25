import { formatError } from "@/utils";
import { type Editor, TextBlock, type Transcript } from "../components";
import type { Tui } from "../runtime";

const DEFAULT_NOTICE_DURATION_MS = 4_500;

export type InteractionErrorReporterOptions = {
  transcript: Transcript;
  editor: Editor;
  tui: Tui;
  noticeDurationMs?: number;
};

export class InteractionErrorReporter {
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private readonly handleNoticeDismissed = (): void => {
    this.clearNoticeTimer();
  };

  constructor(private readonly options: InteractionErrorReporterOptions) {
    this.options.editor.onNoticeDismissed = this.handleNoticeDismissed;
  }

  showRunError(error: unknown): void {
    this.options.transcript.addChild(
      new TextBlock(formatError(error), {
        color: "error",
      }),
    );
  }

  showInteractionError(error: unknown): void {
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
        this.options.editor.setNotice(undefined);
        this.options.tui.requestRender();
      }, durationMs);
      this.noticeTimer.unref?.();
    }
  }

  clearNotice(): void {
    this.clearNoticeTimer();
    this.options.editor.setNotice(undefined);
  }

  dispose(): void {
    this.clearNotice();
    if (this.options.editor.onNoticeDismissed === this.handleNoticeDismissed) {
      this.options.editor.onNoticeDismissed = undefined;
    }
  }

  private clearNoticeTimer(): void {
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = undefined;
    }
  }
}
