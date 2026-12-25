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
  createListWakesTool,
  createMcpTools,
  createRememberTool,
  createScheduleWakeTool,
  createSpawnSubagentTool,
  createTodoWriteTool,
  createUpdateGoalTool,
  createWaitSubagentTool,
} from "./tools";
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
  const runtime = createKanaAgentModelRuntime(config, dependencies.providers, {
    env: options.env,
    logger: options.logger,
    sessionId: options.cacheAffinityId ?? options.sessionId,
    customProviderSnapshot: options.customProviderSnapshot,
  });

  if (options.subagentProfile) {
    return createSubagent(config, runtime, options, options.subagentProfile);
  }
  return createConversationAgent(config, runtime, options);
}

type KanaAgentRuntime = ReturnType<typeof createKanaAgentModelRuntime>;

function createSubagent(
  config: KanaAgentConfig,
  runtime: KanaAgentRuntime,
  options: KanaAgentOptions,
  profile: KanaSubagentProfile,
): Agent {
  const cwd = process.cwd();
  const enabledTools = new Set<string>(config.tools);
  const select = (tools: Tool[]): Tool[] =>
    tools.filter((tool) => enabledTools.has(tool.name) && profile.tools.includes(tool.name));
  const workspaceTools = createWorkspaceTools(cwd, config, runtime, select);
  const mcpTools = options.resolveMcp ? select(createMcpTools(options.resolveMcp)) : [];
  const toolSections: PromptToolSection[] = [
    { name: "workspace", tools: workspaceTools },
    ...(mcpTools.length > 0 ? [{ name: "mcp", tools: mcpTools }] : []),
  ];
  const resolveMcpCatalog = createMcpCatalogResolver(mcpTools, options.resolveMcp);
  const promptAssembly = createPromptAssembly({
    system: [{ name: `subagent:${profile.name}`, content: profile.instructions }],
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
  });

  return instantiateAgent(config, runtime, promptAssembly, options, {
    agentKind: "subagent",
    stateful: false,
  });
}

function createConversationAgent(
  config: KanaAgentConfig,
  runtime: KanaAgentRuntime,
  options: KanaAgentOptions,
): Agent {
  const cwd = process.cwd();
  const enabledTools = new Set<string>(config.tools);
  const select = (tools: Tool[]): Tool[] => tools.filter((tool) => enabledTools.has(tool.name));
  const backgroundJobs = options.backgroundJobs;
  const subagents = options.subagents;
  const subagentProfiles = options.subagentProfiles ?? [];
  const resolveSkills =
    options.resolveSkills ?? (options.skills ? () => options.skills! : undefined);

  const allowShellBackgroundHandoff =
    backgroundJobs !== undefined && enabledTools.has("job_output") && enabledTools.has("job_kill");
  const workspaceTools = createWorkspaceTools(
    cwd,
    config,
    runtime,
    select,
    allowShellBackgroundHandoff ? backgroundJobs : undefined,
  );
  const mcpTools = options.resolveMcp ? select(createMcpTools(options.resolveMcp)) : [];
  const toolSections: PromptToolSection[] = [{ name: "workspace", tools: workspaceTools }];

  if (backgroundJobs) {
    toolSections.push({
      name: "background-jobs",
      tools: select([
        createJobStartTool(backgroundJobs, { root: cwd }),
        createJobListTool(backgroundJobs),
        createJobOutputTool(backgroundJobs),
        createJobKillTool(backgroundJobs),
      ]),
    });
  }

  const hasSubagents = subagents !== undefined && options.runSubagent !== undefined;
  if (hasSubagents) {
    toolSections.push({
      name: "subagents",
      tools: select([
        createSpawnSubagentTool({
          subagents,
          profiles: subagentProfiles,
          run: options.runSubagent!,
        }),
        createWaitSubagentTool(subagents),
        createContinueSubagentTool(subagents),
        createCancelSubagentTool(subagents),
      ]),
    });
  }

  toolSections.push({
    name: "collaboration",
    tools: select([createTodoWriteTool({ commit: options.commitTodoState })]),
  });

  if (options.resolveGoal && options.updateGoal) {
    toolSections.push({
      name: "goal",
      tools: [createUpdateGoalTool({ update: options.updateGoal })],
    });
  }

  if (options.memoryEnabled) {
    toolSections.push({
      name: "memory",
      tools: select([
        createRememberTool({ cwd, env: options.env, onRecorded: options.onMemoryRecorded }),
      ]),
    });
  }

  if (options.wakeScheduler && options.sessionId) {
    const scheduler = options.wakeScheduler;
    const sessionId = options.sessionId;
    toolSections.push({
      name: "scheduled-wake",
      tools: select([
        createScheduleWakeTool({ scheduler, sessionId }),
        createListWakesTool({ scheduler, sessionId }),
        createCancelWakeTool({ scheduler, sessionId }),
      ]),
    });
  }

  if (mcpTools.length > 0) {
    toolSections.push({ name: "mcp", tools: mcpTools });
  }

  const subagentImageInput = new Map<string, boolean>();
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
  const availableSubagentTools = (profile: KanaSubagentProfile): string[] => {
    const imageInputSupported = resolveSubagentImageInput(profile);
    return [
      ...KANA_WORKSPACE_TOOL_NAMES.filter(
        (name) =>
          enabledTools.has(name) &&
          profile.tools.includes(name) &&
          (name !== "view_image" || imageInputSupported),
      ),
      ...(options.resolveMcp?.()?.catalog.length
        ? mcpTools.filter((tool) => profile.tools.includes(tool.name)).map((tool) => tool.name)
        : []),
    ];
  };

  const promptAssembly = buildKanaPromptAssembly({
    cwd,
    env: options.env,
    memoryEnabled: options.memoryEnabled ?? false,
    resolveMemoryPrompt: options.resolveMemoryPrompt,
    resolveSkills,
    instructionSections: options.instructionSections,
    resolveBackgroundJobState: backgroundJobs ? () => backgroundJobs.context() : undefined,
    toolSections,
    resolveTodoState: options.resolveTodoState,
    resolveWakeState:
      options.wakeScheduler && options.sessionId
        ? () => options.wakeScheduler!.list(options.sessionId)
        : undefined,
    resolveGoalState: options.resolveGoal,
    resolveSubagentState: hasSubagents ? () => subagents.context() : undefined,
    resolveSubagentProfiles: hasSubagents
      ? () =>
          subagentProfiles.map((profile) => ({
            name: profile.name,
            description: profile.description,
            availableTools: availableSubagentTools(profile),
          }))
      : undefined,
    resolveMcpCatalog: createMcpCatalogResolver(mcpTools, options.resolveMcp),
  });

  return instantiateAgent(config, runtime, promptAssembly, options, {
    agentKind: "conversation",
    stateful: true,
  });
}

function createWorkspaceTools(
  cwd: string,
  config: KanaAgentConfig,
  runtime: KanaAgentRuntime,
  select: (tools: Tool[]) => Tool[],
  shellBackgroundJobs?: BackgroundJobClient,
): Tool[] {
  return select([
    createListTool({ root: cwd }),
    createGlobTool({ root: cwd }),
    createGrepTool({ root: cwd }),
    createReadTool({ root: cwd }),
    ...(runtime.imageInput ? [createViewImageTool({ root: cwd })] : []),
    createWriteTool({ root: cwd }),
    createEditTool({ root: cwd }),
    createShellTool({
      root: cwd,
      maxTimeoutMs: config.shellMaxTimeoutMs,
      ...(shellBackgroundJobs ? { backgroundJobs: shellBackgroundJobs } : {}),
    }),
  ]);
}

function createMcpCatalogResolver(
  mcpTools: readonly Tool[],
  resolveMcp?: () => McpToolRegistry | undefined,
) {
  return mcpTools.length > 0 && resolveMcp ? () => resolveMcp()?.catalog ?? [] : undefined;
}

function instantiateAgent(
  config: KanaAgentConfig,
  runtime: KanaAgentRuntime,
  promptAssembly: ReturnType<typeof createPromptAssembly>,
  options: KanaAgentOptions,
  mode: { readonly agentKind: "conversation" | "subagent"; readonly stateful: boolean },
): Agent {
  return new Agent({
    model: runtime.model,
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
    messages: mode.stateful ? options.messages : undefined,
    resolveLeadingMessages: mode.stateful ? options.resolveLeadingMessages : undefined,
    onRunCommitted: options.onRunCommitted,
    onCompactionCommitted: options.onCompactionCommitted,
    journal: options.journal,
    logger: options.logger?.child({ agentKind: mode.agentKind }),
    context: {
      contextLimit: runtime.contextLimit,
      maxOutputTokens: runtime.maxOutputTokens,
      maxToolContentTokens: config.maxToolContentTokens,
      compactPolicy: createModelCompactPolicy(runtime.model, {
        imageInputEnabled: runtime.imageInput,
      }),
      checkpoint: mode.stateful ? options.contextCheckpoint : undefined,
    },
  });
}
