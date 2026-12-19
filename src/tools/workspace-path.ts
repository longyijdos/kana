import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { errorCode, expandHomePath } from "@/utils";

export type WorkspaceEntryType = "file" | "directory" | "symlink" | "other";

export type WorkspacePath = {
  absolutePath: string;
  relativePath: string;
};

export type ExistingWorkspacePath = WorkspacePath & {
  type: "file" | "directory";
};

export type ResolveNewWorkspaceFileOptions = {
  overwrite?: boolean;
};

export async function resolveExistingWorkspaceFile(
  root: string,
  inputPath: string,
): Promise<WorkspacePath> {
  if (!isValidInputPath(inputPath)) {
    throw new Error("Invalid file path.");
  }

  const rootPath = await realpath(root);
  const requestedPath = resolveInputPath(rootPath, inputPath);
  const absolutePath = await realpath(requestedPath);
  const fileStat = await stat(absolutePath);

  if (!fileStat.isFile()) {
    throw new Error(`Path is not a file: ${inputPath}`);
  }

  return workspacePath(rootPath, absolutePath);
}

export async function resolveExistingWorkspacePath(
  root: string,
  inputPath: string,
): Promise<ExistingWorkspacePath> {
  if (!isValidInputPath(inputPath)) {
    throw new Error("Invalid path.");
  }

  const rootPath = await realpath(root);
  const requestedPath = resolveInputPath(rootPath, inputPath);
  const absolutePath = await realpath(requestedPath);
  const pathStat = await stat(absolutePath);

  if (pathStat.isFile()) {
    return {
      ...workspacePath(rootPath, absolutePath),
      type: "file",
    };
  }

  if (pathStat.isDirectory()) {
    return {
      ...workspacePath(rootPath, absolutePath),
      type: "directory",
    };
  }

  throw new Error(`Path is not a file or directory: ${inputPath}`);
}

export async function resolveExistingWorkspaceDirectory(
  root: string,
  inputPath: string,
): Promise<WorkspacePath> {
  if (!isValidInputPath(inputPath)) {
    throw new Error("Invalid directory path.");
  }

  const rootPath = await realpath(root);
  const requestedPath = resolveInputPath(rootPath, inputPath);
  const absolutePath = await realpath(requestedPath);
  const pathStat = await stat(absolutePath);

  if (!pathStat.isDirectory()) {
    throw new Error(`Path is not a directory: ${inputPath}`);
  }

  return workspacePath(rootPath, absolutePath);
}

export async function resolveNewWorkspaceFile(
  root: string,
  inputPath: string,
  options: ResolveNewWorkspaceFileOptions = {},
): Promise<WorkspacePath> {
  if (!isValidInputPath(inputPath)) {
    throw new Error("Invalid file path.");
  }

  const rootPath = await realpath(root);
  const absolutePath = resolveInputPath(rootPath, inputPath);

  if (!options.overwrite && (await pathExists(absolutePath))) {
    throw new Error(`Path already exists: ${inputPath}`);
  }

  const existingPath = options.overwrite
    ? await resolveExistingFileForOverwrite(rootPath, absolutePath, inputPath)
    : undefined;

  if (existingPath) {
    return existingPath;
  }

  return {
    absolutePath,
    relativePath: relativeWorkspacePath(rootPath, await canonicalizeNewPath(absolutePath)),
  };
}

async function resolveExistingFileForOverwrite(
  rootPath: string,
  absolutePath: string,
  inputPath: string,
): Promise<WorkspacePath | undefined> {
  try {
    await lstat(absolutePath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return undefined;
    }

    throw error;
  }

  try {
    const realPath = await realpath(absolutePath);
    const fileStat = await stat(realPath);

    if (!fileStat.isFile()) {
      throw new Error(`Path is not a file: ${inputPath}`);
    }

    return workspacePath(rootPath, realPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new Error(`Path is not a file: ${inputPath}`);
    }

    throw error;
  }
}

export async function resolveWorkspaceDirectory(
  root: string,
  inputPath: string,
): Promise<WorkspacePath> {
  if (!isValidInputPath(inputPath)) {
    throw new Error("Invalid working directory.");
  }

  const rootPath = await realpath(root);
  const requestedPath = resolveInputPath(rootPath, inputPath);
  const realPath = await realpath(requestedPath);
  const directoryStat = await stat(realPath);

  if (!directoryStat.isDirectory()) {
    throw new Error(`Path is not a directory: ${inputPath}`);
  }

  return workspacePath(rootPath, realPath);
}

export function readRelativeGlobPattern(pattern: string, errorMessage: string): string {
  const normalized = pattern.trim();

  if (
    !normalized ||
    normalized.includes("\0") ||
    path.isAbsolute(normalized) ||
    path.win32.isAbsolute(normalized) ||
    normalized.split(/[\\/]+/).some((segment) => segment === "..")
  ) {
    throw new Error(errorMessage);
  }

  return normalized;
}

export function readEntryType(stats: Awaited<ReturnType<typeof lstat>>): WorkspaceEntryType {
  if (stats.isSymbolicLink()) {
    return "symlink";
  }
  if (stats.isDirectory()) {
    return "directory";
  }
  if (stats.isFile()) {
    return "file";
  }
  return "other";
}

function isValidInputPath(inputPath: string): boolean {
  return Boolean(inputPath) && !inputPath.includes("\0");
}

function resolveInputPath(rootPath: string, inputPath: string): string {
  const expandedPath = expandHomePath(inputPath);

  return path.isAbsolute(expandedPath)
    ? path.resolve(expandedPath)
    : path.resolve(rootPath, expandedPath);
}

async function canonicalizeNewPath(absolutePath: string): Promise<string> {
  const parentPath = await findExistingParent(path.dirname(absolutePath));
  const parentRealPath = await realpath(parentPath);
  const relativePath = path.relative(parentPath, absolutePath);

  return path.join(parentRealPath, relativePath);
}

async function findExistingParent(startPath: string): Promise<string> {
  let currentPath = startPath;

  for (;;) {
    if (await pathExists(currentPath)) {
      return currentPath;
    }

    const parentPath = path.dirname(currentPath);

    if (parentPath === currentPath) {
      throw new Error(`No existing parent directory found for: ${startPath}`);
    }

    currentPath = parentPath;
  }
}

async function pathExists(inputPath: string): Promise<boolean> {
  try {
    await lstat(inputPath);

    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code !== undefined) {
      return code !== "ENOENT";
    }

    throw error;
  }
}

function workspacePath(rootPath: string, absolutePath: string): WorkspacePath {
  return {
    absolutePath,
    relativePath: relativeWorkspacePath(rootPath, absolutePath),
  };
}

function relativeWorkspacePath(rootPath: string, absolutePath: string): string {
  return path.relative(rootPath, absolutePath) || ".";
}

export function joinWorkspacePath(basePath: string, childPath: string): string {
  return basePath === "." ? childPath : path.join(basePath, childPath);
}
