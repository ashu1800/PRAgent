# 04 — 前端视觉、Tailwind v4 主题映射与 DSH 交互规范

> **视觉对齐原则**：100% 复刻 **DeepSeek Harness（DSH）Web UI** 的极简克制美学——**单色品牌主色调**（Light 下近黑、Dark 下近白）+ **DeepSeek Blue (`#4176E6`) 仅作为交互强调色（Accent）**；所有组件通过 CSS 变量语义化 Token（映射自 `--dsw-alias-*`）接入 **Tailwind CSS v4 `@theme`**，禁止在组件中硬编码颜色值，确保 Light / Dark / System 主题无缝零闪烁切换。

---

## 1. 设计 Token 与 Tailwind CSS v4 配置

### 1.1 `index.html` 防闪烁主题初始化脚本
在 React 挂载前同步读取 `localStorage.getItem("pragent-theme")`（与后端 `dsh-ui.json` 保持同步）并设置 `<html data-theme="light|dark">` 与根字体缩放变量 `--dsw-font-size-base`（默认 `14px`，可调 `12px ~ 17px`），杜绝白屏闪烁（FOUC）。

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

### 精确几何规则（仿 DSH）
1. **LeftSidebar**：
   - 展开宽度：`260px`；折叠为 Rail 模式时平滑过渡至 **`56px`**（`transition-[width] duration-200`），Rail 下仅保留图标（新建、目录、历史、设置），无文字换行抖动。
   - 视口 `< 768px` 时自动切换为**模态 Drawer 抽屉**，支持点击遮罩关闭与 `Esc` 关闭。
   - 底部固定 `sidebar.settings` 入口按钮 + 主题快捷切换图标。
2. **MainPane TopBar（高 `48px`）**：
   - 左侧：当前工作区 `cwd` 路径徽章（点击可切换目录）+ 可双击重命名的会话标题。
   - 右侧：
     - **Session Tree 按钮**（显示分支指示器，如 `Branch · 36 nodes`，点击弹出 `SessionTreeModal`）；
     - **Context 用量胶囊**（如 `42.1k / 200k · 21%`，点击可快速触发 `/compact` 或打开右侧 Context Tab）；
     - **RightWorkbench 折叠/展开按钮**（快捷键 `Ctrl+B` / `Ctrl+\``）。
3. **RightWorkbench（右侧多标签工作台）**：
   - 左侧边缘有 `4px` 可拖拽 Splitter（鼠标悬停高亮 `--dsw-accent`），宽度范围 `320px ~ 65%` 视口，拖拽结束持久化到 `uiPrefs`。
   - 4 个固定 Tab：`Files`（文件树 + 预览）、`Changes`（会话修改 / Git Diff）、`Terminal`（多 Tab `xterm.js`）、`Context`（Token 明细 / Skills / `AGENTS.md`）。

---

## 3. 核心交互与组件明细

### 3.1 主对话流与消息呈现 (`ChatView` & `MessageBubble`)
- **自动贴底（Smart Auto-scroll）**：仅当用户本来就在底部（距离底部 `< 60px`）时随流式输出自动滚动；用户向上滚回查看历史时立即锁定滚动位置，并在右下角浮现“回到底部”胶囊按钮。
- **ThinkingBlock（思考折叠块）**：
  - 流式思考中：展开态只显示一个「正在分析请求」标题（不与内层「思考」标题重复），内容实时跟随；
  - 思考结束：自动收起为「深度思考完成，用时 X」+ 段落预览，严格遵守 `settings.hideThinkingBlock` 全局设置。
- **Compaction / BranchSummary 分隔卡**：
  - 居中横向虚线分隔 + 温和标签徽章（`Context compacted · 128k → 24k tokens`），点击可展开查看生成的结构化摘要正文。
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
  - **Model Picker 胶囊**：显示当前 `provider / modelId`，点击弹出快速搜索切换面板（支持收藏/已启用模型过滤）。
  - **Thinking Level 胶囊**：`Off / Minimal / Low / Medium / High / XHigh` 循环或下拉切换（根据当前模型 `reasoning: true/false` 自动置灰或启用）。

### 3.4 Session Tree 可视化分支选择器 (`SessionTreeModal`)
1. 接收 `session_get_tree` 返回的节点列表，用 SVG/Canvas + 缩进树线渲染出清晰的多分支拓扑（类似 Git Graph）：
   - 高亮当前 `activePath`（使用 `--dsw-accent` 连线）；
   - 显示节点类型图标（User / Assistant / Compaction / BranchSummary / Label 书签徽章）；
   - 顶部支持过滤开关：`All` / `User Prompts Only` / `Labeled`。
2. 选中任意历史节点后的操作栏：
   - **Jump Here（切换分支）**：弹出可选复选框 `Summarize abandoned branch?` -> 调用 `session_switch_branch`；
   - **Fork New Session（分叉为独立新会话）**：调用 `session_fork`；
   - **Set Label（打书签）**：调用 `session_set_label`。

### 3.5 右侧工作台 4 大 Tab (`RightWorkbench`)
1. **`Files` Tab**：上方（或左侧子栏）为懒加载文件树（图标区分目录/语言），下方/右侧点击文件即用 Shiki 高亮预览代码、渲染 Markdown 或预览图片，带“复制路径 / 引用到对话 (`@file`)”快捷按钮。
2. **`Changes` Tab**：汇总当前 Git 变更（若非 Git 仓库则显示本会话工具修改过的文件清单），点击文件展示完整 Unified Diff。
3. **`Terminal` Tab**：
   - 顶部 Tab 栏：`+` 新建终端、双击 Tab 重命名、`×` 销毁终端；
   - 集成 `@xterm/xterm` + `FitAddon`（使用 `ResizeObserver` 监听右侧面板拖拽自动 `fit()` 并触发 `terminal_resize`）；
   - 终端配色表（background, foreground, cursor, selection, ANSI 16 色）随 `[data-theme="light|dark"]` 动态更新，完美融入 DSH 视觉。
4. **`Context` Tab**：
   - 上下文进度条（System Prompt + `AGENTS.md` + 对话历史 / `contextWindow`）；
   - 手动 `Compact Now` 按钮（支持填写 custom instructions）；
   - 列出当前生效的 `AGENTS.md` 路径、可用 `Skills` 列表与 `Prompt Templates` 列表（只读排查非常实用）。

### 3.6 Models & Settings 弹窗 (`SettingsModal` & `ModelsSettings`)
采用现代化双栏布局：左侧为浅灰导航（搜索、分组、版本与配置目录），右侧为 24px 页面标题 + 分组卡片；分组标题位于卡片外，行内使用主题化胶囊与分段控件。
- **General / Appearance**：主题（System / Light / Dark）、基础字号滑块（`12px ~ 17px`）、默认工作区目录、是否隐藏 Thinking 块。
- **Agent & Compaction**：默认 Thinking 级别、思考 Token 预算（Minimal/Low/Medium/High）、自动压缩阈值（`thresholdPercent`，默认 90%）与 `keepRecentTokens`、默认 Shell（Windows 下可选 Git Bash / pwsh / powershell）。自动压缩始终启用，不提供开关。
- **Providers & Models**：
  - 左侧 Provider 列表（仅显示用户在 `models.json` 中自定义的 Provider；PRAgent 不内置任何供应商）；
  - 右侧配置卡片：API Key 输入框（写入 `auth.json`，显示环境变数状态如 `Detected from $OPENAI_API_KEY`）、Base URL 覆盖、API 协议选择（`openai-completions` / `openai-responses` / `anthropic-messages` / `google-generative-ai`）、自定义模型增删改（`id`, `contextWindow`, `maxTokens`, `reasoning` 开关）——直接持久化至 `~/.pi/agent/models.json`。
- **MCP Servers**：服务器列表与连接状态、工具数量/名称、重连与删除；支持新增/编辑 stdio 或 Streamable HTTP 服务器，配置持久化至 `~/.pi/agent/mcp.json`（详见 `docs/05-MCP-SERVERS.md`）。

---

## 4. 给 DeepSeek 编写代码时的执行约定

向 DeepSeek 下发本套规范时，建议按 `00-OVERVIEW-AND-ROADMAP.md` 中的 **M1 → M6** 逐阶段投喂：
1. 每次只投喂对应里程碑涉及的文档章节，并要求 DeepSeek **先创建完整类型定义，再写实现与单元测试**；
2. 后端每个里程碑完成后运行 `cargo check` / `cargo test` 验证通过，再进入下一阶段；
3. 前端严格从 `src/types/ipc.ts` 与 `src/styles/tokens.css` 起步，严禁绕过 `--dsw-*` 变量写死色值，确保一次性交付高一致性视觉效果。
