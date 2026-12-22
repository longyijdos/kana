import type { Logger } from "@/logging";
import { createShellTool, normalizeToolResult } from "@/tools";
import { formatError, isRecord } from "@/utils";
import { type Editor, LocalShellBlock, type Transcript } from "../components";
import type { Tui } from "../runtime";
import { AuxiliaryRun } from "./auxiliary-run";

export type LocalShellControllerOptions = {
  editor: Editor;
  transcript: Transcript;
  tui: Tui;
  onRunStart: () => void;
  onRunEnd: () => void;
  getLogger: () => Logger;
};

export class LocalShellController {
  private readonly run: AuxiliaryRun;
  private runId = 0;

  constructor(private readonly options: LocalShellControllerOptions) {
    this.run = new AuxiliaryRun(options);
  }

  abort(): boolean {
    if (!this.run.abort()) {
      return false;
    }
    this.options.getLogger().info("local_shell.abort_requested");
    return true;
  }

  async submit(command: string): Promise<void> {
    const shellCommand = command.trim();
    const logger = this.options.getLogger();

    if (!shellCommand) {
      return;
    }

    const tool = createShellTool({ root: process.cwd() });
    const toolCallId = `local_shell_${++this.runId}`;
    const block = new LocalShellBlock(shellCommand);

    this.options.editor.clear();
    this.options.transcript.addChild(block);
    logger.debug("local_shell.started");

    await this.run.run(async (signal) => {
      const startedAt = Date.now();
      try {
        block.markExecutionStarted();
        this.options.tui.requestRender();
        const executed = await tool.execute(
          { command: shellCommand },
          {
            toolCallId,
            signal,
            update: (partialResult) => {
              block.updatePartialResult(partialResult);
              this.options.tui.requestRender();
            },
          },
        );
        const result = normalizeToolResult(executed);
        block.updateResult(result.result, result.isError ?? false, Date.now() - startedAt);
        if (result.isError) {
          const status = isRecord(result.result) ? result.result : {};
          logger.warn("local_shell.failed", {
            aborted: signal.aborted,
            exitCode: status.exitCode,
            timedOut: status.timedOut,
          });
          return;
        }
        logger.debug("local_shell.ended");
      } catch (error) {
        if (signal.aborted) {
          block.markCancelled();
          logger.debug("local_shell.cancelled");
          return;
        }
        block.updateResult({ error: formatError(error) }, true, Date.now() - startedAt);
        logger.error("local_shell.failed", { aborted: signal.aborted, error });
      }
    });
  }
}
