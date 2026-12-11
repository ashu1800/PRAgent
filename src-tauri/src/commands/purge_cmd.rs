use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::agent::purge::{PurgeMode, SessionPurgeState, PURGE_PERSONA};
use crate::agent::state::AppRuntimeState;
use crate::error::{AppError, AppResult};
use crate::session::manager::SessionManager;

/// Per-session purge switch plus the built-in prompt size the panel reports.
///
/// There is deliberately no rule library and no prompt source here: the ported feature
/// always composes the full embedded persona, so the only mutable state is the switch and
/// the composition mode of one conversation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeOverview {
    pub session_id: Option<String>,
    /// Per-session purge; `None` when no session is open.
    pub purge: Option<SessionPurgeState>,
    pub persona_chars: usize,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PurgeSettingsPatch {
    pub enabled: Option<bool>,
    pub mode: Option<PurgeMode>,
}

fn build_overview(session: Option<(String, SessionPurgeState)>) -> PurgeOverview {
    let (session_id, purge) = match session {
        Some((id, purge)) => (Some(id), Some(purge)),
        None => (None, None),
    };
    PurgeOverview {
        session_id,
        purge,
        persona_chars: PURGE_PERSONA.chars().count(),
    }
}

async fn read_session_purge(
    state: &AppRuntimeState,
    session_id: Option<&str>,
) -> Option<(String, SessionPurgeState)> {
    let id = session_id.map(str::trim).filter(|s| !s.is_empty())?;
    let arc = state
        .sessions
        .get(id)
        .map(|entry| Arc::clone(entry.value()))?;
    let mgr = arc.lock().await;
    Some((mgr.header.id.clone(), mgr.purge_state()))
}

async fn load_session(
    state: &AppRuntimeState,
    session_id: Option<&str>,
) -> AppResult<Arc<tokio::sync::Mutex<SessionManager>>> {
    let id = session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::InvalidArg("Open a session before changing its purge switch".to_string())
        })?;
    state
        .sessions
        .get(id)
        .map(|entry| Arc::clone(entry.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {id}")))
}

#[tauri::command]
pub async fn purge_get_state(
    state: tauri::State<'_, Arc<AppRuntimeState>>,
    session_id: Option<String>,
) -> AppResult<PurgeOverview> {
    let session = read_session_purge(&state, session_id.as_deref()).await;
    Ok(build_overview(session))
}

#[tauri::command]
pub async fn purge_update_settings(
    state: tauri::State<'_, Arc<AppRuntimeState>>,
    patch: PurgeSettingsPatch,
    session_id: Option<String>,
) -> AppResult<PurgeOverview> {
    let arc = load_session(&state, session_id.as_deref()).await?;
    let mut mgr = arc.lock().await;
    let mut purge = mgr.purge_state();
    if let Some(enabled) = patch.enabled {
        purge.enabled = enabled;
    }
    if let Some(mode) = patch.mode {
        purge.mode = mode;
    }
    let applied = mgr.set_purge_state(purge)?;
    Ok(build_overview(Some((mgr.header.id.clone(), applied))))
}
