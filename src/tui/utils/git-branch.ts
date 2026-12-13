import fs from "node:fs";
import path from "node:path";

/** Reads the current git branch (or short detached HEAD SHA) without spawning git. */
export function readGitBranch(cwd = process.cwd()): string | undefined {
  try {
    const headPath = findGitHeadPath(path.resolve(cwd));
    if (!headPath) {
      return undefined;
    }
    const head = fs.readFileSync(headPath, "utf8").split(/\r?\n/, 1)[0]?.trim();
    if (!head) {
      return undefined;
    }
    if (head.startsWith("ref:")) {
      const ref = head.slice(4).trim();
      if (ref.startsWith("refs/heads/")) {
        return ref.slice("refs/heads/".length) || undefined;
      }
      return ref.replace(/^refs\//, "") || undefined;
    }
    if (/^[0-9a-f]{7,40}$/i.test(head)) {
      return head.slice(0, 7);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function findGitHeadPath(startDir: string): string | undefined {
  let current = startDir;

  while (true) {
    const gitEntry = path.join(current, ".git");
    if (fs.existsSync(gitEntry)) {
      const stat = fs.statSync(gitEntry);
      if (stat.isDirectory()) {
        return path.join(gitEntry, "HEAD");
      }
      if (stat.isFile()) {
        const content = fs.readFileSync(gitEntry, "utf8");
        const match = /^gitdir:\s*(.+)$/m.exec(content);
        if (match?.[1]) {
          return path.resolve(current, match[1].trim(), "HEAD");
        }
      }
      return undefined;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}
