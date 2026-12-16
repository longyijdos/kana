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
import type { KanaAgentConfig, KanaProviderConfig } from "./config";
import type { KanaGoalSnapshot, KanaGoalUpdate } from "./conversation/goal-controller";
import type { WakeScheduler } from "./conversation/wake-scheduler";
import type { KanaCustomProviderSnapshot } from "./custom-provider";
import type { KanaMemoryEntry } from "./memory";
import { createKanaAgentModelRuntime } from "./model";
import { buildKanaPromptAssembly } from "./prompt";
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
import { KANA_WORKSPACE_TOOL_NAMES } from "./tools/names";
import type { KanaUserTaskManager } from "./user-tasks";

export { KANA_BUILT_IN_TOOL_NAMES } from "./tools/names";

export type KanaAgentOptions = Pick<
  AgentConfig,
  | "beforeToolExecution"
  | "inbox"
  | "messages"
  | "onRunCommitted"
  | "onCompactionCommitted"
  | "journal"
  | "logger"
> & {
  resolveMcp?: () => McpToolRegistry | undefined;
  env?: NodeJS.ProcessEnv;
  memoryEnabled?: boolean;
  wakeScheduler?: WakeScheduler;
  sessionId?: string;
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
  const skills = subagentProfile ? [] : (options.skills ?? []);
  const runtime = createKanaAgentModelRuntime(config, dependencies.providers, {
    env: options.env,
    logger: options.logger,
    sessionId: options.sessionId,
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
  const resolveMcpTools = (): Tool[] => {
    const registry = options.resolveMcp?.();
    return registry?.catalog.length ? selectEnabledTools(createMcpTools(registry)) : [];
  };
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
  if (!subagentProfile && subagents && subagentProfiles.length > 0 && options.runSubagent) {
    const resolveSubagentImageInput = (profile: KanaSubagentProfile): boolean => {
      if (!profile.model) return runtime.imageInput;
      const cached = subagentImageInput.get(profile.digest);
      if (cached !== undefined) return cached;
      let supported = false;
      try {
        supported = createKanaAgentModelRuntime(
          {
            ...config,
            model: {
              provider: profile.model.provider,
              name: profile.model.name,
              reasoningEffort: profile.model.reasoningEffort,
            },
          },
          dependencies.providers,
          {
            env: options.env,
            logger: options.logger,
            customProviderSnapshot: options.customProviderSnapshot,
          },
        ).imageInput;
      } catch {
        supported = false;
      }
      subagentImageInput.set(profile.digest, supported);
      return supported;
    };
    const availableTools = (profile: KanaSubagentProfile): string[] => [
      ...KANA_WORKSPACE_TOOL_NAMES.filter(
        (name) =>
          enabledTools.has(name) &&
          profile.tools.includes(name) &&
          (name !== "view_image" || resolveSubagentImageInput(profile)),
      ),
      ...resolveMcpTools()
        .filter((tool) => profile.tools.includes(tool.name))
        .map((tool) => tool.name),
    ];
    const createSubagentTools = (): Tool[] =>
      selectEnabledTools([
        createSpawnSubagentTool({
          subagents,
          profiles: subagentProfiles,
          availableTools,
          run: options.runSubagent as (
            context: KanaSubagentRunContext,
          ) => Promise<KanaSubagentRunResult>,
        }),
        createWaitSubagentTool(subagents),
        createContinueSubagentTool(subagents),
        createCancelSubagentTool(subagents),
      ]);
    toolSections.push({
      name: "subagents",
      tools: createSubagentTools(),
      resolve: createSubagentTools,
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
    const resolveGoalTools = (): Tool[] =>
      resolveGoal()?.status !== "active"
        ? []
        : [
            createUpdateGoalTool({
              update: updateGoal,
            }),
          ];
    toolSections.push({
      name: "goal",
      tools: resolveGoalTools(),
      resolve: resolveGoalTools,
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
  if (options.resolveMcp) {
    toolSections.push({
      name: "mcp",
      tools: resolveMcpTools(),
      resolve: resolveMcpTools,
    });
  }
  const promptAssembly = subagentProfile
    ? createPromptAssembly({
        system: [
          {
            name: `subagent:${subagentProfile.name}`,
            content: subagentProfile.instructions,
          },
        ],
        tools: toolSections,
      })
    : buildKanaPromptAssembly({
        cwd,
        env: options.env,
        memoryEnabled: options.memoryEnabled ?? false,
        skills,
        instructionSections: options.instructionSections,
        resolveBackgroundJobState: backgroundJobs ? () => backgroundJobs.context() : undefined,
        toolSections,
        resolveTodoState: options.resolveTodoState,
        resolveUserTaskState: options.userTasks
          ? () => options.userTasks?.context() ?? []
          : undefined,
        resolveGoalState: resolveGoal,
        resolveSubagentState: subagents ? () => subagents.context() : undefined,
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
