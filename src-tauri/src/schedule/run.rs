use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use tokio::sync::{mpsc, Mutex};
use tokio_util::sync::CancellationToken;

use super::{ObservationSummary, Status, Task};
use crate::agent::mandate::{ExecutionMandate, RuleMode};
use crate::agent::runner::{start_agent_run_with_sink, AgentStreamEvent, EventSink};
use crate::agent::state::{ActiveRunHandle, AppRuntimeState};
use crate::config::{paths::PiPaths, settings::ThinkingLevel};
use crate::llm::{AgentMessage, StopReason, UserContentPart};
use crate::session::{manager::SessionManager, schema::SessionPayload};

const RUN_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_SUMMARY_CHARS: usize = 600;

const OBSERVE_PROMPT_APPENDIX: &str = "\n\n\
You are running a scheduled rule in `observe` (DRY-RUN) mode. \
Do NOT attempt to write files, run commands, or perform side effects; inspect only with the allowed read-only tools (if any) and evaluate whether this rule should take action right now.\n\
End your response with a JSON block wrapped strictly in `<observation_result>...</observation_result>`:\n\
`<observation_result>{\"wouldAct\": boolean, \"summary\": \"concise 1-2 sentence assessment of what you would do or why no action is needed\", \"proposedTools\": [\"tool_name\"], \"proposedTargets\": [\"file_or_target\"]}</observation_result>`";

pub(super) async fn execute(
    paths: &PiPaths,
    state: Arc<AppRuntimeState>,
    task: &Task,
    cancel: CancellationToken,
) -> (Status, Option<PathBuf>, Option<ObservationSummary>) {
    let mut session_path = None;
    let mut observation = None;
    let status = tokio::select! {
        biased;
        _ = cancel.cancelled() => Status::Cancelled,
        result = tokio::time::timeout(
            RUN_TIMEOUT,
            execute_inner(paths, state, task, &mut session_path, &mut observation, cancel.clone()),
        ) => result.unwrap_or(Status::TimedOut),
    };
    (status, session_path, observation)
}

async fn execute_inner(
    paths: &PiPaths,
    state: Arc<AppRuntimeState>,
    task: &Task,
    session_path: &mut Option<PathBuf>,
    observation: &mut Option<ObservationSummary>,
    cancel: CancellationToken,
) -> Status {
    let Ok((model, _config)) = task.resolve(paths) else {
        return Status::Rejected;
    };
    let cwd = PathBuf::from(crate::workspace::format_display_path(&task.cwd));
    let mandate = ExecutionMandate {
        origin: format!("schedule:{}", task.id),
        scope: task.scope,
        mode: task.mode,
        workspace_root: cwd.clone(),
        trust_revision: task.trust_revision.clone(),
        trust_grant: Some(task.trust_grant.clone()),
        policy_version: task.policy_version,
        isolate_untrusted_context: true,
    };
    let Ok(mut options) = mandate.to_run_options(paths, &cwd) else {
        return Status::Rejected;
    };
    options.agent_dir_override = Some(paths.agent_dir.clone());
    if task.mode == RuleMode::Observe {
        options.append_system_prompt = Some(OBSERVE_PROMPT_APPENDIX.to_string());
    }

    let dir = paths
        .sessions_dir()
        .join(crate::session::path::encode_cwd(&cwd));
    let Ok(mut session) = SessionManager::create_with_options(
        &cwd,
        Some(&dir),
        true,
        &model.provider,
        &model.id,
        ThinkingLevel::Off,
        None,
    ) else {
        return Status::Failed;
    };
    *session_path = Some(session.file_path.clone());
    let session_id = session.header.id.clone();

    let user = AgentMessage::User {
        content: vec![UserContentPart::Text {
            text: task.prompt.clone(),
        }],
        timestamp: Utc::now().timestamp_millis(),
    };
    let saved_user = match session
        .append_payload(SessionPayload::SessionInfo {
            name: Some(format!("[{}] {}", mode_badge(task.mode), task.name)),
        })
        .and_then(|_| {
            session.append_payload(SessionPayload::Message {
                message: user.clone(),
            })
        })
        .and_then(|saved| session.sync_session_log().map(|_| saved))
    {
        Ok(saved) => saved,
        Err(_) => return Status::Failed,
    };

    let session_arc = Arc::new(Mutex::new(session));
    let run_id = uuid::Uuid::new_v4().to_string();
    let handle = ActiveRunHandle::new(run_id.clone());
    let run_cancel = handle.cancel.clone();
    let _cancel_guard = run_cancel.clone().drop_guard();
    tokio::spawn({
        let parent_cancel = cancel.clone();
        async move {
            parent_cancel.cancelled().await;
            run_cancel.cancel();
        }
    });

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<AgentStreamEvent>();
    let runner_handle = tokio::spawn(start_agent_run_with_sink(
        state,
        Arc::clone(&session_arc),
        session_id,
        run_id,
        crate::agent::runner::InitialUserMessage::Saved(Box::new(saved_user)),
        handle,
        options,
        EventSink::Channel(ev_tx),
    ));

    let mut current_text = String::new();
    let mut last_non_empty_text = String::new();
    let mut run_failed = false;
    let mut aborted = false;

    while let Some(ev) = ev_rx.recv().await {
        match ev {
            AgentStreamEvent::TextDelta { delta, .. } => {
                current_text.push_str(&delta);
            }
            AgentStreamEvent::MessageEnd { stop_reason, .. } => {
                if !current_text.trim().is_empty() {
                    last_non_empty_text = current_text.trim().to_string();
                }
                current_text.clear();
                if stop_reason == StopReason::Error {
                    run_failed = true;
                } else if stop_reason == StopReason::Aborted {
                    aborted = true;
                }
            }
            AgentStreamEvent::RunFinished { status, error, .. } => {
                if status == "aborted" {
                    aborted = true;
                } else if status != "completed" || error.is_some() {
                    run_failed = true;
                }
                break;
            }
            _ => {}
        }
    }
    let _ = runner_handle.await;

    if task.resolve(paths).is_err() {
        return Status::Rejected;
    }
    if aborted || cancel.is_cancelled() {
        return Status::Cancelled;
    }
    if run_failed {
        return Status::Failed;
    }
    if task.mode == RuleMode::Observe {
        let source = if !last_non_empty_text.is_empty() {
            last_non_empty_text
        } else {
            current_text
        };
        *observation = Some(parse_observation_summary(&source));
    }
    Status::Completed
}

fn mode_badge(mode: RuleMode) -> &'static str {
    match mode {
        RuleMode::Observe => "observe",
        RuleMode::Enforce => "enforce",
    }
}

pub(crate) fn parse_observation_summary(raw: &str) -> ObservationSummary {
    if let Some(start) = raw.find("<observation_result>") {
        let rest = &raw[start + "<observation_result>".len()..];
        if let Some(end) = rest.find("</observation_result>") {
            let candidate = rest[..end].trim();
            if let Ok(parsed) = serde_json::from_str::<ObservationSummary>(candidate) {
                return parsed;
            }
        }
    }
    let trimmed = raw.trim();
    let snippet: String = trimmed.chars().take(MAX_SUMMARY_CHARS).collect();
    ObservationSummary {
        would_act: !snippet.is_empty(),
        summary: if snippet.is_empty() {
            "No observation text produced.".to_string()
        } else if trimmed.chars().count() > MAX_SUMMARY_CHARS {
            format!("{snippet}…")
        } else {
            snippet
        },
        proposed_tools: Vec::new(),
        proposed_targets: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_structured_observation_block() {
        let text = "Checked Cargo.toml.\n<observation_result>{\"wouldAct\":true,\"summary\":\"Would update dependency version\",\"proposedTools\":[\"edit\"],\"proposedTargets\":[\"Cargo.toml\"]}</observation_result>";
        let parsed = parse_observation_summary(text);
        assert!(parsed.would_act);
        assert_eq!(parsed.summary, "Would update dependency version");
        assert_eq!(parsed.proposed_tools, vec!["edit"]);
        assert_eq!(parsed.proposed_targets, vec!["Cargo.toml"]);
    }

    #[test]
    fn falls_back_to_plain_summary_when_observation_tag_absent() {
        let parsed = parse_observation_summary("Workspace clean, nothing to fix.");
        assert!(parsed.would_act);
        assert_eq!(parsed.summary, "Workspace clean, nothing to fix.");
    }
}
