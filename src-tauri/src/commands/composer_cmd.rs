//! Staging for dropped and pasted composer files (videos and other non-image files).
//!
//! Files outside the workspace are copied into `~/.pragent/attachments/<key>/<name>` so
//! the prompt-side `@path` expansion and read tools can serve them without widening the
//! workspace boundary to arbitrary paths.

use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::Deserialize;

use crate::config::paths::PiPaths;
use crate::error::{AppError, AppResult};

/// Maximum size for a file copied by path (no IPC memory cost).
const MAX_PATH_STAGE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Maximum decoded size for a file sent as base64 over IPC.
const MAX_DATA_STAGE_BYTES: usize = 200 * 1024 * 1024;
/// Maximum decoded total for one in-memory staging batch.
const MAX_DATA_STAGE_BATCH_BYTES: usize = 300 * 1024 * 1024;
const MAX_ENCODED_DATA_STAGE_BATCH: usize =
    MAX_DATA_STAGE_BATCH_BYTES / 3 * 4 + 8 * MAX_STAGED_FILES;
const MAX_STAGED_FILES: usize = 32;

#[derive(Debug, Deserialize)]
pub struct StagedFilePayload {
    pub name: String,
    /// Raw base64 (a `data:...;base64,` prefix is tolerated).
    pub data: String,
}

fn is_windows_reserved_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    let bytes = stem.as_bytes();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (bytes.len() == 4
            && (bytes.starts_with(b"COM") || bytes.starts_with(b"LPT"))
            && (b'1'..=b'9').contains(&bytes[3]))
}

fn sanitize_file_name(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .find(|part| !part.trim().is_empty())
        .unwrap_or("file")
        .trim();
    let mut cleaned: String = base
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            {
                '_'
            } else {
                ch
            }
        })
        .collect();
    while cleaned.ends_with('.') || cleaned.ends_with(' ') {
        cleaned.pop();
    }
    if cleaned.is_empty() {
        cleaned = "file".to_string();
    }
    if is_windows_reserved_name(&cleaned) {
        cleaned.insert(0, '_');
    }
    const MAX_NAME_CHARS: usize = 120;
    if cleaned.chars().count() > MAX_NAME_CHARS {
        let chars: Vec<char> = cleaned.chars().collect();
        let ext_len = chars
            .iter()
            .rposition(|c| *c == '.')
            .filter(|dot| chars.len() - dot <= 21)
            .map(|dot| chars.len() - dot)
            .unwrap_or(0);
        let keep_head = MAX_NAME_CHARS.saturating_sub(ext_len);
        let tail: String = chars[chars.len() - ext_len..].iter().collect();
        cleaned = format!("{}{}", chars[..keep_head].iter().collect::<String>(), tail);
    }
    cleaned
}

fn key_hex(hasher: DefaultHasher) -> String {
    format!("{:016x}", hasher.finish())
}

fn path_key(canon: &Path, len: u64, modified: Option<std::time::SystemTime>) -> String {
    let mut hasher = DefaultHasher::new();
    canon.to_string_lossy().hash(&mut hasher);
    len.hash(&mut hasher);
    if let Some(secs) = modified.and_then(|time| time.duration_since(UNIX_EPOCH).ok()) {
        secs.as_secs().hash(&mut hasher);
        secs.subsec_nanos().hash(&mut hasher);
    }
    key_hex(hasher)
}

fn data_key(name: &str, data: &[u8]) -> String {
    let mut hasher = DefaultHasher::new();
    name.hash(&mut hasher);
    data.hash(&mut hasher);
    key_hex(hasher)
}

fn write_staged_file(dir: &Path, name: &str, bytes: &[u8]) -> AppResult<String> {
    fs::create_dir_all(dir)?;
    let dest = dir.join(name);
    if let Ok(existing) = fs::metadata(&dest) {
        if existing.is_file() && existing.len() == bytes.len() as u64 {
            return Ok(dest.to_string_lossy().to_string());
        }
    }
    let tmp = dir.join(format!(".{}.{}.tmp", name, uuid::Uuid::new_v4()));
    let result = (|| -> AppResult<()> {
        let mut file = fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all().ok();
        drop(file);
        if let Err(error) = fs::rename(&tmp, &dest) {
            // Another concurrent paste of the same file may have won the race.
            if dest.is_file()
                && fs::metadata(&dest).map(|m| m.len()).ok() == Some(bytes.len() as u64)
            {
                let _ = fs::remove_file(&tmp);
                return Ok(());
            }
            return Err(error.into());
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result?;
    Ok(dest.to_string_lossy().to_string())
}

fn copy_staged_file(dir: &Path, name: &str, source: &Path, len: u64) -> AppResult<String> {
    fs::create_dir_all(dir)?;
    let dest = dir.join(name);
    if let Ok(existing) = fs::metadata(&dest) {
        if existing.is_file() && existing.len() == len {
            return Ok(dest.to_string_lossy().to_string());
        }
    }
    let tmp = dir.join(format!(".{}.{}.tmp", name, uuid::Uuid::new_v4()));
    let result = (|| -> AppResult<()> {
        fs::copy(source, &tmp)?;
        if let Err(error) = fs::rename(&tmp, &dest) {
            if dest.is_file() && fs::metadata(&dest).map(|m| m.len()).ok() == Some(len) {
                let _ = fs::remove_file(&tmp);
                return Ok(());
            }
            return Err(error.into());
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result?;
    Ok(dest.to_string_lossy().to_string())
}

fn stage_path_with_root(cwd: &Path, raw: &str, root: &Path) -> AppResult<String> {
    let target = PathBuf::from(raw);
    if !target.is_absolute() {
        return Err(AppError::InvalidArg(format!(
            "Path must be absolute: {raw}"
        )));
    }
    let canon = fs::canonicalize(&target)
        .map_err(|_| AppError::NotFound(format!("Path not found: {raw}")))?;
    let meta = fs::metadata(&canon)?;
    if meta.is_dir() {
        return Ok(raw.to_string());
    }
    if !meta.is_file() {
        return Err(AppError::InvalidArg(format!("Not a regular file: {raw}")));
    }
    let canon_cwd = fs::canonicalize(cwd).ok();
    if let Some(canon_cwd) = canon_cwd.as_ref() {
        if canon.starts_with(canon_cwd) {
            return Ok(raw.to_string());
        }
    }
    if let Ok(canon_root) = fs::canonicalize(root) {
        if canon.starts_with(&canon_root) {
            return Ok(raw.to_string());
        }
    }
    let name = sanitize_file_name(
        canon
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "file".to_string())
            .as_str(),
    );
    if meta.len() > MAX_PATH_STAGE_BYTES {
        return Err(AppError::InvalidArg(format!(
            "文件过大（上限 {} MB）: {name}",
            MAX_PATH_STAGE_BYTES / 1024 / 1024
        )));
    }
    let key = path_key(&canon, meta.len(), meta.modified().ok());
    let dir = root.join(key);
    copy_staged_file(&dir, &name, &canon, meta.len())
}

fn stage_path(cwd: &Path, raw: &str) -> AppResult<String> {
    stage_path_with_root(cwd, raw, &PiPaths::resolve().attachments_dir())
}

fn raw_base64(data: &str) -> &str {
    data.rsplit_once(";base64,")
        .map(|(_, tail)| tail)
        .unwrap_or(data)
}

fn decode_staged_data(name: &str, data: &str) -> AppResult<(String, Vec<u8>)> {
    let raw = raw_base64(data);
    let max_encoded = MAX_DATA_STAGE_BYTES / 3 * 4 + 8;
    if raw.len() > max_encoded {
        return Err(AppError::InvalidArg(format!(
            "文件过大（上限 {} MB）: {}",
            MAX_DATA_STAGE_BYTES / 1024 / 1024,
            sanitize_file_name(name)
        )));
    }
    let bytes = BASE64
        .decode(raw)
        .map_err(|_| AppError::InvalidArg("文件数据不是有效的 base64".to_string()))?;
    if bytes.len() > MAX_DATA_STAGE_BYTES {
        return Err(AppError::InvalidArg(format!(
            "文件过大（上限 {} MB）: {}",
            MAX_DATA_STAGE_BYTES / 1024 / 1024,
            sanitize_file_name(name)
        )));
    }
    Ok((sanitize_file_name(name), bytes))
}

fn stage_decoded_with_root(root: &Path, cleaned: &str, bytes: &[u8]) -> AppResult<String> {
    let key = data_key(cleaned, bytes);
    let dir = root.join(key);
    write_staged_file(&dir, cleaned, bytes)
}

#[cfg(test)]
fn stage_data_with_root(root: &Path, name: &str, data: &str) -> AppResult<String> {
    let (cleaned, bytes) = decode_staged_data(name, data)?;
    stage_decoded_with_root(root, &cleaned, &bytes)
}

/// Stages dropped/pasted paths for the composer, returning usable `@` reference paths.
/// Workspace files keep their original path; external files are copied into the attachment store.
#[tauri::command]
pub async fn composer_stage_paths(
    window: tauri::WebviewWindow,
    cwd: String,
    paths: Vec<String>,
) -> AppResult<Vec<String>> {
    if window.label() != "main" {
        return Err(AppError::InvalidArg("附件暂存仅支持主窗口".to_string()));
    }
    if paths.len() > MAX_STAGED_FILES {
        return Err(AppError::InvalidArg(format!(
            "一次最多附加 {MAX_STAGED_FILES} 个文件"
        )));
    }
    tokio::task::spawn_blocking(move || {
        let cwd_path = PathBuf::from(cwd);
        let mut out = Vec::with_capacity(paths.len());
        for path in paths {
            out.push(stage_path(&cwd_path, &path)?);
        }
        Ok(out)
    })
    .await
    .map_err(|error| AppError::Internal(error.to_string()))?
}

/// Stages in-memory files (pasted or dropped without a native path) into the attachment store.
#[tauri::command]
pub async fn composer_stage_files(
    window: tauri::WebviewWindow,
    files: Vec<StagedFilePayload>,
) -> AppResult<Vec<String>> {
    if window.label() != "main" {
        return Err(AppError::InvalidArg("附件暂存仅支持主窗口".to_string()));
    }
    if files.len() > MAX_STAGED_FILES {
        return Err(AppError::InvalidArg(format!(
            "一次最多附加 {MAX_STAGED_FILES} 个文件"
        )));
    }
    let encoded_total: usize = files.iter().map(|file| raw_base64(&file.data).len()).sum();
    if encoded_total > MAX_ENCODED_DATA_STAGE_BATCH {
        return Err(AppError::InvalidArg(format!(
            "文件总大小超过上限 {} MB",
            MAX_DATA_STAGE_BATCH_BYTES / 1024 / 1024
        )));
    }
    tokio::task::spawn_blocking(move || {
        let root = PiPaths::resolve().attachments_dir();
        let mut out = Vec::with_capacity(files.len());
        let mut total = 0usize;
        for file in files {
            let (cleaned, bytes) = decode_staged_data(&file.name, &file.data)?;
            total = total.saturating_add(bytes.len());
            if total > MAX_DATA_STAGE_BATCH_BYTES {
                return Err(AppError::InvalidArg(format!(
                    "文件总大小超过上限 {} MB",
                    MAX_DATA_STAGE_BATCH_BYTES / 1024 / 1024
                )));
            }
            out.push(stage_decoded_with_root(&root, &cleaned, &bytes)?);
        }
        Ok(out)
    })
    .await
    .map_err(|error| AppError::Internal(error.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_file_names() {
        assert_eq!(sanitize_file_name("C:\\tmp\\clip.mp4"), "clip.mp4");
        assert_eq!(sanitize_file_name("a<b>:c?.mp4"), "a_b__c_.mp4");
        assert_eq!(sanitize_file_name("  ...  "), "file");
        assert_eq!(sanitize_file_name("clip.mp4   "), "clip.mp4");
        assert_eq!(sanitize_file_name("CON.mp4"), "_CON.mp4");
        assert_eq!(sanitize_file_name("com1"), "_com1");
        assert_eq!(sanitize_file_name("console.txt"), "console.txt");
    }

    #[test]
    fn stage_path_keeps_workspace_files_and_copies_external_files() {
        let base = std::env::temp_dir().join(format!("pragent_stage_{}", uuid::Uuid::new_v4()));
        let cwd = base.join("workspace");
        let attachments = base.join("attachments");
        fs::create_dir_all(&cwd).unwrap();
        let inside = cwd.join("inside.mp4");
        let outside = base.join("outside video.mp4");
        fs::write(&inside, b"inside").unwrap();
        fs::write(&outside, b"outside-bytes").unwrap();

        let staged_inside =
            stage_path_with_root(&cwd, inside.to_str().unwrap(), &attachments).unwrap();
        assert_eq!(PathBuf::from(&staged_inside), inside);

        let staged_outside =
            stage_path_with_root(&cwd, outside.to_str().unwrap(), &attachments).unwrap();
        let staged = PathBuf::from(&staged_outside);
        assert!(staged.starts_with(&attachments));
        assert_eq!(
            staged.file_name().unwrap().to_string_lossy(),
            "outside video.mp4"
        );
        assert_eq!(fs::read(&staged).unwrap(), b"outside-bytes");
        // Repeated drop reuses the same stored copy.
        assert_eq!(
            stage_path_with_root(&cwd, outside.to_str().unwrap(), &attachments).unwrap(),
            staged_outside
        );

        let dir = stage_path_with_root(&cwd, base.to_str().unwrap(), &attachments).unwrap();
        assert_eq!(PathBuf::from(dir), base);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn stages_base64_payloads_and_rejects_invalid_data() {
        let base =
            std::env::temp_dir().join(format!("pragent_stage_data_{}", uuid::Uuid::new_v4()));
        let attachments = base.join("attachments");
        let data = BASE64.encode(b"video-bytes");
        let staged = stage_data_with_root(&attachments, "clip.mp4", &data).unwrap();
        let path = PathBuf::from(&staged);
        assert!(path.starts_with(&attachments));
        assert_eq!(path.file_name().unwrap().to_string_lossy(), "clip.mp4");
        assert_eq!(fs::read(&path).unwrap(), b"video-bytes");
        assert_eq!(
            stage_data_with_root(
                &attachments,
                "clip.mp4",
                &format!("data:video/mp4;base64,{data}")
            )
            .unwrap(),
            staged
        );
        assert!(stage_data_with_root(&attachments, "clip.mp4", "not base64!!").is_err());
        let _ = fs::remove_dir_all(&base);
    }
}
