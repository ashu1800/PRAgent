use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::agent::state::{
    ActiveRunHandle, AppRuntimeState, PendingPlanReview, PendingSubagentInput, PendingToolApproval,
    PlanReviewDecision, QueuedInput, ToolApprovalDecision,
};
use crate::agent::system_prompt::{
    apply_subagent_turn_guidance, build_system_prompt_with_options,
    build_transient_mode_reminder_with_timeline, timeline_task_language_instruction,
    SubagentTurnGuidance, SystemPromptOptions, TEAM_POLICY_INSTRUCTIONS,
    TIMELINE_PLANNING_INSTRUCTIONS, TIMELINE_WORKER_INSTRUCTIONS,
};
use crate::agent::team_exec::{handle_team_tool, TeamToolExecCtx};
use crate::agent::timeline_exec::{build_timeline_turn_reminder, handle_timeline_tool};
use crate::agent::timeline_reports::{
    check_and_emit_due_reports, resolve_report_language, ReportSnapshot,
};
use crate::config::auth::AuthStore;
use crate::config::models::{
    build_resolved_providers, find_resolved_model, load_models_config, resolve_provider_retry,
    ResolvedModel,
};
use crate::config::oauth::refresh_oauth_if_expired;
use crate::config::paths::PiPaths;
use crate::config::settings::{load_settings, merge_settings, PiSettings};
use crate::config::ui_prefs::load_ui_prefs;
use crate::error::{AppError, AppResult};
use crate::llm::registry::ProviderRegistry;
use crate::llm::{
    is_context_overflow_error, AgentMessage, AssistantContentPart, LlmRequest, LlmStreamEvent,
    StopReason, TokenUsage, ToolResultContentPart, UserContentPart,
};
use crate::session::compaction::{
    commit_compaction_summary, complete_text_once, execute_compaction_job, prepare_compaction_job,
};
use crate::session::goal::{
    advance_continuation_round, agent_create_goal, agent_update_goal, AgentUpdateGoalArgs,
    GoalPhase, GoalState, DEFAULT_MAX_GOAL_ROUNDS,
};
use crate::session::manager::SessionManager;
use crate::session::schema::{DisplayEntry, MessageSource, SessionPayload};
use crate::session::team::TeamView;
use crate::session::timeline::{TimelineView, DEFAULT_MAX_TASKS};
use crate::subagent::executor::execute_subagent_tool;
use crate::subagent::names::ROOT_AGENT_NAME;
use crate::subagent::RootSessionSpec;
use crate::tools::{
    exit_plan_mode_tool_definition, is_subagent_tool_name, is_team_tool_name,
    is_timeline_tool_name, team_tool_definitions, timeline_tool_definitions,
    tool_definitions_for_run, tools_for_selection, truncate_utf8_prefix, ToolContext,
    ToolExecutionOutput, MAX_TOOL_BYTES,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AgentStreamEvent {
    RunStarted {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "runId")]
        run_id: String,
    },
    TurnStarted {
        #[serde(rename = "turnIndex")]
        turn_index: usize,
    },
    InlineBashStart {
        command: String,
        #[serde(rename = "excludeFromContext")]
        exclude_from_context: bool,
    },
    InlineBashDelta {
        delta: String,
    },
    MessageStart {
        #[serde(rename = "entryId")]
        entry_id: String,
        role: String,
    },
    TextDelta {
        #[serde(rename = "contentIndex")]
        content_index: usize,
        delta: String,
    },
    ThinkingStart {
        #[serde(rename = "contentIndex")]
        content_index: usize,
    },
    ThinkingDelta {
        #[serde(rename = "contentIndex")]
        content_index: usize,
        delta: String,
    },
    ToolCallStart {
        #[serde(rename = "contentIndex")]
        content_index: usize,
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
    },
    ToolCallArgsDelta {
        #[serde(rename = "contentIndex")]
        content_index: usize,
        #[serde(rename = "partialJson")]
        partial_json: String,
    },
    ToolCallReady {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        arguments: serde_json::Value,
    },
    ToolExecStart {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
    },
    ToolExecOutputDelta {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        stream: String,
        chunk: String,
    },
    ToolExecEnd {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        #[serde(rename = "isError")]
        is_error: bool,
        #[serde(rename = "durationMs")]
        duration_ms: u64,
        result: ToolExecResultPayload,
    },
    MessageEnd {
        #[serde(rename = "entryId")]
        entry_id: String,
        usage: Option<TokenUsage>,
        #[serde(rename = "stopReason")]
        stop_reason: StopReason,
        api: crate::config::models::ApiProtocol,
        provider: String,
        #[serde(rename = "modelId")]
        model_id: String,
    },
    QueueUpdated {
        steering: Vec<QueuedInput>,
        #[serde(rename = "followUp")]
        follow_up: Vec<QueuedInput>,
    },
    Retrying {
        attempt: u32,
        #[serde(rename = "maxAttempts")]
        max_attempts: u32,
        #[serde(rename = "delayMs")]
        delay_ms: u64,
        reason: String,
    },
    CompactionStart {
        reason: String,
    },
    CompactionEnd {
        #[serde(rename = "entryId")]
        entry_id: String,
        summary: String,
        #[serde(rename = "tokensBefore")]
        tokens_before: u32,
        #[serde(rename = "firstKeptEntryId")]
        first_kept_entry_id: String,
    },
    PlanModeChanged {
        #[serde(rename = "planMode")]
        plan_mode: bool,
    },
    PlanReviewRequested {
        #[serde(rename = "reviewId")]
        review_id: String,
        title: Option<String>,
        plan: String,
    },
    PlanReviewResolved {
        #[serde(rename = "reviewId")]
        review_id: String,
        approved: bool,
    },
    ToolApprovalRequested {
        #[serde(rename = "approvalId")]
        approval_id: String,
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        arguments: serde_json::Value,
    },
    ToolApprovalResolved {
        #[serde(rename = "approvalId")]
        approval_id: String,
        approved: bool,
    },
    GoalUpdated {
        goal: Option<GoalState>,
    },
    TimelineUpdated {
        #[serde(rename = "sessionId")]
        session_id: String,
        timeline: TimelineView,
    },
    TeamUpdated {
        #[serde(rename = "sessionId")]
        session_id: String,
        team: TeamView,
    },
    SubagentUpdated {
        #[serde(rename = "rootSessionId")]
        root_session_id: String,
        running: usize,
        limit: usize,
        subagents: Vec<crate::subagent::SubagentInfo>,
    },
    SubagentInboxAppended {
        #[serde(rename = "sessionId")]
        session_id: String,
        entry: Box<DisplayEntry>,
    },
    UserMessageAppended {
        entry: Box<DisplayEntry>,
    },
    SessionRenamed {
        #[serde(rename = "sessionId")]
        session_id: String,
        name: String,
    },
    RunFinished {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "runId")]
        run_id: String,
        status: String,
        error: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolExecResultPayload {
    pub content: Vec<ToolResultContentPart>,
    pub details: Option<serde_json::Value>,
}

#[derive(Clone)]
pub enum EventSink {
    Tauri(Channel<AgentStreamEvent>),
    Channel(mpsc::UnboundedSender<AgentStreamEvent>),
}

impl EventSink {
    pub fn send(&self, event: AgentStreamEvent) {
        match self {
            EventSink::Tauri(ch) => {
                let _ = ch.send(event);
            }
            EventSink::Channel(tx) => {
                let _ = tx.send(event);
            }
        }
    }
}

#[derive(Clone)]
pub struct SubagentRunMeta {
    pub root_session_id: String,
    pub parent_session_id: String,
    pub parent_name: String,
    pub self_name: String,
    pub delegation_depth: u32,
}

#[derive(Clone)]
pub struct AgentRunOptions {
    pub tools_override: Option<Vec<String>>,
    pub custom_system_prompt: Option<String>,
    pub append_system_prompt: Option<String>,
    pub api_key_override: Option<String>,
    pub non_interactive: bool,
    pub agent_dir_override: Option<PathBuf>,
    pub mcp_manager: Option<Arc<crate::mcp::McpManager>>,
    pub permission_mode_override: Option<String>,
    pub include_goal_tools: bool,
    pub include_timeline_tools: bool,
    pub auto_title: bool,
    pub subagent_meta: Option<SubagentRunMeta>,
    pub initial_message_source: Option<MessageSource>,
}

impl Default for AgentRunOptions {
    fn default() -> Self {
        Self {
            tools_override: None,
            custom_system_prompt: None,
            append_system_prompt: None,
            api_key_override: None,
            non_interactive: false,
            agent_dir_override: None,
            mcp_manager: None,
            permission_mode_override: None,
            include_goal_tools: true,
            include_timeline_tools: true,
            auto_title: false,
            subagent_meta: None,
            initial_message_source: None,
        }
    }
}

pub async fn start_agent_run(
    state: Arc<AppRuntimeState>,
    session_arc: Arc<tokio::sync::Mutex<SessionManager>>,
    session_id: String,
    run_id: String,
    initial_user_msg: AgentMessage,
    handle: ActiveRunHandle,
    channel: Channel<AgentStreamEvent>,
) {
    let options = AgentRunOptions {
        mcp_manager: Some(Arc::clone(&state.mcp)),
        auto_title: true,
        ..Default::default()
    };
    start_agent_run_with_sink(
        state,
        session_arc,
        session_id,
        run_id,
        initial_user_msg,
        handle,
        options,
        EventSink::Tauri(channel),
    )
    .await;
}

#[allow(clippy::too_many_arguments)]
pub async fn start_agent_run_with_sink(
    state: Arc<AppRuntimeState>,
    session_arc: Arc<tokio::sync::Mutex<SessionManager>>,
    session_id: String,
    run_id: String,
    initial_user_msg: AgentMessage,
    handle: ActiveRunHandle,
    options: AgentRunOptions,
    sink: EventSink,
) {
    handle.set_sink(sink.clone());
    sink.send(AgentStreamEvent::RunStarted {
        session_id: session_id.clone(),
        run_id: run_id.clone(),
    });

    let is_root = options.subagent_meta.is_none();
    if is_root {
        let (session_path, provider, model_id) = {
            let mgr = session_arc.lock().await;
            let cwd = PathBuf::from(&mgr.header.cwd);
            let paths = PiPaths::resolve_with_dir(options.agent_dir_override.as_deref());
            let global = load_settings(&paths.global_settings_path()).unwrap_or_default();
            let proj_path = paths.project_settings_path(&cwd);
            let proj = if proj_path.exists() {
                load_settings(&proj_path).ok()
            } else {
                None
            };
            let settings = merge_settings(&global, proj.as_ref());
            let built = mgr.build_context(&settings);
            (
                mgr.file_path.to_string_lossy().to_string(),
                built.active_provider,
                built.active_model_id,
            )
        };
        state.subagents.register_root(RootSessionSpec {
            session_id: session_id.clone(),
            session_arc: Arc::clone(&session_arc),
            handle: handle.clone(),
            provider,
            model_id,
            session_path,
            agent_dir_override: options.agent_dir_override.clone(),
            scope: crate::subagent::manager::RunScope::of(&options),
        });
    }

    // A panic inside run_loop must not skip the cleanup below (active_runs removal,
    // descendant drain), otherwise the session stays stuck in the Occupied branch forever.
    let result = match futures::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(run_loop(
        &state,
        &session_arc,
        &session_id,
        initial_user_msg,
        &handle,
        &options,
        &sink,
    )))
    .await
    {
        Ok(result) => result,
        Err(_) => {
            tracing::error!("Agent run {run_id} for session {session_id} panicked");
            Err(AppError::Session("agent run panicked".to_string()))
        }
    };

    if is_root {
        state.subagents.drain_descendants_of(&session_id).await;
        // Drop idle settled-child sessions from memory; transcripts and cold resume
        // reopen them from disk. Unpersisted or currently locked sessions are kept.
        for child_id in state.subagents.unregister_root(&session_id) {
            state.sessions.remove_if(&child_id, |_, arc| {
                arc.try_lock().map(|mgr| mgr.persist).unwrap_or(false)
            });
        }
    }

    flush_queued_inputs(&session_arc, &handle, is_root).await;

    if is_root && options.auto_title && matches!(result, Ok(false)) {
        maybe_auto_title_session(&session_arc, &session_id, &options, &handle.cancel, &sink).await;
    }

    state
        .active_runs
        .remove_if(&session_id, |_, existing| existing.run_id == run_id);

    match result {
        Ok(aborted) => {
            sink.send(AgentStreamEvent::RunFinished {
                session_id,
                run_id,
                status: if aborted {
                    "aborted".to_string()
                } else {
                    "completed".to_string()
                },
                error: None,
            });
        }
        Err(AppError::Aborted) => {
            sink.send(AgentStreamEvent::RunFinished {
                session_id,
                run_id,
                status: "aborted".to_string(),
                error: None,
            });
        }
        Err(e) => {
            sink.send(AgentStreamEvent::RunFinished {
                session_id,
                run_id,
                status: "error".to_string(),
                error: Some(e.to_string()),
            });
        }
    }
}

struct TurnLlmSetup {
    paths: PiPaths,
    cwd: PathBuf,
    settings: PiSettings,
    resolved_providers: Vec<crate::config::models::ResolvedProvider>,
    context_build: crate::session::manager::SessionContextBuild,
    api_key: Option<String>,
    model: ResolvedModel,
}

async fn resolve_turn_llm_setup(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    options: &AgentRunOptions,
) -> AppResult<TurnLlmSetup> {
    let paths = PiPaths::resolve_with_dir(options.agent_dir_override.as_deref());
    let cwd = {
        let mgr = session_arc.lock().await;
        PathBuf::from(&mgr.header.cwd)
    };
    let global_settings = load_settings(&paths.global_settings_path())?;
    let proj_settings = {
        let p = paths.project_settings_path(&cwd);
        if p.exists() {
            Some(load_settings(&p)?)
        } else {
            None
        }
    };
    let settings = merge_settings(&global_settings, proj_settings.as_ref());
    let models_cfg = load_models_config(&paths.models_path())?;
    let resolved_providers = build_resolved_providers(&models_cfg);
    let auth_store = AuthStore::load(&paths.auth_path())?;

    let (context_build, mut api_key, model) = {
        let mgr = session_arc.lock().await;
        let built = mgr.build_context(&settings);
        let resolved_model = if !built.active_provider.trim().is_empty()
            && !built.active_model_id.trim().is_empty()
        {
            find_resolved_model(
                &resolved_providers,
                &built.active_provider,
                &built.active_model_id,
            )
        } else {
            None
        }
        .or_else(|| {
            resolved_providers
                .iter()
                .find_map(|p| p.models.first().cloned())
        })
        .ok_or_else(|| {
            if resolved_providers.is_empty() {
                AppError::Config(
                    "尚未配置模型供应商，请前往「设置 → 模型与密钥」添加供应商与模型。".to_string(),
                )
            } else {
                AppError::Config(format!(
                    "Model not found: {}/{}",
                    built.active_provider, built.active_model_id
                ))
            }
        })?;
        let key = options
            .api_key_override
            .as_deref()
            .map(str::trim)
            .filter(|k| !k.is_empty())
            .map(|k| k.to_string())
            .or_else(|| {
                auth_store
                    .resolve_api_key(&resolved_model.provider, &models_cfg)
                    .map(|(k, _)| k)
            });
        (built, key, resolved_model)
    };
    if options.api_key_override.is_none() {
        if let Some(fresh_oauth) =
            refresh_oauth_if_expired(&paths.auth_path(), &model.provider).await
        {
            api_key = Some(fresh_oauth);
        }
    }

    Ok(TurnLlmSetup {
        paths,
        cwd,
        settings,
        resolved_providers,
        context_build,
        api_key,
        model,
    })
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut out: String = text.chars().take(max_chars).collect();
    if text.chars().count() > max_chars {
        out.push('…');
    }
    out
}

fn sanitize_generated_title(raw: &str) -> Option<String> {
    let first_line = raw.lines().map(str::trim).find(|line| !line.is_empty())?;
    let mut cleaned = first_line.to_string();
    for prefix in ["Title:", "title:", "标题：", "标题:"] {
        if let Some(rest) = cleaned.strip_prefix(prefix) {
            cleaned = rest.trim().to_string();
        }
    }
    let trim_chars: &[char] = &[
        '"', '\'', '`', '“', '”', '‘', '’', '「', '」', '《', '》', '*', ' ',
    ];
    cleaned = cleaned.trim_matches(trim_chars).to_string();
    cleaned = cleaned
        .trim_end_matches(['。', '.'])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned.is_empty() {
        return None;
    }
    Some(truncate_chars(&cleaned, 36))
}

fn extract_first_turn_excerpt(
    entries: &[crate::session::schema::SessionLine],
) -> Option<(String, String)> {
    let mut first_user: Option<String> = None;
    let mut last_assistant: Option<String> = None;

    for entry in entries {
        match &entry.payload {
            SessionPayload::Message {
                message: AgentMessage::User { content, .. },
            } if first_user.is_none() => {
                let raw = content
                    .iter()
                    .filter_map(|part| match part {
                        UserContentPart::Text { text } => Some(text.as_str()),
                        UserContentPart::Image { .. } => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let cleaned = raw
                    .split("\n\n<attached_files>\n")
                    .next()
                    .unwrap_or(&raw)
                    .trim();
                if !cleaned.is_empty()
                    && !(cleaned.starts_with("<goal_continue ")
                        && cleaned.ends_with("</goal_continue>"))
                {
                    first_user = Some(truncate_chars(cleaned, 1000));
                }
            }
            SessionPayload::Message {
                message: AgentMessage::Assistant { content, .. },
            } => {
                let text = content
                    .iter()
                    .filter_map(|part| match part {
                        AssistantContentPart::Text { text } if !text.trim().is_empty() => {
                            Some(text.trim())
                        }
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                if !text.is_empty() {
                    last_assistant = Some(truncate_chars(&text, 1200));
                }
            }
            _ => {}
        }
    }

    let user = first_user.unwrap_or_default();
    let assistant = last_assistant.unwrap_or_default();
    if user.is_empty() && assistant.is_empty() {
        return None;
    }
    Some((user, assistant))
}

async fn maybe_auto_title_session(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    session_id: &str,
    options: &AgentRunOptions,
    cancel: &CancellationToken,
    sink: &EventSink,
) {
    let excerpt = {
        let mgr = session_arc.lock().await;
        if mgr.session_name().is_some() {
            return;
        }
        extract_first_turn_excerpt(&mgr.entries)
    };
    let Some((user_snippet, assistant_snippet)) = excerpt else {
        return;
    };
    let Ok(setup) = resolve_turn_llm_setup(session_arc, options).await else {
        return;
    };

    let registry = ProviderRegistry::new();
    let provider = registry.get(setup.model.api);
    let prompt_text = format!(
        "Summarize the conversation below into one short session title (about 4–18 Chinese characters or 3–7 English words, matching the user's language). Keep key technical or module names when helpful.\n\n<user_prompt>\n{user_snippet}\n</user_prompt>\n\n<assistant_reply>\n{assistant_snippet}\n</assistant_reply>"
    );
    let system_prompt = "You generate a concise session title summarizing the first turn of a coding assistant conversation. Output ONLY the plain title text with no quotes, markdown, prefixes, or trailing punctuation.";

    let raw_res = tokio::time::timeout(
        std::time::Duration::from_secs(12),
        complete_text_once(
            provider.as_ref(),
            &setup.model,
            setup.api_key,
            system_prompt,
            prompt_text,
            64,
            cancel.clone(),
        ),
    )
    .await;
    let Ok(Ok(raw_title)) = raw_res else {
        return;
    };
    let Some(title) = sanitize_generated_title(&raw_title) else {
        return;
    };

    let saved = {
        let mut mgr = session_arc.lock().await;
        if mgr.session_name().is_some() {
            return;
        }
        mgr.append_payload(SessionPayload::SessionInfo {
            name: Some(title.clone()),
        })
        .is_ok()
    };
    if saved {
        sink.send(AgentStreamEvent::SessionRenamed {
            session_id: session_id.to_string(),
            name: title,
        });
    }
}

async fn execute_mcp_tool(
    options: &AgentRunOptions,
    tool_name: &str,
    args: serde_json::Value,
    cancel: CancellationToken,
) -> ToolExecutionOutput {
    let Some(manager) = options.mcp_manager.as_ref() else {
        return ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text {
                text: format!("MCP tool `{tool_name}` is unavailable in this run"),
            }],
            is_error: true,
            details: None,
        };
    };
    match manager.execute_tool(tool_name, args, cancel).await {
        Some(Ok(output)) => truncate_mcp_tool_output(output),
        Some(Err(error)) => ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text {
                text: format!("MCP tool `{tool_name}` failed: {error}"),
            }],
            is_error: true,
            details: None,
        },
        None => ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text {
                text: format!("Unknown MCP tool: {tool_name}"),
            }],
            is_error: true,
            details: None,
        },
    }
}

/// Caps each text part of an MCP tool result to the built-in tool limit so a huge
/// server response cannot bloat the session file or overflow the next request.
fn truncate_mcp_tool_output(mut output: ToolExecutionOutput) -> ToolExecutionOutput {
    for part in &mut output.content {
        if let ToolResultContentPart::Text { text } = part {
            if text.len() > MAX_TOOL_BYTES {
                let total = text.chars().count();
                let kept = truncate_utf8_prefix(text, MAX_TOOL_BYTES).to_string();
                *text = format!("{kept}… [truncated, {total} chars total]");
            }
        }
    }
    output
}

#[allow(clippy::too_many_arguments)]
async fn run_loop(
    state: &Arc<AppRuntimeState>,
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    session_id: &str,
    initial_user_msg: AgentMessage,
    handle: &ActiveRunHandle,
    options: &AgentRunOptions,
    channel: &EventSink,
) -> AppResult<bool> {
    {
        let mut mgr = session_arc.lock().await;
        if let Some(source) = options.initial_message_source.clone() {
            let saved = mgr.append_payload(SessionPayload::SubagentMessage {
                message: initial_user_msg.clone(),
                source: source.clone(),
            })?;
            if options.subagent_meta.is_none() {
                channel.send(AgentStreamEvent::SubagentInboxAppended {
                    session_id: session_id.to_string(),
                    entry: Box::new(DisplayEntry::Message {
                        id: saved.id,
                        timestamp: saved.timestamp,
                        label: None,
                        message: initial_user_msg,
                        source: Some(Box::new(source)),
                    }),
                });
            }
        } else {
            mgr.append_payload(SessionPayload::Message {
                message: initial_user_msg,
            })?;
        }
    }

    let registry = ProviderRegistry::new();
    let session_id = {
        let mgr = session_arc.lock().await;
        mgr.header.id.clone()
    };
    type SystemPromptCacheKey = (
        PathBuf,
        Option<String>,
        Option<Vec<String>>,
        Option<String>,
        Option<String>,
    );
    let mut cached_system_key: Option<SystemPromptCacheKey> = None;
    let mut cached_system_prompt = String::new();
    let mut turn_index = 0usize;
    let mut stale_timeline_steps: u32 = 0;
    let report_snapshot_slot: Arc<tokio::sync::RwLock<Option<ReportSnapshot>>> =
        Arc::new(tokio::sync::RwLock::new(None));
    type ReportRoute = (
        Arc<dyn crate::llm::LlmProvider>,
        ResolvedModel,
        Option<String>,
        PiSettings,
        Option<String>,
    );
    let report_route_slot: Arc<tokio::sync::RwLock<Option<ReportRoute>>> =
        Arc::new(tokio::sync::RwLock::new(None));
    let report_cancel = handle.cancel.child_token();
    let report_task = if options.subagent_meta.is_none() {
        let sess_arc = Arc::clone(session_arc);
        let snap_slot = Arc::clone(&report_snapshot_slot);
        let route_slot = Arc::clone(&report_route_slot);
        let sink_clone = channel.clone();
        let cancel_clone = report_cancel.clone();
        Some(tokio::spawn(async move {
            let mut retry_at: HashMap<i32, crate::agent::timeline_reports::ReportRetryEntry> =
                HashMap::new();
            let mut ticker = tokio::time::interval(std::time::Duration::from_secs(60));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Skip immediate first tick; check starts after 60s or on demand
            ticker.tick().await;
            loop {
                tokio::select! {
                    _ = cancel_clone.cancelled() => break,
                    _ = ticker.tick() => {}
                }
                if cancel_clone.is_cancelled() {
                    break;
                }
                let route_opt = route_slot.read().await.clone();
                let Some((prov, mdl, key, cfg, app_loc)) = route_opt else {
                    continue;
                };
                let snap = snap_slot.read().await.clone();
                check_and_emit_due_reports(
                    &sess_arc,
                    &cfg,
                    prov.as_ref(),
                    &mdl,
                    key,
                    snap.as_ref(),
                    &sink_clone,
                    &mut retry_at,
                    app_loc.as_deref(),
                    cancel_clone.clone(),
                )
                .await;
            }
        }))
    } else {
        None
    };

    struct AbortOnDrop(CancellationToken, Option<tokio::task::JoinHandle<()>>);
    impl Drop for AbortOnDrop {
        fn drop(&mut self) {
            self.0.cancel();
            if let Some(h) = self.1.take() {
                h.abort();
            }
        }
    }
    let _report_guard = AbortOnDrop(report_cancel.clone(), report_task);

    loop {
        if handle.cancel.is_cancelled() {
            return Ok(true);
        }

        channel.send(AgentStreamEvent::TurnStarted { turn_index });
        turn_index += 1;

        // 1. Load fresh settings, models, auth, and build context
        let TurnLlmSetup {
            paths,
            cwd,
            settings,
            resolved_providers,
            mut context_build,
            api_key,
            model,
        } = resolve_turn_llm_setup(session_arc, options).await?;

        let provider = registry.get(model.api);

        let effective_tool_selection = options
            .tools_override
            .clone()
            .or_else(|| settings.default_tools.clone());
        let tools_impl = Arc::new(tools_for_selection(effective_tool_selection.as_deref()));
        let allow_special_tools = effective_tool_selection
            .as_ref()
            .is_none_or(|s| !s.is_empty());
        let sub_cfg = settings.subagent.clone().unwrap_or_default();
        let subagent_enabled = sub_cfg.is_enabled();
        let team_default_enabled = subagent_enabled && sub_cfg.is_team_enabled();
        let team_enabled = if !allow_special_tools || !subagent_enabled {
            false
        } else if options.subagent_meta.is_some() {
            state
                .subagents
                .is_team_enabled_for_caller(&session_id, team_default_enabled)
                .await
                .unwrap_or(team_default_enabled)
        } else {
            context_build.team_state.is_enabled()
        };
        let tl_cfg = settings.timeline.clone().unwrap_or_default();
        let timeline_enabled = options.include_timeline_tools && tl_cfg.is_enabled();
        let app_locale = load_ui_prefs(&paths.ui_prefs_path()).ok().map(|p| p.locale);
        let include_goal_tools = options.include_goal_tools && allow_special_tools;
        let include_subagent_tools = subagent_enabled && allow_special_tools;
        let mut turn_tools = tool_definitions_for_run(
            effective_tool_selection.as_deref(),
            include_goal_tools,
            include_subagent_tools,
            sub_cfg.allows_model_selection(),
        );
        if allow_special_tools {
            if let Some(mcp_manager) = options.mcp_manager.as_ref() {
                turn_tools.extend(mcp_manager.tool_definitions().await);
            }
            // Keep `exit_plan_mode` statically registered on root runs so toggling Plan Mode
            // never invalidates the leading `tools` KV cache prefix.
            if options.subagent_meta.is_none() {
                turn_tools.push(exit_plan_mode_tool_definition());
                if timeline_enabled {
                    turn_tools.extend(timeline_tool_definitions(
                        tl_cfg.effective_task_prompt(),
                        DEFAULT_MAX_TASKS,
                    ));
                }
            }
            if team_enabled {
                turn_tools.extend(team_tool_definitions());
            }
        }

        // Keep base system prompt bytes stable across turns unless cwd, shell override, tool selection, or CLI prompt overrides changed
        let sys_key: SystemPromptCacheKey = (
            cwd.clone(),
            settings.shell_path.clone(),
            effective_tool_selection.clone(),
            options.custom_system_prompt.clone(),
            options.append_system_prompt.clone(),
        );
        if cached_system_key.as_ref() != Some(&sys_key) {
            cached_system_prompt = build_system_prompt_with_options(
                &cwd,
                SystemPromptOptions {
                    shell_override: settings.shell_path.as_deref(),
                    selected_tools: effective_tool_selection.as_deref(),
                    custom_system_prompt: options.custom_system_prompt.as_deref(),
                    append_system_prompt: options.append_system_prompt.as_deref(),
                },
            );
            cached_system_key = Some(sys_key);
        }
        let system_prompt = &cached_system_prompt;
        let current_depth = options
            .subagent_meta
            .as_ref()
            .map_or(0, |m| m.delegation_depth);
        let max_depth = sub_cfg.effective_max_depth();
        let (self_name, parent_name) = match &options.subagent_meta {
            Some(meta) => (meta.self_name.as_str(), Some(meta.parent_name.as_str())),
            None => (ROOT_AGENT_NAME, None),
        };
        let mut system_prompt = apply_subagent_turn_guidance(
            system_prompt,
            &SubagentTurnGuidance {
                delegation_enabled: include_subagent_tools,
                delegation_tools: if include_subagent_tools {
                    &["subagent", "subagent_fork"]
                } else {
                    &[]
                },
                concurrency_limit: sub_cfg.effective_max_active(),
                is_child: options.subagent_meta.is_some(),
                self_name,
                parent_name,
                can_send: include_subagent_tools,
                can_list: include_subagent_tools,
                current_depth,
                max_depth,
            },
        );
        if timeline_enabled && allow_special_tools {
            if options.subagent_meta.is_some() {
                system_prompt.push_str("\n\n");
                system_prompt.push_str(TIMELINE_WORKER_INSTRUCTIONS);
            } else {
                system_prompt.push_str("\n\n");
                system_prompt.push_str(TIMELINE_PLANNING_INSTRUCTIONS);
                let lang = resolve_report_language(&tl_cfg, app_locale.as_deref());
                if let Some(lang_inst) = timeline_task_language_instruction(lang) {
                    system_prompt.push_str("\n\n");
                    system_prompt.push_str(&lang_inst);
                }
            }
        }
        if team_enabled {
            system_prompt.push_str("\n\n");
            system_prompt.push_str(TEAM_POLICY_INSTRUCTIONS);
        }

        // 2. Check Auto-Compaction before LLM call
        let comp_cfg = settings.compaction.clone().unwrap_or_default();
        if comp_cfg.enabled.unwrap_or(true) {
            let reserve = comp_cfg.reserve_tokens.unwrap_or(16_384);
            let keep_recent = comp_cfg.keep_recent_tokens.unwrap_or(20_000);
            let est = context_build.estimated_tokens;
            if model.context_window > reserve && est > model.context_window - reserve {
                channel.send(AgentStreamEvent::CompactionStart {
                    reason: "auto".to_string(),
                });
                let job_res = {
                    let mgr = session_arc.lock().await;
                    prepare_compaction_job(&mgr, keep_recent)
                };
                let mut completed_ev = None;
                if let Ok(job) = job_res {
                    match execute_compaction_job(
                        job,
                        provider.as_ref(),
                        &model,
                        api_key.clone(),
                        None,
                        handle.cancel.clone(),
                    )
                    .await
                    {
                        Ok(computed) => {
                            let mut mgr = session_arc.lock().await;
                            if let Ok(out) = commit_compaction_summary(&mut mgr, computed) {
                                context_build = mgr.build_context(&settings);
                                completed_ev = Some(AgentStreamEvent::CompactionEnd {
                                    entry_id: out.entry_id,
                                    summary: out.summary,
                                    tokens_before: out.tokens_before,
                                    first_kept_entry_id: out.first_kept_entry_id,
                                });
                            }
                        }
                        Err(AppError::Aborted) => {
                            channel.send(AgentStreamEvent::CompactionEnd {
                                entry_id: String::new(),
                                summary: String::new(),
                                tokens_before: 0,
                                first_kept_entry_id: String::new(),
                            });
                            return Ok(true);
                        }
                        Err(_) => {}
                    }
                }
                channel.send(
                    completed_ev.unwrap_or_else(|| AgentStreamEvent::CompactionEnd {
                        entry_id: String::new(),
                        summary: String::new(),
                        tokens_before: 0,
                        first_kept_entry_id: String::new(),
                    }),
                );
            }
        }

        // 3. Call LLM with retry & overflow recovery loop
        let retry_policy = resolve_provider_retry(
            &resolved_providers,
            &model.provider,
            settings.retry.as_ref(),
        );
        let max_attempts = if retry_policy.enabled {
            retry_policy.max_retries + 1
        } else {
            1
        };

        let pending_entry_id = crate::session::manager::short_id();
        let mut attempt = 0u32;
        let mut overflow_recovered = false;

        let assistant_msg = loop {
            attempt += 1;
            if handle.cancel.is_cancelled() {
                return Ok(true);
            }

            let mut req_messages = context_build.llm_messages.clone();
            let include_plan_snapshot =
                matches!(req_messages.last(), Some(AgentMessage::User { .. }));
            let timeline_reminder = if options.subagent_meta.is_none() && timeline_enabled {
                build_timeline_turn_reminder(
                    &context_build.timeline_state.view,
                    stale_timeline_steps,
                    tl_cfg.effective_reminder_iterations(),
                    include_plan_snapshot,
                )
            } else {
                None
            };
            if let Some(reminder) = build_transient_mode_reminder_with_timeline(
                context_build.plan_mode,
                context_build.goal_state.as_ref(),
                timeline_reminder.as_deref(),
            ) {
                append_transient_user_reminder(&mut req_messages, reminder);
            }

            if options.subagent_meta.is_none() && timeline_enabled {
                stale_timeline_steps = stale_timeline_steps.saturating_add(1);
                if tl_cfg.is_reports_enabled() {
                    *report_route_slot.write().await = Some((
                        Arc::clone(&provider),
                        model.clone(),
                        api_key.clone(),
                        settings.clone(),
                        app_locale.clone(),
                    ));
                    *report_snapshot_slot.write().await = Some(ReportSnapshot {
                        messages: req_messages.clone(),
                        system_prompt: system_prompt.clone(),
                        tools: turn_tools.clone(),
                        thinking_level: context_build.thinking_level,
                        thinking_budgets: settings.thinking_budgets.clone().unwrap_or_default(),
                        tool_count: context_build.timeline_state.tool_count,
                        seq: context_build.timeline_state.tool_count,
                        time: chrono::Utc::now().timestamp_millis(),
                    });
                }
            }

            let req = LlmRequest {
                model: model.clone(),
                api_key: api_key.clone(),
                system_prompt: system_prompt.clone(),
                messages: req_messages,
                tools: turn_tools.clone(),
                thinking_level: context_build.thinking_level,
                thinking_budgets: settings.thinking_budgets.clone().unwrap_or_default(),
                max_tokens_override: None,
                extra_headers: HashMap::new(),
                session_id: Some(session_id.clone()),
            };

            let (tx, mut rx) = mpsc::unbounded_channel();
            let prov_clone = Arc::clone(&provider);
            let cancel_clone = handle.cancel.clone();
            let stream_task =
                tokio::spawn(async move { prov_clone.stream(req, tx, cancel_clone).await });

            channel.send(AgentStreamEvent::MessageStart {
                entry_id: pending_entry_id.clone(),
                role: "assistant".to_string(),
            });

            let raw_outcome = collect_stream_events(&mut rx, &model, channel, &handle.cancel).await;
            // A JoinError means the provider task panicked or was aborted mid-stream; the partial
            // assistant message already streamed to the UI must still be persisted below.
            let (task_res, stream_task_failed) = match stream_task.await {
                Ok(res) => (res, false),
                Err(join_err) => (Err(AppError::Llm(join_err.to_string())), true),
            };

            let outcome = match raw_outcome {
                StreamCollectOutcome::Success(msg) => match task_res {
                    Ok(()) => StreamCollectOutcome::Success(msg),
                    Err(AppError::Aborted) => StreamCollectOutcome::Aborted(msg),
                    Err(AppError::Http(http_err)) if !handle.cancel.is_cancelled() => {
                        // No Error event was collected, so only a non-empty message proves
                        // that content already reached the UI.
                        let emitted_output = match &msg {
                            crate::llm::AgentMessage::Assistant { content, .. } => {
                                !content.is_empty()
                            }
                            _ => false,
                        };
                        StreamCollectOutcome::Error {
                            message: format!("HTTP request error: {http_err}"),
                            retryable: true,
                            retry_after_ms: None,
                            emitted_output,
                        }
                    }
                    Err(other) => {
                        // Mirror the Aborted branch: persist what the UI already rendered
                        // before surfacing the provider failure. Nothing rendered → nothing to save.
                        let has_partial = match &msg {
                            crate::llm::AgentMessage::Assistant { content, .. } => {
                                !content.is_empty()
                            }
                            _ => false,
                        };
                        if stream_task_failed && has_partial {
                            let mut mgr = session_arc.lock().await;
                            let (api, provider, model_id) = match &msg {
                                crate::llm::AgentMessage::Assistant {
                                    api,
                                    provider,
                                    model,
                                    ..
                                } => (*api, provider.clone(), model.clone()),
                                _ => (
                                    crate::config::models::ApiProtocol::OpenaiCompletions,
                                    String::new(),
                                    String::new(),
                                ),
                            };
                            let saved =
                                mgr.append_payload(SessionPayload::Message { message: msg })?;
                            channel.send(AgentStreamEvent::MessageEnd {
                                entry_id: saved.id,
                                usage: None,
                                stop_reason: StopReason::Aborted,
                                api,
                                provider,
                                model_id,
                            });
                        }
                        return Err(other);
                    }
                },
                StreamCollectOutcome::Aborted(msg) => StreamCollectOutcome::Aborted(msg),
                StreamCollectOutcome::Error {
                    message,
                    retryable,
                    retry_after_ms,
                    emitted_output,
                } => {
                    if matches!(task_res, Err(AppError::Aborted)) || handle.cancel.is_cancelled() {
                        return Ok(true);
                    }
                    StreamCollectOutcome::Error {
                        message,
                        retryable,
                        retry_after_ms,
                        emitted_output,
                    }
                }
            };

            match outcome {
                StreamCollectOutcome::Success(msg) => {
                    break msg;
                }
                StreamCollectOutcome::Aborted(partial_msg) => {
                    let mut mgr = session_arc.lock().await;
                    let (api, provider, model_id) = match &partial_msg {
                        crate::llm::AgentMessage::Assistant {
                            api,
                            provider,
                            model,
                            ..
                        } => (*api, provider.clone(), model.clone()),
                        _ => (
                            crate::config::models::ApiProtocol::OpenaiCompletions,
                            String::new(),
                            String::new(),
                        ),
                    };
                    let saved = mgr.append_payload(SessionPayload::Message {
                        message: partial_msg,
                    })?;
                    channel.send(AgentStreamEvent::MessageEnd {
                        entry_id: saved.id,
                        usage: None,
                        stop_reason: StopReason::Aborted,
                        api,
                        provider,
                        model_id,
                    });
                    return Ok(true);
                }
                StreamCollectOutcome::Error {
                    message,
                    retryable,
                    retry_after_ms,
                    emitted_output,
                } => {
                    if !overflow_recovered
                        && is_context_overflow_error(&message)
                        && comp_cfg.enabled.unwrap_or(true)
                    {
                        overflow_recovered = true;
                        let keep_recent = comp_cfg.keep_recent_tokens.unwrap_or(20_000);
                        let emergency_keep = keep_recent.min((model.context_window / 4).max(2048));
                        channel.send(AgentStreamEvent::CompactionStart {
                            reason: "auto".to_string(),
                        });
                        let job_res = {
                            let mgr = session_arc.lock().await;
                            prepare_compaction_job(&mgr, emergency_keep)
                        };
                        let mut compacted_ok = false;
                        let mut completed_ev = None;
                        if let Ok(job) = job_res {
                            match execute_compaction_job(
                                job,
                                provider.as_ref(),
                                &model,
                                api_key.clone(),
                                Some("Emergency compaction after context window overflow error."),
                                handle.cancel.clone(),
                            )
                            .await
                            {
                                Ok(computed) => {
                                    let mut mgr = session_arc.lock().await;
                                    if let Ok(out) = commit_compaction_summary(&mut mgr, computed) {
                                        context_build = mgr.build_context(&settings);
                                        compacted_ok = true;
                                        completed_ev = Some(AgentStreamEvent::CompactionEnd {
                                            entry_id: out.entry_id,
                                            summary: out.summary,
                                            tokens_before: out.tokens_before,
                                            first_kept_entry_id: out.first_kept_entry_id,
                                        });
                                    }
                                }
                                Err(AppError::Aborted) => {
                                    channel.send(AgentStreamEvent::CompactionEnd {
                                        entry_id: String::new(),
                                        summary: String::new(),
                                        tokens_before: 0,
                                        first_kept_entry_id: String::new(),
                                    });
                                    return Ok(true);
                                }
                                Err(_) => {}
                            }
                        }
                        channel.send(completed_ev.unwrap_or_else(|| {
                            AgentStreamEvent::CompactionEnd {
                                entry_id: String::new(),
                                summary: String::new(),
                                tokens_before: 0,
                                first_kept_entry_id: String::new(),
                            }
                        }));
                        if compacted_ok {
                            attempt = 0;
                            continue;
                        }
                    }
                    if retryable && !emitted_output && attempt < max_attempts {
                        let base = retry_policy.base_delay_ms;
                        let max_d = retry_policy.max_delay_ms;
                        let exp = 2u64.saturating_pow((attempt - 1).min(10));
                        // Mix the attempt number in so consecutive retries do not share a slot.
                        let jitter = (chrono::Utc::now().timestamp_millis() as u64)
                            .wrapping_mul(attempt.max(1) as u64)
                            % 250;
                        let delay_ms = retry_after_ms
                            .unwrap_or_else(|| base.saturating_mul(exp))
                            .saturating_add(jitter)
                            .min(max_d);
                        channel.send(AgentStreamEvent::Retrying {
                            attempt,
                            max_attempts,
                            delay_ms,
                            reason: message,
                        });
                        tokio::select! {
                            _ = handle.cancel.cancelled() => return Ok(true),
                            _ = tokio::time::sleep(std::time::Duration::from_millis(delay_ms)) => {}
                        }
                        continue;
                    }
                    return Err(AppError::Llm(message));
                }
            }
        };

        let (tool_calls, usage_opt, stop_reason) = match &assistant_msg {
            AgentMessage::Assistant {
                content,
                usage,
                stop_reason,
                ..
            } => {
                let tcs: Vec<(String, String, serde_json::Value)> = content
                    .iter()
                    .filter_map(|p| match p {
                        AssistantContentPart::ToolCall {
                            id,
                            name,
                            arguments,
                        } => Some((id.clone(), name.clone(), arguments.clone())),
                        _ => None,
                    })
                    .collect();
                (
                    tcs,
                    usage.clone(),
                    stop_reason.clone().unwrap_or(StopReason::Stop),
                )
            }
            _ => (Vec::new(), None, StopReason::Stop),
        };

        let (assistant_api, assistant_provider, assistant_model_id) = match &assistant_msg {
            crate::llm::AgentMessage::Assistant {
                api,
                provider,
                model,
                ..
            } => (*api, provider.clone(), model.clone()),
            _ => (
                crate::config::models::ApiProtocol::OpenaiCompletions,
                String::new(),
                String::new(),
            ),
        };
        let saved_assistant = {
            let mut mgr = session_arc.lock().await;
            mgr.append_payload(SessionPayload::Message {
                message: assistant_msg,
            })?
        };
        channel.send(AgentStreamEvent::MessageEnd {
            entry_id: saved_assistant.id,
            usage: usage_opt,
            stop_reason: stop_reason.clone(),
            api: assistant_api,
            provider: assistant_provider,
            model_id: assistant_model_id,
        });

        // 4. Execute tool calls if any
        if tool_calls.is_empty() {
            // Drain any queued steering messages first so mid-run user redirections are never lost
            // when a turn ends with text only.
            let steering_msgs = drain_steering_messages(handle, channel);
            if !steering_msgs.is_empty() {
                let mut mgr = session_arc.lock().await;
                for u_msg in steering_msgs {
                    append_user_message_and_emit(&mut mgr, channel, u_msg)?;
                }
                continue;
            }

            let is_root = options.subagent_meta.is_none();
            if drain_subagent_inbox(session_arc, &session_id, handle, channel, is_root).await? > 0 {
                continue;
            }

            if stop_reason == StopReason::Aborted || handle.cancel.is_cancelled() {
                return Ok(true);
            }

            // Wait for active descendant subagents to send a message or settle before finishing.
            let mut woke_with_input = false;
            while state.subagents.has_active_children(&session_id) {
                if handle.cancel.is_cancelled() {
                    return Ok(true);
                }
                let notified = handle.inbox_notify.notified();
                tokio::pin!(notified);
                if handle.has_pending_subagent_or_steer()
                    || !state.subagents.has_active_children(&session_id)
                {
                    if drain_subagent_inbox(session_arc, &session_id, handle, channel, is_root)
                        .await?
                        > 0
                    {
                        woke_with_input = true;
                        break;
                    }
                    let steer = drain_steering_messages(handle, channel);
                    if !steer.is_empty() {
                        let mut mgr = session_arc.lock().await;
                        for u_msg in steer {
                            append_user_message_and_emit(&mut mgr, channel, u_msg)?;
                        }
                        woke_with_input = true;
                        break;
                    }
                    if let Some(follow) = pop_follow_up_message(handle, channel) {
                        let mut mgr = session_arc.lock().await;
                        append_user_message_and_emit(&mut mgr, channel, follow)?;
                        woke_with_input = true;
                        break;
                    }
                    if !state.subagents.has_active_children(&session_id) {
                        break;
                    }
                }
                tokio::select! {
                    _ = handle.cancel.cancelled() => {
                        return Ok(true);
                    }
                    _ = &mut notified => {
                        if drain_subagent_inbox(session_arc, &session_id, handle, channel, is_root)
                            .await?
                            > 0
                        {
                            woke_with_input = true;
                            break;
                        }
                        let steer = drain_steering_messages(handle, channel);
                        if !steer.is_empty() {
                            let mut mgr = session_arc.lock().await;
                            for u_msg in steer {
                                append_user_message_and_emit(&mut mgr, channel, u_msg)?;
                            }
                            woke_with_input = true;
                            break;
                        }
                        if let Some(follow) = pop_follow_up_message(handle, channel) {
                            let mut mgr = session_arc.lock().await;
                            append_user_message_and_emit(&mut mgr, channel, follow)?;
                            woke_with_input = true;
                            break;
                        }
                    }
                }
            }
            if woke_with_input {
                continue;
            }
            if drain_subagent_inbox(session_arc, &session_id, handle, channel, is_root).await? > 0 {
                continue;
            }

            // Check Follow-up queue
            let next_follow = pop_follow_up_message(handle, channel);
            if let Some(user_msg) = next_follow {
                let mut mgr = session_arc.lock().await;
                append_user_message_and_emit(&mut mgr, channel, user_msg)?;
                continue;
            }

            // DeepSeek Harness Goal Mode automatic round continuation
            if options.include_goal_tools
                && stop_reason != StopReason::Aborted
                && !context_build.plan_mode
            {
                let mut mgr = session_arc.lock().await;
                let fresh_goal = mgr.build_context(&settings).goal_state;
                if let Some(goal) = fresh_goal.filter(|g| g.phase == GoalPhase::Active) {
                    let (next_goal, can_continue) = advance_continuation_round(&goal);
                    mgr.append_payload(SessionPayload::GoalUpdate {
                        goal: Some(next_goal.clone()),
                    })?;
                    channel.send(AgentStreamEvent::GoalUpdated {
                        goal: Some(next_goal.clone()),
                    });
                    if can_continue {
                        let nudge = format!(
                            "<goal_continue round=\"{}\" max=\"{}\" goalId=\"{}\" revision=\"{}\">\n\
                            Goal \"{}\" is still active. Continue making autonomous progress and verify your work, \
                            or call `update_goal` with action=\"complete\" when genuinely finished, \
                            or action=\"blocked\" if you need user input.\n</goal_continue>",
                            next_goal.rounds_used,
                            next_goal.max_goal_rounds,
                            next_goal.goal_id,
                            next_goal.revision,
                            next_goal.objective
                        );
                        append_user_message_and_emit(
                            &mut mgr,
                            channel,
                            AgentMessage::User {
                                content: vec![UserContentPart::Text { text: nudge }],
                                timestamp: chrono::Utc::now().timestamp_millis(),
                            },
                        )?;
                        continue;
                    }
                }
            }
            return Ok(false);
        }

        // Permission mode is turn-wide; compute it once for both the parallel and serial
        // tool-execution paths below.
        let perm_mode = options
            .permission_mode_override
            .as_deref()
            .or(settings.permission_mode.as_deref())
            .unwrap_or("full")
            .trim()
            .to_ascii_lowercase();
        let allow_outside_workspace = perm_mode == "full";

        let mut steered = false;
        let mut tc_idx = 0usize;
        while tc_idx < tool_calls.len() {
            if handle.cancel.is_cancelled() {
                persist_aborted_tool_results(session_arc, channel, &tool_calls[tc_idx..]).await;
                return Ok(true);
            }

            let batch_len = if is_parallel_readonly_tool(&tool_calls[tc_idx].1) {
                tool_calls[tc_idx..]
                    .iter()
                    .take_while(|(_, name, _)| is_parallel_readonly_tool(name))
                    .count()
            } else {
                1
            };

            if batch_len > 1 {
                let mut tasks = Vec::with_capacity(batch_len);
                for (tc_id, tc_name, tc_args) in &tool_calls[tc_idx..tc_idx + batch_len] {
                    channel.send(AgentStreamEvent::ToolExecStart {
                        tool_call_id: tc_id.clone(),
                        tool_name: tc_name.clone(),
                    });
                    let started = Instant::now();
                    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(String, String)>();
                    let chan_clone = channel.clone();
                    let tc_id_clone = tc_id.clone();
                    let fwd_handle = tokio::spawn(async move {
                        while let Some((stream, chunk)) = out_rx.recv().await {
                            chan_clone.send(AgentStreamEvent::ToolExecOutputDelta {
                                tool_call_id: tc_id_clone.clone(),
                                stream,
                                chunk,
                            });
                        }
                    });
                    let ctx = ToolContext {
                        cwd: cwd.clone(),
                        supports_image: model.supports_image,
                        shell_path_override: settings.shell_path.clone(),
                        output_tx: Some(out_tx),
                        allow_outside_workspace,
                    };
                    let tc_id = tc_id.clone();
                    let tc_name = tc_name.clone();
                    let tc_args = tc_args.clone();
                    let tools_ref = Arc::clone(&tools_impl);
                    let cancel_tok = handle.cancel.clone();
                    tasks.push(tokio::spawn(async move {
                        let exec_res = run_builtin_tool_from_list(
                            &tools_ref, &tc_name, tc_args, &ctx, cancel_tok,
                        )
                        .await;
                        drop(ctx);
                        let _ = fwd_handle.await;
                        (
                            tc_id,
                            tc_name,
                            started.elapsed().as_millis() as u64,
                            exec_res,
                        )
                    }));
                }

                let results = futures::future::join_all(tasks).await;
                for (offset, join_res) in results.into_iter().enumerate() {
                    let (tc_id, tc_name, duration_ms, exec_res) = match join_res {
                        Ok(tuple) => tuple,
                        Err(e) => {
                            let (orig_id, orig_name, _) = &tool_calls[tc_idx + offset];
                            (
                                orig_id.clone(),
                                orig_name.clone(),
                                0,
                                Err(AppError::Tool(format!("Tool task panicked: {e}"))),
                            )
                        }
                    };
                    if let Err(AppError::Aborted) = &exec_res {
                        persist_aborted_tool_results(
                            session_arc,
                            channel,
                            &tool_calls[tc_idx + offset..],
                        )
                        .await;
                        return Ok(true);
                    }
                    let tool_out = match exec_res {
                        Ok(o) => o,
                        Err(e) => error_tool_output(format!("Tool execution failed: {e}")),
                    };
                    persist_and_emit_tool_result(
                        session_arc,
                        channel,
                        &tc_id,
                        &tc_name,
                        duration_ms,
                        tool_out,
                    )
                    .await?;
                }

                tc_idx += batch_len;
                if check_and_apply_steering(session_arc, handle, channel, &tool_calls[tc_idx..])
                    .await?
                {
                    steered = true;
                    break;
                }
                continue;
            }

            let (tc_id, tc_name, tc_args) = &tool_calls[tc_idx];
            channel.send(AgentStreamEvent::ToolExecStart {
                tool_call_id: tc_id.clone(),
                tool_name: tc_name.clone(),
            });

            let started = Instant::now();
            let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(String, String)>();
            let chan_clone = channel.clone();
            let tc_id_clone = tc_id.clone();
            let fwd_handle = tokio::spawn(async move {
                while let Some((stream, chunk)) = out_rx.recv().await {
                    chan_clone.send(AgentStreamEvent::ToolExecOutputDelta {
                        tool_call_id: tc_id_clone.clone(),
                        stream,
                        chunk,
                    });
                }
            });

            let ctx = ToolContext {
                cwd: cwd.clone(),
                supports_image: model.supports_image,
                shell_path_override: settings.shell_path.clone(),
                output_tx: Some(out_tx),
                allow_outside_workspace,
            };

            let is_mcp_tool = tc_name.starts_with("mcp__");
            // MCP annotations are untrusted hints from the server; treat every MCP
            // tool as mutating for local permission policy.
            let is_mutating_tool =
                matches!(tc_name.as_str(), "write" | "edit" | "bash") || is_mcp_tool;

            let malformed_json_err = tc_args
                .get("__pragent_json_error")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());

            let exec_res = if let Some(parse_err) = malformed_json_err {
                Ok(error_tool_output(format!(
                    "Malformed JSON arguments for tool `{tc_name}`: {parse_err}. Re-emit valid JSON matching the tool parameters schema."
                )))
            } else if is_mutating_tool
                && matches!(perm_mode.as_str(), "readonly" | "read_only" | "read-only")
            {
                Ok(error_tool_output(format!(
                    "Blocked by Read-Only permission policy: `{tc_name}` is disabled in Read-Only mode."
                )))
            } else if is_mutating_tool && perm_mode == "confirm" {
                match check_tool_approval(
                    tc_id,
                    tc_name,
                    tc_args,
                    handle,
                    channel,
                    options.non_interactive,
                )
                .await
                {
                    Ok(None) => {
                        if is_mcp_tool {
                            Ok(execute_mcp_tool(
                                options,
                                tc_name,
                                tc_args.clone(),
                                handle.cancel.clone(),
                            )
                            .await)
                        } else {
                            run_builtin_tool_from_list(
                                &tools_impl,
                                tc_name,
                                tc_args.clone(),
                                &ctx,
                                handle.cancel.clone(),
                            )
                            .await
                        }
                    }
                    Ok(Some(denied_out)) => Ok(denied_out),
                    Err(e) => Err(e),
                }
            } else if is_mcp_tool {
                Ok(
                    execute_mcp_tool(options, tc_name, tc_args.clone(), handle.cancel.clone())
                        .await,
                )
            } else if tc_name == "exit_plan_mode" {
                if !context_build.plan_mode {
                    Ok(error_tool_output(
                        "Plan Mode is not active. Do not call `exit_plan_mode` when Plan Mode is inactive."
                            .to_string(),
                    ))
                } else {
                    handle_exit_plan_mode_tool(
                        tc_args,
                        session_arc,
                        handle,
                        channel,
                        options.non_interactive,
                    )
                    .await
                }
            } else if matches!(tc_name.as_str(), "get_goal" | "create_goal" | "update_goal") {
                handle_goal_tool(tc_name, tc_args, session_arc, &settings, channel).await
            } else if is_timeline_tool_name(tc_name) {
                if options.subagent_meta.is_some() {
                    Ok(error_tool_output(
                        "The delegating agent owns the shared task tree. Report assigned IDs, progress, blockers, and results to your parent instead.".to_string(),
                    ))
                } else if !timeline_enabled {
                    Ok(error_tool_output(
                        "Timeline tools are disabled in settings.".to_string(),
                    ))
                } else {
                    let res = handle_timeline_tool(
                        tc_name,
                        tc_id,
                        tc_args,
                        session_arc,
                        &settings,
                        channel,
                    )
                    .await;
                    if let Ok(ref out) = res {
                        if matches!(
                            tc_name.as_str(),
                            "timeline_task_create" | "timeline_task_update"
                        ) && !out.is_error
                        {
                            stale_timeline_steps = 0;
                        }
                    }
                    res
                }
            } else if is_team_tool_name(tc_name) {
                if !team_enabled {
                    Ok(error_tool_output(
                        "Agent Team tools are disabled in this session or settings.".to_string(),
                    ))
                } else {
                    handle_team_tool(
                        TeamToolExecCtx {
                            state,
                            caller_session_id: &session_id,
                            settings: &settings,
                            channel,
                        },
                        tc_name,
                        tc_args,
                    )
                    .await
                }
            } else if is_subagent_tool_name(tc_name) {
                if !include_subagent_tools {
                    Ok(error_tool_output(format!(
                        "Tool `{tc_name}` is disabled by settings or tool selection"
                    )))
                } else {
                    Ok(
                        execute_subagent_tool(
                            state,
                            &session_id,
                            options,
                            handle,
                            tc_name,
                            tc_args,
                        )
                        .await,
                    )
                }
            } else {
                run_builtin_tool_from_list(
                    &tools_impl,
                    tc_name,
                    tc_args.clone(),
                    &ctx,
                    handle.cancel.clone(),
                )
                .await
            };

            drop(ctx);
            let _ = fwd_handle.await;

            let duration_ms = started.elapsed().as_millis() as u64;
            let tool_out = match exec_res {
                Ok(o) => o,
                Err(AppError::Aborted) => {
                    persist_aborted_tool_results(session_arc, channel, &tool_calls[tc_idx..]).await;
                    return Ok(true);
                }
                Err(e) => error_tool_output(format!("Tool execution failed: {e}")),
            };

            persist_and_emit_tool_result(
                session_arc,
                channel,
                tc_id,
                tc_name,
                duration_ms,
                tool_out,
            )
            .await?;

            tc_idx += 1;
            if check_and_apply_steering(session_arc, handle, channel, &tool_calls[tc_idx..]).await?
            {
                steered = true;
                break;
            }
        }

        if steered {
            continue;
        }
        if drain_subagent_inbox(
            session_arc,
            &session_id,
            handle,
            channel,
            options.subagent_meta.is_none(),
        )
        .await?
            > 0
        {
            continue;
        }
    }
}

#[derive(Debug)]
enum StreamCollectOutcome {
    Success(AgentMessage),
    Aborted(AgentMessage),
    Error {
        message: String,
        retryable: bool,
        retry_after_ms: Option<u64>,
        /// True once any TextDelta/ThinkingDelta/ToolCallStart/ToolCallArgsDelta reached the
        /// channel. A retry would re-emit that content and the UI would append it to the
        /// already-rendered partial entry, so such errors must surface instead of retrying.
        emitted_output: bool,
    },
}

async fn check_tool_approval(
    tool_call_id: &str,
    tool_name: &str,
    arguments: &serde_json::Value,
    handle: &ActiveRunHandle,
    channel: &EventSink,
    non_interactive: bool,
) -> AppResult<Option<ToolExecutionOutput>> {
    {
        let approved_set = handle
            .session_approved_tools
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if approved_set.contains(tool_name) {
            return Ok(None);
        }
    }
    if non_interactive {
        return Ok(Some(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text {
                text: format!(
                    "Tool `{tool_name}` requires interactive approval under `confirm` permission mode."
                ),
            }],
            is_error: true,
            details: None,
        }));
    }

    let approval_id = uuid::Uuid::new_v4().to_string()[..8].to_string();
    let (tx, rx) = tokio::sync::oneshot::channel::<ToolApprovalDecision>();
    {
        let mut guard = handle
            .pending_tool_approval
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(PendingToolApproval {
            approval_id: approval_id.clone(),
            responder: tx,
        });
    }

    channel.send(AgentStreamEvent::ToolApprovalRequested {
        approval_id: approval_id.clone(),
        tool_call_id: tool_call_id.to_string(),
        tool_name: tool_name.to_string(),
        arguments: arguments.clone(),
    });

    let decision = tokio::select! {
        _ = handle.cancel.cancelled() => {
            *handle.pending_tool_approval.lock().unwrap_or_else(|e| e.into_inner()) = None;
            return Err(AppError::Aborted);
        }
        res = rx => {
            *handle.pending_tool_approval.lock().unwrap_or_else(|e| e.into_inner()) = None;
            res.unwrap_or(ToolApprovalDecision {
                approved: false,
                allow_for_session: false,
                feedback: Some("Tool approval closed without confirmation.".to_string()),
            })
        }
    };

    channel.send(AgentStreamEvent::ToolApprovalResolved {
        approval_id,
        approved: decision.approved,
    });

    if decision.approved {
        if decision.allow_for_session {
            handle
                .session_approved_tools
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(tool_name.to_string());
        }
        return Ok(None);
    }

    let msg = decision
        .feedback
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|f| format!("User denied `{tool_name}` execution. Feedback: {f}"))
        .unwrap_or_else(|| format!("User denied `{tool_name}` execution."));
    Ok(Some(ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text { text: msg }],
        is_error: true,
        details: None,
    }))
}

async fn persist_aborted_tool_results(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    channel: &EventSink,
    cancelled_calls: &[(String, String, serde_json::Value)],
) {
    let msg = "Tool execution aborted by user.";
    let mut mgr = session_arc.lock().await;
    for (tc_id, tc_name, _) in cancelled_calls {
        let details = Some(serde_json::json!({ "durationMs": 0, "aborted": true }));
        let content = vec![ToolResultContentPart::Text {
            text: msg.to_string(),
        }];
        channel.send(AgentStreamEvent::ToolExecEnd {
            tool_call_id: tc_id.clone(),
            tool_name: tc_name.clone(),
            is_error: true,
            duration_ms: 0,
            result: ToolExecResultPayload {
                content: content.clone(),
                details: details.clone(),
            },
        });
        if let Err(e) = mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::ToolResult {
                tool_call_id: tc_id.clone(),
                tool_name: tc_name.clone(),
                content,
                is_error: true,
                details,
                timestamp: chrono::Utc::now().timestamp_millis(),
            },
        }) {
            tracing::warn!("Failed to persist aborted tool result for `{tc_name}`: {e}");
        }
    }
}

fn append_transient_user_reminder(messages: &mut Vec<AgentMessage>, reminder: String) {
    if let Some(AgentMessage::User { content, .. }) = messages.last_mut() {
        content.push(UserContentPart::Text { text: reminder });
    } else {
        messages.push(AgentMessage::User {
            content: vec![UserContentPart::Text { text: reminder }],
            timestamp: 0,
        });
    }
}

fn is_parallel_readonly_tool(name: &str) -> bool {
    matches!(name, "read" | "grep" | "find" | "ls")
}

fn error_tool_output(text: String) -> ToolExecutionOutput {
    ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text { text }],
        is_error: true,
        details: None,
    }
}

async fn run_builtin_tool_from_list(
    tools_impl: &[Box<dyn crate::tools::AgentTool>],
    tc_name: &str,
    tc_args: serde_json::Value,
    ctx: &ToolContext,
    cancel: CancellationToken,
) -> AppResult<ToolExecutionOutput> {
    if let Some(parse_err) = tc_args.get("__pragent_json_error").and_then(|v| v.as_str()) {
        return Ok(error_tool_output(format!(
            "Malformed JSON arguments for tool `{tc_name}`: {parse_err}. Re-emit valid JSON matching the tool parameters schema."
        )));
    }
    if let Some(tool) = tools_impl.iter().find(|t| t.definition().name == tc_name) {
        tool.execute(tc_args, ctx, cancel).await
    } else {
        Ok(error_tool_output(format!("Unknown tool: {tc_name}")))
    }
}

async fn persist_and_emit_tool_result(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    channel: &EventSink,
    tc_id: &str,
    tc_name: &str,
    duration_ms: u64,
    tool_out: ToolExecutionOutput,
) -> AppResult<()> {
    let persisted_details = match tool_out.details.clone() {
        Some(serde_json::Value::Object(mut map)) => {
            map.insert("durationMs".to_string(), serde_json::json!(duration_ms));
            Some(serde_json::Value::Object(map))
        }
        _ => Some(serde_json::json!({ "durationMs": duration_ms })),
    };

    channel.send(AgentStreamEvent::ToolExecEnd {
        tool_call_id: tc_id.to_string(),
        tool_name: tc_name.to_string(),
        is_error: tool_out.is_error,
        duration_ms,
        result: ToolExecResultPayload {
            content: tool_out.content.clone(),
            details: tool_out.details.clone(),
        },
    });

    let mut mgr = session_arc.lock().await;
    mgr.append_payload(SessionPayload::Message {
        message: AgentMessage::ToolResult {
            tool_call_id: tc_id.to_string(),
            tool_name: tc_name.to_string(),
            content: tool_out.content,
            is_error: tool_out.is_error,
            details: persisted_details,
            timestamp: chrono::Utc::now().timestamp_millis(),
        },
    })?;
    Ok(())
}

async fn check_and_apply_steering(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    handle: &ActiveRunHandle,
    channel: &EventSink,
    remaining_calls: &[(String, String, serde_json::Value)],
) -> AppResult<bool> {
    let steering_msgs = drain_steering_messages(handle, channel);
    if steering_msgs.is_empty() {
        return Ok(false);
    }
    let mut mgr = session_arc.lock().await;
    for (rem_id, rem_name, _) in remaining_calls {
        let skipped_text = "Skipped due to queued user message.";
        channel.send(AgentStreamEvent::ToolExecEnd {
            tool_call_id: rem_id.clone(),
            tool_name: rem_name.clone(),
            is_error: true,
            duration_ms: 0,
            result: ToolExecResultPayload {
                content: vec![ToolResultContentPart::Text {
                    text: skipped_text.to_string(),
                }],
                details: None,
            },
        });
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::ToolResult {
                tool_call_id: rem_id.clone(),
                tool_name: rem_name.clone(),
                content: vec![ToolResultContentPart::Text {
                    text: skipped_text.to_string(),
                }],
                is_error: true,
                details: None,
                timestamp: chrono::Utc::now().timestamp_millis(),
            },
        })?;
    }
    for u_msg in steering_msgs {
        append_user_message_and_emit(&mut mgr, channel, u_msg)?;
    }
    Ok(true)
}

/// Pauses tool execution for user approval when the agent calls `exit_plan_mode`.
async fn handle_exit_plan_mode_tool(
    tc_args: &serde_json::Value,
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    handle: &ActiveRunHandle,
    channel: &EventSink,
    non_interactive: bool,
) -> AppResult<ToolExecutionOutput> {
    let plan = tc_args
        .get("plan")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if plan.is_empty() {
        return Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text {
                text: "Missing required parameter: plan".to_string(),
            }],
            is_error: true,
            details: None,
        });
    }
    let title = tc_args
        .get("title")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let review_id = uuid::Uuid::new_v4().to_string()[..8].to_string();
    if non_interactive {
        channel.send(AgentStreamEvent::PlanReviewRequested {
            review_id: review_id.clone(),
            title: title.clone(),
            plan: plan.clone(),
        });
        return Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text {
                text: format!(
                    "Plan presented in non-interactive mode (reviewId: {review_id}). Do not modify workspace files yet.\n\n{plan}"
                ),
            }],
            is_error: false,
            details: Some(serde_json::json!({
                "title": title,
                "approved": false,
                "nonInteractive": true,
                "plan": plan,
            })),
        });
    }

    let (tx, rx) = tokio::sync::oneshot::channel::<PlanReviewDecision>();
    {
        let mut guard = handle
            .pending_plan_review
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(PendingPlanReview {
            review_id: review_id.clone(),
            responder: tx,
        });
    }

    channel.send(AgentStreamEvent::PlanReviewRequested {
        review_id: review_id.clone(),
        title: title.clone(),
        plan: plan.clone(),
    });

    let decision = tokio::select! {
        _ = handle.cancel.cancelled() => {
            *handle.pending_plan_review.lock().unwrap_or_else(|e| e.into_inner()) = None;
            return Err(AppError::Aborted);
        }
        res = rx => {
            *handle.pending_plan_review.lock().unwrap_or_else(|e| e.into_inner()) = None;
            res.unwrap_or(PlanReviewDecision {
                approved: false,
                feedback: Some("Plan review was closed without approval.".to_string()),
            })
        }
    };

    channel.send(AgentStreamEvent::PlanReviewResolved {
        review_id,
        approved: decision.approved,
    });

    if decision.approved {
        {
            let mut mgr = session_arc.lock().await;
            mgr.append_payload(SessionPayload::PlanModeChange { plan_mode: false })?;
        }
        channel.send(AgentStreamEvent::PlanModeChanged { plan_mode: false });
        let mut msg =
            "Plan approved by user. Plan Mode has been exited — proceed with implementing the approved plan."
                .to_string();
        if let Some(note) = decision
            .feedback
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            msg.push_str(&format!("\n\nUser note: {note}"));
        }
        Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text { text: msg }],
            is_error: false,
            details: Some(serde_json::json!({
                "title": title,
                "approved": true,
                "plan": plan,
            })),
        })
    } else {
        let fb = decision
            .feedback
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("User requested plan revisions before proceeding.");
        Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text {
                text: format!(
                    "Plan was NOT approved (still in Plan Mode). User feedback:\n{fb}\n\nDo not modify project files yet. Address the feedback and call `exit_plan_mode` again when ready."
                ),
            }],
            is_error: false,
            details: Some(serde_json::json!({
                "title": title,
                "approved": false,
                "feedback": fb,
                "plan": plan,
            })),
        })
    }
}

/// Handles `get_goal`, `create_goal`, and `update_goal` tools with durable session updates.
async fn handle_goal_tool(
    tool_name: &str,
    tc_args: &serde_json::Value,
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    settings: &PiSettings,
    channel: &EventSink,
) -> AppResult<ToolExecutionOutput> {
    let default_max = settings
        .default_max_goal_rounds
        .unwrap_or(DEFAULT_MAX_GOAL_ROUNDS);
    let mut mgr = session_arc.lock().await;
    let current = mgr.build_context(settings).goal_state;

    let res: Result<Option<GoalState>, String> = match tool_name {
        "get_goal" => Ok(current),
        "create_goal" => {
            let objective = tc_args
                .get("objective")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let max_r = tc_args
                .get("max_goal_rounds")
                .and_then(|v| v.as_u64())
                .map(|n| n as u32);
            agent_create_goal(current.as_ref(), objective, max_r, default_max).map(Some)
        }
        "update_goal" => {
            let goal_id = tc_args
                .get("goal_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let revision = tc_args
                .get("revision")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32;
            let action = tc_args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let objective = tc_args
                .get("objective")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let max_r = tc_args
                .get("max_goal_rounds")
                .and_then(|v| v.as_u64())
                .map(|n| n as u32);
            let blocked_reason = tc_args
                .get("blocked_reason")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let summary = tc_args
                .get("summary")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            agent_update_goal(
                current.as_ref(),
                AgentUpdateGoalArgs {
                    goal_id,
                    revision,
                    action,
                    objective,
                    max_goal_rounds: max_r,
                    blocked_reason,
                    summary,
                },
            )
            .map(Some)
        }
        _ => Err(format!("Unknown goal tool: {tool_name}")),
    };

    match res {
        Ok(goal_opt) => {
            if tool_name != "get_goal" {
                mgr.append_payload(SessionPayload::GoalUpdate {
                    goal: goal_opt.clone(),
                })?;
                channel.send(AgentStreamEvent::GoalUpdated {
                    goal: goal_opt.clone(),
                });
            }
            let json_str =
                serde_json::to_string_pretty(&goal_opt).unwrap_or_else(|_| "null".to_string());
            Ok(ToolExecutionOutput {
                content: vec![ToolResultContentPart::Text { text: json_str }],
                is_error: false,
                details: Some(serde_json::json!({ "goal": goal_opt })),
            })
        }
        Err(err_msg) => Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text { text: err_msg }],
            is_error: true,
            details: None,
        }),
    }
}

enum PartialBlock {
    Text(String),
    Thinking {
        thinking: String,
        signature: Option<String>,
    },
    ToolCall {
        id: String,
        name: String,
        json_buf: String,
    },
}

async fn collect_stream_events(
    rx: &mut mpsc::UnboundedReceiver<LlmStreamEvent>,
    model: &ResolvedModel,
    channel: &EventSink,
    cancel: &CancellationToken,
) -> StreamCollectOutcome {
    let stream_started = Instant::now();
    let mut first_token_ms: Option<u64> = None;
    let mut blocks: HashMap<usize, PartialBlock> = HashMap::new();
    let mut max_idx: usize = 0;
    let mut usage: Option<TokenUsage> = None;
    let mut stop_reason = StopReason::Stop;
    let mut emitted_output = false;

    loop {
        let ev = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                let mut u = usage.unwrap_or_default();
                u.duration_ms = Some(stream_started.elapsed().as_millis() as u64);
                u.ttft_ms = first_token_ms;
                return StreamCollectOutcome::Aborted(finalize_assistant_msg(
                    model,
                    blocks,
                    max_idx,
                    Some(u),
                    StopReason::Aborted,
                ));
            }
            item = rx.recv() => item,
        };

        let Some(ev) = ev else {
            break;
        };

        match ev {
            LlmStreamEvent::Start => {}
            LlmStreamEvent::TextDelta {
                content_index,
                delta,
            } => {
                if first_token_ms.is_none() {
                    first_token_ms = Some(stream_started.elapsed().as_millis() as u64);
                }
                max_idx = max_idx.max(content_index + 1);
                match blocks.entry(content_index) {
                    std::collections::hash_map::Entry::Occupied(mut e) => {
                        if let PartialBlock::Text(ref mut buf) = e.get_mut() {
                            buf.push_str(&delta);
                        }
                    }
                    std::collections::hash_map::Entry::Vacant(e) => {
                        e.insert(PartialBlock::Text(delta.clone()));
                    }
                }
                channel.send(AgentStreamEvent::TextDelta {
                    content_index,
                    delta,
                });
                emitted_output = true;
            }
            LlmStreamEvent::ThinkingStart { content_index } => {
                max_idx = max_idx.max(content_index + 1);
                blocks
                    .entry(content_index)
                    .or_insert(PartialBlock::Thinking {
                        thinking: String::new(),
                        signature: None,
                    });
                channel.send(AgentStreamEvent::ThinkingStart { content_index });
            }
            LlmStreamEvent::ThinkingDelta {
                content_index,
                delta,
            } => {
                if first_token_ms.is_none() {
                    first_token_ms = Some(stream_started.elapsed().as_millis() as u64);
                }
                max_idx = max_idx.max(content_index + 1);
                match blocks.entry(content_index) {
                    std::collections::hash_map::Entry::Occupied(mut e) => {
                        if let PartialBlock::Thinking {
                            ref mut thinking, ..
                        } = e.get_mut()
                        {
                            thinking.push_str(&delta);
                        }
                    }
                    std::collections::hash_map::Entry::Vacant(e) => {
                        e.insert(PartialBlock::Thinking {
                            thinking: delta.clone(),
                            signature: None,
                        });
                    }
                }
                channel.send(AgentStreamEvent::ThinkingDelta {
                    content_index,
                    delta,
                });
                emitted_output = true;
            }
            LlmStreamEvent::ThinkingSignature {
                content_index,
                signature,
            } => {
                if let Some(PartialBlock::Thinking {
                    signature: ref mut sig,
                    ..
                }) = blocks.get_mut(&content_index)
                {
                    *sig = Some(match sig.take() {
                        Some(prev) => prev + &signature,
                        None => signature,
                    });
                }
            }
            LlmStreamEvent::ToolCallStart {
                content_index,
                id,
                name,
            } => {
                if first_token_ms.is_none() {
                    first_token_ms = Some(stream_started.elapsed().as_millis() as u64);
                }
                max_idx = max_idx.max(content_index + 1);
                blocks.insert(
                    content_index,
                    PartialBlock::ToolCall {
                        id: id.clone(),
                        name: name.clone(),
                        json_buf: String::new(),
                    },
                );
                channel.send(AgentStreamEvent::ToolCallStart {
                    content_index,
                    tool_call_id: id,
                    tool_name: name,
                });
                emitted_output = true;
            }
            LlmStreamEvent::ToolCallArgsDelta {
                content_index,
                partial_json,
            } => {
                if let Some(PartialBlock::ToolCall { json_buf, .. }) =
                    blocks.get_mut(&content_index)
                {
                    json_buf.push_str(&partial_json);
                }
                channel.send(AgentStreamEvent::ToolCallArgsDelta {
                    content_index,
                    partial_json,
                });
                emitted_output = true;
            }
            LlmStreamEvent::ToolCallEnd { content_index } => {
                if let Some(PartialBlock::ToolCall { id, name, json_buf }) =
                    blocks.get(&content_index)
                {
                    let args = parse_tool_args_or_marker(json_buf);
                    channel.send(AgentStreamEvent::ToolCallReady {
                        tool_call_id: id.clone(),
                        tool_name: name.clone(),
                        arguments: args,
                    });
                }
            }
            LlmStreamEvent::Usage(u) => {
                usage = Some(u);
            }
            LlmStreamEvent::Done { stop_reason: sr } => {
                stop_reason = sr;
                break;
            }
            LlmStreamEvent::Error {
                message,
                retryable,
                retry_after_ms,
            } => {
                return StreamCollectOutcome::Error {
                    message,
                    retryable,
                    retry_after_ms,
                    emitted_output,
                };
            }
        }
    }

    let mut final_usage = usage.unwrap_or_default();
    final_usage.duration_ms = Some(stream_started.elapsed().as_millis() as u64);
    final_usage.ttft_ms = first_token_ms;

    if cancel.is_cancelled() {
        return StreamCollectOutcome::Aborted(finalize_assistant_msg(
            model,
            blocks,
            max_idx,
            Some(final_usage),
            StopReason::Aborted,
        ));
    }

    StreamCollectOutcome::Success(finalize_assistant_msg(
        model,
        blocks,
        max_idx,
        Some(final_usage),
        stop_reason,
    ))
}

fn finalize_assistant_msg(
    model: &ResolvedModel,
    mut blocks: HashMap<usize, PartialBlock>,
    max_idx: usize,
    usage: Option<TokenUsage>,
    stop_reason: StopReason,
) -> AgentMessage {
    let mut parts = Vec::new();
    for idx in 0..max_idx {
        if let Some(block) = blocks.remove(&idx) {
            match block {
                PartialBlock::Text(text) if !text.is_empty() => {
                    parts.push(AssistantContentPart::Text { text });
                }
                PartialBlock::Thinking {
                    thinking,
                    signature,
                } if !thinking.is_empty() || signature.is_some() => {
                    parts.push(AssistantContentPart::Thinking {
                        thinking,
                        thinking_signature: signature,
                    });
                }
                PartialBlock::ToolCall { id, name, json_buf } => {
                    let arguments = parse_tool_args_or_marker(&json_buf);
                    parts.push(AssistantContentPart::ToolCall {
                        id,
                        name,
                        arguments,
                    });
                }
                _ => {}
            }
        }
    }

    AgentMessage::Assistant {
        content: parts,
        api: model.api,
        provider: model.provider.clone(),
        model: model.id.clone(),
        usage,
        stop_reason: Some(stop_reason),
        error_message: None,
        timestamp: chrono::Utc::now().timestamp_millis(),
    }
}

fn parse_tool_args_or_marker(json_buf: &str) -> serde_json::Value {
    let trimmed = json_buf.trim();
    if trimmed.is_empty() {
        return serde_json::json!({});
    }
    match serde_json::from_str::<serde_json::Value>(trimmed) {
        Ok(v) => v,
        Err(err) => {
            let preview: String = trimmed.chars().take(300).collect();
            serde_json::json!({
                "__pragent_json_error": err.to_string(),
                "__raw": preview
            })
        }
    }
}

async fn flush_queued_inputs(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    handle: &ActiveRunHandle,
    include_subagent_inbox: bool,
) {
    let items: Vec<QueuedInput> = {
        let mut guard = handle.queues.lock().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<QueuedInput> = guard.steering.drain(..).collect();
        items.extend(guard.follow_up.drain(..));
        items
    };
    if !items.is_empty() {
        let mut mgr = session_arc.lock().await;
        let total = items.len();
        let mut failed = 0usize;
        // Keep going after a failure: one bad write must not take the remaining items with it.
        for item in items {
            if let Err(err) = mgr.append_payload(SessionPayload::Message {
                message: queued_to_user_message(item),
            }) {
                failed += 1;
                tracing::warn!("Failed to persist queued user input after run end: {err}");
            }
        }
        if failed > 0 {
            tracing::error!("{failed} of {total} queued user inputs could not be persisted");
        }
    }
    // Subagent children drain their own leftovers in `run_child_epoch` (they may run
    // another epoch), so only roots persist late inbox items here.
    if include_subagent_inbox {
        persist_subagent_inbox_items(session_arc, handle.drain_subagent_inbox()).await;
    }
}

/// Persists undelivered subagent inbox items so a run ending never silently drops them.
pub(crate) async fn persist_subagent_inbox_items(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    items: Vec<PendingSubagentInput>,
) {
    if items.is_empty() {
        return;
    }
    let mut mgr = session_arc.lock().await;
    let total = items.len();
    let mut failed = 0usize;
    // Keep going after a failure: one bad write must not take the remaining items with it.
    for item in items {
        if let Err(err) = mgr.append_payload(SessionPayload::SubagentMessage {
            message: item.message,
            source: item.source,
        }) {
            failed += 1;
            tracing::warn!("Failed to persist undelivered subagent message: {err}");
        }
    }
    if failed > 0 {
        tracing::error!("{failed} of {total} undelivered subagent messages could not be persisted");
    }
}

fn queued_to_user_message(q: QueuedInput) -> AgentMessage {
    let mut parts = vec![UserContentPart::Text { text: q.text }];
    for img in q.images {
        parts.push(UserContentPart::Image {
            data: img.data,
            mime_type: img.mime_type,
        });
    }
    AgentMessage::User {
        content: parts,
        timestamp: q.created_at,
    }
}

async fn drain_subagent_inbox(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    session_id: &str,
    handle: &ActiveRunHandle,
    channel: &EventSink,
    emit_inbox_event: bool,
) -> AppResult<usize> {
    let items: Vec<PendingSubagentInput> = handle.drain_subagent_inbox();
    if items.is_empty() {
        return Ok(0);
    }
    let count = items.len();
    let mut mgr = session_arc.lock().await;
    for item in items {
        let saved = mgr.append_payload(SessionPayload::SubagentMessage {
            message: item.message.clone(),
            source: item.source.clone(),
        })?;
        if emit_inbox_event {
            channel.send(AgentStreamEvent::SubagentInboxAppended {
                session_id: session_id.to_string(),
                entry: Box::new(DisplayEntry::Message {
                    id: saved.id,
                    timestamp: saved.timestamp,
                    label: None,
                    message: item.message,
                    source: Some(Box::new(item.source)),
                }),
            });
        }
    }
    Ok(count)
}

fn append_user_message_and_emit(
    mgr: &mut SessionManager,
    channel: &EventSink,
    message: AgentMessage,
) -> AppResult<()> {
    let saved = mgr.append_payload(SessionPayload::Message {
        message: message.clone(),
    })?;
    channel.send(AgentStreamEvent::UserMessageAppended {
        entry: Box::new(DisplayEntry::Message {
            id: saved.id,
            timestamp: saved.timestamp,
            label: None,
            message,
            source: None,
        }),
    });
    Ok(())
}

fn drain_steering_messages(handle: &ActiveRunHandle, channel: &EventSink) -> Vec<AgentMessage> {
    let mut guard = handle.queues.lock().unwrap_or_else(|e| e.into_inner());
    if guard.steering.is_empty() {
        return Vec::new();
    }
    let drained: Vec<QueuedInput> = guard.steering.drain(..).collect();
    let follow_up: Vec<QueuedInput> = guard.follow_up.iter().cloned().collect();
    drop(guard);
    channel.send(AgentStreamEvent::QueueUpdated {
        steering: Vec::new(),
        follow_up,
    });
    drained.into_iter().map(queued_to_user_message).collect()
}

fn pop_follow_up_message(handle: &ActiveRunHandle, channel: &EventSink) -> Option<AgentMessage> {
    let mut guard = handle.queues.lock().unwrap_or_else(|e| e.into_inner());
    let item = guard.follow_up.pop_front()?;
    let steering: Vec<QueuedInput> = guard.steering.iter().cloned().collect();
    let follow_up: Vec<QueuedInput> = guard.follow_up.iter().cloned().collect();
    drop(guard);
    channel.send(AgentStreamEvent::QueueUpdated {
        steering,
        follow_up,
    });
    Some(queued_to_user_message(item))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::models::ApiProtocol;

    fn test_model() -> ResolvedModel {
        ResolvedModel {
            id: "test-model".to_string(),
            name: "Test".to_string(),
            provider: "test".to_string(),
            api: ApiProtocol::OpenaiCompletions,
            base_url: String::new(),
            reasoning: false,
            reasoning_levels: Vec::new(),
            supports_image: false,
            context_window: 200_000,
            max_tokens: 8192,
            headers: HashMap::new(),
            auth_header: None,
            cost: None,
            compat: None,
        }
    }

    async fn collect(events: Vec<LlmStreamEvent>) -> StreamCollectOutcome {
        let (tx, mut rx) = mpsc::unbounded_channel();
        for ev in events {
            tx.send(ev).expect("receiver alive");
        }
        drop(tx);
        let (sink_tx, _sink_rx) = mpsc::unbounded_channel();
        collect_stream_events(
            &mut rx,
            &test_model(),
            &EventSink::Channel(sink_tx),
            &CancellationToken::new(),
        )
        .await
    }

    #[tokio::test]
    async fn stream_error_reports_whether_output_was_emitted() {
        // Error before any content: safe to retry.
        let outcome = collect(vec![
            LlmStreamEvent::Start,
            LlmStreamEvent::Error {
                message: "boom".to_string(),
                retryable: true,
                retry_after_ms: None,
            },
        ])
        .await;
        match outcome {
            StreamCollectOutcome::Error { emitted_output, .. } => assert!(!emitted_output),
            other => panic!("expected Error, got {other:?}"),
        }

        // Error after a text delta: the UI already rendered it, retry must be blocked.
        let outcome = collect(vec![
            LlmStreamEvent::TextDelta {
                content_index: 0,
                delta: "partial".to_string(),
            },
            LlmStreamEvent::Error {
                message: "boom".to_string(),
                retryable: true,
                retry_after_ms: None,
            },
        ])
        .await;
        match outcome {
            StreamCollectOutcome::Error { emitted_output, .. } => assert!(emitted_output),
            other => panic!("expected Error, got {other:?}"),
        }

        // Usage/Start/Done alone never count as emitted output.
        let outcome = collect(vec![
            LlmStreamEvent::Start,
            LlmStreamEvent::Done {
                stop_reason: StopReason::Stop,
            },
        ])
        .await;
        assert!(matches!(outcome, StreamCollectOutcome::Success(_)));
    }

    #[test]
    fn mcp_output_truncation_is_utf8_safe_and_skips_images() {
        // 3-byte chars (`€` = U+20AC) so the MAX_TOOL_BYTES cut lands inside a char boundary.
        let big = "€".repeat(MAX_TOOL_BYTES / 3 + 100);
        let out = truncate_mcp_tool_output(ToolExecutionOutput {
            content: vec![
                ToolResultContentPart::Text { text: big.clone() },
                ToolResultContentPart::Image {
                    data: "AAAA".to_string(),
                    mime_type: "image/png".to_string(),
                },
                ToolResultContentPart::Text {
                    text: "short".to_string(),
                },
            ],
            is_error: false,
            details: None,
        });
        let (first, rest) = out.content.split_at(1);
        match &first[0] {
            ToolResultContentPart::Text { text } => {
                assert!(text.ends_with(&format!(
                    "… [truncated, {} chars total]",
                    big.chars().count()
                )));
                assert!(text.len() < MAX_TOOL_BYTES + 64);
            }
            other => panic!("expected Text, got {other:?}"),
        }
        assert!(matches!(rest[0], ToolResultContentPart::Image { .. }));
        assert!(matches!(&rest[1], ToolResultContentPart::Text { text } if text == "short"));
    }
}
