import type { UserImage } from "@/core";

export type PromptCommandName =
  | "quit"
  | "help"
  | "btw"
  | "clear"
  | "new"
  | "fork"
  | "resume"
  | "skills"
  | "mcp"
  | "schedule"
  | "jobs"
  | "agents"
  | "goal"
  | "todo"
  | "task"
  | "tools"
  | "image"
  | "approval"
  | "model"
  | "theme"
  | "memory"
  | "compact"
  | "usage";

type PromptCommandAvailability = "always" | "idle";

export type PromptCommand = {
  name: PromptCommandName;
  availability: PromptCommandAvailability;
  argumentSyntax?: string;
  description: string;
};

export type PromptShortcut = {
  input: string;
  description: string;
};

export type PromptSubmit =
  | {
      type: "message";
      content: string;
      images?: UserImage[];
      raw?: string;
    }
  | {
      type: "shell";
      command: string;
      raw: string;
    }
  | {
      type: "command";
      name: PromptCommandName;
      arguments: string;
      raw: string;
    };

export type CommandState = {
  isCommandMode: boolean;
  showPalette: boolean;
  query: string;
  suggestions: PromptCommand[];
};

export const PROMPT_COMMANDS: PromptCommand[] = [
  {
    name: "quit",
    availability: "always",
    description: "Exit Kana.",
  },
  {
    name: "help",
    availability: "always",
    description: "Show commands and shortcuts.",
  },
  {
    name: "btw",
    availability: "always",
    argumentSyntax: "[question]",
    description: "Ask a temporary side question or reopen its answer.",
  },
  {
    name: "clear",
    availability: "idle",
    description: "Clear the transcript.",
  },
  {
    name: "new",
    availability: "idle",
    description: "Start a new session.",
  },
  {
    name: "fork",
    availability: "idle",
    argumentSyntax: "<prompt>",
    description: "Fork the current session and send a prompt.",
  },
  {
    name: "resume",
    availability: "idle",
    argumentSyntax: "[id]",
    description: "Resume or delete a saved session.",
  },
  {
    name: "skills",
    availability: "idle",
    description: "Manage automatic Skill use.",
  },
  {
    name: "mcp",
    availability: "idle",
    description: "Manage active MCP servers.",
  },
  {
    name: "schedule",
    availability: "always",
    description: "Manage scheduled messages for this session.",
  },
  {
    name: "jobs",
    availability: "always",
    description: "Manage Background Jobs for this session.",
  },
  {
    name: "agents",
    availability: "always",
    description: "View subagent profiles and manage runs for this session.",
  },
  {
    name: "goal",
    availability: "idle",
    argumentSyntax: "<objective>",
    description: "Run one bounded goal through sequential Agent rounds.",
  },
  {
    name: "todo",
    availability: "always",
    description: "Show the current session todo list.",
  },
  {
    name: "task",
    availability: "always",
    description: "Review and complete tasks delegated to you.",
  },
  {
    name: "tools",
    availability: "always",
    description: "Browse tool calls in this session.",
  },
  {
    name: "image",
    availability: "always",
    argumentSyntax: "<path>",
    description: "Attach a local image file to the editor.",
  },
  {
    name: "approval",
    availability: "idle",
    description: "Set tool approval mode for this session.",
  },
  {
    name: "model",
    availability: "idle",
    description: "Switch provider, model, and reasoning effort.",
  },
  {
    name: "theme",
    availability: "always",
    description: "Choose a TUI theme.",
  },
  {
    name: "memory",
    availability: "idle",
    description: "View or compact saved memory.",
  },
  {
    name: "compact",
    availability: "idle",
    description: "Compact the current conversation context.",
  },
  {
    name: "usage",
    availability: "always",
    description: "Show session, project, or global API usage.",
  },
];

export const PROMPT_HELP_TITLE = "Help";
export const PROMPT_COMMANDS_TITLE = "Slash commands";
export const PROMPT_SKILLS_TITLE = "Skills";
export const PROMPT_TEMPLATES_TITLE = "Prompt templates";
export const PROMPT_SHORTCUTS_TITLE = "Input and shortcuts";
export const PROMPT_SKILL_SHORTCUT: PromptShortcut = {
  input: "@<name> <request>",
  description: "Use a Skill explicitly for one request.",
};
export const PROMPT_TEMPLATE_SHORTCUT: PromptShortcut = {
  input: ":<name> [name=value ...]",
  description: "Expand a reusable prompt template.",
};
export const PROMPT_SHORTCUTS: PromptShortcut[] = [
  {
    input: "Enter",
    description: "Submit input; queue for next turn in an Agent run.",
  },
  {
    input: "Tab",
    description: "Complete suggestions; queue for next run in an Agent run.",
  },
  {
    input: "Shift+Enter",
    description: "Insert a newline in supported terminals.",
  },
  {
    input: "Shift+Tab",
    description: "Allow this tool and skip further tool approvals this session.",
  },
  {
    input: "←/→ · Ctrl+B/F",
    description: "Move left or right by one character.",
  },
  {
    input: "Home/End · Ctrl+A/E",
    description: "Move to the start or end of the current logical line.",
  },
  {
    input: "Alt+B/F · Alt/Ctrl+←/→",
    description: "Move backward or forward by one word; Alt is Option on macOS.",
  },
  {
    input: "↑/↓ · Ctrl+P/N",
    description: "Move vertically or browse input history.",
  },
  {
    input: "Backspace/Delete · Ctrl+H/D",
    description: "Delete the previous or next character.",
  },
  {
    input: "Alt/Ctrl+Backspace",
    description: "Kill the previous word.",
  },
  {
    input: "Alt+D · Alt/Ctrl+Delete",
    description: "Kill the next word.",
  },
  {
    input: "Ctrl+W",
    description: "Kill the preceding whitespace-delimited word.",
  },
  {
    input: "Ctrl+U/K · Ctrl+Y",
    description: "Kill to a line boundary, or yank the latest killed text.",
  },
  {
    input: "Ctrl+V",
    description: "Paste an image from the clipboard.",
  },
  {
    input: "Esc",
    description: "Close an open viewer, or abort active work.",
  },
  {
    input: "Ctrl+C",
    description: "Abort active work; clear a draft before exiting while idle.",
  },
  {
    input: "Ctrl+O",
    description: "Open the newest tool detail inspector.",
  },
  {
    input: "[ / ]",
    description: "Move to the previous or next tool call.",
  },
  {
    input: "!<command>",
    description: "Run a local shell command.",
  },
];

const PROMPT_COMMAND_SYNTAX_WIDTH = Math.max(
  ...PROMPT_COMMANDS.map((command) => formatPromptCommandSyntax(command).length),
);
const PROMPT_SHORTCUT_INPUT_WIDTH = Math.max(
  PROMPT_SKILL_SHORTCUT.input.length,
  PROMPT_TEMPLATE_SHORTCUT.input.length,
  ...PROMPT_SHORTCUTS.map((shortcut) => shortcut.input.length),
);

function formatPromptCommandSyntax(command: PromptCommand): string {
  return `/${command.name}${command.argumentSyntax ? ` ${command.argumentSyntax}` : ""}`;
}

export function formatPromptCommandHelpLine(command: PromptCommand): string {
  return `${formatPromptCommandSyntax(command).padEnd(PROMPT_COMMAND_SYNTAX_WIDTH)} ${command.description}`;
}

export function formatPromptCommandUsage(name: PromptCommandName): string {
  const command = PROMPT_COMMANDS.find((candidate) => candidate.name === name);

  if (!command) {
    throw new Error(`Unknown prompt command: ${name}`);
  }

  return `Usage: ${formatPromptCommandSyntax(command)}`;
}

export function formatPromptShortcutHelpLine(shortcut: PromptShortcut): string {
  return `${shortcut.input.padEnd(PROMPT_SHORTCUT_INPUT_WIDTH)} ${shortcut.description}`;
}

export function getCommandState(value: string): CommandState {
  if (!value.startsWith("/")) {
    return {
      isCommandMode: false,
      showPalette: false,
      query: "",
      suggestions: [],
    };
  }

  const commandTokenEnd = findCommandTokenEnd(value);
  const query = value.slice(1, commandTokenEnd);

  return {
    isCommandMode: true,
    showPalette: commandTokenEnd === value.length,
    query,
    suggestions: PROMPT_COMMANDS.filter((command) => command.name.startsWith(query)),
  };
}

export function completeCommand(command: PromptCommand): string {
  return `/${command.name} `;
}

export function createRandomPromptPlaceholder(random = Math.random, previous?: string): string {
  const placeholders = [
    ...PROMPT_COMMANDS.map(
      (command) => `Try ${formatPromptCommandSyntax(command)} — ${command.description}`,
    ),
    `Try ${PROMPT_SKILL_SHORTCUT.input} — ${PROMPT_SKILL_SHORTCUT.description}`,
    `Try ${PROMPT_TEMPLATE_SHORTCUT.input} — ${PROMPT_TEMPLATE_SHORTCUT.description}`,
    ...PROMPT_SHORTCUTS.map((shortcut) => `Try ${shortcut.input} — ${shortcut.description}`),
  ];
  const candidates =
    placeholders.length > 1
      ? placeholders.filter((placeholder) => placeholder !== previous)
      : placeholders;

  return candidates[Math.floor(random() * candidates.length)] ?? placeholders[0] ?? "";
}

export function createCommandSubmit(
  value: string,
  selectedCommand: PromptCommand | undefined,
): PromptSubmit | undefined {
  if (value.startsWith("!")) {
    const command = value.slice(1).trim();

    return command
      ? {
          type: "shell",
          command,
          raw: value,
        }
      : {
          type: "message",
          content: value,
        };
  }

  const state = getCommandState(value);

  if (!state.isCommandMode) {
    return {
      type: "message",
      content: value,
    };
  }

  const command =
    PROMPT_COMMANDS.find((candidate) => candidate.name === state.query) ??
    (state.suggestions.length > 0 ? selectedCommand : undefined);

  if (!command) {
    return {
      type: "message",
      content: value,
    };
  }

  return {
    type: "command",
    name: command.name,
    arguments: getCommandArguments(value),
    raw: value,
  };
}

function findCommandTokenEnd(value: string): number {
  const match = /^\/\S*/.exec(value);

  return match ? match[0].length : value.length;
}

function getCommandArguments(value: string): string {
  return value.slice(findCommandTokenEnd(value)).trim();
}
