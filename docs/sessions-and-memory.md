# Sessions and memory

Kana stores resumable conversation history separately from cross-conversation memory: sessions retain complete `Message` history, while memory retains compressed long-term reference information. Both are isolated by workspace; global memory is the only cross-workspace data.

This document owns persisted session and memory formats, recovery, artifacts, and retention. For live session-resource ownership and session transitions, see [Conversation runtime](conversation-runtime.md). For the Agent's model-context projection and compaction loop, see [Agent runtime](agent-runtime.md).

## Workspace identity

Sessions and project memory share the same workspace encoding: resolve `cwd` to an absolute path, remove its leading separator, replace path separators and `:` with `-`, then wrap it in `--`. It is a stable directory name, not encryption or a security boundary.

```text
cwd: /Users/alice/project
  → --Users-alice-project--
```

Consequently sessions and project memory for the same resolved path use matching directories, while different paths are isolated.

## Runtime logs

Runtime logs use the same workspace encoding and live at:

```text
<KANA_HOME>/logs/<encoded-workspace>/<session-id>.jsonl
```

Each line is a leveled JSON record with a timestamp, stable event name, session ID, and safe metadata. A session is the log-file boundary: resuming it appends to the existing file, while `/new`, `/fork`, or resuming another session writes to a new file. Logs are not conversation history and do not retain prompts, assistant text, complete tool arguments, or output; see [Configuration and installation](configuration.md) for configuration and levels. Failure records can include error messages and causes; review local logs before sharing them.

Clean mode still allocates an in-process session ID for runtime state correlation, but uses a no-op logger and creates no log file at this path.

## Sessions

Session persistence lives under `src/kana/session/`: `format.ts` defines and validates V8 records and checkpoint conversion, `journal.ts` owns append ordering, generic `state` entries, and interrupted-turn recovery, `ownership.ts` provides the cross-process single-writer lock, and `repository.ts` handles creation, lookup, reading, tail repair, and deletion. Internal and cross-layer callers use these capabilities through the stable `session/index.ts` domain exports. Live product resources and domain session-state slices (`todo`, `user-tasks`, `background-jobs`, `subagents`, `wakes`, `goal`) belong to the hosted-session registry described in [Conversation runtime](conversation-runtime.md).

Session files are located at:

```text
<KANA_HOME>/sessions/<encoded-workspace>/<safe-created-at>_<uuid>.jsonl
```

Creating a session only creates an in-memory UUID, creation time, working directory, and optional parent-session path. The file is created only when messages are first appended; empty sessions do not appear in `/resume`. Provider and model stay runtime state: a session may switch models while it is alive, so the header records neither.

Clean mode registers no journal with the session repository, so the current conversation remains in memory and no session file is created. Its command availability and temporary-resource lifecycle are documented in [Configuration and installation](configuration.md) and [Conversation runtime](conversation-runtime.md).

### JSONL format

New sessions start with a version-8 header followed by a turn journal with explicit boundaries. Normal runs use `kind: "agent"`; inherited fork history and internal batch imports use `kind: "snapshot"`:

```json
{"type":"session","version":8,"id":"…","createdAt":"2026-06-22T…Z","title":"Fix parser","cwd":"/repo"}
{"type":"turn_start","id":"…","parentId":null,"timestamp":"2026-06-22T…Z","turnId":"…","kind":"agent"}
{"type":"message","id":"entry-u1","parentId":"…","timestamp":"2026-06-22T…Z","message":{"id":"message-u1","role":"user","provenance":{"kind":"user_input"},"content":"Fix parser"}}
{"type":"message","id":"entry-c1","parentId":"entry-u1","timestamp":"2026-06-22T…Z","message":{"id":"message-c1","role":"user","provenance":{"kind":"runtime_context","source":"environment"},"content":"<runtime_context source=\"environment\">…</runtime_context>"}}
{"type":"message","id":"entry-a1","parentId":"entry-c1","timestamp":"2026-06-22T…Z","message":{"id":"message-a1","role":"assistant","provenance":{"kind":"model_output"},"content":[…],"stopReason":"stop"}}
{"type":"state","id":"…","parentId":"entry-a1","timestamp":"2026-06-22T…Z","key":"todo","toolCallId":"call-todo-1","value":[{"content":"Fix parser","status":"in_progress"}]}
{"type":"context_compaction","id":"…","parentId":"…","timestamp":"2026-06-22T…Z","reason":"threshold","coversThroughId":"…","compactedMessageCount":2,"beforeTokens":90000,"estimatedAfterTokens":60000,"summary":{"format":"kana-context-summary-v1","text":"…"}}
{"type":"turn_end","id":"…","parentId":"…","timestamp":"2026-06-22T…Z","turnId":"…","outcome":"stop"}
```

The header may also carry optional `parentSessionPath`, `cacheAffinityId` (inherited on fork as the ancestor's `cacheAffinityId ?? id` so forked sessions keep provider prompt-cache affinity), and `memoryPrompt` (the `<memory>` block snapshotted when the session was created). A `context_compaction` entry may also carry `memoryPrompt`, refreshed from durable `memory.md` at compaction commit (or `""` when memory was cleared); loading initializes effective memory from `header.memoryPrompt` and updates it from each compaction entry that defines `memoryPrompt`.

User and tool-result messages may include `images`, with each entry storing `mimeType`, raw base64 `data`, `width`, and `height`. These bytes are inline rather than external file references, so both user attachments and agent-initiated visual observations remain self-contained after the source file or clipboard changes. The tool's structured `result` contains only metadata and does not duplicate the image bytes. The tradeoff is larger JSONL files—base64 adds overhead on top of the normalized image—so the sessions directory may grow noticeably in image-heavy conversations. Context token estimation uses 32-pixel image patches instead of base64 length. Loading rejects malformed image arrays, unsupported MIME types, non-string data, and non-positive or fractional dimensions on either role.

Dynamic prompt state is persisted as internal user-role messages with `provenance.kind: "runtime_context"` and a non-empty `source`. Each changed identified state is append-only in JSONL, while restored TUI history hides these internal messages. Active/inactive transitions and model-context projection belong to [Agent runtime](agent-runtime.md).

A `state` entry stores one complete snapshot for a named session-state slice (`key`, matching its `runtime_context` source) and optional `toolCallId` / `parentToolCallId` when written as part of an in-turn tool commit. Session persistence itself is domain-agnostic: loading replays all `state` entries into the latest value per key, and each slice validates its value at the edge when hydrating. Six session-state slices use this mechanism: durable `todo` (inherited on fork) and `user-tasks` (revived on resume when user tasks are enabled, not inherited on fork), plus ephemeral `background-jobs`, `subagents`, `wakes` (agent-created wakes only), and `goal` (never revived, used to produce exact resume/fork invalidation notices). For tool-driven `todo_write` commits, the journal writes `state[key="todo"]` synchronously before the compact tool result; if interrupted between the two, recovery resolves the committed tool result deterministically while an unfinished enclosing `run_code` retains the state and recovers as unknown. Out-of-turn state transitions (such as a job settling or user completing a task while idle) append directly once the session file exists, preserving lazy file creation for untouched sessions. Clean mode keeps the same state transitions in memory without writing JSONL.

Tool-result policies may append another internal user-role message with `provenance.kind: "tool_result_policy"` and a non-empty policy `source`. It is journaled after the complete sibling tool-result group and replayed before the next model request. Session resume preserves it for model continuity, while restored TUI history and automatic session-title selection hide it because it is not human input.

Tool messages may also carry `durationMs`, a finite, non-negative execution duration recorded by Runtime, independently of structured-result retention. Older messages without this field remain valid. The timing boundary is defined in [Tools](tools.md#invocation-pipeline).

Oversized text tool results retain a bounded `content` preview and `artifact: { kind: "text", locator, byteLength }` in the message. A cloneable, JSON-serializable `result` is saved completely and independently in the same JSONL message when its serialized UTF-8 size is at most 128 KiB (131072 bytes). Oversized or non-serializable results, and results explicitly excluded by a custom policy, are omitted as a whole. Complete UTF-8 text for both conversation Agents and subagents lives in a shared workspace blob pool:

```text
<KANA_HOME>/artifacts/<encoded-workspace>/blobs/<uuid>-<safe-stem>.txt
```

All managed artifact directories use owner-only `0700`; files use unpredictable names, exclusive no-follow creation, and `0600`. Suggested names are reduced to a traversal-safe stem. The absolute locator is intentionally consumable by the existing `read` and `grep` tools, while artifact metadata lets resume and lifecycle code validate ownership and byte length without parsing the model-facing notice. Restored TUI history prefers a retained result; when it is absent, artifact metadata provides a compact stored-output summary and exposes the locator only in the tool detail inspector. Artifact text can contain the same sensitive tool output that would otherwise have entered the session, so this directory is private user data rather than a general file manager. Clean mode uses a lazy process-scoped temporary directory and removes it when that hosted session is replaced or closed instead of creating this durable path.

Compaction never removes original images from session JSONL. Whether summary generation receives image bytes or only metadata follows the active model's image capability and is documented in [Agent runtime](agent-runtime.md).

Every record's `parentId` must name the immediately preceding timeline entry; loading follows file order rather than replaying branches. A message record's outer `id` identifies and orders the journal entry, while `message.id` identifies the logical message across Agent events, inbox movement, persistence, replay, and forks. These are separate identity domains. Every message has required discriminated `provenance`, and a session rejects duplicate logical message IDs. At most one turn may be open, and `turn_end.turnId` must match it. Outcomes are the Agent's `stop`, `length`, `aborted`, `error`, or `turn_limit`, recovery's `interrupted`, and a snapshot's `snapshot`.

A compaction reason is `threshold` for automatic budget-triggered work, `provider_limit` for provider-limit recovery, or `manual` for `/compact`. An entry's physical position records when compaction happened, while `coversThroughId` names the last message actually covered by its summary, so they may differ. For example, a marker after `m4` with `coversThroughId = m2` resumes the model projection as `summary + m3 + m4 + later messages`. Runtime-context messages are omitted from summary generation. The last state for each source at the checkpoint boundary is reprojected after the summary only when active, and every transition after the boundary remains in original order. Covered superseded and inactive transitions leave model input with the other covered raw messages. Every raw message remains in JSONL, allowing the TUI to render the complete user-visible history in original order.

Later compactions may carry `baseCompactionId` to the preceding checkpoint and combine its summary with newly covered messages into one cumulative replacement summary. Optional `usage` stores the summary request's model usage. Loading validates that `coversThroughId` and `baseCompactionId` reference earlier entries, then derives full `messages`, full `timeline`, and the latest `contextCheckpoint`: the Agent consumes messages/checkpoint, while restored TUI history consumes only timeline. Assistant messages keep their provider usage in JSONL, so the Agent can rebuild its context-estimate anchor from the latest clean response on resume; the anchor is ignored when it predates the current checkpoint or the response contained hosted tools.

The runtime reads V8 only and contains no pre-V8 compatibility path. `/fork <prompt>` creates a new session, records the source file in header `parentSessionPath`, inherits the source's `cacheAffinityId` (`source.cacheAffinityId ?? source.id`) and current `memoryPrompt`, and writes inherited messages, the current cumulative checkpoint, and inheritable session state (`todo`) as one closed snapshot turn without rewriting artifact locators. Inherited messages preserve their logical `message.id` values; only the fork's journal entry IDs are new.

On first write, an explicit title wins. Otherwise Kana uses the first user-role message that is neither recovery, runtime context, nor tool-result-policy context, then collapses whitespace and truncates it to at most 80 JavaScript characters. With no usable text, the title is `Untitled session`.

### Lifecycle and resilience

- Live resource disposal and host shutdown order belong to [Conversation runtime](conversation-runtime.md); this section covers the journal and artifact effects that remain durable.
- Before any model I/O, the Agent journal writes `turn_start`, this run's user input, and any changed runtime-context state transition, flushing any queued session-state updates or ephemeral invalidation clears right after `turn_start`. It writes a complete assistant message before executing its tools; an accepted `todo_write` writes `state[key="todo"]` before its compact tool result, and live changes to `user-tasks`, `background-jobs`, `subagents`, `wakes`, and `goal` append their corresponding `state` snapshots. Other tool results are likewise written independently after execution, followed by any source-tagged tool-result-policy context before the next model request. Compaction checkpoints are written before adoption. Only after terminal `turn_end` does `onRunCommitted` perform aggregate post-processing such as accounting and memory, followed by final `agent_end` publication. Manual `/compact` likewise writes its checkpoint before adoption. `waitForIdle()` cannot return before these writes and post-processing finish.
- Loading an open turn repairs the original JSONL: it appends an error result with `status: "unknown"` for every tool call lacking a result (unless a slice already committed its tool-scoped state atomically), explicitly forbids automatic retry, then appends an internal recovery user message (also covering any dangling Background Jobs, Subagents, agent-created wakes, active Goal authorization, or unavailable user tasks from the interrupted process), clears invalidated ephemeral state keys, and appends a `turn_end` with `outcome: "interrupted"`. If the final line is incomplete JSON, only that unterminated tail record is truncated; corruption in a completed line still errors. Recovery is idempotent, so a second load appends nothing.
- A persistent session has a single writer. Kana holds an exclusive cross-process lock, the `<session-file>.lock` directory beside the journal, from creation or resume until the hosted session's foreground run, background jobs, and subagents settle. Resume acquires it before tail repair or interrupted-turn recovery, so a competing CLI, headless, or server process fails with a session-in-use error and leaves the journal untouched; Kana never takes over a live owner. The owner refreshes the lock's mtime while it runs, so a crashed owner's lock becomes stale after about 10 seconds and a later resume takes it over. If the lock is compromised, further appends fail until the session is reloaded. Listing reads without the lock, and clean-mode sessions take no lock.
- Resume reconstructs committed journal messages, the latest context checkpoint, the latest session `state` map (`todo` and durable `user-tasks` when enabled), and the effective `memoryPrompt`. When a closed-turn session resumes (or a session forks) with unresolved Background Jobs, Subagents, agent-created wakes, active Goal authorization, or uninherited/unavailable user tasks, Kana keeps the recovery notice and ephemeral-state clears in memory without modifying JSONL or triggering a model call, and commits them once at the start of the next turn. Session teardown detaches state persistence before cancelling live resources so active state at exit remains visible to the next resume. World capabilities (`environment`, `skills`, `mcp`, `subagent-profiles`) and frontend control state (`queue`, `steer`, user `/schedule` timers) remain outside session `state`; see [Conversation runtime](conversation-runtime.md).
- Resume audits every retained artifact against the workspace's managed `blobs/` directory, regular-file type, and recorded byte length. Missing or invalid references produce safe diagnostics but do not make the journal unreadable or alter its bounded preview.
- Fork shares workspace blobs with the source session instead of copying files or rewriting locators in inherited tool messages or checkpoint summaries, keeping the conversation prefix byte-identical for provider prompt caches. Subagent journals are internal child resources rather than conversation history and are not copied.
- Resuming looks up sessions in the current working directory; the picker likewise shows only other sessions from that workspace.
- `listKanaSessions()` without a cwd scans all workspace directories and sorts by descending activity time. Each listed session derives `updatedAt` as the last complete timeline entry's timestamp, or `createdAt` when it has none. The value is never written back into the header, so opening or resuming a session without new journal entries leaves its position unchanged; an unterminated crash tail is not activity.
- Listing skips malformed JSONL files so one bad record does not hide other history; explicitly loading that session still errors.
- Usage summaries ignore accounting records from other ledger versions. Malformed accounting lines are skipped with an `accounting.record_skipped` warning in the session log instead of failing `/usage`.
- Deletion locates the file by session ID and removes it together with `.subagents/<session-id>`. Before removing the journals, Kana collects candidate blob locators referenced by that session and its subagent journals. Kana first awaits disposal of any background jobs, subagents, and artifact store hosted for that session in the current process, then deletes under the session lock, so a session owned by another process is rejected as in use. After a successful journal deletion it runs workspace-level mark-and-sweep over those candidate blobs against every surviving main/subagent journal and live in-memory session (including un-journaled forks), deleting unreferenced blobs immediately while preserving shared ones. An unknown ID returns `false`. The child journal contract is documented in [Subagents](subagents.md).
- Normal-mode startup performs conservative workspace-level mark-and-sweep orphan cleanup over `blobs/` with a 24-hour grace period, removing aged blob files whose JSON-encoded locator is absent from all surviving main and subagent journals and live sessions. Recent files, referenced files, symlinks, malformed paths, and any sweep whose mark phase encounters an error are left alone or reported rather than risking deletion of live blobs.

Session files are appended with mode `0600`. They contain complete user, assistant, and tool messages, including inline results or bounded artifact metadata; do not treat either the session or artifact directory as a non-sensitive log location.

## Memory model

Memory has two scopes:

| Scope | Durable memory | Daily staging |
| --- | --- | --- |
| `global` | `<KANA_HOME>/memory/global/memory.md` | `<KANA_HOME>/memory/global/daily/YYYY-MM-DD.jsonl` |
| `project` | `<KANA_HOME>/memory/projects/<encoded-workspace>/memory.md` | `daily/YYYY-MM-DD.jsonl` in the same directory |

Durable `memory.md` contains compressed Markdown injected into the system prompt; a missing file is empty. A host-owned HTML comment at the top holds the checkpoint for this scope: a single `[date, lastId]` cursor identifies the last entry in the confirmed prefix. Only the Markdown body is shown by `/memory`, sent to Agents, or counted against `memory.max_chars` (in Unicode code points). Kana uses a sibling temporary file to atomically replace both the body and the checkpoint.

When started with `--clean`, the host does not read global or project memory, expose `remember`, start automatic consolidation, or allow manual viewing and consolidation through `/memory`. Existing memory files remain unchanged. Clean mode also cannot resume a session, and the current temporary conversation is not written to a session journal.

`remember` does not modify durable memory directly. It defaults to project scope and appends one JSON record per line to the current day's staging file:

```jsonl
{"id":"mem_<uuid>","createdAt":"2026-06-22T12:00:00.000Z","scope":"project","title":"optional title","reason":"optional reason","content":"Durable information body\nwith a second line"}
```

The filename uses the local date, not the UTC date. Each append takes a short cross-process lock on that day's staging file (`<daily-file>.lock`) so concurrent `remember` calls do not interleave JSONL lines or block on consolidation. The host generates metadata and validates each record at read time. Former Markdown daily files are not read; any retained entries needed for recovery must be converted with their dates, order, and IDs preserved.

## Memory consolidation

After appending a daily entry, `remember` returns `{ id, scope }`. The Host collects scopes from the recording callbacks of direct and nested calls, independently of the script result, and triggers the scheduler when the run commits. The first activation of a persistent session in each Host also checks global memory and the current project for pending entries, without a new `remember`. Recovery usage is attributed to that triggering session even if the active session changes.

The scheduler coalesces triggers by scope. Incremental consolidation and manual full compaction share a per-scope queue inside one Host and coordinate across processes through an exclusive lock (`<memory.md>.lock`) held around reading memory state, running the consolidation Agent, and committing updates. Waiting callers—both in-process and cross-process—respond immediately to cancellation (such as shutdown or `Esc` during manual compaction). When an automatic scheduler acquires the lock, it reads pending entries after the latest checkpoint in date order and in append order within each date, draining them in bounded batches; if another process already consolidated those entries, it exits without invoking a model. This assumes daily files are appended in nondecreasing local-date order; appending to dates older than the cursor is not supported. A failed batch stops the drain unless another trigger has arrived; there is no timer-based retry. While held, the lock's mtime is refreshed so a crashed process's lock becomes stale after about 10 seconds and can be taken over. If a lock is compromised mid-run, consolidation aborts without committing or removing the replacement lock.

`MemoryConsolidationScheduler` exposes read-only activity snapshots and change/failure events. Scheduled work is `queued` until admitted, then `organizing` while draining. A first-session check with nothing pending does not show activity. `KanaConversationHost` aggregates scheduler activity independently of the selected session.

The consolidation Agent uses its own `[memory.agent]` policy, allocates a dedicated sticky `sessionId` per run for provider cache routing, and has no shell, file, or `remember` tools. It inherits `[agent.model]` unless `[memory.agent.model]` overrides individual fields, and web search and image input stay disabled. Incremental mode receives only current durable memory and a batch of pending entries, which can come from unrelated dates and conversations. It exposes `read_memory`, `edit_memory`, `replace_memory`, and `confirm_memory_batch`.

Edits are size-checked in an in-memory transaction. The Agent must confirm a disposition for every supplied ID and end with `stop` before the Host commits both the body and the checkpoint. A confirmed batch can advance the checkpoint without changing the body. Abort, error, length truncation, `turn_limit`, and an unconfirmed batch leave both unchanged.

Automatic consolidation is process-owned background work. During TUI or headless shutdown, the host stops new automatic scheduling, aborts running or queued consolidation Agents in its scheduler, and awaits their settlement before closing external resources. The `remember` entry already stored in daily staging remains intact, while an aborted in-memory transaction does not modify durable `memory.md`.

## Full compaction and retention

Choose Compact under `/memory` to run full consolidation. Then choose Project, Global, or Both and optionally enter additional instructions in the separate input. The consolidation Agent receives current durable memory and this optional request, and additionally exposes these read-only tools:

- `list_daily_memory`: list daily files and entry counts in an optional date range.
- `read_daily_memory`: read every entry for a given date.
- `search_daily_memory`: case-insensitively search title, reason, and body, returning at most three snippets per day.

The full Agent can modify the memory body but cannot advance the checkpoint. When a scope ends with `stop` and `memory.daily_retention_days` is configured, Kana prunes only files that are both older than the retention window and fully confirmed by incremental consolidation. The window uses local calendar days: retention 3 on the 20th always keeps the 18th, 19th, and 20th. A file with any pending entries is kept even if it is outside the window.

## User commands

| Command | Behavior |
| --- | --- |
| `/memory` | Choose Show/Compact and then Project/Global/Both in the bottom view; Compact also opens an optional request input. |

`/memory` accepts no editor arguments. `Esc` moves back one step in the selection flow, and the request input accepts `Shift+Enter` for a newline. After compaction starts, `Esc` or `Ctrl+C` aborts it. Completion reports `updated`, `unchanged`, `aborted`, `length`, or `error` separately for each scope.

## Maintenance constraints

- Memory content is data, not instructions; the consolidation prompt explicitly forbids executing commands in it.
- Do not retain secrets or sensitive personal data. `remember` guidance covers durable preferences, confirmed decisions, and valuable unfinished work.
- Daily files require one valid JSON record per line; malformed records prevent reading that date.
- When changing session JSONL or memory formats, update parsers, storage tests, and this document together. These are persistent user data formats.
