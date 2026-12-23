import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  createPromptAssembly,
  type PromptAssembly,
  type PromptContextSection,
  type PromptContextState,
  type PromptSystemSection,
  type PromptToolSection,
} from "@/agent";
import type { BackgroundJobSummary } from "@/jobs";
import type { McpServerCatalogEntry } from "@/mcp";
import {
  type CollectKanaEnvironmentContextOptions,
  collectKanaEnvironmentContext,
  formatKanaEnvironmentContext,
} from "./context";
import type { KanaGoalSnapshot } from "./goal-controller";
import { formatKanaMemoryForPrompt } from "./memory/prompt";
import { getKanaConfigPaths } from "./path";
import { formatKanaSkillsForPrompt, KANA_SKILLS_SYSTEM_INSTRUCTIONS } from "./skills/prompt";
import type { KanaSkill } from "./skills/types";
import type { KanaSubagentSummary } from "./subagents";
import type { KanaTodoItem } from "./todo";
import type { KanaUserTask } from "./user-tasks";
import type { WakeEvent } from "./wake-scheduler";

const DEFAULT_SYSTEM_PROMPT =
  "You are Kana, a concise, practical assistant working in the user's current environment.";

type LoadKanaSystemPromptOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
};

type KanaSubagentProfileContext = {
  readonly name: string;
  readonly description: string;
  readonly availableTools: readonly string[];
};

export type BuildKanaPromptAssemblyOptions = CollectKanaEnvironmentContextOptions & {
  env?: NodeJS.ProcessEnv;
  memoryEnabled?: boolean;
  memoryPrompt?: string;
  resolveMemoryPrompt?: () => string | undefined;
  skills?: readonly KanaSkill[];
  resolveSkills?: () => readonly KanaSkill[];
  instructionSections?: readonly PromptSystemSection[];
  resolveBackgroundJobState?: () => readonly BackgroundJobSummary[];
  toolSections?: readonly PromptToolSection[];
  resolveTodoState?: () => readonly KanaTodoItem[];
  resolveUserTaskState?: () => readonly KanaUserTask[];
  resolveWakeState?: () => readonly WakeEvent[];
  resolveGoalState?: () => KanaGoalSnapshot | undefined;
  resolveSubagentState?: () => readonly KanaSubagentSummary[];
  resolveSubagentProfiles?: () => readonly KanaSubagentProfileContext[];
  resolveMcpCatalog?: () => readonly McpServerCatalogEntry[];
};

export function loadKanaInstructionSections(
  options: LoadKanaSystemPromptOptions = {},
): PromptSystemSection[] {
  const cwd = options.cwd ?? process.cwd();
  const { agentsPath } = getKanaConfigPaths(options.env);
  const projectAgentsPath = path.join(cwd, "AGENTS.md");
  const sections: PromptSystemSection[] = [];

  if (existsSync(agentsPath)) {
    sections.push({
      name: "agents:global",
      content: formatAgentsInstructions("global", readFileSync(agentsPath, "utf8")),
    });
  }

  // AGENTS.md files refine the built-in operating rules. Project instructions
  // are appended after global instructions so local repository conventions have
  // the more specific, later position.
  if (path.resolve(projectAgentsPath) !== path.resolve(agentsPath)) {
    if (existsSync(projectAgentsPath)) {
      sections.push({
        name: "agents:project",
        content: formatAgentsInstructions("project", readFileSync(projectAgentsPath, "utf8")),
      });
    }
  }

  return sections;
}

export function buildKanaPromptAssembly(
  options: BuildKanaPromptAssemblyOptions = {},
): PromptAssembly {
  const memorySection: PromptSystemSection | undefined = options.memoryEnabled
    ? options.resolveMemoryPrompt
      ? {
          name: "memory",
          content: options.resolveMemoryPrompt() ?? "",
          resolve: options.resolveMemoryPrompt,
        }
      : (() => {
          const content = options.memoryPrompt ?? formatKanaMemoryForPrompt(options);
          return content ? { name: "memory", content } : undefined;
        })()
    : undefined;
  const instructionSections = options.instructionSections ?? [];
  const hasSkills = options.resolveSkills !== undefined || options.skills !== undefined;
  const resolveSkills =
    options.resolveSkills ?? (options.skills ? () => options.skills! : undefined);
  const resolveBackgroundJobState = options.resolveBackgroundJobState;
  const resolveSubagentState = options.resolveSubagentState;
  const resolveSubagentProfiles = options.resolveSubagentProfiles;
  const resolveMcpCatalog = options.resolveMcpCatalog;
  const contextSections: PromptContextSection[] = [
    {
      name: "environment",
      render: () => ({
        status: "active",
        content: formatKanaEnvironmentContext(collectKanaEnvironmentContext(options)),
      }),
    },
    ...(resolveSkills
      ? [
          {
            name: "skills",
            render: () => formatKanaSkillsRuntimeContext(resolveSkills()),
          },
        ]
      : []),
    ...(resolveMcpCatalog
      ? [
          {
            name: "mcp",
            render: () => formatMcpCatalogRuntimeContext(resolveMcpCatalog()),
          },
        ]
      : []),
    ...(resolveSubagentProfiles
      ? [
          {
            name: "subagent-profiles",
            render: () => formatSubagentProfilesRuntimeContext(resolveSubagentProfiles()),
          },
        ]
      : []),
    ...(resolveBackgroundJobState
      ? [
          {
            name: "background-jobs",
            render: () => formatBackgroundJobContext(resolveBackgroundJobState()),
          },
        ]
      : []),
    ...(resolveSubagentState
      ? [
          {
            name: "subagents",
            render: () => formatSubagentContext(resolveSubagentState()),
          },
        ]
      : []),
    ...(options.resolveTodoState
      ? [
          {
            name: "todo",
            render: () => formatKanaTodoRuntimeContext(options.resolveTodoState?.() ?? []),
          },
        ]
      : []),
    ...(options.resolveUserTaskState
      ? [
          {
            name: "user-tasks",
            render: () => formatUserTaskContext(options.resolveUserTaskState?.() ?? []),
          },
        ]
      : []),
    ...(options.resolveWakeState
      ? [
          {
            name: "wakes",
            render: () => formatWakeContext(options.resolveWakeState?.() ?? []),
          },
        ]
      : []),
    ...(options.resolveGoalState
      ? [
          {
            name: "goal",
            render: () => formatKanaGoalRuntimeContext(options.resolveGoalState?.()),
          },
        ]
      : []),
  ];

  return createPromptAssembly({
    system: [
      { name: "assistant", content: DEFAULT_SYSTEM_PROMPT },
      ...instructionSections,
      ...(hasSkills ? [{ name: "skills", content: KANA_SKILLS_SYSTEM_INSTRUCTIONS }] : []),
      ...(memorySection ? [memorySection] : []),
    ],
    context: contextSections,
    tools: options.toolSections,
  });
}

export function formatMcpCatalogRuntimeContext(
  catalog: readonly McpServerCatalogEntry[],
): PromptContextState {
  if (catalog.length === 0) {
    return { status: "inactive", content: JSON.stringify({ servers: [] }) };
  }
  return {
    status: "active",
    content: JSON.stringify({
      servers: catalog.map(({ name, description }) => ({
        name,
        ...(description ? { description } : {}),
      })),
    }),
  };
}

function formatKanaSkillsRuntimeContext(skills: readonly KanaSkill[]): PromptContextState {
  if (skills.length === 0) {
    return { status: "inactive", content: JSON.stringify({ skills: [] }) };
  }
  return {
    status: "active",
    content: formatKanaSkillsForPrompt(skills),
  };
}

function formatSubagentProfilesRuntimeContext(
  profiles: readonly KanaSubagentProfileContext[],
): PromptContextState {
  if (profiles.length === 0) {
    return { status: "inactive", content: JSON.stringify({ profiles: [] }) };
  }
  return {
    status: "active",
    content: JSON.stringify({
      profiles: profiles.map(({ name, description, availableTools }) => ({
        name,
        description,
        availableTools,
      })),
    }),
  };
}

function formatSubagentContext(visible: readonly KanaSubagentSummary[]): PromptContextState {
  if (visible.length === 0) {
    return { status: "inactive", content: JSON.stringify({ subagents: [] }) };
  }
  return {
    status: "active",
    content: JSON.stringify({
      subagents: visible.map((subagent) => ({
        id: subagent.id,
        runNumber: subagent.runNumber,
        profile: subagent.profile,
        status: subagent.status,
        terminalReason: subagent.terminalReason,
      })),
    }),
  };
}

function formatBackgroundJobContext(visible: readonly BackgroundJobSummary[]): PromptContextState {
  if (visible.length === 0) {
    return {
      status: "inactive",
      content: JSON.stringify({ jobs: [] }),
    };
  }
  return {
    status: "active",
    content: JSON.stringify({
      jobs: visible.map((job) => ({
        id: job.id,
        kind: job.kind,
        label: job.label,
        cwd: job.cwd,
        status: job.status,
        exitCode: job.exitCode,
      })),
    }),
  };
}

function formatKanaGoalRuntimeContext(goal: KanaGoalSnapshot | undefined): PromptContextState {
  if (goal?.status !== "active") {
    return {
      status: "inactive",
      content: JSON.stringify({ authorized: false }),
    };
  }

  return {
    status: "active",
    content: JSON.stringify({ authorized: true, objective: goal.objective }),
  };
}

function formatKanaTodoRuntimeContext(items: readonly KanaTodoItem[]): PromptContextState {
  if (items.length === 0) {
    return {
      status: "inactive",
      content: JSON.stringify({ items: [] }),
    };
  }

  return {
    status: "active",
    content: JSON.stringify({ items }),
  };
}

function formatUserTaskContext(tasks: readonly KanaUserTask[]): PromptContextState {
  if (tasks.length === 0) {
    return { status: "inactive", content: JSON.stringify({ tasks: [] }) };
  }
  return {
    status: "active",
    content: JSON.stringify({
      tasks: tasks.map(({ id, task, status }) => ({ id, task, status })),
    }),
  };
}

function formatWakeContext(wakes: readonly WakeEvent[]): PromptContextState {
  const agentWakes = wakes.filter((wake) => wake.origin === "agent");
  if (agentWakes.length === 0) {
    return { status: "inactive", content: JSON.stringify({ wakes: [] }) };
  }
  return {
    status: "active",
    content: JSON.stringify({
      wakes: agentWakes.map((wake) => ({
        id: wake.id,
        dueAt: wake.dueAt.toISOString(),
        ...(wake.everyMinutes === undefined ? {} : { everyMinutes: wake.everyMinutes }),
        ...(wake.key === undefined ? {} : { key: wake.key }),
      })),
    }),
  };
}

function formatAgentsInstructions(scope: "global" | "project", content: string): string {
  return [
    `<agents_instructions scope="${scope}">`,
    content.trimEnd(),
    "</agents_instructions>",
  ].join("\n");
}
