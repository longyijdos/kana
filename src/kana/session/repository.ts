import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
} from "node:fs";
import path from "node:path";

import type { ContextCheckpoint } from "@/agent";
import type { Message } from "@/core";
import { encodeKanaWorkspacePath, fileNameTimestamp, getKanaConfigPaths } from "../path";
import {
  type CreateKanaSessionOptions,
  entryToContextCheckpoint,
  type FindKanaSessionOptions,
  headerToMetadata,
  type KanaSessionHeader,
  type KanaSessionMetadata,
  type KanaSessionTimelineEntry,
  type LoadKanaSessionResult,
  normalizeSessionTitle,
  parseHeader,
  parseTimelineEntry,
  SESSION_VERSION,
} from "./format";
import { createKanaSessionJournal, type RecoverInterruptedTurnOptions } from "./journal";
import { acquireKanaSessionOwnership, type KanaSessionOwnership } from "./ownership";

export type OpenKanaSessionOptions = FindKanaSessionOptions & {
  readonly recoverInterruptedTurn?: (context: {
    readonly metadata: KanaSessionMetadata;
    readonly state: ReadonlyMap<string, unknown>;
    readonly timeline: readonly KanaSessionTimelineEntry[];
  }) => RecoverInterruptedTurnOptions | undefined;
};

type OpenedKanaSession = {
  session: LoadKanaSessionResult;
  ownership: KanaSessionOwnership;
};

export function createKanaSession(options: CreateKanaSessionOptions = {}): KanaSessionMetadata {
  const id = options.id ?? randomUUID();
  const createdAt = new Date().toISOString();
  const cwd = options.cwd ?? process.cwd();
  const sessionDir = getKanaSessionDir(cwd, options.env);
  const filePath = path.join(sessionDir, `${fileNameTimestamp(createdAt)}_${id}.jsonl`);
  const header: KanaSessionHeader = {
    type: "session",
    version: SESSION_VERSION,
    id,
    createdAt,
    title: options.title === undefined ? "" : normalizeSessionTitle(options.title),
    cwd,
    parentSessionPath: options.parentSessionPath,
    cacheAffinityId: options.cacheAffinityId,
    subagent: options.subagent,
    memoryPrompt: options.memoryPrompt,
  };

  return headerToMetadata(header, filePath, createdAt);
}

// Loading may repair the tail or recover an interrupted turn, so it writes only
// after acquiring ownership. The caller keeps it for every later append.
export function openKanaSession(
  sessionId: string,
  options: OpenKanaSessionOptions = {},
): OpenedKanaSession {
  const metadata = findKanaSession(sessionId, options);

  if (!metadata) {
    throw new Error(`Kana session not found: ${sessionId}`);
  }

  const ownership = acquireKanaSessionOwnership(metadata);
  try {
    return {
      session: loadKanaSessionFile(metadata.path, options.recoverInterruptedTurn),
      ownership,
    };
  } catch (error) {
    ownership.release();
    throw error;
  }
}

export function loadKanaSession(
  sessionId: string,
  options: OpenKanaSessionOptions = {},
): LoadKanaSessionResult {
  const { session, ownership } = openKanaSession(sessionId, options);
  ownership.release();
  return session;
}

export function readKanaSessionSnapshot(filePath: string): {
  readonly header: KanaSessionHeader;
  readonly timeline: readonly KanaSessionTimelineEntry[];
} {
  const { headerLine, recordLines } = readSessionLines(filePath, false);
  const header = parseHeader(headerLine, filePath);
  const timeline: KanaSessionTimelineEntry[] = [];
  for (let index = 0; index < recordLines.length; index += 1) {
    try {
      timeline.push(parseTimelineEntry(recordLines[index]!, filePath, index + 2));
    } catch {
      // Stop at a truncated/corrupt tail without modifying the inspected file.
      break;
    }
  }
  return { header, timeline };
}

export function listKanaSessions(options: FindKanaSessionOptions = {}): KanaSessionMetadata[] {
  const sessionsPath = getKanaConfigPaths(options.env).sessionsPath;
  const sessionDirs = options.cwd
    ? [getKanaSessionDir(options.cwd, options.env)]
    : listDirectories(sessionsPath);
  const sessions: KanaSessionMetadata[] = [];

  for (const sessionDir of sessionDirs) {
    if (!existsSync(sessionDir)) {
      continue;
    }

    for (const entry of readdirSync(sessionDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
        continue;
      }

      try {
        sessions.push(loadKanaSessionMetadata(path.join(sessionDir, entry.name)));
      } catch {
        // Ignore malformed or obsolete sessions when listing so one bad file
        // does not hide the current-format sessions.
      }
    }
  }

  return sessions.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export function deleteKanaSession(
  sessionId: string,
  options: FindKanaSessionOptions = {},
): boolean {
  const metadata = findKanaSession(sessionId, options);

  if (!metadata) {
    return false;
  }

  const ownership = acquireKanaSessionOwnership(metadata);
  try {
    rmSync(metadata.path, { force: true });
    rmSync(path.join(getKanaSessionDir(metadata.cwd, options.env), ".subagents", metadata.id), {
      recursive: true,
      force: true,
    });
  } finally {
    ownership.release();
  }
  return true;
}

function findKanaSession(
  sessionId: string,
  options: FindKanaSessionOptions,
): KanaSessionMetadata | undefined {
  const sessionsPath = getKanaConfigPaths(options.env).sessionsPath;
  const sessionDirs = options.cwd
    ? [getKanaSessionDir(options.cwd, options.env)]
    : listDirectories(sessionsPath);
  const suffix = `_${sessionId}.jsonl`;

  for (const sessionDir of sessionDirs) {
    if (!existsSync(sessionDir)) {
      continue;
    }
    for (const entry of readdirSync(sessionDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(suffix)) {
        continue;
      }
      try {
        const metadata = loadKanaSessionMetadata(path.join(sessionDir, entry.name));
        if (metadata.id === sessionId) {
          return metadata;
        }
      } catch {
        // Ignore malformed files matching the suffix.
      }
    }
  }

  return listKanaSessions(options).find((session) => session.id === sessionId);
}

function loadKanaSessionFile(
  filePath: string,
  recoverInterruptedTurn?: OpenKanaSessionOptions["recoverInterruptedTurn"],
): LoadKanaSessionResult {
  const parsed = readKanaSessionFile(filePath);
  const truncatedTailBytes = parsed.truncatedTailBytes;
  let timeline = parsed.timeline;
  let recoveredInterruptedTurn: LoadKanaSessionResult["recoveredInterruptedTurn"];

  const initialMetadata = headerToMetadata(
    parsed.header,
    filePath,
    deriveUpdatedAt(timeline, parsed.header.createdAt),
  );
  const journal = createKanaSessionJournal(initialMetadata, timeline);
  if (journal.activeTurnId) {
    const recoveryOptions = recoverInterruptedTurn?.({
      metadata: initialMetadata,
      state: collectSessionState(timeline),
      timeline,
    });
    const recovered = journal.recoverInterruptedTurn(recoveryOptions);
    recoveredInterruptedTurn = {
      turnId: recovered.turnId,
      unknownToolCallCount: recovered.unknownToolCallCount,
    };
    timeline = [...timeline, ...recovered.entries];
  }

  const metadata = headerToMetadata(
    parsed.header,
    filePath,
    deriveUpdatedAt(timeline, parsed.header.createdAt),
  );
  const messages: Message[] = [];
  const messageIds = new Map<string, number>();
  const state = new Map<string, unknown>();
  let contextCheckpoint: ContextCheckpoint | undefined;
  let memoryPrompt = parsed.header.memoryPrompt || undefined;

  for (const entry of timeline) {
    if (entry.type === "message") {
      messages.push(entry.message);
      messageIds.set(entry.id, messages.length);
      continue;
    }
    if (entry.type === "state") {
      state.set(entry.key, entry.value);
      continue;
    }
    if (entry.type !== "context_compaction") {
      continue;
    }

    const coveredMessageCount = messageIds.get(entry.coversThroughId)!;
    contextCheckpoint = entryToContextCheckpoint(entry, coveredMessageCount, messages.length);
    if (entry.memoryPrompt !== undefined) {
      memoryPrompt = entry.memoryPrompt || undefined;
    }
  }

  return {
    metadata,
    messages,
    timeline,
    state,
    contextCheckpoint,
    memoryPrompt,
    recoveredInterruptedTurn,
    truncatedTailBytes,
  };
}

function collectSessionState(
  timeline: readonly KanaSessionTimelineEntry[],
): ReadonlyMap<string, unknown> {
  const state = new Map<string, unknown>();
  for (const entry of timeline) {
    if (entry.type === "state") {
      state.set(entry.key, entry.value);
    }
  }
  return state;
}

function loadKanaSessionMetadata(filePath: string): KanaSessionMetadata {
  const { headerLine, recordLines } = readSessionLines(filePath);
  const header = parseHeader(headerLine, filePath);
  return headerToMetadata(
    header,
    filePath,
    readLastEntryTimestamp(recordLines) ?? header.createdAt,
  );
}

function deriveUpdatedAt(timeline: readonly KanaSessionTimelineEntry[], createdAt: string): string {
  return timeline.at(-1)?.timestamp ?? createdAt;
}

// Only complete records count as activity: an unterminated or malformed tail
// must not reorder sessions in the picker.
function readLastEntryTimestamp(recordLines: readonly string[]): string | undefined {
  for (const line of [...recordLines].reverse()) {
    const timestamp = readRecordTimestamp(line);
    if (timestamp !== undefined) {
      return timestamp;
    }
  }
  return undefined;
}

function readRecordTimestamp(line: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(line);

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }

    const timestamp = (parsed as { timestamp?: unknown }).timestamp;
    return typeof timestamp === "string" ? timestamp : undefined;
  } catch {
    return undefined;
  }
}

function readKanaSessionFile(filePath: string): {
  header: KanaSessionHeader;
  timeline: readonly KanaSessionTimelineEntry[];
  truncatedTailBytes?: number;
} {
  const { headerLine, recordLines, truncatedTailBytes } = readSessionLines(filePath, true);
  return {
    header: parseHeader(headerLine, filePath),
    timeline: recordLines.map((line, index) => parseTimelineEntry(line, filePath, index + 2)),
    truncatedTailBytes,
  };
}

function getKanaSessionDir(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(getKanaConfigPaths(env).sessionsPath, encodeKanaWorkspacePath(cwd));
}

function readSessionLines(
  filePath: string,
  repairIncompleteTail = false,
): {
  headerLine: string;
  recordLines: string[];
  truncatedTailBytes?: number;
} {
  if (!existsSync(filePath)) {
    throw new Error(`Kana session file not found: ${filePath}`);
  }

  const bytes = readFileSync(filePath);
  let content = bytes.toString("utf8");
  let truncatedTailBytes: number | undefined;

  if (repairIncompleteTail && content.length > 0 && !content.endsWith("\n")) {
    const lastNewline = content.lastIndexOf("\n");
    const tail = content.slice(lastNewline + 1);

    try {
      JSON.parse(tail);
      // A complete record can reach disk before its trailing newline. Add the
      // delimiter before any later append so two records cannot be joined.
      appendFileSync(filePath, "\n", { encoding: "utf8", mode: 0o600 });
      content += "\n";
    } catch {
      if (lastNewline < 0) {
        throw new Error(`Kana session header is incomplete: ${filePath}`);
      }
      // Only an unterminated final record is recoverable. Corruption in any
      // completed JSONL record continues to fail normal parsing.
      const retainedBytes = bytes.lastIndexOf(0x0a) + 1;
      truncateSync(filePath, retainedBytes);
      content = content.slice(0, lastNewline + 1);
      truncatedTailBytes = bytes.length - retainedBytes;
    }
  }

  const [headerLine, ...recordLines] = content.split("\n").filter((line) => line.trim());
  if (headerLine === undefined) {
    throw new Error(`Kana session file is empty: ${filePath}`);
  }
  return { headerLine, recordLines, truncatedTailBytes };
}

function listDirectories(directory: string): string[] {
  if (!existsSync(directory)) {
    return [];
  }

  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(directory, entry.name));
}
