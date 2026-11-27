use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use tokio::sync::{oneshot, Notify};
use tokio_util::sync::CancellationToken;

use crate::agent::runner::EventSink;
use crate::llm::{AgentMessage, ImageAttachment};
use crate::session::manager::SessionManager;
use crate::session::schema::MessageSource;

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

#[derive(Debug, Clone)]
pub struct PendingSubagentInput {
    pub message: AgentMessage,
    pub source: MessageSource,
}

#[derive(Debug, Default)]
pub struct InputQueues {
    pub steering: VecDeque<QueuedInput>,
    pub follow_up: VecDeque<QueuedInput>,
}

#[derive(Clone)]
pub struct ActiveRunHandle {
    pub run_id: String,
    pub cancel: CancellationToken,
    pub queues: Arc<Mutex<InputQueues>>,
    pub subagent_inbox: Arc<Mutex<VecDeque<PendingSubagentInput>>>,
    pub inbox_notify: Arc<Notify>,
    pub inbox_seq: Arc<AtomicU64>,
    pub pending_plan_review: Arc<Mutex<Option<PendingPlanReview>>>,
    pub pending_tool_approval: Arc<Mutex<Option<PendingToolApproval>>>,
    pub session_approved_tools: Arc<Mutex<HashSet<String>>>,
    pub event_sink: Arc<Mutex<Option<EventSink>>>,
}

impl ActiveRunHandle {
    pub fn new(run_id: String) -> Self {
        Self {
            run_id,
            cancel: CancellationToken::new(),
            queues: Arc::new(Mutex::new(InputQueues::default())),
            subagent_inbox: Arc::new(Mutex::new(VecDeque::new())),
            inbox_notify: Arc::new(Notify::new()),
            inbox_seq: Arc::new(AtomicU64::new(0)),
            pending_plan_review: Arc::new(Mutex::new(None)),
            pending_tool_approval: Arc::new(Mutex::new(None)),
            session_approved_tools: Arc::new(Mutex::new(HashSet::new())),
            event_sink: Arc::new(Mutex::new(None)),
        }
    }

    pub fn push_subagent_input(&self, item: PendingSubagentInput) {
        {
            let mut guard = self
                .subagent_inbox
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.push_back(item);
        }
        self.inbox_seq.fetch_add(1, Ordering::Release);
        self.inbox_notify.notify_waiters();
    }

    pub fn drain_subagent_inbox(&self) -> Vec<PendingSubagentInput> {
        let mut guard = self
            .subagent_inbox
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.drain(..).collect()
    }

    pub fn has_pending_subagent_or_steer(&self) -> bool {
        let has_sub = !self
            .subagent_inbox
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty();
        if has_sub {
            return true;
        }
        let q = self.queues.lock().unwrap_or_else(|e| e.into_inner());
        !q.steering.is_empty() || !q.follow_up.is_empty()
    }

    pub fn bump_inbox_signal(&self) {
        self.inbox_seq.fetch_add(1, Ordering::Release);
        self.inbox_notify.notify_waiters();
    }

    pub fn current_inbox_seq(&self) -> u64 {
        self.inbox_seq.load(Ordering::Acquire)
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
        }
    }

    pub fn try_begin_branch_switch(&self, session_id: &str) -> bool {
        self.branch_switches
            .insert(session_id.to_string(), ())
            .is_none()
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
