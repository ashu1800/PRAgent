# CLI JSONL 协议 v1

**语言：** 简体中文 | [English](09-CLI-JSONL-PROTOCOL.en.md)

PRAgent 的 `--mode json` 和 `--mode rpc` 使用 UTF-8 JSON Lines，每条记录占一行。字段名区分大小写；日志、参数解析失败和启动错误走 stderr，不是协议记录。`protocolVersion: 1` 是传输契约版本，与应用版本及会话 JSONL 的 `version: 3` 独立；桌面 IPC、Pi 导入和独立 CLI 子命令不使用此版本。

v1 保留已有顶层字段，只增加 `protocolVersion`，不会再套一层 `event` 或 `response`。客户端应允许新增字段、忽略未知事件，按 `type` 分发；未知主版本应停止解析。旧版 PRAgent 不返回 `protocolVersion`，也不认识 `get_protocol`，不能当作 v1。协议不是 JSON-RPC 2.0，不接收批量数组，也不是 ACP。

## 单次运行：`--mode json`

`pragent-cli --mode json --no-session "解释项目结构"` 启动一次 Agent 运行，需要可用模型配置。首行是 `type: "session"` 的会话头（含 `id`、`cwd`、会话格式 `version`）；后续为事件，正常开始后以 `runFinished` 结束。只有 `status: "completed"` 返回退出码 `0`；其它结果返回非零。没有终止事件时不要按成功处理。

`--tools` 只限定模型可用的内置工具范围，不授予额外权限。`code_structure`、`code_refactor`、`code_advisor`、`code_graph`、`code_debug`、`team_coordination` 还需要各自的全局开关及相应的会话权限；`context_search` 在智能上下文管理启用且当前分支有可用索引时按需加入。它们使用已有的 `toolExecStart` / `toolExecEnd` 事件，不新增 RPC 命令。配置与示例见[工具说明](02-TOOLS-SESSION-COMPACTION.md#110-高级编程工具)。

## 交互：`--mode rpc`

`pragent-cli --mode rpc --no-session` 在 stdin 接收命令、在 stdout 交错输出事件和结果。客户端应持续读取 stdout（以及独立读取 stderr），并为每个命令使用不同的字符串 `id`。命令用 `snake_case` 的 `type`；请求不需要 `protocolVersion`。了解版本不触发模型或工具：

```jsonl
{"id":"probe","type":"get_protocol"}
{"id":"inspect","type":"get_state"}
```

```jsonl
{"protocolVersion":1,"type":"response","command":"get_protocol","success":true,"id":"probe","data":{"protocol":"pragent-cli","version":1}}
```

正常命令回显 `id` 和命令名；成功返回 `data`，失败返回 `error` 字符串（仅供展示，不按文案分支）。无法解码的请求返回 `command: "parse"`、`success: false`，不回显 ID。一次命令失败不关闭连接。`prompt` 的成功响应只表示已启动或排队；事件可先于响应到达，运行结果看具有对应 `runId` 的 `runFinished`。需要精确关联事件时只在同一连接上运行一个会话；不是所有事件都带 `runId`。先处理待审批并等待运行终止，再关闭 stdin。

| 命令 | 参数（除 `id`） | 成功返回 `data` |
| --- | --- | --- |
| `get_protocol` | 无 | `protocol`, `version` |
| `get_state` | 无 | `sessionId`, `sessionFile`, `sessionName`, `cwd`, `isStreaming`, `pendingMessageCount`, `recoveredInputs`, `hasUnknownToolOutcomes`, `model`, `thinkingLevel`, `planMode`, `goalState`, `messageCount`, `contextStats` |
| `workspace_info` | 无 | `workspaceProtocol: 1`、`os`、`arch`、`cwd`（单数规范路径，受限会话额外返回 `agentMode: "readOnly"`）；旧版没有此能力 |
| `workspace_tree` / `workspace_preview` | `path` 为工作区相对路径，只有 `workspace_tree` 可省略 | `{files}`（一层）／文件预览（最大 512 KiB；支持语义导航的完整文本含修订标识）；拒绝越界 |
| `workspace_git_status` | 无 | `isGitRepo`、仓库的 `branch`、`headSha`、`files`（每项含 `path`、暂存和工作树状态字符）和 `omitted`；不生成提交快照 |
| `get_messages` / `get_session_stats` / `get_commands` | 无 | `{messages}`（活动路径的显示记录）/ `contextStats` 对象 / `{commands}`（可用 Skills 和模板，不是 RPC 方法列表） |
| `prompt` / `steer` / `follow_up` | `message`，可选 `images`（`data`, `mimeType`, 可选 `name`）；`prompt` 可选 `streamingBehavior`：`steer` / `followUp` | 已开始 `{runId, queued:false}` 或已排队 `{queued:true, mode}` |
| `send_recovered` / `remove_recovered` | `itemId`；`remove_recovered` 需 `mode`：`steer` / `followUp` | 前者同启动运行，后者 `{removed}` |
| `abort` / `abort_bash` | 无 | `abort` 返回 `{aborted:true, goal}`；`abort_bash` 返回 `{aborted:true}`（仅表示处理了停止命令，不保证运行已停止） |
| `set_model` / `cycle_model` | 前者 `provider`, `modelId` | `provider`, `modelId`（`cycle_model` 另含 `name`） |
| `set_thinking_level` / `cycle_thinking_level` | 前者 `level`（`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`） | `thinkingLevel` |
| `set_plan_mode` | `enabled` | `planMode` |
| `resolve_plan_review` | `reviewId`, `approved`，可选 `feedback` | `{resolved:true}` |
| `resolve_tool_approval` | `approvalId`, `approved`，可选 `feedback`, `allowForSession` | `{resolved:true}` |
| `goal_action` | `action`，可选 `objective`, `maxGoalRounds` | `goal`（可能为 `null`） |
| `compact` | 可选 `customInstructions` | `entryId`, `summary`, `tokensBefore`, `firstKeptEntryId` |
| `new_session` / `switch_session` / `fork` | 可选 `cwd` / `sessionPath` / `entryId` | `sessionId`, `cancelled` |
| `set_session_name` | `name` | `name` |
| `bash` | `command`，可选 `excludeFromContext` | `output`, `exitCode`, `cancelled`, `truncated`；Shell 非零退出码不是协议错误 |
| `export_html` | 可选 `outputPath` | `path` |

RPC 不提供桌面的结构化问答回复、MCP 登录或 Git 提交界面。`--no-tools` 只影响模型工具目录，不把显式 RPC 命令变成只读；`--no-session` 也不禁止 `export_html` 等显式写入。不要把拥有管理员权限的进程或不可信的输入直接接到此协议。

`workspace_*` 命令是同一 CLI 进程的只读工作区接口：文件与 Git 都以活动会话的 cwd 为准。客户端可用 `workspace_info` 验证运行端和目录，不得在远端失联时回退到本地同名路径。只读查询并不把整条 RPC 连接变为只读，也不代表 WSL／SSH 桌面功能已交付。

### 受限工作区会话

`pragent-cli workspace-rpc --cwd <绝对路径>` 使用相同 JSONL v1，但固定到启动时的规范目录，`workspace_info` 额外返回 `agentMode: "readOnly"`。只接受协议探测、工作区查询、纯文本 `prompt`（最多 32 KiB）和 `abort`。不会展开 `@文件` 或项目提示模板，也不加载项目提示词。Agent 使用运行端配置的模型；内部 `WORKSPACE_READ_TOOLS` 为 `["read", "ls", "find", "grep", "record_verification"]`（未启用 `bash`/`local_coding` 时 `verification::configure` 会保持 `record_verification` 不可用，因此实际可读工具为 `read`、`ls`、`find`、`grep`），所读内容可能发送给该模型。不允许 Shell、编辑、MCP、排队、切换目录或导出会话。此限制不是操作系统沙箱；连接方必须信任所运行的 CLI 与运行端。会话只保留在连接对应进程的内存中，stdin 关闭后停止运行，重连不重放提示。

## 事件

事件的 `type` 为 `camelCase`，不是 RPC 命令的确认，通常没有 `id`。同一进程内按 stdout 顺序读取；多任务之间事件可以交错。以下省略每行共同的 `protocolVersion` 和 `type`：

| 事件 | 主要字段 |
| --- | --- |
| `runStarted`, `runFinished` | `sessionId`, `runId`；结束事件还有 `status`, `error`（可为 `null`），可选 `errorKind` |
| `turnStarted` | `turnIndex` |
| `inlineBashStart`, `inlineBashDelta` | `command`, `excludeFromContext` / `delta` |
| `messageStart`, `messageEnd` | `entryId`, `role` / `entryId`, `usage`, `stopReason`, `api`, `provider`, `modelId`，可选 `contextTokens` |
| `textDelta`, `thinkingStart`, `thinkingDelta` | `contentIndex`，增量事件含 `delta` |
| `toolCallStart`, `toolCallArgsDelta`, `toolCallReady` | `contentIndex`, `toolCallId`, `toolName` / `contentIndex`, `partialJson` / `toolCallId`, `toolName`, `arguments` |
| `toolExecStart`, `toolExecOutputDelta`, `toolExecEnd` | `toolCallId`；依次提供 `toolName` / `stream`, `chunk` / `toolName`, `isError`, `durationMs`, `result` |
| `queueUpdated` | `steering`, `followUp`，可选 `recovered` |
| `retrying` | `attempt`, `maxAttempts`, `delayMs`, `reason` |
| `compactionStart`, `compactionProgress`, `compactionEnd` | `reason` / `progress`（`CompactionProgressInfo`） / `entryId`, `summary`, `tokensBefore`, `firstKeptEntryId`，可选 `contextStats` |
| `planModeChanged`, `planReviewRequested`, `planReviewResolved` | `planMode` / `reviewId`, `title`, `plan` / `reviewId`, `approved` |
| `toolApprovalRequested`, `toolApprovalResolved` | `approvalId`, `toolCallId`, `toolName`, `arguments`，可选 `projectMcpUrl`、`computerAuthorization`、`computerFrame`、`windowLabel`、`observationId` / `approvalId`, `approved` |
| `userQuestionRequested`, `userQuestionResolved` | `runId`, `requestId`，请求事件含 `question`；前端专属流程不保证在 CLI 出现 |
| `goalUpdated`, `todoListUpdated`, `timelineUpdated`, `teamUpdated` | `goal`（可为 `null`） / `todos` / `sessionId`, `timeline` / `sessionId`, `team` |
| `computerUseStatus` | `runId`, `seq`, `taskId`, `mode`, `phase`, `observing`, `provider`, `modelId`，可选 `windowLabel`, `reason` |
| `subagentUpdated`, `subagentInboxAppended`, `userMessageAppended`, `sessionRenamed` | `rootSessionId`, `running`, `limit`, `subagents` / `sessionId`, `entry` / `entry` / `sessionId`, `name` |

事件可能携带消息正文、绝对路径、工具参数和工具输出；不要直接上传 CI 日志或将其视为脱敏运行报告。

## 只读 CI 示例

```sh
cargo build --manifest-path src-tauri/Cargo.toml --bin pragent-cli
node scripts/cli-rpc-smoke.mjs
```

脚本也接受一个已构建的 CLI 路径。它用 `--no-session --no-tools` 及临时 Git 仓库校验版本、空会话、同一工作区的文件和 Git 状态、中文路径、CRLF 及越界拒绝。不需要 API key，不启动模型、Shell 或 MCP，也不改项目仓库文件。
