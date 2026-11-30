use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Instant;

use serde::Serialize;

use super::runner::AgentStreamEvent;
use crate::config::models::ApiProtocol;
use crate::error::AppError;
use crate::llm::StopReason;

const TRACE_ROWS: usize = 80;
const RECENT_REPORTS: usize = 64;

#[derive(Debug, Clone, Copy, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunErrorKind {
    Authentication,
    Timeout,
    Network,
    Provider,
    Configuration,
    Session,
    Tool,
    Storage,
    Internal,
}

impl From<&AppError> for RunErrorKind {
    fn from(error: &AppError) -> Self {
        match error {
            AppError::AuthMissing(_) => Self::Authentication,
            AppError::Http(error) if error.is_timeout() => Self::Timeout,
            AppError::Http(error) if error.is_status() => Self::Provider,
            AppError::Http(_) => Self::Network,
            AppError::Llm(_) => Self::Provider,
            AppError::Config(_) | AppError::InvalidArg(_) => Self::Configuration,
            AppError::Session(_) | AppError::NotFound(_) | AppError::Aborted => Self::Session,
            AppError::Tool(_) | AppError::Terminal(_) => Self::Tool,
            AppError::Io(_) | AppError::Json(_) | AppError::Yaml(_) => Self::Storage,
            AppError::Internal(_) | AppError::Updater(_) => Self::Internal,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Start,
    Waiting,
    FirstOutput,
    Retry,
    Fallback,
    Model,
    Tool,
    Mcp,
    Approval,
    Question,
    Compaction,
    Finish,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Completed,
    Error,
    Aborted,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    phase: Phase,
    elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<Status>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunReport {
    schema_version: u32,
    app_version: &'static str,
    run_id: String,
    protocol: Option<ApiProtocol>,
    error_kind: Option<RunErrorKind>,
    dropped_rows: usize,
    rows: VecDeque<Row>,
}

struct ActiveReport {
    report: RunReport,
    model_started: Option<u64>,
    first_output_recorded: bool,
    approval_started: Option<u64>,
    question_started: Option<u64>,
    compaction_started: Option<u64>,
}

pub struct RunRecorder {
    start: Instant,
    waiting_for_output: AtomicBool,
    active: Mutex<ActiveReport>,
}

impl RunRecorder {
    pub(super) fn new(run_id: &str) -> Self {
        Self {
            start: Instant::now(),
            waiting_for_output: AtomicBool::new(false),
            active: Mutex::new(ActiveReport {
                report: RunReport {
                    schema_version: 1,
                    app_version: env!("CARGO_PKG_VERSION"),
                    run_id: run_id.to_string(),
                    protocol: None,
                    error_kind: None,
                    dropped_rows: 0,
                    rows: VecDeque::new(),
                },
                model_started: None,
                first_output_recorded: false,
                approval_started: None,
                question_started: None,
                compaction_started: None,
            }),
        }
    }

    pub(super) fn snapshot(&self) -> RunReport {
        self.active
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .report
            .clone()
    }

    pub(super) fn observe(&self, event: &AgentStreamEvent) {
        match event {
            AgentStreamEvent::TextDelta { .. }
            | AgentStreamEvent::ThinkingDelta { .. }
            | AgentStreamEvent::ToolCallStart { .. }
                if !self.waiting_for_output.load(Ordering::Relaxed) =>
            {
                return
            }
            AgentStreamEvent::RunStarted { .. }
            | AgentStreamEvent::MessageStart { .. }
            | AgentStreamEvent::TextDelta { .. }
            | AgentStreamEvent::ThinkingDelta { .. }
            | AgentStreamEvent::ToolCallStart { .. }
            | AgentStreamEvent::MessageEnd { .. }
            | AgentStreamEvent::ToolExecEnd { .. }
            | AgentStreamEvent::Retrying { .. }
            | AgentStreamEvent::ModelFallback { .. }
            | AgentStreamEvent::ToolApprovalRequested { .. }
            | AgentStreamEvent::ToolApprovalResolved { .. }
            | AgentStreamEvent::PlanReviewRequested { .. }
            | AgentStreamEvent::PlanReviewResolved { .. }
            | AgentStreamEvent::UserQuestionRequested { .. }
            | AgentStreamEvent::UserQuestionResolved { .. }
            | AgentStreamEvent::CompactionStart { .. }
            | AgentStreamEvent::CompactionEnd { .. }
            | AgentStreamEvent::RunFinished { .. } => {}
            _ => return,
        }
        let elapsed_ms = self.start.elapsed().as_millis() as u64;
        let mut active = self
            .active
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let (phase, duration_ms, status) = match event {
            AgentStreamEvent::RunStarted { .. } => (Phase::Start, None, None),
            AgentStreamEvent::MessageStart { .. } => {
                self.waiting_for_output.store(true, Ordering::Relaxed);
                active.model_started = Some(elapsed_ms);
                active.first_output_recorded = false;
                (Phase::Waiting, None, None)
            }
            AgentStreamEvent::TextDelta { .. }
            | AgentStreamEvent::ThinkingDelta { .. }
            | AgentStreamEvent::ToolCallStart { .. } => {
                self.waiting_for_output.store(false, Ordering::Relaxed);
                let Some(started) = active.model_started else {
                    return;
                };
                if active.first_output_recorded {
                    return;
                }
                active.first_output_recorded = true;
                (
                    Phase::FirstOutput,
                    Some(elapsed_ms.saturating_sub(started)),
                    None,
                )
            }
            AgentStreamEvent::MessageEnd {
                stop_reason,
                usage,
                api,
                ..
            } => {
                self.waiting_for_output.store(false, Ordering::Relaxed);
                active.report.protocol = Some(*api);
                let duration = active
                    .model_started
                    .take()
                    .map(|at| elapsed_ms.saturating_sub(at));
                (
                    Phase::Model,
                    usage
                        .as_ref()
                        .and_then(|usage| usage.duration_ms)
                        .or(duration),
                    Some(match stop_reason {
                        StopReason::Error => Status::Error,
                        StopReason::Aborted => Status::Aborted,
                        _ => Status::Completed,
                    }),
                )
            }
            AgentStreamEvent::ToolExecEnd {
                tool_name,
                duration_ms,
                is_error,
                ..
            } => {
                let phase = if tool_name.starts_with("mcp__")
                    || tool_name == crate::mcp::discovery::SEARCH_TOOL
                    || crate::mcp::resources::is_tool(tool_name)
                {
                    Phase::Mcp
                } else {
                    Phase::Tool
                };
                (
                    phase,
                    Some(*duration_ms),
                    Some(if *is_error {
                        Status::Error
                    } else {
                        Status::Completed
                    }),
                )
            }
            AgentStreamEvent::Retrying { delay_ms, .. } => (Phase::Retry, Some(*delay_ms), None),
            AgentStreamEvent::ModelFallback { .. } => (Phase::Fallback, None, None),
            AgentStreamEvent::ToolApprovalRequested { .. }
            | AgentStreamEvent::PlanReviewRequested { .. } => {
                active.approval_started = Some(elapsed_ms);
                return;
            }
            AgentStreamEvent::ToolApprovalResolved { .. }
            | AgentStreamEvent::PlanReviewResolved { .. } => (
                Phase::Approval,
                active
                    .approval_started
                    .take()
                    .map(|at| elapsed_ms.saturating_sub(at)),
                None,
            ),
            AgentStreamEvent::UserQuestionRequested { .. } => {
                active.question_started = Some(elapsed_ms);
                return;
            }
            AgentStreamEvent::UserQuestionResolved { .. } => (
                Phase::Question,
                active
                    .question_started
                    .take()
                    .map(|at| elapsed_ms.saturating_sub(at)),
                None,
            ),
            AgentStreamEvent::CompactionStart { .. } => {
                active.compaction_started = Some(elapsed_ms);
                return;
            }
            AgentStreamEvent::CompactionEnd { entry_id, .. } => (
                Phase::Compaction,
                active
                    .compaction_started
                    .take()
                    .map(|at| elapsed_ms.saturating_sub(at)),
                Some(if entry_id.is_empty() {
                    Status::Error
                } else {
                    Status::Completed
                }),
            ),
            AgentStreamEvent::RunFinished {
                status, error_kind, ..
            } => {
                active.report.error_kind = *error_kind;
                (
                    Phase::Finish,
                    None,
                    Some(match status.as_str() {
                        "completed" => Status::Completed,
                        "aborted" => Status::Aborted,
                        _ => Status::Error,
                    }),
                )
            }
            _ => return,
        };
        if active.report.rows.len() == TRACE_ROWS {
            active.report.rows.pop_front();
            active.report.dropped_rows += 1;
        }
        active.report.rows.push_back(Row {
            phase,
            elapsed_ms,
            duration_ms,
            status,
        });
    }
}

#[derive(Default)]
pub struct RunReports(Mutex<VecDeque<(String, RunReport)>>);

impl RunReports {
    pub(super) fn retain_latest(&self, session_id: &str, report: RunReport) {
        let mut reports = self.0.lock().unwrap_or_else(|error| error.into_inner());
        reports.retain(|(id, _)| id != session_id);
        if reports.len() == RECENT_REPORTS {
            reports.pop_front();
        }
        reports.push_back((session_id.to_string(), report));
    }

    pub fn latest(&self, session_id: &str) -> Option<RunReport> {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .iter()
            .find(|(id, _)| id == session_id)
            .map(|(_, report)| report.clone())
    }

    pub(crate) fn remove(&self, session_id: &str) {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|(id, _)| id != session_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::runner::ToolExecResultPayload;
    use crate::llm::ToolResultContentPart;

    #[test]
    fn report_retains_only_bounded_metadata_from_backend_events() {
        let recorder = RunRecorder::new("proof-run");
        recorder.observe(&AgentStreamEvent::RunStarted {
            session_id: "private-session".into(),
            run_id: "proof-run".into(),
        });
        recorder.observe(&AgentStreamEvent::MessageStart {
            entry_id: "private-entry".into(),
            role: "assistant".into(),
        });
        for _ in 0..100 {
            recorder.observe(&AgentStreamEvent::TextDelta {
                content_index: 0,
                delta: "private-prompt".into(),
            });
        }
        let first = serde_json::to_value(recorder.snapshot()).unwrap();
        assert_eq!(first["rows"].as_array().unwrap().len(), 3);
        assert_eq!(first["rows"][2]["phase"], "firstOutput");
        for _ in 0..100 {
            recorder.observe(&AgentStreamEvent::ToolExecEnd {
                tool_call_id: "private-call".into(),
                tool_name: "mcp__private_server".into(),
                is_error: true,
                duration_ms: 2,
                result: ToolExecResultPayload {
                    content: vec![ToolResultContentPart::Text {
                        text: "private-tool-output".into(),
                    }],
                    details: None,
                },
            });
        }
        recorder.observe(&AgentStreamEvent::RunFinished {
            session_id: "private-session".into(),
            run_id: "proof-run".into(),
            status: "error".into(),
            error: Some("private-provider-error".into()),
            error_kind: Some(RunErrorKind::from(&AppError::AuthMissing(
                "private-credential".into(),
            ))),
        });
        let report = serde_json::to_value(recorder.snapshot()).unwrap();
        assert_eq!(report["schemaVersion"], 1);
        assert_eq!(report["errorKind"], "authentication");
        assert_eq!(report["rows"].as_array().unwrap().len(), TRACE_ROWS);
        assert_eq!(report["rows"][TRACE_ROWS - 1]["phase"], "finish");
        assert_eq!(report["droppedRows"], 24);
        assert!(!report.to_string().contains("private"));
    }
}
