import { formatError } from "@/utils";
import { TextBlock, type Transcript } from "../components";
import { tuiTheme } from "../theme";

export type InteractionErrorReporterOptions = {
  transcript: Transcript;
};

export class InteractionErrorReporter {
  constructor(private readonly options: InteractionErrorReporterOptions) {}

  showRunError(error: unknown): void {
    this.append(error);
  }

  showInteractionError(error: unknown): void {
    this.append(error);
  }

  private append(error: unknown): void {
    this.options.transcript.addChild(
      new TextBlock(formatError(error), {
        color: tuiTheme.error,
      }),
    );
  }
}
