# 会话与记忆

Kana 将可恢复的对话历史与跨对话记忆分开存储：会话保存完整 `Message` 历史，记忆保存经压缩的长期参考信息。两者均按工作区隔离；全局记忆是唯一跨工作区的数据。

本文档负责持久化 session 与 memory 的格式、恢复、artifact 和保留策略。活动 session 资源的所有权与 session 切换见[对话运行时](conversation-runtime.zh-CN.md)；Agent 的模型上下文投影和压缩循环见 [Agent 运行时](agent-runtime.zh-CN.md)。

## 工作区标识

会话和 project 记忆共享相同的工作区编码：先将 `cwd` 转为绝对路径，去掉开头的路径分隔符，再把路径分隔符和 `:` 替换为 `-`，最后用 `--` 包裹。它是稳定的目录名，不是加密或安全边界。

```text
cwd: /Users/alice/project
  → --Users-alice-project--
```

因此同一解析后路径的会话和 project 记忆会放到相应的同名目录；不同路径相互隔离。

## 运行时日志

运行时日志使用同一工作区编码，路径为：

```text
<KANA_HOME>/logs/<encoded-workspace>/<session-id>.jsonl
```

每行是一个分级 JSON 记录，包含时间、级别、稳定事件名、session ID 和安全的元数据。session 是日志文件边界：恢复同一 session 会追加原文件，`/new`、`/fork` 或恢复另一 session 会写入新文件。日志不是会话历史，不保存 prompt、助手文本、完整工具参数或输出；其配置和级别见[配置与安装](configuration.zh-CN.md)。失败记录可能包含错误消息及原因；分享本地日志前请先检查。

Clean 模式仍在进程内分配 session ID 供 runtime 关联状态，但使用 no-op logger，不创建上述日志文件。

## 会话

会话持久化实现位于 `src/kana/session/`：`format.ts` 定义并校验 V8 记录与 checkpoint 转换，`journal.ts` 维护追加顺序、通用 `state` 条目和中断恢复状态机，`ownership.ts` 提供跨进程单写者锁，`repository.ts` 负责创建、查找、读取、尾部修复和删除。内部与跨层调用方都通过 `session/index.ts` 的稳定领域导出使用这些能力。存储外围的活动产品资源与领域会话状态切片（`todo`、`user-tasks`、`background-jobs`、`subagents`、`wakes`、`goal`）由[对话运行时](conversation-runtime.zh-CN.md)所述的 hosted-session registry 持有。

会话文件位于：

```text
<KANA_HOME>/sessions/<encoded-workspace>/<safe-created-at>_<uuid>.jsonl
```

创建会话只在内存中生成 UUID、创建时间、工作目录和可选父会话路径。文件在第一次有消息需要追加时才创建；空会话不会出现在 `/resume` 列表中。provider 与 model 始终是运行时状态：会话存活期间可以切换模型，因此 header 不记录二者。

Clean 模式不向 session repository 注册 journal，因此当前对话只保留在内存中，也不会创建 session 文件。其命令可用性与临时资源生命周期见[配置与安装](configuration.zh-CN.md)和[对话运行时](conversation-runtime.zh-CN.md)。

### JSONL 格式

新 session 的第一行是版本为 8 的 header，后续是带明确边界的 turn journal。正常运行使用 `kind: "agent"`；分叉初始历史和内部批量导入使用 `kind: "snapshot"`：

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

Header 还可包含可选的 `parentSessionPath`、`cacheAffinityId`（fork 时继承祖先的 `cacheAffinityId ?? id`，使分叉会话保持 provider prompt-cache 亲和性）和 `memoryPrompt`（会话创建时快照的 `<memory>` 块）。`context_compaction` 记录同样可携带 `memoryPrompt`，在压缩提交时从长期 `memory.md` 刷新（记忆被清空时记录为 `""`）；加载会话时以 `header.memoryPrompt` 为初始值，并按后续每条带有 `memoryPrompt` 的压缩记录更新有效记忆快照。

用户消息和工具结果消息都可以包含 `images`；每一项保存 `mimeType`、原始 base64 `data`、`width` 和 `height`。图片字节以内联方式保存，而不是引用外部文件，因此即使源文件或剪贴板之后变化，用户附件和 Agent 发起的视觉观察仍然自包含。工具的结构化 `result` 只保存元数据，不重复图片字节。代价是 JSONL 会增大——base64 还会在规范化后的图片大小上增加编码开销——图片较多的会话可能明显占用空间。上下文 token 估算使用 32 像素图片 patch，不按 base64 长度计算。加载时会对两种 role 拒绝格式错误的图片数组、不支持的 MIME 类型、非字符串数据，以及非正整数尺寸。

动态 prompt 状态以内部 user-role 消息持久化，`provenance.kind` 为 `"runtime_context"`，并带有非空 `source`。每次变化后的已标识状态都会追加写入 JSONL；恢复后的 TUI 历史会隐藏这些内部消息。Active/inactive 转换与模型上下文投影见 [Agent 运行时](agent-runtime.zh-CN.md)。

每条 `state` 记录保存一个具名会话状态切片（`key`，与其 `runtime_context` source 一致）的完整快照；若由 turn 内工具调用触发，则附带 `toolCallId` 及可选的 `parentToolCallId`。Session 持久化层本身与具体领域无关：加载时将所有 `state` 条目重放为按 `key` 聚合的最新值，并由各切片在恢复边界做 schema 校验。共有六个会话状态切片使用这套机制：持久型的 `todo`（fork 时继承）与 `user-tasks`（启用用户任务时在 resume 中还原，fork 不继承），以及进程绑定易失型的 `background-jobs`、`subagents`、`wakes`（仅限 Agent 自建 wake）与 `goal`（不复活，用于在 resume/fork 时生成准确的失效同步）。对于 `todo_write` 工具提交，journal 会在紧凑工具结果写入前同步写入 `state[key="todo"]`；若在两者之间中断，恢复可确定性补写成功确认，而未完成的外层 `run_code` 会保留已接受的 todo 状态并恢复为 unknown。会话文件一旦创建，turn 间的状态变更（如空闲时后台 Job 退出或用户完成 `/task`）也会直接追加写入，同时保留未触及空会话的惰性建文件语义。Clean 模式维持相同的内存状态变化，但不写 JSONL。

工具结果策略可以追加另一类内部 user-role 消息，其 `provenance.kind` 为 `"tool_result_policy"`，并带有非空的策略 `source`。它在完整 sibling 工具结果组之后写入 journal，并在下一次模型请求前重放。恢复 session 时会保留它以维持模型上下文连续性；由于它不是人类输入，恢复后的 TUI 历史和自动 session 标题都会忽略它。

工具消息还可以带 `durationMs`，保存 Runtime 记录的有限、非负执行耗时，不受结构化 result 保存策略影响。没有该字段的旧消息仍然有效。计时边界见 [工具](tools.zh-CN.md#调用管线)。

超大的文本工具结果在消息中保留有界 `content` 预览和 `artifact: { kind: "text", locator, byteLength }`。能复制且能 JSON 序列化、序列化后 UTF-8 大小不超过 128 KiB（131072 字节）的 `result` 会完整、独立地保存在同一条 JSONL 消息中。超限、无法序列化或被自定义策略显式排除的 result 会整份省略。对话 Agent 与 subagent 的完整 UTF-8 文本统一存放在工作区共享 blob 池中：

```text
<KANA_HOME>/artifacts/<encoded-workspace>/blobs/<uuid>-<safe-stem>.txt
```

全部受管 artifact 目录均使用仅 owner 可访问的 `0700`，文件使用不可预测名称、exclusive no-follow 创建和 `0600`；建议文件名会缩减成不能穿越目录的安全 stem。绝对 locator 可直接交给现有 `read` 与 `grep` 工具，同时结构化 artifact 元数据让恢复和生命周期代码无需解析模型可见 notice，就能校验归属与字节长度。恢复后的 TUI 历史优先显示保留的 result；result 缺失时，artifact 元数据提供紧凑的已存储输出摘要，只在展开式查看器中显示 locator。artifact 文本可能包含原本会进入 session 的同等敏感工具输出，因此该目录属于私有用户数据，并不是通用文件管理器。Clean 模式使用惰性创建的进程级临时目录，在该托管 session 被替换或关闭时删除，不创建上述持久路径。

压缩不会从 session JSONL 删除原始图片。生成摘要时传入图片字节还是只传元数据，取决于当前模型的图片能力，详见 [Agent 运行时](agent-runtime.zh-CN.md)。

每条记录的 `parentId` 必须指向紧邻的前一条时间线记录；加载仍按文件顺序进行，不根据 `parentId` 重放分支。message record 外层的 `id` 用于标识 journal entry 并维护时间线顺序，`message.id` 则在 Agent event、inbox 移动、持久化、重放和 fork 之间标识同一条逻辑消息；它们属于不同的身份域。每条消息都必须带可辨识的 `provenance`，同一 session 会拒绝重复的逻辑消息 ID。同一时刻最多有一个打开的 turn，`turn_end.turnId` 必须匹配它。终态可以是 Agent 的 `stop`、`length`、`aborted`、`error`、`turn_limit`，恢复生成的 `interrupted`，或快照的 `snapshot`。

压缩记录的 `reason` 可以是自动阈值触发的 `threshold`、provider 超限恢复的 `provider_limit`，或 `/compact` 触发的 `manual`。记录的物理位置表示压缩何时发生，`coversThroughId` 则指向摘要实际覆盖的最后一条 message，因此两者可以不同。例如 marker 写在 `m4` 后但 `coversThroughId = m2` 时，恢复给模型的 projection 是 `summary + m3 + m4 + 后续消息`。生成摘要时会排除 runtime-context 消息；checkpoint 边界上每个 source 的最后状态只有仍 active 时才会在摘要后重新投影，边界后的全部转换保持原顺序。被覆盖的旧状态和 inactive 转换会与其它被覆盖原始消息一起退出模型输入。所有原始 message 仍留在 JSONL 中，TUI 也能按原顺序显示完整的用户可见历史。

后续压缩会带可选 `baseCompactionId` 指向上一个 checkpoint，并把旧摘要与新覆盖消息合并成一份新的累计摘要。`usage` 可保存该次摘要请求的模型用量。加载时会验证 `coversThroughId` 和 `baseCompactionId` 只引用已出现的记录，然后同时派生完整 `messages`、完整 `timeline` 和最后一个 `contextCheckpoint`：Agent 使用 messages/checkpoint，TUI 历史只消费 timeline。assistant 消息会把 provider usage 原样保留在 JSONL 中，因此恢复时 Agent 能从最新一条干净响应重建上下文估算锚点；若该响应早于当前 checkpoint 或包含 hosted tool，则忽略该锚点。

运行时只读取 V8，不包含旧于 V8 的兼容分支。`/fork <prompt>` 创建新会话，将源 session 文件路径写入 header 的 `parentSessionPath`，继承源会话的 `cacheAffinityId`（`source.cacheAffinityId ?? source.id`）与当前 `memoryPrompt`，并把继承的消息、当前累计 checkpoint 与可继承的会话状态（`todo`）写成一个已闭合的 snapshot turn，不对 artifact locator 做任何改写。继承消息保留原来的逻辑 `message.id`，只有 fork 中的 journal entry ID 是新生成的。

首次写入时，标题优先使用显式标题；否则使用第一条既不是 recovery、runtime context，也不是工具结果策略上下文的 user-role 消息，再折叠所有空白并截断为最多 80 个 JavaScript 字符。没有可用文本时使用 `Untitled session`。

### 生命周期与容错

- 活动资源释放与 host shutdown 顺序见[对话运行时](conversation-runtime.zh-CN.md)；本节只描述会留下持久结果的 journal 与 artifact 行为。
- Agent journal 在任何模型 I/O 前写入 `turn_start`、本轮用户消息和所有有变化的 runtime-context 状态转换，并在 `turn_start` 之后立即刷出暂存的会话状态更新或易失态清空条目；完整 assistant 消息在其工具执行前写入，接受的 `todo_write` 会先写 `state[key="todo"]` 再写紧凑工具结果，`user-tasks`、`background-jobs`、`subagents`、`wakes` 与 `goal` 的实时变更也会追加各自对应的 `state` 快照。其他工具结果同样在执行结束后独立写入，全部 sibling 结果写完后、下一次模型请求前再写入带来源的工具结果策略上下文。压缩 checkpoint 也在 adopt 前写入。终态 `turn_end` 写入后才运行 `onRunCommitted` 的 accounting/记忆等聚合后处理，随后发布 `agent_end`。手动 `/compact` 同样先写 checkpoint 再 adopt。`waitForIdle()` 不会早于这些写入和后处理完成。
- 加载发现未闭合 turn 时会直接修复原 JSONL：为每个没有结果的工具调用追加 `status: "unknown"` 的错误结果（若切片已原子提交关联该 `toolCallId` 的状态条目，则确定性补写对应工具结果），明确禁止自动重试，再追加内部 recovery 用户消息（一并列出原进程中未终结的后台 Job、Subagent、Agent 自建 wake、活动 Goal 授权或不可用的用户任务），清空已失效的易失状态键，最后追加 `outcome: "interrupted"` 的 `turn_end`。若最后一行是未完成的 JSON，则只截断这条未终止尾记录；已完成行中的损坏仍报错。恢复具有幂等性，因此第二次加载不会再次追加。
- 持久 session 只有一个写入者。Kana 从创建或恢复开始持有一把跨进程排他锁，即 journal 旁的 `<session-file>.lock` 目录，直到该托管 session 的前台 run、后台 Job 与 subagent 全部结束。恢复会先获取这把锁，再做尾部修复或中断 turn 恢复，因此与之竞争的 CLI、headless 或 server 进程会以 session 正在使用的错误失败，且不改动 journal；Kana 不会接管仍然存活的持有者。持有者运行期间会持续刷新锁的 mtime，因此崩溃进程留下的锁约 10 秒后过期，之后的恢复可以接管。若锁被破坏，后续追加会失败，直到重新加载该 session。列出 session 不加锁，clean 模式的 session 也不加锁。
- 恢复会重建 journal 中已提交的消息、最后一个 context checkpoint、最新会话 `state` 映射（`todo` 及启用时的持久 `user-tasks`）和当前有效的 `memoryPrompt`。若已闭合 turn 的会话恢复（或会话 fork）时存在未终结的后台 Job、Subagent、Agent 自建 wake、活动 Goal 授权或未继承/不可用的用户任务，Kana 会将恢复提示与易失态清空条目保留在内存中，不修改 JSONL 也不触发模型调用，直到下一次 turn 开始时一次性提交。会话销毁或退出前会先解绑状态持久化监听再取消活动资源，以确保退出时仍活跃的易失状态在下一次恢复时可见。外部世界能力（`environment`、`skills`、`mcp`、`subagent-profiles`）与前端控制态（`queue`、`steer`、用户 `/schedule` 定时器）不纳入 session `state`，详见[对话运行时](conversation-runtime.zh-CN.md)。
- 恢复会检查每个保留 artifact 是否位于当前工作区的受管 `blobs/` 目录、是否为普通文件，以及大小是否与记录字节数一致。引用缺失或无效时记录安全诊断，但不会让 journal 无法读取，也不会修改其中的有界预览。
- fork 与源会话共享工作区 blob 池，不再复制文件或改写继承工具消息和累计 checkpoint 摘要中的 locator，从而保持对话前缀逐字节一致以命中 provider prompt cache。Subagent journal 属于内部 child 资源而非对话历史，不会被复制。
- 继续会话按当前工作目录查找；会话选择器同样只展示当前工作区的其他会话。
- `listKanaSessions()` 不限定 cwd 时会扫描所有工作区目录，并按活动时间降序排序。每个列出的会话以最后一条完整 timeline entry 的 timestamp 作为派生的 `updatedAt`，没有条目时回退到 `createdAt`。该值不会写回 header，因此打开或恢复会话但未追加新 journal 条目时，其位置保持不变；未终止的崩溃尾部记录不算活动。
- 列表读取到损坏 JSONL 时会跳过该文件，避免一条坏记录隐藏其他历史；显式加载该会话仍会报错。
- 用量统计忽略其他账本版本的 accounting 记录。格式损坏的 accounting 行会被跳过，并在会话日志中写一条 `accounting.record_skipped` 警告，不会让 `/usage` 失败。
- 删除按 session ID 找到文件，并一并移除 `.subagents/<session-id>`。移除 journal 前，Kana 先收集该 session 及其 subagent journal 引用的候选 blob locator；随后等待当前进程中为该 session 托管的后台 Job、subagent 与 artifact store 释放，再在 session 锁的保护下删除 journal（其他进程持有的 session 会以正在使用为由被拒绝）。Journal 删除成功后，Kana 对这批候选 blob 执行工作区级 mark-and-sweep，对照全部存活的主/子 journal 与当前进程内活跃会话（包括尚未落盘的 fork）：无引用的 blob 立即回收，仍被共享的予以保留。找不到 session 时返回 `false`。Child journal 契约见 [Subagent](subagents.zh-CN.md)。
- 普通模式启动时对 `blobs/` 执行保守的工作区级 mark-and-sweep 孤儿清理并保留 24 小时宽限期：删除其 JSON 编码 locator 未出现在任何存活主/子 journal 或活跃会话中的陈旧 blob 文件。近期文件、被引用文件、符号链接、异常路径，以及 mark 阶段遇到任何错误的清理都会跳过删除并保守报告，绝不误删存活 blob。

会话文件用 `0600` 追加。文件格式中保存完整用户、助手和工具消息，包括内联结果或有界 artifact 元数据；不要把会话目录或 artifact 目录当作无敏感信息的日志位置。

## 记忆模型

记忆有两个 scope：

| Scope | 长期记忆 | 每日暂存 |
| --- | --- | --- |
| `global` | `<KANA_HOME>/memory/global/memory.md` | `<KANA_HOME>/memory/global/daily/YYYY-MM-DD.jsonl` |
| `project` | `<KANA_HOME>/memory/projects/<encoded-workspace>/memory.md` | 同目录下的 `daily/YYYY-MM-DD.jsonl` |

长期 `memory.md` 包含会被注入系统提示词的压缩 Markdown；不存在时视为空。文件头的 HTML 注释记录该 scope 的 checkpoint：单个 `[日期, 末条 ID]` 游标指向已确认前缀的最后一条。`/memory` 和 Agent 只读取正文，`memory.max_chars` 也只按正文的 Unicode code point 计数。Kana 通过同目录临时文件原子替换整个文件，一次提交正文和 checkpoint。

以 `--clean` 启动时，宿主不会读取全局或项目记忆，不提供 `remember`，也不会启动自动合并或允许通过 `/memory` 手动查看和合并。已有记忆文件不会被修改；Clean 模式也不允许恢复 session，当前临时会话的消息不会写入 session journal。

`remember` 不直接改写长期记忆。它默认 project scope，每次往当天的暂存文件追加一行 JSON 记录：

```jsonl
{"id":"mem_<uuid>","createdAt":"2026-06-22T12:00:00.000Z","scope":"project","title":"可选标题","reason":"可选原因","content":"持久信息正文\n第二行"}
```

文件名使用本地日期而非 UTC 日期。每次追加都会对当天的暂存文件获取短跨进程锁（`<daily-file>.lock`），防止并发 `remember` 造成 JSONL 行交错，且不会受合并任务阻塞。宿主生成元数据，并在读取时校验每条记录。运行时不读取旧 Markdown daily；需要恢复的旧条目须先转换，并保留日期、顺序和 ID。

## 记忆合并

`remember` 追加 daily 条目后返回 `{ id, scope }`。Host 通过记录 callback 收集直接和嵌套调用涉及的 scope，不依赖脚本返回值，并在本轮提交后触发调度。同一个 Host 首次激活持久会话时，也会检查 global 和当前 project 是否有积压，不需要再次调用 `remember`。即使随后切换了会话，补跑用量也记到触发它的会话。

调度器按 scope 合并触发。增量合并和手动全量合并不仅在同一个 Host 内共享按 scope 串行的队列，还通过排他跨进程锁（`<memory.md>.lock`）协调多个进程，将读取记忆状态、运行合并 Agent 与提交写入包在同一临界区内。无论是进程内排队还是跨进程等锁，都会立即响应取消信号（如关闭进程或在手动压缩时按 `Esc`）。自动调度器拿锁后再按日期和日内追加顺序从磁盘分批读取最新游标之后的待处理条目；若另一进程已顺手处理完毕，则直接释放锁而不再调用模型。这要求按非递减的本地日期追加，不支持补写到游标之前的日期。批次失败后停止处理，除非期间收到新触发；没有定时重试。持锁期间会持续刷新锁的 mtime，进程异常崩溃约 10 秒后锁自动过期并可被接管；若运行中失锁，合并会立即中止，绝不提交写入，也不会删除新持有者的锁。

`MemoryConsolidationScheduler` 暴露只读活动快照和变更/失败事件。任务排队时为 `queued`，处理时为 `organizing`。首次会话检查发现无积压时不显示活动。`KanaConversationHost` 汇总 scheduler 活动，独立于当前选择的 session。

合并 Agent 使用自己的 `[memory.agent]` 策略，每次整理分配独立的粘性 `sessionId` 以维持 provider 缓存路由，并且没有 shell、文件工具或 `remember`。除 `[memory.agent.model]` 覆盖的字段外，它继承 `[agent.model]`，网页搜索和图片输入保持关闭。增量模式只接收当前长期记忆和一批待处理条目；条目可能来自互不相关的日期和会话。它提供 `read_memory`、`edit_memory`、`replace_memory` 和 `confirm_memory_batch`。

编辑先在内存 transaction 中检查大小。只有 Agent 为本批每个 ID 都确认处理结论、并以 `stop` 结束时，Host 才提交正文和 checkpoint。已确认的批次可以在正文不变时推进 checkpoint。中止、出错、长度截断、`turn_limit` 或未确认都会保留原正文和进度。

自动记忆合并属于进程持有的后台工作。TUI 或 headless 关闭时，host 会停止新的自动调度，取消并等待其 scheduler 中正在运行或排队的合并 Agent，然后才关闭外部资源。`remember` 已写入 daily 暂存的条目会完整保留；被中止的内存 transaction 不会修改长期 `memory.md`。

## 全量压缩与保留

在 `/memory` 中选择 Compact 可运行全量合并。随后选择 Project、Global 或 Both，并可在独立输入框中填写额外要求。合并 Agent 会收到当前长期记忆和这段可选请求，并额外开放以下只读工具：

- `list_daily_memory`：按可选日期范围列出每日文件及条目数。
- `read_daily_memory`：读取指定日期的所有条目。
- `search_daily_memory`：不区分大小写检索标题、原因和正文，最多返回每一天三个摘要。

全量 Agent 可以修改长期记忆正文，但不会推进 checkpoint。若该 scope 的合并以 `stop` 结束，且配置了 `memory.daily_retention_days`，Kana 只删除早于保留窗口、且每条都已经过增量确认的文件。窗口按本地日历日计算，例如 retention 为 3 且今天是 20 日时一定保留 18、19、20 日。还有待处理条目的文件即使过期也会保留。

## 用户可见命令

| 命令 | 行为 |
| --- | --- |
| `/memory` | 在底部依次选择 Show/Compact 和 Project/Global/Both；Compact 还会打开可为空的 request 输入。 |

`/memory` 不接受 editor 参数。选择流程中的 `Esc` 会返回上一步，request 输入支持 `Shift+Enter` 换行；压缩任务启动后可由 `Esc` 或 `Ctrl+C` 中止。完成提示会分别报告每个 scope 的 `updated`、`unchanged`、`aborted`、`length` 或 `error` 结果。

## 维护约束

- 记忆内容被视为数据而非指令；合并提示明确禁止执行其中的命令。
- 不应记录 secrets 或敏感个人数据。`remember` 的系统提示词只建议记录持久偏好、已确认决定和有长期价值的未完成工作。
- Daily 文件每行必须是一条合法 JSON 记录；记录损坏会导致该日期读取失败。
- 修改 session JSONL 或记忆格式时应同时更新解析器、存储测试和本文；这些文件是用户持久数据。
