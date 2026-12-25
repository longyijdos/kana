import type {
  Agent,
  BeforeToolExecutionHook,
  BeforeToolExecutionResult,
  ContextCheckpoint,
} from "@/agent";
import {
  createUserMessage,
  type Message,
  type ToolCallContent,
  type UserImage,
  type UserMessage,
} from "@/core";
import type { ConversationAgentIdentity, KanaToolApprovalMode } from "@/kana";
import { ConversationRuntime, type ConversationRuntimeEvent } from "@/kana";
import { createNoopLogger, type Logger } from "@/logging";
import type { McpOAuthHttpDiagnosticEvent } from "@/mcp";
import { formatError } from "@/utils";
import { createConfirmationPrompt, Editor, TextBlock, Transcript } from "../components";
import type { Component, Terminal } from "../runtime";
import { isCtrlC, isCtrlO, isEscape, Tui } from "../runtime";
import { applyTuiTheme } from "../theme";
import { loadTuiTheme } from "../themes";
import { readGitBranch } from "../utils/git-branch";
import { preloadSyntaxHighlighter } from "../utils/syntax-highlighter";
import { AgentEventRenderer } from "./agent-event-renderer";
import { AppLayout } from "./app-layout";
import type { KanaTuiAppOptions } from "./app-options";
import { createSlashCommandWiring, type TuiSharedContext } from "./app-wiring";
import { BackgroundActivityController } from "./background-activity-controller";
import { BottomAreaController } from "./bottom-area-controller";
import { BtwController } from "./btw-controller";
import { ImageAttachmentController } from "./image-attachment-controller";
import { InteractionErrorReporter } from "./interaction-error-reporter";
import { LocalShellController } from "./local-shell-controller";
import { McpLifecycleController } from "./mcp-lifecycle-controller";
import { McpOAuthStatusController } from "./mcp-oauth-status-controller";
import { MemoryActivityController } from "./memory-activity-controller";
import { MemoryCompactController } from "./memory-compact-controller";
import type { TuiModelSelection } from "./model-selection";
import { formatStatusModel } from "./model-selection-controller";
import { NotificationController } from "./notification-controller";
import { OverlayRegistry } from "./overlay-registry";
import type { BackgroundJobManagerController } from "./overlays/background-job-manager-controller";
import { ContentViewerController } from "./overlays/content-viewer-controller";
import type { McpServerManagerController } from "./overlays/mcp-server-manager-controller";
import type { ScheduledMessageManagerController } from "./overlays/scheduled-message-manager-controller";
import type { SubagentManagerController } from "./overlays/subagent-manager-controller";
import type { ToolHistoryController } from "./overlays/tool-history-controller";
import { QueuedInputController } from "./queued-input-controller";
import { createRunInputView } from "./run-input-view";
import { SessionLifecycleController } from "./session-lifecycle-controller";
import type { SlashCommand, SlashCommandController } from "./slash-command-controller";
import {
  formatToolApprovalMode,
  type SlashCommandOptionsController,
} from "./slash-command-options-controller";
import { StatusProjectionController } from "./status-projection-controller";
import { ToolApprovalController } from "./tool-approval-controller";

export type { KanaTuiAppOptions } from "./app-options";

export class KanaTuiApp {
  private readonly tui: Tui;
  private readonly transcript = new Transcript();
  private readonly editor: Editor;
  private readonly shutdownStatus = new TextBlock("", { color: "textMuted" });
  private readonly layout: AppLayout;
  private readonly bottomArea: BottomAreaController;
  private readonly overlays = new OverlayRegistry();
  private readonly agentEvents: AgentEventRenderer;
  private readonly sessions: SessionLifecycleController;
  private readonly conversation: ConversationRuntime<TuiModelSelection>;
  private readonly queuedInputs: QueuedInputController;
  private readonly backgroundActivity: BackgroundActivityController;
  private readonly memoryActivity: MemoryActivityController;
  private readonly status: StatusProjectionController;
  private readonly errors: InteractionErrorReporter;
  private readonly toolApproval: ToolApprovalController;
  private readonly localShell: LocalShellController;
  private readonly contentViewer: ContentViewerController;
  private readonly btw: BtwController;
  private readonly slashCommands: SlashCommandController;
  private readonly mcpServerManager?: McpServerManagerController;
  private readonly scheduledMessageManager: ScheduledMessageManagerController;
  private readonly backgroundJobManager: BackgroundJobManagerController;
  private readonly subagentManager: SubagentManagerController;
  private readonly toolHistory: ToolHistoryController;
  private readonly slashCommandOptions: SlashCommandOptionsController;
  private readonly notifications: NotificationController;
  private readonly memoryCompact: MemoryCompactController;
  private readonly imageAttachments: ImageAttachmentController;
  private readonly mcpOAuthStatus: McpOAuthStatusController;
  private readonly mcpLifecycle: McpLifecycleController;
  private readonly getLogger: () => Logger;
  private readonly unsubscribeConversationEvents: () => void;
  private stopping = false;
  private quitConfirmation?: Component;
  private stopPromise?: Promise<void>;
  private resolveStopped!: () => void;
  private readonly stoppedPromise = new Promise<void>((resolve) => {
    this.resolveStopped = resolve;
  });

  constructor(
    createAgent: (options: {
      beforeToolExecution: BeforeToolExecutionHook;
      bindBeforeToolExecution: (agent: ConversationAgentIdentity) => BeforeToolExecutionHook;
      messages?: readonly Message[];
      sessionId?: string;
      contextCheckpoint?: ContextCheckpoint;
      modelSelection?: TuiModelSelection;
    }) => Agent,
    terminal: Terminal,
    private readonly options: KanaTuiAppOptions,
  ) {
    const cleanMode = options.launch.mode === "clean";
    this.getLogger = options.diagnostics?.getLogger ?? createNoopLogger;
    // The config enables the feature but never forces OSC 8 through a terminal
    // that the runtime could not positively identify as hyperlink-capable.
    const richText = {
      hyperlinks: options.ui.config.hyperlinks && terminal.supportsHyperlinks === true,
      renderLatex: options.ui.config.renderLatex,
      renderMermaid: options.ui.config.renderMermaid,
    };
    this.conversation = new ConversationRuntime<TuiModelSelection>({
      ...options.conversation,
      createAgent: ({ configuration, ...agentOptions }) =>
        createAgent({
          ...agentOptions,
          modelSelection: configuration,
        }),
      canStartQueuedRun: () =>
        !this.status.running &&
        !this.mcpLifecycle.loading &&
        !this.overlays.hasBlockingActive() &&
        !this.quitConfirmation &&
        !this.stopping,
      getLogger: this.getLogger,
    });
    this.tui = new Tui(terminal);
    this.notifications = new NotificationController(options.ui.notification, terminal);
    this.editor = new Editor({
      cleanMode,
      collapseLongPastes: options.ui.config.collapseLongPastes,
      promptTemplates: cleanMode ? [] : options.ui.promptTemplates,
      skills: cleanMode ? [] : options.skills.load().skills,
      model: formatStatusModel(
        this.conversation.state.model.metadata,
        this.options.models?.getSettings(),
      ),
    });
    this.queuedInputs = new QueuedInputController((inputs, scheduled) => {
      this.editor.setQueuedInputs(inputs);
      this.editor.setScheduledInputSummary(scheduled);
      this.tui.requestRender();
    });
    this.queuedInputs.syncRuntimeQueue(this.conversation.inputQueue);
    this.editor.setTodoItems(this.conversation.todoState);
    this.status = new StatusProjectionController({
      editor: this.editor,
      getAgentState: () => this.conversation.state,
      estimateContextTokens: () => this.conversation.estimateContextTokens(),
    });
    this.agentEvents = new AgentEventRenderer({
      transcript: this.transcript,
      tui: this.tui,
      ...richText,
      smoothTextStreaming: options.ui.config.smoothTextStreaming,
      updateContextUsage: (contextUsage) => this.status.update({ contextUsage }),
    });
    this.layout = new AppLayout({
      main: this.transcript,
      bottom: this.editor,
      editor: this.editor,
      activity: this.agentEvents.workingIndicator,
    });
    this.bottomArea = new BottomAreaController({
      layout: this.layout,
      tui: this.tui,
      fallback: this.editor,
    });
    this.errors = new InteractionErrorReporter({
      transcript: this.transcript,
      editor: this.editor,
      layout: this.layout,
      tui: this.tui,
    });
    const showError = (error: unknown): void => this.errors.showInteractionError(error);
    const showNotice = (text: string, tone: "error" | "muted" = "muted"): void =>
      this.errors.showNotice(text, tone);
    const ui: TuiSharedContext = {
      editor: this.editor,
      bottomArea: this.bottomArea,
      transcript: this.transcript,
      tui: this.tui,
      richText,
      showError,
      showNotice,
      getLogger: this.getLogger,
    };
    this.mcpLifecycle = new McpLifecycleController({
      transcript: this.transcript,
      tui: this.tui,
      load: cleanMode ? undefined : this.options.mcp?.load,
      reload: cleanMode ? undefined : this.options.mcp?.management?.reload,
      isStopping: () => this.stopping,
      onMcpChanged: () => this.recreateAgentForMcp(),
      onReady: () => this.conversation.notifyCanStartQueuedRun(),
      focusEditor: () => {
        this.editor.setLoading(false);
        this.bottomArea.showFallback();
      },
      clearFocus: () => {
        this.editor.setLoading(true);
        this.bottomArea.clearFocus();
      },
    });
    this.contentViewer = this.overlays.register(
      new ContentViewerController({
        bottomArea: this.bottomArea,
        transcript: this.transcript,
      }),
    );
    this.btw = new BtwController({
      bottomArea: this.bottomArea,
      getContext: () => this.conversation.getStableContext(),
      requestRender: () => this.tui.requestRender(),
      showError,
      getLogger: this.getLogger,
      ...richText,
    });
    this.backgroundActivity = new BackgroundActivityController({
      editor: this.editor,
      tui: this.tui,
      getJobs: this.forActiveSession(this.options.conversation.getBackgroundJobs),
      getSubagents: this.forActiveSession(this.options.conversation.getSubagents),
    });
    this.backgroundActivity.bind();
    this.memoryActivity = new MemoryActivityController({
      source: this.options.memory.activity,
      editor: this.editor,
      tui: this.tui,
      showError,
    });
    this.memoryActivity.bind();
    this.toolApproval = new ToolApprovalController({
      ...options.toolApproval,
      editor: this.editor,
      bottomArea: this.bottomArea,
      tui: this.tui,
      onApprovalRequired: (toolName, agent) => {
        this.notifications.approvalRequired(
          agent.kind === "subagent" ? `${agent.label} · ${toolName}` : toolName,
        );
      },
      onModeChanged: (approvalMode) => {
        this.status.update({ approvalMode });
      },
    });
    this.status.update({
      approvalMode: this.toolApproval.mode,
      gitBranch: readGitBranch(),
    });
    this.bottomArea.setFallback(() => this.toolApproval.activePrompt ?? this.editor);
    this.conversation.setBeforeToolExecution(({ toolCall, signal, agent }) =>
      this.showToolApprovalPrompt(toolCall, signal, agent),
    );
    this.localShell = new LocalShellController({
      editor: this.editor,
      transcript: this.transcript,
      tui: this.tui,
      onRunStart: () => this.status.startRun(),
      onRunEnd: () => this.finishAuxiliaryRun(),
      getLogger: this.getLogger,
    });
    this.memoryCompact = new MemoryCompactController({
      editor: this.editor,
      transcript: this.transcript,
      tui: this.tui,
      compactMemory: this.options.memory.compact,
      onRunStart: () => this.status.startRun(),
      onRunEnd: () => this.finishAuxiliaryRun(),
      getLogger: this.getLogger,
    });
    this.imageAttachments = new ImageAttachmentController({
      editor: this.editor,
      tui: this.tui,
      getModelMetadata: () => this.conversation.state.model.metadata,
      getModelSettings: this.options.models?.getSettings,
      showError,
      getLogger: this.getLogger,
    });
    this.mcpOAuthStatus = new McpOAuthStatusController({
      transcript: this.transcript,
      tui: this.tui,
    });
    this.sessions = this.overlays.register(
      new SessionLifecycleController({
        conversation: this.conversation,
        editor: this.editor,
        bottomArea: this.bottomArea,
        transcript: this.transcript,
        tui: this.tui,
        ...richText,
        isRunning: () => this.status.running,
        closeOtherOverlays: () => this.overlays.closeOthers(this.sessions),
        closeContentViewer: () => this.contentViewer.close(),
        resetAgentEvents: () => this.agentEvents.resetRun(),
        clearMcpOAuthBlocks: () => this.mcpOAuthStatus.clear(),
        updateContextUsage: () => this.status.updateContextUsage(),
        showError,
        showNotice,
        stop: () => {
          this.requestExit();
        },
        submitPrompt: (prompt) => this.submitPrompt(prompt),
        activateSession: () => {
          void this.activateCurrentSession();
        },
        savedSessionsAvailable: !cleanMode,
      }),
    );
    const wiring = createSlashCommandWiring({
      ui,
      options: this.options,
      cleanMode,
      overlays: this.overlays,
      conversation: this.conversation,
      status: this.status,
      agentEvents: this.agentEvents,
      contentViewer: this.contentViewer,
      sessions: this.sessions,
      btw: this.btw,
      mcpLifecycle: this.mcpLifecycle,
      mcpOAuthStatus: this.mcpOAuthStatus,
      memoryCompact: this.memoryCompact,
      imageAttachments: this.imageAttachments,
      toolApproval: this.toolApproval,
      forActiveSession: (get) => this.forActiveSession(get),
      isStopping: () => this.stopping,
      requestExit: () => this.requestExit(),
      submitPrompt: (prompt) => this.submitPrompt(prompt),
      startGoal: (objective) => this.startGoal(objective),
      setToolApprovalMode: (mode) => this.setToolApprovalMode(mode),
      switchTheme: (themeName) => this.switchTheme(themeName),
    });
    this.slashCommands = wiring.slashCommands;
    this.mcpServerManager = wiring.mcpServerManager;
    this.scheduledMessageManager = wiring.scheduledMessageManager;
    this.backgroundJobManager = wiring.backgroundJobManager;
    this.subagentManager = wiring.subagentManager;
    this.toolHistory = wiring.toolHistory;
    this.slashCommandOptions = wiring.slashCommandOptions;
    this.unsubscribeConversationEvents = this.conversation.subscribe((event) =>
      this.handleConversationEvent(event),
    );
    this.status.updateContextUsage();
  }

  start(): void {
    this.getLogger().info("tui.started", {
      launchMode: this.options.launch.mode ?? "normal",
      resumed: this.conversation.sessionId !== undefined,
    });
    void preloadSyntaxHighlighter(this.options.ui.syntaxTheme).then(
      () => {
        if (!this.stopping) {
          this.layout.invalidate();
          this.tui.requestRender();
        }
      },
      () => undefined,
    );

    if (!this.options.launch.startInResumePicker) {
      this.sessions.initializeTranscript(this.options.conversation.initialSession?.timeline ?? []);
    }
    if (this.options.launch.mode === "clean") {
      this.transcript.addChild(
        new TextBlock("Clean mode · temporary session; customizations and saving are disabled.", {
          color: "textMuted",
        }),
      );
    }

    if (this.options.launch.initialPrompt) {
      this.editor.setText(this.options.launch.initialPrompt);
    }

    this.tui.addChild(this.layout);
    this.bottomArea.show(this.editor);
    this.tui.addInputListener((data) => this.handleGlobalInput(data));
    this.editor.onSubmit = (submit) => {
      if (submit.type === "command") {
        this.handleCommand(submit);
        return;
      }

      if (submit.type === "shell") {
        void this.submitShellCommand(submit.command);
        return;
      }

      void this.submitPrompt(submit.content, submit.images, submit.raw);
    };
    this.editor.onQueue = (submit) => {
      if (submit.type === "message") {
        this.queuePrompt(submit.content, submit.images, submit.raw);
      }
    };
    this.editor.onPasteClipboard = () => {
      void this.imageAttachments.pasteClipboard();
    };
    this.editor.onEscape = () => {
      if (this.status.running) {
        this.abort();
      }
    };
    this.editor.onError = (error) => {
      this.errors.showInteractionError(error);
    };

    this.tui.start();

    if (this.options.launch.startInResumePicker) {
      this.sessions.openResume();
      return;
    }

    void this.activateCurrentSession(this.options.launch.initialPrompt);
  }

  stop(): Promise<void> {
    if (this.stopping) {
      return this.stopPromise ?? this.stoppedPromise;
    }

    this.stopping = true;
    this.mcpLifecycle.cancel();
    this.stopPromise = this.stopInternal().finally(() => {
      this.resolveStopped();
    });
    return this.stopPromise;
  }

  waitForStop(): Promise<void> {
    return this.stoppedPromise;
  }

  private requestExit(): void {
    if (!this.memoryActivity.active) {
      void this.stop();
      return;
    }

    this.editor.clear();
    const prompt = createConfirmationPrompt({
      title: "Memory is still being organized.",
      detail: "Quit now will cancel it. Daily entries are saved.",
      cancelLabel: "No, stay",
      confirmLabel: "Yes, quit now",
      tone: "warning",
      onConfirm: () => {
        void this.stop();
      },
      onCancel: () => this.cancelExit(),
    });
    this.quitConfirmation = prompt;
    this.bottomArea.show(prompt);
  }

  private cancelExit(): void {
    const prompt = this.quitConfirmation;
    this.quitConfirmation = undefined;
    if (prompt) this.bottomArea.restore(prompt);
    this.conversation.notifyCanStartQueuedRun();
  }

  showShutdownStatus(status: string): void {
    if (!this.stopping) {
      return;
    }

    this.shutdownStatus.setText(
      this.options.lifecycle?.forceStop === undefined
        ? status
        : `${status}\nPress Ctrl+C again to force quit.`,
    );
    if (!this.transcript.children.includes(this.shutdownStatus)) {
      this.transcript.addChild(this.shutdownStatus);
    }
    this.bottomArea.clearFocus();
    this.tui.requestRender();
  }

  showMcpOAuthAuthorization(serverId: string, authorizationUrl: string): void {
    this.mcpOAuthStatus.showAuthorization(serverId, authorizationUrl);
  }

  handleMcpOAuthDiagnostic(serverId: string, diagnostic: McpOAuthHttpDiagnosticEvent): void {
    this.mcpOAuthStatus.handleDiagnostic(serverId, diagnostic);
  }

  private async stopInternal(): Promise<void> {
    this.getLogger().info("tui.stopped");
    this.quitConfirmation = undefined;
    const btwSettled = this.btw.dispose();
    this.localShell.abort();
    this.memoryCompact.abort();
    this.overlays.closeOnStop();
    this.backgroundActivity.unbind();
    this.memoryActivity.unbind();
    this.errors.dispose();
    this.unsubscribeConversationEvents();
    this.showShutdownStatus("Shutting down Kana...");
    const resumeSessionId = this.options.conversation.getResumeSessionId();
    const totalUsage = this.status.formatTotalUsage();
    const exitLines = [
      totalUsage ? formatExitLine("Token usage", totalUsage) : undefined,
      resumeSessionId ? formatExitLine("Resume", `kana resume ${resumeSessionId}`) : undefined,
    ].filter((line): line is string => Boolean(line));

    // An MCP tools/call must observe Agent cancellation before its transport is
    // closed. Otherwise shutdown can turn a normal abort into an unrelated
    // connection error and leave the server uncertain about cancellation.
    try {
      await Promise.all([this.conversation.close(), btwSettled]);
    } catch (error) {
      this.getLogger().error("tui.agent_shutdown_failed", { error });
    }

    try {
      await this.options.lifecycle?.stop?.();
    } catch (error) {
      this.getLogger().error("tui.shutdown_failed", { error });
    }

    exitLines.length > 0 ? this.tui.stop(exitLines.join("\r\n")) : this.tui.stop();
  }

  private async activateCurrentSession(initialPrompt?: string): Promise<void> {
    const ready = await this.mcpLifecycle.load();

    if (ready && initialPrompt && !this.stopping) {
      await this.submitPrompt(initialPrompt);
    }
  }

  private recreateAgentForMcp(): void {
    // The editor is unfocused before initial load or reload begins, and the
    // MCP manager menu cannot open during a run, so replacement is race-free.
    this.conversation.reconfigure();
    this.agentEvents.resetRun();
    this.status.updateContextUsage();
  }

  private handleGlobalInput(data: string): { consume?: boolean } | undefined {
    this.errors.clearNotice();
    if (this.stopping) {
      if (isCtrlC(data)) {
        this.getLogger().warn("tui.force_stop_requested");
        this.options.lifecycle?.forceStop?.();
      }
      return { consume: true };
    }

    if (this.quitConfirmation) {
      if (isCtrlC(data)) {
        this.getLogger().warn("tui.force_stop_requested");
        this.options.lifecycle?.forceStop?.();
        return { consume: true };
      }
      return undefined;
    }

    if (this.mcpLifecycle.loading) {
      if (isCtrlC(data) || isEscape(data)) {
        this.mcpLifecycle.cancel();
      }
      return { consume: true };
    }

    if (isCtrlO(data)) {
      // Ctrl+O only opens the newest tool detail from the normal editor state. It is
      // never a toggle, and any other bottom view keeps the key untouched.
      if (this.bottomArea.isShowing(this.editor)) {
        this.contentViewer.openLatest();
      }
      return { consume: true };
    }

    if (isCtrlC(data)) {
      if (
        this.bottomArea.isShowing(this.editor) &&
        this.bottomArea.hasFocus(this.editor) &&
        this.editor.hasDraft()
      ) {
        this.editor.clear();
        return { consume: true };
      }

      if (this.status.running) {
        this.abort();
        return { consume: true };
      }

      this.requestExit();
      return { consume: true };
    }

    return undefined;
  }

  private abort(): void {
    this.getLogger().info("tui.abort_requested");
    if (this.localShell.abort()) {
      return;
    }

    if (this.memoryCompact.abort()) {
      return;
    }

    this.conversation.abort();
  }

  private handleCommand(command: SlashCommand): void {
    this.slashCommands.handle(command);
  }

  private handleConversationEvent(event: ConversationRuntimeEvent): void {
    switch (event.type) {
      case "run_start": {
        this.status.startRun();
        this.agentEvents.resetRun(event.source);
        const inputView = createRunInputView(event.source, event.input);
        if (inputView) this.transcript.addChild(inputView);
        this.tui.requestRender();
        break;
      }

      case "agent_event":
        if (event.event.type === "turn_input") {
          this.queuedInputs.deliverTurn(event.event.message);
        }
        this.agentEvents.handle(event.event);
        if (event.source !== "compaction" && event.source !== "goal") {
          this.notifications.handleAgentEvent(event.event);
        }
        if (event.event.type === "message_end") {
          this.status.recordUsage(event.event.message.usage);
        } else if (event.event.type === "turn_end") {
          this.status.updateContextUsage(event.event.estimatedContextTokens);
          this.refreshWorkspaceStatus();
          this.tui.requestRender();
        } else if (event.event.type === "context_compacted") {
          this.status.recordUsage(event.event.usage);
          this.tui.requestRender();
        }
        break;

      case "run_end":
        if (event.source === "goal" && event.goal?.status === "completed") {
          this.notifications.agentCompleted();
        }
        this.finishConversationRun();
        break;

      case "run_error":
        if (
          !(
            event.source === "compaction" &&
            this.agentEvents.failCompaction(formatError(event.error))
          )
        ) {
          this.errors.showRunError(event.error);
        }
        this.finishConversationRun(true);
        break;

      case "session_changed":
        void this.btw.dispose();
        this.queuedInputs.clear();
        this.editor.setTodoItems(this.conversation.todoState);
        this.backgroundActivity.bind();
        if (this.toolApproval.resetTemporaryMode() !== undefined) {
          this.getLogger().info("tui.tool_approval_mode_reset", {
            action: event.action,
            mode: this.toolApproval.mode,
          });
        }
        this.syncGoalStatus();
        this.refreshWorkspaceStatus();
        break;

      case "input_queue_changed":
        this.queuedInputs.syncRuntimeQueue(event.queue);
        break;

      case "todo_state_changed":
        this.editor.setTodoItems(event.change.items);
        this.agentEvents.handleTodoStateChange(event.change);
        break;

      case "goal_state_changed":
        this.syncGoalStatus();
        if (event.change === "round_limit") {
          this.transcript.addChild(
            new TextBlock(`Goal stopped · reached the ${event.goal.maxRounds}-round limit.`, {
              color: "textMuted",
            }),
          );
        }
        this.tui.requestRender();
        break;
    }
  }

  private finishConversationRun(flushText = false): void {
    this.agentEvents.finishRun(flushText);
    this.status.finishRun(true);
    this.syncGoalStatus();
    this.refreshWorkspaceStatus();
    this.tui.requestRender();
  }

  private setToolApprovalMode(mode: KanaToolApprovalMode): void {
    const previousMode = this.toolApproval.mode;
    this.toolApproval.setTemporaryMode(mode);
    const currentMode = this.toolApproval.mode;

    this.errors.showNotice(
      `Tool approval mode for this session: ${formatToolApprovalMode(currentMode)}.`,
    );
    this.getLogger().info("tui.tool_approval_mode_changed", {
      previousMode,
      mode: currentMode,
      scope: "session",
    });
  }

  private async submitPrompt(
    value: string,
    images: UserImage[] = [],
    historyValue = value,
  ): Promise<void> {
    const input = this.createPromptInput(value, images);
    if (!input || (!this.conversation.canSteer && this.status.running)) {
      return;
    }
    this.editor.addToHistory(historyValue.trim());
    this.editor.clear();

    if (this.conversation.canSteer) {
      const queuedInputId = this.queuedInputs.addTurn(input);
      const disposition = await this.conversation.steer(input);
      if (disposition !== "queued") {
        this.queuedInputs.remove(queuedInputId);
      }
      return;
    }
    await this.submitAgentInput(input);
  }

  private queuePrompt(value: string, images: UserImage[] = [], historyValue = value): void {
    if (!this.conversation.canSteer) {
      return;
    }
    const input = this.createPromptInput(value, images);
    if (!input) {
      return;
    }
    this.editor.addToHistory(historyValue.trim());
    this.editor.clear();
    this.conversation.queueInput(input);
  }

  // Returns undefined for an empty prompt, or after reporting images the
  // current model cannot accept.
  private createPromptInput(value: string, images: UserImage[]): UserMessage | undefined {
    const content = value.trim();
    if (!content && images.length === 0) {
      return undefined;
    }
    const imageInputError = this.imageAttachments.getInputError(images);
    if (imageInputError) {
      this.errors.showInteractionError(imageInputError);
      return undefined;
    }
    return createUserMessage({
      content,
      provenance: { kind: "user_input" },
      ...(images.length > 0 ? { images } : {}),
    });
  }

  private async submitAgentInput(input: UserMessage): Promise<void> {
    if (this.stopping || this.mcpLifecycle.loading) {
      return;
    }

    try {
      await this.conversation.submit(input);
    } catch {
      // The runtime publishes run_error before rejecting the submit promise.
    }
  }

  private async startGoal(objective: string): Promise<void> {
    if (this.stopping || this.mcpLifecycle.loading) {
      return;
    }

    const previousGoalId = this.conversation.goal?.id;
    try {
      await this.conversation.startGoal(objective);
    } catch (error) {
      if (this.conversation.goal?.id === previousGoalId) {
        this.errors.showInteractionError(error);
      }
    }
  }

  private async submitShellCommand(command: string): Promise<void> {
    const shellCommand = command.trim();

    if (!shellCommand || this.status.running || this.mcpLifecycle.loading) {
      return;
    }

    await this.localShell.submit(shellCommand);
  }

  private finishAuxiliaryRun(): void {
    this.status.finishRun();
    this.refreshWorkspaceStatus();
    this.conversation.notifyCanStartQueuedRun();
  }

  private async showToolApprovalPrompt(
    toolCall: ToolCallContent,
    signal: AbortSignal | undefined,
    agent: ConversationAgentIdentity,
  ): Promise<BeforeToolExecutionResult> {
    if (agent.kind === "main") {
      this.agentEvents.prepareForToolInteraction(toolCall.id);
    }
    try {
      return await this.toolApproval.request(toolCall, signal, agent);
    } finally {
      if (agent.kind === "main") {
        this.agentEvents.finishToolInteraction(toolCall.id);
      }
    }
  }

  private forActiveSession<T>(
    get: ((sessionId: string) => T | undefined) | undefined,
  ): () => T | undefined {
    return () => {
      const sessionId = this.conversation.sessionId;
      return sessionId ? get?.(sessionId) : undefined;
    };
  }

  private switchTheme(name: string): void {
    try {
      const theme = (this.options.ui.theme?.load ?? loadTuiTheme)(name);
      this.options.ui.theme?.save?.(theme.name);
      applyTuiTheme(theme);
      this.layout.invalidate();
      this.errors.showNotice(`Switched theme to ${theme.name}.`);
      this.getLogger().info("tui.theme_switched", {
        name: theme.name,
        source: theme.source,
        syntaxTheme: theme.syntaxTheme,
      });
      void preloadSyntaxHighlighter(theme.syntaxTheme).then(
        () => {
          if (!this.stopping) {
            this.layout.invalidate();
            this.tui.requestRender();
          }
        },
        (error) => {
          this.getLogger().warn("tui.syntax_theme_load_failed", {
            name: theme.name,
            syntaxTheme: theme.syntaxTheme,
            error,
          });
        },
      );
    } catch (error) {
      this.getLogger().error("tui.theme_switch_failed", { name, error });
      this.errors.showInteractionError(error);
    }
  }

  private syncGoalStatus(): void {
    const goal = this.conversation.goal;
    this.status.update({
      goalProgress:
        goal?.status === "active"
          ? { round: goal.admittedRounds, maxRounds: goal.maxRounds }
          : undefined,
    });
  }

  private refreshWorkspaceStatus(): void {
    this.status.update({ gitBranch: readGitBranch() });
  }
}

function formatExitLine(label: string, value: string): string {
  return `${`${label}:`.padEnd(13)}${value}`;
}
