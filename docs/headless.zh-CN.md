# 无头执行与 JSONL 协议

`kana exec` 在不启动 TUI 的情况下执行 Agent 任务，适合脚本、CI 和评测。默认情况下，它会执行一次完整 Agent run，其中可以包含多次模型调用、工具执行和上下文压缩。使用 `--goal` 后，prompt 会成为一个有界的进程内 Goal；Kana 会连续执行 Agent run，直到模型将其标记为 completed 或 blocked、Goal 被取消，或达到 `agent.goal_max_rounds`。

## 命令

```bash
# 执行新 session；参数会拼成一条 prompt
kana exec 修复失败的测试

# 也可从 stdin 读取 prompt
printf '总结这个仓库' | kana exec
kana exec < prompt.txt

# 恢复已有 session 后再执行一次
kana exec resume <session-id> 继续完成任务

# 在连续的 Agent run 中推进一个有界 Goal
kana exec --goal 完成并验证这项修改
kana exec resume <session-id> --goal 完成剩余工作

# 输出稳定的 JSONL 事件
kana exec --json 分析当前项目
kana exec resume <session-id> --json 继续分析

# 显式允许所有工具，无需交互审批
kana exec --allow-all-tools 完成这项修改

# 在不保存 session 的纯净模式中执行
kana exec --clean 检查当前项目

# 30 分钟后优雅取消 Agent run
kana exec --timeout 30m 完成这项修改
kana exec resume <session-id> --timeout 30m 继续任务
```

新执行和恢复执行使用与 TUI 相同的 `KanaConversationHost` 和 `ConversationRuntime`，因此共享模型、prompt、工具、session 与产品策略。其所有权和清理契约见[对话运行时](conversation-runtime.zh-CN.md)，持久化状态见[会话与记忆](sessions-and-memory.zh-CN.md)。

无头前端把启动、执行、投影和公共协议职责分开。`startHeadless` 解析输入、启动产品资源并按顺序关闭；runner 使用 fail-closed 审批提交一次 turn 或有界 Goal，同时持有外部取消监听与软 deadline。有状态 output projector 独自持有终态呈现状态，并把结果路由为 JSONL 或人类可读输出；`protocol.ts` 持有公共事件类型、schema 版本与 wire 转换。输出写入或清理失败仍对调用方可见。

Conversation runtime 关闭后，共享 Host 清理会先等待自动记忆任务结束，再关闭 MCP；准确资源顺序见[对话运行时](conversation-runtime.zh-CN.md)。此时 `remember` 条目已经写入 daily 暂存，因此取消会保留该条目，也不会提交未完成的长期记忆 transaction。

`--clean` 创建随本次进程结束即丢弃的临时 session。它仍加载 `config.toml`、`<KANA_HOME>/.env`、provider/model、OAuth 与配置的审批模式，并使用内置默认审批规则而不读取 `approvals.json`；不读取全局或项目 `AGENTS.md`、记忆、Skills 与 MCP 配置，不连接 MCP server，也不创建 session journal、session log 或 accounting 记录。`exec resume` 与 `--clean` 组合会在启动时以退出码 `1` 失败；JSON 模式会输出相应的 startup `error` 事件。纯净模式不是 sandbox 或隐私边界，内置工具和 provider 仍可能产生外部副作用。

无头模式省略 wake 工具（`schedule_wake`、`list_wakes`、`cancel_wake`）和 `delegate_user_task`。前者依赖退出后无法兑现的进程内定时器；后者需要用户在 TUI 接受并随后完成任务。`--allow-all-tools` 不会启用这两种省略的能力。其它内置工具继续使用相同的并发策略、deadline 和结果语义。普通模式会在执行开始前加载 MCP；server 失败会产生 warning，成功连接的 server 仍然可用。纯净模式完全跳过这一步。无头模式不会打开浏览器完成 MCP OAuth，因此需要交互授权的 server 应预先在 TUI 中授权。

`--timeout <duration>` 接受正整数加 `ms`、`s`、`m` 或 `h` 单位，默认不启用。计时从普通 Agent run 提交或 Goal 启动时开始，不包括此前的 prompt 解析、Host/session 装配和 MCP 启动；Goal 模式下，它会持续覆盖所有已允许的 Agent run。正常的 runtime、记忆、MCP 与 Host 清理也不计入 deadline。到时后，Kana 会优雅取消活动 Goal、Agent 及其工具，等待正常的 run 与清理边界，并保留已经写入工作区和 session journal 的工作。因此它是软 deadline：不响应取消的外部操作或清理流程可能让进程晚于指定时长才返回。

它与其它限制控制的是不同范围：

| 控制项 | 范围 |
| --- | --- |
| `kana exec --timeout` | 完整 headless run 的墙钟时间，包含所有 Goal round |
| `agent.max_turns` | 一次 Agent run 内的模型/工具回合数 |
| `agent.goal_max_rounds` | 一个 Goal 最多允许的连续完整 Agent run 数 |
| Provider 请求 timeout | 单次 provider 请求或无活动窗口 |
| 外部进程/job timeout | 进程总生命周期的硬限制；可能在优雅清理完成前中断 Kana |

## 输出与退出状态

默认的人类可读模式把 session、工具、压缩进度和未成功 Goal 的状态写到 stderr，只把最后一条助手消息的可见文本写到 stdout。Goal 模式不会把中间助手消息写到 stdout。因此脚本可以直接捕获最终答案，同时仍可在终端观察进度。模型文本写到终端前会移除控制字符；`--json` 中的文本保持为 JSON 数据。

退出码含义：

| 退出码 | 含义 |
| --- | --- |
| `0` | 普通 Agent run 以 `stop` 结束，或 Goal 以 `completed` 结束 |
| `1` | 启动/运行失败；普通结果不是 `stop`；或 Goal 以 `blocked`、`cancelled`、`round_limit` 结束 |
| `124` | `--timeout` 到时；活动 Goal 和 Agent 会先收到取消信号 |
| `130` | 收到 `SIGINT`；活动 Goal 和 Agent 会先收到取消信号 |

无头模式没有审批界面。它默认执行 `approval.mode` 与 `approvals.json` 已信任的工具；若某个工具仍需交互审批，本次 run 会以 `aborted` 结束且不会执行该工具。`--allow-all-tools` 会无条件授权 Agent 执行所有可用工具：文件工具仍使用当前用户的真实文件权限，`shell` 仍会执行真实系统命令。该选项不会隔离文件或进程，只应在受控环境中使用。

## `--json` 协议

`--json` 让 stdout 只包含一行一个 JSON object。每个事件都包含 `schema_version: 2`；调用方应按 `type` 分派并忽略不认识的附加字段。该协议由无头前端从内部事件投影而来，不直接序列化 `AgentEvent`，因此内部重构不会自动变成公共协议变化。

| `type` | 主要字段 | 含义 |
| --- | --- | --- |
| `session.started` | `session_id` | 已创建或加载 session |
| `warning` | `phase`, `message`, `server_id?` | 非致命启动警告 |
| `run.started` | — | 本次公共 headless run 已开始 |
| `model_turn.started` | `turn` | 一次模型回合开始 |
| `assistant.delta` | `delta` | 可见助手文本增量 |
| `assistant.completed` | `text`, `usage?` | 一条完整助手消息 |
| `tool.started` | `tool_call_id`, `name`, `arguments` | 工具开始执行 |
| `tool.updated` | `tool_call_id`, `name`, `partial_result` | 工具进度更新 |
| `tool.completed` | `tool_call_id`、`name`、`result`、`is_error` | 工具调用到达物理终态 |
| `model_turn.completed` | `turn`, `stop_reason?`, `usage?` | 一次模型回合结束 |
| `context.compaction_started` | token 估算与上限 | 上下文压缩开始 |
| `context.compacted` | 压缩统计与 `usage?` | 压缩 checkpoint 已提交 |
| `run.completed` | `outcome`、`usage?`、`termination?`、`goal?` | headless run、有序消息提交与后处理全部完成 |
| `run.failed` | `error`、`termination?`、`goal?` | run 因基础设施或持久化异常失败 |
| `error` | `phase`, `error` | Agent run 开始前的启动失败 |

Schema v2 将 `tool.completed` 从提交确认改为执行生命周期事件。它跟随物理完成、取消或明确的 unknown 终态，不表示工具结果已经进入 journal。因此即使已经出现一个或多个 `tool.completed`，之后的 journal 或后处理失败仍会发出 `run.failed`；需要完整持久 run 的调用方必须等待 `run.completed`。

Code Mode 只发布外层 `run_code` 的工具生命周期和结果。内部 start、update 和 end 事件在文本与 JSONL 输出中均被过滤；中间结果保留在脚本内，除非脚本选取它作为输出。

Goal 模式仍只发出一个公共 `run.started`，以及一个终态 `run.completed` 或 `run.failed`。所有内部 Agent run 的模型、助手、工具和压缩事件都位于这两个边界之间；`model_turn.*.turn` 只在各自 Agent run 内计数，因此可能重新从 `1` 开始。Goal 终态事件会在状态可用时包含 `goal`，其中有 `status`、`admitted_rounds`、`max_rounds` 和可选的 `detail`。`run.completed.outcome` 仍表示最后一次内部 Agent 结果，而 Goal 模式的进程成功状态由 `goal.status` 决定：只有 `completed` 对应退出码 `0`。

当取消由无头前端发起时，终态 run 事件会包含 `termination`。超时对应 `{ "reason": "timeout", "timeout_ms": 1800000 }`，`SIGINT` 对应 `{ "reason": "sigint" }`。成功取消的超时通常以 `run.completed`、`outcome: "aborted"` 和退出码 `124` 结束。如果 run 在取消过程中发生失败，`run.failed` 仍按失败处理，进程退出码为 `1`，但 `termination` 会记录同时发生的取消来源。

`usage` 使用 `input_tokens`、`output_tokens`、`total_tokens`，并可包含 `cache_read_input_tokens`、`cache_miss_input_tokens` 和 `reasoning_tokens`。`run.completed.usage` 是完整 headless run 中模型回合与上下文压缩的累计值，包含所有 Goal round。工具的 `arguments`、`partial_result` 和 `result` 属于显式请求的机器输出，可能包含工具处理的数据；不要把 JSONL 不加审查地上传或写入公开日志。
