use serde::{Deserialize, Serialize};

use crate::agent::todo::TodoItem;
use crate::config::settings::ThinkingLevel;
use crate::llm::{AgentMessage, TokenUsage, UserContentPart};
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<crate::workspace::worktree::SessionWorktree>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>, // e.g. Some("subagent")
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_depth: Option<u32>,
}

impl SessionHeader {
    pub fn project_cwd(&self) -> &str {
        self.worktree
            .as_ref()
            .map_or(&self.cwd, |worktree| &worktree.project_cwd)
    }

    pub fn ensure_workspace_available(&self) -> crate::error::AppResult<()> {
        if self
            .worktree
            .as_ref()
            .is_some_and(|worktree| !worktree.is_available(std::path::Path::new(&self.cwd)))
        {
            return Err(crate::error::AppError::InvalidArg(format!(
                "The session worktree is missing or no longer matches its Git registration: {}",
                self.cwd
            )));
        }
        Ok(())
    }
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuxiliaryUsage {
    /// Identifies non-conversational calls such as compaction, branch summaries, and auto-titles.
    pub kind: String,
    pub provider: String,
    pub model: String,
    pub usage: TokenUsage,
    #[serde(alias = "request_count", default = "default_auxiliary_request_count")]
    pub request_count: u32,
}

fn default_auxiliary_request_count() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CompactionDetails {
    #[serde(default)]
    pub read_files: Vec<String>,
    #[serde(default)]
    pub modified_files: Vec<String>,
    /// 只记录活动分支上的任务起点，不把指令、附件或摘要副本写入元数据。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_start_id: Option<String>,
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
    #[serde(skip)]
    pub raw_payload: Option<serde_json::Value>,
}

impl SessionLine {
    /// Parses one JSONL line, recovering entries written by older builds whose payload
    /// field `id` collided with the entry `id` (see [`Self::recover_duplicate_payload_id`]).
    pub fn from_jsonl(line: &str) -> serde_json::Result<Self> {
        match serde_json::from_str(line) {
            Ok(entry) => Ok(entry),
            Err(err) => Self::recover_duplicate_payload_id(line).ok_or(err),
        }
    }

    /// Reads a line that contains the entry `id` twice.
    ///
    /// [`SessionPayload`] is flattened into the entry object, so a payload field named `id`
    /// is serialized as a second `"id"` key in the same object. JSON allows that, but serde
    /// rejects it as `duplicate field \`id\`` on the next load. `timeline_failure`,
    /// `timeline_annotation_delivery` and `timeline_annotation_reply` used to be written
    /// that way, and those lines are already on disk.
    ///
    /// Re-reading the object while keeping duplicate keys lets the entry keep the first
    /// `id` and the payload keep the second under its renamed field.
    fn recover_duplicate_payload_id(line: &str) -> Option<Self> {
        struct FlatObject(Vec<(String, serde_json::Value)>);

        impl<'de> Deserialize<'de> for FlatObject {
            fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                struct Collector;

                impl<'de> serde::de::Visitor<'de> for Collector {
                    type Value = FlatObject;

                    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                        f.write_str("a JSON object")
                    }

                    fn visit_map<A: serde::de::MapAccess<'de>>(
                        self,
                        mut map: A,
                    ) -> Result<Self::Value, A::Error> {
                        let mut items = Vec::new();
                        while let Some((key, value)) =
                            map.next_entry::<String, serde_json::Value>()?
                        {
                            items.push((key, value));
                        }
                        Ok(FlatObject(items))
                    }
                }

                deserializer.deserialize_map(Collector)
            }
        }

        let FlatObject(items) = serde_json::from_str::<FlatObject>(line).ok()?;
        let kind = items
            .iter()
            .find(|(key, _)| key == "type")
            .and_then(|(_, value)| value.as_str())?;
        let payload_id_field = match kind {
            "timeline_failure" => "reportId",
            "timeline_annotation_delivery" | "timeline_annotation_reply" => "annotationId",
            _ => return None,
        };

        let mut object = serde_json::Map::with_capacity(items.len());
        let mut entry_id_seen = false;
        let mut payload_id_seen = false;
        for (key, value) in items {
            if key != "id" {
                // Keep the first occurrence of every other key, matching how the strict
                // parser would have treated them.
                object.entry(key).or_insert(value);
            } else if !entry_id_seen {
                entry_id_seen = true;
                object.insert(key, value);
            } else if !payload_id_seen {
                payload_id_seen = true;
                object.insert(payload_id_field.to_string(), value);
            }
        }
        serde_json::from_value(serde_json::Value::Object(object)).ok()
    }

    pub(super) fn write_jsonl(
        &self,
        mut writer: impl std::io::Write,
    ) -> crate::error::AppResult<()> {
        if let Some(raw) = &self.raw_payload {
            let mut raw = raw.clone();
            raw["id"] = serde_json::json!(self.id);
            raw["parentId"] = serde_json::json!(self.parent_id);
            serde_json::to_writer(&mut writer, &raw)?;
        } else {
            serde_json::to_writer(&mut writer, self)?;
        }
        writer.write_all(b"\n")?;
        Ok(())
    }
}

/// Payload fields are flattened into [`SessionLine`], so no top-level name may repeat
/// `id`, `parentId`, `timestamp` or `type`: duplicate JSON keys are only rejected on reload.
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
        #[serde(
            rename = "thinkingLevel",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        thinking_level: Option<ThinkingLevel>,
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
    /// 持久化观察掩码水位：仅在构造模型请求副本时折叠 `throughEntryId` 及之前符合条件的历史工具输出，
    /// 不改写原始消息或 UI 展示，避免每轮动态移动边界而破坏前缀缓存。
    ObservationMask {
        #[serde(rename = "throughEntryId")]
        through_entry_id: String,
        #[serde(rename = "maskedResults")]
        masked_results: usize,
        #[serde(rename = "savedChars")]
        saved_chars: usize,
        #[serde(rename = "tokensBefore")]
        tokens_before: u32,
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
    PermissionModeChange {
        #[serde(rename = "permissionMode")]
        permission_mode: PermissionMode,
    },
    GoalUpdate {
        goal: Option<GoalState>,
    },
    /// 当前会话 todoList；沿活动分支回放，最后一条生效。
    TodoListUpdate {
        todos: Vec<TodoItem>,
    },
    /// 非对话请求的计量信息，不加入模型上下文或聊天记录。
    AuxiliaryUsage(AuxiliaryUsage),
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
    /// 通用插件持久化数据：键值由插件自行解释，随会话 JSONL 保存。
    PluginData {
        #[serde(rename = "pluginId")]
        plugin_id: String,
        key: String,
        data: serde_json::Value,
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
        #[serde(rename = "annotationId")]
        annotation_id: String,
        delivery: ControlDelivery,
    },
    TimelineAnnotationReply {
        #[serde(rename = "annotationId")]
        annotation_id: String,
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
        #[serde(rename = "reportId")]
        report_id: String,
        message: String,
    },
    TeamModeChange {
        enabled: bool,
    },
    TeamTaskUpdate {
        task: TeamTaskSnapshot,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        completion: Option<crate::session::task_evidence::TeamCompletion>,
    },
    TaskArtifactChange {
        target: crate::session::task_evidence::TaskEvidenceTarget,
        change: crate::session::task_artifacts::ArtifactChange,
    },
    /// Preserves unknown custom/extension JSONL entries without breaking the parentId chain
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionMode {
    #[default]
    Full,
    Confirm,
    ReadOnly,
}

impl PermissionMode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Confirm => "confirm",
            Self::ReadOnly => "readOnly",
        }
    }
}

/// 普通用户正文（不含附件）；宿主以 User 角色注入的通知不是任务或纠正。
pub(crate) fn user_prompt_body(content: &[UserContentPart]) -> Option<String> {
    let mut text = String::new();
    for part in content {
        let UserContentPart::Text { text: part } = part else {
            continue;
        };
        if !text.is_empty() {
            text.push('\n');
        }
        if let Some((prompt, _)) = part.split_once("\n\n<attached_files>\n") {
            text.push_str(prompt);
            break;
        }
        text.push_str(part);
    }
    let body = text.trim();
    let notice = (body.starts_with("<background_job_completed ")
        && body.ends_with("</background_job_completed>"))
        || (body.starts_with("<goal_continue ") && body.ends_with("</goal_continue>"))
        || (body.starts_with("<system-reminder>") && body.ends_with("</system-reminder>"));
    (!notice).then_some(text)
}

impl SessionPayload {
    /// 只有正常结束且不再请求工具的助手回复才结束任务；保留出错、中断或截断前的指令。
    pub(crate) fn is_final_reply(&self) -> bool {
        use crate::llm::{AssistantContentPart, StopReason};
        let (Self::Message {
            message:
                AgentMessage::Assistant {
                    content,
                    stop_reason,
                    error_message,
                    ..
                },
        }
        | Self::SubagentMessage {
            message:
                AgentMessage::Assistant {
                    content,
                    stop_reason,
                    error_message,
                    ..
                },
            ..
        }) = self
        else {
            return false;
        };
        error_message.is_none()
            && matches!(stop_reason, None | Some(StopReason::Stop))
            && !content
                .iter()
                .any(|p| matches!(p, AssistantContentPart::ToolCall { .. }))
    }

    pub(super) fn is_turn_boundary(&self) -> bool {
        let Self::Message {
            message: AgentMessage::User { content, .. },
        } = self
        else {
            return false;
        };
        let text = content
            .iter()
            .filter_map(|part| match part {
                UserContentPart::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n");
        let text = text.trim();
        !(text.starts_with("<goal_continue ") && text.ends_with("</goal_continue>"))
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn line_with(payload: SessionPayload) -> SessionLine {
        SessionLine {
            id: "entry-1".into(),
            parent_id: Some("entry-0".into()),
            timestamp: "2026-01-01T00:00:00Z".into(),
            payload,
            raw_payload: None,
        }
    }

    fn colliding_payloads() -> Vec<SessionPayload> {
        vec![
            SessionPayload::TimelineFailure {
                report_id: "report-1".into(),
                message: "boom".into(),
            },
            SessionPayload::TimelineAnnotationDelivery {
                annotation_id: "ann-1".into(),
                delivery: ControlDelivery::Accepted,
            },
            SessionPayload::TimelineAnnotationReply {
                annotation_id: "ann-1".into(),
                text: "ok".into(),
                created_at: 1,
            },
        ]
    }

    #[test]
    fn payload_fields_never_collide_with_the_entry_id() {
        for payload in colliding_payloads() {
            let json = serde_json::to_string(&line_with(payload)).unwrap();
            let parsed: SessionLine = serde_json::from_str(&json).unwrap_or_else(|err| {
                panic!("a flattened payload broke the entry object: {err}\n{json}")
            });
            assert_eq!(parsed.id, "entry-1");
            assert_eq!(parsed.parent_id.as_deref(), Some("entry-0"));
        }
    }

    #[test]
    fn legacy_duplicate_id_lines_are_recovered() {
        // Written by older builds: the payload's `id` landed next to the entry `id`.
        let cases = [
            (
                r#"{"id":"entry-1","parentId":"entry-0","timestamp":"t","type":"timeline_failure","id":"report-1","message":"boom"}"#,
                "reportId",
                "report-1",
            ),
            (
                r#"{"id":"entry-1","parentId":"entry-0","timestamp":"t","type":"timeline_annotation_delivery","id":"ann-1","delivery":"accepted"}"#,
                "annotationId",
                "ann-1",
            ),
            (
                r#"{"id":"entry-1","parentId":"entry-0","timestamp":"t","type":"timeline_annotation_reply","id":"ann-1","text":"ok","createdAt":1}"#,
                "annotationId",
                "ann-1",
            ),
        ];
        for (line, field, value) in cases {
            let parsed = SessionLine::from_jsonl(line)
                .unwrap_or_else(|err| panic!("{field} line was not recovered: {err}\n{line}"));
            assert_eq!(parsed.id, "entry-1", "entry id must stay the first id");
            assert_eq!(parsed.parent_id.as_deref(), Some("entry-0"));
            let json = serde_json::to_value(&parsed).unwrap();
            assert_eq!(json[field], value);
        }
    }

    #[test]
    fn retired_purge_and_legacy_rules_entries_stay_loadable() {
        // Sessions written with the retired `purge_change` or legacy `rules_change` entries
        // must load as unknown payloads instead of failing the whole session.
        for line in [
            r#"{"id":"entry-1","timestamp":"2026-01-01T00:00:00Z","type":"purge_change","purge":{"enabled":true,"mode":"replace"}}"#,
            r#"{"id":"entry-2","timestamp":"2026-01-01T00:00:00Z","type":"rules_change","rules":{"enabled":true,"mode":"normal"}}"#,
        ] {
            let parsed = SessionLine::from_jsonl(line).unwrap();
            assert!(matches!(parsed.payload, SessionPayload::Unknown));
        }
    }

    #[test]
    fn unrecoverable_malformed_lines_still_fail() {
        assert!(SessionLine::from_jsonl(r#"{"id":"entry-1","type":"timeline_failure""#).is_err());
        // A duplicate id on an entry type that never had the collision is not guessed at.
        assert!(SessionLine::from_jsonl(
            r#"{"id":"entry-1","timestamp":"t","type":"session_info","id":"x","name":null}"#
        )
        .is_err());
    }
}
