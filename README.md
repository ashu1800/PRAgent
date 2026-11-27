# PRAgent

一个用 **Rust + Tauri v2** 构建的轻量级原生桌面 Coding Agent。

- **内核兼容 [pi-coding-agent](https://github.com/badlogic/pi-mono)**：直接读写 `~/.pi/agent/` 与项目级 `.pi/` 下的配置、JSONL 树状会话、Skills、Prompt Templates 与 `AGENTS.md`，与原生 Pi 数据互通（不含 JS/TS 插件与扩展系统）。
- **前端仿 DeepSeek Harness 工作台**：React 19 + TypeScript + Tailwind CSS v4 + Zustand。

## 功能

- **Agent 循环**：流式输出、工具调用、运行中插队引导（steering）、follow-up 队列、中断与指数退避重试
- **内置工具**：`read`、`write`、`edit`、`bash`，以及 MCP 服务器工具（stdio / Streamable HTTP）
- **子代理**：并行派生、消息收发、冷恢复，权限不超过父代理
- **LLM 协议**：`anthropic-messages`、`openai-completions`、`openai-responses`、`google-generative-ai`
- **会话**：树状分支（`/tree`、`/fork`）、上下文 Compaction 与 Branch Summary、Plan / Goal 模式、权限模式（full / confirm / readOnly）
- **工作台**：工具卡片（内联 Diff、实时命令输出）、文件树与预览、Git 变更、多 Tab `xterm.js` 终端、Token 统计
- **CLI**：`pragent-cli`，可在无界面环境中运行

## 构建

需要 Node.js ≥ 20、pnpm 10、Rust stable，以及 [Tauri v2 的系统依赖](https://v2.tauri.app/start/prerequisites/)。

```bash
pnpm install
```

```bash
pnpm tauri dev
```

```bash
pnpm tauri build
```

只构建 CLI：

```bash
cargo build --manifest-path src-tauri/Cargo.toml --bin pragent-cli
```

## 测试

```bash
pnpm lint && pnpm test
```

```bash
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

```bash
cargo test --manifest-path src-tauri/Cargo.toml
```

MCP 端到端测试需要本机有 Python 3。

## 配置

- 全局配置：`~/.pi/agent/`（可用 `PI_CODING_AGENT_DIR` 覆盖），包括 `settings.json`、`models.json`、`auth.json`
- 项目配置：`<cwd>/.pi/`
- 会话库：`~/.pragent/sessions`
- 不内置任何 Provider，模型都在 `models.json` 中自定义

## 文档

设计文档在 [`docs/`](docs/)，从 [`00-OVERVIEW-AND-ROADMAP.md`](docs/00-OVERVIEW-AND-ROADMAP.md) 开始读。

## 许可证

[MIT](LICENSE)
