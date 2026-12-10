use std::sync::atomic::Ordering;
use std::sync::Arc;

use tauri::State;

use crate::agent::state::AppRuntimeState;
use crate::config::paths::PiPaths;
use crate::error::{AppError, AppResult};
use crate::tools::jobs::{
    load_receipts, recover_unknown_jobs, JobReceipt, JobSnapshot, JobSummary, RecoveredJob,
    WakeClaim,
};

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

/// Background jobs whose outcome was never recorded because the app stopped.
///
/// Only the saved journal and log tail are exposed; nothing is re-attached or replayed.
#[tauri::command]
pub async fn jobs_recovered(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
) -> AppResult<Vec<RecoveredJob>> {
    require_session(&state, &session_id)?;
    let jobs = Arc::clone(&state.jobs);
    let directory = PiPaths::resolve().job_receipts_dir();
    tokio::task::spawn_blocking(move || -> AppResult<Vec<RecoveredJob>> {
        // A terminal receipt is authoritative: it may have been written just before the
        // journal update failed, and the job must not be reported as "unknown" twice.
        let receipts = load_receipts(&directory, &session_id).unwrap_or_default();
        // Snapshot live jobs immediately before reading the journal so a job started
        // while this command was queued is not misreported as an unknown outcome.
        let live = jobs.live_ids(&session_id);
        let recovered = recover_unknown_jobs(&directory, &session_id, &live)?;
        Ok(recovered
            .into_iter()
            .filter(|job| {
                !receipts
                    .iter()
                    .any(|receipt| receipt.job_id() == job.job_id)
            })
            .collect())
    })
    .await
    .map_err(|error| AppError::Internal(format!("Job recovery worker failed: {error}")))?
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

/// Hands a finished detached job's result to the session's *live* run.
///
/// Detached jobs are not part of the run's own wake inbox (they never block the turn), so a
/// completion that arrives while the conversation is still streaming would otherwise have to
/// be queued as a user message — which shows up in the composer as an editable "follow-up"
/// entry. Injecting it into the wake inbox instead makes the model continue at its next turn
/// boundary with no visible prompt.
#[tauri::command]
pub fn jobs_wake(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    job_id: String,
) -> AppResult<&'static str> {
    require_session(&state, &session_id)?;
    let handle = state
        .active_runs
        .get(&session_id)
        .map(|entry| entry.value().clone())
        .filter(|handle| !handle.closed.load(Ordering::Acquire));
    // A run exists only while it can still drain its inbox. Asking before claiming matters:
    // a claim taken with nobody to receive it would end the delivery chain for good.
    let Some(handle) = handle else {
        // A run consumed the notice already; anything else still needs a fresh turn.
        return Ok(if state.jobs.notice_delivered(&session_id, &job_id) {
            "already-delivered"
        } else {
            "no-run"
        });
    };
    let notice = match state.jobs.claim_completed_notice(&session_id, &job_id) {
        WakeClaim::Claimed(notice) => notice,
        // Another window pushed the same completion into this same run; it will be consumed
        // there, so report it as injected rather than starting a duplicate turn.
        WakeClaim::InFlight => return Ok("injected"),
        WakeClaim::Delivered => return Ok("already-delivered"),
        WakeClaim::Unavailable => return Ok("unavailable"),
    };
    handle.job_wake_inbox.push_quiet(notice);
    handle.job_wake_inbox.notify();
    if handle.closed.load(Ordering::Acquire) {
        // The run passed its last drain between the check above and this push, so the notice
        // would never be read. Take it back so the caller can start a fresh turn instead.
        handle.job_wake_inbox.remove_job(&job_id);
        state.jobs.release_notice(&session_id, &job_id);
        return Ok("no-run");
    }
    Ok("injected")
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
