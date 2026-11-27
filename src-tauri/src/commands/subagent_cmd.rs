use std::path::{Path, PathBuf};
use std::sync::Arc;

use tauri::State;

use crate::agent::state::AppRuntimeState;
use crate::commands::session_cmd::build_normalized_loaded_state;
use crate::config::paths::PiPaths;
use crate::config::settings::{load_settings, merge_settings, PiSettings};
use crate::error::{AppError, AppResult};
use crate::session::manager::{SessionLoadedState, SessionManager};
use crate::subagent::SubagentTreeSnapshot;

fn effective_settings_for_cwd(cwd: &Path) -> PiSettings {
    let paths = PiPaths::resolve();
    let global = load_settings(&paths.global_settings_path()).unwrap_or_default();
    let proj_path = paths.project_settings_path(cwd);
    let proj = if proj_path.exists() {
        load_settings(&proj_path).ok()
    } else {
        None
    };
    merge_settings(&global, proj.as_ref())
}

#[tauri::command]
pub async fn subagent_list_tree(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
) -> AppResult<SubagentTreeSnapshot> {
    state
        .subagents
        .snapshot_for_session(&state, &session_id)
        .await
}

#[tauri::command]
pub async fn subagent_get_transcript(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    root_session_id: Option<String>,
) -> AppResult<SessionLoadedState> {
    if let Some(existing_arc) = state
        .sessions
        .get(&session_id)
        .map(|e| Arc::clone(e.value()))
    {
        let mut mgr = existing_arc.lock().await;
        let cwd_path = PathBuf::from(&mgr.header.cwd);
        let settings = effective_settings_for_cwd(&cwd_path);
        return Ok(build_normalized_loaded_state(&mut mgr, &settings));
    }

    let mut path = state.subagents.resolve_child_session_path(&session_id);
    if path.is_none() {
        if let Some(ref root_id) = root_session_id {
            let _ = state.subagents.snapshot_for_session(&state, root_id).await;
            path = state.subagents.resolve_child_session_path(&session_id);
        }
    }

    let target_path = path.ok_or_else(|| {
        AppError::NotFound(format!("Subagent transcript not found: {session_id}"))
    })?;
    let paths = PiPaths::resolve();
    let canon_sessions = std::fs::canonicalize(paths.sessions_dir())
        .map_err(|_| AppError::NotFound("Sessions directory not found".to_string()))?;
    let canon_path = std::fs::canonicalize(&target_path).map_err(|_| {
        AppError::NotFound(format!(
            "Subagent file not found: {}",
            target_path.display()
        ))
    })?;
    if !canon_path.starts_with(&canon_sessions) || !canon_path.is_file() {
        return Err(AppError::InvalidArg(
            "Access denied: subagent path is outside sessions directory".to_string(),
        ));
    }

    let mut mgr = SessionManager::open(&canon_path)?;
    let cwd_path = PathBuf::from(&mgr.header.cwd);
    let settings = effective_settings_for_cwd(&cwd_path);
    Ok(build_normalized_loaded_state(&mut mgr, &settings))
}

#[tauri::command]
pub async fn subagent_interrupt(
    state: State<'_, Arc<AppRuntimeState>>,
    root_session_id: String,
    target_id: String,
) -> AppResult<bool> {
    state
        .subagents
        .interrupt_from_ui(&root_session_id, &target_id)
        .map_err(AppError::Session)
}

#[tauri::command]
pub async fn subagent_send_message(
    state: State<'_, Arc<AppRuntimeState>>,
    root_session_id: String,
    target_id: String,
    message: String,
) -> AppResult<String> {
    state
        .subagents
        .send_message(&state, &root_session_id, &target_id, &message)
        .await
        .map_err(AppError::Session)
}
