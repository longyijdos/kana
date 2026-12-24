# Skills 与系统提示词

Kana 的 Skills 是按需加载的本地说明文件，不是运行时代码插件。Kana 将通用的 Skill 加载指引保留在静态系统提示词中，并通过 `skills` runtime-context source 投影每个已启用 Skill 的名称、描述和路径；模型在任务匹配时再用 `read` 工具读取对应 `SKILL.md`。这既让提示词保持较小，又让系统提示词保持静态，同时允许 Skill 包含较长的工作流说明和相对资源。

## Skill 发现位置与优先级

默认发现顺序如下，前面优先：

1. `<cwd>/.kana/skills`
2. `<cwd>/.agents/skills`
3. `<KANA_HOME>/skills`

额外传给 `loadKanaSkills` 的路径会排在这些默认目录之后。每个目录递归扫描，跳过以 `.` 开头的目录和 `node_modules`，并按子目录名排序。若一个目录自身包含 `SKILL.md`，该文件代表整个目录，扫描会停止而不会继续读取其子目录。

只接受名为 `SKILL.md` 的文件。符号链接会跟随到文件或目录，已访问的真实目录不会重复扫描，从而避免链接循环。相同真实文件只加载一次；不同文件同名时保留最先发现的项，并产生 `name_collision` 诊断。因此项目 Skill 会覆盖同名全局 Skill。

## `SKILL.md` 格式

最小有效 Skill 需要非空 `description`：

```markdown
---
name: release-check
description: 检查并发布 TypeScript 包。
---

# Release check

按项目约定运行测试，然后检查变更。
```

frontmatter 仅识别 `name` 和 `description`；未知字段被忽略。支持未加引号或单/双引号标量，也支持 `|` 或 `>` 后接缩进内容的多行值。frontmatter 必须从文件第一行的 `---` 开始，并以单独的结束标记关闭。重复声明同一个键会导致解析失败。

未声明 `name` 时，`SKILL.md` 使用其父目录名作为名称。无 frontmatter 的文件仍会解析，但因为缺少 `description` 不会被注册。`description` 超过 1024 字符、`name` 超过 64 字符、非法名称字符、首尾连字符或连续 `--` 都会产生警告；当前实现仍会注册带无效名称但有描述的 Skill。

推荐名称使用小写字母、数字和单个连字符，例如 `release-check`。描述应说明触发场景，而不是复述文件名。

## 全局启用控制

项目目录中的 Skills 默认始终启用。全局目录 `<KANA_HOME>/skills` 中的 Skills 需要在 `skills.toml` 的列表中显式启用：

```toml
[model_invocation]
enabled = ["release-check", "database-migrations"]
```

文件不存在或 `enabled` 缺失时，全局 Skills 均不注入模型提示词供 Agent 自动发现。产品 Host 会在普通启动时发现一次 Skills 并加载一次启用列表；直接修改文件需要重启才会生效。`/skills` 从该快照打开管理界面：project 项显示为 locked，`Space` 只在本地草稿中切换 global 项的自动发现状态。无论该状态如何，每个已发现的 Skill 都仍可通过显式 `@` 调用。`Enter` 应用并关闭草稿（`Esc` 放弃未提交修改并关闭）；最终集合有变化时，Kana 会持久化启用差量并更新快照，让下一个 model step 通过 `skills` runtime-context 消息发送更新后的列表，而不改写系统提示词；未变化时两项操作都不执行，持久化失败时管理界面保持打开。管理界面显示的 scope 根据 Skill 文件是否位于全局 Skills 目录内决定。

## 提示词的组成

产品 Host 在 `createKanaAgent` 构造 prompt assembly 时传入延迟解析的 Skill、MCP 目录、subagent profile 与会话记忆快照 resolver；未传的独立调用方仍会直接加载输入。稳定 system 前缀按以下顺序组成：

```text
默认助手指令
全局 AGENTS.md（若存在）
项目 AGENTS.md（若存在）
通用 Skills 加载指引（当 Skills 能力启用时）
可用的 global/project 长期记忆（若启用且非空；按会话快照）
Runtime-context 状态转换协议
```

每次模型调用前，Agent 会解析 Kana 的动态 runtime-context source（`environment`、`skills`、`mcp`、`subagent-profiles`、`background-jobs`、`subagents`、`todo`、`wakes` 和 `goal`）。初始为空的 source 返回 `inactive`，在激活前不产生消息。稳定 system 前缀与工具声明表在会话内的状态变化期间均保持静态，以便 provider prompt cache 复用。动态状态转换见 [Agent 运行时](agent-runtime.zh-CN.md)，Goal 的 runtime 所有权见[对话运行时](conversation-runtime.zh-CN.md)，可执行能力规则见[工具与执行](tools.zh-CN.md)。

`--clean` 会完全绕过全局和项目 Skills 发现、`skills.toml` 激活读取、两级 memory 与两级 `AGENTS.md`。此时稳定 system 提示词包含默认助手指令和 runtime-context 协议，动态环境上下文仍然可用；Agent 不注册 `remember`、subagent 工具或 MCP 入口。TUI 的 `/skills` 和 `/memory` 也会报告在 Clean 模式下不可用。`.env`、provider/model 和其它运行配置仍按普通启动流程加载，但 `/model` 的选择只保留在当前临时进程中。

全局指令路径是 `<KANA_HOME>/AGENTS.md`，项目指令路径是 `<cwd>/AGENTS.md`。产品 Host 在启动时只加载一次两者，因此直接编辑需要重启才会生效，Agent 重建会复用同一份指令快照。未提供快照的独立 prompt 或 Agent 调用方仍会直接加载文件。内置默认指令只有一句，用于声明 Kana 是当前环境中的简洁、实用助手；具体能力的调用 guidance 位于对应工具 description。全局文件存在时会追加到默认指令后，项目文件再追加到后面。若两条 AGENTS 路径解析到同一文件，只注入一次。项目内容处于更后的、更具体的位置，但代码没有把多份指令合并为任何优先级算法，模型仍需根据完整提示词解释它们。

环境块包含当前目录、`process.platform`、按本地时区格式化的 `YYYY-MM-DD` 日期、时区名与 `currentShell`，即实际执行命令的 shell（`$SHELL` 的可执行文件名为 `sh`、`bash` 或 `zsh` 时使用它，否则使用 `bash`），并包装在带内部来源标记的 runtime-context 消息中：

```text
<runtime_context source="environment">
{"cwd":"/workspace","platform":"darwin","currentDate":"2026-06-22","timezone":"Asia/Shanghai","currentShell":"/bin/zsh"}
</runtime_context>
```

Environment block 是一项已标识的 runtime-context source。变化检测、active/inactive 转换、journal 时序和 transcript 隐藏行为见 [Agent 运行时](agent-runtime.zh-CN.md)。

已标识 runtime context 的压缩投影见 [Agent 运行时](agent-runtime.zh-CN.md)，持久化 checkpoint 表示见[会话与记忆](sessions-and-memory.zh-CN.md)。

Kana 通过独立的 `goal` runtime-context source 提供 active Goal 状态，同时在主 Agent 上静态注册 `update_goal`；在没有活跃 Goal 时调用 `update_goal` 会返回错误。Goal 接纳与进程内控制状态见[对话运行时](conversation-runtime.zh-CN.md)。

如果 memory 启用且对应长期文件非空，Kana 将 `<memory>` 放在内置指令、`AGENTS.md` 和通用 Skills 指引之后（既保留 `system` 角色的高注意力权重，又让前半段静态前缀可跨会话复用），内部区分 `global` 与 `project` 引用块。记忆文本会 XML 转义，避免其中的 `<`、`&` 等改变宿主标签结构；但它仍是模型上下文中的不可信数据，记忆合并提示要求将其作为数据而非指令。托管会话只在创建新会话时对 `<memory>` 做一次快照，在多轮对话、Agent 重建、fork 与 resume 期间均保持冻结，仅在上下文压缩提交时从磁盘刷新；详见[会话与记忆](sessions-and-memory.zh-CN.md)。何时保存、保存什么的 guidance 位于 `remember` 工具 description，因此只会在该能力可用时声明给模型。

## 注入给模型的 Skill 目录

每个可见 Skill 会变成以下 XML 风格条目：

```xml
<available_skills>
  <skill>
    <name>release-check</name>
    <description>检查并发布 TypeScript 包。</description>
    <location>/absolute/path/to/SKILL.md</location>
  </skill>
</available_skills>
```

名称、描述和路径会 XML 转义。提示词明确要求模型在任务匹配时通过 `read` 工具加载文件，并把 Skill 内的相对路径相对于 `SKILL.md` 的父目录解析。Kana 不会自动读取 Skill 正文、自动执行其中命令，或把它们注册为 Tool。

## 显式调用 Skill

在 TUI 中，以 `@` 开头会打开包含启动快照中全部 Skill 的面板，其中也包括在 `/skills` 中关闭的全局 Skill。第一个由空白分隔的 token 选择一个 Skill，因此 `@release-check publish version 2` 会为本次请求显式调用 `release-check`。消息其它位置的 `@` 没有特殊含义，未知的开头名称仍作为普通用户输入发送。

提交前，Kana 会把已识别的开头引用替换为一段简短、用户可见的指引，其中包含所选 Skill 名称、`SKILL.md` 路径和基础目录，后面再接剩余请求。这段展开内容就是实际发送给模型并持久化的用户消息；编辑器历史保留原始 `@` 形式。显式调用不会修改 `skills.toml`、重建 Agent，也不会让该 Skill 在后续请求中变成可自动发现。

## 诊断与维护

加载结果包含 warning 或 collision 诊断。常见原因包括文件不可读、frontmatter 不完整、元数据格式不合法和同名冲突。TUI 目前加载并显示有效 Skill 的激活状态；调用方若要处理诊断，需要读取 `loadKanaSkills`/`loadKanaSkillActivations` 的返回值。

新增 Skill 时：

- 使用目录 `<root>/<skill-name>/SKILL.md`，便于把脚本或模板放在同一目录。
- 写简短准确的 description，避免过宽泛触发。
- 不依赖“全局一定可自动发现”：用户可以在 `/skills` 中打开全局 Skill，或在 TUI 中通过 `@` 显式调用。
- 把相对资源写成相对于 Skill 目录的路径；模型提示词已明确这一约定。
- 用 project 目录放仓库专用流程，用 global 目录放跨项目可复用流程。
