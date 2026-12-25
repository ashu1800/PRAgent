# 03 — Tauri v2 前后端 IPC 契约与 PTY 终端规范

> **设计原则**：
> 1. 所有 Rust Command 返回 `Result<T, AppError>`，`AppError` 通过 `serializer.serialize_str(&self.to_string())` 序列化为纯字符串错误消息（`src-tauri/src/error.rs`）。
> 2. 高频流式数据（LLM Token、Thinking Delta、Bash 输出、PTY 终端输出）**严禁使用全局 `app.emit`**，全部使用 **Tauri v2 `tauri::ipc::Channel<T>`** 点对点流式推送，确保多会话切换时零串流、低开销。

---

## 1. 核心数据流与 Channel 事件协议

### 1.1 `AgentStreamEvent` (`Channel<AgentStreamEvent>`)
前端在调用 `agent_prompt` / `session_compact` 时传入一个 `Channel`（无 `agent_continue` 命令），生命周期内接收强类型事件（Rust `#[serde(tag = "type", rename_all = "camelCase")]`，当前共 **37 个变体**，完整定义以 `src-tauri/src/agent/runner.rs` 与 `src/types/ipc.ts` 为准）：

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
  | { type: "messageEnd"; entryId: string; usage?: TokenUsage; contextTokens?: number; stopReason: StopReason; api: ApiProtocol; provider: string; modelId: string }
  | { type: "queueUpdated"; steering: QueuedInput[]; followUp: QueuedInput[]; recovered?: QueuedInput[] }
  | { type: "retrying"; attempt: number; maxAttempts: number; delayMs: number; reason: string }
  | { type: "compactionStart"; reason: "auto" | "manual" }
  | { type: "compactionProgress"; progress: CompactionProgressInfo }
  | { type: "compactionEnd"; entryId: string; summary: string; tokensBefore: number; firstKeptEntryId: string; contextStats?: ContextStats }
  | { type: "runFinished"; sessionId: string; runId: string; status: "completed" | "aborted" | "error"; error?: string; errorKind?: RunErrorKind };
// 另有：computerUseStatus、inlineBashStart、inlineBashDelta、planModeChanged、
// planReviewRequested/Resolved、toolApprovalRequested/Resolved、userQuestionRequested/Resolved、
// goalUpdated、todoListUpdated、timelineUpdated、teamUpdated、subagentUpdated、
// subagentInboxAppended、userMessageAppended、sessionRenamed。
```

---

## 2. Tauri Commands 核心清单

> `src-tauri/src/lib.rs` 当前在 22 个命令模块下共注册 **172 个** `#[tauri::command]`（`agent_cmd` 16、`clipboard_cmd` 3、`coding_tools_cmd` 1、`composer_cmd` 2、`computer_use_cmd` 2、`config_cmd` 19、`fingerprint_cmd` 1、`fingerprint_reference` 1、`jobs_cmd` 6、`mcp_cmd` 20、`plugins_cmd` 16、`remote_workspace_cmd` 7、`session_cmd` 17、`session_import_cmd` 2、`skills_cmd` 8、`subagent_cmd` 5、`task_evidence_cmd` 4、`terminal_cmd` 4、`timeline_cmd` 8、`tray_cmd` 8、`updater_cmd` 4、`workspace_cmd` 18）。下表仅列常用核心命令，完整签名以 `src-tauri/src/commands/` 和 `src/lib/tauri.ts` 为准。

### 2.1 Agent 运行控制 (`commands/agent_cmd.rs`)
| Command 名 | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `agent_prompt` | `sessionId: string`, `text: string`, `images?: ImageAttachment[]`, `mode?: "normal" \| "steer" \| "followUp"`, `expandResources?: boolean`, `onEvent: Channel<AgentStreamEvent>` | `Promise<{ runId: string; queued: boolean }>` | 空闲时立即启动 Run；运行中按 `mode`（默认 `"steer"`）入队 |
| `agent_abort` | `sessionId: string`, `queuedInput?: QueuedInterrupt` | `Promise<void>` | 触发 `CancellationToken`，中止 HTTP 流并清理子进程树 |
| `agent_remove_queued` | `sessionId: string`, `queueType: "steer" \| "followUp"`, `itemId: string` | `Promise<QueuedInput \| null>` | 从待发队列撤回一条消息 |
| `agent_set_model` | `sessionId: string`, `provider: string`, `modelId: string` | `Promise<ThinkingLevel>` | 追加 `ModelChange` 节点并返回钳制后的推理档位 |
| `agent_set_thinking` | `sessionId: string`, `level: ThinkingLevel` | `Promise<void>` | 追加 `ThinkingLevelChange` 节点 |

### 2.2 Session 与 Tree 管理 (`commands/session_cmd.rs`)
| Command 名 | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `session_list` | `cwd?: string`, `limit?: number`, `sessionIds?: string[]` | `Promise<SessionSummary[]>` | 扫描 `~/.pragent/sessions/` |
| `session_create` | `cwd: string`, `provider?: string`, `modelId?: string`, `thinkingLevel?: ThinkingLevel`, `planMode?: boolean`, `goalObjective?: string`, `maxGoalRounds?: number`, `worktreeRevision?: string` | `Promise<SessionLoadedState>` | 新建 JSONL v3 文件 |
| `session_load` | `sessionPath: string` | `Promise<SessionLoadedState>` | 解析 JSONL 构建内存树 |
| `session_get_tree` | `sessionId: string` | `Promise<SessionTreeNode[]>` | 返回树形节点列表 |
| `session_switch_branch` | `sessionId: string`, `targetEntryId: string`, `summarizeAbandoned?: boolean`, `requiredEntryId?: string` | `Promise<SessionLoadedState>` | 执行 `/tree` 跳转，可选生成 `BranchSummary` |
| `session_fork` | `sessionId: string`, `entryId: string`, `beforeUserMessage?: boolean`, `worktreeRevision?: string` | `Promise<SessionLoadedState>` | 执行 `/fork` 派生新会话文件 |
| `session_set_label` | `sessionId: string`, `targetId: string`, `label: string \| null` | `Promise<void>` | 写入/清除标签 |
| `session_rename` | `sessionId: string`, `name: string` | `Promise<void>` | 更新会话显示名称 |
| `session_compact` | `sessionId: string`, `customInstructions?: string`, `onEvent: Channel<AgentStreamEvent>` | `Promise<void>` | 手动触发 `/compact`（含 `compactionProgress`） |
| `session_delete` | `sessionPath: string` | `Promise<void>` | 删除指定会话文件 |

**`SessionLoadedState` 关键结构**：
```typescript
export interface SessionLoadedState {
  sessionId: string;
  sessionPath: string;
  cwd: string;
  worktree?: SessionWorktree;
  worktreeUnavailable?: boolean;
  name?: string;
  activeLeafId: string | null;
  activeProvider: string;
  activeModelId: string;
  thinkingLevel: ThinkingLevel;
  planMode: boolean;
  goalState?: GoalState | null;
  todoList?: TodoItem[];
  timelineView?: TimelineView;
  teamView?: TeamView;
  linearEntries: DisplayEntry[];
  totalEntries: number;
  loadWarnings?: string[];
  recoveredInputs?: QueuedInput[];
  hasUnknownToolOutcomes?: boolean;
  contextStats: ContextStats;
}
```

### 2.3 配置、模型、认证与静态资源 (`commands/config_cmd.rs`)
| Command 名 | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `config_get_state` | `cwd?: string` | `Promise<ConfigBundle>` | 返回合并后的 `PiSettings`、`ModelsConfig`（仅用户自定义 Provider）、脱敏 `AuthStatus`、`UiPreferences` |
| `config_save_settings` | `settings: object`, `scope: "global" \| "project"`, `cwd?: string` | `Promise<void>` | 全局作用域按字段递归合并（`null` 删除字段、数组整体替换）；项目作用域禁止写入全局权限/工具等字段 |
| `config_save_models` | `models: ModelsConfig` | `Promise<void>` | 写回 `~/.pragent/models.json`（或 `$PRAGENT_AGENT_DIR/models.json`） |
| `config_save_auth_key` | `provider: string`, `apiKey: string \| null`, `keyId?: string` | `Promise<void>` | 新增/更新/删除 `auth.json` 中的 `api_key`（支持按 `keyId` 绑定） |
| `config_save_ui_prefs` | `prefs: UiPreferences` | `Promise<void>` | 写回 `<agent_dir>/ui-prefs.json` |
| `resources_list` | `cwd: string` | `Promise<ResourcesBundle>` | 扫描返回可用 `skills` 与 `promptTemplates` |

### 2.4 工作区文件树、Diff 与 Git (`commands/workspace_cmd.rs`)
| Command 名 | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `workspace_pick_directory` | 无 | `Promise<string \| null>` | 原生系统文件夹选择框 |
| `workspace_list_tree` | `cwd: string`, `relPath?: string`, `maxDepth?: number` | `Promise<FileTreeNode[]>` | 尊重 `.gitignore` 枚举目录树 |
| `workspace_search_files` | `cwd: string`, `query: string`, `limit?: number` | `Promise<string[]>` | `@` 文件引用模糊补全 |
| `workspace_read_file_preview` | `cwd: string`, `path: string` | `Promise<FilePreviewPayload>` | 文本上限 `512 KiB`，图片上限 `10 MiB` |
| `workspace_git_status_and_diff` | `cwd: string` | `Promise<GitWorkspaceDiff>` | 返回变更文件及结构化 Unified Diff Hunks |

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
   - 探测 `pwsh.exe`（PowerShell 7） -> 回退 `powershell.exe` -> 或优先用户设置 `shellPath`（`settings.shell_path`）。
   - 注入环境变量：`TERM=xterm-256color`、`COLORTERM=truecolor`（未设置 `LANG`）。
2. **异步读取与线程安全**：
   - `portable-pty` 的 `MasterPty` 与 `Reader`/`Writer` 为同步阻塞 IO，每个终端开一个独立 `std::thread::spawn` 读取 `reader.read(&mut buf)`，将原始字节用 UTF-8 增量解码器（`String::from_utf8_lossy` 或流式 UTF-8 缓冲防止把一个汉字字节拆半）通过 `onData.send(...)` 发给前端。
   - **写入防阻塞**：通过 `tokio::sync::mpsc` 或 `Mutex<Box<dyn Write + Send>>` 保护 `writer`。
3. **窗口关闭清理**：
   - 在 Tauri `RunEvent::Exit` 或 `on_window_event(CloseRequested)` 中遍历 `TerminalManager` 杀掉所有存活 PTY 与子进程，同时中止所有运行中的 Agent `CancellationToken`，避免应用退出后后台残留僵尸进程。

---

## 4. Tauri v2 权限配置 (`src-tauri/capabilities/default.json`)
使用细粒度插件权限（未使用 `dialog:default` / `opener:default` / `clipboard-manager:default` 宽泛集合）：
- `core:default` 及所需的 `core:window:allow-*`
- `dialog:allow-open`、`dialog:allow-save`
- `opener:allow-open-url`（带 URL allowlist）
- `clipboard-manager:allow-write-text`
- `notification:allow-*`
- 注意：**文件读写与 Shell 执行全部走 Rust 自定义 Command 与 Tools，不开放高危泛用前端 `fs` / `shell` 权限给 WebView**，安全性更高且跨平台逻辑统一。
