use std::sync::Arc;

use tauri::State;

use crate::agent::state::AppRuntimeState;
use crate::config::paths::PiPaths;
use crate::error::{AppError, AppResult};
use crate::tools::jobs::{load_receipts, JobReceipt, JobSnapshot, JobSummary};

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
pub async fn jobs_receipts(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
) -> AppResult<Vec<JobReceipt>> {
    require_session(&state, &session_id)?;
    let directory = PiPaths::resolve().job_receipts_dir();
    tokio::task::spawn_blocking(move || load_receipts(&directory, &session_id))
        .await
        .map_err(|error| AppError::Internal(format!("Job receipt worker failed: {error}")))?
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
