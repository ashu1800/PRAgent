use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use tokio::sync::{oneshot, Notify};
use tokio_util::sync::CancellationToken;

use crate::agent::runner::{AgentStreamEvent, EventSink};
use crate::agent::user_question::PendingUserQuestion;
use crate::llm::{AgentMessage, ImageAttachment, UserContentPart};
use crate::session::goal::{pause_goal_on_abort, GoalState};
use crate::session::manager::{SessionManager, SessionRunLease};
use crate::session::schema::{MessageSource, SessionPayload};
use crate::tools::jobs::{JobWakeInbox, JobWakeNotice};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanReviewDecision {
    pub approved: bool,
    pub feedback: Option<String>,
}

pub struct BranchSwitchGuard<'a> {
    state: &'a AppRuntimeState,
    session_id: String,
}

impl<'a> BranchSwitchGuard<'a> {
    pub fn new(state: &'a AppRuntimeState, session_id: String) -> Self {
        Self { state, session_id }
    }
}

impl Drop for BranchSwitchGuard<'_> {
    fn drop(&mut self) {
        self.state.end_branch_switch(&self.session_id);
    }
}

pub struct PendingPlanReview {
    pub review_id: String,
    pub responder: oneshot::Sender<PlanReviewDecision>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolApprovalDecision {
    pub approved: bool,
    #[serde(default)]
    pub allow_for_session: bool,
    pub feedback: Option<String>,
}

pub struct PendingToolApproval {
    pub approval_id: String,
    pub observation_id: Option<String>,
    pub responder: oneshot::Sender<ToolApprovalDecision>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedInput {
    pub id: String,
    pub text: String,
    pub images: Vec<ImageAttachment>,
    pub mode: String, // "steer" | "followUp"
    pub created_at: i64,
}

impl QueuedInput {
    pub fn new(text: String, images: Vec<ImageAttachment>, mode: &str) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            text,
            images,
            mode: if mode == "followUp" {
                "followUp"
            } else {
                "steer"
            }
            .into(),
            created_at: chrono::Utc::now().timestamp_millis(),
        }
    }

    pub(crate) fn into_message(self) -> AgentMessage {
        let mut content = vec![UserContentPart::Text { text: self.text }];
        content.extend(self.images.into_iter().map(|image| UserContentPart::Image {
            data: image.data,
            mime_type: image.mime_type,
        }));
        AgentMessage::User {
            content,
            timestamp: self.created_at,
        }
    }
}

#[derive(Debug, Clone)]
pub struct PendingSubagentInput {
    pub message: AgentMessage,
    pub source: MessageSource,
}

#[derive(Clone)]
pub struct ActiveRunHandle {
    pub run_id: String,
    pub cancel: CancellationToken,
    pub accepts_queued_inputs: bool,
    run_lease: Arc<Mutex<Option<SessionRunLease>>>,
    has_queued_inputs: Arc<AtomicBool>,
    pub subagent_inbox: Arc<Mutex<VecDeque<PendingSubagentInput>>>,
    pub job_wake_inbox: Arc<JobWakeInbox>,
    pub inbox_notify: Arc<Notify>,
    pub pending_plan_review: Arc<Mutex<Option<PendingPlanReview>>>,
    pub pending_tool_approval: Arc<Mutex<Option<PendingToolApproval>>>,
    pub pending_user_question: Arc<Mutex<Option<PendingUserQuestion>>>,
    pub run_approved_calls: Arc<Mutex<HashSet<(String, serde_json::Value)>>>,
    pub event_sink: Arc<Mutex<Option<EventSink>>>,
    pub(crate) desktop_monitor: Arc<Mutex<super::desktop::status::DesktopMonitor>>,
    /// Set once the run loop has passed its final inbox drain, so nothing may be queued for
    /// it any more. Late job completions then fall back to starting a fresh turn instead of
    /// vanishing into an inbox no one reads.
    pub closed: Arc<AtomicBool>,
}

impl ActiveRunHandle {
    pub fn new(run_id: String) -> Self {
        let inbox_notify = Arc::new(Notify::new());
        let job_wake_inbox = Arc::new(JobWakeInbox::new(Arc::clone(&inbox_notify)));
        Self {
            run_id,
            cancel: CancellationToken::new(),
            accepts_queued_inputs: true,
            run_lease: Arc::new(Mutex::new(None)),
            has_queued_inputs: Arc::new(AtomicBool::new(false)),
            subagent_inbox: Arc::new(Mutex::new(VecDeque::new())),
            job_wake_inbox,
            inbox_notify,
            pending_plan_review: Arc::new(Mutex::new(None)),
            pending_tool_approval: Arc::new(Mutex::new(None)),
            pending_user_question: Arc::new(Mutex::new(None)),
            run_approved_calls: Arc::new(Mutex::new(HashSet::new())),
            event_sink: Arc::new(Mutex::new(None)),
            desktop_monitor: Default::default(),
            closed: Arc::new(AtomicBool::new(false)),
        }
    }

    // 恢复输入等入口在写入前已持有运行锁，由运行器接手，避免重新加锁留下空窗。
    pub(crate) fn set_run_lease(&self, lease: Option<SessionRunLease>) {
        *self.run_lease.lock().unwrap_or_else(|e| e.into_inner()) = lease;
    }

    pub(crate) fn take_run_lease(&self) -> Option<SessionRunLease> {
        self.run_lease
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    pub fn push_subagent_input(&self, item: PendingSubagentInput) {
        {
            let mut guard = self
                .subagent_inbox
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.push_back(item);
        }
        self.inbox_notify.notify_waiters();
    }

    pub fn drain_subagent_inbox(&self) -> Vec<PendingSubagentInput> {
        let mut guard = self
            .subagent_inbox
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.drain(..).collect()
    }

    pub fn drain_job_wakeups(&self) -> Vec<JobWakeNotice> {
        self.job_wake_inbox.drain()
    }

    pub fn has_pending_subagent_or_steer(&self) -> bool {
        let has_sub = !self
            .subagent_inbox
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty();
        if has_sub || !self.job_wake_inbox.is_empty() {
            return true;
        }
        self.has_queued_inputs.load(Ordering::Acquire)
    }

    pub fn enqueue_input(
        &self,
        mgr: &mut SessionManager,
        input: QueuedInput,
    ) -> crate::error::AppResult<()> {
        if !self.accepts_queued_inputs || self.cancel.is_cancelled() {
            return Err(crate::error::AppError::Session(
                "This run is not accepting queued input".into(),
            ));
        }
        mgr.enqueue_input(&self.run_id, input)?;
        self.publish_input_queue(mgr);
        self.bump_inbox_signal();
        Ok(())
    }

    pub(crate) fn publish_input_queue(&self, mgr: &SessionManager) {
        let (steering, follow_up) = mgr.live_inputs(&self.run_id);
        // 仅持久队列中的 steer 能打断当前桌面意图；followUp 等任务正常结束。
        self.note_desktop_steering(!steering.is_empty());
        self.has_queued_inputs.store(
            !steering.is_empty() || !follow_up.is_empty(),
            Ordering::Release,
        );
        self.emit_event(AgentStreamEvent::QueueUpdated {
            steering,
            follow_up,
            recovered: mgr.recovered_inputs(Some(&self.run_id)),
        });
    }

    pub fn bump_inbox_signal(&self) {
        self.inbox_notify.notify_waiters();
    }

    pub fn set_sink(&self, sink: EventSink) {
        *self.event_sink.lock().unwrap_or_else(|e| e.into_inner()) = Some(sink);
    }

    pub fn clear_sink(&self) {
        *self.event_sink.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    pub fn emit_event(&self, event: crate::agent::runner::AgentStreamEvent) {
        if let Some(ref sink) = *self.event_sink.lock().unwrap_or_else(|e| e.into_inner()) {
            sink.send(event);
        }
    }
}

impl AppRuntimeState {
    /// Pauses the session's goal when the user stops the run.
    ///
    /// Stopping the conversation must also stop the autonomous goal loop, so an
    /// `Active` goal is moved to `Paused` here and persisted. Returns the new
    /// state so callers can broadcast `GoalUpdated` to the UI.
    pub async fn pause_active_goal(&self, session_id: &str) -> Option<GoalState> {
        let session_arc = self
            .sessions
            .get(session_id)
            .map(|entry| Arc::clone(entry.value()))?;
        let mut mgr = session_arc.lock().await;
        let next = pause_goal_on_abort(mgr.active_goal_state().as_ref())?;
        if let Err(error) = mgr.append_payload(SessionPayload::GoalUpdate {
            goal: Some(next.clone()),
        }) {
            eprintln!("failed to persist paused goal for session {session_id}: {error}");
            return None;
        }
        Some(next)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliStartupOptions {
    pub cwd: Option<String>,
    pub continue_latest: bool,
    pub resume_query: Option<String>,
    pub session_path: Option<String>,
    pub fork_from: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub thinking: Option<String>,
    pub tools: Option<Vec<String>>,
    pub plan_mode: bool,
    pub goal: Option<String>,
}

pub struct AppRuntimeState {
    pub sessions: DashMap<String, Arc<tokio::sync::Mutex<SessionManager>>>,
    pub active_runs: DashMap<String, ActiveRunHandle>,
    pub branch_switches: DashMap<String, ()>,
    pub startup_options: Mutex<Option<CliStartupOptions>>,
    pub mcp: Arc<crate::mcp::McpManager>,
    pub subagents: Arc<crate::subagent::SubagentRuntime>,
    pub jobs: Arc<crate::tools::jobs::JobRegistry>,
    pub providers: Arc<crate::llm::registry::ProviderRegistry>,
    pub desktop_probe: crate::llm::desktop_probe::DesktopProbe,
    pub(crate) settings_probes: DashMap<String, CancellationToken>,
    pub run_reports: crate::agent::diagnostics::RunReports,
    plugins: OnceLock<Arc<crate::plugins::PluginManager>>,
}

impl AppRuntimeState {
    pub fn new() -> Self {
        let paths = crate::config::paths::PiPaths::resolve();
        Self {
            sessions: DashMap::new(),
            active_runs: DashMap::new(),
            branch_switches: DashMap::new(),
            startup_options: Mutex::new(None),
            mcp: Arc::new(crate::mcp::McpManager::new(paths.mcp_path())),
            subagents: Arc::new(crate::subagent::SubagentRuntime::new()),
            jobs: Arc::new(crate::tools::jobs::JobRegistry::default()),
            providers: Arc::new(crate::llm::registry::ProviderRegistry::new()),
            desktop_probe: Default::default(),
            settings_probes: DashMap::new(),
            run_reports: crate::agent::diagnostics::RunReports::default(),
            plugins: OnceLock::new(),
        }
    }

    pub(crate) fn attach_plugins(&self, plugins: Arc<crate::plugins::PluginManager>) {
        let _ = self.plugins.set(plugins);
    }

    pub(crate) fn plugins(&self) -> Option<&Arc<crate::plugins::PluginManager>> {
        self.plugins.get()
    }

    pub fn try_begin_branch_switch(&self, session_id: &str) -> bool {
        match self.branch_switches.entry(session_id.to_string()) {
            dashmap::mapref::entry::Entry::Occupied(_) => false,
            dashmap::mapref::entry::Entry::Vacant(entry) => {
                entry.insert(());
                true
            }
        }
    }

    pub fn end_branch_switch(&self, session_id: &str) {
        self.branch_switches.remove(session_id);
    }

    pub fn is_branch_switching(&self, session_id: &str) -> bool {
        self.branch_switches.contains_key(session_id)
    }

    pub fn set_startup_options(&self, opts: CliStartupOptions) {
        *self
            .startup_options
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(opts);
    }

    pub fn take_startup_options(&self) -> Option<CliStartupOptions> {
        self.startup_options
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    pub fn is_running(&self, session_id: &str) -> bool {
        self.active_runs.contains_key(session_id)
    }
}

impl Default for AppRuntimeState {
    fn default() -> Self {
        Self::new()
    }
}
