import {
  formatPromptCommandUsage,
  PROMPT_COMMANDS,
  type PromptSubmit,
} from "../components/editor/commands";

export type SlashCommand = Extract<PromptSubmit, { type: "command" }>;

export type SlashCommandControllerOptions = {
  isRunning: () => boolean;
  stop: () => void;
  submitRaw: (raw: string) => void;
  showError: (error: Error) => void;
  showHelp: () => void;
  openBtw: (question: string) => void;
  clear: () => void;
  startNewSession: () => void;
  forkSession: (prompt: string) => void;
  resumeSession: (sessionId: string) => void;
  openResumePicker: () => void;
  openSkillManager: () => void;
  openMcpServerManager: () => void;
  reloadMcpServers: () => void;
  openScheduledMessageManager: () => void;
  openBackgroundJobManager?: () => void;
  openSubagentManager?: () => void;
  startGoal?: (objective: string) => void;
  openTodo?: () => void;
  openToolHistory: () => void;
  attachImageFile: (path: string) => void;
  openApproval: () => void;
  openModel: () => boolean;
  openTheme?: () => boolean;
  openMemory: () => void;
  compactContext: () => void;
  openUsage: () => void;
};

type NoArgHandler = (options: SlashCommandControllerOptions) => void;

const RAW_FALLBACK_HANDLERS: Partial<Record<SlashCommand["name"], NoArgHandler>> = {
  quit: (options) => options.stop(),
  clear: (options) => options.clear(),
  new: (options) => options.startNewSession(),
};

const NO_ARG_HANDLERS: Partial<Record<SlashCommand["name"], NoArgHandler>> = {
  help: (options) => options.showHelp(),
  skills: (options) => options.openSkillManager(),
  schedule: (options) => options.openScheduledMessageManager(),
  jobs: (options) =>
    runOptional(options, options.openBackgroundJobManager, "Background Job management"),
  agents: (options) => runOptional(options, options.openSubagentManager, "Subagent management"),
  todo: (options) => runOptional(options, options.openTodo, "Todo viewer"),
  tools: (options) => options.openToolHistory(),
  approval: (options) => options.openApproval(),
  model: (options) => {
    if (!options.openModel()) options.showError(new Error("Model management is unavailable."));
  },
  theme: (options) => {
    if (!options.openTheme?.()) options.showError(new Error("Theme selection is unavailable."));
  },
  memory: (options) => options.openMemory(),
  compact: (options) => options.compactContext(),
  usage: (options) => options.openUsage(),
};

export class SlashCommandController {
  constructor(private readonly options: SlashCommandControllerOptions) {}

  handle(command: SlashCommand): void {
    const definition = PROMPT_COMMANDS.find((candidate) => candidate.name === command.name);
    if (this.options.isRunning() && definition?.availability === "idle") {
      this.options.showError(new Error(`/${command.name} is unavailable while Agent is running.`));
      return;
    }

    const rawFallback = RAW_FALLBACK_HANDLERS[command.name];
    if (rawFallback) {
      if (command.arguments) {
        this.options.submitRaw(command.raw);
      } else {
        rawFallback(this.options);
      }
      return;
    }

    const noArg = NO_ARG_HANDLERS[command.name];
    if (noArg) {
      if (command.arguments.trim()) {
        this.showUsage(command);
      } else {
        noArg(this.options);
      }
      return;
    }

    switch (command.name) {
      case "btw":
        this.options.openBtw(command.arguments);
        break;
      case "resume":
        if (command.arguments) {
          this.options.resumeSession(command.arguments);
        } else {
          this.options.openResumePicker();
        }
        break;
      case "mcp":
        if (!command.arguments) {
          this.options.openMcpServerManager();
        } else if (command.arguments === "reload") {
          this.options.reloadMcpServers();
        } else {
          this.showUsage(command);
        }
        break;
      case "fork":
        this.runWithRequiredArgument(command, (value) => this.options.forkSession(value));
        break;
      case "image":
        this.runWithRequiredArgument(command, (value) => this.options.attachImageFile(value));
        break;
      case "goal":
        this.runWithRequiredArgument(command, (value) => {
          if (!this.options.startGoal) {
            this.options.showError(new Error("Goal continuation is unavailable."));
          } else {
            this.options.startGoal(value);
          }
        });
        break;
    }
  }

  private runWithRequiredArgument(command: SlashCommand, action: (value: string) => void): void {
    if (!command.arguments) {
      this.showUsage(command);
      return;
    }
    action(command.arguments);
  }

  private showUsage(command: SlashCommand): void {
    this.options.showError(new Error(formatPromptCommandUsage(command.name)));
  }
}

function runOptional(
  options: SlashCommandControllerOptions,
  action: (() => void) | undefined,
  feature: string,
): void {
  if (action) {
    action();
  } else {
    options.showError(new Error(`${feature} is unavailable.`));
  }
}
