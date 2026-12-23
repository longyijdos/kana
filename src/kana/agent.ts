import {
  Agent,
  type AgentConfig,
  type ContextCheckpoint,
  createModelCompactPolicy,
  createPromptAssembly,
  type PromptSystemSection,
  type PromptToolSection,
} from "@/agent";
import type { BackgroundJobClient } from "@/jobs";
import type { McpToolRegistry } from "@/mcp";
import {
  createEditTool,
  createGlobTool,
  createGrepTool,
  createJobKillTool,
  createJobListTool,
  createJobOutputTool,
  createJobStartTool,
  createListTool,
  createReadTool,
  createShellTool,
  createViewImageTool,
  createWriteTool,
  type Tool,
} from "@/tools";
import { createKanaToolResultArtifactPolicy, type KanaSessionArtifactStore } from "./artifacts";
import {
  KANA_WORKSPACE_TOOL_NAMES,
  type KanaAgentConfig,
  type KanaCustomProviderSnapshot,
  type KanaProviderConfig,
} from "./config";
import type { KanaGoalSnapshot, KanaGoalUpdate } from "./goal-controller";
import type { KanaMemoryEntry } from "./memory";
import { createKanaAgentModelRuntime, resolveKanaModelMetadata } from "./model";
import { buildKanaPromptAssembly, formatMcpCatalogRuntimeContext } from "./prompt";
import type { KanaSkill } from "./skills/types";
import type {
  KanaSubagentClient,
  KanaSubagentProfile,
  KanaSubagentRunContext,
  KanaSubagentRunResult,
} from "./subagents";
import type { KanaTodoItem, KanaTodoStateChange } from "./todo";
import {
  createCancelSubagentTool,
  createCancelWakeTool,
  createContinueSubagentTool,
  createDelegateUserTaskTool,
  createListWakesTool,
  createMcpTools,
  createRememberTool,
  createScheduleWakeTool,
  createSpawnSubagentTool,
  createTodoWriteTool,
  createUpdateGoalTool,
  createWaitSubagentTool,
} from "./tools";
import type { KanaUserTaskManager } from "./user-tasks";
import type { WakeScheduler } from "./wake-scheduler";

export { KANA_BUILT_IN_TOOL_NAMES } from "./config";

export type KanaAgentOptions = Pick<
  AgentConfig,
  | "beforeToolExecution"
  | "inbox"
  | "messages"
  | "onRunCommitted"
  | "onCompactionCommitted"
  | "resolveLeadingMessages"
  | "journal"
  | "logger"
> & {
  resolveMcp?: () => McpToolRegistry | undefined;
  env?: NodeJS.ProcessEnv;
  memoryEnabled?: boolean;
  resolveMemoryPrompt?: () => string | undefined;
  wakeScheduler?: WakeScheduler;
  sessionId?: string;
  cacheAffinityId?: string;
  contextCheckpoint?: ContextCheckpoint;
  artifactStore?: KanaSessionArtifactStore;
  backgroundJobs?: BackgroundJobClient;
  commitTodoState?: (change: KanaTodoStateChange) => Promise<void> | void;
  resolveTodoState?: () => readonly KanaTodoItem[];
  resolveGoal?: () => KanaGoalSnapshot | undefined;
  updateGoal?: (change: KanaGoalUpdate) => KanaGoalSnapshot;
  onMemoryRecorded?: (entry: KanaMemoryEntry) => void;
  subagentProfile?: KanaSubagentProfile;
  subagents?: KanaSubagentClient;
  userTasks?: KanaUserTaskManager;
  subagentProfiles?: readonly KanaSubagentProfile[];
  runSubagent?: (context: KanaSubagentRunContext) => Promise<KanaSubagentRunResult>;
  skills?: readonly KanaSkill[];
  resolveSkills?: () => readonly KanaSkill[];
  customProviderSnapshot?: KanaCustomProviderSnapshot;
  instructionSections?: readonly PromptSystemSection[];
};

export type KanaAgentDependencies = {
  providers: KanaProviderConfig;
};

export function createKanaAgent(
  config: KanaAgentConfig,
  dependencies: KanaAgentDependencies,
  options: KanaAgentOptions = {},
): Agent {
  const cwd = process.cwd();
  const backgroundJobs = options.backgroundJobs;
  const subagentProfile = options.subagentProfile;
  const subagents = options.subagents;
  const resolveSkills = subagentProfile
    ? undefined
    : (options.resolveSkills ?? (options.skills ? () => options.skills! : undefined));
  const runtime = createKanaAgentModelRuntime(config, dependencies.providers, {
    env: options.env,
    logger: options.logger,
    sessionId: options.cacheAffinityId ?? options.sessionId,
    customProviderSnapshot: options.customProviderSnapshot,
  });
  const { model } = runtime;
  const enabledTools = new Set<string>(config.tools);
  const subagentImageInput = new Map<string, boolean>();
  const selectEnabledTools = (tools: Tool[]): Tool[] =>
    tools.filter(
      (tool) =>
        enabledTools.has(tool.name) &&
        (subagentProfile === undefined || subagentProfile.tools.includes(tool.name)),
    );
  const mcpTools: Tool[] = options.resolveMcp
    ? selectEnabledTools(createMcpTools(options.resolveMcp))
    : [];
  const workspaceTools: Tool[] = selectEnabledTools([
    createListTool({
      root: cwd,
    }),
    createGlobTool({
      root: cwd,
    }),
    createGrepTool({
      root: cwd,
    }),
    createReadTool({
      root: cwd,
    }),
    ...(runtime.imageInput
      ? [
          createViewImageTool({
            root: cwd,
          }),
        ]
      : []),
    createWriteTool({
      root: cwd,
    }),
    createEditTool({
      root: cwd,
    }),
    createShellTool({
      root: cwd,
      maxTimeoutMs: config.shellMaxTimeoutMs,
      ...(backgroundJobs &&
      !subagentProfile &&
      enabledTools.has("job_output") &&
      enabledTools.has("job_kill")
        ? { backgroundJobs }
        : {}),
    }),
  ]);
  const subagentProfiles = options.subagentProfiles ?? [];
  const toolSections: PromptToolSection[] = [{ name: "workspace", tools: workspaceTools }];
  if (backgroundJobs && !subagentProfile) {
    toolSections.push({
      name: "background-jobs",
      tools: selectEnabledTools([
        createJobStartTool(backgroundJobs, { root: cwd }),
        createJobListTool(backgroundJobs),
        createJobOutputTool(backgroundJobs),
        createJobKillTool(backgroundJobs),
      ]),
    });
  }
  const resolveSubagentImageInput = (profile: KanaSubagentProfile): boolean => {
    if (!profile.model) return runtime.imageInput;
    const cached = subagentImageInput.get(profile.digest);
    if (cached !== undefined) return cached;
    const metadata = resolveKanaModelMetadata(profile.model.provider, profile.model.name, {
      env: options.env,
      customProviderSnapshot: options.customProviderSnapshot,
    });
    const supported = config.imageInput && metadata?.supportsImageInput === true;
    subagentImageInput.set(profile.digest, supported);
    return supported;
  };
  const availableSubagentTools = (profile: KanaSubagentProfile): string[] => [
    ...KANA_WORKSPACE_TOOL_NAMES.filter(
      (name) =>
        enabledTools.has(name) &&
        profile.tools.includes(name) &&
        (name !== "view_image" || resolveSubagentImageInput(profile)),
    ),
    ...(options.resolveMcp?.()?.catalog.length
      ? mcpTools.filter((tool) => profile.tools.includes(tool.name)).map((tool) => tool.name)
      : []),
  ];
  const hasSubagents =
    !subagentProfile && subagents !== undefined && options.runSubagent !== undefined;
  if (hasSubagents) {
    toolSections.push({
      name: "subagents",
      tools: selectEnabledTools([
        createSpawnSubagentTool({
          subagents,
          profiles: subagentProfiles,
          run: options.runSubagent as (
            context: KanaSubagentRunContext,
          ) => Promise<KanaSubagentRunResult>,
        }),
        createWaitSubagentTool(subagents),
        createContinueSubagentTool(subagents),
        createCancelSubagentTool(subagents),
      ]),
    });
  }
  if (!subagentProfile) {
    toolSections.push({
      name: "collaboration",
      tools: selectEnabledTools([
        createTodoWriteTool({
          commit: options.commitTodoState,
        }),
        ...(options.userTasks ? [createDelegateUserTaskTool(options.userTasks)] : []),
      ]),
    });
  }
  const resolveGoal = options.resolveGoal;
  const updateGoal = options.updateGoal;
  if (!subagentProfile && resolveGoal && updateGoal) {
    toolSections.push({
      name: "goal",
      tools: [
        createUpdateGoalTool({
          update: updateGoal,
        }),
      ],
    });
  }
  if (!subagentProfile && options.memoryEnabled) {
    toolSections.push({
      name: "memory",
      tools: selectEnabledTools([
        createRememberTool({
          cwd,
          env: options.env,
          onRecorded: options.onMemoryRecorded,
        }),
      ]),
    });
  }
  if (!subagentProfile && options.wakeScheduler && options.sessionId) {
    toolSections.push({
      name: "scheduled-wake",
      tools: selectEnabledTools([
        createScheduleWakeTool({
          scheduler: options.wakeScheduler,
          sessionId: options.sessionId,
        }),
        createListWakesTool({
          scheduler: options.wakeScheduler,
          sessionId: options.sessionId,
        }),
        createCancelWakeTool({
          scheduler: options.wakeScheduler,
          sessionId: options.sessionId,
        }),
      ]),
    });
  }
  if (mcpTools.length > 0) {
    toolSections.push({
      name: "mcp",
      tools: mcpTools,
    });
  }
  const resolveMcpCatalog =
    mcpTools.length > 0 && options.resolveMcp
      ? () => options.resolveMcp?.()?.catalog ?? []
      : undefined;
  const promptAssembly = subagentProfile
    ? createPromptAssembly({
        system: [
          {
            name: `subagent:${subagentProfile.name}`,
            content: subagentProfile.instructions,
          },
        ],
        ...(resolveMcpCatalog
          ? {
              context: [
                {
                  name: "mcp",
                  render: () => formatMcpCatalogRuntimeContext(resolveMcpCatalog()),
                },
              ],
            }
          : {}),
        tools: toolSections,
      })
    : buildKanaPromptAssembly({
        cwd,
        env: options.env,
        memoryEnabled: options.memoryEnabled ?? false,
        resolveMemoryPrompt: options.resolveMemoryPrompt,
        resolveSkills,
        instructionSections: options.instructionSections,
        resolveBackgroundJobState: backgroundJobs ? () => backgroundJobs.context() : undefined,
        toolSections,
        resolveTodoState: options.resolveTodoState,
        resolveUserTaskState: options.userTasks
          ? () => options.userTasks?.context() ?? []
          : undefined,
        resolveWakeState:
          options.wakeScheduler && options.sessionId
            ? () => options.wakeScheduler!.list(options.sessionId)
            : undefined,
        resolveGoalState: resolveGoal,
        resolveSubagentState: hasSubagents ? () => subagents.context() : undefined,
        resolveSubagentProfiles: hasSubagents
          ? () =>
              subagentProfiles.map((profile) => ({
                name: profile.name,
                description: profile.description,
                availableTools: availableSubagentTools(profile),
              }))
          : undefined,
        resolveMcpCatalog,
      });

  return new Agent({
    model,
    promptAssembly,
    codemode: config.codemode,
    runCodeDeadlineMs: config.runCodeDeadlineMs,
    maxTurns: config.maxTurns,
    toolDeadlineMs: config.toolDeadlineMs,
    webSearch: runtime.webSearch,
    imageInput: runtime.imageInput,
    parallelToolCalls: runtime.parallelToolCalls,
    maxParallelToolCalls: config.maxParallelToolCalls,
    repeatedToolCalls: config.repeatedToolCalls,
    toolResultPolicy: createKanaToolResultArtifactPolicy({
      ...(config.toolResultArtifacts && options.artifactStore
        ? { store: options.artifactStore }
        : {}),
      logger: options.logger,
    }),
    beforeToolExecution: options.beforeToolExecution,
    inbox: options.inbox,
    messages: subagentProfile ? undefined : options.messages,
    resolveLeadingMessages: subagentProfile ? undefined : options.resolveLeadingMessages,
    onRunCommitted: options.onRunCommitted,
    onCompactionCommitted: options.onCompactionCommitted,
    journal: options.journal,
    logger: options.logger?.child({ agentKind: subagentProfile ? "subagent" : "conversation" }),
    context: {
      contextLimit: runtime.contextLimit,
      maxOutputTokens: runtime.maxOutputTokens,
      maxToolContentTokens: config.maxToolContentTokens,
      compactPolicy: createModelCompactPolicy(model, {
        imageInputEnabled: runtime.imageInput,
      }),
      checkpoint: subagentProfile ? undefined : options.contextCheckpoint,
    },
  });
}
