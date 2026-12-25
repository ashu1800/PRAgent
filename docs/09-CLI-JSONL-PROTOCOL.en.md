# CLI JSONL Protocol v1

**Language:** [简体中文](09-CLI-JSONL-PROTOCOL.md) | English

PRAgent's `--mode json` and `--mode rpc` use UTF-8 JSON Lines, with one record per line. Field names are case-sensitive; logs, argument parse failures, and startup errors go to stderr and are not protocol records. `protocolVersion: 1` is the transport contract version and is independent of the application version and of `version: 3` in session JSONL; desktop IPC, Pi import, and standalone CLI subcommands do not use this version.

v1 keeps existing top-level fields and only adds `protocolVersion`; it does not wrap records in another `event` or `response` layer. Clients should allow new fields, ignore unknown events, and dispatch by `type`; they should stop parsing on an unknown major version. Older PRAgent versions do not return `protocolVersion` and do not recognize `get_protocol`, so they cannot be treated as v1. This protocol is not JSON-RPC 2.0, does not accept batch arrays, and is not ACP.

## Single run: `--mode json`

`pragent-cli --mode json --no-session "Explain the project structure"` starts one agent run and requires a working model configuration. The first line is a session header with `type: "session"` (including `id`, `cwd`, and session format `version`); subsequent lines are events, and a run that starts normally ends with `runFinished`. Only `status: "completed"` returns exit code `0`; other outcomes return non-zero. Do not treat a run without a terminal event as successful.

`--tools` only limits the set of built-in tools available to the model and grants no additional permissions. `code_structure`, `code_refactor`, `code_advisor`, `code_graph`, `code_debug`, and `team_coordination` also require their respective global switches and the corresponding session permissions; `context_search` is added dynamically when smart context is enabled and the active branch has indexed results. They use the existing `toolExecStart` / `toolExecEnd` events and add no new RPC commands. For configuration and examples, see the [tool documentation](02-TOOLS-SESSION-COMPACTION.md#110-高级编程工具).

## Interactive: `--mode rpc`

`pragent-cli --mode rpc --no-session` receives commands on stdin and interleaves events and results on stdout. Clients should keep reading stdout continuously (and read stderr separately), and use a distinct string `id` for each command. Commands use `snake_case` `type` values; requests do not need `protocolVersion`. Discovering the version does not trigger a model or tool:

```jsonl
{"id":"probe","type":"get_protocol"}
{"id":"inspect","type":"get_state"}
```

```jsonl
{"protocolVersion":1,"type":"response","command":"get_protocol","success":true,"id":"probe","data":{"protocol":"pragent-cli","version":1}}
```

Normal commands echo `id` and the command name; success returns `data`, and failure returns an `error` string (for display only; do not branch on its wording). Requests that cannot be decoded return `command: "parse"` and `success: false` without echoing an ID. One failed command does not close the connection. A successful `prompt` response only means the run has started or been queued; events may arrive before the response, and the run result is the `runFinished` with the corresponding `runId`. When exact event correlation is needed, run only one session on a connection; not all events carry a `runId`. Handle pending approvals and wait for the run to terminate before closing stdin.

| Command | Parameters (besides `id`) | Success `data` |
| --- | --- | --- |
| `get_protocol` | None | `protocol`, `version` |
| `get_state` | None | `sessionId`, `sessionFile`, `sessionName`, `cwd`, `isStreaming`, `pendingMessageCount`, `recoveredInputs`, `hasUnknownToolOutcomes`, `model`, `thinkingLevel`, `planMode`, `goalState`, `messageCount`, `contextStats` |
| `workspace_info` | None | `workspaceProtocol: 1`, `os`, `arch`, and `cwd` (singular canonical path; restricted sessions also return `agentMode: "readOnly"`); older versions lack this capability |
| `workspace_tree` / `workspace_preview` | `path` is a workspace-relative path; optional only for `workspace_tree` | `{files}` (one level) / file preview (up to 512 KiB; full text with a revision identifier when semantic navigation is supported); out-of-bounds paths are rejected |
| `workspace_git_status` | None | `isGitRepo`, the repository's `branch`, `headSha`, `files` (each with `path`, staged and worktree status characters), and `omitted`; does not create commit snapshots |
| `get_messages` / `get_session_stats` / `get_commands` | None | `{messages}` (display records of the active path) / `contextStats` object / `{commands}` (available Skills and templates, not the RPC method list) |
| `prompt` / `steer` / `follow_up` | `message`, optional `images` (`data`, `mimeType`, optional `name`); `prompt` accepts optional `streamingBehavior`: `steer` / `followUp` | started `{runId, queued:false}` or queued `{queued:true, mode}` |
| `send_recovered` / `remove_recovered` | `itemId`; `remove_recovered` requires `mode`: `steer` / `followUp` | the former is the same as starting a run; the latter returns `{removed}` |
| `abort` / `abort_bash` | None | `abort` returns `{aborted:true, goal}`; `abort_bash` returns `{aborted:true}` (only means the stop command was handled; does not guarantee the run has stopped) |
| `set_model` / `cycle_model` | the former takes `provider`, `modelId` | `provider`, `modelId` (`cycle_model` also returns `name`) |
| `set_thinking_level` / `cycle_thinking_level` | the former takes `level` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) | `thinkingLevel` |
| `set_plan_mode` | `enabled` | `planMode` |
| `resolve_plan_review` | `reviewId`, `approved`, optional `feedback` | `{resolved:true}` |
| `resolve_tool_approval` | `approvalId`, `approved`, optional `feedback`, `allowForSession` | `{resolved:true}` |
| `goal_action` | `action`, optional `objective`, `maxGoalRounds` | `goal` (may be `null`) |
| `compact` | optional `customInstructions` | `entryId`, `summary`, `tokensBefore`, `firstKeptEntryId` |
| `new_session` / `switch_session` / `fork` | optional `cwd` / `sessionPath` / `entryId` | `sessionId`, `cancelled` |
| `set_session_name` | `name` | `name` |
| `bash` | `command`, optional `excludeFromContext` | `output`, `exitCode`, `cancelled`, `truncated`; a non-zero shell exit code is not a protocol error |
| `export_html` | optional `outputPath` | `path` |

RPC does not provide the desktop's structured question replies, MCP login, or Git commit UI. `--no-tools` only affects the model's tool catalog and does not make explicit RPC commands read-only; `--no-session` also does not prohibit explicit writes such as `export_html`. Do not connect a process with administrator privileges or untrusted input directly to this protocol.

`workspace_*` commands are the read-only workspace interface of the same CLI process: both files and Git are based on the active session's cwd. Clients can use `workspace_info` to verify the runtime endpoint and directory, and must not fall back to a local path with the same name when the remote connection is lost. Read-only queries do not turn the whole RPC connection read-only, nor do they mean that WSL/SSH desktop features have been delivered.

### Restricted workspace session

`pragent-cli workspace-rpc --cwd <absolute path>` uses the same JSONL v1 but is pinned to the canonical directory at startup, and `workspace_info` additionally returns `agentMode: "readOnly"`. It accepts only protocol probes, workspace queries, plain-text `prompt` (up to 32 KiB), and `abort`. It does not expand `@file` references or project prompt templates, and does not load project prompts. The agent uses the model configured on the runtime endpoint; `WORKSPACE_READ_TOOLS` is `["read", "ls", "find", "grep", "record_verification"]` (without `bash`/`local_coding`, `verification::configure` keeps `record_verification` inactive, so the effective read-only tools are `read`, `ls`, `find`, and `grep`), and what it reads may be sent to that model. Shell, editing, MCP, queueing, directory switching, and session export are not allowed. This restriction is not an OS sandbox; the connecting party must trust the CLI it runs and the runtime endpoint. The session lives only in the memory of the process associated with the connection, stops when stdin closes, and prompts are not replayed on reconnect.

## Events

Event `type` values are `camelCase` and are not acknowledgements of RPC commands; they usually have no `id`. Within one process, read events in stdout order; events from multiple tasks may interleave. The table below omits the common `protocolVersion` and `type` fields on each line:

| Event | Main fields |
| --- | --- |
| `runStarted`, `runFinished` | `sessionId`, `runId`; the end event also has `status`, `error` (may be `null`), and optional `errorKind` |
| `turnStarted` | `turnIndex` |
| `inlineBashStart`, `inlineBashDelta` | `command`, `excludeFromContext` / `delta` |
| `messageStart`, `messageEnd` | `entryId`, `role` / `entryId`, `usage`, `stopReason`, `api`, `provider`, `modelId`, optional `contextTokens` |
| `textDelta`, `thinkingStart`, `thinkingDelta` | `contentIndex`; delta events include `delta` |
| `toolCallStart`, `toolCallArgsDelta`, `toolCallReady` | `contentIndex`, `toolCallId`, `toolName` / `contentIndex`, `partialJson` / `toolCallId`, `toolName`, `arguments` |
| `toolExecStart`, `toolExecOutputDelta`, `toolExecEnd` | `toolCallId`; they provide `toolName` / `stream`, `chunk` / `toolName`, `isError`, `durationMs`, `result` respectively |
| `queueUpdated` | `steering`, `followUp`, optional `recovered` |
| `retrying` | `attempt`, `maxAttempts`, `delayMs`, `reason` |
| `compactionStart`, `compactionProgress`, `compactionEnd` | `reason` / `progress` (`CompactionProgressInfo`) / `entryId`, `summary`, `tokensBefore`, `firstKeptEntryId`, optional `contextStats` |
| `planModeChanged`, `planReviewRequested`, `planReviewResolved` | `planMode` / `reviewId`, `title`, `plan` / `reviewId`, `approved` |
| `toolApprovalRequested`, `toolApprovalResolved` | `approvalId`, `toolCallId`, `toolName`, `arguments`, optional `projectMcpUrl`, `computerAuthorization`, `computerFrame`, `windowLabel`, `observationId` / `approvalId`, `approved` |
| `userQuestionRequested`, `userQuestionResolved` | `runId`, `requestId`; the request event includes `question`; frontend-specific flows are not guaranteed to appear in the CLI |
| `goalUpdated`, `todoListUpdated`, `timelineUpdated`, `teamUpdated` | `goal` (may be `null`) / `todos` / `sessionId`, `timeline` / `sessionId`, `team` |
| `computerUseStatus` | `runId`, `seq`, `taskId`, `mode`, `phase`, `observing`, `provider`, `modelId`, optional `windowLabel`, `reason` |
| `subagentUpdated`, `subagentInboxAppended`, `userMessageAppended`, `sessionRenamed` | `rootSessionId`, `running`, `limit`, `subagents` / `sessionId`, `entry` / `entry` / `sessionId`, `name` |

Events may carry message bodies, absolute paths, tool arguments, and tool output; do not upload CI logs directly or treat them as a redacted run report.

## Read-only CI example

```sh
cargo build --manifest-path src-tauri/Cargo.toml --bin pragent-cli
node scripts/cli-rpc-smoke.mjs
```

The script also accepts a path to an already-built CLI. It uses `--no-session --no-tools` and a temporary Git repository to verify the version, an empty session, file and Git status for the same workspace, Chinese paths, CRLF, and out-of-bounds rejection. It needs no API key, starts no model, Shell, or MCP, and does not modify project repository files.
