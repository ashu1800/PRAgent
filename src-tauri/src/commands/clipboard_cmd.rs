#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use crate::error::AppError;
use crate::error::AppResult;

#[tauri::command]
pub async fn composer_clipboard_paths(window: tauri::WebviewWindow) -> AppResult<Vec<String>> {
    if window.label() != "main" || !window.is_focused().unwrap_or(false) {
        return Ok(Vec::new());
    }
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    return tokio::task::spawn_blocking(read_paths)
        .await
        .map_err(|error| AppError::Internal(error.to_string()))?;

    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    Ok(Vec::new())
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn read_paths() -> AppResult<Vec<String>> {
    let result = arboard::Clipboard::new().and_then(|mut clipboard| clipboard.get().file_list());
    match result {
        Ok(paths) => Ok(clipboard_paths(paths)),
        Err(arboard::Error::ContentNotAvailable) => Ok(Vec::new()),
        Err(error) => Err(AppError::Tool(error.to_string())),
    }
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn clipboard_paths(paths: Vec<std::path::PathBuf>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    paths
        .into_iter()
        .filter(|path| path.is_absolute())
        .filter_map(|path| path.into_os_string().into_string().ok())
        .filter(|path| {
            path.len() <= 4096
                && !path.contains(|ch: char| ch == '"' || ch.is_control())
                && seen.insert(path.clone())
        })
        .take(32)
        .collect()
}

#[cfg(all(test, any(windows, target_os = "macos", target_os = "linux")))]
mod tests {
    use super::clipboard_paths;
    use std::path::PathBuf;

    #[test]
    fn keeps_unique_absolute_paths_without_reading_or_expanding_them() {
        let root = std::env::temp_dir();
        let file = root.join("文档 示例.txt");
        let folder = root.join("项目 目录");
        let paths = vec![
            file.clone(),
            PathBuf::from("relative/file"),
            folder.clone(),
            file.clone(),
            root.join("ab\ncd"),
            root.join("ab\"cd"),
        ];
        assert_eq!(
            clipboard_paths(paths),
            [file.to_str().unwrap(), folder.to_str().unwrap()]
        );
        assert_eq!(
            clipboard_paths((0..50).map(|index| root.join(index.to_string())).collect()).len(),
            32
        );
    }
}
