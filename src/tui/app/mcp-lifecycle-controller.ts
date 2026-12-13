import { formatError } from "@/utils";
import { ActivityBlock, TextBlock, type Transcript } from "../components";
import type { Tui } from "../runtime";
import { tuiTheme } from "../theme";

export type McpLoadResult = {
  status?: string;
  warnings?: readonly string[];
};

export type McpLifecycleControllerOptions = {
  transcript: Transcript;
  tui: Tui;
  load?: (onProgress: (status: string) => void, signal: AbortSignal) => Promise<McpLoadResult>;
  reload?: (onProgress: (status: string) => void, signal: AbortSignal) => Promise<McpLoadResult>;
  isStopping: () => boolean;
  onMcpChanged: () => void;
  onReady: () => void;
  focusEditor: () => void;
  clearFocus: () => void;
};

type ActiveMcpOperation = {
  readonly id: symbol;
  readonly label: string;
  readonly block: ActivityBlock;
  readonly controller: AbortController;
};

export class McpLifecycleController {
  private loaded: boolean;
  private loadPromise?: Promise<boolean>;
  private activeOperation?: ActiveMcpOperation;
  private isLoading = false;

  constructor(private readonly options: McpLifecycleControllerOptions) {
    this.loaded = options.load === undefined;
  }

  get loading(): boolean {
    return this.isLoading;
  }

  cancel(): boolean {
    const controller = this.activeOperation?.controller;
    if (!controller || controller.signal.aborted) {
      return false;
    }

    controller.abort(new Error("MCP loading was cancelled."));
    return true;
  }

  load(): Promise<boolean> {
    if (this.loaded || this.options.load === undefined) {
      return Promise.resolve(true);
    }
    if (this.loadPromise) {
      return this.loadPromise;
    }

    const operation = this.beginLoading("Starting MCP servers...");
    const signal = operation.controller.signal;

    this.loadPromise = this.options
      .load((status) => this.updateProgress(operation, status), signal)
      .then((result) => {
        if (this.options.isStopping()) {
          this.endLoading(operation);
          return false;
        }
        if (signal.aborted) {
          return this.finishCancellation(operation, "MCP startup cancelled.", true);
        }

        this.loaded = true;
        this.endLoading(operation);
        this.settleResult(operation.block, result);
        this.options.onMcpChanged();
        this.options.focusEditor();
        this.options.tui.requestRender();
        this.options.onReady();
        return true;
      })
      .catch((error) => {
        if (signal.aborted) {
          return this.finishCancellation(operation, "MCP startup cancelled.", true);
        }
        this.endLoading(operation);
        if (!this.options.isStopping()) {
          operation.block.setSettled(`Failed to start MCP servers: ${formatError(error)}`, "error");
          this.options.focusEditor();
          this.options.tui.requestRender();
        }
        return false;
      });

    return this.loadPromise;
  }

  async reload(): Promise<void> {
    const reload = this.options.reload;
    if (!reload || this.options.isStopping() || this.isLoading) {
      return;
    }

    const operation = this.beginLoading("Reloading MCP servers...");
    const signal = operation.controller.signal;

    try {
      const result = await reload((status) => this.updateProgress(operation, status), signal);
      if (this.options.isStopping()) {
        return;
      }
      if (signal.aborted) {
        this.finishCancellation(operation, "MCP reload cancelled.", false);
        return;
      }

      this.settleResult(operation.block, result);
      this.options.onMcpChanged();
      this.options.focusEditor();
      this.options.tui.requestRender();
    } catch (error) {
      if (this.options.isStopping()) {
        return;
      }
      if (signal.aborted) {
        this.finishCancellation(operation, "MCP reload cancelled.", false);
        return;
      }

      operation.block.setSettled(`Failed to reload MCP servers: ${formatError(error)}`, "error");
      // Runtime failure clears the registry. Recreate the idle Agent so its
      // gateways cannot retain the manager that was just closed.
      this.options.onMcpChanged();
      this.options.focusEditor();
      this.options.tui.requestRender();
    } finally {
      const shouldNotifyReady = this.activeOperation === operation;
      this.endLoading(operation);
      if (shouldNotifyReady && !this.options.isStopping()) {
        this.options.onReady();
      }
    }
  }

  private beginLoading(label: string): ActiveMcpOperation {
    this.isLoading = true;
    const block = new ActivityBlock(label, { hint: "Esc to cancel" });
    const operation: ActiveMcpOperation = {
      id: Symbol("mcp-loading"),
      label,
      block,
      controller: new AbortController(),
    };
    this.activeOperation = operation;
    this.options.transcript.addChild(block);
    this.options.clearFocus();
    this.options.tui.requestRender();
    return operation;
  }

  private updateProgress(operation: ActiveMcpOperation, status: string): void {
    if (
      this.options.isStopping() ||
      this.activeOperation !== operation ||
      operation.controller.signal.aborted
    ) {
      return;
    }

    operation.block.setActive(operation.label, { detail: status, hint: "Esc to cancel" });
    this.options.tui.requestRender();
  }

  private endLoading(operation: ActiveMcpOperation): void {
    // A completed callback must not clear a newer reload operation's state.
    if (this.activeOperation !== operation) {
      return;
    }

    this.activeOperation = undefined;
    this.isLoading = false;
  }

  private finishCancellation(
    operation: ActiveMcpOperation,
    message: string,
    initialLoad: boolean,
  ): boolean {
    this.endLoading(operation);
    if (this.options.isStopping()) {
      return false;
    }

    if (initialLoad) {
      this.loaded = true;
    }
    operation.block.setSettled(message, "muted");
    this.options.onMcpChanged();
    this.options.focusEditor();
    this.options.tui.requestRender();
    this.options.onReady();
    return true;
  }

  private settleResult(block: ActivityBlock, result: McpLoadResult): void {
    if (result.status !== undefined) {
      block.setSettled(result.status, "muted");
    } else {
      this.options.transcript.removeChild(block);
    }
    for (const warning of result.warnings ?? []) {
      this.options.transcript.addChild(new TextBlock(warning, { color: tuiTheme.error }));
    }
  }
}
