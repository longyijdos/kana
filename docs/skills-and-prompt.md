# Skills and the system prompt

Kana Skills are local, on-demand instruction files, not runtime code plugins. Kana keeps generic Skill-loading instructions in the static system prompt and projects each enabled Skill's name, description, and path through the `skills` runtime-context source; when a task matches, the model reads the relevant `SKILL.md` with the `read` tool. This keeps both the prompt smaller and the system prompt static while allowing a Skill to contain longer workflows and relative resources.

## Discovery locations and precedence

Default discovery order is, with earlier paths winning:

1. `<cwd>/.kana/skills`
2. `<cwd>/.agents/skills`
3. `<KANA_HOME>/skills`

Additional paths supplied to `loadKanaSkills` follow these defaults. Each directory is scanned recursively, skipping dot-prefixed directories and `node_modules`, with child directories sorted by name. If a directory itself contains `SKILL.md`, that file represents the directory and scanning stops instead of reading descendants.

Only files named `SKILL.md` are accepted. Symlinks are followed to files or directories, and visited real directories are not scanned again, avoiding link cycles. The same real file loads once; when distinct files share a name, the first wins and a `name_collision` diagnostic is emitted. Project Skills therefore override global Skills with the same name.

## `SKILL.md` format

The smallest usable Skill needs a non-empty `description`:

```markdown
---
name: release-check
description: Check and release a TypeScript package.
---

# Release check

Run the project-required tests, then inspect changes.
```

Frontmatter recognizes only `name` and `description`; unknown fields are ignored. It supports unquoted or single/double-quoted scalars and multi-line values after `|` or `>` with indented content. Frontmatter must begin with `---` on the first line and have a separate closing marker. Declaring a key twice is a parse failure.

If `name` is absent, `SKILL.md` uses its parent directory name. A file without frontmatter is still parsed, but it is not registered because it has no `description`. A description longer than 1024 characters, a name longer than 64 characters, invalid name characters, leading/trailing hyphens, or consecutive `--` produce warnings; the current implementation still registers a Skill with an invalid name when it has a description.

Use lowercase letters, digits, and single hyphens for names, such as `release-check`. Describe the trigger scenario rather than repeating the file name.

## Global activation

Skills in project directories are always enabled. Skills under `<KANA_HOME>/skills` require explicit activation in the `skills.toml` list:

```toml
[model_invocation]
enabled = ["release-check", "database-migrations"]
```

When the file is absent or `enabled` is missing, no global Skills enter the model prompt for automatic discovery. The product Host discovers Skills and loads this activation list once at normal startup; direct file changes require a restart. `/skills` opens the manager from that snapshot: project entries are locked, while `Space` toggles automatic discovery for global entries in a local draft. Every discovered Skill remains available for explicit `@` invocation regardless of this state. `Enter` applies and closes the draft (`Esc` discards draft edits and closes); if its final set changed, Kana persists the activation delta and updates the snapshot so the next model step emits the updated `skills` runtime-context message without changing the system prompt. An unchanged draft performs neither operation, while a persistence failure leaves the manager open. The manager determines scope by whether a Skill file resides under the global Skills directory.

## Prompt composition

The product Host passes lazy Skill, MCP catalog, subagent profile, and session memory-snapshot resolvers when `createKanaAgent` builds its prompt assembly; standalone callers that omit them load inputs directly. The stable system prefix uses this order:

```text
Default assistant instructions
Global AGENTS.md (when present)
Project AGENTS.md (when present)
Generic Skills loading instructions (when Skills capability is enabled)
Available global/project durable memory (when enabled and non-empty; session-snapshotted)
Runtime-context state-transition protocol
```

Before every model step, the Agent resolves Kana's dynamic runtime-context sources (`environment`, `skills`, `mcp`, `subagent-profiles`, `background-jobs`, `subagents`, `todo`, `wakes`, and `goal`). Sources that start empty return `inactive` and emit no message until they become active. Both the system prefix and the tool declaration table stay static across mid-session state changes so provider prompt caches can reuse them. Dynamic-state transitions belong to [Agent runtime](agent-runtime.md), runtime Goal ownership to [Conversation runtime](conversation-runtime.md), and executable capability rules to [Tools and execution](tools.md).

`--clean` bypasses global and project Skill discovery, `skills.toml` activation reads, both memory scopes, and both `AGENTS.md` scopes. The stable system prompt then contains the built-in assistant instructions and runtime-context protocol; dynamic environment context remains available. The Agent registers neither `remember`, subagent tools, nor MCP gateways. `/skills` and `/memory` report that they are unavailable in clean mode. `.env`, provider/model selection, and other runtime configuration still follow the normal startup path, but a `/model` selection remains local to the temporary process.

Global instructions are `<KANA_HOME>/AGENTS.md`; project instructions are `<cwd>/AGENTS.md`. The product Host loads both once at startup, so direct edits require a restart and Agent rebuilds reuse the same instruction snapshot. Standalone prompt or Agent callers that do not provide a snapshot still load the files directly. The built-in default is one sentence identifying Kana as a concise, practical assistant in the current environment; capability-specific invocation guidance belongs to tool descriptions. When the global file exists, it is appended after that default, then the project file is appended. When the two AGENTS paths resolve to the same file, it is injected only once. Project content has the later, more specific position, but the code does not merge instructions through a priority algorithm; the model still interprets the complete prompt.

The environment block contains the current directory, `process.platform`, a locally time-zone-formatted `YYYY-MM-DD` date, the time-zone name, and `currentShell`, the shell used for command execution (`$SHELL` when its executable name is `sh`, `bash`, or `zsh`, otherwise `bash`). It is wrapped in an internal source-tagged runtime-context message:

```text
<runtime_context source="environment">
{"cwd":"/workspace","platform":"darwin","currentDate":"2026-06-22","timezone":"Asia/Shanghai","currentShell":"/bin/zsh"}
</runtime_context>
```

The environment block is one identified runtime-context source. Change detection, active/inactive transitions, journal timing, and hidden transcript behavior belong to [Agent runtime](agent-runtime.md).

Compaction projection for identified runtime context belongs to [Agent runtime](agent-runtime.md); its persisted checkpoint representation belongs to [Sessions and memory](sessions-and-memory.md).

Kana supplies active Goal state through a separate `goal` runtime-context source while keeping `update_goal` statically registered on the main Agent; calling `update_goal` without an active Goal returns an error. Goal admission and process-local control state belong to [Conversation runtime](conversation-runtime.md).

When memory is enabled and its durable file is non-empty, Kana places `<memory>` after the built-in instructions, `AGENTS.md`, and generic Skills instructions (preserving the high-attention `system` role while keeping the earlier static prefix reusable across sessions), containing separate `global` and `project` reference blocks. Memory text is XML-escaped so `<`, `&`, and similar characters cannot alter the host tag structure; it remains untrusted data in model context, and the consolidation prompt directs the model to treat it as data rather than instructions. A hosted session snapshots `<memory>` once at session creation, preserves that snapshot across turns, Agent reconfigurations, forks, and resumes, and refreshes it from disk only when context compaction commits; see [Sessions and memory](sessions-and-memory.md). Guidance about when and what to remember lives in the `remember` tool description, so it is advertised only when that capability is available.

## Skill catalogue injected into the model

Each visible Skill becomes an XML-like entry:

```xml
<available_skills>
  <skill>
    <name>release-check</name>
    <description>Check and release a TypeScript package.</description>
    <location>/absolute/path/to/SKILL.md</location>
  </skill>
</available_skills>
```

Names, descriptions, and paths are XML-escaped. The prompt instructs the model to load matching files with the `read` tool and resolve paths referenced inside a Skill relative to the parent directory of `SKILL.md`. Kana does not automatically read Skill bodies, execute their commands, or register them as Tools.

## Explicit Skill invocation

In the TUI, a leading `@` opens a palette containing every Skill in the startup snapshot, including global Skills disabled in `/skills`. The first whitespace-delimited token selects one Skill, so `@release-check publish version 2` explicitly invokes `release-check` for that request. `@` elsewhere in the message has no special meaning, and an unknown leading name remains ordinary user input.

Before submission, Kana replaces a recognized leading reference with a short user-visible instruction containing the selected Skill name, its `SKILL.md` path, and its base directory, followed by the remaining request. This expanded content is the actual model-facing and persisted user message; editor history retains the original `@` form. Explicit invocation does not modify `skills.toml`, rebuild the Agent, or make the Skill automatically discoverable for later requests.

## Diagnostics and maintenance

Loading produces warning or collision diagnostics. Common causes are unreadable files, incomplete frontmatter, invalid metadata, and name collisions. The TUI currently loads and displays activation state for valid Skills; callers that need diagnostics must inspect the result of `loadKanaSkills` or `loadKanaSkillActivations`.

When adding a Skill:

- Use `<root>/<skill-name>/SKILL.md` so scripts and templates can live beside it.
- Write a short, accurate description to avoid overly broad matching.
- Do not assume a global Skill is automatically discoverable: users can activate it in `/skills` or invoke it explicitly with `@` in the TUI.
- Reference relative resources from the Skill directory; the model prompt specifies this convention.
- Put repository-specific workflows in project directories and reusable workflows in the global directory.
