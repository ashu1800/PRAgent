# 03 — Tauri v2 前后端 IPC 契约与 PTY 终端规范

> **设计原则**：
> 1. 所有 Rust Command 返回 `Result<T, AppError>`，`AppError` 序列化为 `{ code: string, message: string, details?: any }` 方便前端精准提示。
> 2. 高频流式数据（LLM Token、Thinking Delta、Bash 输出、PTY 终端输出）**严禁使用全局 `app.emit`**，全部使用 **Tauri v2 `tauri::ipc::Channel<T>`** 点对点流式推送，确保多会话切换时零串流、低开销。

---

## 1. 核心数据流与 Channel 事件协议

### 1.1 `AgentStreamEvent` (`Channel<AgentStreamEvent>`)
前端在调用 `agent_prompt` / `agent_continue` / `session_compact` 时传入一个 `Channel`，生命周期内接收如下强类型事件（Rust `#[serde(tag = "type", rename_all = "camelCase")]`）：

```typescript
export type AgentStreamEvent =
  | { type: "runStarted"; sessionId: string; runId: string }
  | { type: "turnStarted"; turnIndex: number }
  | { type: "messageStart"; entryId: string; role: "assistant" }
  | { type: "textDelta"; contentIndex: number; delta: string }
  | { type: "thinkingStart"; contentIndex: number }
  | { type: "thinkingDelta"; contentIndex: number; delta: string }
  | { type: "toolCallStart"; contentIndex: number; toolCallId: string; toolName: string }
  | { type: "toolCallArgsDelta"; contentIndex: number; partialJson: string }
  | { type: "toolCallReady"; toolCallId: string; toolName: string; arguments: Record<string, unknown> }
  | { type: "toolExecStart"; toolCallId: string; toolName: string }
  | { type: "toolExecOutputDelta"; toolCallId: string; stream: "stdout" | "stderr"; chunk: string }
  | { type: "toolExecEnd"; toolCallId: string; toolName: string; isError: boolean; durationMs: number; result: ToolResultPayload }
  | { type: "messageEnd"; entryId: string; usage?: TokenUsage; stopReason: StopReason }
  | { type: "queueUpdated"; steering: QueuedInput[]; followUp: QueuedInput[] }
  | { type: "retrying"; attempt: number; maxAttempts: number; delayMs: number; reason: string }
  | { type: "compactionStart"; reason: "auto" | "manual" }
  | { type: "compactionEnd"; entryId: string; summary: string; tokensBefore: number; firstKeptEntryId: string }
  | { type: "runFinished"; sessionId: string; runId: string; status: "completed" | "aborted" | "error"; error?: string };
```

---

## 2. Tauri Commands 全量清单

### 2.1 Agent 运行控制 (`commands/agent_cmd.rs`)
| Command 名 | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `agent_prompt` | `sessionId: string`, `text: string`, `images?: ImageAttachment[]`, `mode?: "normal" \| "steer" \| "followUp"`, `onEvent: Channel<AgentStreamEvent>` | `Promise<{ runId: string; queued: boolean }>` | 若会话空闲，立即启动 Run 并绑定 `onEvent`；若会话正在运行，按 `mode`（默认 `"steer"`）入队并触发 `queueUpdated` |
| `agent_abort` | `sessionId: string` | `Promise<void>` | 触发 `CancellationToken`，中止 HTTP 流并强杀正在执行的 Bash 进程树 |
| `agent_remove_queued` | `sessionId: string`, `queueType: "steer" \| "followUp"`, `itemId: string` | `Promise<QueuedInput | null>` | 从待发队列撤回一条消息（前端可放回输入框编辑） |
| `agent_set_model` | `sessionId: string`, `provider: string`, `modelId: string` | `Promise<void>` | 在当前会话树追加 `ModelChange` 节点 |
| `agent_set_thinking` | `sessionId: string`, `level: ThinkingLevel` | `Promise<void>` | 在当前会话树追加 `ThinkingLevelChange` 节点 |

### 2.2 Session 与 Tree 管理 (`commands/session_cmd.rs`)
| Command 名 | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `session_list` | `cwd?: string`, `limit?: number` | `Promise<SessionSummary[]>` | 扫描 `~/.pragent/sessions/`（按 `cwd` 过滤或全局），返回标题/首句/时间/消息数/路径 |
| `session_create` | `cwd: string`, `provider?: string`, `modelId?: string` | `Promise<SessionLoadedState>` | 新建 JSONL v3 文件，返回初始空状态与当前有效配置 |
| `session_load` | `sessionPath: string` | `Promise<SessionLoadedState>` | 解析 JSONL 构建内存树，返回全量树节点、默认活跃 `leafId`、线性化展示条目及当前模型/Thinking 状态 |
| `session_get_tree` | `sessionId: string` | `Promise<SessionTreeNode[]>` | 返回树形可视化所需节点列表（`id`, `parentId`, `type`, `previewText`, `label`, `timestamp`, `isOnActivePath`） |
| `session_switch_branch` | `sessionId: string`, `targetEntryId: string`, `summarizeAbandoned?: boolean` | `Promise<SessionLoadedState>` | 执行 `/tree` 跳转，可选自动生成 `BranchSummary` |
| `session_fork` | `sessionId: string`, `entryId: string` | `Promise<SessionLoadedState>` | 执行 `/fork` 派生新 `.jsonl` 会话文件并打开 |
| `session_set_label` | `sessionId: string`, `targetId: string`, `label: string \| null` | `Promise<void>` | 写入 `Label` 节点或清除标签 |
| `session_rename` | `sessionId: string`, `name: string` | `Promise<void>` | 写入 `SessionInfo` 节点更新会话显示名称 |
| `session_compact` | `sessionId: string`, `customInstructions?: string`, `onEvent: Channel<AgentStreamEvent>` | `Promise<void>` | 手动触发 `/compact`，支持传入聚焦压缩指令 |
| `session_delete` | `sessionPath: string` | `Promise<void>` | 删除指定 `.jsonl` 会话文件（若运行中先 Abort） |

**`SessionLoadedState` 关键结构**：
```typescript
export interface SessionLoadedState {
  sessionId: string;
  sessionPath: string;
  cwd: string;
  name?: string;
  activeLeafId: string | null;
  activeProvider: string;
  activeModelId: string;
  thinkingLevel: ThinkingLevel;
  /** 从 root 到 activeLeafId 的顺序展示条目（含 Message / Compaction / BranchSummary） */
  linearEntries: DisplayEntry[];
  /** 全量树节点总数与分支数 */
  totalEntries: number;
  contextStats: ContextStats;
}
```

### 2.3 配置、模型、认证与静态资源 (`commands/config_cmd.rs`)
| Command 名 | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `config_get_state` | `cwd?: string` | `Promise<ConfigBundle>` | 返回合并后的 `PiSettings`、`ModelsConfig`（仅用户自定义 Provider）、脱敏后的 `AuthStatus`（仅告知已配置哪家及掩码前缀 `sk-***1234`，或编辑弹窗按需读取）、`UiPreferences` |
| `config_save_settings` | `settings: object`, `scope: "global" \| "project"`, `cwd?: string` | `Promise<void>` | 全局作用域按字段递归合并，`null` 删除字段、数组整体替换，保留未涉及字段；项目作用域仍保存项目设置对象，不接受全局权限等字段 |
| `config_save_models` | `models: ModelsConfig` | `Promise<void>` | 写回 `~/.pi/agent/models.json` |
| `config_save_auth_key` | `provider: string`, `apiKey: string \| null` | `Promise<void>` | 新增/更新/删除 `auth.json` 中的 `api_key`（保留其他 provider 条目；旧 `oauth` 条目原样写回但不解析） |
| `config_save_ui_prefs` | `prefs: UiPreferences` | `Promise<void>` | 写回 `dsh-ui.json`（主题、字体大小、最近打开的 CWD 列表等） |
| `resources_list` | `cwd: string` | `Promise<ResourcesBundle>` | 扫描返回可用 `skills`（名称/描述/路径）、`promptTemplates`（命令名/描述/内容）、`agentsMdFiles`（路径列表） |

### 2.4 工作区文件树、Diff 与 Git (`commands/workspace_cmd.rs`)
| Command 名 | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `workspace_pick_directory` | 无 | `Promise<string \| null>` | 调用原生系统文件夹选择框（`tauri-plugin-dialog`） |
| `workspace_list_tree` | `cwd: string`, `relPath?: string`, `maxDepth?: number` | `Promise<FileTreeNode[]>` | 使用 `ignore` crate 尊重 `.gitignore` 枚举目录树（默认过滤 `.git`, `node_modules`, `target` 等巨型目录，支持懒加载子目录） |
| `workspace_search_files` | `cwd: string`, `query: string`, `limit?: number` | `Promise<string[]>` | 用于输入框 `@` 文件引用模糊自动补全（返回相对路径列表，上限 50 条） |
| `workspace_read_file_preview` | `cwd: string`, `path: string` | `Promise<FilePreviewPayload>` | 读取文件内容用于右侧预览面板（限制大小如 1MB，区分 text/image/binary） |
| `workspace_git_status_and_diff` | `cwd: string` | `Promise<GitWorkspaceDiff>` | 调用 `git status --porcelain` 与 `git diff` 返回变更文件清单及每文件结构化 Unified Diff Hunks（若非 Git 仓库，返回 `isGitRepo: false` 并回退展示当前会话工具修改的文件记录） |

### 2.5 嵌入式多 Tab PTY 终端 (`commands/terminal_cmd.rs`)
| Command 名 | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `terminal_spawn` | `cwd: string`, `cols: number`, `rows: number`, `onData: Channel<TerminalEvent>` | `Promise<{ terminalId: string; shellName: string }>` | 创建 PTY 会话并绑定输出 Channel |
| `terminal_write` | `terminalId: string`, `data: string` | `Promise<void>` | 向 PTY `stdin` 写入键盘输入 / 粘贴内容 |
| `terminal_resize` | `terminalId: string`, `cols: number`, `rows: number` | `Promise<void>` | 同步 `xterm.js` FitAddon 计算出的行列数 |
| `terminal_kill` | `terminalId: string` | `Promise<void>` | 关闭 PTY 并清理子进程树 |

```typescript
export type TerminalEvent =
  | { type: "data"; chunk: string } // UTF-8 字符串或 Base64 字节流
  | { type: "exit"; exitCode?: number };
```

---

## 3. Windows ConPTY 与 `portable-pty` 关键实现细节 (`terminal/pty.rs`)

1. **Shell 自动选择优先级（Windows）**：
   - 探测 `pwsh.exe`（PowerShell 7） -> 回退 `powershell.exe` -> 或优先用户设置 `defaultTerminalShell`。
   - 注入环境变量：`TERM=xterm-256color`、`COLORTERM=truecolor`、`LANG=en_US.UTF-8`。
2. **异步读取与线程安全**：
   - `portable-pty` 的 `MasterPty` 与 `Reader`/`Writer` 为同步阻塞 IO，每个终端开一个独立 `std::thread::spawn` 读取 `reader.read(&mut buf)`，将原始字节用 UTF-8 增量解码器（`String::from_utf8_lossy` 或流式 UTF-8 缓冲防止把一个汉字字节拆半）通过 `onData.send(...)` 发给前端。
   - **写入防阻塞**：通过 `tokio::sync::mpsc` 或 `Mutex<Box<dyn Write + Send>>` 保护 `writer`。
3. **窗口关闭清理**：
   - 在 Tauri `RunEvent::Exit` 或 `on_window_event(CloseRequested)` 中遍历 `TerminalManager` 杀掉所有存活 PTY 与子进程，同时中止所有运行中的 Agent `CancellationToken`，避免应用退出后后台残留僵尸进程。

---

## 4. Tauri v2 权限配置 (`src-tauri/capabilities/default.json`)
一期需声明的最小必要插件与权限：
- `core:default`
- `dialog:default`（选择项目文件夹、导出会话）
- `opener:default`（点击外部链接用系统浏览器打开、在文件管理器中定位文件 `reveal_item_in_dir`）
- `clipboard-manager:default`（复制代码块、粘贴图片/路径）
- 注意：**文件读写与 Shell 执行全部走 Rust 自定义 Command 与 Tools，不开放高危泛用前端 `fs` / `shell` 权限给 WebView**，安全性更高且跨平台逻辑统一。
