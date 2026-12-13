import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { getKanaConfigPaths, isKanaTuiThemeName } from "@/kana";
import { formatError } from "@/utils";
import { BUILT_IN_TUI_THEMES, getBuiltInTuiTheme } from "./builtins";
import { parseUserTuiTheme } from "./parser";
import type { ResolvedTuiTheme, TuiThemeOption } from "./types";

export function loadTuiTheme(name: string, env: NodeJS.ProcessEnv = process.env): ResolvedTuiTheme {
  if (!isKanaTuiThemeName(name)) {
    throw new Error(`Invalid TUI theme name: ${name}.`);
  }

  const builtIn = getBuiltInTuiTheme(name);
  if (builtIn) {
    return builtIn;
  }

  const themePath = path.join(getKanaConfigPaths(env).themesDirectory, `${name}.json`);
  let content: string;
  try {
    content = readFileSync(themePath, "utf8");
  } catch (error) {
    throw new Error(`Failed to read TUI theme ${name} from ${themePath}.`, { cause: error });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch (error) {
    throw new Error(`Failed to parse TUI theme ${name} from ${themePath}.`, { cause: error });
  }

  try {
    return {
      ...parseUserTuiTheme(name, parsed),
      source: "user",
    };
  } catch (error) {
    throw new Error(`Invalid TUI theme ${name} at ${themePath}: ${formatError(error)}`, {
      cause: error,
    });
  }
}

export function listAvailableTuiThemes(
  env: NodeJS.ProcessEnv = process.env,
): readonly TuiThemeOption[] {
  const builtIns: TuiThemeOption[] = BUILT_IN_TUI_THEMES.map((theme) => ({
    name: theme.name,
    source: "built-in",
  }));
  const { themesDirectory } = getKanaConfigPaths(env);
  if (!existsSync(themesDirectory)) {
    return builtIns;
  }

  let entries: string[];
  try {
    entries = readdirSync(themesDirectory);
  } catch {
    return builtIns;
  }

  const userThemes = entries
    .filter((entry) => entry.endsWith(".json"))
    .map((entry) => entry.slice(0, -".json".length))
    .filter((name) => isKanaTuiThemeName(name) && getBuiltInTuiTheme(name) === undefined)
    .sort((left, right) => left.localeCompare(right))
    .map((name): TuiThemeOption => ({ name, source: "user" }));

  return [...builtIns, ...userThemes];
}
