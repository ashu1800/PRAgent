pub mod bash;
pub(crate) mod code_debug;
pub(crate) mod code_graph;
mod code_navigate;
pub(crate) mod code_refactor;
pub(crate) mod code_structure;
pub mod edit;
pub mod find;
pub mod grep;
pub mod jobs;
pub mod ls;
pub mod read;
pub mod verification;
pub mod web;
pub mod write;

#[cfg(any(windows, target_os = "macos"))]
pub mod computer;

use std::path::{Path, PathBuf};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use similar::{ChangeTag, TextDiff};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::config::paths::expand_tilde;
use crate::error::{AppError, AppResult};
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::subagent::WAIT_AGENT_DEFAULT_TIMEOUT_MS;
pub use crate::workspace::format_display_path;
pub(crate) use code_navigate::attach_diagnostics;

pub const MAX_TOOL_LINES: usize = 2000;
pub const MAX_TOOL_BYTES: usize = 50 * 1024; // 50 KB

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: String, // "context" | "add" | "del"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_line: Option<usize>,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone)]
pub struct ToolExecutionOutput {
    pub content: Vec<ToolResultContentPart>,
    pub is_error: bool,
    pub details: Option<serde_json::Value>,
}

impl ToolExecutionOutput {
    /// Single text part for a successful tool call.
    pub fn text(text: impl Into<String>) -> Self {
        Self {
            content: vec![ToolResultContentPart::Text { text: text.into() }],
            is_error: false,
            details: None,
        }
    }

    /// Single text part with structured details attached.
    pub fn text_with_details(text: impl Into<String>, details: serde_json::Value) -> Self {
        Self {
            content: vec![ToolResultContentPart::Text { text: text.into() }],
            is_error: false,
            details: Some(details),
        }
    }

    /// Single text part marking the call as failed.
    pub fn error(text: impl Into<String>) -> Self {
        Self {
            content: vec![ToolResultContentPart::Text { text: text.into() }],
            is_error: true,
            details: None,
        }
    }

    /// JSON body with optional structured details.
    pub fn json(value: &serde_json::Value, details: Option<serde_json::Value>) -> Self {
        Self {
            content: vec![ToolResultContentPart::Text {
                text: serde_json::to_string(value).unwrap_or_else(|_| "{}".to_string()),
            }],
            is_error: false,
            details,
        }
    }
}

/// 宿主交互回调：让 `cua.waitForUser(message)` 暂停任务并请用户完成登录、扫码、验证码或 UAC。
#[async_trait]
pub trait ComputerHandoff: Send + Sync + std::fmt::Debug {
    async fn wait_for_user(&self, message: &str, cancel: &CancellationToken) -> AppResult<String>;
}

#[derive(Debug, Clone, Default)]
pub struct ToolContext {
    pub cwd: PathBuf,
    pub supports_image: bool,
    pub shell_path_override: Option<String>,
    pub output_tx: Option<mpsc::UnboundedSender<(String, String)>>, // (stream, chunk)
    /// `full` permission mode: the user has granted unrestricted access, so built-in tools
    /// skip the workspace boundary exactly like `bash` already does.
    pub allow_outside_workspace: bool,
    /// Remote workspace sessions are strictly read-only: every read path must canonicalize
    /// inside `cwd`, even when `allow_outside_workspace` was set. This is a defensive
    /// override for workspace RPC, not a user-facing permission mode.
    pub strict_workspace_reads: bool,
    pub file_rewind: Option<crate::session::file_rewind::FileRewindRecorder>,
    pub edit_snapshots: Option<edit::snapshot::Store>,
    pub jobs: Option<jobs::JobContext>,
    pub web_search: Option<web::WebSearchRuntimeConfig>,
    /// 当前会话标识（供 `cua_repl` 保持持久化 JS 上下文）。
    pub session_id: Option<String>,
    /// 宿主已明确批准当前 REPL 调用截图；不能由模型参数单独开启。
    pub computer_allow_screenshots: bool,
    /// 桌面输入模式（auto / foreground / background）。
    pub computer_input_mode: crate::config::settings::ComputerUseInputMode,
    /// 桌面操作允许的应用白名单与全局策略（仅宿主传递，模型不可伪造）。
    pub computer_allow_all_apps: bool,
    /// 若用户显式选择 `alwaysAsk`，禁止本任务内记住桌面工具授权。
    pub computer_always_ask: bool,
    /// 前台接管全局急停热键（为空时默认 `ctrl+alt+esc`）。
    pub computer_emergency_hotkey: Option<String>,
    /// 暂停并交还用户手动完成登录/验证码/UAC 的宿主回调。
    pub computer_handoff: Option<std::sync::Arc<dyn ComputerHandoff>>,
    /// 本次桌面意图的进程内标识，切任务或改口后不可复用。只由宿主传递。
    pub computer_intent: Option<uuid::Uuid>,
    /// 点击、拖放或滚动绑定的截图，两种权限模式都从宿主获取，不能从模型参数读取。
    pub computer_observation_id: Option<String>,
    /// 仅宿主创建。原生首个有副作用的调用前置位，取消和异常返回也保留提交事实。
    pub computer_submitted: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    #[cfg(all(test, windows))]
    pub(crate) computer_fixture: Option<computer::FixtureWindow>,
    #[cfg(windows)]
    pub computer_observer: Option<std::sync::Arc<computer::WindowObserver>>,
    #[cfg(windows)]
    pub computer_auto_inspect: bool,
}

#[async_trait]
pub trait AgentTool: Send + Sync {
    fn definition(&self) -> ToolDefinition;
    async fn execute(
        &self,
        args: serde_json::Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput>;
}

/// Native Windows desktop tools. Kept separately from the portable list so non-Windows
/// hosts and non-desktop entry points can still reason about the names without compiling
/// any Windows API code.
pub const COMPUTER_TOOL_NAMES: &[&str] = &[
    "cua_repl",
    "computer_windows",
    "computer_launch_app",
    "computer_activate_window",
    "computer_observe",
    "computer_inspect",
    "computer_click",
    "computer_type",
    "computer_key",
    "computer_scroll",
    "computer_drag",
];

/// 结构化桌面调用和工具说明共用同一份按键白名单。
pub(crate) const COMPUTER_KEYS: &[&str] = &[
    "enter",
    "tab",
    "escape",
    "backspace",
    "delete",
    "up",
    "down",
    "left",
    "right",
    "ctrl+a",
    "ctrl+z",
];

pub(crate) fn computer_requires_screenshot(name: &str) -> bool {
    matches!(
        name,
        "computer_observe" | "computer_click" | "computer_drag" | "computer_scroll"
    )
}

pub fn is_computer_tool_name(name: &str) -> bool {
    COMPUTER_TOOL_NAMES.contains(&name)
}

/// Resolve the trusted window description for an approval card. The label comes from the
/// native window registry, never from model-supplied arguments, and is used for display only.
pub fn computer_approval_window_label(tool_name: &str, args: &serde_json::Value) -> Option<String> {
    #[cfg(any(windows, target_os = "macos"))]
    {
        computer::window_label_for_approval(tool_name, args)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (tool_name, args);
        None
    }
}

/// Resolve the app identity of a registered window, independently of its title.
pub(crate) fn computer_window_process(args: &serde_json::Value) -> Option<String> {
    #[cfg(any(windows, target_os = "macos"))]
    {
        computer::window_process(args.get("window")?.as_str()?)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = args;
        None
    }
}

// 只供显式选择与权限检查，不能混入默认工具列表。
pub(crate) const OPTIONAL_CODE_TOOLS: [&str; 6] = [
    code_structure::NAME,
    code_refactor::NAME,
    "code_advisor",
    code_graph::NAME,
    code_debug::NAME,
    "team_coordination",
];

pub const ALL_BUILTIN_TOOL_NAMES: &[&str] = &[
    "read",
    "write",
    "edit",
    "bash",
    "grep",
    "code_navigate",
    "find",
    "ls",
    "web_search",
    "web_fetch",
    "record_verification",
];

pub fn all_builtin_tools() -> Vec<Box<dyn AgentTool>> {
    builtin_tools_with_paths(crate::config::paths::PiPaths::resolve())
}

fn builtin_tools_with_paths(paths: crate::config::paths::PiPaths) -> Vec<Box<dyn AgentTool>> {
    vec![
        Box::new(read::ReadTool),
        Box::new(write::WriteTool),
        Box::new(edit::EditTool),
        Box::new(bash::BashTool),
        Box::new(grep::GrepTool),
        Box::new(code_navigate::CodeNavigateTool(paths)),
        Box::new(find::FindTool),
        Box::new(ls::LsTool),
        Box::new(web::WebSearchTool),
        Box::new(web::WebFetchTool),
        Box::new(verification::RecordVerificationTool),
    ]
}

pub fn tools_for_selection(selection: Option<&[String]>) -> Vec<Box<dyn AgentTool>> {
    tools_for_selection_with_paths(selection, crate::config::paths::PiPaths::resolve())
}

pub(crate) fn tools_for_selection_with_paths(
    selection: Option<&[String]>,
    paths: crate::config::paths::PiPaths,
) -> Vec<Box<dyn AgentTool>> {
    let all = builtin_tools_with_paths(paths);
    let Some(allowed) = selection else {
        return all;
    };
    let normalized: Vec<String> = allowed
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    all.into_iter()
        .filter(|t| {
            let name = t.definition().name.to_ascii_lowercase();
            normalized.iter().any(|n| n == &name)
        })
        .collect()
}

pub fn tool_definitions_for_selection(
    selection: Option<&[String]>,
    include_goal_tools: bool,
) -> Vec<ToolDefinition> {
    tool_definitions_for_run_with_delegation(selection, include_goal_tools, false, false, false)
}

pub fn tool_definitions_for_run_with_delegation(
    selection: Option<&[String]>,
    include_goal_tools: bool,
    include_subagent_tools: bool,
    include_subagent_model_selection: bool,
    allow_delegation_spawn: bool,
) -> Vec<ToolDefinition> {
    let mut defs: Vec<ToolDefinition> = tools_for_selection(selection)
        .into_iter()
        .map(|t| t.definition())
        .collect();
    let no_tools_requested = selection.is_some_and(|s| s.is_empty());
    if include_goal_tools && !no_tools_requested {
        defs.extend(goal_tool_definitions());
    }
    if include_subagent_tools && !no_tools_requested {
        defs.extend(subagent_tool_definitions_scoped(
            include_subagent_model_selection,
            allow_delegation_spawn,
        ));
    }
    defs
}

/// Folds a single line that exceeds `max_chars` by keeping the head and tail and
/// replacing the middle with a marker that states how many chars were dropped.
pub(crate) fn fold_long_line(line: &str, max_chars: usize) -> String {
    let count = line.chars().count();
    if count <= max_chars {
        return line.to_string();
    }
    let keep_head = max_chars / 2;
    let keep_tail = max_chars - keep_head;
    // 两端分别取字符边界；长行末尾不必从头再遍历一遍。
    let head_end = line.char_indices().nth(keep_head).unwrap().0;
    let tail_start = line
        .char_indices()
        .rev()
        .nth(keep_tail)
        .map_or(0, |(i, ch)| i + ch.len_utf8());
    let head = &line[..head_end];
    let tail = &line[tail_start..];
    format!("{head} …[{} chars folded]… {tail}", count - max_chars)
}

pub fn subagent_tool_definitions_scoped(
    model_selection: bool,
    allow_delegation_spawn: bool,
) -> Vec<ToolDefinition> {
    let mut spawn_props = serde_json::Map::new();
    spawn_props.insert(
        "description".to_string(),
        serde_json::json!({
            "type": "string",
            "description": "A short (3-5 word) description of the delegated task, for display. Use the language of the user's current request."
        }),
    );
    spawn_props.insert(
        "name".to_string(),
        serde_json::json!({
            "type": "string",
            "description": "Optional short name for the subagent, unique among the subagents you create: lower-case letters, digits, and hyphens, starting with a letter, at most 32 characters; lead is reserved for the root agent. Omitted names default to agent-1, agent-2, and so on."
        }),
    );
    spawn_props.insert(
        "prompt".to_string(),
        serde_json::json!({
            "type": "string",
            "description": "The complete, self-contained task for the subagent. It does not share this conversation's context, so include everything it needs."
        }),
    );
    if model_selection {
        spawn_props.insert(
            "provider".to_string(),
            serde_json::json!({
                "type": "string",
                "description": "Optional LLM provider id for the subagent (must be passed together with `model`). Omit both `provider` and `model` to use the configured subagent default, or inherit the main agent's model when no default is set. Use a provider id listed by `list_subagent_models`."
            }),
        );
        spawn_props.insert(
            "model".to_string(),
            serde_json::json!({
                "type": "string",
                "description": "Optional model id within that provider (must be passed together with `provider`)."
            }),
        );
        spawn_props.insert(
            "reasoning_effort".to_string(),
            serde_json::json!({
                "type": "string",
                "description": "Optional reasoning effort (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Can be set together with `provider`+`model`, or set alone while using the selected model. Omit to use the configured default, or inherit the main agent's reasoning effort when unset."
            }),
        );
    }

    let mut fork_props = serde_json::Map::new();
    fork_props.insert(
        "description".to_string(),
        serde_json::json!({
            "type": "string",
            "description": "A short (3-5 word) description of the delegated task, for display. Use the language of the user's current request."
        }),
    );
    fork_props.insert(
        "name".to_string(),
        serde_json::json!({
            "type": "string",
            "description": "Optional short name for the subagent, unique among the subagents you create: lower-case letters, digits, and hyphens, starting with a letter, at most 32 characters; lead is reserved for the root agent. Omitted names default to agent-1, agent-2, and so on."
        }),
    );
    fork_props.insert(
        "prompt".to_string(),
        serde_json::json!({
            "type": "string",
            "description": "The task for the subagent. It already sees this conversation's completed turns, so build on them freely and state only what is new."
        }),
    );
    if model_selection {
        fork_props.insert(
            "provider".to_string(),
            serde_json::json!({
                "type": "string",
                "description": "Optional LLM provider id for the subagent (must be passed together with `model`). Omit both `provider` and `model` to use the configured subagent default, or inherit the main agent's model. Use a provider id listed by `list_subagent_models`."
            }),
        );
        fork_props.insert(
            "model".to_string(),
            serde_json::json!({
                "type": "string",
                "description": "Optional model id within that provider (must be passed together with `provider`)."
            }),
        );
        fork_props.insert(
            "reasoning_effort".to_string(),
            serde_json::json!({
                "type": "string",
                "description": "Optional reasoning effort (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Can be set together with `provider`+`model`, or set alone while using the configured/inherited model. Omit to use the configured default, or inherit the main agent's reasoning effort when unset."
            }),
        );
    }

    let mut defs = Vec::new();
    if allow_delegation_spawn {
        defs.push(ToolDefinition {
            name: "subagent".to_string(),
            description: "Delegate a self-contained task to a subagent (a separate agent that works in its own context) to offload focused, independent work — research, a scoped implementation, an analysis — so it does not consume this conversation's context. The subagent returns its result, not its intermediate steps. This tool starts an independently managed subagent and immediately returns its name. If you are still online when it finishes, the runtime automatically delivers its completion notice. Use `send_message` to steer it while running or continue its conversation after it finishes.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": spawn_props,
                "required": ["description", "prompt"],
                "oneOf": [
                    { "required": ["provider", "model"] },
                    { "not": { "anyOf": [
                        { "required": ["provider"] },
                        { "required": ["model"] }
                    ] } }
                ]
            }),
        });
        defs.push(ToolDefinition {
            name: "subagent_fork".to_string(),
            description: "Delegate a task to a subagent that inherits this conversation: a child agent seeded with all completed turns so far (it does not see the current in-flight turn). Use this when the subtask builds on this conversation's context — a follow-up analysis, a review, a continuation — without consuming this conversation's context for the work itself. You receive its result, not its intermediate steps. This tool starts an independently managed subagent and immediately returns its name. Use `send_message` to steer it while running or continue its conversation after it finishes.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": fork_props,
                "required": ["description", "prompt"],
                "oneOf": [
                    { "required": ["provider", "model"] },
                    { "not": { "anyOf": [
                        { "required": ["provider"] },
                        { "required": ["model"] }
                    ] } }
                ]
            }),
        });
        if model_selection {
            defs.push(ToolDefinition {
                name: "list_subagent_models".to_string(),
                description: "Inspect the routes available for explicit subagent model selection. No arguments: authorized providers. `provider`: that provider's authorized models. `provider` + `model`: that model and its reasoning efforts.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "provider": {
                            "type": "string",
                            "description": "Provider id from the no-argument listing."
                        },
                        "model": {
                            "type": "string",
                            "description": "Exact model id; requires provider."
                        }
                    },
                    "anyOf": [
                        { "not": { "required": ["model"] } },
                        { "required": ["provider", "model"] }
                    ]
                }),
            });
        }
    }

    defs.extend([
        ToolDefinition {
            name: "list_agents".to_string(),
            description: "List your entire subagent tree: the root agent and all reachable continuable descendants, including yourself. Shared capacity reports running/limit; do not spawn more agents when capacity is limited. Rows carry names, descriptions, and status. While you remain active, you will be notified when a direct child finishes; there is no need to keep checking its status. Use send_message to continue the conversation.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {}
            }),
        },
        ToolDefinition {
            name: "send_message".to_string(),
            description: "Send a message to an agent in your subagent tree. A working agent receives it at its next step; an idle agent starts a new turn with it. Returns delivery confirmation.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "agent": {
                        "type": "string",
                        "description": "The name of another agent in your subagent tree (e.g. `lead`, `reviewer`, `reviewer/checker`), as shown by list_agents."
                    },
                    "message": {
                        "type": "string",
                        "description": "The message to deliver to the agent."
                    }
                },
                "required": ["agent", "message"]
            }),
        },
        ToolDefinition {
            name: "wait_agent".to_string(),
            description: "Wait for input at your next step, including agent messages, completion notifications, and user steering. Returns immediately if new input is pending (`timedOut: false`), or if nothing is running that could wake you (`nothingToWaitFor: true`).".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "timeout_ms": {
                        "type": "integer",
                        "minimum": 10000,
                        "maximum": 3600000,
                        "description": format!("Wait duration in milliseconds, from 10000 through 3600000. Defaults to {WAIT_AGENT_DEFAULT_TIMEOUT_MS}.")
                    }
                }
            }),
        },
        ToolDefinition {
            name: "interrupt_agent".to_string(),
            description: "Ask a subagent to stop its current work. This call returns without waiting for it to stop. You can continue a local subagent's conversation later with send_message. Subagents it started will keep running.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "agent": {
                        "type": "string",
                        "description": "The name of an agent created under you: your direct child or a deeper descendant."
                    }
                },
                "required": ["agent"]
            }),
        },
    ]);

    defs
}

pub fn is_subagent_tool_name(name: &str) -> bool {
    matches!(
        name,
        "subagent"
            | "subagent_fork"
            | "list_subagent_models"
            | "list_agents"
            | "send_message"
            | "wait_agent"
            | "interrupt_agent"
    )
}

pub fn is_timeline_tool_name(name: &str) -> bool {
    matches!(
        name,
        "timeline_tree"
            | "timeline_task_create"
            | "timeline_task_update"
            | "timeline_pull"
            | "timeline_read"
            | "timeline_reply"
    )
}

pub fn is_team_tool_name(name: &str) -> bool {
    matches!(
        name,
        "team_task_create" | "team_task_list" | "team_task_get" | "team_task_update"
    )
}

/// Shared Agent Team task DAG tools (modeled after DeepSeek Harness `@deepseek-ai/dsh-tool-agent-team`).
pub fn team_tool_definitions() -> Vec<ToolDefinition> {
    vec![
        ToolDefinition {
            name: "team_task_create".to_string(),
            description: "Create one unowned pending task on the shared Agent Team task board.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "subject": {
                        "type": "string",
                        "description": "Concise task title."
                    },
                    "description": {
                        "type": "string",
                        "description": "Complete task details and acceptance criteria."
                    },
                    "blocked_by": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Task ids (e.g. task-1) that must complete first."
                    },
                    "write_scopes": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Advisory file or directory prefixes relative to workspace root (no absolute paths or '..')."
                    }
                },
                "required": ["subject", "description"]
            }),
        },
        ToolDefinition {
            name: "team_task_list".to_string(),
            description: "List shared Agent Team tasks with readiness, owner, revision, blockers, and write-scope overlap warnings. `owner` and `unowned` can be combined; the intersection is empty and returns no tasks.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "status": {
                        "type": "string",
                        "enum": ["pending", "in_progress", "completed"],
                        "description": "Optional exact status filter."
                    },
                    "owner": {
                        "type": "string",
                        "description": "Optional owner agent name filter. Can be combined with unowned; the intersection is empty."
                    },
                    "unowned": {
                        "type": "boolean",
                        "description": "Filter tasks by whether they have no owner. Can be combined with owner; the intersection is empty."
                    },
                    "ready": {
                        "type": "boolean",
                        "description": "Optional readiness filter."
                    },
                    "cursor": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Zero-based result offset. Defaults to 0."
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 100,
                        "description": "Number of rows, 1 through 100. Defaults to 50."
                    }
                }
            }),
        },
        ToolDefinition {
            name: "team_task_get".to_string(),
            description: "Read the latest value and revision of one shared team task before modifying or executing it.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "task_id": {
                        "type": "string",
                        "description": "Shared task id (e.g. task-1)."
                    }
                },
                "required": ["task_id"]
            }),
        },
        ToolDefinition {
            name: "team_task_update".to_string(),
            description: "Compare-and-set a shared team task transition using the latest expected_revision from team_task_get or team_task_list.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "task_id": {
                        "type": "string",
                        "description": "Shared task id."
                    },
                    "expected_revision": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Current task revision used as the CAS precondition."
                    },
                    "action": {
                        "type": "string",
                        "enum": ["claim", "release", "edit", "set_dependencies", "complete", "reopen", "reassign", "delete"],
                        "description": "Task transition to apply."
                    },
                    "subject": {
                        "type": "string",
                        "description": "Replacement title for edit."
                    },
                    "description": {
                        "type": "string",
                        "description": "Replacement details for edit."
                    },
                    "blocked_by": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Complete blocker list for set_dependencies."
                    },
                    "write_scopes": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Replacement workspace-relative write scopes for edit."
                    },
                    "owner": {
                        "type": "string",
                        "description": "Agent name (e.g. 'lead', 'backend', 'reviewer/checker') for root-only reassign; omit to unassign."
                    }
                },
                "required": ["task_id", "expected_revision", "action"],
                "oneOf": [
                    {
                        "properties": { "action": { "const": "set_dependencies" } },
                        "required": ["action", "blocked_by"]
                    },
                    {
                        "properties": { "action": { "enum": ["claim", "release", "edit", "complete", "reopen", "reassign", "delete"] } },
                        "required": ["action"]
                    }
                ]
            }),
        },
    ]
}

/// Persistent task tree, progress tracking, and discussion tools modeled after
/// DeepSeek Harness `@deepseek-ai/dsh-timeline`.
pub fn timeline_tool_definitions(task_prompt: &str, max_tasks: usize) -> Vec<ToolDefinition> {
    let guidance = if task_prompt.trim().is_empty() {
        String::new()
    } else {
        format!("\n\nTask writing guidance:\n{}", task_prompt.trim())
    };
    let create_desc = format!(
        "Create new pending tasks on the shared task tree (atomic batch; send parents and children together). Every item MUST include `id` and `title`; existing ids are rejected. Any task that receives children becomes a group whose progress/status is derived automatically—later progress updates go only on its leaves.{guidance}"
    );
    let update_desc = format!(
        "Patch existing tasks in one tree (atomic batch; omitted tasks/fields stay unchanged). Every item MUST reference an existing `id`. Rules:\n1) Leaves only for progress: NEVER send `status`, `done`, or `remaining` on a parent/group task (its progress derives from its leaves; only pass `status=\"retired\"` + `subtree=true` on a group to drop that branch).\n2) Explain state changes: ANY change to `status`, `done`, `parent`, or `weight` requires a non-empty `note` (e.g. `{{\"id\":\"leaf-1\",\"done\":[1,1],\"note\":\"Implemented fix\"}}`; if `note` is omitted, the first sentence of `details` is used as a fallback).{guidance}"
    );
    let pull_default = max_tasks.min(12);

    vec![
        ToolDefinition {
            name: "timeline_tree".to_string(),
            description: "Start and select a new task tree, or select an existing tree for the goal. Add tasks with timeline_task_create and edit them with timeline_task_update.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["start", "select"],
                        "description": "Whether to start a new task tree or select an existing one."
                    },
                    "id": {
                        "type": "string",
                        "description": "Existing tree ID. Required for select. The host assigns IDs on start."
                    },
                    "title": {
                        "type": "string",
                        "description": "For start only. Required short goal label, usually 2–5 words, at most 120 characters."
                    },
                    "description": {
                        "type": "string",
                        "description": "For start only. Optional purpose, at most 320 characters."
                    }
                },
                "required": ["action"],
                "oneOf": [
                    {
                        "properties": { "action": { "const": "start" } },
                        "required": ["action", "title"],
                        "not": { "required": ["id"] }
                    },
                    {
                        "properties": { "action": { "const": "select" } },
                        "required": ["action", "id"],
                        "not": { "anyOf": [
                            { "required": ["title"] },
                            { "required": ["description"] }
                        ] }
                    }
                ]
            }),
        },
        ToolDefinition {
            name: "timeline_task_create".to_string(),
            description: create_desc,
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "tree": {
                        "type": "string",
                        "description": "Existing tree ID. Defaults to the selected tree. The write selects this tree."
                    },
                    "tasks": {
                        "type": "array",
                        "description": "Nonempty batch of NEW tasks. Every item requires `id` and `title`.",
                        "items": {
                            "type": "object",
                            "additionalProperties": false,
                            "properties": {
                                "id": {
                                    "type": "string",
                                    "description": "Stable task ID within this tree, 1–80 characters, not used by any existing task. Example: check-save."
                                },
                                "parent": {
                                    "oneOf": [{ "type": "string" }, { "type": "null" }],
                                    "description": "Parent task ID in this tree. Omit for a new root."
                                },
                                "title": {
                                    "type": "string",
                                    "description": "REQUIRED. Short outcome-based title, 1–120 characters."
                                },
                                "description": {
                                    "type": "string",
                                    "description": "Optional task scope, at most 320 characters."
                                },
                                "weight": {
                                    "type": "number",
                                    "description": "Relative effort among siblings. Use positive numbers, including fractions. Defaults to 1."
                                }
                            },
                            "required": ["id", "title"]
                        }
                    }
                },
                "required": ["tasks"]
            }),
        },
        ToolDefinition {
            name: "timeline_task_update".to_string(),
            description: update_desc,
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "tree": {
                        "type": "string",
                        "description": "Existing tree ID. Defaults to the selected tree. The write selects this tree."
                    },
                    "tasks": {
                        "type": "array",
                        "description": "Nonempty batch of EXISTING tasks. Every item requires `id`; new ids are rejected.",
                        "items": {
                            "type": "object",
                            "additionalProperties": false,
                            "properties": {
                                "id": {
                                    "type": "string",
                                    "description": "Existing task ID within this tree."
                                },
                                "parent": {
                                    "oneOf": [{ "type": "string" }, { "type": "null" }],
                                    "description": "Parent task ID in this tree. Omit to keep the current parent. Use null to move to the root."
                                },
                                "title": {
                                    "type": "string",
                                    "description": "Replacement title, 1–120 characters. Omit to keep the current title."
                                },
                                "description": {
                                    "type": "string",
                                    "description": "Optional task scope (at most 320 characters), separate from `title`."
                                },
                                "status": {
                                    "type": "string",
                                    "enum": ["pending", "active", "paused", "blocked", "done", "retired"],
                                    "description": "Leaf only (omit for groups unless retiring with subtree: true). pending=not started, active=in progress, paused=deferred, blocked=waiting on dependency, done=completed, retired=removed."
                                },
                                "done": {
                                    "type": "array",
                                    "items": { "type": "number" },
                                    "description": "Leaf only (never set on groups). [completed, total], with 0 <= completed <= total and total > 0. If status is omitted, sets pending/active/done automatically."
                                },
                                "weight": {
                                    "type": "number",
                                    "description": "Relative effort among siblings, including top-level tasks. A group's weight covers all its work. Children divide that share. Use positive numbers, including fractions. New tasks default to 1."
                                },
                                "note": {
                                    "type": "string",
                                    "description": "Short 1-sentence change summary (1–400 non-empty chars). Required whenever changing `status`, `done`, `parent`, or `weight` (if omitted, the first sentence of `details` is used as fallback)."
                                },
                                "details": {
                                    "type": "string",
                                    "description": "Optional detailed evidence, limits, and impact on the goal in 2–4 sentences (at most 4000 chars). Prefer passing `note` alongside `details`; if `note` is omitted, its first sentence becomes the note."
                                },
                                "subtree": {
                                    "type": "boolean",
                                    "description": "With status retired, retire all descendants too. Omit for other updates."
                                }
                            },
                            "required": ["id"]
                        }
                    }
                },
                "required": ["tasks"]
            }),
        },
        ToolDefinition {
            name: "timeline_pull".to_string(),
            description: "Check what remains before closing the current goal. Returns active or pending leaves in priority order, or blocked leaves if none are runnable. Paused leaves are counted but never suggested.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "tree": {
                        "type": "string",
                        "description": "Existing tree for the current goal; defaults to the selected tree. Does not select it."
                    },
                    "limit": {
                        "type": "integer",
                        "description": format!("Maximum suggestions, 1–{max_tasks}. Default {pull_default}. hasMore indicates more candidates in the same category.")
                    }
                }
            }),
        },
        ToolDefinition {
            name: "timeline_read".to_string(),
            description: "Read the selected plan, its discussions, and up to three recent reports. Filter by task for details or status for a short leaf list. Read a report or discussion by ID with report or annotation alone.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "tree": {
                        "type": "string",
                        "description": "Optional existing tree ID to inspect without selecting it."
                    },
                    "task": {
                        "type": "string",
                        "description": "Task ID in that tree. Returns its details, metrics, and discussions alongside the plan and report overview."
                    },
                    "report": {
                        "type": "string",
                        "description": "Inspect one saved report and its discussion."
                    },
                    "annotation": {
                        "type": "string",
                        "description": "Saved discussion or pause/continue request ID; use alone."
                    },
                    "status": {
                        "type": "string",
                        "enum": ["unfinished", "pending", "active", "paused", "blocked", "done", "retired"],
                        "description": "Leaf filter; unfinished includes pending, active, paused and blocked. Cannot combine with task."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum leaves in a status query, 1–50. Default 12. Used alone, filters to unfinished leaves."
                    }
                },
                "oneOf": [
                    {
                        "required": ["report"],
                        "not": { "anyOf": [
                            { "required": ["annotation"] },
                            { "required": ["task"] },
                            { "required": ["status"] },
                            { "required": ["limit"] },
                            { "required": ["tree"] }
                        ] }
                    },
                    {
                        "required": ["annotation"],
                        "not": { "anyOf": [
                            { "required": ["report"] },
                            { "required": ["task"] },
                            { "required": ["status"] },
                            { "required": ["limit"] },
                            { "required": ["tree"] }
                        ] }
                    },
                    {
                        "allOf": [
                            { "anyOf": [{ "required": ["status"] }, { "required": ["limit"] }] },
                            { "not": { "anyOf": [
                                { "required": ["task"] },
                                { "required": ["report"] },
                                { "required": ["annotation"] }
                            ] } }
                        ]
                    },
                    {
                        "required": ["task"],
                        "not": { "anyOf": [
                            { "required": ["report"] },
                            { "required": ["annotation"] },
                            { "required": ["status"] },
                            { "required": ["limit"] }
                        ] }
                    },
                    {
                        "not": { "anyOf": [
                            { "required": ["report"] },
                            { "required": ["annotation"] },
                            { "required": ["task"] },
                            { "required": ["status"] },
                            { "required": ["limit"] }
                        ] }
                    }
                ]
            }),
        },
        ToolDefinition {
            name: "timeline_reply".to_string(),
            description: "Save one reply after addressing a discussion. For pause or continue, record the requested state on affected leaves before confirming it, or reply with the blocker. A reply alone leaves task state unchanged.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "Discussion ID from the reply reference or timeline_read."
                    },
                    "text": {
                        "type": "string",
                        "description": "Brief, self-contained result or blocker, usually 1–3 sentences, at most 4000 characters. Saved replies cannot be replaced."
                    }
                },
                "required": ["id", "text"]
            }),
        },
    ]
}

/// Persistent long-running goal tools modeled after DeepSeek Harness `@deepseek-ai/dsh-tool-goal`.
pub fn goal_tool_definitions() -> Vec<ToolDefinition> {
    vec![
        ToolDefinition {
            name: "get_goal".to_string(),
            description: "Inspect the current session's persistent long-running goal state (goalId, revision, objective, phase, roundsUsed, maxGoalRounds), or null if none.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {}
            }),
        },
        ToolDefinition {
            name: "create_goal".to_string(),
            description: "Create a persistent long-running goal for multi-turn autonomous execution in this session (at most one unfinished goal can exist at a time).".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "objective": {
                        "type": "string",
                        "description": "Clear, verifiable statement of the end-to-end objective"
                    },
                    "max_goal_rounds": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 2000,
                        "description": "Optional round cap for automatic continuation (default 256)"
                    }
                },
                "required": ["objective"]
            }),
        },
        ToolDefinition {
            name: "update_goal".to_string(),
            description: "Update the current goal state with compare-and-set revision checks (`edit`, `pause`, `resume`, `complete`, `blocked`). Call `complete` when verified done, or `blocked` when stuck awaiting user/external action.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "goal_id": { "type": "string", "description": "Current goal ID" },
                    "revision": { "type": "integer", "minimum": 1, "description": "Expected current revision from get_goal or system guidance" },
                    "action": {
                        "type": "string",
                        "enum": ["edit", "pause", "resume", "complete", "blocked"],
                        "description": "Transition action to perform"
                    },
                    "objective": { "type": "string", "description": "Updated objective (used with `edit`)" },
                    "max_goal_rounds": { "type": "integer", "minimum": 1, "maximum": 2000, "description": "Updated round limit (used with `edit` or `resume`)" },
                    "blocked_reason": { "type": "string", "minLength": 1, "pattern": "\\S", "description": "Non-empty human-readable explanation required when action is `blocked`" },
                    "summary": { "type": "string", "description": "Optional completion summary when action is `complete`" }
                },
                "required": ["goal_id", "revision", "action"],
                "oneOf": [
                    {
                        "properties": { "action": { "const": "blocked" } },
                        "required": ["action", "blocked_reason"]
                    },
                    {
                        "properties": { "action": { "enum": ["edit", "pause", "resume", "complete"] } },
                        "required": ["action"]
                    }
                ]
            }),
        },
    ]
}

/// Interactive tool exposed when DeepSeek Harness-style Plan Mode is active.
pub fn exit_plan_mode_tool_definition() -> ToolDefinition {
    ToolDefinition {
        name: "exit_plan_mode".to_string(),
        description: "Present your finished Markdown implementation plan to the user for review before making code changes or running mutating commands. Only call this when Plan Mode is active and exploration and design are complete.".to_string(),
        parameters: serde_json::json!({
            "type": "object",
            "properties": {
                "title": {
                    "type": "string",
                    "description": "Concise title summarizing the implementation plan"
                },
                "plan": {
                    "type": "string",
                    "description": "Complete, structured Markdown plan covering objective, target files, ordered steps, edge cases, and verification"
                }
            },
            "required": ["plan"]
        }),
    }
}

pub fn resolve_tool_path(cwd: &Path, raw_path: &str) -> PathBuf {
    let trimmed = raw_path.trim();
    let stripped = trimmed.strip_prefix('@').unwrap_or(trimmed);
    #[cfg(windows)]
    let stripped_cow: std::borrow::Cow<'_, str> = {
        // MSYS uses /c/... and WSL uses /mnt/c/.... Only a single ASCII
        // letter followed by a path separator (or end of input) is a drive.
        let drive_path = stripped
            .strip_prefix("/mnt")
            .filter(|p| p.starts_with('/'))
            .unwrap_or(stripped);
        let bytes = drive_path.as_bytes();
        let translated = if bytes.len() >= 2
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && (bytes.len() == 2 || bytes[2] == b'/')
        {
            let drive = (bytes[1] as char).to_ascii_uppercase();
            let rest = drive_path.get(3..).unwrap_or("");
            std::borrow::Cow::Owned(format!("{drive}:/{rest}"))
        } else {
            std::borrow::Cow::Borrowed(stripped)
        };
        // Windows rejects forward slashes after verbatim `\\?\` prefixes.
        // Normalize separators before tilde expansion and path joining.
        if translated.contains('/') {
            std::borrow::Cow::Owned(translated.replace('/', "\\"))
        } else {
            translated
        }
    };
    #[cfg(not(windows))]
    let stripped_cow = std::borrow::Cow::Borrowed(stripped);

    let expanded = expand_tilde(&stripped_cow);
    if expanded.is_absolute() {
        expanded
    } else {
        cwd.join(expanded)
    }
}

/// Resolves a read target: permits files inside canonical `cwd`, plus read-only access
/// to global Pi skill directories (`~/.pragent/skills`) and overflow `bash` log files.
/// In `full` permission mode any existing path is accepted.
pub fn resolve_workspace_read_path(ctx: &ToolContext, raw_path: &str) -> AppResult<PathBuf> {
    let cwd = &ctx.cwd;
    let candidate = resolve_tool_path(cwd, raw_path);
    if ctx.strict_workspace_reads {
        // Workspace RPC must stay inside the remote workspace even if the permission
        // mode is `full` or a caller passes an absolute path. No skills/log exceptions.
        return crate::workspace::ensure_within_workspace(cwd, &candidate);
    }
    if ctx.allow_outside_workspace {
        return std::fs::canonicalize(&candidate).map_err(|_| {
            AppError::NotFound(format!(
                "Path not found: {}",
                format_display_path(&candidate)
            ))
        });
    }
    match crate::workspace::ensure_within_workspace(cwd, &candidate) {
        Ok(canon) => Ok(canon),
        Err(orig_err) => {
            if candidate.exists() {
                let global_skills = crate::config::paths::PiPaths::resolve().global_skills_dir();
                if let (Ok(canon_skills), Ok(canon_target)) = (
                    std::fs::canonicalize(&global_skills),
                    std::fs::canonicalize(&candidate),
                ) {
                    if canon_target.starts_with(&canon_skills) {
                        return Ok(canon_target);
                    }
                }
                let bash_logs = bash::bash_logs_dir();
                if candidate.is_file() {
                    if let (Ok(canon_logs), Ok(canon_target)) = (
                        std::fs::canonicalize(&bash_logs),
                        std::fs::canonicalize(&candidate),
                    ) {
                        if canon_target.starts_with(&canon_logs) && canon_target != canon_logs {
                            return Ok(canon_target);
                        }
                    }
                    let attachments = crate::config::paths::PiPaths::resolve().attachments_dir();
                    if let (Ok(canon_attachments), Ok(canon_target)) = (
                        std::fs::canonicalize(&attachments),
                        std::fs::canonicalize(&candidate),
                    ) {
                        if canon_target.starts_with(&canon_attachments)
                            && canon_target != canon_attachments
                        {
                            return Ok(canon_target);
                        }
                    }
                }
            }
            Err(orig_err)
        }
    }
}

/// Read-only input conveniences. Writes and permission decisions use the exact
/// spelling. Every candidate goes through the normal workspace boundary.
fn resolve_read_input(ctx: &ToolContext, raw: &str) -> AppResult<(PathBuf, Option<String>)> {
    let input = raw.strip_prefix('@').unwrap_or(raw);
    if input.starts_with("file://") {
        let path = url::Url::parse(input)
            .ok()
            .filter(|u| u.host_str().is_none() && u.query().is_none() && u.fragment().is_none())
            .and_then(|u| u.to_file_path().ok())
            .ok_or_else(|| {
                AppError::InvalidArg(
                    "Use a local file URL without a query or fragment, or pass a filesystem path."
                        .into(),
                )
            })?;
        let spelling = path
            .to_str()
            .ok_or_else(|| AppError::InvalidArg("Use a UTF-8 file path.".into()))?;
        return Ok((
            resolve_workspace_read_path(ctx, spelling)?,
            Some(spelling.to_owned()),
        ));
    }
    let original = match resolve_workspace_read_path(ctx, raw) {
        Ok(path) => return Ok((path, None)),
        Err(e @ AppError::NotFound(_)) => e,
        Err(e) => return Err(e),
    };
    // Only retry genuine absence. A dangling link or an inaccessible file at
    // the requested name must never redirect the read to a different file.
    let missing = |name: &str| {
        std::fs::symlink_metadata(resolve_tool_path(&ctx.cwd, name))
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    };
    if !missing(raw) {
        return Err(original);
    }
    let plain = raw.replace(['\u{00a0}', '\u{202f}', '\u{205f}', '\u{3000}'], " ");
    let mut variants = Vec::new();
    for spelling in [raw, plain.as_str()] {
        for alternative in [
            spelling.to_owned(),
            spelling.replace('\'', "’"),
            spelling.replace('’', "'"),
        ] {
            if alternative != raw && !variants.contains(&alternative) {
                variants.push(alternative);
            }
        }
    }
    let mut found = None;
    for name in variants {
        if missing(&name) {
            continue;
        }
        let path = resolve_workspace_read_path(ctx, &name)?;
        if found.is_some() {
            return Err(AppError::InvalidArg(
                "Multiple similar filenames exist. Use `ls` and copy the exact path.".into(),
            ));
        }
        found = Some((path, Some(name)));
    }
    found.ok_or(original)
}

/// Resolves a write/edit target path (even if not created yet). In `full` permission mode
/// any path is accepted; otherwise it must resolve strictly inside canonical `cwd`.
pub fn resolve_workspace_write_path(ctx: &ToolContext, raw_path: &str) -> AppResult<PathBuf> {
    if ctx.strict_workspace_reads {
        return Err(AppError::InvalidArg(
            "Access denied: this workspace session is read-only".to_string(),
        ));
    }
    let candidate = resolve_tool_path(&ctx.cwd, raw_path);
    if ctx.allow_outside_workspace {
        return Ok(candidate);
    }
    crate::workspace::ensure_write_path_within_workspace(&ctx.cwd, &candidate)
}

// 只在异步线程上等锁。文件读取、差异计算、原子替换和回滚记录都由同一个工作线程完成。
async fn run_file_mutation(
    args: serde_json::Value,
    ctx: &ToolContext,
    cancel: CancellationToken,
    apply: fn(
        &serde_json::Value,
        &ToolContext,
        &str,
        &Path,
        &CancellationToken,
    ) -> AppResult<ToolExecutionOutput>,
) -> AppResult<ToolExecutionOutput> {
    let raw_path = args
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if raw_path.is_empty() {
        return Ok(ToolExecutionOutput::error(
            "Missing required parameter: path",
        ));
    }
    let target = resolve_tool_path(&ctx.cwd, raw_path);
    let guard = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(AppError::Aborted),
        guard = crate::session::file_rewind::lock_file_mutation(&target) => guard,
    };
    let ctx = ctx.clone();
    let raw_path = raw_path.to_owned();
    let cancel = cancel.child_token();
    let _stop_on_drop = cancel.clone().drop_guard();
    tokio::task::spawn_blocking(move || {
        let _mutation = guard;
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        let resolved = match resolve_workspace_write_path(&ctx, &raw_path) {
            Ok(path) => path,
            Err(e) => return Ok(ToolExecutionOutput::error(e.to_string())),
        };
        apply(&args, &ctx, &raw_path, &resolved, &cancel)
    })
    .await
    .map_err(|e| AppError::Tool(format!("File operation failed: {e}")))?
}

fn commit_file(
    ctx: &ToolContext,
    path: &Path,
    before: Option<&str>,
    after: &str,
    cancel: &CancellationToken,
) -> AppResult<Option<(String, String)>> {
    if cancel.is_cancelled() {
        return Err(AppError::Aborted);
    }
    let pending = if ctx.file_rewind.is_some() {
        if before.is_none() {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
            }
        }
        crate::session::file_rewind::FileRewindRecorder::capture(&ctx.cwd, path, before, after)
    } else {
        None
    };
    // 落盘前是最后一个取消点。替换一旦成功，就应返回真实结果并完成回滚记录。
    if cancel.is_cancelled() {
        return Err(AppError::Aborted);
    }
    crate::config::write_file_atomic(path, after.as_bytes())?;
    if let Some(store) = &ctx.edit_snapshots {
        store.invalidate(path);
    }
    Ok(ctx
        .file_rewind
        .as_ref()
        .zip(pending)
        .and_then(|(recorder, pending)| recorder.finish(&ctx.cwd, pending, after)))
}

const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
type StructuredDiff = (String, Vec<DiffHunk>, usize, usize, Option<usize>);

fn non_file_error(path: &Path, meta: &std::fs::Metadata) -> ToolExecutionOutput {
    let display = format_display_path(path);
    if meta.is_dir() {
        ToolExecutionOutput::error(format!(
            "Path is a directory, not a file: {display} (use `ls` or `find` to inspect directory contents)."
        ))
    } else {
        ToolExecutionOutput::error(format!("Not a regular file: {display}"))
    }
}

fn editable_text(bytes: Vec<u8>, path: &Path) -> Result<String, String> {
    let invalid = |bytes: &[u8]| {
        let sample = &bytes[..bytes.len().min(8192)];
        let kind = crate::text_encoding::decode_text(sample)
            .filter(|d| !d.is_utf8())
            .map_or_else(
                || "binary / non-UTF-8".to_string(),
                |d| d.encoding.to_uppercase(),
            );
        format!(
            "Refusing to modify {kind} file: {}. Convert it to UTF-8 text first.",
            format_display_path(path)
        )
    };
    if bytes.contains(&0) {
        return Err(invalid(&bytes));
    }
    String::from_utf8(bytes).map_err(|err| invalid(err.as_bytes()))
}

// 避免把大文件或数十万条短行展开成两份 diff 并写进会话历史。
fn file_diff(old: &str, new: &str) -> Option<StructuredDiff> {
    const MAX_DIFF_LINES: usize = 100_000;
    if [old, new]
        .iter()
        .any(|s| s.len() > MAX_DIFF_BYTES || s.match_indices('\n').nth(MAX_DIFF_LINES).is_some())
    {
        return None;
    }
    let old = edit::normalize_lf(old.strip_prefix('\u{feff}').unwrap_or(old));
    let new = edit::normalize_lf(new.strip_prefix('\u{feff}').unwrap_or(new));
    let diff = TextDiff::configure()
        .timeout(std::time::Duration::from_millis(500))
        .diff_lines(old.as_ref(), new.as_ref());
    Some(render_diff(&diff))
}

pub fn build_structured_diff(
    old_text: &str,
    new_text: &str,
) -> (String, Vec<DiffHunk>, usize, usize, Option<usize>) {
    render_diff(&TextDiff::from_lines(old_text, new_text))
}

fn render_diff<'a>(diff: &'a TextDiff<'a, 'a, 'a, str>) -> StructuredDiff {
    let unified = diff
        .unified_diff()
        .context_radius(3)
        .header("a", "b")
        .to_string();

    let mut hunks = Vec::new();
    let mut added_lines = 0usize;
    let mut removed_lines = 0usize;
    let mut first_changed_line: Option<usize> = None;

    for group in diff.grouped_ops(3) {
        let mut lines = Vec::new();
        let mut old_start = usize::MAX;
        let mut new_start = usize::MAX;
        let mut old_count = 0usize;
        let mut new_count = 0usize;

        for op in group {
            for change in diff.iter_changes(&op) {
                let o_idx = change.old_index().map(|i| i + 1);
                let n_idx = change.new_index().map(|i| i + 1);
                if let Some(oi) = o_idx {
                    old_start = old_start.min(oi);
                }
                if let Some(ni) = n_idx {
                    new_start = new_start.min(ni);
                }
                let kind = match change.tag() {
                    ChangeTag::Equal => {
                        old_count += 1;
                        new_count += 1;
                        "context"
                    }
                    ChangeTag::Insert => {
                        new_count += 1;
                        added_lines += 1;
                        if first_changed_line.is_none() {
                            first_changed_line = n_idx;
                        }
                        "add"
                    }
                    ChangeTag::Delete => {
                        old_count += 1;
                        removed_lines += 1;
                        if first_changed_line.is_none() {
                            first_changed_line = o_idx;
                        }
                        "del"
                    }
                };
                let text = change
                    .to_string_lossy()
                    .trim_end_matches(['\r', '\n'])
                    .to_string();
                lines.push(DiffLine {
                    kind: kind.to_string(),
                    old_line: o_idx,
                    new_line: n_idx,
                    content: text,
                });
            }
        }

        hunks.push(DiffHunk {
            old_start: if old_start == usize::MAX {
                1
            } else {
                old_start
            },
            old_lines: old_count,
            new_start: if new_start == usize::MAX {
                1
            } else {
                new_start
            },
            new_lines: new_count,
            lines,
        });
    }

    (
        unified,
        hunks,
        added_lines,
        removed_lines,
        first_changed_line,
    )
}

pub fn truncate_utf8_prefix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

pub fn truncate_utf8_suffix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut start = s.len() - max_bytes;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    &s[start..]
}

#[cfg(test)]
mod strict_workspace_read_tests {
    use super::*;

    /// A workspace plus a sibling file outside it, removed on drop.
    struct Fixture {
        root: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("pragent-strict-read-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(root.join("workspace")).unwrap();
            std::fs::write(root.join("outside.txt"), "outside").unwrap();
            std::fs::write(root.join("workspace/inside.txt"), "inside").unwrap();
            Self { root }
        }

        fn workspace(&self) -> PathBuf {
            self.root.join("workspace")
        }

        fn outside(&self) -> PathBuf {
            self.root.join("outside.txt")
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[tokio::test]
    async fn cancelled_file_operations_leave_workspace_untouched() {
        let fixture = Fixture::new();
        let ctx = ToolContext {
            cwd: fixture.workspace(),
            ..Default::default()
        };
        let cancel = CancellationToken::new();
        cancel.cancel();
        let write = write::WriteTool
            .execute(
                serde_json::json!({"path":"new/file","content":"new"}),
                &ctx,
                cancel.clone(),
            )
            .await;
        let edit = edit::EditTool
            .execute(
                serde_json::json!({"path":"inside.txt", "edits":[{"oldText":"inside", "newText":"changed"}]}),
                &ctx, cancel.clone(),
            ).await;
        let read = read::ReadTool
            .execute(serde_json::json!({"path":"inside.txt"}), &ctx, cancel)
            .await;
        assert!(!ctx.cwd.join("new").exists());
        assert_eq!(
            std::fs::read_to_string(ctx.cwd.join("inside.txt")).unwrap(),
            "inside"
        );
        for result in [read, write, edit] {
            assert!(matches!(result, Err(AppError::Aborted)));
        }
    }

    #[tokio::test]
    async fn cancelled_write_stops_while_waiting_for_path_lock() {
        let fixture = Fixture::new();
        let ctx = ToolContext {
            cwd: fixture.workspace(),
            ..Default::default()
        };
        let path = ctx.cwd.join("inside.txt");
        let _lock = crate::session::file_rewind::lock_file_mutation(&path).await;
        let cancel = CancellationToken::new();
        let write = write::WriteTool.execute(
            serde_json::json!({"path":"inside.txt", "content":"changed"}),
            &ctx,
            cancel.clone(),
        );
        tokio::pin!(write);
        assert!(futures::poll!(&mut write).is_pending());
        cancel.cancel();
        assert!(matches!(
            futures::poll!(&mut write),
            std::task::Poll::Ready(Err(AppError::Aborted))
        ));
        assert_eq!(std::fs::read_to_string(path).unwrap(), "inside");
    }

    #[tokio::test]
    async fn bomless_utf16_can_be_read_but_not_rewritten_as_utf8() {
        let fixture = Fixture::new();
        let ctx = ToolContext {
            cwd: fixture.workspace(),
            ..Default::default()
        };
        let path = ctx.cwd.join("inside.txt");
        let bytes: Vec<_> = "hello\n"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        std::fs::write(&path, &bytes).unwrap();
        let cancel = CancellationToken::new();
        let read = read::ReadTool
            .execute(
                serde_json::json!({"path":"inside.txt"}),
                &ctx,
                cancel.clone(),
            )
            .await
            .unwrap();
        assert_eq!(read.details.unwrap()["encoding"], "utf-16le");
        let edit = edit::EditTool
            .execute(
                serde_json::json!({"path":"inside.txt","edits":[{"oldText":"h","newText":"Hi"}]}),
                &ctx,
                cancel.clone(),
            )
            .await
            .unwrap();
        let write = write::WriteTool
            .execute(
                serde_json::json!({"path":"inside.txt","content":"hello"}),
                &ctx,
                cancel,
            )
            .await
            .unwrap();
        assert!(edit.is_error && write.is_error);
        assert_eq!(std::fs::read(path).unwrap(), bytes);
    }

    #[test]
    fn read_spelling_fallback_prefers_exact_paths_and_obeys_scope() {
        let fixture = Fixture::new();
        let ctx = ToolContext {
            cwd: fixture.workspace(),
            strict_workspace_reads: true,
            allow_outside_workspace: true,
            ..Default::default()
        };
        let copied = "report\u{00a0}name.txt";
        let actual = ctx.cwd.join("report name.txt");
        std::fs::write(&actual, "plain").unwrap();
        let (resolved, name) = resolve_read_input(&ctx, copied).unwrap();
        assert_eq!(resolved, std::fs::canonicalize(&actual).unwrap());
        assert_eq!(name.as_deref(), Some("report name.txt"));
        std::fs::write(ctx.cwd.join(copied), "original").unwrap();
        let (resolved, name) = resolve_read_input(&ctx, copied).unwrap();
        assert_eq!(std::fs::read_to_string(resolved).unwrap(), "original");
        assert!(name.is_none());
        let url = url::Url::from_file_path(&actual).unwrap();
        assert_eq!(
            resolve_read_input(&ctx, url.as_str()).unwrap().0,
            std::fs::canonicalize(actual).unwrap()
        );
        let external = url::Url::from_file_path(fixture.outside()).unwrap();
        assert!(resolve_read_input(&ctx, external.as_str()).is_err());
        assert!(resolve_read_input(&ctx, "file://server/share/inside.txt").is_err());
        std::fs::write(fixture.root.join("friend’s.txt"), "outside").unwrap();
        assert!(matches!(
            resolve_read_input(&ctx, "../friend's.txt"),
            Err(AppError::InvalidArg(_))
        ));
    }

    #[cfg(windows)]
    #[test]
    fn windows_recognizes_wsl_drive_paths() {
        let cwd = Path::new("D:/work");
        for raw in ["/mnt/c/Users/测试/a", "/c/Users/测试/a"] {
            assert_eq!(resolve_tool_path(cwd, raw), Path::new("C:/Users/测试/a"));
        }
        assert_eq!(resolve_tool_path(cwd, "/mnt/e"), Path::new("E:/"));
        assert_ne!(resolve_tool_path(cwd, "/mnt/etc/f"), Path::new("E:/tc/f"));
    }

    #[test]
    fn strict_reads_override_full_access_and_skip_skill_log_exceptions() {
        let fixture = Fixture::new();
        let ctx = ToolContext {
            cwd: fixture.workspace(),
            allow_outside_workspace: true,
            strict_workspace_reads: true,
            ..Default::default()
        };
        let outside = fixture.outside();
        let outside_arg = outside.to_string_lossy().into_owned();
        assert!(resolve_workspace_read_path(&ctx, &outside_arg).is_err());
        assert!(resolve_workspace_read_path(&ctx, "../outside.txt").is_err());
        assert!(resolve_workspace_read_path(&ctx, "inside.txt").is_ok());
    }

    #[test]
    fn strict_reads_reject_writes_even_inside_the_workspace() {
        let fixture = Fixture::new();
        let ctx = ToolContext {
            cwd: fixture.workspace(),
            allow_outside_workspace: true,
            strict_workspace_reads: true,
            ..Default::default()
        };
        assert!(resolve_workspace_write_path(&ctx, "new.txt").is_err());
        assert!(resolve_workspace_write_path(&ctx, "../outside.txt").is_err());
    }

    #[test]
    fn full_access_without_strict_mode_keeps_previous_behavior() {
        let fixture = Fixture::new();
        let ctx = ToolContext {
            cwd: fixture.workspace(),
            allow_outside_workspace: true,
            ..Default::default()
        };
        let outside_arg = fixture.outside().to_string_lossy().into_owned();
        assert!(resolve_workspace_read_path(&ctx, &outside_arg).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn windows_mixed_separators_resolve_under_verbatim_workspace() {
        let fixture = Fixture::new();
        let workspace = fixture.workspace();
        let nested = workspace.join("backend").join("internal");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("boot.go"), "package main").unwrap();
        let canonical = std::fs::canonicalize(&workspace).unwrap();
        assert!(canonical.to_string_lossy().starts_with(r"\\?"));
        let ctx = ToolContext {
            cwd: canonical.clone(),
            ..Default::default()
        };
        let absolute_mixed = format!("{}/backend/internal/boot.go", canonical.display());
        for raw in [
            "backend/internal/boot.go".to_string(),
            r"backend\internal\boot.go".to_string(),
            r"backend\internal/boot.go".to_string(),
            absolute_mixed,
        ] {
            let resolved = resolve_workspace_read_path(&ctx, &raw)
                .unwrap_or_else(|err| panic!("{raw}: {err}"));
            assert_eq!(std::fs::read_to_string(resolved).unwrap(), "package main");
            let parsed = resolve_tool_path(&ctx.cwd, &raw);
            assert!(
                !parsed.to_string_lossy().contains('/'),
                "path still has forward slashes: {}",
                parsed.display()
            );
        }
        let target = resolve_workspace_write_path(&ctx, r"backend\internal/new.go").unwrap();
        assert!(target.ends_with("new.go"));
    }
}

#[cfg(test)]
mod argument_schema_contract_tests {
    use super::*;

    fn find_tool(tools: Vec<ToolDefinition>, name: &str) -> ToolDefinition {
        tools.into_iter().find(|tool| tool.name == name).unwrap()
    }

    #[test]
    fn team_task_list_documents_owner_filter_intersection() {
        let tool = find_tool(team_tool_definitions(), "team_task_list");
        assert!(tool.parameters["properties"]["owner"]["description"]
            .as_str()
            .unwrap()
            .contains("intersection is empty"));
        assert!(tool.parameters["properties"]["unowned"]["description"]
            .as_str()
            .unwrap()
            .contains("intersection is empty"));
    }

    #[test]
    fn team_task_update_requires_blockers_for_dependency_action() {
        let tool = find_tool(team_tool_definitions(), "team_task_update");
        assert_eq!(
            tool.parameters["oneOf"][0]["properties"]["action"]["const"],
            "set_dependencies"
        );
        assert_eq!(
            tool.parameters["oneOf"][0]["required"],
            serde_json::json!(["action", "blocked_by"])
        );
    }

    #[test]
    fn timeline_tree_schema_requires_action_specific_fields() {
        let tool = find_tool(timeline_tool_definitions("", 100), "timeline_tree");
        assert_eq!(
            tool.parameters["oneOf"][0]["properties"]["action"]["const"],
            "start"
        );
        assert_eq!(
            tool.parameters["oneOf"][0]["required"],
            serde_json::json!(["action", "title"])
        );
        assert_eq!(
            tool.parameters["oneOf"][0]["not"]["required"],
            serde_json::json!(["id"])
        );
        assert_eq!(
            tool.parameters["oneOf"][1]["properties"]["action"]["const"],
            "select"
        );
        assert_eq!(
            tool.parameters["oneOf"][1]["required"],
            serde_json::json!(["action", "id"])
        );
    }

    #[test]
    fn timeline_read_schema_expresses_exclusive_query_modes() {
        let tool = find_tool(timeline_tool_definitions("", 100), "timeline_read");
        assert_eq!(tool.parameters["oneOf"].as_array().unwrap().len(), 5);
        assert_eq!(
            tool.parameters["oneOf"][0]["required"],
            serde_json::json!(["report"])
        );
        assert_eq!(
            tool.parameters["oneOf"][1]["required"],
            serde_json::json!(["annotation"])
        );
        assert!(tool.parameters["oneOf"][2]["allOf"][0]["anyOf"].is_array());
        assert_eq!(
            tool.parameters["oneOf"][3]["required"],
            serde_json::json!(["task"])
        );
        assert!(tool.parameters["oneOf"][4]["not"]["anyOf"].is_array());
    }

    #[test]
    fn subagent_model_override_requires_provider_and_model_together() {
        for name in ["subagent", "subagent_fork"] {
            let tool = find_tool(subagent_tool_definitions_scoped(true, true), name);
            assert_eq!(
                tool.parameters["oneOf"][0]["required"],
                serde_json::json!(["provider", "model"]),
                "{name} should require provider and model together"
            );
            assert_eq!(
                tool.parameters["oneOf"][1]["not"]["anyOf"][0]["required"],
                serde_json::json!(["provider"]),
                "{name} should reject provider without model"
            );
        }
    }

    #[test]
    fn subagent_model_listing_allows_provider_only_and_provider_with_model() {
        let tool = find_tool(
            subagent_tool_definitions_scoped(true, true),
            "list_subagent_models",
        );
        assert_eq!(
            tool.parameters["anyOf"][1]["required"],
            serde_json::json!(["provider", "model"])
        );
        assert_eq!(
            tool.parameters["anyOf"][0]["not"]["required"],
            serde_json::json!(["model"])
        );
    }

    #[test]
    fn goal_update_schema_requires_nonblank_reason_for_blocked_action() {
        let tool = find_tool(goal_tool_definitions(), "update_goal");
        assert_eq!(
            tool.parameters["oneOf"][0]["properties"]["action"]["const"],
            "blocked"
        );
        assert_eq!(
            tool.parameters["oneOf"][0]["required"],
            serde_json::json!(["action", "blocked_reason"])
        );
        assert_eq!(
            tool.parameters["properties"]["blocked_reason"]["pattern"],
            "\\S"
        );
    }
}
