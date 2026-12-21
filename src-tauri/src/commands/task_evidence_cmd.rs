use std::path::Path;
use std::sync::Arc;

use tauri::State;

use crate::agent::state::AppRuntimeState;
use crate::config::paths::PiPaths;
use crate::error::{AppError, AppResult};
use crate::session::manager::SessionManager;
use crate::session::schema::{SessionHeader, SessionLine, SessionPayload};
use crate::session::task_artifacts::{self, ArtifactEdit, ArtifactLink, TaskArtifacts};
use crate::session::task_evidence::{
    team_completion, team_evidence, timeline_evidence, TaskEvidence, TaskEvidenceTarget,
};

#[tauri::command]
pub async fn task_get_evidence(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    target: TaskEvidenceTarget,
) -> AppResult<Option<TaskEvidence>> {
    let paths = PiPaths::resolve();
    resolve_task_evidence(
        &state,
        &session_id,
        target,
        &paths.sessions_dir(),
        Some(&paths.file_rewind_dir()),
    )
    .await
}

#[tauri::command]
pub async fn task_list_artifacts(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    target: TaskEvidenceTarget,
) -> AppResult<TaskArtifacts> {
    let session = loaded_session(&state, &session_id)?;
    let mgr = session.lock().await;
    task_artifacts::list(&mgr, &target)
}

#[tauri::command]
pub async fn task_edit_artifact(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    target: TaskEvidenceTarget,
    revision: String,
    edit: ArtifactEdit,
) -> AppResult<TaskArtifacts> {
    let session = loaded_session(&state, &session_id)?;
    let mut mgr = session.lock().await;
    ensure_branch_idle(&state, &session_id)?;
    if state.is_running(&session_id) {
        return Err(AppError::Session(
            "Wait for the agent to finish before editing linked artifacts".into(),
        ));
    }
    task_artifacts::edit(&mut mgr, target, &revision, edit)
}

#[tauri::command]
pub async fn task_artifact_destination(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    target: TaskEvidenceTarget,
    revision: String,
    id: String,
) -> AppResult<ArtifactLink> {
    let session = loaded_session(&state, &session_id)?;
    let mgr = session.lock().await;
    ensure_branch_idle(&state, &session_id)?;
    task_artifacts::destination(&mgr, &target, &revision, &id)
}

fn ensure_branch_idle(state: &AppRuntimeState, session_id: &str) -> AppResult<()> {
    if state.is_branch_switching(session_id) {
        return Err(AppError::Session(
            "The session is switching branches".into(),
        ));
    }
    Ok(())
}

fn loaded_session(
    state: &AppRuntimeState,
    session_id: &str,
) -> AppResult<Arc<tokio::sync::Mutex<SessionManager>>> {
    state
        .sessions
        .get(session_id)
        .map(|entry| Arc::clone(entry.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))
}

pub(crate) async fn resolve_task_evidence(
    state: &AppRuntimeState,
    session_id: &str,
    target: TaskEvidenceTarget,
    sessions_dir: &Path,
    rewind_dir: Option<&Path>,
) -> AppResult<Option<TaskEvidence>> {
    let session = loaded_session(state, session_id)?;
    let mgr = session.lock().await;
    let path = mgr.active_path_entries();
    let local_evidence = |evidence, header, leaf| {
        let session = Arc::clone(&session);
        async move {
            let evidence = attach_net_changes(evidence, header, rewind_dir).await?;
            let is_current = session.lock().await.active_leaf_id == leaf;
            Ok(evidence.filter(|_| is_current))
        }
    };
    let task_id = match target {
        TaskEvidenceTarget::Timeline { tree_id, task_id } => {
            let evidence = timeline_evidence(&path, &tree_id, &task_id);
            let header = mgr.header.clone();
            let leaf = mgr.active_leaf_id.clone();
            drop(mgr);
            return local_evidence(evidence, header, leaf).await;
        }
        TaskEvidenceTarget::Team { task_id } => task_id,
    };

    let Some((index, completion)) = team_completion(&path, &mgr.header.id, &task_id) else {
        return Ok(None);
    };
    if completion.session_id == mgr.header.id {
        let evidence = team_evidence(&path, completion, &task_id, Some(index));
        let header = mgr.header.clone();
        let leaf = mgr.active_leaf_id.clone();
        drop(mgr);
        return local_evidence(evidence, header, leaf).await;
    }
    let completion = completion.clone();
    let folder = mgr.file_path.parent().map(Path::to_path_buf);
    drop(mgr);

    let mut child_id = completion.session_id.clone();
    let mut evidence = None;
    let mut descendant: Option<String> = None;
    for _ in 0..32 {
        let Some(child) = load_child(state, &child_id, folder.as_deref(), sessions_dir).await
        else {
            return Ok(None);
        };
        let child = child.lock().await;
        let path = child.active_path_entries();
        if child.header.id != child_id || child.header.origin.as_deref() != Some("subagent") {
            return Ok(None);
        }
        if let Some(ref descendant) = descendant {
            if !owns_child(&path, descendant) {
                return Ok(None);
            }
        } else {
            evidence = team_evidence(&path, &completion, &task_id, None)
                .map(|value| (value, child.header.clone()));
            if evidence.is_none() {
                return Ok(None);
            }
        }
        let Some(parent) = child.header.parent_session.as_ref() else {
            return Ok(None);
        };
        if parent == session_id {
            drop(child);
            let Some((evidence, header)) = evidence else {
                return Ok(None);
            };
            let evidence = attach_net_changes(Some(evidence), header, rewind_dir).await?;
            let mgr = session.lock().await;
            let path = mgr.active_path_entries();
            let is_current =
                team_completion(&path, session_id, &task_id).is_some_and(|(index, current)| {
                    current == &completion && owns_child(&path[..index], &child_id)
                });
            return Ok(evidence.filter(|_| is_current));
        }
        if parent == &child_id {
            return Ok(None);
        }
        descendant = Some(child_id);
        child_id = parent.clone();
    }
    Ok(None)
}

async fn attach_net_changes(
    evidence: Option<TaskEvidence>,
    header: SessionHeader,
    rewind_dir: Option<&Path>,
) -> AppResult<Option<TaskEvidence>> {
    let Some(mut evidence) = evidence else {
        return Ok(None);
    };
    let Some(rewind_dir) = rewind_dir.map(Path::to_owned) else {
        return Ok(Some(evidence));
    };
    tokio::task::spawn_blocking(move || {
        evidence.add_net_changes(&header, &rewind_dir);
        Some(evidence)
    })
    .await
    .map_err(|err| AppError::Internal(format!("Task evidence worker failed: {err}")))
}

fn owns_child(path: &[&SessionLine], id: &str) -> bool {
    path.iter()
        .rev()
        .take_while(|entry| !matches!(entry.payload, SessionPayload::SubagentDescriptor { .. }))
        .any(|entry| matches!(&entry.payload, SessionPayload::SubagentCatalog { child_id, .. } if child_id == id))
}

async fn load_child(
    state: &AppRuntimeState,
    child_id: &str,
    folder: Option<&Path>,
    sessions_dir: &Path,
) -> Option<Arc<tokio::sync::Mutex<SessionManager>>> {
    if let Some(child) = state
        .sessions
        .get(child_id)
        .map(|entry| Arc::clone(entry.value()))
    {
        return Some(child);
    }
    if uuid::Uuid::parse_str(child_id).is_err() {
        return None;
    }
    let folder = folder?.to_owned();
    let sessions_dir = sessions_dir.to_owned();
    let child_id = child_id.to_owned();
    let mgr = tokio::task::spawn_blocking(move || {
        let sessions_dir = sessions_dir.canonicalize().ok()?;
        let folder = folder.canonicalize().ok()?;
        if !folder.starts_with(&sessions_dir) {
            return None;
        }
        let suffix = format!("_{child_id}.jsonl");
        let mut files = std::fs::read_dir(folder).ok()?.flatten().filter(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.ends_with(&suffix))
        });
        let path = files.next()?.path().canonicalize().ok()?;
        if files.next().is_some() || !path.starts_with(&sessions_dir) || !path.is_file() {
            return None;
        }
        SessionManager::open(&path).ok()
    })
    .await
    .ok()
    .flatten()?;
    Some(Arc::new(tokio::sync::Mutex::new(mgr)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::models::ApiProtocol;
    use crate::config::settings::ThinkingLevel;
    use crate::llm::{AgentMessage, AssistantContentPart, ToolResultContentPart, UserContentPart};
    use crate::session::task_evidence::{CommandOutcome, TeamCompletion};
    use crate::session::team::{TeamTaskSnapshot, TeamTaskStatus};
    use serde_json::json;

    fn append(mgr: &mut SessionManager, payload: SessionPayload) -> SessionLine {
        mgr.append_payload(payload).unwrap()
    }

    fn bash(mgr: &mut SessionManager, command: &str, exit_code: i32) {
        append(
            mgr,
            SessionPayload::BashExecution {
                command: command.into(),
                output: command.into(),
                exit_code: Some(exit_code),
                cancelled: false,
                truncated: false,
                full_output_path: None,
                exclude_from_context: false,
            },
        );
    }

    fn assistant(mgr: &mut SessionManager, completion: &str) -> SessionLine {
        append(
            mgr,
            SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![AssistantContentPart::ToolCall {
                        id: completion.into(),
                        name: "team_task_update".into(),
                        arguments: json!({"task_id": "task-1", "action": "complete"}),
                    }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "mock".into(),
                    model: "model".into(),
                    usage: None,
                    stop_reason: None,
                    error_message: None,
                    timestamp: 2,
                },
            },
        )
    }

    fn task(
        status: TeamTaskStatus,
        revision: u64,
        completion: Option<TeamCompletion>,
    ) -> SessionPayload {
        SessionPayload::TeamTaskUpdate {
            task: TeamTaskSnapshot {
                id: "task-1".into(),
                revision,
                subject: "Task".into(),
                description: String::new(),
                status,
                owner_id: Some("other".into()),
                owner_name: Some("other".into()),
                blocked_by: Vec::new(),
                write_scopes: Vec::new(),
            },
            completion,
        }
    }

    #[tokio::test]
    async fn team_uses_durable_completer_evidence_and_clears_it_on_reopen() {
        let directory =
            std::env::temp_dir().join(format!("pragent-team-receipt-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let mut root = SessionManager::create_with_options(
            Path::new("."),
            Some(&directory),
            true,
            "mock",
            "model",
            ThinkingLevel::Off,
            None,
        )
        .unwrap();
        let root_id = root.header.id.clone();
        let mut child = SessionManager::create_subagent_child(
            Path::new("."),
            true,
            Some(&directory),
            &root_id,
            1,
            "mock",
            "model",
            ThinkingLevel::Off,
            &[],
            SessionPayload::SubagentDescriptor {
                mode: "fork".into(),
                label: "worker".into(),
                agent_provider: "mock".into(),
                agent_model: "model".into(),
                thinking_level: ThinkingLevel::Off,
                inherited_entry_count: 0,
                permission_mode: None,
            },
            None,
        )
        .unwrap();
        let child_id = child.header.id.clone();
        let before_spawn = append(&mut root, task(TeamTaskStatus::InProgress, 1, None));
        append(
            &mut root,
            SessionPayload::SubagentCatalog {
                child_id: child_id.clone(),
                name: "worker".into(),
                label: "worker".into(),
                mode: "fork".into(),
                provider: "mock".into(),
                model_id: "model".into(),
                created_at: 1,
            },
        );
        bash(&mut root, "pnpm test", 0);
        append(
            &mut child,
            SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "Verify the build".into(),
                    }],
                    timestamp: 1,
                },
            },
        );
        let completed_call = assistant(&mut child, "child-complete");
        bash(&mut child, "cargo test", 101);
        append(
            &mut child,
            SessionPayload::Message {
                message: AgentMessage::ToolResult {
                    tool_call_id: "child-complete".into(),
                    tool_name: "team_task_update".into(),
                    content: vec![ToolResultContentPart::Text {
                        text: "Completed".into(),
                    }],
                    is_error: false,
                    details: None,
                    timestamp: 3,
                },
            },
        );
        bash(&mut child, "go test", 0);
        let completion = TeamCompletion {
            root_session_id: root_id.clone(),
            session_id: child_id,
            agent_name: "worker".into(),
            assistant_entry_id: completed_call.id,
            tool_call_id: "child-complete".into(),
        };
        append(
            &mut root,
            task(TeamTaskStatus::Completed, 2, Some(completion.clone())),
        );
        append(&mut root, task(TeamTaskStatus::Completed, 3, None));
        let edit = append(&mut root, task(TeamTaskStatus::InProgress, 1, None));

        let state = AppRuntimeState::new();
        let root = Arc::new(tokio::sync::Mutex::new(
            SessionManager::open(&root.file_path).unwrap(),
        ));
        state.sessions.insert(root_id.clone(), Arc::clone(&root));
        let receipt = || {
            resolve_task_evidence(
                &state,
                &root_id,
                TaskEvidenceTarget::Team {
                    task_id: "task-1".into(),
                },
                &directory,
                None,
            )
        };
        let evidence = receipt().await.unwrap().unwrap();
        assert_eq!(evidence.source_agent.as_deref(), Some("worker"));
        assert_eq!(evidence.commands.len(), 1);
        assert_eq!(evidence.commands[0].command, "cargo test");
        assert_eq!(evidence.commands[0].outcome, CommandOutcome::Failed);

        {
            let mut root = root.lock().await;
            root.active_leaf_id = Some(before_spawn.id);
            append(
                &mut root,
                task(TeamTaskStatus::Completed, 2, Some(completion)),
            );
        }
        assert!(receipt().await.unwrap().is_none());
        {
            let mut root = root.lock().await;
            root.active_leaf_id = Some(edit.id);
            append(&mut root, task(TeamTaskStatus::Pending, 4, None));
            append(&mut root, task(TeamTaskStatus::InProgress, 5, None));
            append(&mut root, task(TeamTaskStatus::Completed, 6, None));
        }
        assert!(receipt().await.unwrap().is_none());
        {
            let mut root = root.lock().await;
            append(&mut root, task(TeamTaskStatus::Pending, 7, None));
            append(&mut root, task(TeamTaskStatus::InProgress, 8, None));
            let lead_entry = assistant(&mut root, "lead-complete");
            append(
                &mut root,
                task(
                    TeamTaskStatus::Completed,
                    9,
                    Some(TeamCompletion {
                        root_session_id: root_id.clone(),
                        session_id: root_id.clone(),
                        agent_name: "lead".into(),
                        assistant_entry_id: lead_entry.id,
                        tool_call_id: "lead-complete".into(),
                    }),
                ),
            );
        }
        let evidence = receipt().await.unwrap().unwrap();
        assert_eq!(evidence.source_agent.as_deref(), Some("lead"));
        assert_eq!(evidence.commands[0].command, "pnpm test");
        std::fs::remove_dir_all(directory).unwrap();
    }
}
