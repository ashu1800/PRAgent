# 04 — 前端视觉、Tailwind v4 主题映射与 DSH 交互规范

> [!WARNING]
> **历史设计稿（已由后续实现演进覆盖）**：本文保留早期 DSH 初始视觉方案供参考。当前实际实现已演进为 `--ui-*` 语义 token 体系（旧 `--dsw-*` 变量仅保留为别名指向 `--ui-*`）、6 套调色板（`claude` 定义于 `:root`，另含 `harness`（灰阶清蓝）、`aurora`（`index.html` 默认）、`forest`、`dusk`、`rose`）、Light/Dark 双模式（无 `System`）、5 个本地可变字体（`public/fonts/`）、`ui-prefs.json`（默认位于 `~/.pragent/`，可用 `PRAGENT_AGENT_DIR` 覆盖）以及无右侧 `RightWorkbench` 的 `TitleBar (40px)` + `LeftSidebar (288px, 216..420px)` + `MainViewHost` 布局。下文关键事实已同步修正，完整交互以[工作台指南](12-WORKBENCH.md)和[动效方案](15-MOTION.md)为准。

> **视觉对齐原则**：早期原型复刻 **DeepSeek Harness（DSH）Web UI** 的极简克制美学——所有组件通过 CSS 变量语义化 Token（现为 `--ui-*`，旧 `--dsw-*` 已别名至 `--ui-*`）接入 **Tailwind CSS v4 `@theme`**，禁止在组件中硬编码颜色值，确保 Light / Dark 主题与多调色板无缝切换。

---

## 1. 设计 Token 与 Tailwind CSS v4 配置

### 1.1 `index.html` 防闪烁主题初始化脚本
在 React 挂载前同步读取 `localStorage.getItem("pragent-theme")` 与调色板（默认 `data-palette="aurora"`，与后端 `~/.pragent/ui-prefs.json` 保持同步），设置 `<html data-theme="light|dark" data-palette="...">` 与根字体缩放变量（默认 `14px`，可调 `12px ~ 17px`），杜绝白屏闪烁（FOUC）。此外项目在 `public/fonts/` 下随包内置 5 个本地可变字体：`InterVariable.woff2`、`NotoSerifVariable.woff2`、`JetBrainsMonoVariable.woff2`、`JetBrainsMonoItalicVariable.woff2`、`ClaudeStylePixel.woff2`。

### 1.2 `src/styles/tokens.css`（DSH 语义色彩系统）
```css
:root,
[data-theme="light"] {
  /* 品牌单色与 DeepSeek Blue 强调色 */
  --dsw-brand-primary: #18181b;
  --dsw-brand-primary-fg: #ffffff;
  --dsw-accent: #4176e6;
  --dsw-accent-hover: #3363cc;
  --dsw-accent-subtle: rgba(65, 118, 230, 0.10);

  /* 背景层级（主画布 / 侧栏 / 浮层卡片 / 悬停） */
  --dsw-bg-canvas: #ffffff;
  --dsw-bg-sidebar: #f7f8fa;
  --dsw-bg-surface: #f4f5f7;
  --dsw-bg-elevated: #ffffff;
  --dsw-bg-hover: rgba(24, 24, 27, 0.05);
  --dsw-bg-active: rgba(65, 118, 230, 0.10);
  --dsw-bg-code: #f6f8fa;

  /* 文本层级 */
  --dsw-text-primary: #18181b;
  --dsw-text-secondary: #52525b;
  --dsw-text-muted: #8b8d98;

  /* 边框与分割线 */
  --dsw-border-subtle: #e4e4e7;
  --dsw-border-strong: #d4d4d8;
  --dsw-border-focus: #4176e6;

  /* 状态色 */
  --dsw-success: #16a34a;
  --dsw-success-bg: rgba(22, 163, 74, 0.10);
  --dsw-warning: #d97706;
  --dsw-warning-bg: rgba(217, 119, 6, 0.10);
  --dsw-danger: #dc2626;
  --dsw-danger-bg: rgba(220, 38, 38, 0.10);

  /* Diff 专用色 */
  --dsw-diff-add-bg: rgba(22, 163, 74, 0.12);
  --dsw-diff-add-text: #15803d;
  --dsw-diff-del-bg: rgba(220, 38, 38, 0.12);
  --dsw-diff-del-text: #b91c1c;

  /* 字体与字号缩放 */
  --dsw-font-size-base: 14px;
  --dsw-font-sans: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --dsw-font-mono: "JetBrains Mono", "Cascadia Code", "Fira Code", Consolas, monospace;
}

[data-theme="dark"] {
  --dsw-brand-primary: #f4f4f5;
  --dsw-brand-primary-fg: #111113;
  --dsw-accent: #5b8def;
  --dsw-accent-hover: #709cf2;
  --dsw-accent-subtle: rgba(91, 141, 239, 0.15);

  --dsw-bg-canvas: #111214;
  --dsw-bg-sidebar: #16171a;
  --dsw-bg-surface: #1b1d21;
  --dsw-bg-elevated: #202227;
  --dsw-bg-hover: rgba(255, 255, 255, 0.06);
  --dsw-bg-active: rgba(91, 141, 239, 0.16);
  --dsw-bg-code: #181a1f;

  --dsw-text-primary: #eceef2;
  --dsw-text-secondary: #a1a5b0;
  --dsw-text-muted: #6f7480;

  --dsw-border-subtle: #272930;
  --dsw-border-strong: #373a43;
  --dsw-border-focus: #5b8def;

  --dsw-success: #22c55e;
  --dsw-success-bg: rgba(34, 197, 94, 0.14);
  --dsw-warning: #f59e0b;
  --dsw-warning-bg: rgba(245, 158, 11, 0.14);
  --dsw-danger: #ef4444;
  --dsw-danger-bg: rgba(239, 68, 68, 0.14);

  --dsw-diff-add-bg: rgba(34, 197, 94, 0.16);
  --dsw-diff-add-text: #86efac;
  --dsw-diff-del-bg: rgba(239, 68, 68, 0.16);
  --dsw-diff-del-text: #fca5a5;
}
```

### 1.3 `src/styles/global.css`（Tailwind v4 `@theme` 映射）
```css
@import "tailwindcss";
@import "./tokens.css";

@theme {
  --color-canvas: var(--dsw-bg-canvas);
  --color-sidebar: var(--dsw-bg-sidebar);
  --color-surface: var(--dsw-bg-surface);
  --color-elevated: var(--dsw-bg-elevated);
  --color-hover: var(--dsw-bg-hover);
  --color-active: var(--dsw-bg-active);
  --color-code: var(--dsw-bg-code);

  --color-brand: var(--dsw-brand-primary);
  --color-brand-fg: var(--dsw-brand-primary-fg);
  --color-accent: var(--dsw-accent);
  --color-accent-hover: var(--dsw-accent-hover);
  --color-accent-subtle: var(--dsw-accent-subtle);

  --color-tx-primary: var(--dsw-text-primary);
  --color-tx-secondary: var(--dsw-text-secondary);
  --color-tx-muted: var(--dsw-text-muted);

  --color-bd-subtle: var(--dsw-border-subtle);
  --color-bd-strong: var(--dsw-border-strong);
  --color-bd-focus: var(--dsw-border-focus);

  --font-sans: var(--dsw-font-sans);
  --font-mono: var(--dsw-font-mono);
}
```
使用示例：组件直接写 `bg-canvas text-tx-primary border-bd-subtle hover:bg-hover focus:border-bd-focus`，既享受 Tailwind 开发效率，又 100% 遵守 DSH 语义主题系统。

---

## 2. 整体布局与响应式几何 (`AppShell`)

```text
┌───────────────────────────────────────────────────────────────────────────────┐
│ [LeftSidebar] │            [MainPane: TopBar + Chat + Composer]   │ [RightWorkbench]
│  260px / 56px │ ┌───────────────────────────────────────────────┐ │  380px~720px (可拖拽)
│               │ │ TopBar: 会话标题 | Tree 分支徽章 | 工作区切换  │ │ ┌────────────────────┐
│ • 新建会话     │ ├───────────────────────────────────────────────┤ │ │ Tabs:              │
│ • 工作区切换   │ │                                               │ │ │ [Files][Diff][Term]│
│               │ │               ChatView (居中 max-w-3xl)        │ │ │        [Context]   │
│ [会话列表]     │ │   • User Bubble (右对齐或紧凑卡片)             │ │ ├────────────────────┤
│  - Session 1  │ │   • Assistant Turn:                           │ │ │                    │
│  - Session 2  │ │      - ThinkingBlock (可折叠)                 │ │ │  文件树 / 代码预览  │
│  ...          │ │      - Markdown 文本                           │ │ │  或 Diff / 终端    │
│               │ │      - ToolCard (read/write/edit/bash)        │ │ │  xterm.js 实例     │
│               │ │   • Compaction / BranchSummary 分隔卡片       │ │ │                    │
│               │ ├───────────────────────────────────────────────┤ │ │                    │
│               │ │ [QueueBanner: Steering / Follow-up 队列]      │ │ │                    │
│ ───────────── │ │ [Composer: 输入框 + / 与 @ 浮层 + 模型/思考胶囊]│ │ │                    │
│ [Settings]    │ └───────────────────────────────────────────────┘ │ └────────────────────┘
└───────────────────────────────────────────────────────────────────────────────┘
```

### 精确几何规则（当前实现）
1. **LeftSidebar**：
   - 默认宽度：`288px`（可拖拽范围 `216px ~ 420px`）；折叠后收起至 **`width: 0`**（无 56px Rail 模式）。
   - 视口 `< 768px` 时切换为模态 Drawer 抽屉，支持点击遮罩关闭与 `Esc` 关闭。
   - 底部固定 `sidebar.appSettings` 入口、`ThemePicker` 调色板选择器与亮/暗主题切换按钮。
2. **TitleBar（高 `--ui-titlebar-h: 40px`）**：
   - 不包含工作区 `cwd` 切换器、Tree 按钮或 Context 用量胶囊（`SessionTreeModal` 通过 `Mod+Shift+T` 或 `/tree` 打开，上下文用量位于 `ComposerMetricsBar`）。
   - 常用快捷键：`Ctrl+B` 切换侧栏、`Ctrl+\`` 切换终端、`Mod+\` 切换最近工具视图。
3. **MainViewHost（无独立 `RightWorkbench`）**：
   - 主区域切换不同视图：`chat`、`files`、`changes`（含 `PullRequestPanel`）、`terminal`、`plan`、`plugins` 以及插件页签；不再存在独立右侧分栏或 `ContextStatsTab`。

---

## 3. 核心交互与组件明细

### 3.1 主对话流与消息呈现 (`ChatView` & `MessageBubble`)
- **自动贴底（Smart Auto-scroll）**：仅当用户本来就在底部（`BOTTOM_SLACK_PX = 64` px）时随流式输出自动滚动；用户向上滚回查看历史时立即锁定滚动位置，并在右下角浮现“回到底部”胶囊按钮。
- **ThinkingBlock（思考折叠块）**：
  - 流式思考中：展开态只显示一个「正在分析请求」标题（不与内层「思考」标题重复），内容实时跟随；
  - 思考结束：自动收起为「深度思考完成，用时 X」+ 段落预览，严格遵守 `settings.hideThinkingBlock` 全局设置。
- **压缩进行中状态与分隔卡**：
  - 执行压缩期间渲染 `CompactionStatusCard`（展示阶段、实时计时、动态状态说明、流式接收字数与真实分段进度）；
  - 完成后渲染居中分隔标签徽章（`Context compacted · 128k → 24k tokens`），点击可展开查看生成的结构化摘要正文。
- **MarkdownRenderer**：
  - 支持 GFM 表格、任务列表、KaTeX 公式、Shiki 代码语法高亮；
  - 每个代码块顶部栏展示语言名 + 一键复制按钮 + （可选）“在右侧预览/定位”图标。

### 3.2 4 大内置工具原子级卡片 (`ToolCard`)
DSH 风格工具卡片要求**紧凑、信息密度高、默认可折叠但关键变动直觉可见**：

1. **统一头部行（Header Row）**：
   - 状态指示灯：运行中（Accent 旋转/脉冲点）、成功（绿色勾）、失败（红色叉）；
   - 工具标签 + 核心参数摘要：
     - `Read`：`src/agent/runner.rs (lines 1-180)`
     - `Write`：`src/new_file.rs (+42 lines)`
     - `Edit`：`src/config/settings.rs (+12 -4)`
     - `Bash`：`$ cargo test --package pragent`
   - 右侧元信息：耗时（如 `320ms`）+ 展开/收起箭头。
2. **`EditToolCard`（重点精修）**：
   - 头部显示文件相对路径 + 增删行数徽章（`+N` 绿 / `-M` 红）；点击文件名直接在右侧 `Files` Tab 打开定位；
   - 展开体：直接消费 Rust `details.hunks` 渲染 **Unified Diff**（带旧行号/新行号双列、红绿行高亮、字符级变更微调高亮）。
3. **`BashToolCard`（重点精修）**：
   - 运行中自动展开尾部最后 8~12 行实时滚动输出；
   - 完成后：若输出较短默认保留预览，若过长折叠并显示退出码徽章（`Exit 0` / `Exit 1`）与“完整日志路径”（当触发 50KB 截断保存临时文件时提供点击打开）。

### 3.3 输入区 Composer 与快捷交互 (`Composer` & `QueueBanner`)
- **底部多行自适应输入框**（最大高度 `220px`）：
  - `Enter` 发送，`Shift+Enter` 换行；
  - **运行中行为**：输入框依然可用！直接输入并发送默认触发 **`Steer`（插队引导）**，按钮提示变为 `Steer`；`Alt+Enter`（或下拉选项）触发 **`Follow-up`（结束后追问）**；右侧提供红色 `Stop`（Abort）按钮。
  - **QueueBanner**：输入框上方紧凑条，列出待处理的 Steering / Follow-up 消息，每条带 `×` 撤回并恢复到输入框的按钮。
- **自动补全浮层（Popover）**：
  - 输入 `/` 开头：弹出命令补全列表，混合展示：
    - 内置指令：`/compact`、`/tree`、`/fork`、`/new`、`/model`、`/clear`
    - 扫描到的 Skills：`/skill:<name>`（带 description 副标题）
    - 扫描到的 Prompt Templates：`/<template-name>`（带 description）
  - 输入 `@`：调用 `workspace_search_files` 实时模糊搜索工作区文件，选中后插入 `@path/to/file`（发送时也可由前端/后端提示模型读取，保持 Pi 原生语义）。
- **图片附件支持**：支持粘贴剪贴板图片（`Ctrl+V`）或拖入图片文件，预览缩略图并转 Base64 随 `agent_prompt` 发送（仅当当前模型 `input` 包含 `"image"` 时激活或提示）。
- **底部状态控制胶囊栏**：
  - 统一使用 `ModelEffortSelector`（位于 `+` 旁），合并选择当前 `provider / modelId` 与推理强度（`ThinkingLevel` 含 7 档：`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`，按模型 `reasoning` 能力启用）。

### 3.4 Session Tree 可视化分支选择器 (`SessionTreeModal`)
1. 接收 `session_get_tree` 返回的节点列表，用 SVG/Canvas + 缩进树线渲染出清晰的多分支拓扑（类似 Git Graph）：
   - 高亮当前 `activePath`（使用强调色连线）；
   - 显示节点类型图标（User / Assistant / Compaction / BranchSummary / Label 书签徽章）；
   - 顶部支持过滤开关：`All` / `User Prompts Only` / `Labeled`。
2. 选中任意历史节点后的操作栏：
   - **Jump Here（切换分支）**：弹出可选复选框 `Summarize abandoned branch?` -> 调用 `session_switch_branch`；
   - **Fork New Session（分叉为独立新会话）**：调用 `session_fork`；
   - **派生到独立工作区**：通过 `TreeTransferModal` 基于选定节点创建 Git linked worktree；
   - **Set Label（打书签）**：调用 `session_set_label`。

### 3.5 工作台主视图 (`MainViewHost`)
早期设计中的右侧 `RightWorkbench` 已演进为主区视图切换（无独立 `ContextStatsTab`）：
1. **`files`**：懒加载文件树 + 代码/Markdown/图片预览与代码导航、引用到对话（`@file`）。
2. **`changes`**：Git 暂存/未暂存审查、Unified Diff 选区引用与 `PullRequestPanel`（GitHub PR 检查）。
3. **`terminal`**：多 Tab `@xterm/xterm` + `FitAddon`（`ResizeObserver` 自适应，配色随 `[data-theme]` 同步）。
4. **`plan` / `plugins` / 插件页签**：计划查看、插件管理与插件自定义工作台视图。

### 3.6 Models & Settings 弹窗 (`SettingsModal` & `ModelsSettings`)
采用双栏布局：左侧为 3 组共 **8 项导航**（常规 / 智能体 / 模型 / 用量；扩展（`Skills` + `MCP`）/ 插件 / 快捷键；已归档），右侧为分组卡片设置页。
- **常规 (`general`)**：主题模式（Light / Dark，无 `System`）、调色板、基础字号与是否隐藏 Thinking 块（无默认工作区目录项）。
- **智能体 (`agent`)**：编程工具开关、桌面自动化配置、上下文压缩设置（UI 暴露 `thresholdPercent` 与 `compactionModel`；`keepRecentTokens` 可在 `settings.json` / `models.json` 配置）与默认 Shell。自动压缩始终启用，不提供关闭开关。
- **模型管理 (`models`)**：按「已启用供应商 / 已禁用供应商」分组折叠，支持列表与紧凑卡片双视图切换；通过 `AddProviderDialog` / `EditProviderDialog` 增删改供应商与模型（API 协议支持 `openai-completions` / `openai-responses` / `anthropic-messages` / `google-generative-ai`），并含 `FingerprintReferenceSettings`；配置持久化至 `~/.pragent/models.json`，密钥存入 `auth.json`。
- **扩展 (`extensions`)**：包含 `Skills` 与 `MCP Servers` 子页签，MCP 配置持久化至 `~/.pragent/mcp.json`（详见 `docs/05-MCP-SERVERS.md`）。

---

## 4. 给 DeepSeek 编写代码时的执行约定

向 DeepSeek 下发本套规范时，建议按 `00-OVERVIEW-AND-ROADMAP.md` 中的 **M1 → M6** 逐阶段投喂：
1. 每次只投喂对应里程碑涉及的文档章节，并要求 DeepSeek **先创建完整类型定义，再写实现与单元测试**；
2. 后端每个里程碑完成后运行 `cargo check` / `cargo test` 验证通过，再进入下一阶段；
3. 前端严格从 `src/types/ipc.ts` 与 `src/styles/tokens.css` 起步，严禁绕过 `--dsw-*` 变量写死色值，确保一次性交付高一致性视觉效果。
