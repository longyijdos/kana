## [0.17.1](https://github.com/longyijdos/kana/compare/v0.17.0...v0.17.1) (2026-12-24)

Kana v0.17.1 fixes two bugs affecting oversized tool-result artifacts and resumed/forked sessions with interrupted hosted web searches. No configuration changes or session migrations are required.

### Bug Fixes

- Avoid floating-point rounding overflow in bounded artifact preview budgeting (`1 - 0.7` adding 1 extra byte) so oversized tool outputs keep their saved session artifact and retrievable locator instead of rolling back to plain truncation (#211).
- Settle in-progress provider-hosted tools to `interrupted` on provider stream errors (preserving already completed items and leaving Session V8 history intact), distinguish interrupted hosted actions in single-row and collapsed TUI summaries, and replay historical hosted tool blocks statically without timers or `Esc to abort` hints to prevent per-second full-screen redraws after resume or fork (#212).

## [0.17.0](https://github.com/longyijdos/kana/compare/v0.16.0...v0.17.0) (2026-12-23)

Kana v0.17.0 redesigns the TUI around a semantic theme system and height-stable tool grouping, preserves provider prompt caching across compaction, `/btw`, tools, memory, and `/fork`, automatically moves timed-out foreground `shell` commands to background Jobs, and unifies session state persistence and recovery on Session V8. Session V8 is not backward-compatible, `delegate_user_task` and `/task` have been removed, and custom user themes use a new semantic color schema; read the upgrade notes before updating.

### Features

- Redesign the TUI with a unified visual language, five built-in semantic themes (`kana-dark`, `kana-light`, `kana-moss`, `tokyo-night`, `rose-pine`), and live `/theme` hot-switching with synchronized syntax highlighting. Contiguous tool calls and provider-hosted web searches render inside height-stable groups with clustered read-only exploration and web searches, deferred reveal for fast tools, compact done stats, a dedicated `$ <command>` block for local `!` shell runs, and an inline `Plan` checklist below the status line.
- Replace transient transcript status rows with a single whole-run `Working` indicator above the editor divider (settling in place to `Worked for …`), in-place `ActivityBlock` loading rows for MCP, compaction, and `/btw`, live provider retry countdowns across all four provider adapters, and a threshold-colored context meter with Git branch display in the status line.
- Preserve provider prompt-cache prefixes across the Agent lifecycle: keep `update_goal`, MCP gateway tools, and subagent control tools statically registered while moving dynamic Skills, MCP catalogs, and subagent profiles into `runtime_context`; freeze `<memory>` at the end of `system` until compaction commits; run compaction and `/btw` over the exact projected conversation prefix; pass sticky session IDs for subagents, memory consolidation, and custom Responses endpoints; and preserve root `cacheAffinityId` and workspace-shared artifact blobs across `/fork` without rewriting history.
- Automatically hand off timed-out foreground `shell` commands to session-owned background Jobs (returning captured output and `backgroundJobId`), and stop waiting on the process group after a top-level shell exits normally so explicitly backgrounded processes can outlive the call. Nested `run_code` calls, subagents, local `!` commands, and full Job capacity still terminate the process group on timeout.
- Unify session state persistence and resume/fork recovery on Session V8 with generic `{ type: "state", key, value }` entries for durable todos and ephemeral jobs, subagents, wakes, and goals, plus one-shot `runtime_notice` delivery for recovery and user-initiated cancellations (`/jobs`, `/agents`, user-rejected subagent tool approvals, `/schedule`, and Goals) without mutating JSONL on open or duplicating completion wakeups.
- Remove `delegate_user_task`, TUI `/task`, and the pre-execution hook `return` variant so tool approval hooks remain pure allow/cancel decisions.

### Bug Fixes

- Coordinate concurrent memory writes across multiple Kana processes with file locking, preserve detailed consolidation failure reasons, and follow main `/model` changes in automatic memory consolidation when `[memory.agent.model]` does not override them.
- Retry pre-output inactivity timeouts and transient SSE stream errors across both Responses and Chat Completions providers within the shared `max_retries` budget, while aborting immediately on user cancellation.
- Improve Responses and Chat Completions compatibility: preserve `web_search_call.id` during stateless Responses replay, skip empty assistant turns in Chat Completions replay, track sparse or interleaved streamed tool-call indexes accurately, and align DeepSeek and OpenAI Codex Responses requests.
- Isolate `approvals.json` and user prompt templates in `--clean` mode so temporary runs neither load saved shell trust rules nor write back to them.
- Render terminal provider errors directly in the transcript, omit the default approval-mode badge from the status line, and clarify fallback text when omitted tool output has no artifact.

### Upgrade Notes

- Session journals now use **V8** with no pre-V8 compatibility or automatic migration path. Back up `<KANA_HOME>/sessions` or finish active V6/V7 sessions before upgrading; v0.17.0 does not list or load pre-V8 sessions.
- `delegate_user_task` and TUI `/task` have been removed. Remove `delegate_user_task` from any explicit `agent.tools` lists, subagent configs, or automation scripts.
- Custom TUI themes under `<KANA_HOME>/themes` now require the 14 semantic color keys (`text`, `textSecondary`, `textMuted`, `border`, `rule`, `accent`, `heading`, `command`, `info`, `success`, `warning`, `error`, `diffInsertBg`, `diffDeleteBg`) plus `appearance` (`"dark"` or `"light"`) and optional `extends`. Legacy custom theme files using the previous keys must be migrated.

## [0.16.0](https://github.com/longyijdos/kana/compare/v0.15.0...v0.16.0) (2026-11-21)

Kana v0.16.0 lets you continue settled subagents in the same session, loads every `providers/*.toml` file as a separately named Custom provider, and makes the `run_code` and foreground `shell` time limits configurable. Memory consolidation now recovers interrupted batches from JSONL daily entries. Custom provider IDs and the memory daily-file format changed; read the upgrade notes before updating.

### Features

- Continue a settled subagent with `continue_subagent(agentId, message)` when its last run completed, errored, or was cancelled. The child keeps its ID, committed history, checkpoint, and journal, and nothing is retried or replayed automatically. Run numbers appear in `wait_subagent`, completion notifications, runtime context, and `/agents` so each follow-up has its own result. Role cards can also set `max_output_tokens` and `context_limit` to override the inherited model's budgets. Sending a message to a running child and restoring a child after restart remain unsupported.
- Load each `providers/*.toml` file as an independent named Custom provider. `/model` switches between them, and the selection persists as `provider = "custom:<name>"`. A broken file only affects its own provider. Provider configuration is read at startup, so restart after editing one.
- Set `agent.run_code_deadline_ms` to change the total wall-clock deadline for `run_code`, defaulting to 900000 ms (15 minutes) and accepting 1 to 7200000. The deadline includes nested tool execution but excludes nested approval waits.
- Set `agent.shell_max_timeout_ms` to raise or lower the ceiling for an explicit `timeoutMs` on foreground `shell` calls by the main Agent and subagents, defaulting to 300000 ms and accepting 30000 to 3600000. Omitting the argument still gives a 30-second timeout, and calls through `run_code` remain subject to its own deadline.

### Bug Fixes

- Update the OpenAI Codex model catalog with `gpt-6.2-sol`, `gpt-6.2-astra`, and `gpt-6.1-terra`, dropping the retired `gpt-5.5` entry, and use the default text verbosity for Codex requests.
- Recover pending memory entries when a Host first activates a persistent session and after `remember`, attributing recovery usage to the triggering session. Clean mode does not recover.
- Commit compressed memory and its `[date, lastId]` checkpoint together, and only after the incremental Agent confirms every entry and ends normally. Failed or interrupted batches stay pending, and checkpoint headers accept both LF and CRLF.
- Stage daily memory as JSONL so multiline and Markdown content cannot be mistaken for a record boundary. Only expired daily files that are fully confirmed are pruned.
- Render user prompts with shared top and bottom separators, no side borders or trailing padding, and printable symbols for tabs and other terminal controls. Submitted and stored text is unchanged, and a literal paste-start marker inside a framed paste is preserved.
- Clear a focused editor's draft on `Ctrl+C` before aborting an active run; a second press aborts as before.
- Ignore incomplete streamed usage snapshots from OpenAI-compatible proxies that only fill `total_tokens` on the final chunk, instead of aborting the turn.
- Report a tool error for an unavailable `job_output` or `job_kill` ID, and treat a known Job or subagent whose outcome is `unknown` or failed as a normal result rather than a tool error.
- Keep error messages, codes, stacks, causes, and provider context in diagnostic logs without dumping complete requests or responses.

### Upgrade Notes

- Custom provider selections now use `provider = "custom:<name>"`. In `providers/custom.toml`, replace the previous `custom` ID with `custom:custom`. Update the main model, memory model, and any role card or script that names the old ID. Configuration files are not hot-reloaded.
- Memory daily staging files are now `daily/YYYY-MM-DD.jsonl`. Former daily Markdown files are not read, so convert any entries you still need with their dates, order, and IDs preserved. Existing `memory.md` files and checkpoints still work, and recovery coordinates writes within one Host, not across processes.

## [0.15.0](https://github.com/longyijdos/kana/compare/v0.14.0...v0.15.0) (2026-11-13)

Kana v0.15.0 adds the Responses protocol and endpoint-specific request options to Custom providers, brings repeating reminder controls to Agent tools and the TUI, and lets subagents save oversized tool output as retrievable artifacts. Tool-output context budgets are now configurable. Schedule cancellation only stops future timer triggers; read the upgrade notes if you use the HTTP API.

### Features

- Select `protocol = "responses"` per Custom model to use an OpenAI-compatible Responses endpoint, including streaming reasoning, text, tool calls, and optional provider-hosted web search. Existing models default to Chat Completions. Configure extra provider headers with `[headers]` and endpoint-specific request fields with `[models.params]`; Kana-managed fields remain reserved.
- Create repeating reminders with `schedule_wake` using `repeat: true`, inspect active timers with `list_wakes`, and stop future triggers with `cancel_wake`. The TUI's `/schedule` manager can create one-shot or repeating reminders and shows repeat intervals. Timers remain process-local and are lost when Kana exits.
- Save oversized subagent tool output as private, retrievable text artifacts, with child-scoped storage and cleanup tied to the parent session. Subagents no longer have to rely only on a truncated output preview.
- Set `agent.max_tool_content_tokens` to control the per-result estimated-token cap for conversation Agents and subagents. It defaults to 8000 and applies to both artifact previews and final truncation, subject to the available prompt budget.

### Bug Fixes

- Preserve the effective tool-content budget when forking a context manager.
- Remove stale repeating-reminder delivery records when timers are cancelled through any entry point or replaced by the same key, without retracting queued messages.

### Upgrade Notes

- Schedule management now covers active timers only, not pending input. `POST /v1/schedules/:id/cancel` stops future triggers without retracting already queued messages; an expired one-shot timer or a delivered message ID returns 404. Clients must not treat schedule cancellation as pending-input cancellation.
- If you explicitly configure `agent.tools`, add `list_wakes` and `cancel_wake` to expose the new reminder-management tools. The default tool selection includes both.
- Upgrade the pinned Bun toolchain to 1.4.4 for source development and builds; release binaries embed the updated runtime.

## [0.14.0](https://github.com/longyijdos/kana/compare/v0.13.0...v0.14.0) (2026-10-25)

Kana v0.14.0 lets remote clients start Goals and manage scheduled messages, including messages that repeat at a fixed interval. It makes persistent sessions single-writer across processes, adds a Claude Code target for Skills sync, and simplifies the codebase around validated, immutable data. Cancellation is now spelled `cancelled` everywhere; read the upgrade notes before updating.

### Features

- Start and cancel Goals through `kana serve` with `POST /v1/goal` and `POST /v1/goal/cancel`. Cancelling stops further rounds without interrupting the current one.
- Schedule user messages through `POST /v1/schedules` and cancel them with `POST /v1/schedules/:id/cancel`. With `repeat: true`, a message recurs every `after_minutes` from its previous due time until cancelled; occurrences missed while the process was suspended are skipped, and an occurrence is skipped while the previous delivery is still queued. Repeating schedules report `everyMinutes` in `input_queue.scheduled`.
- Copy installed Kana Skills to Claude Code with `kana skills sync claude`, which writes to `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills`.
- Load the Kana Agent workflow's Custom provider endpoint from an optional repository secret and redact it from published text.

### Bug Fixes

- Give each persistent session one owner across processes. A second Kana process can no longer append to the same session journal or recover a turn another process is still running; competing resume or delete fails with a clear "in use" error, and `kana serve` returns `409 session_in_use`. A crashed owner's lock goes stale and a later resume takes over.
- Let `job_start` share the Shell allowlist with `shell`, including exact command trust, read-only command recognition, and "Always allow this command".
- Keep files matched by a Skill's own `.gitignore` (drafts, `.env`, `node_modules`) when running `kana skills sync` or `resync`.
- Drop unexecuted tool calls from failed partial assistant messages before they reach history, not only from aborted ones.
- Show integer, numeric-bound, string-length, and pattern constraints in Codemode `only` declarations.
- Clear a completed or blocked Goal when the session changes instead of showing it in the next session.
- Remove zero-width spaces from terminal output.
- Stream long replies in linear rather than quadratic time.

### Upgrade Notes

- Cancellation is spelled `cancelled` in tool results, hosted-tool status, Jobs, Subagents, Goals, and log event names. Sessions saved by earlier versions keep `canceled` and are not migrated, so their cancelled tool calls may render as completed or failed. Remote clients must match the new spelling; Kana Remote v0.3.0 does.
- Configuration and file-format errors share one style, for example `config.agent contains unknown field x.`, and frontmatter that declares a key twice now fails to parse.
- Kana Remote v0.3.0 adds an Agenda for Goals, todos, and scheduled messages that uses the new server endpoints.

## [0.13.0](https://github.com/longyijdos/kana/compare/v0.12.1...v0.13.0) (2026-10-08)

Kana v0.13.0 introduces an experimental HTTP and SSE server frontend, enabling remote Web and mobile clients to connect to a Kana agent instance. It also updates the QuickJS Codemode runtime.

### Features

- Launch a single-user, single-workspace HTTP and SSE server with `kana serve [--port <port>]`. The server exposes the core conversation runtime over local loopback (`127.0.0.1:8318` by default) with mandatory Bearer token authentication via `KANA_SERVER_TOKEN`.
- Stream real-time agent execution events over Server-Sent Events (`/v1/events`), including assistant messages, reasoning streams, tool invocations, and interactive approval prompts.
- Manage sessions and interact remotely through `/v1/messages` (with automatic task queuing), `/v1/approvals` (interactive tool confirmation and session-level decisions), and `/v1/sessions` (session resetting and creation).
- Expose live model token usage and context window limits through `/v1/state` for frontend consumption.
- Power remote companion frontends such as [Kana Remote](https://github.com/longyijdos/kana-remote) on Web and Android.

### Bug Fixes

- Upgrade `@mariozechner/pi-codemode` to 1.0.4 for JavaScript tool orchestration fixes.

### Security Notes

- `kana serve` is strictly an experimental API frontend for personal and trusted deployments, not a multi-tenant service. Tool execution and shell access inherit the host process environment without OS sandboxing. Always deploy behind an authenticated, encrypted reverse proxy (HTTPS/TLS) and never expose the plain HTTP port to public ingress.

## [0.12.1](https://github.com/longyijdos/kana/compare/v0.12.0...v0.12.1) (2026-10-06)

Kana v0.12.1 is a hotfix for OpenAI Codex prompt-cache reuse. Codex users should upgrade; no configuration changes or sign-in are required.

### Bug Fixes

- Preserve OpenAI Codex session cache affinity by using the same Kana session ID for `prompt_cache_key`, `session_id`, and `x-client-request-id` across tool turns, retries, Agent rebuilds, and session resume. Previously, identical consecutive requests could receive no cache hits.
- In maintainer testing, identical-request cache hit rates improved from 0% to 94–99%. A real 13-turn `run_code` session achieved an overall cache hit rate of 83.99%, with 91.28% on the final turn. These measurements are workload-specific, not guaranteed hit rates.

## [0.12.0](https://github.com/longyijdos/kana/compare/v0.11.0...v0.12.0) (2026-10-06)

Kana v0.12.0 adds Codemode tool orchestration, on-demand progress inspection, and improved terminal rendering. It also moves OpenAI Codex to Sign in with ChatGPT and expands MCP discovery and configuration. This release renames the shell tool and changes approval and authentication contracts; read the upgrade notes before updating.

### Features

- Compose tool calls in JavaScript with the new `run_code` tool, backed by an isolated QuickJS WASM runtime embedded in the executable. Set `agent.codemode` to `mixed` to keep ordinary tools alongside scripts, or `only` to expose scripts alone; the default remains `off`. Scripts retain configured tool permissions, approvals, cancellation, and deadlines, and forward tool images automatically.
- Inspect running Subagent progress on demand through `/agents`, including partially generated replies. Show automatic memory activity below the editor and confirm interactive exit while memory work is pending. Display tool execution durations in live and restored transcripts.
- Improve LaTeX superscripts, subscripts, cases alignment, and symbol coverage. Wrap detail-view content and mark truncated text explicitly. Add surrounding context to `grep` results.
- Press `Shift+Tab` in an ordinary tool approval to allow the current call and switch that session to `Never ask` without an extra confirmation. Queued ordinary approvals continue automatically; user-task invitations still require a choice. The shortcut does not change saved configuration.
- Move OpenAI Codex to Sign in with ChatGPT (SIWC), with verified account registration, serialized token refresh, account and plan-permission status, and an expanded model catalog.
- Discover MCP tool names separately from input and output schemas with `mcp_list_tools` and the new `mcp_get_tool`. Expand `${VAR_NAME}` and `${VAR_NAME:-default}` in HTTP headers from Kana's process environment, including `<KANA_HOME>/.env`.

### Bug Fixes

- Exclude system instructions, tool schemas, and runtime context from the conversation compaction target while retaining them in the complete prompt budget.
- Show MCP loading in the editor and isolate server startup failures so successful servers remain available.
- Run tool commands without sourcing login profiles, preserving Kana's inherited process environment.
- Pause Codemode deadlines and elapsed time during nested approval waits, preserve nested todo state, and keep inner tool events from duplicating foreground transcript blocks.

### Breaking Changes

- The built-in `bash` tool is now `shell`; the old name is no longer accepted in tool selections or calls. Commands use supported `sh`, `bash`, or `zsh` shells without login mode, with `bash` as the fallback.
- `approvals.json` now requires version `3` and a `shell` rule object instead of `bash`. Earlier versions fail at startup and are not migrated automatically.
- Legacy OpenAI Codex credentials cannot be used with the new API. Existing users must sign in again; successful SIWC sign-in replaces the legacy credentials.
- MCP server configuration no longer accepts `required`. Startup failures are isolated per server in both TUI and headless execution.
- `mcp_list_tools` now takes `server` instead of `name` and returns names and descriptions without schemas; callers must use `mcp_get_tool` for schemas. `mcp_call` returns the remote tool's complete structured content when available, otherwise its complete formatted text, rather than the previous result envelope. Built-in structured results have also been simplified; integrations consuming them should follow the current contracts in [Tools and execution](docs/tools.md).

### Upgrade

- Replace `bash` with `shell` in explicit `agent.tools` selections, Subagent role cards, direct calls, and tool-specific instructions. Commands that depended on login-profile initialization must pass the needed environment to Kana explicitly or load it in the command itself.
- Back up `<KANA_HOME>/approvals.json`, set `version` to `3`, and rename its `bash` object to `shell`, preserving `exactCommands` and `readOnlyCommands`.
- Run `kana auth login openai-codex` again if you use Codex. Kana retains one account registration across logout; see [OpenAI Codex](docs/openai-codex-provider.md) before switching accounts or workspaces.
- Remove `required` from MCP definitions. Add `mcp_get_tool` alongside `mcp_list_tools` and `mcp_call` in explicit main-Agent and Subagent tool selections, and update direct `mcp_list_tools` calls from `name` to `server` and scripts that consume MCP discovery or tool result objects.
- Codemode is opt-in: keep the default `off` for ordinary tool calling, or set `agent.codemode` to `mixed` or `only`. Do not add `run_code` to `agent.tools`; Kana supplies it automatically, while that list remains the capability ceiling for script tools.

## [0.11.0](https://github.com/longyijdos/kana/compare/v0.10.0...v0.11.0) (2026-09-24)

Kana v0.11.0 lets you share work with Kana through user tasks and ask side questions with `/btw` while the main task continues. It also improves background-work visibility, session navigation, configuration, and MCP access. This release changes the session format and several tool contracts; read the upgrade notes before updating.

### Features

- Kana can invite you to take a focused task in the TUI while it continues its own work. Accept or decline the invitation, inspect pending work with `/task`, and submit findings or return the task. Completion notifications include the original task, and pending tasks appear below the editor. User tasks are process-local and are not restored on resume.
- Ask an ephemeral side question with `/btw` without changing the main conversation or interrupting an active run. The editor also previews running Background Jobs and Subagents.
- Browse `/resume` by latest persisted session activity, delete sessions from the same picker, and navigate long TUI lists by page.
- Override startup configuration for one process with repeatable `--set path=value` arguments. The memory agent now inherits the main Agent's model selection unless individual fields are overridden under `[memory.agent.model]`.
- Apply multiple exact, non-overlapping replacements to one file atomically with the `edit` tool.
- Discover MCP tools through the stable `mcp_list_tools` and `mcp_call` gateways. The official MCP SDK now handles transports and OAuth, including dynamic public-client registration when an HTTP server supports it.

### Bug Fixes

- Observe queued Job, Subagent, and user-task completions before the next model request, so completion messages arrive with an up-to-date runtime-context projection.
- Keep the TUI status phase intact after interaction errors and improve the welcome panel border contrast.

### Breaking Changes

- Session journals now use V6. Kana does not list or load V5 and earlier sessions, and it does not migrate them automatically. The session header no longer stores model metadata.
- The `edit` tool now takes `path` and an `edits` array of `{oldText, newText}` pairs. The previous top-level `oldText`, `newText`, and `replaceAll` arguments are no longer accepted.
- Kana no longer ships built-in Subagent profiles. The Subagent tools appear only when at least one valid user role card exists under `<KANA_HOME>/agents`.
- MCP server tools are exposed to the Agent through `mcp_list_tools` and `mcp_call` rather than as individual Agent tools. An explicit `agent.tools` selection must include both gateways to retain full MCP access.

### Upgrade

Back up `<KANA_HOME>/sessions` before updating if you need its history. Keep an older Kana binary to open pre-V6 sessions; v0.11.0 has no built-in migration path. Update any direct `edit` tool calls to the `edits` array, add `mcp_list_tools` and `mcp_call` to custom `agent.tools` selections, and create a role card from `<KANA_HOME>/agents/profile.md.example` if you used a built-in Subagent profile. Existing `[memory.agent.model]` fields continue to override the inherited main model.

## [0.10.0](https://github.com/longyijdos/kana/compare/v0.9.0...v0.10.0) (2026-09-13)

Kana v0.10.0 adds explicit Skill invocation and reusable prompt templates to the editor, reworks Markdown rendering in the TUI, and updates the built-in DeepSeek model registry.

### Features

- Invoke any discovered Skill explicitly with a leading `@` in the editor. The palette covers every Skill from the startup snapshot, including global Skills that are not automatically discoverable; a recognized leading name expands before submission into a short instruction with the Skill name, its `SKILL.md` path, and its base directory, without modifying `skills.toml` or making the Skill automatically discoverable later.
- Author reusable prompt templates as `.md` files under `<KANA_HOME>/prompts` and insert them from the editor through the `:` palette. A completed invocation such as `:squash-cleanup` expands before the message enters the ordinary submit, history, and queue paths.
- Register `deepseek-flash` (DeepSeek-V4.1-Flash) as the built-in DeepSeek flash model and make it the default for both the main and the memory agent. It supports image input, so the default Agent registers `view_image`.

### Bug Fixes

- Rework Markdown rendering on a standard parser: delimiters, escapes, code spans, nested emphasis, task markers, and strict `~~` strikethrough now follow standard semantics, and emphasis adjacent to CJK text renders correctly.
- Render Background Job completions, subagent completions, and other automatic input as muted automatic messages consistently, whether they are consumed as steering, delivered on the next turn, or restored from session history.
- Preserve and replay configured streamed assistant fields through the new Custom provider `assistant_replay_fields` metadata.
- Expand a leading `~` or `~/` in filesystem tool paths to the user's home directory.
- Size the context-compaction summary budget against the agent output limit.

### Breaking Changes

- The retired DeepSeek model names `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` are no longer registered and are rejected instead of resolving server-side.
- The default main model changes from `deepseek-v4-pro`, and the default memory model from `deepseek-v4-flash`, to `deepseek-flash`.

### Upgrade

Replace `deepseek-v4-flash` or `deepseek-v4-flash-vision-exp` with `deepseek-flash` wherever they are named explicitly. Configurations that rely on defaults need no changes, and `deepseek-v4-pro` remains selectable.

## [0.9.0](https://github.com/longyijdos/kana/compare/v0.8.0...v0.9.0) (2026-09-09)

Kana v0.9.0 adds profile-based asynchronous subagents, configurable built-in Agent tools, and dark, light, and custom TUI themes. It also makes the reusable Kana Agent workflow portable across repositories and providers.

### Features

- Delegate bounded work to asynchronous subagents selected from built-in or user-defined profiles, with independent transcripts, approvals, accounting, completion notifications, and `/agents` management.
- Configure the built-in tool surface exposed to the main Agent.
- Select the built-in dark or light TUI theme, or load a custom semantic color theme.
- Cancel MCP startup and reload from the TUI without exiting Kana.
- Run the reusable Kana Agent GitHub workflow across repositories and supported providers with repository-local configuration.

### Bug Fixes

- Frame streamed terminal input consistently with submitted user messages.
- Preserve visible HTML/XML-like tags in Markdown instead of stripping them.
- Correct option handling in the Kana Agent workflow.

## [0.8.0](https://github.com/longyijdos/kana/compare/v0.7.0...v0.8.0) (2026-08-29)

Kana v0.8.0 adds session-owned background jobs, durable session todos, and bounded agent goal execution, and unifies model selection under a new static configuration format.

### Features

- Run session-owned background jobs alongside the agent and manage them from the TUI while a run is in progress, with per-session lifetime and full output retrieval.
- Persist session todos durably so checklists survive restarts and session resumes.
- Bound agent goals with explicit goal rounds and status reporting, including headless goal execution for `kana exec` and opt-in adoption in the Kana GitHub workflow and Harbor Terminal-Bench adapter.
- Run safe slash commands while the Agent is working instead of waiting for the turn to end.
- Configure the agent model statically under `agent.model` and give the memory agent its own model under `memory.agent.model`.
- Cap model-facing tool content at 8k tokens by default.

### Bug Fixes

- Retry transient Responses stream failures instead of aborting the run.
- Preserve the calibrated context estimate across session resume.
- Remove the 20 KiB page limit from `job_output`.
- Route escape through focused TUI components and deny tool approval on escape.
- Reject unknown arguments for Kana-owned tools, tolerate Kana handoff preambles, include the source issue in Kana follow-ups, and improve Kana agent run reporting.
- Accept long goal objectives.

### Breaking Changes

- The configuration format changed. The top-level `model` table and `provider.active` are replaced by `agent.model` and `memory.agent.model`; `webSearch` and `imageInput` moved from per-model settings to the agent runtime section; `maxTokens` is renamed `maxOutputTokens`.
- Old keys are not migrated and do not fail parsing: an upgraded config silently falls back to the default model until it is updated.

### Upgrade

If you customized `model.*` or `provider.active` in `~/.kana/config.json`, run `kana reset` to regenerate the template (back up the old file first) and reapply your settings in the new format. Verify `agent.model` points at the intended provider after upgrading; a stale config starts on `deepseek` with defaults.

## [0.7.0](https://github.com/longyijdos/kana/compare/v0.6.0...v0.7.0) (2026-08-24)

Kana v0.7.0 adds full-fidelity tool inspection and history, maintainer-triggered GitHub issue automation, and reliable time-bounded headless execution.

### Features

- Inspect every tool call with `Ctrl+O`, navigate adjacent calls with `[` and `]`, and review complete commands, paths, arguments, diffs, results, and runtime status without expanding the compact transcript.
- Browse the current session's tool history with `/tools` and open any selected call in the shared full-detail inspector.
- Trigger scoped Kana work from maintainer-authored GitHub issues and continue it on Kana-owned pull requests, with draft-PR publication, structured handoffs, diagnostics, and preserved partial progress.
- Bound a complete `kana exec` Agent run with `--timeout`, graceful cancellation, exit status `124`, and structured JSONL termination metadata; prompts now work with both stdin pipes and regular-file redirection.

### Bug Fixes

- Preserve complete material values in tool approvals and inspection, including empty write content and edit replacements, while showing the same effective defaults used at execution time.
- Sanitize tool targets before terminal rendering and keep prepared-tool feedback stable while an approval prompt is open.
- Run GitHub automation from the latest verified stable Kana release so a broken target branch cannot prevent the Agent from repairing it, and report structured failures without publishing incomplete error output as a final summary.

## [0.6.0](https://github.com/longyijdos/kana/compare/v0.5.0...v0.6.0) (2026-08-23)

Kana v0.6.0 adds agent image inspection, durable artifacts for oversized tool results, and tool-result policies with repeated tool-call detection.

### Features

- Let the agent inspect local images with the new `view_image` tool and carry native visual observations into model requests.
- Persist oversized tool results as on-disk artifacts with a bounded model-facing preview, so complete bash output is never lost.
- Add tool-result policies with built-in repeated tool-call detection so model loops stop before they burn context.

### Bug Fixes

- Preserve complete bash output for artifact storage and harden artifact fallback and replay.
- Bound compact tool transcript rendering to a fixed row budget and stop guessing targets for unknown tools.
- Replace stale runtime context in model input by assembling prompt context per model step.
- Align parallel tool completion and cancellation semantics during bounded scheduling.
- Harden the tool-result policy boundary against invalid policy returns.
- Validate visual tool results, keep the MCP loading transcript append-only across reloads, and capitalize status labels in the TUI.

## [0.5.0](https://github.com/longyijdos/kana/compare/v0.4.0...v0.5.0) (2026-08-21)

Kana v0.5.0 adds custom OpenAI-compatible providers, image prompts for DeepSeek V4 Flash Vision, and terminal-native Mermaid and LaTeX rendering.

### Features

- Connect any OpenAI-compatible endpoint with static custom model definitions over HTTP or HTTPS, including streamed thinking events and unified TUI working state for compatible models.
- Attach images to DeepSeek V4 Flash Vision Exp prompts, gated by model metadata and the `image_input` option so text-only V4 models stay unchanged.
- Render Mermaid diagrams and LaTeX formulas directly in the terminal transcript.
- Align editor shortcuts with readline for consistent text navigation.
- Remove per-request cost estimates from `/usage`; token usage summaries remain.

### Bug Fixes

- Detect the Ghostty notification backend instead of silently falling back to a generic terminal notification.
- Dismiss the usage-scope prompt when the selection fails, and align `/usage` summary columns.
- Reject duplicate pending message identities and serialize inbox claims during shutdown.
- Pin the Bun toolchain version so local tooling, CI, and release builds stay aligned.

## [0.4.0](https://github.com/longyijdos/kana/compare/v0.3.0...v0.4.0) (2026-08-13)

Kana v0.4.0 adds image prompts for OpenAI Codex, hosted web search for DeepSeek V4, and clearer TUI feedback for large inputs and tool execution.

### Features

- Attach up to 10 images to OpenAI Codex prompts from the macOS clipboard or local paths, with safe normalization, session persistence, and context compaction.
- Run DeepSeek V4 Flash and Pro through the Responses API with hosted web search and low, high, or max reasoning effort.
- Collapse long pasted input into a compact editor item while preserving the complete text for submission and history.
- Group streamed tool-call preparation into one progress block, then show running, completed, canceled, and failed states at their actual lifecycle boundaries.
- Expand `/help` with the current editor, image, cancellation, tool-output, and local-shell shortcuts.

### Bug Fixes

- Keep Codex tools and image inputs on the compatible classic Responses contract and surface provider stream error details.
- Distinguish non-zero Bash exits from execution failures, and stop tool or hosted-search timers cleanly after cancellation.
- Estimate context usage from replayable conversation state and preserve image-bearing history safely during compaction.
- Keep prompt placeholders inside the editor frame and preserve one thinking timer across adjacent reasoning items.
- Stop background memory consolidation cleanly during shutdown.

## [0.3.0](https://github.com/longyijdos/kana/compare/v0.2.2...v0.3.0) (2026-08-08)

Kana v0.3.0 adds queued input and scheduled-message management, Codex hosted web search, and clickable terminal hyperlinks.

### Features

- Add OpenAI Codex hosted web search with visible provider activity rendering.
- Add `/schedule` to view, create, refresh, and delete in-process scheduled messages.
- Queue input during Agent runs and deliver queued submissions and due wakes in FIFO order.
- Render safe Markdown links as terminal hyperlinks when supported, with readable fallbacks.

### Bug Fixes

- Fix queued-input delivery and duplicate display after deferred steering.

## [0.2.2](https://github.com/longyijdos/kana/compare/v0.2.1...v0.2.2) (2026-08-05)

Kana v0.2.2 makes `kana update` more reliable by streaming asset downloads to disk instead of buffering them in memory.

### Bug Fixes

- Stream self-update downloads to disk so large releases no longer stall on slow or proxied responses.

## [0.2.1](https://github.com/longyijdos/kana/compare/v0.2.0...v0.2.1) (2026-08-04)

Kana v0.2.1 sharpens session control and reliability with a new clean launch mode, per-session approval overrides, and smarter context handling.

### Features

- Add `--clean` for temporary sessions that do not write session files or use memory.
- Add `/approval` to override tool approval behavior for the current session without changing persisted configuration.
- Gate parallel tool calls by model capability and cap tool output against the remaining context budget.
- Show reasoning effort in the TUI status line and remove unsupported Codex `ultra` effort.
- Add a Harbor evaluation adapter with proxy support.

### Bug Fixes

- Prevent clean-mode sessions from being forked or persisted.
- Render buffered TUI text before tool results.
- Raise the Bash timeout ceiling for longer-running commands.

## [0.2.0](https://github.com/longyijdos/kana/compare/v0.1.3...v0.2.0) (2026-07-31)

Kana v0.2.0 adds a second model provider, a complete MCP stack, and a shared runtime for interactive and automated work.

### Features

- Add OpenAI Codex OAuth authentication, live provider/model switching, and configurable reasoning effort.
- Add MCP stdio and Streamable HTTP transports, OAuth 2.0/PKCE, per-server proxies, runtime activation, and TUI management.
- Add `kana exec` with resumable sessions and a versioned JSONL protocol for automation.
- Add automatic and manual context compaction with durable checkpoints.
- Add incremental V3 session journals, interruption recovery, parallel tool execution, deadlines, and cancellation.
- Add built-in self-update support for subsequent binary releases.

### Breaking Changes

- Kana reads V3 sessions only. Existing V1/V2 files remain on disk but no longer appear or load.
- `kana install --skills` is replaced by `kana skills install`.
- `kana install --force` is replaced by `kana reset`; use `kana skills reinstall` when only bundled Skills need restoration.
- `/memory show` and `/memory compact` are replaced by the interactive `/memory` flow.

### Upgrade

Kana v0.1.3 does not include the self-updater. Upgrade once with the installer; later releases can use `kana update`:

```bash
curl -fsSL https://raw.githubusercontent.com/longyijdos/kana/main/scripts/install.sh | bash
```

## [0.1.3](https://github.com/longyijdos/kana/compare/v0.1.2...v0.1.3) (2026-06-24)

### Features

- Add persistent usage accounting and detailed usage summaries.
- Add in-memory scheduled agent wakes.

### Bug Fixes

- Isolate memory consolidation runs by session.

## [0.1.2](https://github.com/longyijdos/kana/compare/v0.1.1...v0.1.2) (2026-06-22)

### Features

- Improve tool output rendering, paging, and elapsed-time feedback.
- Add structured session runtime logging.

### Bug Fixes

- Harden TUI rendering for canceled, truncated, and syntax-highlighted tool output.

## [0.1.1](https://github.com/longyijdos/kana/compare/v0.1.0...v0.1.1) (2026-06-20)

### Features

- Add durable global and project memory with background consolidation.
- Add context usage and session cost reporting.
- Add the tool result viewer and terminal notifications.

## [0.1.0](https://github.com/longyijdos/kana/commits/v0.1.0) (2026-06-16)

Initial release with the DeepSeek provider, terminal UI, persistent sessions, Skills, tool approvals, workspace tools, and multi-platform binary publishing.
