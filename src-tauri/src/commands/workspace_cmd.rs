use std::path::PathBuf;

use tauri_plugin_dialog::DialogExt;

use crate::error::{AppError, AppResult};
use crate::workspace::git::{git_status_and_diff, GitWorkspaceDiff};
use crate::workspace::{
    list_workspace_tree, read_file_preview, search_workspace_files, FilePreviewPayload,
    FileTreeNode,
};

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
    list_workspace_tree(
        &PathBuf::from(cwd),
        rel_path.as_deref(),
        max_depth.unwrap_or(2),
    )
}

#[tauri::command]
pub async fn workspace_search_files(
    cwd: String,
    query: String,
    limit: Option<usize>,
) -> AppResult<Vec<String>> {
    Ok(search_workspace_files(
        &PathBuf::from(cwd),
        &query,
        limit.unwrap_or(50),
    ))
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

#[tauri::command]
pub async fn workspace_read_file_preview(
    cwd: String,
    path: String,
) -> AppResult<FilePreviewPayload> {
    read_file_preview(&PathBuf::from(cwd), &path)
}

#[tauri::command]
pub async fn workspace_git_status_and_diff(cwd: String) -> AppResult<GitWorkspaceDiff> {
    tokio::task::spawn_blocking(move || git_status_and_diff(&PathBuf::from(cwd)))
        .await
        .map_err(|e| AppError::Tool(format!("git status worker failed: {e}")))
}
