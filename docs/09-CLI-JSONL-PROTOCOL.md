# CLI JSONL 协议 v1

PRAgent 的 `--mode json` 和 `--mode rpc` 使用 UTF-8 JSON Lines，每条记录占一行。字段名区分大小写；日志、参数解析失败和启动错误走 stderr，不是协议记录。`protocolVersion: 1` 是传输契约版本，与应用版本及会话 JSONL 的 `version: 3` 独立；桌面 IPC、Pi 导入和独立 CLI 子命令不使用此版本。

v1 保留已有顶层字段，只增加 `protocolVersion`，不会再套一层 `event` 或 `response`。客户端应允许新增字段、忽略未知事件，按 `type` 分发；未知主版本应停止解析。旧版 PRAgent 不返回 `protocolVersion`，也不认识 `get_protocol`，不能当作 v1。协议不是 JSON-RPC 2.0，不接收批量数组，也不是 ACP。

## 单次运行：`--mode json`

`pragent-cli --mode json --no-session "解释项目结构"` 启动一次 Agent 运行，需要可用模型配置。首行是 `type: "session"` 的会话头（含 `id`、`cwd`、会话格式 `version`）；后续为事件，正常开始后以 `runFinished` 结束。只有 `status: "completed"` 返回退出码 `0`；其它结果返回非零。没有终止事件时不要按成功处理。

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
| `get_messages` / `get_session_stats` / `get_commands` | 无 | `{messages}`（活动路径的显示记录）/ `contextStats` 对象 / `{commands}`（可用 Skills 和模板，不是 RPC 方法列表） |
| `prompt` / `steer` / `follow_up` | `message`，可选 `images`（`data`, `mimeType`, 可选 `name`）；`prompt` 可选 `streamingBehavior`：`steer` / `followUp` | 已开始 `{runId, queued:false}` 或已排队 `{queued:true, mode}` |
| `send_recovered` / `remove_recovered` | `itemId`；`remove_recovered` 需 `mode`：`steer` / `followUp` | 前者同启动运行，后者 `{removed}` |
| `abort` / `abort_bash` | 无 | `{aborted:true}` 表示处理了停止命令，不保证运行已经停止 |
| `set_model` / `cycle_model` | 前者 `provider`, `modelId` | `provider`, `modelId` |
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

RPC 不提供桌面的结构化问答回复、项目信任审批、MCP 登录或 Git 提交界面。`--no-tools` 只影响模型工具目录，不把显式 RPC 命令变成只读；`--no-session` 也不禁止 `export_html` 等显式写入。不要把拥有管理员权限的进程或不可信的输入直接接到此协议。

## 事件

事件的 `type` 为 `camelCase`，不是 RPC 命令的确认，通常没有 `id`。同一进程内按 stdout 顺序读取；多任务之间事件可以交错。以下省略每行共同的 `protocolVersion` 和 `type`：

| 事件 | 主要字段 |
| --- | --- |
| `runStarted`, `runFinished` | `sessionId`, `runId`；结束事件还有 `status`, `error`（可为 `null`），可选 `errorKind` |
| `turnStarted` | `turnIndex` |
| `inlineBashStart`, `inlineBashDelta` | `command`, `excludeFromContext` / `delta` |
| `messageStart`, `messageEnd` | `entryId`, `role` / `entryId`, `usage`, `stopReason`, `api`, `provider`, `modelId` |
| `textDelta`, `thinkingStart`, `thinkingDelta` | `contentIndex`，增量事件含 `delta` |
| `toolCallStart`, `toolCallArgsDelta`, `toolCallReady` | `contentIndex`, `toolCallId`, `toolName` / `contentIndex`, `partialJson` / `toolCallId`, `toolName`, `arguments` |
| `toolExecStart`, `toolExecOutputDelta`, `toolExecEnd` | `toolCallId`；依次提供 `toolName` / `stream`, `chunk` / `toolName`, `isError`, `durationMs`, `result` |
| `queueUpdated` | `steering`, `followUp`，可选 `recovered` |
| `retrying`, `modelFallback` | `attempt`, `maxAttempts`, `delayMs`, `reason` / `from`, `to`（`provider`, `modelId`） |
| `compactionStart`, `compactionEnd` | `reason` / `entryId`, `summary`, `tokensBefore`, `firstKeptEntryId` |
| `planModeChanged`, `planReviewRequested`, `planReviewResolved` | `planMode` / `reviewId`, `title`, `plan` / `reviewId`, `approved` |
| `toolApprovalRequested`, `toolApprovalResolved` | `approvalId`, `toolCallId`, `toolName`, `arguments`，可选 `projectMcpUrl` / `approvalId`, `approved` |
| `userQuestionRequested`, `userQuestionResolved` | `runId`, `requestId`，请求事件含 `question`；前端专属流程不保证在 CLI 出现 |
| `goalUpdated`, `timelineUpdated`, `teamUpdated` | `goal`（可为 `null`） / `sessionId`, `timeline` / `sessionId`, `team` |
| `subagentUpdated`, `subagentInboxAppended`, `userMessageAppended`, `sessionRenamed` | `rootSessionId`, `running`, `limit`, `subagents` / `sessionId`, `entry` / `entry` / `sessionId`, `name` |

事件可能携带消息正文、绝对路径、工具参数和工具输出；不要直接上传 CI 日志或将其视为脱敏运行报告。

## 只读 CI 示例

```sh
cargo build --manifest-path src-tauri/Cargo.toml --bin pragent-cli
node scripts/cli-rpc-smoke.mjs
```

脚本也接受一个已构建的 CLI 路径。它在临时目录启用只读配置，用 `--no-session --no-tools` 只发四个查询，校验版本、响应关联和空会话，不需要 API key，不启动模型、Shell 或 MCP，也不改仓库文件。
