# PRAgent（Pi-DSH Desktop）详细开发方案总览

> **定位**：基于 **Rust + Tauri v2** 从零构建的轻量级原生桌面 Coding Agent，**核心内核 100% 对齐 `pi-coding-agent`（不含 JS/TS 插件与扩展系统）**，**前端视觉与交互 100% 仿照 DeepSeek Harness（DSH）工作台**，采用 **React + TypeScript + Tailwind CSS** 实现。
>
> **核心兼容目标**：直接读写原生 `~/.pi/agent/` 与项目级 `.pi/` 目录下的配置文件、JSONL 树状会话、Skills、Prompt Templates 与 `AGENTS.md`，做到与原生 Pi 数据无缝互通。

---

## 1. 总体技术选型与边界约定

### 1.1 明确包含（In Scope）
1. **Rust 原生 Agent Core**：流式 LLM 调用、Tool Calling 循环、Mid-turn Steering（运行中插队引导）、Follow-up 队列、Abort 中断、指数退避重试。
2. **4 大核心内置工具（严格对齐 Pi 极简策略，全程零审批弹窗直通执行）**：`read`、`write`、`edit`、`bash`。
3. **4 大 LLM 协议原生实现**：
   - `anthropic-messages`（含 Extended Thinking、Prompt Caching）
   - `openai-completions`（兼容 OpenAI、DeepSeek、OpenRouter、Ollama、vLLM 等）
   - `openai-responses`（含 Reasoning summary / item）
   - `google-generative-ai`（Gemini 流式 + Thinking + Function Calling）
4. **Pi 数据与会话体系**：`~/.pi/agent/` 与 `.pi/` 配置加载、`settings.json` / `models.json` / `auth.json`、JSONL v3 树状会话（`/tree`、`/fork`、`label`）、上下文 Compaction 与 Branch Summary、`AGENTS.md` / `SYSTEM.md`、Skills（`/skill:name` 渐进式披露）、Prompt Templates（`/name` 参数替换）、MCP 服务器工具（stdio / Streamable HTTP，配置见 `docs/05-MCP-SERVERS.md`）。
5. **DSH 100% 视觉复刻前端**：三栏响应式工作台（可折叠 56px 左侧栏、主对话流、可拖拽右侧工作台面板）、`--dsw-*` 映射 Tailwind 语义主题（Light / Dark / System + DeepSeek Blue `#4176E6` Accent）、原子级 Tool Cards（含内联 Diff 与实时命令输出）、右侧文件树/代码预览/Diff 对比/Token 统计、嵌入式多 Tab `xterm.js` 终端、Session Tree 可视化分支选择器、Models & Settings 管理页。

### 1.2 明确排除（Out of Scope）
- 不复刻 Pi 的 `extensions/` 动态 TypeScript/JS 插件加载器、`packages` npm/git 插件安装器、Extension UI 协议。
- 不复刻 DSH 的 Cordis 插件内核与插件市场。
- 模型提供商不提供 OAuth 浏览器 PKCE 订阅登录：仅支持 API Key、环境变量与 `auth.json` 的 `api_key` 类型。旧 `auth.json` 中已有的 `oauth` 条目仍可反序列化并原样写回，但不会用于认证，也不会迁移令牌；MCP OAuth 不受影响。
- 工具执行不弹窗阻塞审批（保持 Pi 默认直通执行）。

---

## 2. 推荐工程目录结构

```text
PRAgent/
├── package.json
├── tsconfig.json
├── index.html
├── src/                                # React + TS + Tailwind v4 前端
│   ├── main.tsx
│   ├── App.tsx
│   ├── styles/
│   │   ├── tokens.css                  # DSH --dsw-* 语义 CSS 变量 (Light/Dark)
│   │   └── global.css                  # Tailwind v4 @import "tailwindcss"; + @theme 映射
│   ├── lib/
│   │   ├── tauri.ts                    # Tauri invoke / Channel 强类型封装
│   │   ├── keybindings.ts              # 全局快捷键
│   │   └── diff.ts                     # 前端 Diff 渲染辅助（如果后端已返回结构化 hunks）
│   ├── stores/                         # Zustand 状态管理
│   │   ├── useAppStore.ts              # 主题、字体缩放、侧栏/右侧面板宽度与折叠状态
│   │   ├── useSessionStore.ts          # 当前会话树、activeLeafId、消息流、流式增量状态
│   │   ├── useWorkspaceStore.ts        # 当前 CWD、文件树、打开的预览 Tab、Git 变更
│   │   ├── useTerminalStore.ts         # 多 Tab PTY 终端状态
│   │   └── useConfigStore.ts           # settings / models / auth / skills / prompts 缓存
│   ├── components/
│   │   ├── layout/
│   │   │   ├── AppShell.tsx            # 主骨架：LeftSidebar + MainPane + RightWorkbench
│   │   │   ├── LeftSidebar.tsx         # 56px rail <-> 260px 展开 / <768px 抽屉
│   │   │   └── RightWorkbench.tsx      # 可拖拽分割线 + 多 Tab 工作台
│   │   ├── chat/
│   │   │   ├── ChatView.tsx            # 虚拟滚动/平滑贴底消息流
│   │   │   ├── MessageBubble.tsx       # User / Assistant / Compaction / BranchSummary 渲染
│   │   │   ├── ThinkingBlock.tsx       # 可折叠推理块（计时+字数+状态）
│   │   │   ├── MarkdownRenderer.tsx    # GFM + Shiki/Highlight + KaTeX + 代码块复制
│   │   │   ├── Composer.tsx            # 多行输入、图片拖拽粘贴、/命令与 @文件补全、Thinking/Model 切换胶囊
│   │   │   └── QueueBanner.tsx         # Mid-turn Steering & Follow-up 队列条
│   │   ├── tools/
│   │   │   ├── ToolCard.tsx            # 工具卡片路由容器
│   │   │   ├── ReadToolCard.tsx
│   │   │   ├── WriteToolCard.tsx
│   │   │   ├── EditToolCard.tsx        # 内联 Unified/Split Diff 展示
│   │   │   └── BashToolCard.tsx        # 实时流式滚动终端输出 + 耗时/退出码
│   │   ├── tree/
│   │   │   └── SessionTreeModal.tsx    # Pi /tree 可视化分支图 + Fork / Jump / Label 操作
│   │   ├── workbench/
│   │   │   ├── FileTreeTab.tsx         # 文件树 + 代码/Markdown/图片预览
│   │   │   ├── ChangesDiffTab.tsx      # 当前会话修改文件 & Git Diff 视图
│   │   │   ├── TerminalTab.tsx         # xterm.js 多 Tab 终端容器
│   │   │   └── ContextStatsTab.tsx     # Token 用量、Compaction 历史、已加载 Skills/AGENTS.md
│   │   └── settings/
│   │       ├── SettingsModal.tsx       # General/Theme/Appearance + Compaction + Agent 配置
│   │       └── ModelsSettings.tsx      # DSH 风格 Provider 列表、BaseURL/Key、Model Override
│   └── types/
│       └── ipc.ts                      # 与 Rust 严格对齐的 TS 类型定义
│
└── src-tauri/                          # Rust + Tauri v2 后端
    ├── Cargo.toml
    ├── tauri.conf.json
    ├── capabilities/default.json
    └── src/
        ├── main.rs
        ├── lib.rs                      # Tauri Builder、状态注册、Command 挂载
        ├── error.rs                    # 统一 AppError（thiserror + Serialize）
        ├── config/
        │   ├── mod.rs
        │   ├── paths.rs                # ~/.pi/agent/ 与 .pi/ 解析（支持 PI_CODING_AGENT_DIR）
        │   ├── settings.rs             # settings.json 读写与合并（全局 + 项目）
        │   ├── models.rs               # models.json 自定义 Provider 注册表（不内置供应商）
        │   └── auth.rs                 # auth.json 读写（0600 权限处理） + Env 回退
        ├── resources/
        │   ├── mod.rs
        │   ├── agents_md.rs            # AGENTS.md / SYSTEM.md / APPEND_SYSTEM.md 向上发现
        │   ├── skills.rs               # SKILL.md YAML frontmatter 解析与列表注入
        │   └── prompts.rs              # prompts/*.md 扫描与参数 ($1, $@) 展开
        ├── llm/
        │   ├── mod.rs                  # LlmProvider trait + 统一 StreamEvent / Message 类型
        │   ├── registry.rs             # 根据 provider/api 路由具体客户端
        │   ├── anthropic.rs            # Anthropic Messages SSE + Thinking + Cache
        │   ├── openai_chat.rs          # OpenAI Chat Completions SSE（含 DeepSeek reasoning_content 兼容）
        │   ├── openai_responses.rs     # OpenAI Responses API SSE
        │   └── gemini.rs               # Google Gemini streamGenerateContent SSE
        ├── tools/
        │   ├── mod.rs                  # Tool trait、输出截断器（2000行/50KB + 临时文件）
        │   ├── read.rs
        │   ├── write.rs
        │   ├── edit.rs                 # 精确匹配 + 容错换行/缩进处理 + Unified Diff 生成
        │   └── bash.rs                 # Windows PowerShell / Unix bash、流式 stdout/stderr、进程树强杀
        ├── session/
        │   ├── mod.rs
        │   ├── schema.rs               # JSONL v3 全量 Entry 类型（serde tag="type"）
        │   ├── path.rs                 # --encoded-cwd-- 编码与会话列表扫描
        │   ├── manager.rs              # 内存树索引、append、branch/fork、上下文线性化重建
        │   └── compaction.rs           # Token 阈值判断、Compaction & BranchSummary LLM 摘要生成
        ├── agent/
        │   ├── mod.rs
        │   ├── system_prompt.rs        # 构建对齐 Pi 的动态 System Prompt
        │   ├── runner.rs               # 核心 Agent Loop、Steering/Follow-up 队列、Abort、Retry
        │   └── state.rs                # 多会话运行时管理器（DashMap<SessionId, ActiveRun>）
        ├── workspace/
        │   ├── mod.rs                  # 文件树枚举（忽略 .git/node_modules/target）、文件预览、Diff
        │   └── git.rs                  # Git status / diff（调用 git CLI 或 git2）
        ├── terminal/
        │   ├── mod.rs
        │   └── pty.rs                  # portable-pty 多会话管理器（Windows ConPTY 优先）
        └── commands/                   # Tauri #[tauri::command] 接口层
            ├── mod.rs
            ├── agent_cmd.rs
            ├── session_cmd.rs
            ├── config_cmd.rs
            ├── workspace_cmd.rs
            └── terminal_cmd.rs
```

---

## 3. 核心依赖清单建议

### 3.1 Rust (`src-tauri/Cargo.toml`)
- **框架与异步**：`tauri = "2"`、`tokio = { version = "1", features = ["full"] }`、`futures = "0.3"`、`async-trait = "0.1"`、`tokio-util = "0.7"`（`CancellationToken` 用于中断）
- **序列化与配置**：`serde = { version = "1", features = ["derive"] }`、`serde_json = "1"`、`serde_yaml = "0.9"`（解析 `SKILL.md` frontmatter）
- **HTTP 与 SSE 流式**：`reqwest = { version = "0.12", features = ["json", "stream", "rustls-tls"] }`、`eventsource-stream = "0.2"`
- **工具与 Diff / PTY / 文件**：`similar = "2"`（生成标准 Unified Diff 与 Line Diff）、`portable-pty = "0.8"`、`ignore = "0.4"`（高速尊重 `.gitignore` 扫描工作区文件树）、`base64 = "0.22"`、`image = "0.25"`（可选：检查图片尺寸/格式）
- **并发与基础工具**：`dashmap = "6"`、`uuid = { version = "1", features = ["v4"] }`、`chrono = { version = "0.4", features = ["serde"] }`、`thiserror = "2"`、`anyhow = "1"`、`dirs = "5"`、`tracing = "0.1"`、`tracing-subscriber = "0.3"`
- **Windows 进程树清理**：`windows-sys` 或 `win32job`（或通过 `taskkill /F /T /PID <pid>` 兜底，详见 `02-TOOLS-SESSION-COMPACTION.md`）

### 3.2 Frontend (`package.json`)
- **核心**：`react ^19`、`react-dom ^19`、`typescript ^5.7`、`@tauri-apps/api ^2`
- **样式**：`tailwindcss ^4`、`@tailwindcss/vite ^4`、`clsx`
- **状态管理**：`zustand ^5`
- **图标**：`lucide-react`
- **Markdown / 代码 / 数学**：`react-markdown`、`remark-gfm`、`remark-math`、`rehype-katex`、`katex`、`shiki`（或 `highlight.js`）
- **Diff 与代码预览**：`@pierre/diffs` 或 `diff2html` / 自研基于后端结构化 hunks 的轻量 Diff 组件（推荐**后端 `similar` 输出结构化行级 hunks，前端用纯粹对齐 `--dsw-*` 的组件渲染**，视觉 100% 可控）
- **嵌入式终端**：`@xterm/xterm`、`@xterm/addon-fit`、`@xterm/addon-web-links`

---

## 4. 分阶段开发里程碑（供 DeepSeek 分步执行）

建议按以下 6 个 Milestone 顺序让 DeepSeek 编码并每步编译验收：

1. **M1 — 工程骨架与配置/主题基座**
   - 初始化 Tauri v2 + React + TS + Tailwind v4；
   - 实现 Rust `config/`（`paths.rs`、`settings.rs`、`models.rs`、`auth.rs`）与 `error.rs`；
   - 实现前端 `tokens.css` + `global.css` + `AppShell` 三栏基础骨架 + Settings/Models 弹窗（能持久化修改 `~/.pi/agent/settings.json`、`models.json`、`auth.json`）。
   - **验收**：应用启动无报错，明暗主题切换与配置持久化到 `~/.pi/agent/` 成功。
2. **M2 — 4 大 LLM 协议层与流式测试**
   - 实现 `llm/` 下 4 种协议适配器（`anthropic`、`openai_chat`、`openai_responses`、`gemini`）及统一 `StreamEvent`；
   - 编写 Rust 单元测试验证各家 SSE chunk 拼接（含 Thinking 块与 Tool Call 增量参数拼接）。
   - **验收**：4 种协议均能流式输出文本、推理块与工具调用，并支持中断取消。
3. **M3 — 4 大内置工具与 Agent Core 循环**
   - 实现 `read`、`write`、`edit`、`bash`（含 2000 行 / 50KB 截断、临时文件保存、Windows PowerShell 与进程树清理）；
   - 实现 `agent/runner.rs`（ReAct 循环、Steering/Follow-up 队列、Retry、System Prompt 构建）。
   - **验收**：可在前端发起多轮编码任务，模型能自主读文件、改代码、跑测试命令，运行中发送 Steering 消息能立即打断后续工具或注入下一轮指令。
4. **M4 — JSONL Session Tree、Compaction 与静态资源加载**
   - 实现 `session/manager.rs`（JSONL v3 读写、树形节点索引、分支切换、Fork、Label）；
   - 实现 `session/compaction.rs`（自动/手动 `/compact`、Branch Summary）；
   - 实现 `resources/`（`AGENTS.md`、Skills `/skill:name`、Prompt Templates `/template`）。
   - **验收**：用原生 `pi` 创建的 JSONL 会话文件可直接在本软件打开继续对话，本软件产生的会话也可被原生 `pi` 读取。
5. **M5 — DSH 工作台前端全量还原**
   - 精修 `ChatView`、`ThinkingBlock`、4 种 `ToolCard`（尤其是 `EditToolCard` 内联 Diff 与 `BashToolCard` 实时输出）、`Composer`（`/` 命令与 `@` 文件补全、图片粘贴）；
   - 实现右侧 `RightWorkbench`（`FileTreeTab` 代码/Markdown/图片预览、`ChangesDiffTab`、`ContextStatsTab`）及 `SessionTreeModal` 可视化树。
   - **验收**：视觉与交互结构对齐 DSH，支持拖拽右侧面板宽度、折叠 56px 左侧栏与 `<768px` 抽屉模式。
6. **M6 — 嵌入式多 Tab 终端与跨平台打磨**
   - 实现 `terminal/pty.rs`（`portable-pty`）与前端 `TerminalTab.tsx`（`xterm.js` + Fit + 主题色同步）；
   - 完善 Windows 路径/换行符/ConPTY 边界测试、长会话滚动性能、错误边界提示。
   - **验收**：完整端到端编码闭环，Windows 下可稳定日常开发使用。

---

## 5. 文档索引

- [01-BACKEND-CORE-AND-PROVIDERS.md](./01-BACKEND-CORE-AND-PROVIDERS.md)：配置 Schema、凭证解析优先级、统一消息/流事件模型、4 大协议细节、Agent 循环状态机。
- [02-TOOLS-SESSION-COMPACTION.md](./02-TOOLS-SESSION-COMPACTION.md)：4 大工具实现细则、JSONL v3 树状会话结构、Compaction 与 Branch Summary 算法、资源加载规范。
- [03-TAURI-IPC-AND-PTY.md](./03-TAURI-IPC-AND-PTY.md)：Tauri v2 Command / Channel IPC 完整契约、Workspace API、PTY 终端协议。
- [04-FRONTEND-DSH-UI-SPEC.md](./04-FRONTEND-DSH-UI-SPEC.md)：DSH `--dsw-*` Token 与 Tailwind v4 映射、组件层级、交互状态与像素级排版规范。
