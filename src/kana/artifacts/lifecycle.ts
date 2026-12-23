import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import type { Message } from "@/core";
import { errorCode } from "@/utils";
import { encodeKanaWorkspacePath, getKanaConfigPaths } from "../path";
import { getKanaWorkspaceArtifactBlobDirectory } from "./store";

// A blob can be written before its tool result or fork snapshot is journaled.
// Startup GC waits out this grace window so concurrent Kana processes never
// mistake in-flight writes for crash orphans.
const ORPHAN_CLEANUP_GRACE_MS = 24 * 60 * 60 * 1_000;

export type KanaArtifactCleanupResult = {
  removedFileCount: number;
  failures: unknown[];
};

export type KanaArtifactAuditResult = {
  artifactCount: number;
  missingCount: number;
  invalidCount: number;
};

export function auditKanaSessionArtifacts(options: {
  messages: readonly Message[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): KanaArtifactAuditResult {
  const blobDirectory = path.resolve(
    getKanaWorkspaceArtifactBlobDirectory(options.cwd, options.env),
  );
  const result: KanaArtifactAuditResult = {
    artifactCount: options.messages.filter(
      (message) => message.role === "tool" && message.artifact !== undefined,
    ).length,
    missingCount: 0,
    invalidCount: 0,
  };
  if (result.artifactCount === 0) {
    return result;
  }

  try {
    assertManagedBlobHierarchy(blobDirectory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      result.missingCount = result.artifactCount;
    } else {
      result.invalidCount = result.artifactCount;
    }
    return result;
  }

  for (const message of options.messages) {
    if (message.role !== "tool" || !message.artifact) {
      continue;
    }
    const artifact = message.artifact;
    const artifactPath = path.resolve(artifact.locator);
    if (
      artifact.kind !== "text" ||
      path.dirname(artifactPath) !== blobDirectory ||
      !message.content.includes(artifact.locator)
    ) {
      result.invalidCount += 1;
      continue;
    }
    try {
      const stats = lstatSync(artifactPath);
      if (!stats.isFile() || stats.isSymbolicLink() || stats.size !== artifact.byteLength) {
        result.invalidCount += 1;
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        result.missingCount += 1;
      } else {
        result.invalidCount += 1;
      }
    }
  }
  return result;
}

export function collectKanaSessionArtifactReferences(options: {
  sessionId: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): { candidates: string[]; failures: unknown[] } {
  const blobDirectory = path.resolve(
    getKanaWorkspaceArtifactBlobDirectory(options.cwd, options.env),
  );
  if (!existsSync(blobDirectory)) {
    return { candidates: [], failures: [] };
  }

  const failures: unknown[] = [];
  let blobPaths: string[];
  let sessionJournals: string[];
  try {
    assertManagedBlobHierarchy(blobDirectory);
    blobPaths = listRegularFiles(blobDirectory);
    if (blobPaths.length === 0) {
      return { candidates: [], failures: [] };
    }
    const sessionDirectory = getWorkspaceSessionDirectory(options.cwd, options.env);
    sessionJournals = findSessionAndSubagentJournals(sessionDirectory, options.sessionId);
  } catch (error) {
    return { candidates: [], failures: [error] };
  }

  const remaining = new Map(blobPaths.map((filePath) => [filePath, JSON.stringify(filePath)]));
  const candidates: string[] = [];
  for (const journalPath of sessionJournals) {
    if (remaining.size === 0) break;
    try {
      const journal = readFileSync(journalPath, "utf8");
      for (const [blobPath, encoded] of remaining) {
        if (journal.includes(encoded)) {
          candidates.push(blobPath);
          remaining.delete(blobPath);
        }
      }
    } catch (error) {
      failures.push(error);
    }
  }
  return { candidates, failures };
}

export function deleteUnreferencedKanaArtifacts(options: {
  candidates: readonly string[];
  retainedLocators?: ReadonlySet<string>;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): KanaArtifactCleanupResult {
  const result: KanaArtifactCleanupResult = {
    removedFileCount: 0,
    failures: [],
  };
  if (options.candidates.length === 0) {
    return result;
  }

  const blobDirectory = path.resolve(
    getKanaWorkspaceArtifactBlobDirectory(options.cwd, options.env),
  );
  if (!existsSync(blobDirectory)) {
    return result;
  }

  const eligible = new Map<string, string>();
  try {
    assertManagedBlobHierarchy(blobDirectory);
    for (const candidate of options.candidates) {
      const resolved = path.resolve(candidate);
      if (path.dirname(resolved) !== blobDirectory) continue;
      if (options.retainedLocators?.has(resolved)) continue;
      if (!existsSync(resolved)) continue;
      const stats = lstatSync(resolved);
      if (!stats.isFile() || stats.isSymbolicLink()) continue;
      eligible.set(resolved, JSON.stringify(resolved));
    }
  } catch (error) {
    result.failures.push(error);
    return result;
  }

  sweepUnreferencedBlobs(eligible, getWorkspaceSessionDirectory(options.cwd, options.env), result);
  return result;
}

export function cleanupOrphanedKanaSessionArtifacts(options: {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  retainedLocators?: ReadonlySet<string>;
}): KanaArtifactCleanupResult {
  const blobDirectory = path.resolve(
    getKanaWorkspaceArtifactBlobDirectory(options.cwd, options.env),
  );
  if (!existsSync(blobDirectory)) {
    return { removedFileCount: 0, failures: [] };
  }

  const result: KanaArtifactCleanupResult = {
    removedFileCount: 0,
    failures: [],
  };
  const cleanupCutoff = Date.now() - ORPHAN_CLEANUP_GRACE_MS;
  const aged = new Map<string, string>();

  try {
    assertManagedBlobHierarchy(blobDirectory);
    for (const filePath of listRegularFiles(blobDirectory)) {
      if (options.retainedLocators?.has(filePath)) continue;
      const stats = lstatSync(filePath);
      if (stats.isSymbolicLink() || stats.mtimeMs > cleanupCutoff) continue;
      aged.set(filePath, JSON.stringify(filePath));
    }
  } catch (error) {
    return { removedFileCount: 0, failures: [error] };
  }

  sweepUnreferencedBlobs(aged, getWorkspaceSessionDirectory(options.cwd, options.env), result);
  return result;
}

// Mark-and-sweep over all surviving workspace journals. Any mark-phase I/O or
// safety failure aborts the sweep so live blobs are never deleted conservatively.
function sweepUnreferencedBlobs(
  candidates: Map<string, string>,
  sessionDirectory: string,
  result: KanaArtifactCleanupResult,
): void {
  if (candidates.size === 0) {
    return;
  }

  let journals: string[];
  try {
    journals = listAllWorkspaceJournals(sessionDirectory);
    for (const journalPath of journals) {
      if (candidates.size === 0) break;
      const journal = readFileSync(journalPath, "utf8");
      for (const [blobPath, encoded] of candidates) {
        if (journal.includes(encoded)) {
          candidates.delete(blobPath);
        }
      }
    }
  } catch (error) {
    result.failures.push(error);
    return;
  }

  for (const blobPath of candidates.keys()) {
    try {
      rmSync(blobPath, { force: true });
      result.removedFileCount += 1;
    } catch (error) {
      result.failures.push(error);
    }
  }
}

function getWorkspaceSessionDirectory(cwd: string, env?: NodeJS.ProcessEnv): string {
  return path.join(getKanaConfigPaths(env).sessionsPath, encodeKanaWorkspacePath(cwd));
}

function assertManagedBlobHierarchy(blobDirectory: string): void {
  assertManagedDirectory(path.dirname(path.dirname(blobDirectory)), "artifact root");
  assertManagedDirectory(path.dirname(blobDirectory), "workspace artifact path");
  assertManagedDirectory(blobDirectory, "workspace artifact blob path");
}

function listRegularFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const filePath = path.join(directory, entry.name);
    const stats = lstatSync(filePath);
    if (stats.isFile() && !stats.isSymbolicLink()) {
      files.push(filePath);
    }
  }
  return files;
}

function listJournalPaths(directory: string): string[] {
  if (!existsSync(directory)) return [];
  assertManagedDirectory(directory, "session journal path");
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => path.join(directory, entry.name));
}

function findSessionAndSubagentJournals(sessionDirectory: string, sessionId: string): string[] {
  if (!existsSync(sessionDirectory)) return [];
  const mainJournals = listJournalPaths(sessionDirectory);
  const matching: string[] = [];
  const mainMatch = mainJournals.find((filePath) => filePath.endsWith(`_${sessionId}.jsonl`));
  if (mainMatch) {
    matching.push(mainMatch);
  }

  const subagentRoot = path.join(sessionDirectory, ".subagents");
  if (!existsSync(subagentRoot)) return matching;
  assertManagedDirectory(subagentRoot, "subagent journal root");
  const childDir = readdirSync(subagentRoot, { withFileTypes: true }).find(
    (entry) => entry.isDirectory() && entry.name === sessionId,
  );
  if (childDir) {
    matching.push(...listJournalPaths(path.join(subagentRoot, childDir.name)));
  }
  return matching;
}

function listAllWorkspaceJournals(sessionDirectory: string): string[] {
  if (!existsSync(sessionDirectory)) return [];
  const journals = listJournalPaths(sessionDirectory);
  const subagentRoot = path.join(sessionDirectory, ".subagents");
  if (!existsSync(subagentRoot)) return journals;
  assertManagedDirectory(subagentRoot, "subagent journal root");
  for (const parent of readdirSync(subagentRoot, { withFileTypes: true })) {
    if (!parent.isDirectory()) continue;
    journals.push(...listJournalPaths(path.join(subagentRoot, parent.name)));
  }
  return journals;
}

function assertManagedDirectory(directory: string, name: string): void {
  const stats = lstatSync(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`${name} is not a managed directory.`);
  }
}
