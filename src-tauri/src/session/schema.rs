use serde::{Deserialize, Serialize};

use crate::config::settings::ThinkingLevel;
use crate::llm::AgentMessage;
use crate::session::goal::GoalState;
use crate::session::team::TeamTaskSnapshot;
use crate::session::timeline::{
    ControlDelivery, IntervalReport, Priority, TaskReceipt, TimelineAnnotation, TimelineTree,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHeader {
    #[serde(rename = "type")]
    pub record_type: String, // "session"
    pub version: u32, // 3
    pub id: String,
    pub timestamp: String,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>, // e.g. Some("subagent")
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_depth: Option<u32>,
}

/// Durable attribution for model-authored agent messages and runtime settlement notices.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MessageSource {
    #[serde(rename_all = "camelCase")]
    AgentMessage {
        sender_session_id: String,
        sender_name: String,
    },
    #[serde(rename_all = "camelCase")]
    SubagentSettled {
        sender_session_id: String,
        sender_name: String,
        stop_reason: String,
        summary: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CompactionDetails {
    #[serde(default)]
    pub read_files: Vec<String>,
    #[serde(default)]
    pub modified_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLine {
    pub id: String,
    #[serde(rename = "parentId")]
    pub parent_id: Option<String>,
    pub timestamp: String,
    #[serde(flatten)]
    pub payload: SessionPayload,
    /// Original JSON for extension entries. Used only when fork_from rewrites the file so
    /// unknown custom payloads keep every field even though SessionPayload::Unknown is a unit.
    #[serde(skip)]
    pub raw_payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SessionPayload {
    Message {
        message: AgentMessage,
    },
    SubagentMessage {
        message: AgentMessage,
        source: MessageSource,
    },
    SubagentCatalog {
        #[serde(rename = "childId")]
        child_id: String,
        name: String,
        label: String,
        mode: String, // "spawn" | "fork"
        provider: String,
        #[serde(rename = "modelId")]
        model_id: String,
        #[serde(rename = "createdAt")]
        created_at: i64,
    },
    SubagentDescriptor {
        mode: String, // "spawn" | "fork"
        label: String,
        #[serde(rename = "agentProvider")]
        agent_provider: String,
        #[serde(rename = "agentModel")]
        agent_model: String,
        #[serde(rename = "thinkingLevel")]
        thinking_level: ThinkingLevel,
        #[serde(rename = "inheritedEntryCount")]
        inherited_entry_count: usize,
        #[serde(
            rename = "permissionMode",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        permission_mode: Option<String>,
    },
    ThinkingLevelChange {
        #[serde(rename = "thinkingLevel")]
        thinking_level: ThinkingLevel,
    },
    ModelChange {
        provider: String,
        #[serde(rename = "modelId")]
        model_id: String,
    },
    Compaction {
        summary: String,
        #[serde(rename = "firstKeptEntryId")]
        first_kept_entry_id: String,
        #[serde(rename = "tokensBefore")]
        tokens_before: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        details: Option<CompactionDetails>,
    },
    BranchSummary {
        #[serde(rename = "fromId")]
        from_id: String,
        summary: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        details: Option<CompactionDetails>,
    },
    Label {
        #[serde(rename = "targetId")]
        target_id: String,
        label: Option<String>,
    },
    SessionInfo {
        name: Option<String>,
    },
    PlanModeChange {
        #[serde(rename = "planMode")]
        plan_mode: bool,
    },
    GoalUpdate {
        goal: Option<GoalState>,
    },
    BashExecution {
        command: String,
        output: String,
        #[serde(rename = "exitCode")]
        exit_code: Option<i32>,
        cancelled: bool,
        truncated: bool,
        #[serde(rename = "fullOutputPath", skip_serializing_if = "Option::is_none")]
        full_output_path: Option<String>,
        #[serde(rename = "excludeFromContext", default)]
        exclude_from_context: bool,
    },
    /// Written to a subagent's own session when an epoch settles, so history can show
    /// the real status and duration after a restart. Ignored by context building.
    SubagentSettled {
        status: String, // "completed" | "error" | "aborted"
        #[serde(rename = "startedAt")]
        started_at: i64,
        #[serde(rename = "finishedAt")]
        finished_at: i64,
    },
    TimelineTreeUpdate {
        #[serde(rename = "callId")]
        call_id: String,
        tree: TimelineTree,
        #[serde(skip_serializing_if = "Option::is_none")]
        receipt: Option<TaskReceipt>,
    },
    TimelineSelect {
        #[serde(rename = "callId")]
        call_id: String,
        #[serde(rename = "treeId")]
        tree_id: String,
    },
    TimelineRemove {
        #[serde(rename = "treeId")]
        tree_id: String,
    },
    TimelineImport {
        #[serde(rename = "callId")]
        call_id: String,
        tree: TimelineTree,
        #[serde(default)]
        annotations: Vec<TimelineAnnotation>,
    },
    TimelineAnnotationAdd {
        annotation: TimelineAnnotation,
    },
    TimelineAnnotationDelivery {
        id: String,
        delivery: ControlDelivery,
    },
    TimelineAnnotationReply {
        id: String,
        text: String,
        #[serde(rename = "createdAt")]
        created_at: i64,
    },
    TimelinePriority {
        #[serde(rename = "treeId")]
        tree_id: String,
        #[serde(rename = "taskId")]
        task_id: String,
        priority: Option<Priority>,
        #[serde(rename = "createdAt")]
        created_at: i64,
    },
    TimelineReport {
        report: IntervalReport,
    },
    TimelineFailure {
        id: String,
        message: String,
    },
    TeamModeChange {
        enabled: bool,
    },
    TeamTaskUpdate {
        task: TeamTaskSnapshot,
    },
    /// Preserves unknown custom/extension JSONL entries without breaking the parentId chain
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DisplayEntry {
    Message {
        id: String,
        timestamp: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        label: Option<String>,
        message: AgentMessage,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<Box<MessageSource>>,
    },
    BashExecution {
        id: String,
        timestamp: String,
        command: String,
        output: String,
        #[serde(rename = "exitCode")]
        exit_code: Option<i32>,
        cancelled: bool,
        truncated: bool,
        #[serde(rename = "fullOutputPath", skip_serializing_if = "Option::is_none")]
        full_output_path: Option<String>,
        #[serde(rename = "excludeFromContext")]
        exclude_from_context: bool,
    },
    Compaction {
        id: String,
        timestamp: String,
        summary: String,
        #[serde(rename = "tokensBefore")]
        tokens_before: u32,
        #[serde(rename = "firstKeptEntryId")]
        first_kept_entry_id: String,
        #[serde(rename = "readFiles")]
        read_files: Vec<String>,
        #[serde(rename = "modifiedFiles")]
        modified_files: Vec<String>,
    },
    BranchSummary {
        id: String,
        timestamp: String,
        #[serde(rename = "fromId")]
        from_id: String,
        summary: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTreeNode {
    pub id: String,
    pub parent_id: Option<String>,
    pub entry_type: String,
    pub timestamp: String,
    pub preview_text: String,
    pub label: Option<String>,
    pub is_on_active_path: bool,
}
