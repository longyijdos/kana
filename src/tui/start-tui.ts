import {
  createKanaConversationHost,
  type KanaConversationHostSession,
  type KanaLaunchMode,
  loadKanaPromptTemplates,
  openKanaOAuthAuthorizationUrl,
} from "@/kana";
import type { Logger } from "@/logging";
import { KanaTuiApp, type KanaTuiAppOptions } from "./app/app";
import { applyTuiModelSelection, type TuiModelSelection } from "./app/model-selection";
import {
  formatMcpLifecycleStatus,
  formatMcpReloadSummary,
  formatMcpStartupSummary,
  formatMcpStartupWarnings,
} from "./mcp-lifecycle-status";
import { registerTuiProcessSignals } from "./process-lifecycle";
import { setTerminalColorMode } from "./render";
import { ProcessTerminal } from "./runtime";
import { applyTuiTheme } from "./theme";
import { listAvailableTuiThemes, loadTuiTheme } from "./themes";

export type StartTuiOptions = {
  initialPrompt?: string;
  resumeSessionId?: string;
  showResumePicker?: boolean;
  launchMode?: KanaLaunchMode;
  configOverrides?: readonly string[];
};

export async function startTui(options: StartTuiOptions = {}): Promise<void> {
  const cleanMode = options.launchMode === "clean";
  if (cleanMode && (options.resumeSessionId !== undefined || options.showResumePicker)) {
    throw new Error("Clean mode cannot resume saved sessions because its session is temporary.");
  }
  let app: KanaTuiApp | undefined;
  let updateMcpLifecycleStatus: ((status: string) => void) | undefined;
  const session: KanaConversationHostSession = options.showResumePicker
    ? { type: "none" }
    : options.resumeSessionId
      ? { type: "resume", sessionId: options.resumeSessionId }
      : { type: "new" };
  const openAuthorizationUrl = (url: string): Promise<void> =>
    openKanaOAuthAuthorizationUrl(url, { getLogger: () => host.getLogger() });
  const host = createKanaConversationHost<TuiModelSelection>({
    launchMode: options.launchMode,
    enableUserTasks: true,
    configOverrides: options.configOverrides,
    session,
    applyAgentConfiguration: applyTuiModelSelection,
    openMcpOAuthAuthorizationUrl: async (serverId, url) => {
      app?.showMcpOAuthAuthorization(serverId, url);
      await openAuthorizationUrl(url);
    },
    onMcpOAuthDiagnostic: (serverId, event) => {
      app?.handleMcpOAuthDiagnostic(serverId, event);
    },
    onMcpProgress: (event) => {
      const status = formatMcpLifecycleStatus(event, event.runtimeOperation);
      if (status === undefined) {
        return;
      }

      if (event.runtimeOperation !== "close") {
        updateMcpLifecycleStatus?.(status);
      } else {
        app?.showShutdownStatus(status);
      }
    },
  });
  const terminal = new ProcessTerminal(host.notificationConfig);
  setTerminalColorMode(terminal.colorMode);
  const theme = await prepareTuiTheme(host.tuiConfig.theme, {
    logger: host.getLogger(),
    close: () => host.close(),
  });
  const promptTemplateResult = cleanMode
    ? { templates: [], diagnostics: [] }
    : loadKanaPromptTemplates();
  for (const diagnostic of promptTemplateResult.diagnostics) {
    host.getLogger().warn("tui.prompt_template_load_failed", {
      code: diagnostic.code,
      path: diagnostic.path,
      error: diagnostic.message,
    });
  }
  let removeProcessSignals = (): void => {};
  const closeHostRuntime = async (): Promise<void> => {
    removeProcessSignals();
    await host.close();
  };
  const runMcpOperation =
    (operation: "start" | "reload") =>
    async (
      onProgress: (status: string) => void,
      signal: AbortSignal,
    ): Promise<{ status?: string; warnings: string[] }> => {
      updateMcpLifecycleStatus = onProgress;
      try {
        const snapshot = await (operation === "start"
          ? host.startMcp(signal)
          : host.reloadMcp(signal));
        return {
          status:
            operation === "start"
              ? formatMcpStartupSummary(snapshot.diagnostics)
              : formatMcpReloadSummary(snapshot.diagnostics),
          warnings: formatMcpStartupWarnings(snapshot.diagnostics),
        };
      } finally {
        updateMcpLifecycleStatus = undefined;
      }
    };

  const appOptions: KanaTuiAppOptions = {
    launch: {
      mode: options.launchMode,
      initialPrompt: options.initialPrompt,
      startInResumePicker: options.showResumePicker,
    },
    conversation: {
      ...host.runtimeOptions,
      getResumeSessionId: () => host.resumeSessionId,
      loadSubagentProfiles: () => host.loadSubagentProfiles(),
    },
    skills: {
      load: () => host.loadSkills(),
      saveEnabledGlobalNames: (names) => host.saveEnabledGlobalSkillNames(names),
    },
    toolApproval: {
      config: host.approvalConfig,
      approvals: host.toolApprovals,
      addTrustedShellCommand: (command) => host.addTrustedShellCommand(command),
      resolveToolSource: (toolCall) => {
        const source = host.getMcpToolSource(toolCall);
        return source === undefined ? undefined : { kind: "mcp", ...source };
      },
    },
    ui: {
      notification: host.notificationConfig,
      config: host.tuiConfig,
      promptTemplates: promptTemplateResult.templates,
      syntaxTheme: theme.syntaxTheme,
      theme: {
        list: listAvailableTuiThemes,
        load: loadTuiTheme,
        save: (name) => host.saveTuiTheme(name),
      },
    },
    memory: {
      activity: {
        getActivity: () => host.getMemoryActivity(),
        subscribe: (listener) => host.subscribeMemoryActivity(listener),
      },
      compact: (target, userRequest, signal) => host.compactMemory(target, userRequest, signal),
      load: (target) => host.loadMemory(target),
    },
    usage: {
      load: (scope) => host.loadUsage(scope),
    },
    models: {
      getSettings: () => host.getModelManagement(),
    },
    // Clean mode must not parse MCP configuration or create external
    // processes, including during later session and Agent rebuilds.
    ...(cleanMode
      ? {}
      : {
          mcp: {
            load: runMcpOperation("start"),
            management: {
              loadServers: () => host.loadMcpServers(),
              saveEnabledServerIds: (serverIds: string[]) =>
                host.saveEnabledMcpServerIds(serverIds),
              authorizeServer: (serverId, onAuthorizationUrl, signal) =>
                host.authorizeMcpServer(
                  serverId,
                  async (url) => {
                    onAuthorizationUrl(url);
                    await openAuthorizationUrl(url);
                  },
                  signal,
                ),
              signOutServer: (serverId: string) => host.signOutMcpServer(serverId),
              reload: runMcpOperation("reload"),
            },
          },
        }),
    diagnostics: {
      getLogger: () => host.getLogger(),
    },
    lifecycle: {
      stop: closeHostRuntime,
      forceStop: () => {
        removeProcessSignals();
        terminal.stop();
        process.kill(process.pid, "SIGINT");
      },
    },
  };

  app = await createTuiAppWithCleanup(
    closeHostRuntime,
    (agentOptions) =>
      host.createAgent({
        ...agentOptions,
        configuration: agentOptions.modelSelection,
      }),
    terminal,
    appOptions,
  );

  removeProcessSignals = registerTuiProcessSignals((signal) => {
    host.getLogger().info("tui.signal_received", { signal });
    void app.stop();
  });

  try {
    app.start();
  } catch (error) {
    await app.stop();
    throw error;
  }
  await app.waitForStop();
}

export async function prepareTuiTheme(
  name: string,
  options: {
    logger: Pick<Logger, "error" | "info">;
    close: () => Promise<void>;
    load?: typeof loadTuiTheme;
    apply?: typeof applyTuiTheme;
  },
): Promise<ReturnType<typeof loadTuiTheme>> {
  let phase: "apply" | "load" = "load";
  try {
    const theme = (options.load ?? loadTuiTheme)(name);
    phase = "apply";
    (options.apply ?? applyTuiTheme)(theme);
    options.logger.info("tui.theme_loaded", {
      name: theme.name,
      source: theme.source,
      syntaxTheme: theme.syntaxTheme,
    });
    return theme;
  } catch (error) {
    options.logger.error("tui.theme_prepare_failed", { name, phase, error });
    await options.close();
    throw error;
  }
}

async function createTuiAppWithCleanup(
  cleanup: () => Promise<void>,
  ...args: ConstructorParameters<typeof KanaTuiApp>
): Promise<KanaTuiApp> {
  try {
    return new KanaTuiApp(...args);
  } catch (error) {
    await cleanup();
    throw error;
  }
}
