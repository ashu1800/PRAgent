use std::path::PathBuf;
use std::sync::Arc;

use chrono::Utc;
use serde::Serialize;
use serde_json::json;
use tauri::State;

use crate::agent::runner::AgentStreamEvent;
use crate::agent::state::{AppRuntimeState, QueuedInput};
use crate::config::paths::PiPaths;
use crate::config::settings::{load_settings, merge_settings, PiSettings};
use crate::error::{AppError, AppResult};
use crate::session::schema::SessionPayload;
use crate::session::timeline::{
    measure_all, new_id, pending_control_exists, priorities_of, prioritized_tasks,
    restore_checkpoint_from_str, AnnotationControl, AnnotationTarget, ControlAction,
    ControlDelivery, Priority, TimelineAnnotation, TimelineView, CHECKPOINT_BYTES,
    DEFAULT_MAX_TREES, MAX_ANNOTATIONS,
};
use crate::tools::resolve_workspace_read_path;

fn load_effective_settings(cwd: &std::path::Path) -> PiSettings {
    let paths = PiPaths::resolve();
    let global = load_settings(&paths.global_settings_path()).unwrap_or_default();
    let proj = crate::config::settings::load_project_settings(&paths, cwd)
        .ok()
        .flatten();
    merge_settings(&global, proj.as_ref())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineActionResult {
    pub view: TimelineView,
    pub annotation_id: Option<String>,
    pub tree_id: Option<String>,
    pub reused: bool,
    pub notified: bool,
    pub prompt_to_send: Option<String>,
}

fn format_annotation_prompt(view: &TimelineView, ann: &TimelineAnnotation) -> String {
    let context_json = match &ann.target {
        AnnotationTarget::Report { report } => view
            .reports
            .iter()
            .find(|r| r.id == *report)
            .map(|r| {
                json!({
                    "kind": "report",
                    "report": r.id,
                    "level": r.level,
                    "start": r.start,
                    "end": r.end,
                    "summary": r.summary,
                })
            })
            .unwrap_or_else(|| json!({ "kind": "report", "report": report })),
        AnnotationTarget::Tree { tree } => view
            .trees
            .iter()
            .find(|t| t.id == *tree)
            .map(|t| {
                json!({
                    "kind": "tree",
                    "tree": t.id,
                    "treeTitle": t.title,
                    "description": t.description,
                })
            })
            .unwrap_or_else(|| json!({ "kind": "tree", "tree": tree })),
        AnnotationTarget::Task { tree, task } => view
            .trees
            .iter()
            .find(|t| t.id == *tree)
            .and_then(|t| {
                let m = measure_all(&t.tasks);
                let tk = t.tasks.iter().find(|item| item.id == *task)?;
                let prog = m.get(&Some(tk.id.clone()));
                Some(json!({
                    "kind": "task",
                    "tree": t.id,
                    "treeTitle": t.title,
                    "task": tk.id,
                    "taskTitle": tk.title,
                    "status": prog.map(|p| p.status).unwrap_or(tk.status),
                    "progress": prog.map(|p| p.progress),
                    "description": tk.description,
                    "note": tk.note,
                    "priority": tk.priority,
                }))
            })
            .unwrap_or_else(|| json!({ "kind": "task", "tree": tree, "task": task })),
    };

    if let Some(ctrl) = &ann.control {
        format!(
            "Timeline work control request ({}):\nReply reference: {}\nContext: {}\nUser request: {}\n\nRecord new tasks with timeline_task_create and task state changes with timeline_task_update, then use timeline_reply with id=\"{}\" to report the outcome or blocker.",
            match ctrl.action {
                ControlAction::Pause => "pause",
                ControlAction::Resume => "resume",
            },
            ann.id,
            context_json,
            ann.text,
            ann.id
        )
    } else {
        format!(
            "Timeline discussion:\nReply reference: {}\nContext: {}\nUser message: {}\n\nAt a safe checkpoint, address the user's message. Save the outcome with timeline_reply using id=\"{}\", then continue ongoing work.",
            ann.id,
            context_json,
            ann.text,
            ann.id
        )
    }
}

fn try_enqueue_steering(
    state: &AppRuntimeState,
    mgr: &mut crate::session::manager::SessionManager,
    session_id: &str,
    prompt_text: &str,
) -> bool {
    let Some(active) = state.active_runs.get(session_id) else {
        return false;
    };
    match active.enqueue_input(
        mgr,
        QueuedInput::new(prompt_text.into(), Vec::new(), "steer"),
    ) {
        Ok(()) => true,
        Err(err) => {
            tracing::warn!("Could not queue Timeline input: {err}");
            false
        }
    }
}

#[tauri::command]
pub async fn timeline_get_view(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
) -> AppResult<TimelineView> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;
    let mgr = session_arc.lock().await;
    let settings = load_effective_settings(std::path::Path::new(&mgr.header.cwd));
    Ok(mgr.build_context(&settings).timeline_state.view)
}

#[tauri::command]
pub async fn timeline_annotate(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    id: String,
    target: AnnotationTarget,
    text: String,
) -> AppResult<TimelineActionResult> {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 4000 {
        return Err(AppError::InvalidArg(
            "Annotation text must be 1–4000 characters.".to_string(),
        ));
    }
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;

    let (view, ann, existing, notified, prompt) = {
        let mut mgr = session_arc.lock().await;
        if state.is_branch_switching(&session_id) {
            return Err(AppError::Session(
                "A branch switch is in progress for this session".into(),
            ));
        }
        let settings = load_effective_settings(std::path::Path::new(&mgr.header.cwd));
        let view = mgr.build_context(&settings).timeline_state.view;
        if let Some(prev) = view.annotations.iter().find(|a| a.id == id).cloned() {
            if prev.control.is_some() || prev.text != trimmed || prev.target != target {
                return Err(AppError::InvalidArg(
                    "An annotation identity cannot be reused for different content.".to_string(),
                ));
            }
            (view, prev, true, false, None)
        } else {
            if view.annotations.len() >= MAX_ANNOTATIONS {
                return Err(AppError::Session(
                    "Maximum annotations reached for this session.".to_string(),
                ));
            }
            let target_ok = match &target {
                AnnotationTarget::Report { report } => view.reports.iter().any(|r| r.id == *report),
                AnnotationTarget::Tree { tree } => view.trees.iter().any(|t| t.id == *tree),
                AnnotationTarget::Task { tree, task } => view.trees.iter().any(|t| {
                    t.id == *tree
                        && t.tasks.iter().any(|tk| {
                            tk.id == *task
                                && tk.status != crate::session::timeline::TaskStatus::Retired
                        })
                }),
            };
            if !target_ok {
                return Err(AppError::NotFound(
                    "Unknown available Timeline target.".to_string(),
                ));
            }
            let ann = TimelineAnnotation {
                id: id.clone(),
                target,
                text: trimmed.to_string(),
                created_at: Utc::now().timestamp_millis(),
                reply: None,
                control: None,
            };
            mgr.append_payload(SessionPayload::TimelineAnnotationAdd {
                annotation: ann.clone(),
            })?;
            let next_view = mgr.build_context(&settings).timeline_state.view;
            let prompt = format_annotation_prompt(&next_view, &ann);
            let notified = try_enqueue_steering(&state, &mut mgr, &session_id, &prompt);
            (
                next_view,
                ann,
                false,
                notified,
                (!notified).then_some(prompt),
            )
        }
    };

    if let Some(active) = state.active_runs.get(&session_id) {
        active.emit_event(AgentStreamEvent::TimelineUpdated {
            session_id: session_id.clone(),
            timeline: view.clone(),
        });
    }

    Ok(TimelineActionResult {
        view,
        annotation_id: Some(ann.id),
        tree_id: None,
        reused: existing,
        notified,
        prompt_to_send: prompt,
    })
}

#[tauri::command]
pub async fn timeline_control_task(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    action: ControlAction,
    tree_id: String,
    task_id: Option<String>,
) -> AppResult<TimelineActionResult> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;

    let target = match task_id {
        Some(tid) => AnnotationTarget::Task {
            tree: tree_id.clone(),
            task: tid,
        },
        None => AnnotationTarget::Tree {
            tree: tree_id.clone(),
        },
    };

    let text = match action {
        ControlAction::Pause => "At a safe checkpoint, pause active and pending tasks in this scope and record why. Keep saved progress and existing blockers. Continue other requested work if any, or finish the turn.".to_string(),
        ControlAction::Resume => "Continue the selected work, preserving progress. Check blocked dependencies and activate an eligible leaf before working.".to_string(),
    };

    let (ann_id, final_view, notified, is_running, prompt) = {
        let mut mgr = session_arc.lock().await;
        if state.is_branch_switching(&session_id) {
            return Err(AppError::Session(
                "A branch switch is in progress for this session".into(),
            ));
        }
        let settings = load_effective_settings(std::path::Path::new(&mgr.header.cwd));
        let cur_view = mgr.build_context(&settings).timeline_state.view;
        let now = Utc::now().timestamp_millis();
        if pending_control_exists(&cur_view.annotations, &target, &cur_view.trees, now) {
            return Err(AppError::Session(
                "A control request for this scope is already awaiting confirmation.".to_string(),
            ));
        }
        if cur_view.annotations.len() >= MAX_ANNOTATIONS {
            return Err(AppError::Session(
                "Maximum annotations reached for this session.".to_string(),
            ));
        }
        let ann = TimelineAnnotation {
            id: new_id("note", None),
            target,
            text,
            created_at: now,
            reply: None,
            control: Some(AnnotationControl {
                action,
                delivery: ControlDelivery::Sending,
                outcome: None,
            }),
        };
        mgr.append_payload(SessionPayload::TimelineAnnotationAdd {
            annotation: ann.clone(),
        })?;
        let next_view = mgr.build_context(&settings).timeline_state.view;
        let prompt = format_annotation_prompt(&next_view, &ann);
        let ann_id = ann.id;
        let is_running = state.active_runs.contains_key(&session_id);
        let notified = is_running && try_enqueue_steering(&state, &mut mgr, &session_id, &prompt);
        if is_running {
            mgr.append_payload(SessionPayload::TimelineAnnotationDelivery {
                annotation_id: ann_id.clone(),
                delivery: if notified {
                    ControlDelivery::Accepted
                } else {
                    ControlDelivery::Unknown
                },
            })?;
        }
        let final_view = mgr.build_context(&settings).timeline_state.view;
        (ann_id, final_view, notified, is_running, prompt)
    };

    if let Some(active) = state.active_runs.get(&session_id) {
        active.emit_event(AgentStreamEvent::TimelineUpdated {
            session_id: session_id.clone(),
            timeline: final_view.clone(),
        });
    }

    Ok(TimelineActionResult {
        view: final_view,
        annotation_id: Some(ann_id),
        tree_id: Some(tree_id),
        reused: false,
        notified,
        prompt_to_send: if !is_running { Some(prompt) } else { None },
    })
}

#[tauri::command]
pub async fn timeline_mark_delivery(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    id: String,
    delivery: ControlDelivery,
) -> AppResult<TimelineView> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;
    let mut mgr = session_arc.lock().await;
    let settings = load_effective_settings(std::path::Path::new(&mgr.header.cwd));
    mgr.append_payload(SessionPayload::TimelineAnnotationDelivery {
        annotation_id: id,
        delivery,
    })?;
    let view = mgr.build_context(&settings).timeline_state.view;
    if let Some(active) = state.active_runs.get(&session_id) {
        active.emit_event(AgentStreamEvent::TimelineUpdated {
            session_id,
            timeline: view.clone(),
        });
    }
    Ok(view)
}

#[tauri::command]
pub async fn timeline_set_priority(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    tree_id: String,
    task_id: String,
    priority: Option<Priority>,
) -> AppResult<TimelineView> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;

    let view = {
        let mut mgr = session_arc.lock().await;
        if state.is_branch_switching(&session_id) {
            return Err(AppError::Session(
                "A branch switch is in progress for this session".into(),
            ));
        }
        let settings = load_effective_settings(std::path::Path::new(&mgr.header.cwd));
        let prev_view = mgr.build_context(&settings).timeline_state.view;
        let prev_tree = prev_view
            .trees
            .iter()
            .find(|t| t.id == tree_id)
            .ok_or_else(|| AppError::NotFound("Unknown Timeline tree.".to_string()))?;
        let prev_task = prev_tree
            .tasks
            .iter()
            .find(|t| t.id == task_id && t.status != crate::session::timeline::TaskStatus::Retired)
            .ok_or_else(|| AppError::NotFound("Unknown available Timeline task.".to_string()))?;

        if prev_task.priority == priority {
            return Ok(prev_view);
        }
        let was_p0_explicit = prev_task.priority == Some(Priority::P0);
        let was_p0_eff = priorities_of(&prev_tree.tasks)
            .get(&task_id)
            .copied()
            .flatten()
            == Some(Priority::P0);

        mgr.append_payload(SessionPayload::TimelinePriority {
            tree_id: tree_id.clone(),
            task_id: task_id.clone(),
            priority,
            created_at: Utc::now().timestamp_millis(),
        })?;
        let next_view = mgr.build_context(&settings).timeline_state.view;
        let now_p0_eff = next_view
            .trees
            .iter()
            .find(|t| t.id == tree_id)
            .and_then(|t| priorities_of(&t.tasks).get(&task_id).copied().flatten())
            == Some(Priority::P0);
        let changed =
            priority == Some(Priority::P0) || was_p0_explicit || (was_p0_eff != now_p0_eff);
        if changed && state.active_runs.contains_key(&session_id) {
            let prios = prioritized_tasks(&next_view.trees, 12);
            let msg = format!(
                "Timeline priority update: P0 changed. At the next safe checkpoint, prefer the highest-priority eligible work within the current goal.\nEligible prioritized tasks: {}",
                serde_json::to_string(&prios).unwrap_or_else(|_| "[]".to_string())
            );
            try_enqueue_steering(&state, &mut mgr, &session_id, &msg);
        }
        next_view
    };

    if let Some(active) = state.active_runs.get(&session_id) {
        active.emit_event(AgentStreamEvent::TimelineUpdated {
            session_id,
            timeline: view.clone(),
        });
    }

    Ok(view)
}

fn import_checkpoint_into_session(
    mgr: &mut crate::session::manager::SessionManager,
    settings: &PiSettings,
    call_id: &str,
    content: &str,
    copy: bool,
    should_continue: bool,
) -> AppResult<(TimelineView, String, bool, Option<String>)> {
    let view = mgr.build_context(settings).timeline_state.view;
    let deterministic_id = new_id("tree", Some(content));
    let existing = if !copy {
        view.trees.iter().find(|t| t.id == deterministic_id)
    } else {
        None
    };

    if let Some(found) = existing {
        let tid = found.id.clone();
        mgr.append_payload(SessionPayload::TimelineSelect {
            call_id: call_id.to_string(),
            tree_id: tid.clone(),
        })?;
        let updated = mgr.build_context(settings).timeline_state.view;
        let prompt = if should_continue {
            Some(format!(
                "Continue working on the selected Timeline task tree `{}` (id: `{tid}`). Call timeline_pull to check active or pending tasks and proceed.",
                found.title
            ))
        } else {
            None
        };
        return Ok((updated, tid, true, prompt));
    }

    if view.trees.len() >= DEFAULT_MAX_TREES {
        return Err(AppError::Session(format!(
            "At most {DEFAULT_MAX_TREES} task trees."
        )));
    }

    let tree_id = if view.trees.iter().any(|t| t.id == deterministic_id) {
        new_id("tree", None)
    } else {
        deterministic_id
    };
    let now = Utc::now().timestamp_millis();
    let (tree, annotations, _resume) =
        restore_checkpoint_from_str(content, &tree_id, now).map_err(AppError::InvalidArg)?;

    if view.annotations.len() + annotations.len() > MAX_ANNOTATIONS {
        return Err(AppError::Session(
            "Importing discussions would exceed the session annotation limit.".to_string(),
        ));
    }

    let title = tree.title.clone();
    mgr.append_payload(SessionPayload::TimelineImport {
        call_id: call_id.to_string(),
        tree,
        annotations,
    })?;

    let updated = mgr.build_context(settings).timeline_state.view;
    let prompt = if should_continue {
        Some(format!(
            "An exported Timeline task tree `{title}` (id: `{tree_id}`) was imported. Active tasks were paused on import; review the plan with timeline_read / timeline_pull and continue the work."
        ))
    } else {
        None
    };
    Ok((updated, tree_id, false, prompt))
}

#[tauri::command]
pub async fn timeline_import_tree(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    call_id: String,
    content: String,
    copy: bool,
    should_continue: bool,
) -> AppResult<TimelineActionResult> {
    if state.is_running(&session_id) {
        return Err(AppError::Session(
            "Wait for the current turn to finish, or stop it before importing a task tree."
                .to_string(),
        ));
    }
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;

    let (view, tree_id, reused, prompt) = {
        let mut mgr = session_arc.lock().await;
        let settings = load_effective_settings(std::path::Path::new(&mgr.header.cwd));
        import_checkpoint_into_session(
            &mut mgr,
            &settings,
            &call_id,
            &content,
            copy,
            should_continue,
        )?
    };

    Ok(TimelineActionResult {
        view,
        annotation_id: None,
        tree_id: Some(tree_id),
        reused,
        notified: false,
        prompt_to_send: prompt,
    })
}

#[tauri::command]
pub async fn timeline_import_from_path(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    path: String,
    copy: bool,
    should_continue: bool,
) -> AppResult<TimelineActionResult> {
    if state.is_running(&session_id) {
        return Err(AppError::Session(
            "Wait for the current turn to finish, or stop it before importing a task tree."
                .to_string(),
        ));
    }
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;

    let cwd = {
        let mgr = session_arc.lock().await;
        mgr.header.ensure_workspace_available()?;
        PathBuf::from(&mgr.header.cwd)
    };
    // User-initiated import from the UI, not an agent tool call: keep the workspace boundary.
    let resolved = resolve_workspace_read_path(
        &crate::tools::ToolContext {
            cwd: cwd.clone(),
            ..Default::default()
        },
        &path,
    )?;
    let meta = std::fs::metadata(&resolved)?;
    if meta.len() as usize > CHECKPOINT_BYTES {
        return Err(AppError::InvalidArg(
            "Timeline checkpoint exceeds 2 MiB.".to_string(),
        ));
    }
    let content = std::fs::read_to_string(&resolved)?;
    let call_id = uuid::Uuid::new_v4().to_string();

    let (view, tree_id, reused, prompt) = {
        let mut mgr = session_arc.lock().await;
        let settings = load_effective_settings(std::path::Path::new(&mgr.header.cwd));
        import_checkpoint_into_session(
            &mut mgr,
            &settings,
            &call_id,
            &content,
            copy,
            should_continue,
        )?
    };

    Ok(TimelineActionResult {
        view,
        annotation_id: None,
        tree_id: Some(tree_id),
        reused,
        notified: false,
        prompt_to_send: prompt,
    })
}

#[tauri::command]
pub async fn timeline_remove_tree(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    tree_id: String,
) -> AppResult<TimelineActionResult> {
    if state.is_running(&session_id) {
        return Err(AppError::Session(
            "Wait for the current turn to finish, or stop it before deleting a task tree."
                .to_string(),
        ));
    }
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;

    let (view, removed_title) = {
        let mut mgr = session_arc.lock().await;
        let settings = load_effective_settings(std::path::Path::new(&mgr.header.cwd));
        let cur = mgr.build_context(&settings).timeline_state.view;
        let found = cur
            .trees
            .iter()
            .find(|t| t.id == tree_id)
            .ok_or_else(|| AppError::NotFound("Unknown Timeline tree.".to_string()))?;
        let title = found.title.clone();
        mgr.append_payload(SessionPayload::TimelineRemove {
            tree_id: tree_id.clone(),
        })?;
        (mgr.build_context(&settings).timeline_state.view, title)
    };

    Ok(TimelineActionResult {
        view,
        annotation_id: None,
        tree_id: Some(tree_id.clone()),
        reused: false,
        notified: false,
        prompt_to_send: Some(format!(
            "Timeline task tree `{removed_title}` (id: `{tree_id}`) was removed by the user."
        )),
    })
}
