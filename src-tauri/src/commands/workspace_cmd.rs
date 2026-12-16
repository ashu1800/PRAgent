use std::path::PathBuf;

use serde::Serialize;
use tauri_plugin_dialog::DialogExt;

use crate::error::{AppError, AppResult};
use crate::workspace::git::{
    git_commit_snapshot, git_stage_file, git_status_and_diff, git_unstage_file, GitCommitError,
    GitReviewIssue, GitWorkspaceDiff,
};
use crate::workspace::ides::{list_installed, open_in_ide, InstalledIde};
use crate::workspace::navigation::{navigate, NavigationRequest, NavigationResult};
use crate::workspace::pull_request::{lookup_pull_request, PullRequestLookup};
use crate::workspace::{
    list_workspace_tree, read_file_preview, search_workspace_files, FilePreviewPayload,
    FileTreeNode,
};

fn existing_absolute_path(path: &str) -> AppResult<PathBuf> {
    let target = PathBuf::from(path);
    if !target.is_absolute() {
        return Err(AppError::InvalidArg(format!(
            "Path must be absolute: {path}"
        )));
    }
    if !target.exists() {
        return Err(AppError::NotFound(format!("Path not found: {path}")));
    }
    Ok(target)
}

fn existing_absolute_file(path: &str) -> AppResult<PathBuf> {
    let target = existing_absolute_path(path)?;
    if !target.is_file() {
        return Err(AppError::InvalidArg(format!("Not a file: {path}")));
    }
    Ok(target)
}

#[tauri::command]
pub async fn workspace_pick_directory(app: tauri::AppHandle) -> AppResult<Option<String>> {
    let picked = tokio::task::spawn_blocking(move || app.dialog().file().blocking_pick_folder())
        .await
        .map_err(|e| AppError::Tool(format!("directory picker failed: {e}")))?;
    Ok(picked.map(|fp| fp.to_string()))
}

#[tauri::command]
pub async fn workspace_list_tree(
    cwd: String,
    rel_path: Option<String>,
    max_depth: Option<usize>,
) -> AppResult<Vec<FileTreeNode>> {
    tokio::task::spawn_blocking(move || {
        list_workspace_tree(
            &PathBuf::from(cwd),
            rel_path.as_deref(),
            max_depth.unwrap_or(2),
        )
    })
    .await
    .map_err(|e| AppError::Tool(format!("list tree task failed: {e}")))?
}

#[tauri::command]
pub async fn workspace_search_files(
    cwd: String,
    query: String,
    limit: Option<usize>,
) -> AppResult<Vec<String>> {
    tokio::task::spawn_blocking(move || {
        Ok(search_workspace_files(
            &PathBuf::from(cwd),
            &query,
            limit.unwrap_or(50),
        ))
    })
    .await
    .map_err(|e| AppError::Tool(format!("file search task failed: {e}")))?
}

/// Open a directory in the OS file manager. Directories only, so the frontend
/// cannot use this to launch arbitrary files with their default program.
#[tauri::command]
pub async fn workspace_open_dir(app: tauri::AppHandle, path: String) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let dir = PathBuf::from(&path);
    if !dir.is_dir() {
        return Err(AppError::InvalidArg(format!("Not a directory: {path}")));
    }
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::InvalidArg(format!("Failed to open {path}: {e}")))
}

/// Open an existing file with the operating system's default application.
#[tauri::command]
pub async fn workspace_open_file(app: tauri::AppHandle, path: String) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let target = existing_absolute_file(&path)?;
    app.opener()
        .open_path(target.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::InvalidArg(format!("Failed to open {path}: {e}")))
}

/// Open an existing file in the default browser through its file:// URL.
#[tauri::command]
pub async fn workspace_open_file_in_browser(app: tauri::AppHandle, path: String) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let target = existing_absolute_file(&path)?;
    let url = url::Url::from_file_path(&target)
        .map_err(|_| AppError::InvalidArg(format!("Invalid file path: {path}")))?;
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|e| AppError::InvalidArg(format!("Failed to open {path}: {e}")))
}

/// Reveal an existing file in the operating system's file manager.
#[tauri::command]
pub async fn workspace_reveal_path(app: tauri::AppHandle, path: String) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let target = existing_absolute_path(&path)?;
    app.opener()
        .reveal_item_in_dir(&target)
        .map_err(|e| AppError::InvalidArg(format!("Failed to reveal {path}: {e}")))
}

#[tauri::command]
pub async fn workspace_detect_ides() -> AppResult<Vec<InstalledIde>> {
    tokio::task::spawn_blocking(list_installed)
        .await
        .map_err(|e| AppError::Tool(format!("IDE detection task failed: {e}")))
}

#[tauri::command]
pub async fn workspace_open_in_ide(path: String, ide_id: String) -> AppResult<()> {
    tokio::task::spawn_blocking(move || open_in_ide(&PathBuf::from(path), &ide_id))
        .await
        .map_err(|e| AppError::Tool(format!("IDE launch task failed: {e}")))?
}

#[tauri::command]
pub async fn workspace_read_file_preview(
    cwd: String,
    path: String,
) -> AppResult<FilePreviewPayload> {
    tokio::task::spawn_blocking(move || read_file_preview(&PathBuf::from(cwd), &path))
        .await
        .map_err(|e| AppError::Tool(format!("file preview task failed: {e}")))?
}

#[tauri::command]
pub async fn workspace_navigate(cwd: String, request: NavigationRequest) -> NavigationResult {
    navigate(PathBuf::from(cwd), request).await
}

#[tauri::command]
pub async fn workspace_git_status_and_diff(cwd: String) -> AppResult<GitWorkspaceDiff> {
    tokio::task::spawn_blocking(move || git_status_and_diff(&PathBuf::from(cwd)))
        .await
        .map_err(|e| AppError::Tool(format!("git status worker failed: {e}")))
}

#[tauri::command]
pub async fn workspace_pull_request(cwd: String, number: Option<u32>) -> PullRequestLookup {
    lookup_pull_request(&PathBuf::from(cwd), number).await
}

#[tauri::command]
pub async fn workspace_git_stage(cwd: String, path: String) -> AppResult<()> {
    tokio::task::spawn_blocking(move || git_stage_file(&PathBuf::from(cwd), &path))
        .await
        .map_err(|e| AppError::Tool(format!("git stage worker failed: {e}")))?
}

#[tauri::command]
pub async fn workspace_git_unstage(cwd: String, path: String) -> AppResult<()> {
    tokio::task::spawn_blocking(move || git_unstage_file(&PathBuf::from(cwd), &path))
        .await
        .map_err(|err| AppError::Tool(format!("git unstage worker failed: {err}")))?
}

#[tauri::command]
pub async fn workspace_git_commit(
    cwd: String,
    message: String,
    snapshot: String,
) -> AppResult<GitCommitOutcome> {
    let outcome = tokio::task::spawn_blocking(move || {
        git_commit_snapshot(&PathBuf::from(cwd), &message, &snapshot)
    })
    .await
    .map_err(|e| AppError::Tool(format!("git commit worker failed: {e}")))?;
    match outcome {
        Ok(id) => Ok(GitCommitOutcome::Committed { id }),
        Err(GitCommitError::Review(issue)) => Ok(GitCommitOutcome::Rejected { issue }),
        Err(GitCommitError::App(error)) => Err(error),
    }
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum GitCommitOutcome {
    Committed { id: String },
    Rejected { issue: GitReviewIssue },
}
