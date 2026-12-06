use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::agent::diagnostics::{RunErrorKind, RunRecorder};
use crate::agent::progress_rules::{assistant_step_is_silent, is_gate_exempt, ProgressTracker};
use crate::agent::state::{
    ActiveRunHandle, AppRuntimeState, PendingPlanReview, PendingSubagentInput, PendingToolApproval,
    PlanReviewDecision, QueuedInput, ToolApprovalDecision,
};
use crate::agent::system_prompt::{
    apply_subagent_turn_guidance, build_system_prompt_for_trust,
    build_transient_mode_reminder_with_timeline, timeline_task_language_instruction,
    SubagentTurnGuidance, SystemPromptOptions, TEAM_POLICY_INSTRUCTIONS,
    TIMELINE_PLANNING_INSTRUCTIONS, TIMELINE_WORKER_INSTRUCTIONS,
};
use crate::agent::team_exec::{handle_team_tool, TeamToolExecCtx};
use crate::agent::timeline_exec::{build_timeline_turn_reminder, handle_timeline_tool};
use crate::agent::timeline_reports::{
    check_and_emit_due_reports, resolve_report_language, ReportSnapshot,
};
use crate::agent::user_question::{self, UserQuestion};
use crate::config::auth::{AuthCredential, AuthStore};
use crate::config::model_presets::{ModelPresets, ModelRoute};
use crate::config::models::{
    build_resolved_providers, is_model_enabled, load_models_config, resolve_provider_retry,
    resolve_session_model, ApiProtocol, ModelsConfig, ResolvedModel, ResolvedProvider,
};
use crate::config::oauth::refresh_oauth_if_expired;
use crate::config::paths::PiPaths;
use crate::config::project_trust::ProjectTrust;
use crate::config::settings::{
    load_project_settings, load_project_settings_for_trust, load_settings, merge_settings,
    PiSettings, ThinkingLevel,
};
use crate::config::ui_prefs::load_ui_prefs;
use crate::error::{AppError, AppResult};
use crate::llm::registry::ProviderRegistry;
use crate::llm::{
    is_context_overflow_error, AgentMessage, AssistantContentPart, LlmRequest, LlmStreamEvent,
    StopReason, TokenUsage, ToolResultContentPart, UserContentPart,
};
use crate::mcp::discovery::{self, Discovery};
use crate::mcp::manager::McpCatalogTool;
use crate::mcp::resources::{self as mcp_resources, ResourceAction};
use crate::mcp::{load_mcp_config, McpManager, McpToolExposure};
use crate::session::compaction::{
    commit_compaction_summary, complete_text_once, execute_compaction_job, keep_recent_tokens,
    overflow_keep_recent_tokens, prepare_compaction_job,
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
use crate::tools::jobs::JobRegistry;
use crate::tools::{
    exit_plan_mode_tool_definition, is_subagent_tool_name, is_team_tool_name,
    is_timeline_tool_name, team_tool_definitions, timeline_tool_definitions,
    tool_definitions_for_run_with_delegation, tools_for_selection, truncate_utf8_prefix,
    ToolContext, ToolExecutionOutput, MAX_TOOL_BYTES,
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
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        recovered: Vec<QueuedInput>,
    },
    Retrying {
        attempt: u32,
        #[serde(rename = "maxAttempts")]
        max_attempts: u32,
        #[serde(rename = "delayMs")]
        delay_ms: u64,
        reason: String,
    },
    ModelFallback {
        from: ModelRoute,
        to: ModelRoute,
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
        #[serde(rename = "projectMcpUrl", skip_serializing_if = "Option::is_none")]
        project_mcp_url: Option<String>,
    },
    ToolApprovalResolved {
        #[serde(rename = "approvalId")]
        approval_id: String,
        approved: bool,
    },
    UserQuestionRequested {
        #[serde(rename = "runId")]
        run_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        question: UserQuestion,
    },
    UserQuestionResolved {
        #[serde(rename = "runId")]
        run_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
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
        #[serde(default, rename = "errorKind", skip_serializing_if = "Option::is_none")]
        error_kind: Option<RunErrorKind>,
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
    Recorded(Box<EventSink>, Arc<RunRecorder>),
}

impl EventSink {
    pub fn send(&self, event: AgentStreamEvent) {
        self.try_send(event);
    }

    pub(crate) fn try_send(&self, event: AgentStreamEvent) -> bool {
        match self {
            EventSink::Tauri(ch) => ch.send(event).is_ok(),
            EventSink::Channel(tx) => tx.send(event).is_ok(),
            EventSink::Recorded(sink, recorder) => {
                recorder.observe(&event);
                sink.try_send(event)
            }
        }
    }

    fn is_tauri(&self) -> bool {
        match self {
            Self::Tauri(_) => true,
            Self::Channel(_) => false,
            Self::Recorded(sink, _) => sink.is_tauri(),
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
    pub workspace_read_only: bool,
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
    pub mandate: Option<crate::agent::mandate::ExecutionMandate>,
}

impl Default for AgentRunOptions {
    fn default() -> Self {
        Self {
            workspace_read_only: false,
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
            mandate: None,
        }
    }
}

pub(crate) const WORKSPACE_READ_TOOLS: &[&str] = &["read", "ls", "find", "grep"];

pub enum InitialUserMessage {
    New(AgentMessage),
    Saved(Box<crate::session::schema::SessionLine>),
}

impl From<AgentMessage> for InitialUserMessage {
    fn from(message: AgentMessage) -> Self {
        Self::New(message)
    }
}

pub async fn start_agent_run(
    state: Arc<AppRuntimeState>,
    session_arc: Arc<tokio::sync::Mutex<SessionManager>>,
    session_id: String,
    run_id: String,
    initial_user_msg: InitialUserMessage,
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
    initial_user_msg: impl Into<InitialUserMessage>,
    handle: ActiveRunHandle,
    options: AgentRunOptions,
    sink: EventSink,
) {
    let recorder = Arc::new(RunRecorder::new(&run_id));
    let transport = sink;
    let sink = EventSink::Recorded(Box::new(transport.clone()), Arc::clone(&recorder));
    handle.set_sink(sink.clone());
    sink.send(AgentStreamEvent::RunStarted {
        session_id: session_id.clone(),
        run_id: run_id.clone(),
    });

    let is_root = options.subagent_meta.is_none();
    if is_root {
        let (session_path, provider, model_id) = {
            let mgr = session_arc.lock().await;
            let project = Path::new(&mgr.header.cwd);
            let paths = PiPaths::resolve_with_dir(options.agent_dir_override.as_deref());
            let global = load_settings(&paths.global_settings_path()).unwrap_or_default();
            let proj = load_project_settings(&paths, project).ok().flatten();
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
    let mut used_fallback = false;
    let result = match futures::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(run_loop(
        &state,
        &session_arc,
        &session_id,
        initial_user_msg.into(),
        &handle,
        &options,
        &sink,
        &mut used_fallback,
    )))
    .await
    {
        Ok(result) => result,
        Err(_) => {
            tracing::error!("Agent run {run_id} for session {session_id} panicked");
            Err(AppError::Internal("agent run panicked".to_string()))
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

    if is_root {
        persist_subagent_inbox_items(&session_arc, handle.drain_subagent_inbox()).await;
    }

    let recovered = {
        let mgr = session_arc.lock().await;
        // Mark the run closed before it stops being reachable: anything still queued for it now
        // has no reader, so hand those notices back to the job registry instead of dropping them.
        handle
            .closed
            .store(true, std::sync::atomic::Ordering::Release);
        for notice in handle.job_wake_inbox.drain() {
            state.jobs.release_notice(&session_id, &notice.job_id);
        }
        state
            .active_runs
            .remove_if(&session_id, |_, existing| existing.run_id == run_id);
        mgr.recovered_inputs(None)
    };
    sink.send(AgentStreamEvent::QueueUpdated {
        steering: Vec::new(),
        follow_up: Vec::new(),
        recovered,
    });

    let (status, error, error_kind) = match &result {
        Ok(false) => ("completed", None, None),
        Ok(true) | Err(AppError::Aborted) => ("aborted", None, None),
        Err(error) => (
            "error",
            Some(error.to_string()),
            Some(RunErrorKind::from(error)),
        ),
    };
    let finished = AgentStreamEvent::RunFinished {
        session_id: session_id.clone(),
        run_id,
        status: status.to_string(),
        error,
        error_kind,
    };
    recorder.observe(&finished);
    state
        .run_reports
        .retain_latest(&session_id, recorder.snapshot());
    transport.send(finished);

    // Run auto-title summarization asynchronously after RunFinished so the UI settles
    // immediately without waiting up to 12 seconds for the extra title request.
    if is_root && options.auto_title && !used_fallback && matches!(result, Ok(false)) {
        let providers = Arc::clone(&state.providers);
        let title_session = Arc::clone(&session_arc);
        let title_session_id = session_id;
        let title_options = options;
        let title_cancel = handle.cancel.clone();
        let title_sink = sink;
        tokio::spawn(async move {
            maybe_auto_title_session(
                providers,
                title_session,
                title_session_id,
                title_options,
                title_cancel,
                title_sink,
            )
            .await;
        });
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileMetaStamp {
    exists: bool,
    modified: Option<SystemTime>,
    len: u64,
}

impl FileMetaStamp {
    fn of(path: &Path) -> Self {
        match std::fs::metadata(path) {
            Ok(meta) => Self {
                exists: true,
                modified: meta.modified().ok(),
                len: meta.len(),
            },
            Err(_) => Self {
                exists: false,
                modified: None,
                len: 0,
            },
        }
    }
}

#[derive(Default)]
struct TurnConfigCache {
    global_settings: Option<(PathBuf, FileMetaStamp, PiSettings)>,
    project_settings: Option<(
        PathBuf,
        Option<ProjectTrust>,
        FileMetaStamp,
        Option<PiSettings>,
    )>,
    models: Option<(PathBuf, FileMetaStamp, ModelsConfig, Vec<ResolvedProvider>)>,
    auth: Option<(PathBuf, FileMetaStamp, AuthStore)>,
    ui_locale: Option<(PathBuf, FileMetaStamp, Option<String>)>,
}

impl TurnConfigCache {
    fn load_global_settings(&mut self, path: &Path) -> AppResult<PiSettings> {
        let stamp = FileMetaStamp::of(path);
        if let Some((cached_path, cached_stamp, cached_val)) = &self.global_settings {
            if cached_path == path && *cached_stamp == stamp {
                return Ok(cached_val.clone());
            }
        }
        let loaded = load_settings(path)?;
        self.global_settings = Some((path.to_path_buf(), stamp, loaded.clone()));
        Ok(loaded)
    }

    fn load_project_settings(
        &mut self,
        paths: &PiPaths,
        cwd: &Path,
        project_trust: Option<&ProjectTrust>,
    ) -> AppResult<Option<PiSettings>> {
        let settings_path = paths.project_settings_path(cwd);
        let stamp = FileMetaStamp::of(&settings_path);
        let trust_owned = project_trust.cloned();
        if let Some((cached_path, cached_trust, cached_stamp, cached_val)) = &self.project_settings
        {
            if cached_path == &settings_path
                && *cached_trust == trust_owned
                && *cached_stamp == stamp
            {
                return Ok(cached_val.clone());
            }
        }
        let loaded = load_project_settings_for_trust(paths, cwd, project_trust)?;
        self.project_settings = Some((settings_path, trust_owned, stamp, loaded.clone()));
        Ok(loaded)
    }

    fn load_models(&mut self, path: &Path) -> AppResult<(ModelsConfig, Vec<ResolvedProvider>)> {
        let stamp = FileMetaStamp::of(path);
        if let Some((cached_path, cached_stamp, cfg, providers)) = &self.models {
            if cached_path == path && *cached_stamp == stamp {
                return Ok((cfg.clone(), providers.clone()));
            }
        }
        let cfg = load_models_config(path)?;
        let providers = build_resolved_providers(&cfg);
        self.models = Some((path.to_path_buf(), stamp, cfg.clone(), providers.clone()));
        Ok((cfg, providers))
    }

    fn load_auth(&mut self, path: &Path) -> AppResult<AuthStore> {
        let stamp = FileMetaStamp::of(path);
        if let Some((cached_path, cached_stamp, store)) = &self.auth {
            if cached_path == path && *cached_stamp == stamp {
                return Ok(store.clone());
            }
        }
        let store = AuthStore::load(path)?;
        self.auth = Some((path.to_path_buf(), stamp, store.clone()));
        Ok(store)
    }

    fn load_locale(&mut self, path: &Path) -> Option<String> {
        let stamp = FileMetaStamp::of(path);
        if let Some((cached_path, cached_stamp, locale)) = &self.ui_locale {
            if cached_path == path && *cached_stamp == stamp {
                return locale.clone();
            }
        }
        let locale = load_ui_prefs(path).ok().map(|p| p.locale);
        self.ui_locale = Some((path.to_path_buf(), stamp, locale.clone()));
        locale
    }
}

struct TurnLlmSetup {
    paths: PiPaths,
    cwd: PathBuf,
    project: PathBuf,
    project_trust: Option<ProjectTrust>,
    settings: PiSettings,
    resolved_providers: Vec<ResolvedProvider>,
    auth_store: Option<AuthStore>,
    context_build: crate::session::manager::SessionContextBuild,
    api_key: Option<String>,
    model: ResolvedModel,
}

async fn resolve_turn_llm_setup(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    options: &AgentRunOptions,
    cache: &mut TurnConfigCache,
    load_primary_credentials: bool,
) -> AppResult<TurnLlmSetup> {
    let paths = PiPaths::resolve_with_dir(options.agent_dir_override.as_deref());
    let (cwd, project) = {
        let mgr = session_arc.lock().await;
        mgr.header.ensure_workspace_available()?;
        (
            PathBuf::from(&mgr.header.cwd),
            PathBuf::from(mgr.header.project_cwd()),
        )
    };
    let global_settings = cache.load_global_settings(&paths.global_settings_path())?;
    if options.workspace_read_only
        && crate::workspace::format_display_path(&cwd.canonicalize()?)
            != crate::workspace::format_display_path(&cwd)
    {
        return Err(AppError::InvalidArg(
            "The remote workspace path changed".into(),
        ));
    }
    let project_trust = ProjectTrust::inspect(&paths, &cwd).ok();
    let proj_settings = cache.load_project_settings(&paths, &cwd, project_trust.as_ref())?;
    let settings = merge_settings(&global_settings, proj_settings.as_ref());
    let (models_cfg, resolved_providers) = cache.load_models(&paths.models_path())?;
    let mut auth_store = load_primary_credentials
        .then(|| cache.load_auth(&paths.auth_path()))
        .transpose()?;

    let (context_build, mut api_key, model) = {
        let mgr = session_arc.lock().await;
        let built = mgr.build_llm_context(&settings);
        let resolved_model = resolve_session_model(
            &resolved_providers,
            &built.active_provider,
            &built.active_model_id,
        )
        .ok_or_else(|| {
            if built.active_provider.trim().is_empty() && built.active_model_id.trim().is_empty() {
                AppError::Config(
                    "尚未配置模型，请前往「设置 → 模型与密钥」添加供应商与模型。".to_string(),
                )
            } else {
                AppError::Config(format!(
                    "Selected model is unavailable: {}/{}. Choose another model to continue.",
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
                    .as_ref()?
                    .resolve_api_key(&resolved_model.provider, &models_cfg)
                    .map(|(k, _)| k)
            });
        (built, key, resolved_model)
    };
    if load_primary_credentials && options.api_key_override.is_none() {
        if let Some(fresh_oauth) =
            refresh_oauth_if_expired(&paths.auth_path(), &model.provider).await
        {
            cache.auth = None;
            auth_store = cache.load_auth(&paths.auth_path()).ok();
            api_key = Some(fresh_oauth);
        }
    }

    Ok(TurnLlmSetup {
        paths,
        cwd,
        project,
        project_trust,
        settings,
        resolved_providers,
        auth_store,
        context_build,
        api_key,
        model,
    })
}

struct FallbackContext {
    estimated_tokens: usize,
    thinking_level: ThinkingLevel,
    has_image: bool,
    has_signed_thinking: bool,
    has_tool_history: bool,
}

impl FallbackContext {
    fn of(request: &LlmRequest, original_messages: &[AgentMessage], session_estimate: u32) -> Self {
        use crate::session::manager::estimate_msg_chars;

        let mut context = Self {
            estimated_tokens: session_estimate as usize,
            thinking_level: request.thinking_level,
            has_image: false,
            has_signed_thinking: false,
            has_tool_history: false,
        };
        let mut message_size = 0usize;
        for message in original_messages {
            message_size = message_size.saturating_add(estimate_msg_chars(message));
            match message {
                AgentMessage::User { content, .. } => {
                    context.has_image |= content
                        .iter()
                        .any(|part| matches!(part, UserContentPart::Image { .. }));
                }
                AgentMessage::Assistant { content, .. } => {
                    context.has_signed_thinking |= content.iter().any(|part| matches!(part,
                        AssistantContentPart::Thinking { thinking_signature: Some(signature), .. } if !signature.is_empty()));
                    context.has_tool_history |= content
                        .iter()
                        .any(|part| matches!(part, AssistantContentPart::ToolCall { .. }));
                }
                AgentMessage::ToolResult { content, .. } => {
                    context.has_tool_history = true;
                    context.has_image |= content
                        .iter()
                        .any(|part| matches!(part, ToolResultContentPart::Image { .. }));
                }
            }
        }
        let schema_size =
            serde_json::to_vec(&request.tools).map_or(usize::MAX, |tools| tools.len());
        let reminder_size = request
            .messages
            .get(original_messages.len()..)
            .unwrap_or_default()
            .iter()
            .map(estimate_msg_chars)
            .fold(0usize, usize::saturating_add);
        context.estimated_tokens = context
            .estimated_tokens
            .max(message_size.div_ceil(3))
            .saturating_add(reminder_size.div_ceil(3))
            .saturating_add(
                request
                    .system_prompt
                    .len()
                    .saturating_add(schema_size)
                    .div_ceil(3),
            )
            .saturating_add(request.messages.len().saturating_mul(8));
        context
    }

    fn fits(&self, model: &ResolvedModel) -> bool {
        (!self.has_image || model.supports_image)
            && model.supports_thinking_level(self.thinking_level)
            && self
                .estimated_tokens
                .saturating_add(model.max_tokens as usize)
                < model.context_window as usize
    }

    fn can_switch(&self, primary: &ResolvedModel, fallback: &ResolvedModel) -> bool {
        self.fits(fallback)
            && !self.has_signed_thinking
            && (!self.has_tool_history
                || (primary.api == fallback.api && fallback.api != ApiProtocol::GoogleGenerativeAi))
    }
}

fn configured_fallback(paths: &PiPaths, project: &Path) -> Option<ModelRoute> {
    ModelPresets::for_project(paths, project)
        .ok()?
        .load_fallback()
        .ok()
        .flatten()
}

fn strip_foreign_reasoning(messages: &mut [AgentMessage], route: &ResolvedModel) {
    for message in messages {
        if let AgentMessage::Assistant {
            api,
            provider,
            model,
            content,
            ..
        } = message
        {
            if *api != route.api || *provider != route.provider || *model != route.id {
                content.retain(|part| !matches!(part, AssistantContentPart::Thinking { .. }));
            }
        }
    }
}

async fn resolve_fallback(
    paths: &PiPaths,
    project: &Path,
    cwd: &Path,
    expected: &ModelRoute,
    primary: &ResolvedModel,
    context: Option<&FallbackContext>,
) -> Option<(ResolvedModel, Option<String>)> {
    if (expected.provider == primary.provider && expected.model_id == primary.id)
        || configured_fallback(paths, project).as_ref() != Some(expected)
    {
        return None;
    }
    check_fallback_scope(paths, project, cwd, expected)?;
    let models_cfg = load_models_config(&paths.models_path()).ok()?;
    let providers = build_resolved_providers(&models_cfg);
    let model = expected.resolve(&providers)?.clone();
    let url = reqwest::Url::parse(&model.base_url).ok()?;
    if context.is_some_and(|context| !context.can_switch(primary, &model))
        || !matches!(url.scheme(), "https" | "http")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let auth_path = paths.auth_path();
    let mut api_key = None;
    if model.auth_header != Some(false) {
        let auth_store = AuthStore::load(&auth_path).ok()?;
        let expired = matches!(auth_store.entries.get(&model.provider), Some(AuthCredential::Oauth {
            expires_at: Some(expires_at), ..
        }) if *expires_at <= chrono::Utc::now().timestamp());
        api_key = refresh_oauth_if_expired(&auth_path, &model.provider)
            .await
            .or_else(|| {
                (!expired)
                    .then(|| {
                        auth_store
                            .resolve_api_key(&model.provider, &models_cfg)
                            .map(|(key, _)| key)
                    })
                    .flatten()
            });
        if api_key.is_none() && !matches!(url.host_str(), Some("localhost" | "127.0.0.1")) {
            return None;
        }
    }
    check_fallback_scope(paths, project, cwd, expected)?;
    (configured_fallback(paths, project).as_ref() == Some(expected)).then_some((model, api_key))
}

fn check_fallback_scope(
    paths: &PiPaths,
    project: &Path,
    cwd: &Path,
    route: &ModelRoute,
) -> Option<()> {
    let global = load_settings(&paths.global_settings_path()).ok()?;
    let allows = |settings: &PiSettings| {
        is_model_enabled(
            settings.enabled_models.as_deref(),
            &route.provider,
            &route.model_id,
        )
    };
    if !allows(&global) {
        return None;
    }
    for scope in [project, cwd] {
        if !allows(
            &load_project_settings(paths, scope)
                .ok()?
                .unwrap_or_default(),
        ) {
            return None;
        }
        if project == cwd {
            break;
        }
    }
    Some(())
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
    providers: Arc<ProviderRegistry>,
    session_arc: Arc<tokio::sync::Mutex<SessionManager>>,
    session_id: String,
    options: AgentRunOptions,
    cancel: CancellationToken,
    sink: EventSink,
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
    let mut cache = TurnConfigCache::default();
    let Ok(setup) = resolve_turn_llm_setup(&session_arc, &options, &mut cache, true).await else {
        return;
    };

    let provider = providers.get(setup.model.api);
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
    manager: &McpManager,
    tool: &McpCatalogTool,
    args: serde_json::Value,
    cancel: CancellationToken,
) -> ToolExecutionOutput {
    match manager.execute_advertised_tool(tool, args, cancel).await {
        Ok(output) => truncate_mcp_tool_output(output),
        Err(error) => error_tool_output(format!(
            "MCP tool `{}` failed: {error}",
            tool.definition.name
        )),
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
    initial: InitialUserMessage,
    handle: &ActiveRunHandle,
    options: &AgentRunOptions,
    channel: &EventSink,
    used_fallback: &mut bool,
) -> AppResult<bool> {
    match initial {
        InitialUserMessage::Saved(entry) => emit_saved_user_message(channel, *entry),
        InitialUserMessage::New(initial_user_msg) => {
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
    }

    let registry = Arc::clone(&state.providers);
    let (session_id, persist_session) = {
        let mgr = session_arc.lock().await;
        (mgr.header.id.clone(), mgr.persist)
    };
    let file_rewind_dir = (persist_session && options.subagent_meta.is_none()).then(|| {
        let paths = PiPaths::resolve_with_dir(options.agent_dir_override.as_deref());
        crate::session::file_rewind::record_directory(&paths.file_rewind_dir(), &session_id)
    });
    type SystemPromptCacheKey = (
        PathBuf,
        Option<ProjectTrust>,
        Option<String>,
        Option<Vec<String>>,
        Option<String>,
        Option<String>,
        String,
        String,
    );
    let mut cached_system_key: Option<SystemPromptCacheKey> = None;
    let mut cached_system_prompt = String::new();
    let mut mcp_discovery = Discovery::default();
    let mcp_manager = options.mcp_manager.as_deref();
    let project_mcp = if let Some(manager) = mcp_manager.filter(|_| !options.non_interactive) {
        let cwd = PathBuf::from(&session_arc.lock().await.header.cwd);
        let paths = PiPaths::resolve_with_dir(options.agent_dir_override.as_deref());
        manager.for_project(&paths, &cwd)
    } else {
        None
    };
    let project_mcp = project_mcp.as_ref();
    let mut turn_index = 0usize;
    let mut turn_config_cache = TurnConfigCache::default();
    let mut progress_tracker = ProgressTracker::default();
    let mut active_fallback = None;
    let mut pending_switch = None;
    let mut stale_timeline_steps: u32 = 0;
    let mut last_failed_call: Option<(String, serde_json::Value, u32)> = None;
    struct ReportContext {
        snapshot: ReportSnapshot,
        mcp_tools: Vec<McpCatalogTool>,
    }
    let report_snapshot_slot: Arc<tokio::sync::RwLock<Option<ReportContext>>> =
        Arc::new(tokio::sync::RwLock::new(None));
    type ReportRoute = (
        Arc<dyn crate::llm::LlmProvider>,
        ResolvedModel,
        Option<String>,
        PiSettings,
        Option<String>,
        Option<ProjectTrust>,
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
        let paths = PiPaths::resolve_with_dir(options.agent_dir_override.as_deref());
        let mcp = options.mcp_manager.clone();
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
                let Some((prov, mdl, key, cfg, app_loc, trust)) = route_opt else {
                    continue;
                };
                if let Some(trust) = trust
                    .as_ref()
                    .filter(|trust| trust.trusted_root().is_some())
                {
                    let cwd = PathBuf::from(&sess_arc.lock().await.header.cwd);
                    if !trust.still_trusted(&paths, &cwd) {
                        continue;
                    }
                }
                let snap = snap_slot.read().await.as_ref().map(|context| {
                    let mut snap = context.snapshot.clone();
                    let config = mcp
                        .as_ref()
                        .filter(|_| !context.mcp_tools.is_empty())
                        .and_then(|manager| load_mcp_config(manager.config_path()).ok());
                    snap.tools.retain(|definition| {
                        if definition.name == discovery::SEARCH_TOOL {
                            return false;
                        }
                        if mcp_resources::is_tool(&definition.name) {
                            return false;
                        }
                        if !definition.name.starts_with("mcp__") {
                            return true;
                        }
                        config.as_ref().is_some_and(|config| {
                            context.mcp_tools.iter().any(|tool| {
                                tool.definition.name == definition.name
                                    && tool.current_exposure(config) == Some(tool.exposure)
                            })
                        })
                    });
                    snap
                });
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

        // 1. Load settings, models, auth, and build LLM context (reusing unchanged config snapshots)
        let TurnLlmSetup {
            paths,
            cwd,
            project,
            project_trust,
            settings,
            resolved_providers,
            auth_store,
            mut context_build,
            mut api_key,
            mut model,
        } = resolve_turn_llm_setup(
            session_arc,
            options,
            &mut turn_config_cache,
            active_fallback.is_none(),
        )
        .await?;
        let progress_cfg = settings.progress_rules.clone().unwrap_or_default();
        // Only the root agent advises the user directly; delegated agents report to
        // their parent, so the section's `ask_user` guidance would be wrong there.
        let progress_text = if options.subagent_meta.is_none() {
            progress_cfg.effective_text()
        } else {
            String::new()
        };

        if let Some((route, endpoint, api)) = &active_fallback {
            let resolved = tokio::select! {
                biased;
                _ = handle.cancel.cancelled() => return Ok(true),
                resolved = resolve_fallback(&paths, &project, &cwd, route, &model, None) => resolved,
            };
            (model, api_key) = resolved.filter(|(active_model, _)| &active_model.base_url == endpoint && active_model.api == *api).ok_or_else(|| {
                AppError::Config("The active fallback route is no longer available. Start a new turn to use the primary model.".into())
            })?;
        }
        let mut provider = registry.get(model.api);
        let mut fallback_candidate = (turn_index == 1
            && options.subagent_meta.is_none()
            && options.api_key_override.is_none())
        .then(|| configured_fallback(&paths, &project))
        .flatten();

        if let Some(ref mandate) = options.mandate {
            mandate.verify_trust(&paths, &cwd)?;
        }

        let raw_tool_selection = options
            .tools_override
            .clone()
            .or_else(|| settings.default_tools.clone());
        let raw_tool_selection = match &options.mandate {
            Some(mandate) => {
                let allowed = mandate.effective_tools();
                Some(match raw_tool_selection {
                    Some(existing) => existing
                        .into_iter()
                        .filter(|name| allowed.iter().any(|a| a.eq_ignore_ascii_case(name.trim())))
                        .collect(),
                    None => allowed,
                })
            }
            None => raw_tool_selection,
        };
        let mandate_read_only = options.mandate.as_ref().is_some_and(|m| m.is_read_only());
        let workspace_read_only = options.workspace_read_only || mandate_read_only;
        let web_search_enabled = !workspace_read_only
            && options.mandate.is_none()
            && settings.web_search.as_ref().is_none_or(|w| w.is_enabled());
        let effective_tool_selection = if web_search_enabled {
            raw_tool_selection
        } else {
            let base: Vec<String> = raw_tool_selection.unwrap_or_else(|| {
                crate::tools::ALL_BUILTIN_TOOL_NAMES
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect()
            });
            Some(
                base.into_iter()
                    .filter(|name| {
                        !matches!(
                            name.trim().to_ascii_lowercase().as_str(),
                            "web_search" | "web_fetch"
                        )
                    })
                    .collect(),
            )
        };
        let fallback_auth_store;
        let auth_for_web_search = match auth_store.as_ref() {
            Some(store) => Some(store),
            None => {
                fallback_auth_store = turn_config_cache.load_auth(&paths.auth_path()).ok();
                fallback_auth_store.as_ref()
            }
        };
        let web_search_runtime = crate::tools::web::WebSearchRuntimeConfig::from_settings_and_auth(
            settings.web_search.as_ref(),
            auth_for_web_search,
        );
        let tools_impl = Arc::new(tools_for_selection(effective_tool_selection.as_deref()));
        let allow_special_tools = !workspace_read_only
            && options.mandate.is_none()
            && effective_tool_selection
                .as_ref()
                .is_none_or(|s| !s.is_empty());
        let perm_mode = options
            .permission_mode_override
            .as_deref()
            .or(settings.permission_mode.as_deref())
            .unwrap_or("full")
            .trim()
            .to_ascii_lowercase();
        let read_only = workspace_read_only
            || matches!(perm_mode.as_str(), "readonly" | "read_only" | "read-only");
        let allow_outside_workspace = perm_mode == "full" && options.mandate.is_none();
        let mcp_catalog = if let Some(manager) =
            mcp_manager.filter(|_| allow_special_tools && !context_build.plan_mode && !read_only)
        {
            let (mut global, project) = tokio::select! {
                _ = handle.cancel.cancelled() => return Ok(true),
                catalogs = async { tokio::join!(manager.catalog(), async {
                    if let Some(project) = project_mcp { project.catalog().await } else { Default::default() }
                }) } => catalogs,
            };
            for (name, tool) in project {
                global.entry(name).or_insert(tool);
            }
            global
        } else {
            BTreeMap::new()
        };
        let (mcp_resource_servers, project_resource_servers) = if let Some(manager) = mcp_manager
            .filter(|_| allow_special_tools && (perm_mode != "confirm" || !options.non_interactive))
        {
            tokio::select! {
                _ = handle.cancel.cancelled() => return Ok(true),
                servers = async { tokio::join!(manager.resource_servers(), async {
                    if let Some(project) = project_mcp { project.resource_servers().await } else { Default::default() }
                }) } => servers,
            }
        } else {
            Default::default()
        };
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
        let app_locale = turn_config_cache.load_locale(&paths.ui_prefs_path());
        let current_depth = options
            .subagent_meta
            .as_ref()
            .map_or(0, |m| m.delegation_depth);
        let max_depth = sub_cfg.effective_max_depth();
        let include_goal_tools = options.include_goal_tools && allow_special_tools;
        let include_subagent_tools = subagent_enabled && allow_special_tools;
        let can_delegate_subagent = include_subagent_tools && current_depth < max_depth;
        let allow_user_questions = allow_special_tools
            && !options.non_interactive
            && options.subagent_meta.is_none()
            && channel.is_tauri();
        let mut turn_tools = tool_definitions_for_run_with_delegation(
            effective_tool_selection.as_deref(),
            include_goal_tools,
            include_subagent_tools,
            sub_cfg.allows_model_selection(),
            can_delegate_subagent,
        );
        if allow_user_questions {
            turn_tools.push(user_question::definition());
        }
        if allow_special_tools {
            // Keep the plan review tool registered; Plan Mode is checked again at execution.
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

        let rules_fp = crate::resources::rules::active_rules_cache_fingerprint(
            &paths,
            &cwd,
            project_trust.as_ref(),
            Some(&context_build.rules),
            settings.custom_rules.as_ref(),
        );
        // Keep base system prompt bytes stable across turns unless cwd, shell override, tool selection, CLI prompt overrides, or hot rules changed
        let sys_key: SystemPromptCacheKey = (
            cwd.clone(),
            project_trust.clone(),
            settings.shell_path.clone(),
            effective_tool_selection.clone(),
            options.custom_system_prompt.clone(),
            options.append_system_prompt.clone(),
            rules_fp,
            progress_text.clone(),
        );
        if cached_system_key.as_ref() != Some(&sys_key) {
            cached_system_prompt = if workspace_read_only {
                if effective_tool_selection
                    .as_ref()
                    .is_some_and(|tools| tools.is_empty())
                {
                    "Respond concisely using only the supplied context. No filesystem, shell, or web tools are available for this run.".into()
                } else {
                    "You are a read-only workspace assistant. Use read, ls, find and grep to inspect this workspace. Use workspace-relative paths. Do not claim to run commands or modify files.".into()
                }
            } else {
                build_system_prompt_for_trust(
                    &paths,
                    &cwd,
                    project_trust.as_ref(),
                    SystemPromptOptions {
                        shell_override: settings.shell_path.as_deref(),
                        selected_tools: effective_tool_selection.as_deref(),
                        custom_system_prompt: options.custom_system_prompt.as_deref(),
                        append_system_prompt: options.append_system_prompt.as_deref(),
                        session_rules: Some(&context_build.rules),
                        custom_rules: settings.custom_rules.as_ref(),
                    },
                )
            };
            cached_system_key = Some(sys_key);
        }
        let system_prompt = &cached_system_prompt;
        let (self_name, parent_name) = match &options.subagent_meta {
            Some(meta) => (meta.self_name.as_str(), Some(meta.parent_name.as_str())),
            None => (ROOT_AGENT_NAME, None),
        };
        let active_model_route = format!("{}/{}", model.provider, model.id);
        let mut system_prompt = apply_subagent_turn_guidance(
            system_prompt,
            &SubagentTurnGuidance {
                delegation_enabled: include_subagent_tools,
                delegation_tools: if can_delegate_subagent {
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
                active_model_route: Some(active_model_route.as_str()),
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
        // Process discipline is a user preference: it is rendered on every request so
        // conversation compaction can never summarize the rule away.
        if !progress_text.is_empty() {
            system_prompt.push_str("\n\n");
            system_prompt.push_str(&progress_text);
        }
        if let Some(ref mandate) = options.mandate {
            system_prompt.push_str("\n\n");
            system_prompt.push_str(&mandate.prompt_section());
            if workspace_read_only {
                if let Some(extra) = options
                    .append_system_prompt
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    system_prompt.push_str("\n\n");
                    system_prompt.push_str(extra);
                }
            }
        }

        // 2. Check Auto-Compaction before LLM call
        let comp_cfg = settings.compaction.clone().unwrap_or_default();
        let keep_recent = keep_recent_tokens(&model, &settings);
        if comp_cfg.enabled.unwrap_or(true) {
            let reserve = comp_cfg.reserve_tokens.unwrap_or(16_384);
            let est = context_build.estimated_tokens;
            if model.context_window > reserve && est > model.context_window - reserve {
                fallback_candidate = None;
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
                                context_build = mgr.build_llm_context(&settings);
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

        // Progress discipline: one reminder per silent run, injected as transient
        // user context so it never pollutes the persisted conversation.
        let progress_reminder = progress_tracker.take_reminder(&progress_cfg);

        // 3. Call LLM with retry & overflow recovery loop
        let retry_policy = resolve_provider_retry(
            &resolved_providers,
            &model.provider,
            settings.retry.as_ref(),
        );
        let max_attempts = if retry_policy.enabled {
            retry_policy.max_retries.saturating_add(1)
        } else {
            1
        };

        let pending_entry_id = crate::session::manager::short_id();
        let mut attempt = 0u32;
        let mut overflow_recovered = false;
        let mut switched_this_turn = false;

        let (
            assistant_msg,
            mcp_search_advertised,
            advertised_mcp,
            advertised_resources,
            advertised_project_resources,
        ) = loop {
            attempt += 1;
            if handle.cancel.is_cancelled() {
                return Ok(true);
            }
            if project_trust
                .as_ref()
                .is_some_and(|trust| !trust.still_trusted(&paths, &cwd))
            {
                return Err(AppError::Config("Project trust changed during the run. Start a new turn to use the current trust settings.".into()));
            }
            let mut request_tools = turn_tools.clone();
            fn available_resources(
                manager: Option<&McpManager>,
                servers: &crate::mcp::manager::ResourceServers,
            ) -> crate::mcp::manager::ResourceServers {
                manager
                    .map(|manager| {
                        servers
                            .iter()
                            .filter(|(id, connection)| {
                                manager.check_resource_route(id, connection).is_ok()
                            })
                            .map(|(id, connection)| (id.clone(), Arc::clone(connection)))
                            .collect()
                    })
                    .unwrap_or_default()
            }
            let advertised_resources = available_resources(mcp_manager, &mcp_resource_servers);
            let advertised_project_resources =
                available_resources(project_mcp, &project_resource_servers);
            if !advertised_resources.is_empty() || !advertised_project_resources.is_empty() {
                request_tools.extend(mcp_resources::definitions());
            }
            let (mcp_search, advertised_mcp) = if mcp_catalog.is_empty() || context_build.plan_mode
            {
                (false, Default::default())
            } else {
                let global = mcp_manager.and_then(|manager| manager.load_configuration().ok());
                let project = project_mcp.and_then(|manager| manager.load_configuration().ok());
                mcp_discovery.advertised(&mcp_catalog, |tool| {
                    let current = if tool.project { &project } else { &global };
                    current
                        .as_ref()
                        .is_some_and(|config| tool.current_exposure(config) == Some(tool.exposure))
                })
            };
            if mcp_search {
                request_tools.push(discovery::search_definition());
            }
            for exposure in [McpToolExposure::Direct, McpToolExposure::Deferred] {
                request_tools.extend(
                    advertised_mcp
                        .values()
                        .filter(|tool| tool.exposure == exposure)
                        .map(|tool| (*tool.definition).clone()),
                );
            }

            let mut req_messages = context_build.llm_messages.clone();
            strip_foreign_reasoning(&mut req_messages, &model);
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

            if let Some(reminder) = progress_reminder.as_deref() {
                append_transient_user_reminder(&mut req_messages, reminder.to_string());
            }

            // A stored level the active model no longer advertises is clamped to the nearest
            // supported tier instead of silently sending an effort the provider rejects.
            let effective_thinking = model.clamp_thinking_level(context_build.thinking_level);

            if options.subagent_meta.is_none() && timeline_enabled {
                stale_timeline_steps = stale_timeline_steps.saturating_add(1);
                if tl_cfg.is_reports_enabled() && fallback_candidate.is_none() {
                    *report_route_slot.write().await = Some((
                        Arc::clone(&provider),
                        model.clone(),
                        api_key.clone(),
                        settings.clone(),
                        app_locale.clone(),
                        project_trust.clone(),
                    ));
                    *report_snapshot_slot.write().await = Some(ReportContext {
                        snapshot: ReportSnapshot {
                            messages: req_messages.clone(),
                            system_prompt: system_prompt.clone(),
                            tools: request_tools.clone(),
                            thinking_level: effective_thinking,
                            thinking_budgets: settings.thinking_budgets.clone().unwrap_or_default(),
                            tool_count: context_build.timeline_state.tool_count,
                            seq: context_build.timeline_state.tool_count,
                            time: chrono::Utc::now().timestamp_millis(),
                        },
                        mcp_tools: advertised_mcp
                            .values()
                            .filter(|tool| !tool.project)
                            .map(|tool| (**tool).clone())
                            .collect(),
                    });
                }
            }

            let req = LlmRequest {
                model: model.clone(),
                api_key: api_key.clone(),
                system_prompt: system_prompt.clone(),
                messages: req_messages,
                tools: request_tools,
                thinking_level: effective_thinking,
                thinking_budgets: settings.thinking_budgets.clone().unwrap_or_default(),
                max_tokens_override: None,
                extra_headers: HashMap::new(),
                session_id: Some(session_id.clone()),
            };
            let fallback_context = fallback_candidate.as_ref().map(|_| {
                FallbackContext::of(
                    &req,
                    &context_build.llm_messages,
                    context_build.estimated_tokens,
                )
            });
            if active_fallback.is_some()
                && !FallbackContext::of(
                    &req,
                    &context_build.llm_messages,
                    context_build.estimated_tokens,
                )
                .fits(&model)
            {
                return Err(AppError::Config("The active fallback model cannot handle this context. Start a new turn to use the primary model.".into()));
            }

            session_arc.lock().await.sync_session_log()?;
            if handle.cancel.is_cancelled() {
                return Ok(true);
            }
            if let Some((route, _, _)) = &active_fallback {
                if configured_fallback(&paths, &project).as_ref() != Some(route)
                    || check_fallback_scope(&paths, &project, &cwd, route).is_none()
                    || project_trust
                        .as_ref()
                        .is_some_and(|trust| !trust.still_trusted(&paths, &cwd))
                {
                    return Err(AppError::Config("The active fallback route is no longer available. Start a new turn to use the primary model.".into()));
                }
                if let Some(from) = pending_switch.take() {
                    channel.send(AgentStreamEvent::ModelFallback {
                        from,
                        to: route.clone(),
                    });
                    *used_fallback = true;
                }
            }
            let (tx, mut rx) = mpsc::unbounded_channel();
            let prov_clone = Arc::clone(&provider);
            let stream_cancel = handle.cancel.child_token();
            let cancel_clone = stream_cancel.clone();
            let stream_task =
                tokio::spawn(async move { prov_clone.stream(req, tx, cancel_clone).await });

            channel.send(AgentStreamEvent::MessageStart {
                entry_id: pending_entry_id.clone(),
                role: "assistant".to_string(),
            });

            let raw_outcome = collect_stream_events(&mut rx, &model, channel, &handle.cancel).await;
            // Cancel the provider HTTP task if collect_stream_events returned early (e.g. idle timeout).
            stream_cancel.cancel();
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
                    if handle.cancel.is_cancelled() {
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
                    break (
                        msg,
                        mcp_search,
                        advertised_mcp,
                        advertised_resources,
                        advertised_project_resources,
                    );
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
                        && !switched_this_turn
                        && !emitted_output
                        && is_context_overflow_error(&message)
                        && comp_cfg.enabled.unwrap_or(true)
                    {
                        fallback_candidate = None;
                        overflow_recovered = true;
                        let emergency_keep = overflow_keep_recent_tokens(&model, keep_recent);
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
                                        context_build = mgr.build_llm_context(&settings);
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
                    if retryable && !emitted_output && !switched_this_turn && attempt < max_attempts
                    {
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
                    if retryable && !emitted_output && !is_context_overflow_error(&message) {
                        if let (Some(route), Some(context)) =
                            (fallback_candidate.take(), fallback_context)
                        {
                            let resolved = tokio::select! {
                                biased;
                                _ = handle.cancel.cancelled() => return Ok(true),
                                resolved = resolve_fallback(&paths, &project, &cwd, &route, &model, Some(&context)) => resolved,
                            };
                            if let Some((next_model, next_key)) = resolved {
                                if handle.cancel.is_cancelled() {
                                    return Ok(true);
                                }
                                if project_trust
                                    .as_ref()
                                    .is_some_and(|trust| !trust.still_trusted(&paths, &cwd))
                                {
                                    return Err(AppError::Config("Project trust changed during the run. Start a new turn to use the current trust settings.".into()));
                                }
                                pending_switch = Some(ModelRoute {
                                    provider: model.provider.clone(),
                                    model_id: model.id.clone(),
                                });
                                active_fallback =
                                    Some((route, next_model.base_url.clone(), next_model.api));
                                model = next_model;
                                api_key = next_key;
                                provider = registry.get(model.api);
                                switched_this_turn = true;
                                continue;
                            }
                        }
                    }
                    return Err(AppError::Llm(message));
                }
            }
        };

        let (tool_calls, usage_opt, stop_reason, step_silent) = match &assistant_msg {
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
                    assistant_step_is_silent(content),
                )
            }
            _ => (Vec::new(), None, StopReason::Stop, false),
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
            let saved = mgr.append_payload(SessionPayload::Message {
                message: assistant_msg,
            })?;
            if !tool_calls.is_empty() {
                mgr.sync_session_log()?;
            }
            saved
        };
        channel.send(AgentStreamEvent::MessageEnd {
            entry_id: saved_assistant.id.clone(),
            usage: usage_opt,
            stop_reason: stop_reason.clone(),
            api: assistant_api,
            provider: assistant_provider,
            model_id: assistant_model_id,
        });
        if stop_reason == StopReason::Error {
            return Err(AppError::Llm("Model ended the turn with an error".into()));
        }

        // Progress discipline: every step is recorded so a narration that ends the
        // turn also resets the counter (goal continuation and queued follow-ups
        // re-enter the loop and must not inherit a stale silent run). Only a batch
        // of tool calls can then be denied, so the model must narrate before it can
        // retry. Delegated agents and `ask_user` batches are exempt: a child reports
        // to its parent, and asking the human is not a progress step.
        if !handle.cancel.is_cancelled() {
            progress_tracker.record_step(step_silent, !tool_calls.is_empty());
        }
        if !tool_calls.is_empty() && !handle.cancel.is_cancelled() {
            let gate_applicable = options.subagent_meta.is_none()
                && tool_calls.iter().all(|(_, name, _)| !is_gate_exempt(name));
            if gate_applicable && progress_tracker.should_gate(&progress_cfg) {
                let message = progress_cfg.effective_gate_message();
                for (tc_id, tc_name, _) in &tool_calls {
                    persist_and_emit_tool_result(
                        session_arc,
                        channel,
                        tc_id,
                        tc_name,
                        0,
                        error_tool_output(message.clone()),
                    )
                    .await?;
                }
                progress_tracker.mark_gated();
                session_arc.lock().await.sync_session_log()?;
                continue;
            }
        }

        // 4. Execute tool calls if any
        if options.mandate.is_some()
            && effective_tool_selection
                .as_ref()
                .is_some_and(|tools| tools.is_empty())
            && !tool_calls.is_empty()
        {
            return Err(AppError::Tool(
                "Model emitted unexpected tool calls under a NoTools ExecutionMandate.".into(),
            ));
        }
        if tool_calls.is_empty() {
            if stop_reason == StopReason::Aborted || handle.cancel.is_cancelled() {
                return Ok(true);
            }
            // Drain any queued steering messages first so mid-run user redirections are never lost
            // when a turn ends with text only.
            if apply_queued_input(session_arc, handle, channel, "steer").await? {
                continue;
            }

            let is_root = options.subagent_meta.is_none();
            if drain_subagent_inbox(session_arc, &session_id, handle, channel, is_root).await? > 0 {
                continue;
            }

            if stop_reason == StopReason::Aborted || handle.cancel.is_cancelled() {
                return Ok(true);
            }

            // Wait for active descendant subagents or auto-promoted background jobs to settle before finishing.
            let mut woke_with_input = false;
            while state.subagents.has_active_children(&session_id)
                || state.jobs.has_active_wake_jobs(&session_id, &handle.run_id)
            {
                if handle.cancel.is_cancelled() {
                    return Ok(true);
                }
                let notified = handle.inbox_notify.notified();
                tokio::pin!(notified);
                if handle.has_pending_subagent_or_steer()
                    || (!state.subagents.has_active_children(&session_id)
                        && !state.jobs.has_active_wake_jobs(&session_id, &handle.run_id))
                {
                    if drain_wake_inboxes(
                        session_arc,
                        &session_id,
                        &state.jobs,
                        handle,
                        channel,
                        is_root,
                    )
                    .await?
                        > 0
                    {
                        woke_with_input = true;
                        break;
                    }
                    if apply_queued_input(session_arc, handle, channel, "steer").await?
                        || apply_queued_input(session_arc, handle, channel, "followUp").await?
                    {
                        woke_with_input = true;
                        break;
                    }
                    if !state.subagents.has_active_children(&session_id)
                        && !state.jobs.has_active_wake_jobs(&session_id, &handle.run_id)
                    {
                        break;
                    }
                }
                tokio::select! {
                    _ = handle.cancel.cancelled() => {
                        return Ok(true);
                    }
                    _ = &mut notified => {
                        if drain_wake_inboxes(session_arc, &session_id, &state.jobs, handle, channel, is_root)
                            .await?
                            > 0
                        {
                            woke_with_input = true;
                            break;
                        }
                        if apply_queued_input(session_arc, handle, channel, "steer").await?
                            || apply_queued_input(session_arc, handle, channel, "followUp").await?
                        {
                            woke_with_input = true;
                            break;
                        }
                    }
                }
            }
            if woke_with_input {
                continue;
            }
            if drain_wake_inboxes(
                session_arc,
                &session_id,
                &state.jobs,
                handle,
                channel,
                is_root,
            )
            .await?
                > 0
            {
                continue;
            }

            // Check Follow-up queue
            if apply_queued_input(session_arc, handle, channel, "steer").await?
                || apply_queued_input(session_arc, handle, channel, "followUp").await?
            {
                continue;
            }

            // DeepSeek Harness Goal Mode automatic round continuation
            if options.include_goal_tools
                && stop_reason != StopReason::Aborted
                && !context_build.plan_mode
            {
                let mut mgr = session_arc.lock().await;
                let fresh_goal = mgr.active_goal_state();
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

        let question_index = tool_calls
            .iter()
            .position(|(_, name, _)| name == user_question::TOOL_NAME);

        let mut steered = false;
        let mut tc_idx = 0usize;
        while tc_idx < tool_calls.len() {
            if handle.cancel.is_cancelled() {
                persist_aborted_tool_results(session_arc, channel, &tool_calls[tc_idx..]).await;
                return Ok(true);
            }

            if question_index.is_some_and(|index| index != tc_idx) {
                let (tc_id, tc_name, _) = &tool_calls[tc_idx];
                persist_and_emit_tool_result(
                    session_arc,
                    channel,
                    tc_id,
                    tc_name,
                    0,
                    error_tool_output("Skipped because `ask_user` must be called alone. Review its result before issuing more tool calls.".to_string()),
                )
                .await?;
                tc_idx += 1;
                continue;
            }

            // If user steering is already queued, run one tool at a time so steering interrupts immediately.
            let pending_steer = {
                let mgr = session_arc.lock().await;
                mgr.has_live_input(&handle.run_id, "steer")
            };
            let allow_parallel_write_batch = !pending_steer
                && !workspace_read_only
                && !read_only
                && perm_mode != "confirm"
                && tool_calls[tc_idx..]
                    .first()
                    .is_some_and(|(_, name, _)| is_parallel_file_write_tool(name))
                && tool_calls[tc_idx..]
                    .get(1)
                    .is_some_and(|(_, name, _)| is_parallel_file_write_tool(name))
                && !plan_mode_active(session_arc).await;
            let (batch_kind, batch_len) = if pending_steer {
                (None, 1)
            } else {
                compute_parallel_batch(&tool_calls[tc_idx..], &cwd, allow_parallel_write_batch)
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
                        shell_isolation: settings.shell_isolation.unwrap_or_default(),
                        output_tx: Some(out_tx),
                        allow_outside_workspace,
                        file_rewind: file_rewind_dir
                            .as_ref()
                            .filter(|_| is_parallel_file_write_tool(tc_name))
                            .map(
                                |directory| crate::session::file_rewind::FileRewindRecorder {
                                    directory: directory.clone(),
                                    session_id: session_id.clone(),
                                    call_id: tc_id.clone(),
                                },
                            ),
                        jobs: None,
                        web_search: Some(web_search_runtime.clone()),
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
                let mut completed_batch = Vec::with_capacity(batch_len);
                let mut abort_offset = None;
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
                        abort_offset = Some(offset);
                        break;
                    }
                    let tool_out = match exec_res {
                        Ok(o) => o,
                        Err(e) => error_tool_output(format!("Tool execution failed: {e}")),
                    };
                    completed_batch.push((
                        tc_id,
                        tc_name,
                        &tool_calls[tc_idx + offset].2,
                        duration_ms,
                        tool_out,
                    ));
                }

                persist_and_emit_tool_results_batch(
                    session_arc,
                    channel,
                    &mut last_failed_call,
                    completed_batch,
                    batch_kind == Some(ParallelBatchKind::FileWrite),
                )
                .await?;

                if let Some(offset) = abort_offset {
                    persist_aborted_tool_results(
                        session_arc,
                        channel,
                        &tool_calls[tc_idx + offset..],
                    )
                    .await;
                    return Ok(true);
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
                shell_isolation: settings.shell_isolation.unwrap_or_default(),
                output_tx: Some(out_tx),
                allow_outside_workspace,
                web_search: Some(web_search_runtime.clone()),
                jobs: (tc_name == "bash").then(|| {
                    let context = crate::tools::jobs::JobContext::new(
                        Arc::clone(&state.jobs),
                        session_id.clone(),
                        cwd.clone(),
                        handle.run_id.clone(),
                        options
                            .subagent_meta
                            .as_ref()
                            .map(|meta| (meta.root_session_id.as_str(), meta.self_name.as_str())),
                    )
                    .with_wake_inbox(Arc::clone(&handle.job_wake_inbox))
                    .with_auto_background_secs(settings.effective_bash_auto_background_secs());
                    if persist_session {
                        context.with_receipts(paths.job_receipts_dir())
                    } else {
                        context
                    }
                }),
                file_rewind: file_rewind_dir
                    .as_ref()
                    .filter(|_| matches!(tc_name.as_str(), "write" | "edit"))
                    .map(
                        |directory| crate::session::file_rewind::FileRewindRecorder {
                            directory: directory.clone(),
                            session_id: session_id.clone(),
                            call_id: tc_id.clone(),
                        },
                    ),
            };

            let is_mcp_tool = tc_name.starts_with("mcp__");
            let mcp_target = advertised_mcp
                .get(tc_name.as_str())
                .copied()
                .and_then(|tool| {
                    (if tool.project {
                        project_mcp
                    } else {
                        mcp_manager
                    })
                    .map(|manager| (manager, tool))
                });
            // MCP annotations are untrusted hints from the server; treat every MCP
            // tool as mutating for local permission policy.
            let is_mutating_tool =
                matches!(tc_name.as_str(), "write" | "edit" | "bash") || is_mcp_tool;

            let malformed_json_err = tc_args
                .get("__pragent_json_error")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());

            let exec_res = if options.workspace_read_only
                && !WORKSPACE_READ_TOOLS.contains(&tc_name.as_str())
            {
                Ok(error_tool_output(
                    "This tool is unavailable in the read-only workspace session.".into(),
                ))
            } else if let Some(parse_err) = malformed_json_err {
                Ok(error_tool_output(format!(
                    "Malformed JSON arguments for tool `{tc_name}`: {parse_err}. Re-emit valid JSON matching the tool parameters schema."
                )))
            } else if tc_name == discovery::SEARCH_TOOL {
                let result = if mcp_search_advertised && !plan_mode_active(session_arc).await {
                    let global = mcp_manager.and_then(|manager| manager.load_configuration().ok());
                    let project = project_mcp.and_then(|manager| manager.load_configuration().ok());
                    mcp_discovery.search(
                        &mcp_catalog,
                        |tool| {
                            let current = if tool.project { &project } else { &global };
                            current.as_ref().is_some_and(|config| {
                                tool.current_exposure(config) == Some(tool.exposure)
                            })
                        },
                        tc_args,
                    )
                } else {
                    Err("MCP tool discovery is unavailable in this request.".into())
                };
                Ok(match result {
                    Ok(text) => ToolExecutionOutput {
                        content: vec![ToolResultContentPart::Text { text }],
                        is_error: false,
                        details: None,
                    },
                    Err(error) => error_tool_output(error),
                })
            } else if mcp_resources::is_tool(tc_name) {
                let request = ResourceAction::parse(tc_name, tc_args).and_then(|action| {
                    if advertised_resources.is_empty() && advertised_project_resources.is_empty() {
                        return Err("MCP resource access is unavailable in this request.".into());
                    }
                    let mut project_url = None;
                    if let Some(server) = action.server() {
                        let (manager, connection) = mcp_manager
                            .zip(advertised_resources.get(server))
                            .or_else(|| {
                                let connection = advertised_project_resources.get(server)?;
                                project_url = connection.config.url.as_deref();
                                project_mcp.zip(Some(connection))
                            })
                            .ok_or("That MCP resource server is not available in this request.")?;
                        manager.check_resource_route(server, connection)?;
                    }
                    Ok((project_url, action))
                });
                match request {
                    Err(error) => Ok(error_tool_output(error)),
                    Ok((project_url, action)) => {
                        let approval = if (perm_mode == "confirm" || project_url.is_some())
                            && action.server().is_some()
                        {
                            check_tool_approval(
                                tc_id,
                                tc_name,
                                tc_args,
                                handle,
                                channel,
                                options.non_interactive,
                                project_url,
                            )
                            .await
                        } else {
                            Ok(None)
                        };
                        match approval {
                            Ok(None) => tokio::select! {
                                biased;
                                _ = handle.cancel.cancelled() => Err(AppError::Aborted),
                                result = action.execute(mcp_manager, project_mcp, &advertised_resources, &advertised_project_resources) => Ok(match result {
                                    Ok(parts) => ToolExecutionOutput {
                                        content: parts.into_iter().map(|text| ToolResultContentPart::Text { text }).collect(),
                                        is_error: false,
                                        details: None,
                                    },
                                    Err(error) => error_tool_output(error),
                                }),
                            },
                            Ok(Some(output)) => Ok(output),
                            Err(error) => Err(error),
                        }
                    }
                }
            } else if is_mutating_tool {
                let plan_denial = || {
                    error_tool_output(format!(
                        "Blocked by Plan Mode: `{tc_name}` cannot run before plan approval."
                    ))
                };
                let denied = if plan_mode_active(session_arc).await {
                    Ok(Some(plan_denial()))
                } else if read_only {
                    Ok(Some(error_tool_output(format!(
                        "Blocked by Read-Only permission policy: `{tc_name}` is disabled in Read-Only mode."
                    ))))
                } else if is_mcp_tool
                    && !mcp_target.is_some_and(|(manager, tool)| {
                        manager.load_configuration().ok().is_some_and(|config| {
                            tool.current_exposure(&config) == Some(tool.exposure)
                        })
                    })
                {
                    Ok(Some(error_tool_output(format!(
                        "MCP tool `{tc_name}` is unavailable for this request. Search with `mcp_search` if it is available, then use the tool on a later request."
                    ))))
                } else if perm_mode == "confirm" || mcp_target.is_some_and(|(_, tool)| tool.project)
                {
                    check_tool_approval(
                        tc_id,
                        tc_name,
                        tc_args,
                        handle,
                        channel,
                        options.non_interactive,
                        mcp_target.and_then(|(_, tool)| tool.project_url()),
                    )
                    .await
                } else {
                    Ok(None)
                };
                match denied {
                    Ok(Some(out)) => Ok(out),
                    Err(err) => Err(err),
                    Ok(None) => {
                        if (perm_mode == "confirm"
                            || mcp_target.is_some_and(|(_, tool)| tool.project))
                            && plan_mode_active(session_arc).await
                        {
                            Ok(plan_denial())
                        } else if handle.cancel.is_cancelled() {
                            Err(AppError::Aborted)
                        } else if let Some((manager, tool)) = mcp_target {
                            Ok(execute_mcp_tool(
                                manager,
                                tool,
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
                }
            } else if tc_name == user_question::TOOL_NAME {
                if allow_user_questions {
                    user_question::ask(tc_args, handle, channel).await
                } else {
                    Ok(error_tool_output(
                        "`ask_user` is unavailable: this run has no enabled desktop answer channel.".to_string(),
                    ))
                }
            } else if tc_name == "exit_plan_mode" {
                if !plan_mode_active(session_arc).await {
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
                            assistant_entry_id: &saved_assistant.id,
                            tool_call_id: tc_id,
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
                } else if !can_delegate_subagent
                    && matches!(
                        tc_name.as_str(),
                        "subagent" | "subagent_fork" | "list_subagent_models"
                    )
                {
                    Ok(error_tool_output(format!(
                        "DEPTH_EXCEEDED: `{tc_name}` is unavailable because delegation depth {current_depth} has reached maxDepth {max_depth}"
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
            let mut tool_out = match exec_res {
                Ok(o) => o,
                Err(AppError::Aborted) => {
                    persist_aborted_tool_results(session_arc, channel, &tool_calls[tc_idx..]).await;
                    return Ok(true);
                }
                Err(e) => error_tool_output(format!("Tool execution failed: {e}")),
            };
            annotate_repeated_tool_failure(&mut last_failed_call, tc_name, tc_args, &mut tool_out);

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
        if drain_wake_inboxes(
            session_arc,
            &session_id,
            &state.jobs,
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

// 只沿当前分支回溯到最近的模式切换，避免在派发工具时重建整个模型上下文。
async fn plan_mode_active(session_arc: &tokio::sync::Mutex<SessionManager>) -> bool {
    let mgr = session_arc.lock().await;
    let mut current = mgr.active_leaf_id.as_ref();
    for _ in 0..mgr.entries.len() {
        let Some(entry) = current
            .and_then(|id| mgr.index_by_id.get(id))
            .and_then(|&i| mgr.entries.get(i))
        else {
            break;
        };
        if let SessionPayload::PlanModeChange { plan_mode } = &entry.payload {
            return *plan_mode;
        }
        current = entry.parent_id.as_ref();
    }
    false
}

async fn check_tool_approval(
    tool_call_id: &str,
    tool_name: &str,
    arguments: &serde_json::Value,
    handle: &ActiveRunHandle,
    channel: &EventSink,
    non_interactive: bool,
    project_mcp_url: Option<&str>,
) -> AppResult<Option<ToolExecutionOutput>> {
    let remember = project_mcp_url.is_none();
    let approval_key = (tool_name.to_string(), arguments.clone());
    if remember {
        let approved_set = handle
            .run_approved_calls
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if approved_set.contains(&approval_key) {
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
        project_mcp_url: project_mcp_url.map(str::to_owned),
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
        if remember && decision.allow_for_session {
            handle
                .run_approved_calls
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(approval_key);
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum ParallelBatchKind {
    Readonly,
    FileWrite,
}

fn is_parallel_readonly_tool(name: &str) -> bool {
    WORKSPACE_READ_TOOLS.contains(&name) || matches!(name, "web_search" | "web_fetch")
}

fn is_parallel_file_write_tool(name: &str) -> bool {
    matches!(name, "edit" | "write")
}

fn normalized_batch_write_key(cwd: &Path, tc_args: &serde_json::Value) -> Option<PathBuf> {
    if tc_args.get("__pragent_json_error").is_some() {
        return None;
    }
    let raw_path = tc_args.get("path").and_then(|v| v.as_str())?.trim();
    if raw_path.is_empty() {
        return None;
    }
    let resolved = crate::tools::resolve_tool_path(cwd, raw_path);
    #[cfg(windows)]
    {
        Some(PathBuf::from(resolved.to_string_lossy().to_lowercase()))
    }
    #[cfg(not(windows))]
    {
        Some(resolved)
    }
}

fn compute_parallel_batch(
    calls: &[(String, String, serde_json::Value)],
    cwd: &Path,
    allow_file_writes: bool,
) -> (Option<ParallelBatchKind>, usize) {
    let Some((_, first_name, _)) = calls.first() else {
        return (None, 0);
    };
    if is_parallel_readonly_tool(first_name) {
        let len = calls
            .iter()
            .take_while(|(_, name, _)| is_parallel_readonly_tool(name))
            .count();
        return (Some(ParallelBatchKind::Readonly), len);
    }
    if allow_file_writes && is_parallel_file_write_tool(first_name) {
        let mut seen_paths = HashSet::new();
        let mut len = 0usize;
        for (_, name, args) in calls {
            if !is_parallel_file_write_tool(name) {
                break;
            }
            let Some(key) = normalized_batch_write_key(cwd, args) else {
                break;
            };
            if !seen_paths.insert(key) {
                break;
            }
            len += 1;
        }
        if len > 1 {
            return (Some(ParallelBatchKind::FileWrite), len);
        }
    }
    (None, 1)
}

fn error_tool_output(text: String) -> ToolExecutionOutput {
    ToolExecutionOutput::error(text)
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

    let mut mgr = session_arc.lock().await;
    mgr.append_payload(SessionPayload::Message {
        message: AgentMessage::ToolResult {
            tool_call_id: tc_id.to_string(),
            tool_name: tc_name.to_string(),
            content: tool_out.content.clone(),
            is_error: tool_out.is_error,
            details: persisted_details,
            timestamp: chrono::Utc::now().timestamp_millis(),
        },
    })?;
    if !is_parallel_readonly_tool(tc_name) {
        mgr.sync_session_log()?;
    }
    channel.send(AgentStreamEvent::ToolExecEnd {
        tool_call_id: tc_id.to_string(),
        tool_name: tc_name.to_string(),
        is_error: tool_out.is_error,
        duration_ms,
        result: ToolExecResultPayload {
            content: tool_out.content,
            details: tool_out.details,
        },
    });
    Ok(())
}

async fn persist_and_emit_tool_results_batch(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    channel: &EventSink,
    last_failed_call: &mut Option<(String, serde_json::Value, u32)>,
    items: Vec<(String, String, &serde_json::Value, u64, ToolExecutionOutput)>,
    sync_log: bool,
) -> AppResult<()> {
    if items.is_empty() {
        return Ok(());
    }
    let mut payloads = Vec::with_capacity(items.len());
    let mut events = Vec::with_capacity(items.len());
    for (tc_id, tc_name, tc_args, duration_ms, mut tool_out) in items {
        annotate_repeated_tool_failure(last_failed_call, &tc_name, tc_args, &mut tool_out);
        let persisted_details = match tool_out.details.clone() {
            Some(serde_json::Value::Object(mut map)) => {
                map.insert("durationMs".to_string(), serde_json::json!(duration_ms));
                Some(serde_json::Value::Object(map))
            }
            _ => Some(serde_json::json!({ "durationMs": duration_ms })),
        };
        payloads.push(SessionPayload::Message {
            message: AgentMessage::ToolResult {
                tool_call_id: tc_id.clone(),
                tool_name: tc_name.clone(),
                content: tool_out.content.clone(),
                is_error: tool_out.is_error,
                details: persisted_details,
                timestamp: chrono::Utc::now().timestamp_millis(),
            },
        });
        events.push(AgentStreamEvent::ToolExecEnd {
            tool_call_id: tc_id,
            tool_name: tc_name,
            is_error: tool_out.is_error,
            duration_ms,
            result: ToolExecResultPayload {
                content: tool_out.content,
                details: tool_out.details,
            },
        });
    }

    {
        let mut mgr = session_arc.lock().await;
        mgr.append_payloads_batch(payloads)?;
        if sync_log {
            mgr.sync_session_log()?;
        }
    }
    for ev in events {
        channel.send(ev);
    }
    Ok(())
}

async fn check_and_apply_steering(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    handle: &ActiveRunHandle,
    channel: &EventSink,
    remaining_calls: &[(String, String, serde_json::Value)],
) -> AppResult<bool> {
    let mut mgr = session_arc.lock().await;
    if handle.cancel.is_cancelled() || !mgr.has_live_input(&handle.run_id, "steer") {
        return Ok(false);
    }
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
    consume_queued_input(&mut mgr, handle, channel, "steer")?;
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
    let current = mgr.active_goal_state();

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
    const STREAM_FIRST_OUTPUT_TIMEOUT: Duration = Duration::from_secs(720);
    const STREAM_IDLE_EVENT_TIMEOUT: Duration = Duration::from_secs(600);

    let stream_started = Instant::now();
    let mut first_token_ms: Option<u64> = None;
    let mut blocks: HashMap<usize, PartialBlock> = HashMap::new();
    let mut max_idx: usize = 0;
    let mut usage: Option<TokenUsage> = None;
    let mut stop_reason = StopReason::Stop;
    let mut emitted_output = false;

    loop {
        let idle_limit = if emitted_output {
            STREAM_IDLE_EVENT_TIMEOUT
        } else {
            STREAM_FIRST_OUTPUT_TIMEOUT
        };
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
            _ = tokio::time::sleep(idle_limit) => {
                let secs = idle_limit.as_secs();
                return StreamCollectOutcome::Error {
                    message: if emitted_output {
                        format!("Model stream stalled with no events for {secs}s")
                    } else {
                        format!("Model stream timed out waiting for first token ({secs}s)")
                    },
                    retryable: true,
                    retry_after_ms: None,
                    emitted_output,
                };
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
                emitted_output = true;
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

fn annotate_repeated_tool_failure(
    tracker: &mut Option<(String, serde_json::Value, u32)>,
    tool_name: &str,
    args: &serde_json::Value,
    out: &mut ToolExecutionOutput,
) {
    if !out.is_error {
        *tracker = None;
        return;
    }
    let count = match tracker {
        Some((prev_name, prev_args, n)) if prev_name == tool_name && prev_args == args => {
            *n = n.saturating_add(1);
            *n
        }
        _ => {
            *tracker = Some((tool_name.to_string(), args.clone(), 1));
            1
        }
    };
    if count >= 3 {
        out.content.push(ToolResultContentPart::Text {
            text: format!(
                "[Repeated identical failing tool call detected ({count}x). Change parameters or try a different approach instead of retrying unchanged.]"
            ),
        });
    }
}

async fn drain_wake_inboxes(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    session_id: &str,
    jobs: &JobRegistry,
    handle: &ActiveRunHandle,
    channel: &EventSink,
    emit_inbox_event: bool,
) -> AppResult<usize> {
    let sub_count =
        drain_subagent_inbox(session_arc, session_id, handle, channel, emit_inbox_event).await?;
    let job_count = drain_job_wakeups(session_arc, session_id, jobs, handle, channel).await?;
    Ok(sub_count + job_count)
}

async fn drain_job_wakeups(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    session_id: &str,
    jobs: &JobRegistry,
    handle: &ActiveRunHandle,
    channel: &EventSink,
) -> AppResult<usize> {
    let items = handle.drain_job_wakeups();
    if items.is_empty() {
        return Ok(0);
    }
    let count = items.len();
    let mut mgr = session_arc.lock().await;
    for notice in items {
        let status_label = match notice.status {
            crate::tools::jobs::JobStatus::Succeeded => "succeeded",
            crate::tools::jobs::JobStatus::Failed => "failed",
            crate::tools::jobs::JobStatus::TimedOut => "timed_out",
            crate::tools::jobs::JobStatus::Cancelled => "cancelled",
            crate::tools::jobs::JobStatus::Running => "running",
            crate::tools::jobs::JobStatus::Stopping => "stopping",
        };
        let exit_str = notice
            .exit_code
            .map(|c| c.to_string())
            .unwrap_or_else(|| "-".to_string());
        let mut body = format!(
            "<background_job_completed job_id=\"{}\" status=\"{status_label}\" exit_code=\"{exit_str}\" elapsed_ms=\"{}\" cwd=\"{}\">\n\
            Command: {}\n",
            notice.job_id, notice.elapsed_ms, notice.cwd, notice.command
        );
        if let Some(sig) = notice.signal {
            body.push_str(&format!("Signal: {sig}\n"));
        }
        if let Some(err) = &notice.error {
            body.push_str(&format!("Error: {err}\n"));
        }
        if let Some(log) = &notice.full_log_path {
            body.push_str(&format!("Full log: {log}\n"));
        }
        body.push_str("\nOutput:\n");
        if notice.output_tail.trim().is_empty() {
            body.push_str("(no output)");
        } else {
            body.push_str(notice.output_tail.trim_end());
        }
        if notice.output_truncated {
            body.push_str("\n[Only recent output is retained.]");
        }
        body.push_str("\n</background_job_completed>");

        let msg = AgentMessage::User {
            content: vec![UserContentPart::Text { text: body }],
            timestamp: chrono::Utc::now().timestamp_millis(),
        };
        append_user_message_and_emit(&mut mgr, channel, msg)?;
        // The model now owns this completion: re-waking it would duplicate the answer.
        jobs.mark_notice_delivered(session_id, &notice.job_id);
    }
    Ok(count)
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
    let saved = mgr.append_payload(SessionPayload::Message { message })?;
    emit_saved_user_message(channel, saved);
    Ok(())
}

fn emit_saved_user_message(channel: &EventSink, saved: crate::session::schema::SessionLine) {
    let SessionPayload::Message { message } = saved.payload else {
        return;
    };
    channel.send(AgentStreamEvent::UserMessageAppended {
        entry: Box::new(DisplayEntry::Message {
            id: saved.id,
            timestamp: saved.timestamp,
            label: None,
            message,
            source: None,
        }),
    });
}

async fn apply_queued_input(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    handle: &ActiveRunHandle,
    channel: &EventSink,
    mode: &str,
) -> AppResult<bool> {
    let mut mgr = session_arc.lock().await;
    consume_queued_input(&mut mgr, handle, channel, mode)
}

fn consume_queued_input(
    mgr: &mut SessionManager,
    handle: &ActiveRunHandle,
    channel: &EventSink,
    mode: &str,
) -> AppResult<bool> {
    let mut consumed = false;
    while !handle.cancel.is_cancelled() {
        let Some(saved) = mgr.consume_live_input(&handle.run_id, mode)? else {
            break;
        };
        emit_saved_user_message(channel, saved);
        consumed = true;
        if mode == "followUp" {
            break;
        }
    }
    if consumed {
        handle.publish_input_queue(mgr);
    }
    Ok(consumed)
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
            compaction_keep_recent_tokens: None,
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

    #[test]
    fn compute_parallel_batch_splits_same_path_writes_and_keeps_disjoint_writes() {
        let cwd = std::env::temp_dir();
        let calls = vec![
            (
                "1".to_string(),
                "edit".to_string(),
                serde_json::json!({ "path": "src/a.rs", "oldText": "x", "newText": "y" }),
            ),
            (
                "2".to_string(),
                "write".to_string(),
                serde_json::json!({ "path": "src/b.rs", "content": "ok" }),
            ),
            (
                "3".to_string(),
                "edit".to_string(),
                serde_json::json!({ "path": "src/a.rs", "oldText": "y", "newText": "z" }),
            ),
        ];
        let (kind, len) = compute_parallel_batch(&calls, &cwd, true);
        assert!(matches!(kind, Some(ParallelBatchKind::FileWrite)));
        assert_eq!(len, 2, "must stop before second edit on src/a.rs");

        // Disabling parallel writes falls back to sequential execution.
        let (kind_disabled, len_disabled) = compute_parallel_batch(&calls, &cwd, false);
        assert!(kind_disabled.is_none());
        assert_eq!(len_disabled, 1);

        // Consecutive readonly calls always batch regardless of allow_file_writes.
        let reads = vec![
            (
                "r1".to_string(),
                "read".to_string(),
                serde_json::json!({ "path": "a.rs" }),
            ),
            (
                "r2".to_string(),
                "grep".to_string(),
                serde_json::json!({ "pattern": "foo" }),
            ),
        ];
        let (read_kind, read_len) = compute_parallel_batch(&reads, &cwd, false);
        assert!(matches!(read_kind, Some(ParallelBatchKind::Readonly)));
        assert_eq!(read_len, 2);
    }
}
