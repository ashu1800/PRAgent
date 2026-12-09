use std::path::PathBuf;

use crate::error::{AppError, AppResult};
use crate::session::external_import::{self, SessionImportResult, SessionImportScan};

#[tauri::command]
pub async fn session_import_scan(
    source: String,
    limit: Option<usize>,
) -> AppResult<SessionImportScan> {
    tokio::task::spawn_blocking(move || external_import::scan(&source, limit))
        .await
        .map_err(|err| AppError::Internal(format!("Session import scan failed: {err}")))?
}

#[tauri::command]
pub async fn session_import_apply(
    source: String,
    ids: Vec<String>,
    target: String,
    cwd: Option<String>,
) -> AppResult<SessionImportResult> {
    let cwd = cwd
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from);
    tokio::task::spawn_blocking(move || {
        external_import::import(&source, &ids, &target, cwd.as_deref())
    })
    .await
    .map_err(|err| AppError::Internal(format!("Session import failed: {err}")))?
}
