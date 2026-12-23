import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Message, ToolResultArtifact } from "@/core";
import { getKanaConfigPaths } from "@/kana";
import {
  auditKanaSessionArtifacts,
  cleanupOrphanedKanaSessionArtifacts,
  collectKanaSessionArtifactReferences,
  createPersistentKanaArtifactStore,
  deleteUnreferencedKanaArtifacts,
  getKanaWorkspaceArtifactBlobDirectory,
} from "../../../src/kana/artifacts";
import { encodeKanaWorkspacePath } from "../../../src/kana/path";
import { messageIdentityForTest } from "../../helpers/messages";

const tempDirectories: string[] = [];

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("Kana workspace artifact pool lifecycle", () => {
  test("audits workspace blob references and detects missing or invalid files", async () => {
    const { cwd, env } = createFixture();
    const store = createPersistentKanaArtifactStore({ cwd, env });
    const artifact = await store.saveText("shared workspace payload", "shell");
    const messages = [createArtifactMessage(artifact)];

    expect(path.dirname(artifact.locator)).toBe(getKanaWorkspaceArtifactBlobDirectory(cwd, env));
    expect(auditKanaSessionArtifacts({ messages, cwd, env })).toEqual({
      artifactCount: 1,
      missingCount: 0,
      invalidCount: 0,
    });

    // Wrong directory locator is rejected.
    expect(
      auditKanaSessionArtifacts({
        messages: [createArtifactMessage({ ...artifact, locator: path.join(cwd, "outside.txt") })],
        cwd,
        env,
      }),
    ).toEqual({ artifactCount: 1, missingCount: 0, invalidCount: 1 });

    // Missing file is counted as missing.
    rmSync(artifact.locator);
    expect(auditKanaSessionArtifacts({ messages, cwd, env })).toEqual({
      artifactCount: 1,
      missingCount: 1,
      invalidCount: 0,
    });
  });

  test("shares blobs across forked sessions and deletes them only when all references are gone", async () => {
    const { cwd, env } = createFixture();
    const store = createPersistentKanaArtifactStore({ cwd, env });
    const shared = await store.saveText("shared between parent and fork", "shell");
    const parentOnly = await store.saveText("only in parent", "shell");
    const childOnly = await store.saveText("only in parent subagent", "shell");
    const sessionDirectory = path.join(
      getKanaConfigPaths(env).sessionsPath,
      encodeKanaWorkspacePath(cwd),
    );
    const childJournalDir = path.join(sessionDirectory, ".subagents", "parent-session");
    mkdirSync(childJournalDir, { recursive: true });
    const parentJournal = path.join(sessionDirectory, "2026-01-01_parent-session.jsonl");
    const forkJournal = path.join(sessionDirectory, "2026-01-02_fork-session.jsonl");
    const childJournal = path.join(childJournalDir, "2026-01-01_child-1.jsonl");
    writeFileSync(
      parentJournal,
      `${JSON.stringify({ shared: shared.locator, parentOnly: parentOnly.locator })}\n`,
    );
    writeFileSync(forkJournal, `${JSON.stringify({ shared: shared.locator })}\n`);
    writeFileSync(childJournal, `${JSON.stringify({ childOnly: childOnly.locator })}\n`);

    // Delete parent session + its subagent journals while fork still exists.
    const collected = collectKanaSessionArtifactReferences({
      sessionId: "parent-session",
      cwd,
      env,
    });
    expect(collected.failures).toEqual([]);
    expect(new Set(collected.candidates)).toEqual(
      new Set([shared.locator, parentOnly.locator, childOnly.locator]),
    );
    rmSync(parentJournal);
    rmSync(childJournalDir, { recursive: true, force: true });

    const firstCleanup = deleteUnreferencedKanaArtifacts({
      candidates: collected.candidates,
      cwd,
      env,
    });
    expect(firstCleanup).toEqual({ removedFileCount: 2, failures: [] });
    expect(existsSync(parentOnly.locator)).toBe(false);
    expect(existsSync(childOnly.locator)).toBe(false);
    expect(readFileSync(shared.locator, "utf8")).toBe("shared between parent and fork");

    // In-memory retainedLocators protects an un-journaled fork too.
    const forkCollected = collectKanaSessionArtifactReferences({
      sessionId: "fork-session",
      cwd,
      env,
    });
    rmSync(forkJournal);
    const protectedCleanup = deleteUnreferencedKanaArtifacts({
      candidates: forkCollected.candidates,
      retainedLocators: new Set([shared.locator]),
      cwd,
      env,
    });
    expect(protectedCleanup).toEqual({ removedFileCount: 0, failures: [] });
    expect(existsSync(shared.locator)).toBe(true);

    // Once no journal and no live session retains it, the shared blob is deleted.
    const finalCleanup = deleteUnreferencedKanaArtifacts({
      candidates: forkCollected.candidates,
      cwd,
      env,
    });
    expect(finalCleanup).toEqual({ removedFileCount: 1, failures: [] });
    expect(existsSync(shared.locator)).toBe(false);
  });

  test("sweeps only aged unreferenced blobs on startup while preserving main, subagent, and recent blobs", async () => {
    const { cwd, env } = createFixture();
    const store = createPersistentKanaArtifactStore({ cwd, env });
    const mainReferenced = await store.saveText("referenced by main", "shell");
    const subagentReferenced = await store.saveText("referenced by subagent", "shell");
    const recentUnreferenced = await store.saveText("recent unreferenced", "shell");
    const agedUnreferenced = await store.saveText("aged unreferenced", "shell");
    const agedInMemory = await store.saveText("aged in-memory fork", "shell");

    const sessionDirectory = path.join(
      getKanaConfigPaths(env).sessionsPath,
      encodeKanaWorkspacePath(cwd),
    );
    const childJournalDir = path.join(sessionDirectory, ".subagents", "parent-session");
    mkdirSync(childJournalDir, { recursive: true });
    writeFileSync(
      path.join(sessionDirectory, "2026-01-01_parent-session.jsonl"),
      `${JSON.stringify({ locator: mainReferenced.locator })}\n`,
    );
    writeFileSync(
      path.join(childJournalDir, "2026-01-01_child-1.jsonl"),
      `${JSON.stringify({ locator: subagentReferenced.locator })}\n`,
    );

    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    for (const artifact of [mainReferenced, subagentReferenced, agedUnreferenced, agedInMemory]) {
      utimesSync(artifact.locator, old, old);
    }

    const result = cleanupOrphanedKanaSessionArtifacts({
      cwd,
      env,
      retainedLocators: new Set([agedInMemory.locator]),
    });

    expect(result).toEqual({ removedFileCount: 1, failures: [] });
    expect(existsSync(mainReferenced.locator)).toBe(true);
    expect(existsSync(subagentReferenced.locator)).toBe(true);
    expect(existsSync(recentUnreferenced.locator)).toBe(true);
    expect(existsSync(agedInMemory.locator)).toBe(true);
    expect(existsSync(agedUnreferenced.locator)).toBe(false);
  });

  test("does not follow symlinked blob or subagent journal directories and aborts sweep on mark failure", async () => {
    const { cwd, env } = createFixture();
    const workspaceArtifactDir = path.dirname(getKanaWorkspaceArtifactBlobDirectory(cwd, env));
    const outside = path.join(env.KANA_HOME ?? "", "outside");
    mkdirSync(workspaceArtifactDir, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const outsideFile = path.join(outside, "keep.txt");
    writeFileSync(outsideFile, "do not remove");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    utimesSync(outsideFile, old, old);
    symlinkSync(outside, path.join(workspaceArtifactDir, "blobs"));

    const symlinkBlobCleanup = cleanupOrphanedKanaSessionArtifacts({ cwd, env });
    expect(symlinkBlobCleanup.removedFileCount).toBe(0);
    expect(symlinkBlobCleanup.failures).toHaveLength(1);
    expect(readFileSync(outsideFile, "utf8")).toBe("do not remove");

    // Now test mark-phase safety: a symlinked .subagents journal root aborts sweep.
    rmSync(path.join(workspaceArtifactDir, "blobs"));
    const store = createPersistentKanaArtifactStore({ cwd, env });
    const liveBlob = await store.saveText("live blob", "shell");
    utimesSync(liveBlob.locator, old, old);
    const sessionDirectory = path.join(
      getKanaConfigPaths(env).sessionsPath,
      encodeKanaWorkspacePath(cwd),
    );
    mkdirSync(sessionDirectory, { recursive: true });
    symlinkSync(outside, path.join(sessionDirectory, ".subagents"));

    const abortedSweep = cleanupOrphanedKanaSessionArtifacts({ cwd, env });
    expect(abortedSweep.removedFileCount).toBe(0);
    expect(abortedSweep.failures).toHaveLength(1);
    expect(existsSync(liveBlob.locator)).toBe(true);
  });
});

function createFixture(): { cwd: string; env: NodeJS.ProcessEnv } {
  const kanaHome = mkdtempSync(path.join(tmpdir(), "kana-artifact-lifecycle-"));
  tempDirectories.push(kanaHome);
  return {
    cwd: path.join(kanaHome, "workspace"),
    env: { KANA_HOME: kanaHome },
  };
}

function createArtifactMessage(artifact: ToolResultArtifact): Message {
  return {
    ...messageIdentityForTest("tool"),
    role: "tool",
    toolCallId: "call-1",
    toolName: "shell",
    content: `Preview\nFull output locator: ${artifact.locator}`,
    artifact: structuredClone(artifact),
    isError: false,
  };
}
