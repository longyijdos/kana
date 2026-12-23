<p align="center">
  <img src="assets/kana-logo.svg" width="156" alt="Kana logo">
</p>

<h1 align="center">Kana</h1>

<p align="center">
  <strong>A single-binary, terminal-native AI coding agent.</strong><br>
  Interactive TUI, headless CLI (<code>kana exec</code>), and experimental HTTP server (<code>kana serve</code>) — zero telemetry, local-first state, and open provider and tool integrations.
</p>

<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/longyijdos/kana/releases/latest"><img src="https://img.shields.io/github/v/release/longyijdos/kana" alt="Latest release"></a>
  <a href="https://github.com/longyijdos/kana/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/longyijdos/kana" alt="MIT license"></a>
</p>

Kana is an open-source AI agent distributed as a standalone binary for macOS and Linux (arm64 / x64), with no Node.js or Python runtime required. It shares one conversation and tool runtime across an interactive terminal UI, a headless CLI for scripts and CI, and a local HTTP/SSE server for remote frontends.

Kana sends no telemetry. During normal execution, network traffic goes only to your configured model providers and MCP servers; explicit commands such as `kana update`, `kana auth`, and `kana skills` access only their corresponding services. Configuration, sessions, memory, artifacts, and logs stay on your machine under `~/.kana/` (or `KANA_HOME`).

## Overview

- **Interactive TUI**: Main-screen terminal interface with streamed Markdown, Mermaid diagram and LaTeX math rendering, compact tool grouping, full diff and call inspection (`Ctrl+O` / `/tools`), input queueing, Readline editing, image attachments, and built-in or custom themes.
- **Open model & provider support**: Built-in DeepSeek (`deepseek-flash` default) and OpenAI Codex (Sign in with ChatGPT OAuth), plus multiple named OpenAI-compatible Custom providers (`providers/*.toml`) supporting both Chat Completions and Responses APIs.
- **Sessions, branching, and side questions**: Persistent JSONL sessions with resume and recovery, conversation branching (`/fork`), ephemeral side questions (`/btw`) that reuse prompt cache without modifying main history, and `--clean` ephemeral runs.
- **Memory, templates, Skills, and MCP**: Workspace and global Markdown memory (`/memory`) with background consolidation, reusable `:prompt` templates (`~/.kana/prompts/`), project instructions (`AGENTS.md`), Skills (`@skill`), and stdio or HTTP/OAuth MCP servers.
- **Background work, scheduling, and Codemode**: Session-owned background shell jobs (`/jobs`), opt-in Markdown role-card Subagents (`~/.kana/agents/`, with multi-run continuation and `/agents`), one-shot or repeating in-process reminders (`/schedule`), durable todos (`/todo`), bounded multi-run Goals (`/goal`), and optional embedded QuickJS WASM tool orchestration (`run_code`).
- **Headless and remote frontends**: `kana exec` with human output or versioned JSONL streams (`--json`), `--goal`, and `--timeout`, plus experimental `kana serve` over Bearer-authenticated HTTP and SSE.

## Quick start

Install the prebuilt binary (macOS / Linux, arm64 / x64):

```bash
curl -fsSL https://raw.githubusercontent.com/longyijdos/kana/main/scripts/install.sh | bash
```

### 1. DeepSeek (Default)

Export your API key and launch Kana in any project directory:

```bash
export DEEPSEEK_API_KEY="sk-..."
cd your-project
kana
```

### 2. OpenAI Codex

Sign in through your browser with OAuth:

```bash
kana auth login openai-codex
```

Select a Codex model in `~/.kana/config.toml`, or switch inside the TUI with `/model`:

```toml
[agent.model]
provider = "openai-codex"
name = "gpt-6.2-sol"
```

### 3. Custom OpenAI-compatible endpoints

For local servers (Ollama, vLLM) or hosted gateways, add one or more `~/.kana/providers/<name>.toml` files (selected as `provider = "custom:<name>"`). Both Chat Completions and Responses protocols are supported; see [Custom OpenAI-compatible provider](docs/custom-provider.md).

## Usage

### 1. Interactive TUI

```bash
kana                          # Start a new session
kana "diagnose failing tests" # Launch with an initial prompt
kana resume                   # Resume or delete saved sessions
kana --clean                  # Run a temporary session without persisting state
```

Inside the editor:
- Type `/` for built-in commands (`/model`, `/btw`, `/fork`, `/memory`, `/tools`, `/todo`, `/jobs`, `/agents`, `/schedule`, `/goal`, `/theme`, `/usage`, `/compact`);
- Type `:` to expand reusable prompt templates from `~/.kana/prompts/`;
- Type `@` to invoke any discovered Skill explicitly;
- Type `!<command>` to run a local shell command inline outside the agent loop;
- Press `Ctrl+O` to inspect the latest tool call in full detail; active jobs and subagents appear in the `Background · N` strip below the status line.

See [TUI interaction](docs/tui.md) and [Terminal rendering](docs/terminal-rendering.md) for keybindings, queueing, and rendering behavior.

### 2. Memory, prompt templates, Subagents, and Codemode

- **Durable memory**: Kana stores workspace and global facts under `~/.kana/memory/` and consolidates daily entries in the background. Inspect or trigger compaction anytime with `/memory`. See [Sessions and memory](docs/sessions-and-memory.md).
- **Prompt templates**: Add Markdown files under `~/.kana/prompts/<name>.md` and expand them in the editor with `:<name>`. See [Configuration and installation](docs/configuration.md).
- **Subagents**: Subagents are opt-in. Define role cards under `~/.kana/agents/<role>.md` with scoped tools, optional model overrides, and budget limits. The main agent can spawn, wait on, continue, or cancel children asynchronously, and `/agents` inspects their progress. See [Subagents](docs/subagents.md).
- **Codemode (`run_code`)**: Opt in by setting `agent.codemode` to `"mixed"` or `"only"` in `config.toml` to let the agent compose tool calls inside an embedded QuickJS WASM runtime while preserving configured approvals and deadlines. See [Tools and execution](docs/tools.md).

### 3. Headless execution (`kana exec`)

`kana exec` runs the same agent runtime in scripts and automated workflows:

```bash
kana exec "fix failing tests and verify"
printf 'summarize this codebase' | kana exec
kana exec resume <session-id> "continue this task"
kana exec --goal "resolve issue #42 end-to-end"
kana exec --timeout 30m "refactor this module"
kana exec --json "profile bottlenecks"
```

Human mode writes the final answer to stdout and progress to stderr; `--json` emits versioned JSONL events (`schema_version: 2`). For CI issue-to-PR automation, see [Kana Agent reusable workflow](docs/kana-agent-workflow.md) and [Headless execution](docs/headless.md).

### 4. Skills and MCP

Install the default Skills repository or sync it to other agents:

```bash
kana skills install
kana skills sync codex                               # Sync to Codex
kana skills sync claude                              # Sync to Claude Code
kana skills sync --target-dir ~/.other-agent/skills  # Sync to a custom directory
```

Kana discovers project skills from `.kana/skills` and `.agents/skills`, reads instructions from `AGENTS.md`, and connects to stdio or remote HTTP/OAuth MCP servers. See [Configuration and installation](docs/configuration.md) and [MCP](docs/mcp.md).

### 5. Experimental HTTP server (`kana serve`)

`kana serve` exposes the conversation runtime over loopback HTTP and SSE with Bearer token authentication:

```bash
export KANA_SERVER_TOKEN="$(openssl rand -hex 32)"
kana serve --port 8318
```

Use it with remote companions such as [Kana Remote](https://github.com/longyijdos/kana-remote) for streaming replies, remote tool approvals, goals, schedules, and session management. See [Experimental HTTP server](docs/server.md).

## Updates and source build

### Self-update

Prebuilt release binaries can check for and apply updates directly:

```bash
kana update --check
kana update
```

### Build from source

Requires [Bun](https://bun.sh) and Git:

```bash
git clone https://github.com/longyijdos/kana.git
cd kana
bun install --frozen-lockfile
./scripts/install.sh
```

## Security and trust boundaries

- **Approvals are not a sandbox**: Built-in tools and `shell` execute directly on the host with your user privileges. File tools can read paths outside the workspace; do not skip approvals in untrusted repositories.
- **Pre-execution MCP trust**: Stdio MCP servers start as local subprocesses before individual tool approvals; configure only trusted server commands.
- **Local sensitive data**: Configuration, OAuth tokens, logs, artifacts, and sessions are stored under `~/.kana/` (or `KANA_HOME`) with mode `0600`. Sessions contain full tool inputs and outputs and should be treated as private data.

See [Configuration and installation](docs/configuration.md) for the complete local layout and security model.

## Documentation

See the [Documentation index](docs/README.md) for subsystem ownership and routing.

- **Architecture & Setup**: [Architecture](docs/architecture.md) · [Configuration and installation](docs/configuration.md) · [Release process](docs/releasing.md)
- **Core Runtime**: [Conversation runtime](docs/conversation-runtime.md) · [Agent runtime](docs/agent-runtime.md) · [Tools and execution](docs/tools.md) · [Sessions and memory](docs/sessions-and-memory.md)
- **Models & Extensions**: [Providers](docs/providers.md) · [DeepSeek](docs/deepseek-provider.md) · [OpenAI Codex](docs/openai-codex-provider.md) · [Custom provider](docs/custom-provider.md) · [OAuth](docs/oauth.md) · [MCP](docs/mcp.md) · [Skills & system prompt](docs/skills-and-prompt.md) · [Subagents](docs/subagents.md)
- **Frontends & Workflows**: [TUI interaction](docs/tui.md) · [Terminal rendering](docs/terminal-rendering.md) · [Headless execution](docs/headless.md) · [Experimental HTTP server](docs/server.md) · [Kana Agent workflow](docs/kana-agent-workflow.md) · [Terminal-Bench evaluation](docs/terminal-bench.md)

## Development

```bash
bun install --frozen-lockfile
bun run check
```

`bun run check` runs Biome linting/formatting, comment and architecture boundary checks, TypeScript type checking, Knip dead-code analysis, and the Bun test suite.

Kana is currently pre-`1.0`; see [Release process](docs/releasing.md) for versioning and release policies.
- **Human contributors**: see [CONTRIBUTING.md](CONTRIBUTING.md).
- **Coding agents**: see [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)
