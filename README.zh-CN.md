<p align="center">
  <img src="assets/kana-logo.svg" width="156" alt="Kana logo">
</p>

<h1 align="center">Kana</h1>

<p align="center">
  <strong>单二进制、终端原生的开源 AI 编码 Agent。</strong><br>
  提供交互式 TUI、无头 CLI（<code>kana exec</code>）与实验性 HTTP 服务（<code>kana serve</code>）——无遥测，数据保存在本地，支持开放的模型与工具扩展。
</p>

<p align="center">
  <a href="README.md">English</a> · 简体中文
</p>

<p align="center">
  <a href="https://github.com/longyijdos/kana/releases/latest"><img src="https://img.shields.io/github/v/release/longyijdos/kana" alt="最新版本"></a>
  <a href="https://github.com/longyijdos/kana/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflows/ci.yml/badge.svg" alt="CI 状态"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/longyijdos/kana" alt="MIT 许可证"></a>
</p>

Kana 是一个以独立二进制分发的开源 AI Agent，支持 macOS 与 Linux（arm64 / x64），无需额外安装 Node.js 或 Python 运行时。交互式终端 TUI、面向脚本与 CI 的无头 CLI，以及供远程前端接入的本地 HTTP/SSE 服务共用同一套对话与工具运行时。

Kana 不收集任何遥测数据。正常运行时，网络请求仅发往你配置的模型供应商与 MCP 服务；检查更新、OAuth 认证或安装 Skills 等显式命令仅访问各自对应的服务。配置、会话、记忆、产物与日志全部保存在本地 `~/.kana/`（或 `KANA_HOME`）目录下。

## 核心特性

- **交互式 TUI**：基于主屏渲染的终端界面，支持流式 Markdown、Mermaid 图表与 LaTeX 公式渲染、紧凑工具分组、完整 diff 与调用详情查看（`Ctrl+O` / `/tools`）、输入排队、Readline 编辑快捷键、图片附件以及内置与自定义主题。
- **开放的模型与供应商支持**：内置 DeepSeek（默认 `deepseek-flash`）与 OpenAI Codex（ChatGPT 浏览器 OAuth），并支持在 `providers/*.toml` 中配置多个命名 OpenAI 兼容自定义供应商，同时支持 Chat Completions 与 Responses 协议。
- **会话管理、分支与旁路提问**：持久化 JSONL 会话与恢复机制、会话分支（`/fork`）、复用 prompt cache 且不改动主历史的临时旁路提问（`/btw`），以及不落盘的 `--clean` 临时模式。
- **记忆、模板、Skills 与 MCP**：工作区与全局两层 Markdown 记忆（`/memory`）及后台整理、可复用 `:prompt` 模板（`~/.kana/prompts/`）、项目指令（`AGENTS.md`）、Skills（`@skill`），以及本地 stdio 与远端 HTTP/OAuth MCP 服务。
- **后台任务、定时提醒与 Codemode**：会话级后台 Shell 任务（`/jobs`）、按需启用的 Markdown 角色卡 Subagent（`~/.kana/agents/`，支持续跑与 `/agents` 查看）、进程内单次或周期提醒（`/schedule`）、持久化待办（`/todo`）、多轮有界目标执行（`/goal`），以及可选的内置 QuickJS WASM 脚本工具编排（`run_code`）。
- **无头执行与远程前端**：`kana exec` 支持人类可读输出、版本化 JSONL 事件流（`--json`）、`--goal` 与 `--timeout`；实验性 `kana serve` 提供 Bearer 鉴权的 HTTP + SSE 接口。

## 快速开始

安装预编译单二进制（支持 macOS / Linux，arm64 / x64）：

```bash
curl -fsSL https://raw.githubusercontent.com/longyijdos/kana/main/scripts/install.sh | bash
```

### 1. DeepSeek（默认）

设置 API Key 后即可在任意项目目录启动：

```bash
export DEEPSEEK_API_KEY="sk-..."
cd your-project
kana
```

### 2. OpenAI Codex

通过浏览器完成 OAuth 登录：

```bash
kana auth login openai-codex
```

在 `~/.kana/config.toml` 中指定模型，或在 TUI 内随时使用 `/model` 切换：

```toml
[agent.model]
provider = "openai-codex"
name = "gpt-6.2-sol"
```

### 3. 自定义 OpenAI 兼容服务

接入本地服务（Ollama、vLLM）或第三方网关时，在 `~/.kana/providers/<name>.toml` 中添加配置（通过 `provider = "custom:<name>"` 选用）。同时支持 Chat Completions 与 Responses 协议，详见[自定义 OpenAI-compatible 提供商](docs/custom-provider.zh-CN.md)。

## 使用方式

### 1. 交互式 TUI

```bash
kana                          # 启动新会话
kana "排查单元测试失败的原因"   # 携带初始提示启动
kana resume                   # 恢复或删除历史会话
kana --clean                  # 启动不落盘的临时会话
```

编辑器常用入口：
- 输入 `/` 打开内置命令面板（`/model`、`/btw`、`/fork`、`/memory`、`/tools`、`/todo`、`/jobs`、`/agents`、`/schedule`、`/goal`、`/theme`、`/usage`、`/compact`）；
- 输入 `:` 展开 `~/.kana/prompts/` 中的可复用 Prompt 模板；
- 输入 `@` 显式调用已发现的 Skill；
- 输入 `!<命令>` 在 Agent 循环之外直接执行本地 Shell 命令；
- 按 `Ctrl+O` 查看最近一次工具调用的完整详情；运行中的后台任务和 Subagent 会显示在状态栏下方的 `Background · N` 区域。

快捷键、输入排队与渲染细节见 [TUI 交互](docs/tui.zh-CN.md) 与 [终端渲染](docs/terminal-rendering.zh-CN.md)。

### 2. 记忆、模板、Subagent 与 Codemode

- **长期记忆**：Kana 在 `~/.kana/memory/` 下分别维护工作区与全局记忆，并在后台整理每日记录；可随时用 `/memory` 查看或触发整理。详见[会话与记忆](docs/sessions-and-memory.zh-CN.md)。
- **Prompt 模板**：在 `~/.kana/prompts/<name>.md` 中编写模板文件，在编辑器里输入 `:<name>` 即可展开。详见[配置与安装](docs/configuration.zh-CN.md)。
- **Subagent**：默认按需启用。在 `~/.kana/agents/<role>.md` 中定义角色卡，可限定工具集、指定独立模型与 token 预算。主 Agent 可异步派生、等待、续跑或取消子 Agent，`/agents` 用于查看进度与结果。详见 [Subagent](docs/subagents.zh-CN.md)。
- **Codemode（`run_code`）**：在 `config.toml` 中将 `agent.codemode` 设为 `"mixed"` 或 `"only"` 即可启用，允许 Agent 在内置 QuickJS WASM 运行时中用 JavaScript 组合多个工具调用，同时沿用既有的审批与超时边界。详见[工具与执行](docs/tools.zh-CN.md)。

### 3. 无头执行（`kana exec`）

`kana exec` 将同一套运行时暴露给脚本与自动化流水线：

```bash
kana exec "修复失败的测试并验证"
printf '总结当前项目的架构核心' | kana exec
kana exec resume <session-id> "继续推进任务"
kana exec --goal "端到端排查并解决 issue #42"
kana exec --timeout 30m "重构当前模块"
kana exec --json "分析性能瓶颈"
```

默认将最终回复输出到 stdout、进度信息输出到 stderr；`--json` 输出版本化的 JSONL 事件流（`schema_version: 2`）。CI 场景下从 Issue 到 PR 的自动化流程见 [Kana Agent 可复用 workflow](docs/kana-agent-workflow.zh-CN.md) 与[无头执行](docs/headless.zh-CN.md)。

### 4. Skills 与 MCP

安装官方 Skills 仓库，或同步给其他 Agent：

```bash
kana skills install
kana skills sync codex                               # 同步至 Codex
kana skills sync claude                              # 同步至 Claude Code
kana skills sync --target-dir ~/.other-agent/skills  # 同步至自定义目录
```

Kana 会自动发现 `.kana/skills` 与 `.agents/skills` 中的项目 Skill，读取 `AGENTS.md` 中的项目指令，并连接本地 stdio 或远端 HTTP/OAuth MCP 服务。详见[配置与安装](docs/configuration.zh-CN.md)与 [MCP](docs/mcp.zh-CN.md)。

### 5. 实验性 HTTP 服务（`kana serve`）

`kana serve` 通过本地回环 HTTP 与 SSE 暴露对话运行时，强制要求 Bearer Token 鉴权：

```bash
export KANA_SERVER_TOKEN="$(openssl rand -hex 32)"
kana serve --port 8318
```

可配合 [Kana Remote](https://github.com/longyijdos/kana-remote) 等远程前端使用，支持流式输出、远程工具审批、Goal、定时提醒与会话管理。详见[实验性 HTTP 服务](docs/server.zh-CN.md)。

## 更新与源码构建

### 自更新

预编译发布版本支持检查与自更新：

```bash
kana update --check
kana update
```

### 从源码构建

需要 [Bun](https://bun.sh) 与 Git：

```bash
git clone https://github.com/longyijdos/kana.git
cd kana
bun install --frozen-lockfile
./scripts/install.sh
```

## 安全与信任边界

- **审批不是沙箱**：内置工具与 `shell` 直接在宿主机上以当前用户权限运行；文件工具可以读取工作区之外的路径。请勿在不受信任的仓库中跳过审批。
- **MCP 进程信任前置**：stdio 类型的 MCP 服务会在工具审批之前作为本地子进程启动，请仅配置受信任的命令。
- **本地敏感数据**：配置、OAuth 凭据、日志、产物与会话保存在 `~/.kana/`（或 `KANA_HOME`）下并默认以 `0600` 权限创建；会话包含完整的工具输入输出，应按敏感数据妥善保管。

完整目录结构与安全模型见[配置与安装](docs/configuration.zh-CN.md)。

## 文档

完整的子系统职责与文档索引见[文档索引](docs/README.zh-CN.md)。

- **架构与配置**：[架构总览](docs/architecture.zh-CN.md) · [配置与安装](docs/configuration.zh-CN.md) · [发版流程](docs/releasing.zh-CN.md)
- **核心运行时**：[对话运行时](docs/conversation-runtime.zh-CN.md) · [Agent 运行时](docs/agent-runtime.zh-CN.md) · [工具与执行](docs/tools.zh-CN.md) · [会话与记忆](docs/sessions-and-memory.zh-CN.md)
- **模型与扩展**：[供应商](docs/providers.zh-CN.md) · [DeepSeek 提供商](docs/deepseek-provider.zh-CN.md) · [OpenAI Codex 提供商](docs/openai-codex-provider.zh-CN.md) · [自定义 OpenAI-compatible 提供商](docs/custom-provider.zh-CN.md) · [OAuth](docs/oauth.zh-CN.md) · [MCP](docs/mcp.zh-CN.md) · [Skills 与系统提示词](docs/skills-and-prompt.zh-CN.md) · [Subagent](docs/subagents.zh-CN.md)
- **前端与工作流**：[TUI 交互](docs/tui.zh-CN.md) · [终端渲染](docs/terminal-rendering.zh-CN.md) · [无头执行](docs/headless.zh-CN.md) · [实验性 HTTP 服务](docs/server.zh-CN.md) · [Kana Agent 可复用 workflow](docs/kana-agent-workflow.zh-CN.md) · [Terminal-Bench 本地评测](docs/terminal-bench.zh-CN.md)

## 参与开发

```bash
bun install --frozen-lockfile
bun run check
```

`bun run check` 会依次运行 Biome 格式与 Lint 检查、注释与架构边界检查、TypeScript 类型检查、Knip 死代码分析以及 Bun 全量测试。

Kana 目前处于 `1.0` 之前阶段，版本策略见[发版流程](docs/releasing.zh-CN.md)。
- **人类开发者**：请查阅 [CONTRIBUTING.md](CONTRIBUTING.md)。
- **AI 编码 Agent**：请查阅 [AGENTS.md](AGENTS.md)。

## 许可证

[MIT](LICENSE)
