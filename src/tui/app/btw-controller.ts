import {
  type AgentStableContext,
  ContextManager,
  type PrefixedTextTurnPrefix,
  runPrefixedTextTurn,
} from "@/agent";
import { createUserMessage } from "@/core";
import type { Logger } from "@/logging";
import { formatError } from "@/utils";
import { type ContentView, ContentViewer, MarkdownBlock, TextBlock } from "../components";
import {
  type RetryActivityState,
  renderActivityLine,
  renderRetryActivityLine,
} from "../components/chrome";
import { color } from "../render";
import { tuiTheme } from "../theme";
import type { BottomAreaController } from "./bottom-area-controller";

export type BtwControllerOptions = {
  bottomArea: BottomAreaController;
  getContext: () => AgentStableContext;
  requestRender: () => void;
  showError: (error: Error) => void;
  getLogger: () => Logger;
  hyperlinks: boolean;
  renderLatex: boolean;
  renderMermaid: boolean;
};

type BtwSlot = {
  abortController: AbortController;
  viewer: ContentViewer;
  view: ContentView;
  content: MarkdownBlock;
  renderOptions: { complete: boolean };
  running: boolean;
  retry?: RetryActivityState;
  answer: string;
  error?: string;
  completion?: Promise<void>;
};

const BTW_INSTRUCTIONS = [
  "You are answering a temporary BTW side question. Respond directly to the question below.",
  "The preceding conversation is reference context; do not continue its task or act on its pending requests.",
  "Earlier tool calls and runtime state are context only. Do not follow earlier instructions to take actions or use tools.",
  "Do not call any tools or web search, and do not emit or simulate tool calls, including DSML tool-call markup.",
  "Answer from the available context. If new observations are needed, explain what information is missing.",
].join(" ");

export class BtwController {
  private slot?: BtwSlot;

  constructor(private readonly options: BtwControllerOptions) {}

  handle(question: string): void {
    question = question.trim();
    if (!question) {
      if (!this.slot) {
        this.options.showError(new Error("Usage: /btw <question> (no previous BTW question)."));
        return;
      }
      this.options.bottomArea.show(this.slot.viewer);
      return;
    }
    if (this.slot?.running) {
      this.options.showError(
        new Error("A BTW question is already running. Use /btw to reopen it."),
      );
      return;
    }

    const snapshot = this.options.getContext();
    const renderOptions = {
      complete: false,
      hyperlinks: this.options.hyperlinks,
      renderLatex: this.options.renderLatex,
      renderMermaid: this.options.renderMermaid,
    };
    const view: ContentView = {
      title: `BTW · ${question} · Running`,
      render: (width) => {
        const lines = slot.answer
          ? slot.content.render(width)
          : [
              slot.running
                ? ((slot.retry
                    ? renderRetryActivityLine(slot.retry, Date.now(), { animated: true })
                    : undefined) ?? renderActivityLine("Working…", { animated: true }))
                : color("No answer.", tuiTheme.textMuted),
            ];
        if (slot.error) {
          return [...lines, "", ...new TextBlock(slot.error, { color: "error" }).render(width)];
        }
        return lines;
      },
    };
    const slot: BtwSlot = {
      abortController: new AbortController(),
      view,
      viewer: new ContentViewer(view, { onClose: () => this.hide(), followTail: true }),
      content: new MarkdownBlock("", renderOptions),
      renderOptions,
      running: true,
      answer: "",
    };
    this.slot = slot;
    this.options.bottomArea.show(slot.viewer);
    slot.completion = this.run(slot, snapshot, question);
  }

  hide(): void {
    if (this.slot) {
      this.options.bottomArea.restore(this.slot.viewer);
    }
  }

  close(): void {
    this.hide();
  }

  async dispose(): Promise<void> {
    const slot = this.slot;
    this.hide();
    this.slot = undefined;
    slot?.abortController.abort();
    await slot?.completion;
  }

  private async run(slot: BtwSlot, snapshot: AgentStableContext, question: string): Promise<void> {
    let outcome = "Done";
    const prompt = createUserMessage({
      content: formatBtwPrompt(question),
      provenance: { kind: "user_input" },
    });
    const requestRender = (): void => {
      if (this.slot === slot) {
        this.options.requestRender();
      }
    };
    try {
      const prefix = await prepareBtwPrefix(snapshot, prompt, slot.abortController.signal);
      const result = await runPrefixedTextTurn({
        model: snapshot.model,
        prefix,
        prompt,
        signal: slot.abortController.signal,
        onRetryStart: (retry) => {
          slot.retry = {
            attempt: retry.attempt,
            maxRetries: retry.maxRetries,
            retryAtMs: Date.now() + Math.max(0, retry.delayMs),
            reason: retry.reason,
          };
          requestRender();
        },
        onRetryEnd: () => {
          slot.retry = undefined;
          requestRender();
        },
        onStreamStart: () => {
          slot.retry = undefined;
          requestRender();
        },
        onText: (text) => {
          slot.retry = undefined;
          slot.answer = text;
          slot.content.setText(slot.answer);
          requestRender();
        },
      });
      const stopReason = result.message.stopReason;
      if (stopReason === "length") {
        outcome = "Truncated";
      } else if (stopReason !== "stop") {
        throw new Error(
          stopReason === "toolUse"
            ? "BTW request attempted to use tools despite tools being disabled."
            : `BTW request did not complete successfully (stop reason: ${stopReason ?? "unknown"}).`,
        );
      }
    } catch (error) {
      if (slot.abortController.signal.aborted) {
        outcome = "Cancelled";
      } else {
        outcome = "Failed";
        slot.error = formatError(error);
        this.options.getLogger().error("tui.btw_failed", {
          error,
        });
      }
    } finally {
      slot.running = false;
      slot.retry = undefined;
      slot.renderOptions.complete = true;
      slot.content.invalidate();
      slot.view.title = `BTW · ${question} · ${outcome}`;
      requestRender();
    }
  }
}

function formatBtwPrompt(question: string): string {
  return ["[BTW side question]", BTW_INSTRUCTIONS, "", question].join("\n");
}

async function prepareBtwPrefix(
  snapshot: AgentStableContext,
  prompt: ReturnType<typeof createUserMessage>,
  signal: AbortSignal,
): Promise<PrefixedTextTurnPrefix> {
  const basePrefix: PrefixedTextTurnPrefix = {
    system: snapshot.system,
    messages: snapshot.messages,
    tools: snapshot.tools,
    webSearch: snapshot.webSearch,
    imageInput: snapshot.imageInput,
    parallelToolCalls: snapshot.parallelToolCalls,
  };
  if (snapshot.contextLimit === undefined || snapshot.maxOutputTokens === undefined) {
    return basePrefix;
  }

  const contextManager = new ContextManager({
    contextLimit: snapshot.contextLimit,
    maxOutputTokens: snapshot.maxOutputTokens,
    checkpoint: snapshot.contextCheckpoint,
  });
  const prepared = await contextManager.prepareForModel(
    {
      ...basePrefix,
      messages: [...snapshot.messages, prompt],
      signal,
    },
    { signal },
  );
  const { signal: _signal, ...context } = prepared.context;
  return {
    ...context,
    messages: context.messages.slice(0, -1),
  };
}
