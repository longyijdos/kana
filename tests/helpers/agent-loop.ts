import type { Message } from "@/core";
import type { AgentEvent } from "../../src/agent/events";
import type { AgentContext, AgentLoopConfig } from "../../src/agent/loop";
import { runAgentLoop } from "../../src/agent/loop";
import { type AgentSettingsOptions, resolveAgentSettings } from "../../src/agent/settings";
import type { ToolResultPolicy } from "../../src/agent/tool-result-policy";

export type TestLoopOptions = AgentSettingsOptions &
  Omit<AgentLoopConfig, "settings"> & { toolResultPolicy?: ToolResultPolicy };

export async function runTestLoop(
  context: AgentContext,
  options: TestLoopOptions,
  emit: (event: AgentEvent) => Promise<void> | void,
): Promise<Message[]> {
  const {
    model,
    maxTurns,
    toolDeadlineMs,
    webSearch,
    imageInput,
    parallelToolCalls,
    maxParallelToolCalls,
    toolResultPolicy,
    ...config
  } = options;
  const end = await runAgentLoop(
    context,
    {
      ...config,
      settings: resolveAgentSettings({
        model,
        maxTurns,
        toolDeadlineMs,
        webSearch,
        imageInput,
        parallelToolCalls,
        maxParallelToolCalls,
      }),
      toolResultPolicies: [
        ...(toolResultPolicy ? [toolResultPolicy] : []),
        ...(config.toolResultPolicies ?? []),
      ],
    },
    emit,
  );
  await emit(end);
  return [...end.messages];
}
