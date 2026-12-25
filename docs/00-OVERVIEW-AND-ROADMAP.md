# PRAgent 架构与开发方案总览

> **文档状态说明**：本文档最初是早期立项设计稿，现已按当前代码现状（`v1.1.1`）更新关键边界、目录、依赖与文档索引。日常使用与各子系统细节请优先查阅第 5 节中的专题文档。
>
> **定位**：基于 **Rust + Tauri v2** 构建的原生桌面 Coding Agent 与独立 CLI（`pragent-cli`），前端采用 **React + TypeScript + Tailwind CSS v4**。
>
> **数据目录**：全局默认 `~/.pragent/`（支持 `PRAGENT_AGENT_DIR` 覆盖，会话库位于 `<agent_dir>/sessions/`）；首次启动可从旧版 `~/.pi/agent/` 单次迁移（`.migrated-from-pi` 标记）。项目级目录优先 `.pi/`，不存在且 `.pragent/` 存在时回退 `.pragent/`。

---

## 1. 总体技术选型与边界约定

### 1.1 明确包含（In Scope）
1. **Rust 原生 Agent Core**：流式 LLM 调用、Tool Calling 循环、Mid-turn Steering（运行中插队引导）、Follow-up 队列、Abort 中断、可配置退避重试、Plan Mode、Goal Mode、Subagents / Agent Team、Timeline（内置规划）与 `todo_write`。
2. **工具体系**（按权限、信任、设置与运行模式按需暴露）：
   - **11 个内置工具**（`ALL_BUILTIN_TOOL_NAMES`）：`read`、`write`、`edit`、`bash`、`grep`、`code_navigate`、`find`、`ls`、`web_search`、`web_fetch`、`record_verification`。
   - **6 个可选编程工具**（`OPTIONAL_CODE_TOOLS`）：`code_structure`、`code_refactor`、`code_advisor`、`code_graph`、`code_debug`、`team_coordination`。
   - **11 个桌面自动化工具**（`COMPUTER_TOOL_NAMES`）：`cua_repl`、`computer_windows`、`computer_launch_app`、`computer_activate_window`、`computer_observe`、`computer_inspect`、`computer_click`、`computer_type`、`computer_key`、`computer_scroll`、`computer_drag`。
   - **动态/协作工具**：`context_search`、`mcp_search` 及 MCP 资源工具、`ask_user`、`exit_plan_mode`、`todo_write`、`get_goal` / `create_goal` / `update_goal`、subagent / team / timeline 工具及已启用插件注册的服务工具。
   - **交互审批与问答**：普通本地会话默认为完全权限；Plan Mode 阻止写入，项目 MCP 请求始终逐次批准，`confirm` 模式与桌面截图/输入策略可弹出审批（`ToolApprovalRequested`、`PlanReviewRequested`、`UserQuestionRequested`）。
3. **4 大 LLM 协议原生实现**：
   - `anthropic-messages`（含 Extended Thinking、Prompt Caching）
   - `openai-completions`（兼容 OpenAI、DeepSeek、OpenRouter、Ollama、vLLM 等）
   - `openai-responses`（含 Reasoning summary / item）
   - `google-generative-ai`（Gemini 流式 + Thinking + Function Calling）
4. **会话、扩展与工作台能力**：`~/.pragent/` 与 `.pi/`（或 `.pragent/`）配置加载、JSONL v3 树状会话（`/tree`、`/fork`、`label`）、上下文 Compaction（含专用压缩模型与实时 `CompactionProgress`）与 Branch Summary、Smart Context 索引回查、Skills（`/skill:name`）、Prompt Templates（`/name`）、MCP 服务器（stdio / Streamable HTTP）、`@pragent/extension-sdk` Node.js 插件系统（含 `pragent-plugin://` 自定义协议与 2 个内置服务插件：`pragent.progress-rules` 默认启用、`pragent.instructions` 默认停用；`pragent.timeline` 已退役）以及独立 Git worktree / SSH / WSL 工作区。
5. **前端工作台**：`TitleBar`（40px 主视图标签栏）+ 可折叠 `LeftSidebar` + 全画布 `MainViewHost`（`chat`、`files`、`changes`、`terminal`、`plan`、`plugins` 及插件标签）、`--ui-*` 多调色板语义主题（6 套调色板，`aurora` 默认；Light / Dark）、嵌入式多 Tab `xterm.js` 终端、Session Tree 分支弹窗、Models 管理页（列表/紧凑卡片布局切换）与设置弹窗。

### 1.2 明确排除（Out of Scope）
- 模型提供商不提供 OAuth 浏览器 PKCE 订阅登录：仅支持 API Key、环境变量与 `auth.json` 的 `api_key` 类型。旧 `auth.json` 中已有的 `oauth` 条目仍可反序列化并原样写回，但不会用于认证，也不会迁移令牌；MCP OAuth 不受影响。
- 插件不提供 OS 级沙箱（启用插件即信任其以当前用户 OS 权限运行 Node.js）。

---

## 2. 当前工程目录结构概览

```text
PRAgent/
├── package.json
├── tsconfig.json
├── index.html
├── packages/extension-sdk/             # @pragent/extension-sdk（零运行时依赖）
├── plugins/                            # 内置 SDK 服务插件（progress-rules、instructions）
├── src/                                # React + TS + Tailwind v4 前端
│   ├── main.tsx
│   ├── App.tsx
│   ├── styles/                         # tokens.css (--ui-* / 6 调色板), global.css, viewTransitions.css
│   ├── lib/                            # tauri.ts, experiencePrefs.ts, motionTokens.ts, i18n.ts, contextStats.ts 等
│   ├── hooks/                          # Composer/快捷键/工作区/后台作业等 hooks
│   ├── mocks/                          # 浏览器 mock IPC（Playwright E2E 与 dev:mock 使用）
│   ├── stores/                         # use{App,Session,Workspace,Terminal,Config,BashJobs,DraftShelf,ImagePreview,Plugin,Subagent,TimelineUi,Update}Store.ts
│   ├── components/
│   │   ├── layout/                     # TitleBar, AppShell, LeftSidebar, MainViewHost, MainViewTabs, CommandPalette, ThemePicker
│   │   ├── chat/                       # ChatView, MessageBubble, ThinkingBlock, MarkdownRenderer, Composer, QueueBanner, CompactionStatusCard, PlanReviewCard, ToolApprovalCard, UserQuestionCard, GoalBanner, TurnReceipt 等
│   │   ├── tools/                      # ToolCard, DiffView, LiveFileProgress, ProcessActionIcon, ToolCallGroup, ToolResultImages, ComputerToolResult
│   │   ├── tree/ & timeline/ & todo/ & plugins/ & session/ & tray/
│   │   ├── workbench/                  # FileTreeTab, ChangesDiffTab, PullRequestPanel, TerminalTab, PlanPaneTab, PluginsTab, RemoteWorkspaceDialog 等
│   │   └── settings/                   # SettingsModal (8 项导航), ModelsSettings (列表/紧凑卡片切换), CodingSettings, SmartContextSettings, PluginsSettings, ExtensionsSettings (Skills/MCP), UsageSettings, ArchivedSessionsSettings 等
│   └── types/ipc.ts
│
└── src-tauri/                          # Rust + Tauri v2 后端
    ├── Cargo.toml
    ├── tauri.conf.json
    ├── capabilities/default.json
    └── src/
        ├── main.rs / lib.rs / error.rs / tray.rs / text_encoding.rs / bin/cli.rs
        ├── cli/                        # pragent-cli（print/json/rpc/workspace-rpc/auth）
        ├── config/                     # paths, settings, models, auth, secrets, ui_prefs, pricing, project_trust, logging, fingerprints, pkce
        ├── resources/                  # agents_md, skills, prompts
        ├── llm/                        # mod, registry, anthropic, openai_chat, openai_responses, gemini, desktop_probe, request_body
        ├── tools/                      # mod, read (+pdf), write, edit (+snapshot), bash, grep, find, ls, web, jobs, verification, code_{navigate,structure,refactor,graph,debug}, computer (+native/macos/repl)
        ├── context/                    # Smart Context SQLite FTS5 索引与 context_search
        ├── mcp/                        # stdio/HTTP 客户端、OAuth、resources、prompts、discovery、apps
        ├── plugins/                    # 插件清单/校验/安装/运行时/CSP/内置插件管理
        ├── subagent/                   # 子代理与消息投递
        ├── session/                    # schema, path, manager, compaction, goal, team, timeline, file_rewind, search, usage, usage_index, external_import, task_evidence, task_artifacts, input_queue, export, pi_import
        ├── agent/                      # system_prompt, runner, state, desktop, diagnostics, team_exec, timeline_exec, timeline_reports, todo, user_question
        ├── workspace/                  # mod, git, worktree, remote, ides, pull_request, navigation, structure
        ├── terminal/                   # pty.rs (portable-pty)
        └── commands/                   # 22 个命令模块（lib.rs 共注册 172 个 IPC 命令）
```

---

## 3. 核心依赖清单（以 `Cargo.toml` / `package.json` 为准）

### 3.1 Rust (`src-tauri/Cargo.toml`)
- **框架与异步**：`tauri = "2"`、`tokio`、`futures`、`async-trait`、`tokio-util`（`features = ["rt"]`），以及 `tauri-plugin-{dialog,opener,clipboard-manager,updater,process,notification,window-state,single-instance}`
- **序列化、HTTP 与 SSE**：`serde`、`serde_json`、`serde_yaml`、`reqwest`（`default-features = false`）、`eventsource-stream`、`url`
- **存储、文件与工具**：`rusqlite`、`zstd`、`notify`、`similar`、`ignore`、`regex`、`globset`、`sha2`、`base64`、`encoding_rs`、`pdf-extract`、`image`（`default-features = false, features = ["png", "jpeg", "gif", "webp"]`）、`portable-pty`、`dashmap`、`uuid`、`chrono`、`thiserror`、`dirs`、`tracing`、`tracing-subscriber`
- **凭据、剪贴板与桌面自动化**：`keyring`（macOS/Linux）、`arboard`、`rquickjs`（Windows/macOS `cua_repl`）、`lmfpd`、`windows = "=0.62.2"`（Windows）

### 3.2 Frontend (`package.json`)
- **核心**：`react ^19`、`react-dom ^19`、`typescript ^5.7`、`@tauri-apps/api ^2`、`@tauri-apps/plugin-{clipboard-manager,dialog,notification,opener}`
- **样式与动效**：`tailwindcss ^4`、`@tailwindcss/vite ^4`、`motion`、`lucide-react`
- **状态管理**：`zustand ^5`
- **Markdown / 代码 / 数学**：`react-markdown`、`remark-gfm`、`remark-math`、`rehype-katex`、`katex`、`unified`、`parse5`、`shiki ^3.0.0`
- **嵌入式终端**：`@xterm/xterm`、`@xterm/addon-fit`、`@xterm/addon-web-links`

---

## 4. 文档索引

- [01-BACKEND-CORE-AND-PROVIDERS.md](./01-BACKEND-CORE-AND-PROVIDERS.md)：配置 Schema、凭证解析优先级、统一消息/流事件模型、4 大协议细节、Agent 循环状态机。
- [02-TOOLS-SESSION-COMPACTION.md](./02-TOOLS-SESSION-COMPACTION.md)：工具规范、JSONL v3 树状会话结构、Compaction 与实时进度上报、资源与 System Prompt 组装。
- [03-TAURI-IPC-AND-PTY.md](./03-TAURI-IPC-AND-PTY.md)：Tauri v2 Command / Channel IPC 契约、Workspace API、PTY 终端与权限。
- [04-FRONTEND-DSH-UI-SPEC.md](./04-FRONTEND-DSH-UI-SPEC.md)：早期 UI 设计稿（附当前实现对照说明）。
- [05-MCP-SERVERS.md](./05-MCP-SERVERS.md)：MCP 服务器配置、OAuth、按需暴露、资源与提示。
- [06-CLAUDE-CODE-UI-REFACTOR.md](./06-CLAUDE-CODE-UI-REFACTOR.md)：UI 重构方案与现状对照。
- [07-AGENT-BENCHMARK-2026-11-30.md](./07-AGENT-BENCHMARK-2026-11-30.md)：历史评测记录。
- [08-AGENT-ROADMAP-DELIVERY.md](./08-AGENT-ROADMAP-DELIVERY.md)：历史路线图交付记录。
- [09-CLI-JSONL-PROTOCOL.md](./09-CLI-JSONL-PROTOCOL.md) / [EN](./09-CLI-JSONL-PROTOCOL.en.md)：CLI JSONL / RPC 协议规范。
- [10-MCP-APP-BROWSER-PREFLIGHT.md](./10-MCP-APP-BROWSER-PREFLIGHT.md)：MCP App 静态预览与浏览器预检。
- [11-PLUGIN-SDK.md](./11-PLUGIN-SDK.md)：插件 SDK v1 与开发工具链。
- [12-WORKBENCH.md](./12-WORKBENCH.md)：工作台、配置目录、独立工作区、智能上下文、桌面操作与远端工作区指南。
- [13-DESKTOP-AUTOMATION.md](./13-DESKTOP-AUTOMATION.md)：桌面自动化架构与策略。
- [14-DESKTOP-PROTOCOL.md](./14-DESKTOP-PROTOCOL.md)：桌面自动化协议 v1。
- [15-MOTION.md](./15-MOTION.md)：动效系统与性能预算。
- [16-COMPUTER-USE-TASKS.md](./16-COMPUTER-USE-TASKS.md)：Computer Use 任务记录。
