use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::Utc;
use serde::Serialize;
use serde_json::json;
use tauri::ipc::Channel;
use tauri::State;
use tokio::sync::mpsc;

use crate::agent::runner::{start_agent_run, AgentStreamEvent, EventSink, InitialUserMessage};
use crate::agent::state::{
    ActiveRunHandle, AppRuntimeState, PlanReviewDecision, QueuedInput, ToolApprovalDecision,
};
use crate::agent::user_question::{self, UserQuestionReply};
use crate::config::model_presets::{ModelPreset, ModelPresetChoice};
use crate::config::models::{build_resolved_providers, find_resolved_model, load_models_config};
use crate::config::paths::PiPaths;
use crate::config::settings::{
    load_project_settings, load_settings, merge_settings, save_settings, ThinkingLevel,
};
use crate::error::{AppError, AppResult};
use crate::llm::{AgentMessage, ImageAttachment, ToolResultContentPart, UserContentPart};
use crate::session::goal::{human_goal_action, GoalState, DEFAULT_MAX_GOAL_ROUNDS};
use crate::session::manager::{short_id, SessionManager};
use crate::session::schema::{DisplayEntry, SessionPayload};
use crate::tools::bash::BashTool;
use crate::tools::read::{image_mime_for_path, normalize_image_for_llm};
use crate::tools::{truncate_utf8_prefix, AgentTool, ToolContext};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptAck {
    pub run_id: String,
    pub queued: bool,
}

#[tauri::command]
pub fn agent_run_report(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
) -> Option<crate::agent::diagnostics::RunReport> {
    state.run_reports.latest(&session_id)
}

#[tauri::command]
pub async fn agent_prompt(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    text: String,
    images: Option<Vec<ImageAttachment>>,
    mode: Option<String>,
    expand_resources: Option<bool>,
    on_event: Channel<AgentStreamEvent>,
) -> AppResult<PromptAck> {
    let session_arc = loaded_session(&state, &session_id)?;

    let raw_imgs = images.unwrap_or_default();
    let cwd = {
        let mgr = session_arc.lock().await;
        mgr.header.ensure_workspace_available()?;
        PathBuf::from(&mgr.header.cwd)
    };
    let text = if expand_resources == Some(true) {
        crate::resources::expand_resource_prompt(&PiPaths::resolve(), &cwd, &text).unwrap_or(text)
    } else {
        text
    };
    let (prepared_text, prepared_imgs) = prepare_user_prompt_parts(&cwd, &text, raw_imgs);
    let mut mgr = session_arc.lock().await;

    if state.is_branch_switching(&session_id) {
        return Err(AppError::Session(
            "A branch switch is in progress for this session".to_string(),
        ));
    }

    // If a run is active, push atomically into steering or followUp queue; otherwise start new run
    match state.active_runs.entry(session_id.clone()) {
        dashmap::mapref::entry::Entry::Occupied(entry) => {
            let active = entry.get();
            active.enqueue_input(
                &mut mgr,
                QueuedInput::new(
                    prepared_text,
                    prepared_imgs,
                    mode.as_deref().unwrap_or("steer"),
                ),
            )?;
            Ok(PromptAck {
                run_id: active.run_id.clone(),
                queued: true,
            })
        }
        dashmap::mapref::entry::Entry::Vacant(entry) => {
            if matches!(mode.as_deref(), Some("steer" | "followUp")) {
                return Err(AppError::Session("The run ended before this message could be queued. Send it again to start a new run.".into()));
            }
            let mut parts = vec![UserContentPart::Text {
                text: prepared_text,
            }];
            for img in prepared_imgs {
                parts.push(UserContentPart::Image {
                    data: img.data,
                    mime_type: img.mime_type,
                });
            }
            let user_msg = AgentMessage::User {
                content: parts,
                timestamp: Utc::now().timestamp_millis(),
            };

            let run_id = uuid::Uuid::new_v4().to_string();
            let run_id_ret = run_id.clone();
            let handle = ActiveRunHandle::new(run_id.clone());
            handle.set_sink(EventSink::Tauri(on_event.clone()));
            entry.insert(handle.clone());
            drop(mgr);

            let state_arc = Arc::clone(state.inner());
            tokio::spawn(async move {
                start_agent_run(
                    state_arc,
                    session_arc,
                    session_id,
                    run_id,
                    user_msg.into(),
                    handle,
                    on_event,
                )
                .await;
            });

            Ok(PromptAck {
                run_id: run_id_ret,
                queued: false,
            })
        }
    }
}

#[tauri::command]
pub async fn agent_retry(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    entry_id: String,
    on_event: Channel<AgentStreamEvent>,
) -> AppResult<PromptAck> {
    let session_arc = loaded_session(&state, &session_id)?;
    if state.is_branch_switching(&session_id) {
        return Err(AppError::Session(
            "A branch switch is in progress for this session".to_string(),
        ));
    }
    let saved = {
        let mgr = session_arc.lock().await;
        mgr.header.ensure_workspace_available()?;
        mgr.retryable_user_message(&entry_id)?
    };

    // Reuse the persisted user message (InitialUserMessage::Saved) so a retry after
    // a failed run continues the same turn instead of appending a duplicate prompt.
    let dashmap::mapref::entry::Entry::Vacant(entry) = state.active_runs.entry(session_id.clone())
    else {
        return Err(AppError::Session(
            "The previous run is still active".to_string(),
        ));
    };

    let run_id = uuid::Uuid::new_v4().to_string();
    let run_id_ret = run_id.clone();
    let handle = ActiveRunHandle::new(run_id.clone());
    handle.set_sink(EventSink::Tauri(on_event.clone()));
    entry.insert(handle.clone());

    let state_arc = Arc::clone(state.inner());
    tokio::spawn(async move {
        start_agent_run(
            state_arc,
            session_arc,
            session_id,
            run_id,
            InitialUserMessage::Saved(Box::new(saved)),
            handle,
            on_event,
        )
        .await;
    });

    Ok(PromptAck {
        run_id: run_id_ret,
        queued: false,
    })
}

fn loaded_session(
    state: &AppRuntimeState,
    session_id: &str,
) -> AppResult<Arc<tokio::sync::Mutex<crate::session::manager::SessionManager>>> {
    state
        .sessions
        .get(session_id)
        .map(|entry| Arc::clone(entry.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))
}

#[tauri::command]
pub async fn agent_send_recovered(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    item_id: String,
    on_event: Channel<AgentStreamEvent>,
) -> AppResult<PromptAck> {
    let session_arc = loaded_session(&state, &session_id)?;
    let mut mgr = session_arc.lock().await;
    mgr.header.ensure_workspace_available()?;
    if state.is_branch_switching(&session_id) {
        return Err(AppError::Session(
            "A branch switch is in progress for this session".into(),
        ));
    }
    let dashmap::mapref::entry::Entry::Vacant(entry) = state.active_runs.entry(session_id.clone())
    else {
        return Err(AppError::Session(
            "Send recovered messages after the current run finishes".into(),
        ));
    };
    let saved = mgr.consume_recovered_input(&item_id)?.ok_or_else(|| {
        AppError::NotFound("This saved input is no longer available on the current branch".into())
    })?;
    let run_id = uuid::Uuid::new_v4().to_string();
    let handle = ActiveRunHandle::new(run_id.clone());
    handle.set_sink(EventSink::Tauri(on_event.clone()));
    entry.insert(handle.clone());
    let run_id_ret = run_id.clone();
    let state = Arc::clone(state.inner());
    drop(mgr);
    tokio::spawn(start_agent_run(
        state,
        session_arc,
        session_id,
        run_id,
        InitialUserMessage::Saved(Box::new(saved)),
        handle,
        on_event,
    ));
    Ok(PromptAck {
        run_id: run_id_ret,
        queued: false,
    })
}

#[tauri::command]
pub async fn agent_abort(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
) -> AppResult<()> {
    let handle = state
        .active_runs
        .get(&session_id)
        .map(|entry| entry.value().clone());
    let Some(handle) = handle else {
        return Ok(());
    };
    handle.cancel.cancel();

    // Stopping the conversation also stops the autonomous goal loop: without this
    // the still-active goal injects a `<goal_continue>` nudge on the next turn and
    // keeps spawning rounds the user thought they had stopped.
    if let Some(paused) = state.pause_active_goal(&session_id).await {
        handle.emit_event(AgentStreamEvent::GoalUpdated { goal: Some(paused) });
    }
    Ok(())
}

#[tauri::command]
pub async fn agent_remove_queued(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    queue_type: String,
    item_id: String,
) -> AppResult<Option<QueuedInput>> {
    let session = loaded_session(&state, &session_id)?;
    let mut mgr = session.lock().await;
    let removed = mgr.remove_input(&queue_type, &item_id)?;
    if removed.is_some() {
        if let Some(handle) = state.active_runs.get(&session_id) {
            handle.publish_input_queue(&mgr);
        }
    }
    Ok(removed)
}

#[tauri::command]
pub async fn agent_update_queued(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    queue_type: String,
    item_id: String,
    text: String,
) -> AppResult<Option<QueuedInput>> {
    if !matches!(queue_type.as_str(), "steer" | "followUp") {
        return Err(AppError::InvalidArg("Invalid queue type".to_string()));
    }
    let session = loaded_session(&state, &session_id)?;
    let mut mgr = session.lock().await;
    let updated = mgr.edit_input(&queue_type, &item_id, &text)?;
    if updated.is_some() {
        if let Some(handle) = state.active_runs.get(&session_id) {
            handle.publish_input_queue(&mgr);
        }
    }
    Ok(updated)
}

#[tauri::command]
pub async fn agent_set_model(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    provider: String,
    model_id: String,
) -> AppResult<ThinkingLevel> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;
    let mut mgr = session_arc.lock().await;

    let paths = PiPaths::resolve();
    let global = load_settings(&paths.global_settings_path())?;
    let cwd = PathBuf::from(&mgr.header.cwd);
    let proj = load_project_settings(&paths, &cwd)?;
    let effective = merge_settings(&global, proj.as_ref());

    let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
    let providers = build_resolved_providers(&models_cfg);
    let resolved_opt = find_resolved_model(&providers, &provider, &model_id);
    let key = format!("{provider}/{model_id}");

    let current_thinking = mgr.build_context(&effective).thinking_level;
    let target_thinking = if let Some(&remembered) = effective.model_thinking_levels.get(&key) {
        remembered
    } else if resolved_opt.as_ref().is_some_and(|m| !m.reasoning) {
        ThinkingLevel::Off
    } else {
        effective.default_thinking_level.unwrap_or(current_thinking)
    };
    // A remembered/default tier may not be advertised by the new model; clamp before
    // persisting so switching models cannot leave the session on an unsupported level.
    let target_thinking = resolved_opt
        .as_ref()
        .map(|model| model.clamp_thinking_level(target_thinking))
        .unwrap_or(target_thinking);

    mgr.append_payload(SessionPayload::ModelChange {
        provider,
        model_id,
        thinking_level: None,
    })?;
    if target_thinking != current_thinking {
        mgr.append_payload(SessionPayload::ThinkingLevelChange {
            thinking_level: target_thinking,
        })?;
    }
    Ok(target_thinking)
}

#[tauri::command]
pub async fn agent_apply_model_preset(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    choice: ModelPresetChoice,
) -> AppResult<AppliedModelPreset> {
    let session = loaded_session(&state, &session_id)?;
    let mut mgr = session.lock().await;
    apply_model_preset(&state, &PiPaths::resolve(), &mut mgr, &choice)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedModelPreset {
    #[serde(flatten)]
    preset: ModelPreset,
    context_window: u32,
    active_leaf_id: String,
    total_entries: usize,
}

fn apply_model_preset(
    state: &AppRuntimeState,
    paths: &PiPaths,
    mgr: &mut SessionManager,
    choice: &ModelPresetChoice,
) -> AppResult<AppliedModelPreset> {
    if state.is_running(&mgr.header.id) || state.is_branch_switching(&mgr.header.id) {
        return Err(AppError::Session(
            "Model presets can only be applied to an idle session".into(),
        ));
    }
    mgr.header.ensure_workspace_available()?;
    let (preset, context_window) = choice.resolve(
        paths,
        Path::new(mgr.header.project_cwd()),
        Path::new(&mgr.header.cwd),
    )?;
    let entry = mgr.append_durable_payload(
        short_id(),
        SessionPayload::ModelChange {
            provider: preset.provider.clone(),
            model_id: preset.model_id.clone(),
            thinking_level: Some(preset.thinking_level),
        },
    )?;
    Ok(AppliedModelPreset {
        preset,
        context_window,
        active_leaf_id: entry.id,
        total_entries: mgr.entries.len(),
    })
}

#[tauri::command]
pub async fn agent_set_thinking(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    level: ThinkingLevel,
) -> AppResult<()> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;

    let paths = PiPaths::resolve();
    let mut global = load_settings(&paths.global_settings_path())?;
    let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
    let resolved_providers = build_resolved_providers(&models_cfg);

    let (active_provider, active_model_id, level) = {
        let mut mgr = session_arc.lock().await;
        let built = mgr.build_context(&global);
        // Never persist a tier the active model cannot honor (a stale UI or a preset could
        // otherwise pin the session to an "off"-looking unsupported level).
        let level = find_resolved_model(
            &resolved_providers,
            &built.active_provider,
            &built.active_model_id,
        )
        .map(|model| model.clamp_thinking_level(level))
        .unwrap_or(level);
        mgr.append_payload(SessionPayload::ThinkingLevelChange {
            thinking_level: level,
        })?;
        if !built.active_provider.is_empty() && !built.active_model_id.is_empty() {
            (built.active_provider, built.active_model_id, level)
        } else if let Some(first) = resolved_providers.iter().find_map(|p| p.models.first()) {
            (first.provider.clone(), first.id.clone(), level)
        } else {
            (String::new(), String::new(), level)
        }
    };

    if !active_provider.is_empty() && !active_model_id.is_empty() {
        let key = format!("{active_provider}/{active_model_id}");
        global.model_thinking_levels.insert(key, level);
        save_settings(&paths.global_settings_path(), &global)?;
    }

    Ok(())
}

#[tauri::command]
pub async fn agent_set_plan_mode(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    enabled: bool,
) -> AppResult<bool> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;
    {
        let mut mgr = session_arc.lock().await;
        mgr.append_payload(SessionPayload::PlanModeChange { plan_mode: enabled })?;
    }
    if !enabled {
        if let Some(active) = state.active_runs.get(&session_id) {
            if let Some(pending) = active
                .pending_plan_review
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let _ = pending.responder.send(PlanReviewDecision {
                    approved: false,
                    feedback: Some("User exited Plan Mode manually. Pause implementation and wait for instructions.".to_string()),
                });
            }
        }
    }
    Ok(enabled)
}

#[tauri::command]
pub async fn agent_resolve_plan_review(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    review_id: String,
    approved: bool,
    feedback: Option<String>,
) -> AppResult<()> {
    let active = state
        .active_runs
        .get(&session_id)
        .ok_or_else(|| AppError::Session("No active run waiting for plan review.".to_string()))?;
    let pending = {
        let mut guard = active
            .pending_plan_review
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(ref p) = *guard else {
            return Err(AppError::Session("No pending plan review.".to_string()));
        };
        if p.review_id != review_id {
            return Err(AppError::InvalidArg("Plan review ID mismatch.".to_string()));
        }
        guard.take().unwrap()
    };
    let _ = pending
        .responder
        .send(PlanReviewDecision { approved, feedback });
    Ok(())
}

#[tauri::command]
pub async fn agent_resolve_tool_approval(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    approval_id: String,
    approved: bool,
    allow_for_session: Option<bool>,
    feedback: Option<String>,
) -> AppResult<()> {
    let active = state
        .active_runs
        .get(&session_id)
        .ok_or_else(|| AppError::Session("No active run waiting for tool approval.".to_string()))?;
    let pending = {
        let mut guard = active
            .pending_tool_approval
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(ref p) = *guard else {
            return Err(AppError::Session("No pending tool approval.".to_string()));
        };
        if p.approval_id != approval_id {
            return Err(AppError::InvalidArg(
                "Tool approval ID mismatch.".to_string(),
            ));
        }
        guard.take().unwrap()
    };
    let _ = pending.responder.send(ToolApprovalDecision {
        approved,
        allow_for_session: allow_for_session.unwrap_or(false),
        feedback,
    });
    Ok(())
}

#[tauri::command]
pub fn agent_resolve_user_question(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    run_id: String,
    request_id: String,
    reply: UserQuestionReply,
) -> AppResult<()> {
    let active = state
        .active_runs
        .get(&session_id)
        .ok_or_else(|| AppError::Session("No active run waiting for an answer.".to_string()))?;
    user_question::resolve(&active, &run_id, &request_id, reply)
}

#[tauri::command]
pub async fn agent_goal_command(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    action: String,
    objective: Option<String>,
    max_goal_rounds: Option<u32>,
) -> AppResult<Option<GoalState>> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;

    let mut mgr = session_arc.lock().await;
    let cwd = PathBuf::from(&mgr.header.cwd);
    let paths = PiPaths::resolve();
    let global = load_settings(&paths.global_settings_path()).unwrap_or_default();
    let proj = load_project_settings(&paths, &cwd).ok().flatten();
    let effective = merge_settings(&global, proj.as_ref());
    let default_max = effective
        .default_max_goal_rounds
        .unwrap_or(DEFAULT_MAX_GOAL_ROUNDS);

    let current_goal = mgr.build_context(&effective).goal_state;
    let next_goal = human_goal_action(
        current_goal.as_ref(),
        &action,
        objective.as_deref(),
        max_goal_rounds,
        default_max,
    )
    .map_err(AppError::Session)?;

    mgr.append_payload(SessionPayload::GoalUpdate {
        goal: next_goal.clone(),
    })?;
    Ok(next_goal)
}

#[tauri::command]
pub async fn agent_run_inline_bash(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    command: String,
    exclude_from_context: bool,
    on_event: Channel<AgentStreamEvent>,
) -> AppResult<DisplayEntry> {
    let cmd_trimmed = command.trim().to_string();
    if cmd_trimmed.is_empty() {
        return Err(AppError::Tool("Command cannot be empty".to_string()));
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
    let paths = PiPaths::resolve();
    let global = load_settings(&paths.global_settings_path())?;
    let proj = load_project_settings(&paths, &cwd).ok().flatten();
    let effective = merge_settings(&global, proj.as_ref());
    // Explicit user input is treated as authorization under `confirm`, but `readOnly` is a hard
    // policy and must not be bypassable from the UI.
    if is_read_only_permission(effective.permission_mode.as_deref()) {
        return Err(AppError::Tool(
            "Blocked by Read-Only permission policy".into(),
        ));
    }

    let run_id = uuid::Uuid::new_v4().to_string();
    let mut handle = ActiveRunHandle::new(run_id.clone());
    handle.accepts_queued_inputs = false;
    match state.active_runs.entry(session_id.clone()) {
        dashmap::mapref::entry::Entry::Occupied(_) => {
            return Err(AppError::Session(
                "An agent run or inline command is already active in this session.".to_string(),
            ));
        }
        dashmap::mapref::entry::Entry::Vacant(entry) => {
            entry.insert(handle.clone());
        }
    }

    let _ = on_event.send(AgentStreamEvent::InlineBashStart {
        command: cmd_trimmed.clone(),
        exclude_from_context,
    });

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(String, String)>();
    let ev_chan = on_event.clone();
    let forwarder = tokio::spawn(async move {
        while let Some((_stream, delta)) = out_rx.recv().await {
            let _ = ev_chan.send(AgentStreamEvent::InlineBashDelta { delta });
        }
    });

    let ctx = ToolContext {
        cwd,
        supports_image: false,
        shell_path_override: effective.shell_path,
        shell_isolation: effective.shell_isolation.unwrap_or_default(),
        output_tx: Some(out_tx),
        allow_outside_workspace: false,
        file_rewind: None,
        jobs: None,
        web_search: None,
    };
    let exec_res = BashTool
        .execute(
            json!({ "command": cmd_trimmed }),
            &ctx,
            handle.cancel.clone(),
        )
        .await;
    drop(ctx);
    let _ = forwarder.await;

    let out = match exec_res {
        Ok(out) => out,
        Err(err) => {
            state
                .active_runs
                .remove_if(&session_id, |_, h| h.run_id == run_id);
            return Err(err);
        }
    };
    let output_text = out
        .content
        .iter()
        .filter_map(|p| match p {
            ToolResultContentPart::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    let details = out.details.unwrap_or_else(|| json!({}));
    let exit_code = details
        .get("exitCode")
        .and_then(|v| v.as_i64())
        .map(|n| n as i32);
    let truncated = details
        .get("truncated")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let full_output_path = details
        .get("fullOutputPath")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let cancelled = handle.cancel.is_cancelled();

    let mut mgr = session_arc.lock().await;
    let entry = mgr.append_payload(SessionPayload::BashExecution {
        command: cmd_trimmed.clone(),
        output: output_text.clone(),
        exit_code,
        cancelled,
        truncated,
        full_output_path: full_output_path.clone(),
        exclude_from_context,
    })?;
    drop(mgr);
    state
        .active_runs
        .remove_if(&session_id, |_, h| h.run_id == run_id);

    Ok(DisplayEntry::BashExecution {
        id: entry.id,
        timestamp: entry.timestamp,
        command: cmd_trimmed,
        output: output_text,
        exit_code,
        cancelled,
        truncated,
        full_output_path,
        exclude_from_context,
    })
}

/// Normalizes frontend image attachments and expands `@path` workspace file references inline.
pub fn prepare_user_prompt_parts(
    cwd: &Path,
    raw_text: &str,
    images: Vec<ImageAttachment>,
) -> (String, Vec<ImageAttachment>) {
    let mut out_images: Vec<ImageAttachment> =
        images.into_iter().map(normalize_attachment).collect();

    const MAX_INLINE_FILES: usize = 8;
    const MAX_INLINE_FILE_BYTES: usize = 40 * 1024;
    const MAX_INLINE_TOTAL_BYTES: usize = 128 * 1024;
    const MAX_INLINE_IMAGE_RAW_BYTES: usize = 25 * 1024 * 1024;

    let tokens = extract_at_tokens(raw_text);
    if tokens.is_empty() {
        return (raw_text.to_string(), out_images);
    }

    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut blocks: Vec<String> = Vec::new();
    let mut total_bytes = 0usize;

    for token in tokens {
        if blocks.len() >= MAX_INLINE_FILES || total_bytes >= MAX_INLINE_TOTAL_BYTES {
            break;
        }
        let candidate = Path::new(&token);
        let raw_abs = if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            cwd.join(candidate)
        };
        // Security invariant: @file auto-inlining must never escape the active workspace
        let Ok(canon) = crate::workspace::ensure_within_workspace(cwd, &raw_abs) else {
            continue;
        };
        if !canon.is_file() {
            continue;
        }
        if !seen.insert(canon.clone()) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&canon) else {
            continue;
        };

        if let Some(mime) = image_mime_for_path(&canon) {
            if meta.len() as usize <= MAX_INLINE_IMAGE_RAW_BYTES {
                if let Ok(bytes) = std::fs::read(&canon) {
                    let norm = normalize_image_for_llm(&bytes, mime);
                    // Undecodable bytes are rejected upstream (empty data) rather than
                    // forwarded as a bogus image part; tell the model the file was skipped.
                    if norm.data.is_empty() {
                        blocks.push(format!(
                            r#"<file path="{}" note="image could not be decoded; skipped" />"#,
                            escape_attr(&token)
                        ));
                        continue;
                    }
                    out_images.push(ImageAttachment {
                        data: BASE64.encode(&norm.data),
                        mime_type: norm.mime_type.clone(),
                        name: Some(token.clone()),
                    });
                    blocks.push(format!(
                        r#"<file path="{}" kind="image" mime="{}" />"#,
                        escape_attr(&token),
                        escape_attr(&norm.mime_type)
                    ));
                }
            }
            continue;
        }

        const MAX_INLINE_READ_BYTES: u64 = 512 * 1024;
        let Ok(f) = std::fs::File::open(&canon) else {
            continue;
        };
        use std::io::Read;
        let mut bytes = Vec::new();
        if f.take(MAX_INLINE_READ_BYTES)
            .read_to_end(&mut bytes)
            .is_err()
        {
            continue;
        }
        let probe_len = bytes.len().min(8192);
        if bytes[..probe_len].contains(&0) {
            blocks.push(format!(
                r#"<file path="{}" note="binary file skipped" />"#,
                escape_attr(&token)
            ));
            continue;
        }
        let text = String::from_utf8_lossy(&bytes).replace("\r\n", "\n");
        let budget = (MAX_INLINE_TOTAL_BYTES - total_bytes).min(MAX_INLINE_FILE_BYTES);
        let snippet = truncate_utf8_prefix(&text, budget);
        let truncated = snippet.len() < text.len();
        total_bytes += snippet.len();
        let trunc_attr = if truncated {
            r#" truncated="true""#
        } else {
            ""
        };
        blocks.push(format!(
            "<file path=\"{}\"{trunc_attr}>\n{snippet}\n</file>",
            escape_attr(&token)
        ));
    }

    if blocks.is_empty() {
        return (raw_text.to_string(), out_images);
    }

    let final_text = format!(
        "{raw_text}\n\n<attached_files>\n{}\n</attached_files>",
        blocks.join("\n")
    );
    (final_text, out_images)
}

fn normalize_attachment(img: ImageAttachment) -> ImageAttachment {
    if let Ok(bytes) = BASE64.decode(&img.data) {
        let norm = normalize_image_for_llm(&bytes, &img.mime_type);
        // Never forward an undecodable attachment as an empty image part.
        if norm.data.is_empty() {
            return img;
        }
        ImageAttachment {
            data: BASE64.encode(&norm.data),
            mime_type: norm.mime_type,
            name: img.name,
        }
    } else {
        img
    }
}

fn extract_at_tokens(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut i = 0;
    while i < chars.len() {
        let (_, ch) = chars[i];
        if ch == '@' {
            let valid_prefix = if i == 0 {
                true
            } else {
                let prev = chars[i - 1].1;
                prev.is_whitespace() || matches!(prev, '(' | '[' | '{' | ',' | '\'' | '"')
            };
            if valid_prefix && i + 1 < chars.len() {
                if chars[i + 1].1 == '"' {
                    let mut j = i + 2;
                    while j < chars.len() && chars[j].1 != '"' && chars[j].1 != '\n' {
                        j += 1;
                    }
                    let slice: String = chars[i + 2..j].iter().map(|(_, c)| *c).collect();
                    if !slice.trim().is_empty() {
                        out.push(slice);
                    }
                    i = j + 1;
                    continue;
                } else {
                    let mut j = i + 1;
                    while j < chars.len() && !chars[j].1.is_whitespace() {
                        j += 1;
                    }
                    let raw: String = chars[i + 1..j].iter().map(|(_, c)| *c).collect();
                    let cleaned = raw.trim_end_matches(
                        &[',', ';', ')', ']', '}', '\'', '"', '。', '，', '；'][..],
                    );
                    if !cleaned.is_empty() {
                        out.push(cleaned.to_string());
                    }
                    i = j;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

fn escape_attr(s: &str) -> String {
    s.replace('&', "&amp;").replace('"', "&quot;")
}

/// Same spelling set as the runner's mutating-tool gate (runner.rs `is_mutating_tool` branch).
pub(crate) fn is_read_only_permission(mode: Option<&str>) -> bool {
    matches!(
        mode.map(|m| m.trim().to_ascii_lowercase()).as_deref(),
        Some("readonly" | "read_only" | "read-only")
    )
}

#[cfg(test)]
mod model_preset_tests {
    use super::*;
    use crate::config::model_presets::{ModelPresetSlot, ModelPresets};
    use crate::config::project_trust::{set_project_trust, ProjectTrust};
    use crate::config::settings::PiSettings;
    use crate::workspace::worktree::SessionWorktree;
    use std::fs;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("pragent-presets-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&path).unwrap();
            Self(path.canonicalize().unwrap())
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn presets_are_project_local_durable_and_checked_against_the_execution_workspace() {
        let fixture = Fixture::new();
        let paths = PiPaths::resolve_with_dir(Some(&fixture.0.join("agent")));
        let project = fixture.0.join("原项目");
        let other = fixture.0.join("other");
        let worktree = fixture.0.join("worktree");
        let git_dir = fixture.0.join("git-registration");
        for dir in [&paths.agent_dir, &project, &other, &worktree, &git_dir] {
            fs::create_dir(dir).unwrap();
        }
        fs::write(worktree.join(".git"), "gitdir: ../git-registration\n").unwrap();
        fs::write(git_dir.join("gitdir"), "../worktree/.git\n").unwrap();
        fs::write(git_dir.join("HEAD"), "ref: refs/heads/test\n").unwrap();
        fs::write(
            paths.models_path(),
            serde_json::to_vec(&json!({
                "providers": {"local": {"baseUrl": "https://example.invalid", "models": [
                    {"id": "fast"}, {"id": "reasoning", "reasoning": true, "contextWindow": 64000,
                        "reasoningLevels": [{"level": "high", "apiValue": "high"}]}
                ]}}
            }))
            .unwrap(),
        )
        .unwrap();
        let settings = PiSettings {
            default_thinking_level: Some(ThinkingLevel::Low),
            permission_mode: Some("confirm".into()),
            ..Default::default()
        };
        save_settings(&paths.global_settings_path(), &settings).unwrap();
        let before = fs::read(paths.global_settings_path()).unwrap();

        let slot = ModelPresetSlot::Review;
        let preset = ModelPreset {
            provider: "local".into(),
            model_id: "reasoning".into(),
            thinking_level: ThinkingLevel::High,
        };
        let choice = ModelPresetChoice {
            slot,
            expected: preset.clone(),
        };
        let presets = ModelPresets::for_project(&paths, &project).unwrap();
        presets.save(slot, Some(&preset)).unwrap();
        assert_eq!(
            ModelPresets::for_project(&paths, &project.join("."))
                .unwrap()
                .load(slot)
                .unwrap(),
            Some(preset.clone())
        );
        assert_eq!(
            ModelPresets::for_project(&paths, &other)
                .unwrap()
                .load(slot)
                .unwrap(),
            None
        );
        assert!(ModelPreset {
            model_id: "missing".into(),
            ..preset.clone()
        }
        .validate_model(&paths)
        .is_err());
        assert!(ModelPreset {
            thinking_level: ThinkingLevel::Minimal,
            ..preset.clone()
        }
        .validate_model(&paths)
        .is_err());
        assert!(ModelPreset {
            model_id: "fast".into(),
            ..preset.clone()
        }
        .validate_model(&paths)
        .is_err());

        let mut mgr = SessionManager::create_with_options(
            &worktree,
            Some(&paths.sessions_dir),
            true,
            "local",
            "fast",
            ThinkingLevel::Off,
            None,
        )
        .unwrap();
        mgr.header.worktree = Some(SessionWorktree {
            project_cwd: project.to_string_lossy().into_owned(),
            branch: "test".into(),
            base_commit: String::new(),
            git_dir: git_dir.canonicalize().unwrap(),
        });
        mgr.header.ensure_workspace_available().unwrap();
        let state = AppRuntimeState::new();
        let initial_count = mgr.entries.len();
        let sid = mgr.header.id.clone();
        state
            .active_runs
            .insert(sid.clone(), ActiveRunHandle::new("run".into()));
        assert!(matches!(
            apply_model_preset(&state, &paths, &mut mgr, &choice),
            Err(AppError::Session(_))
        ));
        state.active_runs.remove(&sid);
        assert!(state.try_begin_branch_switch(&sid));
        assert!(matches!(
            apply_model_preset(&state, &paths, &mut mgr, &choice),
            Err(AppError::Session(_))
        ));
        state.end_branch_switch(&sid);

        let set_scope = |cwd: &Path| {
            let revision = ProjectTrust::inspect(&paths, cwd)
                .unwrap()
                .status()
                .revision;
            set_project_trust(&paths, cwd, &revision, true).unwrap();
            fs::create_dir_all(paths.project_dir(cwd)).unwrap();
            save_settings(
                &paths.project_settings_path(cwd),
                &PiSettings {
                    enabled_models: Some(vec!["local/fast".into()]),
                    ..Default::default()
                },
            )
            .unwrap();
        };
        set_scope(&project);
        assert!(choice.resolve(&paths, &project, &project).is_err());
        assert!(choice.resolve(&paths, &project, &worktree).is_ok());
        set_scope(&worktree);
        assert!(matches!(
            apply_model_preset(&state, &paths, &mut mgr, &choice),
            Err(AppError::Config(_))
        ));
        assert_eq!(mgr.entries.len(), initial_count);
        fs::remove_file(paths.project_settings_path(&worktree)).unwrap();

        let applied = apply_model_preset(&state, &paths, &mut mgr, &choice).unwrap();
        assert_eq!(applied.context_window, 64000);
        assert_eq!(applied.preset, preset);
        assert_eq!(mgr.entries.len(), initial_count + 1);
        let reopened = SessionManager::open(&mgr.file_path)
            .unwrap()
            .build_context(&settings);
        assert_eq!(reopened.active_provider, "local");
        assert_eq!(reopened.active_model_id, "reasoning");
        assert_eq!(reopened.thinking_level, ThinkingLevel::High);
        assert_eq!(fs::read(paths.global_settings_path()).unwrap(), before);

        presets.save(slot, None).unwrap();
        assert!(matches!(
            apply_model_preset(&state, &paths, &mut mgr, &choice),
            Err(AppError::Config(_))
        ));
        assert_eq!(mgr.entries.len(), initial_count + 1);
    }
}
