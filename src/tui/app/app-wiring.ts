import type { ConversationRuntime, KanaToolApprovalMode } from "@/kana";
import type { Logger } from "@/logging";
import { createSubagentInspectionView, type Editor, type Transcript } from "../components";
import type { Tui } from "../runtime";
import { activeTuiThemeName } from "../theme";
import { listAvailableTuiThemes } from "../themes";
import { renderTodoState } from "../tools";
import type { AgentEventRenderer } from "./agent-event-renderer";
import type { KanaTuiAppOptions } from "./app-options";
import type { BottomAreaController } from "./bottom-area-controller";
import type { BtwController } from "./btw-controller";
import { ContextCompactController } from "./context-compact-controller";
import type { ImageAttachmentController } from "./image-attachment-controller";
import type { McpLifecycleController } from "./mcp-lifecycle-controller";
import type { McpOAuthStatusController } from "./mcp-oauth-status-controller";
import type { MemoryCompactController } from "./memory-compact-controller";
import type { TuiModelSelection } from "./model-selection";
import { ModelSelectionController } from "./model-selection-controller";
import type { OverlayRegistry } from "./overlay-registry";
import { BackgroundJobManagerController } from "./overlays/background-job-manager-controller";
import type { ContentViewerController } from "./overlays/content-viewer-controller";
import { InformationViewerController } from "./overlays/information-viewer-controller";
import { McpServerManagerController } from "./overlays/mcp-server-manager-controller";
import { ScheduledMessageManagerController } from "./overlays/scheduled-message-manager-controller";
import { SkillManagerController } from "./overlays/skill-manager-controller";
import { SubagentManagerController } from "./overlays/subagent-manager-controller";
import { ToolHistoryController } from "./overlays/tool-history-controller";
import type { SessionLifecycleController } from "./session-lifecycle-controller";
import { SlashCommandController } from "./slash-command-controller";
import { SlashCommandOptionsController } from "./slash-command-options-controller";
import type { StatusProjectionController } from "./status-projection-controller";
import type { ToolApprovalController } from "./tool-approval-controller";

type TuiRichTextOptions = {
  readonly hyperlinks: boolean;
  readonly renderLatex: boolean;
  readonly renderMermaid: boolean;
};

export type TuiSharedContext = {
  readonly editor: Editor;
  readonly bottomArea: BottomAreaController;
  readonly transcript: Transcript;
  readonly tui: Tui;
  readonly richText: TuiRichTextOptions;
  readonly showError: (error: unknown) => void;
  readonly showNotice: (text: string, tone?: "error" | "muted") => void;
  readonly getLogger: () => Logger;
};

export type SlashCommandWiringParams = {
  readonly ui: TuiSharedContext;
  readonly options: KanaTuiAppOptions;
  readonly cleanMode: boolean;
  readonly overlays: OverlayRegistry;
  readonly conversation: ConversationRuntime<TuiModelSelection>;
  readonly status: StatusProjectionController;
  readonly agentEvents: AgentEventRenderer;
  readonly contentViewer: ContentViewerController;
  readonly sessions: SessionLifecycleController;
  readonly btw: BtwController;
  readonly mcpLifecycle: McpLifecycleController;
  readonly mcpOAuthStatus: McpOAuthStatusController;
  readonly memoryCompact: MemoryCompactController;
  readonly imageAttachments: ImageAttachmentController;
  readonly toolApproval: ToolApprovalController;
  readonly forActiveSession: <T>(
    get: ((sessionId: string) => T | undefined) | undefined,
  ) => () => T | undefined;
  readonly isStopping: () => boolean;
  readonly requestExit: () => void;
  readonly submitPrompt: (prompt: string) => Promise<void>;
  readonly startGoal: (objective: string) => Promise<void>;
  readonly setToolApprovalMode: (mode: KanaToolApprovalMode) => void;
  readonly switchTheme: (themeName: string) => void;
};

export type SlashCommandWiring = {
  readonly slashCommands: SlashCommandController;
  readonly mcpServerManager?: McpServerManagerController;
  readonly scheduledMessageManager: ScheduledMessageManagerController;
  readonly backgroundJobManager: BackgroundJobManagerController;
  readonly subagentManager: SubagentManagerController;
  readonly toolHistory: ToolHistoryController;
  readonly slashCommandOptions: SlashCommandOptionsController;
};

export function createSlashCommandWiring(params: SlashCommandWiringParams): SlashCommandWiring {
  const {
    ui,
    options,
    cleanMode,
    overlays,
    conversation,
    status,
    agentEvents,
    contentViewer,
    sessions,
    btw,
    mcpLifecycle,
    mcpOAuthStatus,
    memoryCompact,
    imageAttachments,
    toolApproval,
    forActiveSession,
  } = params;
  const { editor, bottomArea, transcript, tui, richText, showError, showNotice, getLogger } = ui;
  const notifyCanStartQueuedRun = (): void => conversation.notifyCanStartQueuedRun();

  const skillManager = overlays.register(
    new SkillManagerController({
      editor,
      bottomArea,
      loadSkills: options.skills.load,
      saveEnabledGlobalSkills: options.skills.saveEnabledGlobalNames,
      onSkillsChanged: () => conversation.reconfigure(),
      showError,
    }),
  );

  const mcpServerManager =
    !cleanMode && options.mcp?.management
      ? overlays.register(
          new McpServerManagerController({
            editor,
            bottomArea,
            transcript,
            tui,
            loadServers: options.mcp.management.loadServers,
            saveEnabledServerIds: options.mcp.management.saveEnabledServerIds,
            authorizeServer: options.mcp.management.authorizeServer,
            signOutServer: options.mcp.management.signOutServer,
            showError,
            showNotice,
            onClose: (changed) => {
              if (changed) {
                void mcpLifecycle.reload();
              } else {
                notifyCanStartQueuedRun();
              }
            },
          }),
          { blocksQueuedRuns: true, closeOnStop: true },
        )
      : undefined;

  const informationViewer = new InformationViewerController({
    editor,
    contentViewer,
    cleanMode,
    ...richText,
    loadMemory: options.memory.load,
    loadUsage: options.usage.load,
    renderTodos: (width) => renderTodoState(conversation.todoState, width),
    showError,
  });

  const toolHistory = overlays.register(
    new ToolHistoryController({ editor, bottomArea, transcript, contentViewer }),
  );

  const scheduledMessageManager = overlays.register(
    new ScheduledMessageManagerController({
      editor,
      bottomArea,
      tui,
      getSchedules: () => conversation.inputQueue.scheduled,
      schedule: (afterMinutes, message, scheduleOptions) =>
        conversation.scheduleInput(afterMinutes, message, scheduleOptions),
      cancel: (id) => conversation.cancelScheduledInput(id),
      showError,
      showNotice,
      collapseLongPastes: options.ui.config.collapseLongPastes,
      onClose: notifyCanStartQueuedRun,
    }),
    { blocksQueuedRuns: true, closeOnStop: true },
  );

  const backgroundJobManager = overlays.register(
    new BackgroundJobManagerController({
      editor,
      bottomArea,
      tui,
      getJobs: forActiveSession(options.conversation.getBackgroundJobs),
      showError,
      showNotice,
      onClose: notifyCanStartQueuedRun,
    }),
    { blocksQueuedRuns: true, closeOnStop: true },
  );

  const subagentManager = overlays.register(
    new SubagentManagerController({
      editor,
      bottomArea,
      tui,
      getSubagents: forActiveSession(options.conversation.getSubagents),
      loadProfiles: () =>
        options.conversation.loadSubagentProfiles?.() ?? {
          profiles: [],
          diagnostics: [],
        },
      inspect: (inspection, onBack) => {
        contentViewer.open(createSubagentInspectionView(inspection, richText), onBack);
      },
      renderOptions: richText,
      showError,
      showNotice,
      onClose: notifyCanStartQueuedRun,
    }),
    { blocksQueuedRuns: true, closeOnStop: true },
  );

  const modelSelection = new ModelSelectionController({
    conversation,
    editor,
    tui,
    bottomArea,
    status,
    showNotice,
    showError,
    getLogger,
  });

  const slashCommandOptions = overlays.register(
    new SlashCommandOptionsController({
      editor,
      bottomArea,
      onUsageScope: (scope) => informationViewer.openUsage(scope),
      onMemoryShow: (scope) => informationViewer.openMemory(scope),
      onMemoryCompact: (scope, request) => {
        bottomArea.showFallback();
        void memoryCompact.compact(scope, request);
      },
      getApprovalMode: () => toolApproval.mode,
      onApprovalModeSelect: (mode) => {
        bottomArea.showFallback();
        params.setToolApprovalMode(mode);
      },
      collapseLongPastes: options.ui.config.collapseLongPastes,
      getModelSettings: options.models?.getSettings,
      onModelSelect: (selection) => modelSelection.switch(selection),
      getThemeSettings: () => ({
        active: activeTuiThemeName,
        available: (options.ui.theme?.list ?? listAvailableTuiThemes)(),
      }),
      onThemeSelect: (themeName) => params.switchTheme(themeName),
      showError,
    }),
  );

  const contextCompact = new ContextCompactController({
    tui,
    canCompact: () => !params.isStopping() && !mcpLifecycle.loading,
    onStart: () => agentEvents.beginManualCompaction(),
    onFinally: () => agentEvents.finishManualCompaction(),
    compact: () => conversation.compact(),
  });

  // Reports features that need persistence or customizations, which a clean
  // launch does not load. Returns true when the feature is unavailable.
  const unavailableInCleanMode = (subject: `${string} ${"is" | "are"}`): boolean => {
    if (!cleanMode) return false;
    showError(new Error(`${subject} unavailable in clean mode.`));
    return true;
  };

  const slashCommands = new SlashCommandController({
    isRunning: () => status.running,
    stop: params.requestExit,
    submitRaw: (raw) => {
      void params.submitPrompt(raw);
    },
    showError,
    showHelp: () => informationViewer.openHelp(),
    openBtw: (question) => {
      editor.clear();
      contentViewer.close();
      btw.handle(question);
    },
    clear: () => {
      contentViewer.close();
      if (!status.running) {
        agentEvents.resetRun();
      }
      transcript.clear();
      mcpOAuthStatus.clear();
      editor.clear();
      tui.requestRender();
    },
    startNewSession: () => {
      editor.clear();
      void sessions.startNew();
    },
    forkSession: (prompt) => {
      editor.clear();
      if (!unavailableInCleanMode("Forking sessions is")) void sessions.fork(prompt);
    },
    resumeSession: (sessionId) => {
      if (!unavailableInCleanMode("Saved sessions are")) void sessions.resume(sessionId);
    },
    openResumePicker: () => {
      editor.clear();
      if (!unavailableInCleanMode("Saved sessions are")) sessions.openResume();
    },
    openSkillManager: () => {
      editor.clear();
      if (unavailableInCleanMode("Skills are")) return;
      overlays.open(skillManager, () => skillManager.open(), {
        idleOnly: true,
        isRunning: status.running,
      });
    },
    openMcpServerManager: () => {
      editor.clear();
      if (unavailableInCleanMode("MCP management is")) return;
      if (!mcpServerManager) {
        showError(new Error("MCP management is unavailable."));
        return;
      }
      overlays.open(mcpServerManager, () => mcpServerManager.open(), {
        idleOnly: true,
        isRunning: status.running,
      });
    },
    reloadMcpServers: () => {
      editor.clear();
      if (unavailableInCleanMode("MCP management is")) return;
      if (!mcpServerManager) {
        showError(new Error("MCP management is unavailable."));
        return;
      }
      void mcpLifecycle.reload();
    },
    openScheduledMessageManager: () => {
      editor.clear();
      overlays.open(scheduledMessageManager, () => scheduledMessageManager.open());
    },
    openBackgroundJobManager: () => {
      editor.clear();
      overlays.open(backgroundJobManager, () => backgroundJobManager.open());
    },
    openSubagentManager: () => {
      editor.clear();
      if (unavailableInCleanMode("Subagents are")) return;
      overlays.open(subagentManager, () => subagentManager.open());
    },
    startGoal: (objective) => {
      editor.clear();
      void params.startGoal(objective);
    },
    openTodo: () => {
      editor.clear();
      overlays.open(contentViewer, () => informationViewer.openTodos());
    },
    openToolHistory: () => {
      editor.clear();
      overlays.open(toolHistory, () => toolHistory.open());
    },
    attachImageFile: (path) => {
      void imageAttachments.attachFile(path);
    },
    openApproval: () => slashCommandOptions.openApproval(),
    openModel: () => slashCommandOptions.openModel(),
    openTheme: () => slashCommandOptions.openTheme(),
    openMemory: () => {
      editor.clear();
      if (!unavailableInCleanMode("Memory is")) slashCommandOptions.openMemory();
    },
    compactContext: () => {
      editor.clear();
      void contextCompact.compact();
    },
    openUsage: () => slashCommandOptions.openUsage(),
  });

  return {
    slashCommands,
    mcpServerManager,
    scheduledMessageManager,
    backgroundJobManager,
    subagentManager,
    toolHistory,
    slashCommandOptions,
  };
}
