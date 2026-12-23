import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import type { AgentJournal } from "@/agent";
import { extractAssistantText, type Message } from "@/core";
import { encodeKanaWorkspacePath, fileNameTimestamp, getKanaConfigPaths } from "../path";
import {
  createKanaSessionJournal,
  type KanaSessionMetadata,
  readKanaSessionSnapshot,
} from "../session";
import type { KanaSubagentOwner } from "./manager";
import type { KanaSubagentProfile } from "./profiles";

const MAX_OUTPUT_PREVIEW_CHARS = 400;

export type PersistedKanaSubagentOutcome =
  | {
      readonly kind: "settled";
      readonly outcome: string;
      readonly outputPreview?: string;
    }
  | {
      readonly kind: "interrupted";
    };

export function createKanaSubagentJournal(options: {
  agentId: string;
  owner: KanaSubagentOwner;
  profile: KanaSubagentProfile;
  task: string;
  spawnToolCallId: string;
  env?: NodeJS.ProcessEnv;
}): AgentJournal | undefined {
  if (!options.owner.persistent) return undefined;
  const createdAt = new Date().toISOString();
  const directory = getKanaSubagentDirectory(
    options.owner.cwd,
    options.owner.sessionId,
    options.env,
  );
  const metadata: KanaSessionMetadata = {
    id: options.agentId,
    createdAt,
    updatedAt: createdAt,
    title: `${options.profile.name}: ${singleLine(options.task)}`,
    cwd: options.owner.cwd,
    path: path.join(directory, `${fileNameTimestamp(createdAt)}_${options.agentId}.jsonl`),
    subagent: {
      parentSessionId: options.owner.sessionId,
      spawnToolCallId: options.spawnToolCallId,
      profile: options.profile,
    },
  };
  const journal = createKanaSessionJournal(metadata);
  return {
    startRun: ({ runId, messages }) => {
      journal.startTurn(runId, messages);
    },
    appendMessage: ({ runId, message }) => {
      journal.appendMessage(runId, message);
    },
    appendCompaction: ({ runId, compaction }) => {
      journal.appendCompaction(compaction, { turnId: runId });
    },
    endRun: ({ runId, reason }) => {
      journal.endTurn(runId, reason);
    },
  };
}

export function getKanaSubagentDirectory(
  cwd: string,
  parentSessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(
    getKanaConfigPaths(env).sessionsPath,
    encodeKanaWorkspacePath(cwd),
    ".subagents",
    parentSessionId,
  );
}

export function inspectPersistedKanaSubagentRun(options: {
  readonly sessionId: string;
  readonly agentId: string;
  readonly expectedRunNumber?: number;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
}): PersistedKanaSubagentOutcome | undefined {
  const directory = getKanaSubagentDirectory(options.cwd, options.sessionId, options.env);
  if (!existsSync(directory)) return undefined;

  const suffix = `_${options.agentId}.jsonl`;
  let filePath: string | undefined;
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(suffix)) {
        filePath = path.join(directory, entry.name);
        break;
      }
    }
  } catch {
    return undefined;
  }
  if (!filePath) return undefined;

  let timeline: ReturnType<typeof readKanaSessionSnapshot>["timeline"];
  try {
    timeline = readKanaSessionSnapshot(filePath).timeline;
  } catch {
    return undefined;
  }

  let runCount = 0;
  let openTurn = false;
  let lastOutcome: string | undefined;
  let lastTurnMessages: Message[] = [];
  for (const entry of timeline) {
    if (entry.type === "turn_start") {
      runCount += 1;
      openTurn = true;
      lastTurnMessages = [];
      continue;
    }
    if (entry.type === "message") {
      lastTurnMessages.push(entry.message);
      continue;
    }
    if (entry.type === "turn_end") {
      openTurn = false;
      lastOutcome = entry.outcome;
    }
  }

  if (runCount === 0) return undefined;
  if (
    openTurn ||
    (options.expectedRunNumber !== undefined && runCount < options.expectedRunNumber)
  ) {
    return { kind: "interrupted" };
  }
  if (!lastOutcome) return undefined;

  const output = finalOutput(lastTurnMessages);
  return {
    kind: "settled",
    outcome: lastOutcome,
    ...(output ? { outputPreview: truncatePreview(output, MAX_OUTPUT_PREVIEW_CHARS) } : {}),
  };
}

export function finalOutput(messages: readonly Message[]): string {
  const assistant = [...messages].reverse().find((message) => message.role === "assistant");
  if (!assistant || assistant.role !== "assistant") return "";
  return extractAssistantText(assistant).trim();
}

function singleLine(value: string): string {
  return value.trim().replace(/\s+/g, " ").slice(0, 120);
}

function truncatePreview(value: string, maxChars: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(0, maxChars - 1))}…`;
}
