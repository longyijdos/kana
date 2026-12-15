import { formatError } from "@/utils";
import { type Editor, TextBlock, type Transcript } from "../components";
import type { Tui } from "../runtime";
import { tuiTheme } from "../theme";
import type { AppLayout } from "./app-layout";

const DEFAULT_NOTICE_DURATION_MS = 4_500;

export type InteractionErrorReporterOptions = {
  transcript: Transcript;
  editor: Editor;
  layout?: AppLayout;
  tui: Tui;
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
    this.showNotice(formatError(error), "error");
  }

  showNotice(text: string, tone: "error" | "muted" = "muted"): void {
    this.clearNoticeTimer();
    const notice = { text, tone } as const;
    this.options.editor.setNotice(notice);
    this.options.layout?.setOverlayNotice(notice);
    this.options.tui.requestRender();

    const durationMs = this.options.noticeDurationMs ?? DEFAULT_NOTICE_DURATION_MS;
    if (durationMs > 0) {
      this.noticeTimer = setTimeout(() => {
        this.noticeTimer = undefined;
        this.options.editor.clearNotice();
        this.options.layout?.setOverlayNotice(undefined);
        this.options.tui.requestRender();
      }, durationMs);
      this.noticeTimer.unref?.();
    }
  }

  clearNotice(): void {
    this.clearNoticeTimer();
    this.options.editor.clearNotice();
    this.options.layout?.setOverlayNotice(undefined);
  }

  dispose(): void {
    this.clearNotice();
  }

  private clearNoticeTimer(): void {
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = undefined;
    }
  }
}
