use std::sync::Arc;

use tauri::State;

use crate::agent::state::AppRuntimeState;
use crate::error::{AppError, AppResult};
use crate::tools::jobs::{JobSnapshot, JobSummary};

fn require_session(state: &AppRuntimeState, session_id: &str) -> AppResult<()> {
    if state.sessions.contains_key(session_id) {
        Ok(())
    } else {
        Err(AppError::NotFound("Session is not open.".to_string()))
    }
}

#[tauri::command]
pub fn jobs_list(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
) -> AppResult<Vec<JobSummary>> {
    require_session(&state, &session_id)?;
    Ok(state.jobs.list(&session_id))
}

#[tauri::command]
pub fn jobs_snapshot(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    job_id: String,
) -> AppResult<JobSnapshot> {
    require_session(&state, &session_id)?;
    state.jobs.snapshot(&session_id, &job_id)
}

#[tauri::command]
pub fn jobs_stop(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    job_id: String,
) -> AppResult<JobSummary> {
    require_session(&state, &session_id)?;
    state.jobs.stop(&session_id, &job_id)
}
