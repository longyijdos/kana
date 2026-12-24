# TUI 交互

Kana 的 TUI 把共享对话行为映射为命令、焦点、controller、状态与 transcript event。Agent、session、wake、Goal 与输入投递属于[对话运行时](conversation-runtime.zh-CN.md)，终端布局和内容渲染属于[终端渲染](terminal-rendering.zh-CN.md)。

## 运行结构

`KanaTuiApp` 把 `ConversationRuntime` 与 Agent event 投影为 transcript 加一个获得焦点的 bottom component。只有 `BottomAreaController` 可以把 editor 替换为审批、picker、prompt、manager 或 content viewer；各 controller 保留自己的交互状态，并在 editor 之前优先恢复等待中的审批。

组件负责展示和本地键盘处理。终端 runtime 负责通用 `Component` 契约、高度分配、可见宽度规范化、cursor 放置和差量输出；这些机制见[终端渲染](terminal-rendering.zh-CN.md)。
## 应用生命周期

终端 runtime 先于 `KanaTuiApp` 启动；底层 raw mode、capability、repaint 和恢复行为属于[终端渲染](terminal-rendering.zh-CN.md)。App 会先在 editor 中显示初始启动 prompt，再连接 MCP server。MCP startup 和 reload 期间会启用 editor 的 [loading 显示](terminal-rendering.zh-CN.md#组件与布局)，输入为空时也会显示，移除 editor 焦点，在 transcript 中用单行 `◉ Starting/Reloading MCP servers...` 原地更新实时进度并在完成后定格为最终汇总（有 warning 时再附于下方），用 MCP 入口重建 Agent，最后恢复正常的 editor 显示与焦点。Startup 完成后会自动提交初始 prompt。`Esc` 或键盘 `Ctrl+C` 会取消 startup 或 reload，在清理完成后将该状态行原地定格为弱化的取消结果并恢复普通交互，但不会关闭可 reload 的 MCP runtime；以这种方式跳过 startup 后，初始 prompt 仍会运行。浏览器授权使用临时 URL block，并在结束后替换为最终状态。Startup 出错时会恢复 editor 焦点，保留已显示的 prompt，供用户手动编辑与提交；显式 reload 失败则会移除过期工具并恢复输入，让用户可以重试。Manager 与协议语义见 [MCP](mcp.zh-CN.md)。

`KanaTuiApp.stop()` 是幂等边界。它追加关闭状态、移除 bottom 焦点、关闭并等待 `ConversationRuntime`，等待自动记忆合并等产品清理，再关闭 MCP manager；之后才恢复终端，并按需打印累计用量和恢复命令。空闲退出与进程 signal 共用这条路径；优雅关闭中的第二次中断会先恢复终端再强制退出。

使用 `kana --clean` 时，App 不安装 MCP 生命周期或管理 controller。Transcript 与状态栏会显示临时模式，不持久化 session，退出时也不打印恢复命令。

通过 `/quit` 或空闲时的 `Ctrl+C` 发起交互退出，会在关闭前检查自动记忆活动。存在排队或整理中的任务时，显示 `No, stay` / `Yes, quit now` 确认，默认选中 `No, stay`。按 `Esc` 或选择 `No, stay` 返回 TUI；确认框中按 `Ctrl+C` 会立即强制退出。`Yes, quit now` 沿用现有取消并等待收尾的关闭流程，保留 daily 条目，不等待合并成功。进程信号和直接调用 `stop()` 不经过交互确认。

## App 与 Agent 事件

`KanaTuiApp` 订阅 `ConversationRuntime`，持有累计模型用量和可见运行状态，并把 Agent 事件映射交给 `AgentEventRenderer`。输入排序与投递由[对话运行时](conversation-runtime.zh-CN.md)定义；本文只负责其可见投影。Transcript 会在任意两个输出块之间插入一行普通空行，每个 block 只管理内部间距；同一助手消息含多个有序可见部分时，`AssistantMessageBlock` 也使用相同间距。聊天记录里的用户消息不带上下横线，使用主题强调色（`accent`）正文与加粗主题色 `❯ ` 前缀、续行与正文对齐；草稿输入区则夹在 Layout 顶部分隔线 `─` 与自身底线 `─` 之间，发送瞬间正文行会精确原地定格、不发生跳行。正文行没有左右边框，也不补齐行尾空格，方便在终端选中并复制多行文本。到期 wake 显示为 `Scheduled wake: …` 而不是人工输入，成功结果则显示为把延迟和提醒压到一行 target 的紧凑工具块：

| Agent 事件 | TUI 行为 |
| --- | --- |
| `agent_start` / `turn_start` | 在 `AppLayout` 顶部分割线上方开启或延续整轮共用的单个 `Working` 指示行，让思考、等待模型、流式回复、工具准备与连续多轮工具执行共用同一段整轮计时，不再向 transcript 插删临时块。 |
| `model_retry_start` / `model_retry_end` | 原地将当前 `Working` 活动行切换为带简短原因的实时重试倒计时（`Retrying <attempt>/<max> in <delay> · <reason>`），不新增 transcript 条目；下一次请求发出时自动恢复为 `Working`。 |
| `message_start` / `message_update` / `message_end` | 按供应商顺序创建、更新并完成可见助手块（Markdown 正文使用 `AssistantMessageBlock`，provider-hosted 动作归入 `ToolGroupBlock`）。Core thinking、流式回复与本地工具准备期间均保持分割线上方的整轮 `Working` 持续计时。 |
| `tool_execution_start` | 将对应的单工具块追加到末尾连续的 `ToolGroupBlock`（若中间隔着可见文本、用户输入或压缩标记则开启新组），并从零开始记录 running 耗时。实时运行行会先延迟 150 ms 再显现（收到部分输出、暂停、完成或中止时立即显现），让快速完成的工具直接落到终态而不闪现 running 样式；并行调用仍按 `toolCallId` 独立维护。 |
| `tool_execution_update` | 更新 `ToolCallBlock` 上保存的实时部分输出供 `Ctrl+O` 详情查看，同时保持 transcript 工具行恒定单行不抖动。 |
| `tool_execution_end` | 写入结构化结果并标记成功、失败或取消。用户中止的调用显示为已取消，而不是工具失败。 |
| `todo_state_changed` | 把完整接受快照关联到对应的实时 `todo_write` 工具块，并同步更新编辑器底部预览区的 `Plan` 清单以及 `/todo` 使用的 session 状态。 |
| `turn_input` | 对人类发起的输入（`user_input`、用户设定的定时消息与 `/tasks` 回复），先追平未展开正文并在回合边界提交渲染该消息，同时保持整轮 `Working` 持续计时；后台内部通知（`job_completion`、`subagent_completion` 与 Agent 自设唤醒）在运行期间保持静默，仅在空闲唤醒新 run 时显示去掉内部指令的精简单行 muted 提示。 |
| `context_compaction_start` / `context_compacted` | 将手动与自动压缩统一为相同的原地 `ActivityBlock` 阶段：自动压缩期间暂时隐藏布局里的 `Working` 行（整轮计时器保持运行），原地展示 `◉ Compacting context… (Esc to abort)`，完成后原地定格为 muted token 摘要并刷新状态栏 `ctx`，随后重新露出同一段 `Working` 指示行。 |
| `agent_end` | 停止整轮计时并将布局中的 `Working` 行替换为 transcript 末尾的一条 muted `Worked for …` 总耗时（正常结束且平滑正文仍在展开时，冻结计时并在原位保持 `Working` 不变，待最后字符展开完毕再直接切换为 `Worked for …`），随后在非正常结束时统一追加一条红色终态提示（`Aborted.`、provider 报错信息或 `length` / `turn_limit` 提示）。 |

实时运行与恢复历史中的连续本地工具调用统一放入 `ToolGroupBlock` 渲染，使大任务既易扫读又在主屏可见视口内保持高度稳定：相邻的只读探索调用原地聚合成单行摘要（从进行中的 warning 样式原地切换为完成的 success 样式，不增删行），进行中的工具调用始终保持单行（运行满 1 秒后露出耗时与 `Ctrl+O` 提示，避免快速命令因部分输出展开再收起而闪烁），已完成的调用收敛为带轻量结果摘要（write/edit 变更行数、`run_code` 调用工具分布、`shell` 非零退出码或转后台标记且保持完成态与工具失败分离、未聚类探索调用的范围/命中数/尺寸，以及 job/subagent/wake/MCP 查询状态与数量）和耗时的单行，近期失败调用按工具展示精简报错预览（`run_code` 的 `error.message`、`shell` 尾部输出、MCP 文本报错或缺失 job/subagent 提示），超长序列采用固定的四行窗口（首条 + 一行按类计数的中间 `… N more actions (…)` 汇总 + 保持原始调用顺序的末两条，展开统计 `run_code` 内部子调用，并标出折叠中的运行中与失败数量）。实时运行期间，`AppLayout` 在输入分割线上方维护一行整轮连续计时的 `Working` 指示行（扣除等待审批与暂停时间），整轮结束时由 transcript 末尾唯一一条 muted `Worked for …` 总耗时无缝接替。每个独立的 `ToolCallBlock` 仍可通过 `Ctrl+O` 与 `/tools` 查看完整语义化详情（例如 `view_image` 的格式/尺寸元数据或有界 artifact 取回提示），而不回退为通用 JSON。`todo_write` 调用会在 `ToolGroupBlock` 内显示为紧凑单行，同时当前 session 的未完成待办项会在编辑器状态栏下方的固定高度底部预览区实时渲染为 `Plan` 清单（空间紧张时自动收敛为单行，空列表或全部完成时自动隐藏），`/todo` 用于查看未截断的完整列表。实时事件和恢复后的 session 历史都使用持久快照，不解析紧凑工具确认。

Responses provider 的 `web_search_call`（当前来自 OpenAI Codex 与 DeepSeek V4 Flash）属于 provider-hosted 动作，不创建本地工具审批或 ToolRuntime 执行。在实时运行和恢复历史中，每次调用都渲染为紧凑单行（`Searching the web`、`Searched the web · <query>`、`Opened a web page · <url>` 或 `Searched within a web page · …`），并与相邻的本地工具调用合并进同一个 `ToolGroupBlock`：相邻的进行中或已完成 `web_search` 调用会原地聚合成单行摘要并附带最多 3 个去重搜索词/网址样本（与本地探索聚类保持分开，超过 4 条条目时仍共用中间的 `… N more actions (…)` 汇总折叠；`/tools` 与 `Ctrl+O` 仍只检查本地 `ToolCallBlock`）。单条进行中的搜索显示耗时和 `Esc to abort`；遇到中止或流错误时，Agent 会保留已完成条目不变，并将未结束的托管调用统一发布并持久化为 `cancelled` 或 `interrupted` 语义状态，TUI 则冻结计时并将 `Web search stopped` 或 `Web search interrupted` 单独保留为未聚类行（在折叠摘要中也会单独标出中断数量）。恢复历史以静态模式回放托管工具行，不启动计时器或显示 `Esc to abort`。最终回答中的供应商 Markdown 链接按正文原样渲染，TUI 不回插引用编号或追加 `Sources` 区块。

助手正文的协议状态与可视进度彼此分离：provider 和 Agent 仍会立即处理完整事件与消息，`StreamingTextPresenter` 只维护 Markdown 块当前可见的 `text` 前缀。稀疏文本 delta 会立即出现；当一次网络读取带来一批 SSE 事件时，积压内容约每 16ms 推进一次，并按 backlog 在每帧 1–12 个 grapheme 之间有界加速，消息完成后只额外提升一级用于收尾。工具调用开始、`toolUse` 消息完成、审批显示和实际执行前会先追平已经收到的正文，保证后续工具状态不会越过仍在展开的文本，同时不延迟 Agent 或 ToolRuntime。新消息或运行 reset 也会先 flush 剩余正文，因此持久化的 session 和 Agent 状态始终使用完整消息，而不是动画中的中间快照。配置 `tui.smooth_text_streaming = false` 会完全绕过该节奏控制，直接显示 provider 的最新流式快照；working 活动、Core thinking 事件、工具调用、工具结果和错误始终不参与文本节奏控制。

编辑器内部包含状态栏，只显示安静稳定的会话元数据：模型及可选推理强度（例如 `gpt-5.6-luna · max`；`none` 档位显示为 `off`）、Clean 模式标记、带微型进度条的下一轮近似上下文（`ctx ━━──────── 180k/1M (18%)`，70% 起变为 `warning`、85% 起变为 `error`）、非默认工具审批模式（`Always ask` 或高亮的 `Auto-approve`；默认的 `unless_trusted` 模式保持静默不显示）、`/goal` 活跃时的回合进度（`Goal R/N`），以及右侧 cwd 与 Git 分支（处于仓库内时显示；窄终端下会依次省略进度条与分支）；运行进度、工具执行、报错、中止与长度/回合上限都直接呈现在 transcript 中，不在状态栏重复显示。上下文百分比用可重放上下文除以 effective context limit，而不是直接展示上一轮 response 的原始 `input_tokens`；因此 system instructions 和工具 schema 会让新 session 带有非零基线。普通 provider usage 用于校准估算；包含托管搜索的响应则保留之前的干净锚点，只增加持久化输出与调用元数据，不计入临时搜索网页。恢复内容未变的会话时会从最新一条已持久化的 assistant 消息重建该干净锚点，因此百分比保持不变，而不是跳到全新的本地估算。数值在每个完整 model/tool `turn_end` 后、上下文压缩后以及 Agent run 结束时刷新。状态栏下方，编辑器利用 Layout 固定预留的底部高度承载各类预览而不推动 transcript 或分割线：依次为瞬时提示行（承载交互级报错以及 `/approval`、`Shift+Tab`、`/theme`、`/model`、`/resume` 删除结果、`/schedule`、`/jobs`、`/agents` 操作反馈与 MCP OAuth 登出等轻量反馈，几秒后自动消退或在下次按键时清除，不污染 transcript 也不打断 `Working`）、`Memory`、`Queued inputs`（标出 `next turn`、`next run` 或 `scheduled`；`scheduled` 明细只表示已经到期并正在等待的新 run）、未到期提醒的 `Scheduled · N · next HH:mm`、活跃待办的 `Plan` 清单，以及 `running` / `stopping` 状态下的 `Background · N`（`subagent · <短 ID> · <状态> · <标签>` 或 `job · <短 ID> · <状态> · <标签>`；终态记录只在 `/jobs` 与 `/agents` 中保留）。空间不足时优先保留 `Memory` 与 `Queued inputs`，必要时把 `Plan` 收拢为单行并优先丢弃靠后的预览。打开任一建议面板时会同时隐藏状态栏和所有预览行；其他底部组件替换编辑器时，输入区、状态栏和预览一起隐藏。每条完成助手消息和摘要请求都会把 provider 原始 usage 原样累计到进程总用量。Kana 不估算金额，实际费用以 provider 账单为准；`/usage` 将回合上限终止与正常完成、输出截断、中止和失败分开统计。

自动记忆合并在状态栏正下方显示单独一行 `Memory`，位于 queued input 和 Background 预览之前。它显示 `queued project`、`organizing project`，两个 scope 用 ` + ` 连接；混合状态显示为 `Memory · organizing project · queued global`。同一 scope 只要还有批次正在执行，就保持 organizing，即使其他批次仍在排队。结束的 scope 立即消失，不保留成功或失败行。异常和未正常完成的 run 通过底部瞬时提示行显示 `Memory consolidation failed · <scope> · <reason>`，不污染 transcript 也不改变前台 phase；关闭导致的取消不报错。该行跟随进程持有的任务跨 session 切换，随编辑器或建议面板隐藏，空间不足时优先于其他预览保留。

恢复 session 时，TUI 只渲染已提交的 timeline；Agent 的重建契约见[会话与记忆](sessions-and-memory.zh-CN.md)。历史 `turn_start` 不显示，`state[key="todo"]` 只补充匹配工具块而不新增行；实时 `turn_start` 只产生临时工作状态。`turn_end` 不增加 block，只更新状态栏的 context 估算；recovery 输入显示为弱化的安全恢复标记。Timeline 中的 `context_compaction` 会在原位置显示为 `Context compacted · 812k → ~430k tokens`；实时事件追加同样标记。执行 `/compact` 时，单行 `◉ Compacting context…` 会原地定格为压缩汇总或报错，不引起 transcript 高度跳动。TUI 不保留从 messages 直接重建历史的兼容路径。

## 输入与快捷方式

全局控制输入先于焦点组件处理。`Esc` 通常沿正常焦点分发流程传递，MCP startup 或 reload 期间除外：

| 输入 | 行为 |
| --- | --- |
| `Ctrl+C` | MCP startup 或 reload 期间取消 MCP startup 或 reload；其它情况下，若编辑器聚焦且有文字/图片草稿，则先清空草稿；无草稿（或编辑器未聚焦）时，若正在运行则中止本地 Shell、记忆压缩或 Agent，若空闲则发起退出（存在自动记忆任务时需要确认，确认框或关闭等待期间再次按下会强制退出）。 |
| `Esc` | MCP startup 或 reload 期间取消 MCP startup 或 reload；其它情况下，先交给当前聚焦的 modal、view、picker 或嵌套 prompt 处理，工具审批提示会将它视为“拒绝”。焦点回到编辑器后，若 Agent 正在运行则中止本次 run；空闲时不产生作用。 |
| `Shift+Tab` | 提示显示在工具审批的标题后。在无需二次确认的情况下允许当前调用，并把当前 session 设为 Never ask。队列中的工具审批随后自动通过。 |
| `Ctrl+O` | 在普通编辑器状态下打开最近一项工具调用的详情查看器；其它底部视图会消耗该输入并保持原样。`/tools` 从当前会话全部工具调用的可浏览历史中打开同一个查看器。打开期间按 `[` / `]` 切换到上/下一个工具调用，`Esc` 关闭。 |
| `!<command>` | 不经过 Agent 或工具审批，在独立的内联本地 shell 块（`$ <command>`）中直接运行并显示有界尾部输出；本地 shell 不写入 session 历史，也不进入 `Ctrl+O` 或 `/tools`。 |

可选列表、选择框与动作菜单共用一套导航约定：`Up` / `Down` 移动一项并在端点停住（不首尾循环），`Home` / `End` 跳到首项或末项，`Left` / `Right` 与 `PageUp` / `PageDown` 翻动一屏（列表保持选中项相对行位，选择框优先翻动溢出详情再翻动溢出选项）。复选框面板（`/skills` 与 `/mcp`）用 `Space` 切换本地草稿、`Enter` 应用保存、`Esc` 放弃未提交修改并关闭。破坏性或高影响操作统一使用默认否定的二次确认（默认选中 `No, ...`）：`/resume` 与 `/schedule` 用 `D` 删除条目，`/jobs` 与 `/agents` 用 `K` 停止运行中任务，MCP OAuth 退出登录先确认再清除凭据并禁用 server，`/approval` 禁用审批前同样先确认。多步向导、子菜单、确认框和从列表进入的详情视图将返回提示标为 `Esc back` 并回到上级视图；顶层列表与独立查看器按 `Esc` 关闭回编辑器。只读查看器使用 `Up` / `Down` 滚动，并用 `Left` / `Right` 或 `PageUp` / `PageDown` 翻页。

主编辑器跟在 Layout 分隔线后，和聊天记录里的用户消息采用同样的样式，不设置输入区域背景色。输入为空时，它会从 `/help` 的 slash 命令、显式 Skill 调用、prompt template 调用和已记录的输入快捷键中随机选择一项作为 placeholder；启动和每次按普通 `Enter` 后都会选择一个不同于当前条目的提示，其他重绘不会改变它。`/help` 把 Skill、prompt template 与 slash 命令显示为独立小节，面板、placeholder 和 usage 错误则复用相应的语法与描述目录。快捷键区涵盖编辑器提交与排队、多行输入、Readline 风格编辑、图片粘贴、中止、工具输出切换和本地 Shell 输入。

编辑器的移动与编辑快捷键如下：

| 输入 | 行为 |
| --- | --- |
| `Left` / `Right`、`Ctrl+B` / `Ctrl+F` | 按一个 grapheme 左右移动。 |
| `Home` / `End`、`Ctrl+A` / `Ctrl+E` | 移动到当前显式逻辑行的行首/行尾。 |
| `Alt+B` / `Alt+F`、`Alt+Left` / `Alt+Right`、`Ctrl+Left` / `Ctrl+Right` | 按一个 Unicode 单词向前/向后移动。 |
| `Up` / `Down` | 先在软换行或显式换行之间移动，到输入边界后再进入历史记录。 |
| `Ctrl+P` / `Ctrl+N` | 选择当前面板的上一/下一条建议，或直接浏览输入历史。 |
| `Backspace` / `Delete`、`Ctrl+H` / `Ctrl+D` | 删除前一个/后一个 grapheme。 |
| `Alt+Backspace`、`Ctrl+Backspace` | 删除前一个 Unicode 单词并保存到 kill buffer。 |
| `Ctrl+W` | 按空白分隔删除前一个词并保存到 kill buffer。 |
| `Alt+D`、`Alt+Delete`、`Ctrl+Delete` | 删除后一个 Unicode 单词并保存到 kill buffer。 |
| `Ctrl+U` / `Ctrl+K` | 删除光标到当前逻辑行行首/行尾的内容并保存到 kill buffer。 |
| `Ctrl+Y` | 粘回最近一次 kill 命令删除的内容。 |

在 macOS 上，`Option` 是物理上的 `Alt` 键。终端将 Option 作为 Alt/Meta 上报（传统 `Esc` 前缀或增强键盘协议）时这些快捷键可用；如果终端直接把 Option 组合转换成可打印 Unicode 字符，Kana 会继续把它当作普通文字输入。

编辑器支持多行输入、最多 5 个可见行、历史记录（最多 100 条）、bracketed paste、slash 补全、显式 Skill 补全和 prompt template 补全。启用 `tui.collapse_long_pastes` 时，达到 1,000 个 grapheme 的 bracketed paste 会在主编辑器和 slash 命令文本提示中显示为弱化的 `[Pasted N chars]` 原子项，提交内容和历史记录仍保留完整原文。按字符、按词、逻辑行边界和 kill 操作都会保持折叠粘贴块的原子性；kill buffer 同时保留折叠元数据，因此 `Ctrl+Y` 会恢复折叠项，而不是展开它的原始文字。关闭配置后恢复完整显示和逐 grapheme 编辑。

空闲时 `Enter` 正常提交。Run 进行中时，`Enter` 尝试把输入交给当前 run，`Tab` 则排到后续 run；准确的 steering、defer 与 FIFO 规则见[对话运行时](conversation-runtime.zh-CN.md)和 [Agent 运行时](agent-runtime.zh-CN.md)。空闲时普通输入的 Tab 不提交，打开建议面板时则补全选中项；支持的终端中，`Shift+Enter` 插入换行。以 `/` 开头会打开内置命令面板，以 `@` 开头会打开完整 Skill 面板，以 `:` 开头则打开类型独立的 prompt template 面板；三者最多显示 10 项并随选择滚动。已识别的 `@<name> <request>` 会展开为一段包含所选 Skill 路径的用户可见指引，后面接实际请求；编辑器历史仍保留原始形式。完整的模板调用会在进入普通消息、history 和 queue 链路前展开。未知 slash、未知 Skill、未知冒号输入和单独的 `!` 会作为普通模型消息发送。Skill 调用见 [Skills 与系统提示词](skills-and-prompt.zh-CN.md#显式调用-skill)，模板文件格式与参数规则见[配置与安装](configuration.zh-CN.md#prompt-templates)。

Background Job 和 Subagent completion 与其它 runtime 输入共用 queued-input 投影；投递、合并与确认语义见[对话运行时](conversation-runtime.zh-CN.md)。运行中的条目也会出现在编辑器的 `Background` 预览里，但不会改变该生命周期。`/jobs` 与 `/agents` 查看当前 session 任务时不消费终态结果；用 `K` 停止活动 Job 或 child 会抑制自动唤醒的 completion，并在下一次 turn 通过 `runtime_notice` 一次性告知主 Agent。

`/goal <objective>` 启动进程内 Goal 的第一次 run。TUI 把后续 round 显示为弱化 continuation 标记，不显示逐轮完成通知，并允许用 `Esc` 或 `Ctrl+C` 取消。接纳顺序、终态更新、round 上限、session 切换行为和 runtime-context 投影由[对话运行时](conversation-runtime.zh-CN.md)定义。

一条输入最多可附加 10 张图片。编辑器只显示附件数量、尺寸和编码后大小，不显示图片字节；输入文本为空时，Backspace 会移除最后附加的图片。在 macOS 上，`Ctrl+V` 从系统剪贴板读取图片；剪贴板没有图片时直接报错，不会退回文本粘贴，因为普通终端文本仍使用 `Cmd+V`。`/image <path>` 是跨平台的路径方案，只附加图片而不立即提交。相对路径从 Kana 当前工作目录解析，也支持带引号路径、`~/…` 和 `file://` URL。路径属于 Kana 实际运行的主机，因此 SSH 场景应填写远端路径；WSL 即使不能读取图片剪贴板，也可以使用 `/mnt/c/Users/me/Pictures/image.png` 这类 Windows 挂载路径。图片会在附加前解码并规范化：最长边最多 2048 像素且不会放大，JPEG/PNG/WebP 保持为供应商可接受的对应格式，其他可解码格式转为 PNG，编码后的结果不能超过 10 MB。

| Slash 命令 | 行为 |
| --- | --- |
| `/help` | 在底部只读视图中打开命令和快捷方式。 |
| `/btw [question]` | 发起临时旁路提问；不带问题时重开最近一次运行中或已完成的回答。 |
| `/clear` | 清空 transcript 与编辑器，不删除会话。 |
| `/new` | 新建空会话并重建 Agent。 |
| `/fork <prompt>` | 从当前 Agent 历史创建分叉会话后发送 prompt。 |
| `/resume [id]` | 恢复或删除已保存的会话。 |
| `/skills` | 管理全局 Skill 的自动发现状态并重建 Agent 系统提示词；所有 Skill 仍可通过 `@` 显式调用。 |
| `/mcp [reload]` | 管理 MCP server 开关并在选择变化时 reload，或传入 `reload` 立即重新连接已启用 server。 |
| `/schedule` | 查看、添加、刷新或删除当前 session 的进程内一次性或周期定时器。 |
| `/jobs` | 管理当前 session 拥有的 Job：刷新、查看不消耗游标的输出尾部，以及停止活动 Job。Agent 运行期间同样可用；TUI 查看和停止不会确认终态完成。 |
| `/agents` | 查看角色卡 profile，检查当前 session 的 child transcript，刷新或取消活动 subagent；主 Agent 运行期间同样可用。 |
| `/goal <目标>` | 在有界的连续 Agent run 中持续推进一个目标。 |
| `/todo` | 打开当前 session 的 todo 列表和状态计数。 |
| `/tools` | 浏览当前会话的全部工具调用，并可任意打开其中一个的详情查看器。 |
| `/image <path>` | 将本地图片路径附加到编辑器，但不立即提交。 |
| `/approval` | 临时更改当前 session 的工具审批模式；选择 `Never ask` 需要二次确认。 |
| `/model` | 依次选择供应商、模型以及模型支持时的推理强度，保存配置并热切换当前 Agent。 |
| `/theme` | 选择内置或自定义 TUI 主题，即时切换界面配色与代码高亮，并持久化配置。 |
| `/memory` | 在底部选择操作和 scope；具体语义见[会话与记忆](sessions-and-memory.zh-CN.md)。 |
| `/compact` | 不发送用户消息，直接压缩当前对话上下文。 |
| `/usage` | 在底部选择统计范围，再打开对应的 API 用量。 |
| `/quit` | 无参数时发起退出，存在自动记忆任务时需要确认；带参数时作为普通 prompt。 |

`/usage` 会让 token 标签、数值和比例条保持稳定列位。Runs 区域把 main、subagent 和自动/手动 memory usage 分开；按模型明细会显示 token 总数，并根据当前可见数据动态计算数字列宽，因此更大的次数、token 总数或更长的模型名不会推动相邻数值错位。各类 outcome 仍保持紧凑的单行摘要，底部视图较窄时可能被截断。

Clean 模式中 `/skills`、`/mcp`、`/memory`、`/agents`、`/fork` 和 `/resume` 保留为可发现命令，但执行时会显示明确的不可用错误。Skill 发现被完全绕过，因此以 `@` 开头不会出现匹配建议或调用展开。`/usage` 仍显示 Session、Project 和 Global 三个选项；选择 Session 会显示不可用错误，另外两个范围仍可读取历史汇总。`/new`、`/schedule`、`/jobs`、`/goal`、`/todo`、`/image`、`/approval`、`/compact`、`/model`、`/theme` 和本地 Shell 可在临时会话内使用。`/schedule` 消息、Job 与 `/goal` 控制状态也只存在于当前进程。`/todo` 读取进程内列表，`/model` 和 `/theme` 不写回配置文件。

## 临时旁路提问

`/btw <question>` 通过共用的同前缀纯文本回合（`runPrefixedTextTurn`）发起一次临时查询，在设置 `toolChoice: "none"`（保持工具与托管搜索声明不变以保缓存，同时禁止调用函数工具与托管搜索）的前提下精确复用主 Agent 最新的稳定前缀（`model`、`system`、`tools`、`webSearch`、`imageInput`、`parallelToolCalls`、经 checkpoint 投影的消息及上下文／输出上限），从而直接命中当前对话的 provider prompt cache。旁路指令（要求基于已有上下文直接作答，禁止继续主任务或调用／模拟工具，包括输出 DSML 工具调用标记）与用户问题合并在末尾追加的 user 消息中，不修改 `system` 或清空 `tools`；查看器中仅展示用户问题与助手回复。该查询不执行任何工具——若某 provider 仍误发 `toolUse`，则在同前缀后追加错误工具结果重试一次，重试耗尽时显示失败而非 `Done`（`length` 则标记为 `Truncated`）——也没有 inbox 投递、journal、session 绑定或产品提交回调。它复用主 Agent 已有的 checkpoint 或摘要，不生成新摘要，也不会改变主消息或 checkpoint、写入 session transcript，或 steer 当前 run。Clean 模式支持相同交互。

BTW 用流式 `ContentViewer` 替换编辑器，上方主 transcript 继续更新。Up/Down 滚动，Left/Right 与 PageUp/PageDown 翻页，Home/End 跳转。输出默认跟随底部；Up、Left、PageUp 或 Home 暂停跟随，End 恢复。Esc 隐藏查看器但不取消请求，`/btw` 重开同一查看器并保留滚动状态。同一时间只能运行一个 BTW 请求；运行中拒绝新问题，结束后新问题替换原 slot。请求错误留在 BTW 查看器内。切换 session 会清空 slot 并取消请求；关闭应用时也会等待取消完成。

审批保留现有焦点策略：BTW 可见时审批等待。Esc 优先恢复待审批视图，其次恢复编辑器；处理审批后通过 `/btw` 手动重开 BTW。

## 控制器与焦点

`KanaTuiApp` 是装配和路由层。它的构造契约按启动、对话、Skill、审批、UI、记忆、用量、模型、MCP、诊断和生命周期能力分组，因此控制器只接收自己使用的边界。独立 controller 持有各自的交互状态机：

- `BottomAreaController` 是改变底部组件与焦点的唯一边界。视图仅在自己仍持有可见底部时恢复动态 fallback，避免过期的关闭操作覆盖更新的视图。fallback 会优先解析为等待中的审批提示，否则才是编辑器。
- `StatusProjectionController` 持有活动 run 状态、进程用量总计、context 占用和 editor 状态更新。`InteractionErrorReporter` 将交互级报错与轻量 UI 反馈统一路由到底部瞬时提示行（位于编辑器或活动 overlay 下方）而不写入 transcript，只把 run 级终态错误追加到 transcript；对话 run 和辅助执行流程各自持有自己的终态阶段（包括 `Error`）。
- `ContextCompactController`、`ImageAttachmentController`、`McpOAuthStatusController`、`ModelSelectionController` 和 `InformationViewerController` 持有各自的异步或多步 UI 状态，App 只负责启动流程或路由事件。

- `McpLifecycleController` 统一处理会话可见后的首次 MCP startup和后续 MCP reload，持有活动操作的取消 signal、追加式生命周期输出以及输入禁用与恢复状态；工具集合变化时只通过回调请求 App 重建 Agent。
- `QueuedInputController` 保存当前 run 输入的 optimistic preview，并用既有 `MessageId` 与权威 runtime snapshot 对齐。它只持有显示标签和 preview 状态；queue lane、投递顺序、scheduled metadata 与取消语义见[对话运行时](conversation-runtime.zh-CN.md)。
- `ScheduledMessageManagerController` 展示 `/schedule` 当前 session 的定时器快照，不包含 pending 输入。创建时先选择一次性或周期，再选择预设或自定义间隔并输入消息；周期行在下次时间旁显示 `every Nm`，删除定时器不撤回排队消息。Controller 负责多步添加、刷新与删除流程。它持有列表排序、标签、快捷键和焦点恢复；timer 身份、取消、到期投递与 queue gate 见[对话运行时](conversation-runtime.zh-CN.md)。
- `BackgroundJobManagerController` 用 `/jobs` 打开面板，并在 Job 状态变化或按 `R` 时刷新。它会保持选中项稳定、显示不消耗游标的输出尾部、按 `K` 经确认后停止活动 Job（通过下次 turn 的 `runtime_notice` 告知用户取消，而不确认已处于终态的 Job），并在面板通过 `Esc` 关闭前阻止 pending run 启动。
- `SubagentManagerController` 用 `/agents` 打开面板，重新加载 profile 诊断、保持 run 选中项稳定、预览当前进展、用 `Enter` 按需打开 child 快照（`Esc back` 返回列表），并按 `K` 经确认后停止活动 child。详情与预览共用 Markdown 回复和工具状态/目标行，省略 thinking 与工具输出；快照生命周期见[子代理](subagents.zh-CN.md)。Child 状态变化会刷新视图，但不消费结果。
- `BackgroundActivityController` 绑定当前 session 的 Background Job 与 Subagent 管理器，把运行中或停止中的 Job 与 Subagent 投影为 `Background`，并在任务开始或结束时刷新。它在 session 切换时重新绑定，无活动任务时不渲染任何行，也绝不确认、取消或改变所显示的任务。
- `MemoryActivityController` 只订阅一次 host 范围的自动记忆活动源，把排队和整理中的批次投影到编辑器，并通过交互错误通路显示失败；它不随 session 切换重新绑定，也不改变 scheduler 行为。
- `SlashCommandController` 统一完成 slash command 路由和参数校验；需要多步输入的命令再交给 `SlashCommandOptionsController`，App 不维护命令分发表。
- `ToolApprovalController` 调用 Agent 的 `beforeToolExecution` 钩子，并在每次调用前及每个排队请求显示前读取当前有效审批模式。`/approval` 或审批界面 `Shift+Tab` 设置的临时覆盖只作用于当前选中的 session；new、fork、resume 或进程退出会恢复 `config.toml`，且不会写入 session journal 或审批文件。在审批中按 `Shift+Tab` 会设置 Never ask 并允许当前调用，队列中的调用随后自动通过。同时到达的 main 与 child 请求会带准确 Agent 身份进入一条 FIFO 队列；child 审批标题使用对应的 profile 名，取消时只移除对应请求。编辑器可见时，审批选择框会替换它；如果另一个底部视图正在显示，审批会保持等待并仍触发配置的审批通知，关闭该视图后再显示审批。审批提示复用全保真工具详情，因此 write 内容、edit 的替换前后文本、shell 命令和 MCP/自定义工具参数都会完整保留，并通过详情分页恢复，而不是在渲染前被摘要化。`mcp_call` 审批从入口 envelope 读取 server ID 与远端工具原名，并显示格式化完整嵌套参数，长参数沿用详情分页；它们不提供持久信任选项。选择“拒绝”或按 `Esc` 会中止发起请求的 run，选择 always 仅把 shell 命令加入精确白名单。
- `SessionLifecycleController` 统一协调 new、fork、resume 后的 transcript、焦点、context 状态和 MCP 能力刷新；其内部的 `SessionOverlayController` 持有会话列表，删除由 `D` 触发并经过共用的默认否定确认框完成。picker 按活动时间由新到旧列出当前工作区的其他会话，每行显示最近活动时间，而不再显示创建时间或模型。当前没有 session 时（例如 `kana resume` 启动时的选择器），恢复失败会报告错误并重新打开选择器，而不是落入一个不会保存的对话；此时取消选择器会退出。
- `SkillManagerController` 用 global Skill 列表替换编辑器。`Space` 只修改本地草稿，`Enter` 应用保存，`Esc` 放弃未提交修改并关闭；有变化的草稿只持久化一次，并用原消息历史重建一次 Agent，未变化则直接关闭。持久化失败时视图保持打开。
- `McpServerManagerController` 用已配置 MCP server 的 checkbox 替换 editor。`Space` 只修改本地草稿；选中 OAuth HTTP server 时，`A` 打开认证子菜单，可授权、重新授权或退出登录，进行中的浏览器授权可用 `Esc` 中止。浏览器授权 URL 与其终态写入 transcript；退出登录需先确认，确认后会清除凭据、立即持久化禁用该 server 并通过底部瞬时提示行反馈结果。返回列表后，`Enter` 应用草稿切换，`Esc` 放弃未提交的勾选修改；已持久化的选择变化或已启用 server 的凭据变化会触发一次完整 runtime reload。持久化失败时视图保持打开。组件显示 server ID、transport、OAuth 状态，以及 stdio 的完整命令行（`command` 加 `args`）或 HTTP URL，但不会接收环境变量、HTTP headers 或 token。
- `SlashCommandOptionsController` 用可取消的多步提示收集 slash command 选项。`/usage` 可选择 session、project 或 global；`/memory` 依次选择操作和 scope，Compact 再使用独立 `TextPrompt` 接收可选 request；`/approval` 可选择 Always ask、Ask unless trusted 或 Never ask，最后一项使用与删除会话相同的默认否定二次确认；`/model` 先选择 provider 与 model，再显示该模型 metadata 声明的 reasoning efforts。没有 reasoning metadata 的模型会跳过最后一步，`none` 显示为 `Off`。选项不通过 editor 参数传入，嵌套步骤中的 `Esc` 返回上一步。
- `/model` 只在空闲时完成切换。Kana 保留当前消息和 context checkpoint，先根据新的 `[agent.model]` 选择构造候选对话 Agent；普通模式再只原子保存有变化的 provider、name 和可选推理强度，已有 `max_output_tokens` 与 `context_limit` 保持不变。Clean 模式只更新当前 Host 的已校验进程内配置。全部成功后才替换当前 Agent，并同步状态栏中的模型和推理强度。构造或持久化失败会保留旧 Agent 和旧配置并显示交互错误提示。`/model` 永远不会修改 `[memory.agent]` 配置或其 scheduler，因此记忆压缩在自身未覆盖的模型字段上会跟随该切换。普通模式的选择会成为后续新建、分叉和恢复对话会话的配置；Clean 模式只覆盖当前进程中的后续对话 Agent，且不产生逐次 accounting 记录。
- `/compact` 不接受参数；它只在空闲时强制压缩当前对话上下文，不发送用户消息。
- `ContentViewerController` 用可滚动的只读内容替换底部组件，包括帮助、用量、记忆和工具详情；transcript 仍保持渲染。工具查看器在编辑器状态下打开最近一次工具调用，且任意 ToolCallBlock 都可以打开——输出很短、没有 result、正在运行/已取消、read，以及 custom/unknown 工具一律可查看，不依赖 expandability 或宽度。`[` 和 `]` 在上一个/下一个工具调用之间切换；导航直接在底部原位替换查看器，保持焦点、不触碰编辑器，每个工具都获得一个从顶部开始的新视口。关闭时优先恢复正在等待的审批，否则恢复编辑器。
- `ToolHistoryController` 支撑 `/tools`：把当前 transcript 中的每个 ToolCallBlock 快照成一个小型选择器，最新在前（每个工具一行：标题加 schema 已知的摘要）。成员资格不依赖 expandability、终端宽度、紧凑渲染状态或 resize——列表在打开时固定，选择始终落在同一个稳定 `toolCall.id` 上。`Enter` 直接打开与 `Ctrl+O` 快路径相同的工具详情查看器，中间不恢复编辑器；`[` / `]` 导航保持 transcript 时间线顺序，从选中哪个工具开始都成立。在详情中按 `Esc` 返回原选择器快照并保留选中项（`Esc back`）；在选择器中按 `Esc` 才关闭回编辑器。只浏览当前会话，不存在跨会话历史。
- `LocalShellController` 使用独立的 `LocalShellBlock` 渲染用户发起的本地 shell 运行，不触发审批，也不纳入 session 工具历史。
- `MemoryCompactController` 运行可中止的全量记忆合并并在 transcript 中写摘要。

运行期间，`/quit`、`/help`、`/btw`、`/todo`、`/tools`、`/usage`、`/image`、`/schedule`、`/jobs` 和 `/agents` 仍可使用。`/help`、`/usage` 及只读查看器会保留当前 Agent run phase；`/image` 只把图片附加到编辑器草稿，供后续排队输入使用；`/schedule` 管理定时器，不影响 pending 输入或中断当前 turn；`/tools` 打开时会固定当前工具历史快照；`/jobs` 与 `/agents` 可查看或停止当前 session 的任务而不消费已处于终态的结果。`/clear`、`/new`、`/fork`、`/resume`、`/skills`、`/mcp`、`/goal`、`/approval`、`/model`、`/theme`、`/memory` 和 `/compact` 会显示不可用错误，而不是静默忽略。打开底部视图时会切换焦点；关闭后优先恢复正在等待的审批，否则回到编辑器。审批到达时不会抢占当前底部视图。

## 通知

配置的 notification backend 决定输出方式。`auto` 依次探测 Kitty、iTerm、Ghostty 和 VTE，最后回退 bell；显式 `off` 不发送通知。通知文本会移除控制字符并折叠空白，OSC 777 还会替换分号。普通 Agent 完成与需要审批可以分别配置。

Markdown、hyperlink、LaTeX、Mermaid、工具 block、详情渲染、可见宽度规则与重绘约束见[终端渲染](terminal-rendering.zh-CN.md)。
