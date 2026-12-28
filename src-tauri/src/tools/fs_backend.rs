//! DeepSeek Harness a27af8b2726eccfcbdbffc1c79b5100248bb81bc 的本地文件系统适配。
//!
//! 四个模型工具只通过这里处理路径、UTF-8 文本、文件版本和原子提交。
//! 版本使用完整文件内容的 SHA-256 摘要，避免依赖平台特定的 mtime 精度。

use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::tools::{format_display_path, resolve_workspace_read_path, ToolContext};

/// 与 schema 的 additionalProperties: false 一致，直接调用也不得绕过。
pub(super) fn validate_keys(args: &serde_json::Value, allowed: &[&str]) -> Result<(), String> {
    let object = args.as_object().ok_or("arguments must be an object")?;
    if let Some(key) = object.keys().find(|key| !allowed.contains(&key.as_str())) {
        return Err(format!("unknown parameter `{key}`"));
    }
    Ok(())
}

pub const MAX_EDIT_FILE_BYTES: u64 = 10 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FsVersion(pub String);

#[derive(Debug, Clone)]
pub struct ObservedText {
    pub text: String,
    pub version: FsVersion,
}

pub fn resolve_read(ctx: &ToolContext, file_path: &str) -> AppResult<PathBuf> {
    resolve_workspace_read_path(ctx, file_path)
}

pub fn read_utf8(path: &Path) -> Result<ObservedText, String> {
    read_utf8_with_limit(path, Some(MAX_EDIT_FILE_BYTES))
}

/// Read an existing file for `write`'s rollback record. Canonical `write` is a
/// full-file replacement and must not inherit `edit`'s 10 MiB mutation cap.
pub fn read_utf8_for_write(path: &Path) -> Result<ObservedText, String> {
    read_utf8_with_limit(path, None)
}

fn read_utf8_with_limit(path: &Path, max_bytes: Option<u64>) -> Result<ObservedText, String> {
    let metadata = std::fs::metadata(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            format!("The path {} does not exist.", format_display_path(path))
        } else {
            format!("Unable to stat {}: {error}", format_display_path(path))
        }
    })?;
    if !metadata.is_file() {
        return Err(format!(
            "The path {} is not a regular file.",
            format_display_path(path)
        ));
    }
    if let Some(max_bytes) = max_bytes {
        if metadata.len() > max_bytes {
            return Err(format!(
                "The file {} is too large for a text mutation ({}, limit {} bytes).",
                format_display_path(path),
                metadata.len(),
                max_bytes
            ));
        }
    }
    let bytes = std::fs::read(path)
        .map_err(|error| format!("Unable to read {}: {error}", format_display_path(path)))?;
    if bytes.contains(&0) {
        return Err(format!(
            "The file {} is a binary file (NUL byte).",
            format_display_path(path)
        ));
    }
    let text = String::from_utf8(bytes).map_err(|_| {
        format!(
            "The file {} is not valid UTF-8 text.",
            format_display_path(path)
        )
    })?;
    Ok(ObservedText {
        version: version_for(text.as_bytes()),
        text,
    })
}

pub fn version_for(bytes: &[u8]) -> FsVersion {
    let digest = Sha256::digest(bytes);
    let mut value = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(value, "{byte:02x}");
    }
    FsVersion(value)
}

pub fn current_version(path: &Path) -> Result<FsVersion, String> {
    let bytes = std::fs::read(path).map_err(|error| {
        format!(
            "Unable to read {} before commit: {error}",
            format_display_path(path)
        )
    })?;
    Ok(version_for(&bytes))
}

pub fn ensure_version(path: &Path, expected: &FsVersion) -> Result<(), String> {
    let current = current_version(path)?;
    if &current != expected {
        return Err(format!(
            "The file {} changed before commit — re-read the file, then retry",
            format_display_path(path)
        ));
    }
    Ok(())
}

/// 回滚凭据只随已记录的本地变更保存，不参与模型文本渲染。
pub(super) fn attach_rewind(details: &mut serde_json::Value, receipt: Option<(String, String)>) {
    if let Some((id, relative)) = receipt {
        details["fileRewindId"] = id.into();
        details["recordedPath"] = relative.into();
    }
}

pub fn commit_text(
    ctx: &ToolContext,
    path: &Path,
    before: Option<&ObservedText>,
    after: &str,
    cancel: &CancellationToken,
) -> AppResult<Option<(String, String)>> {
    if cancel.is_cancelled() {
        return Err(AppError::Aborted);
    }
    let pending = if ctx.file_rewind.is_some() {
        if before.is_none() {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
            }
        }
        crate::session::file_rewind::FileRewindRecorder::capture(
            &ctx.cwd,
            path,
            before.map(|v| v.text.as_str()),
            after,
        )
    } else {
        None
    };
    // 校验与替换间仍非跨进程 CAS；同进程的文件锁覆盖整个读改写过程。
    let result =
        crate::config::write_file_atomic_guarded(path, after.as_bytes(), before.is_none(), || {
            if let Some(observed) = before {
                ensure_version(path, &observed.version).map_err(AppError::Tool)?;
            }
            if cancel.is_cancelled() {
                return Err(AppError::Aborted);
            }
            Ok(())
        });
    match result {
        Err(AppError::Io(error))
            if before.is_none() && error.kind() == std::io::ErrorKind::AlreadyExists =>
        {
            return Err(AppError::Tool(format!(
                "The file {} already exists — re-read the file, then retry",
                format_display_path(path)
            )));
        }
        other => other?,
    }
    // 替换成功后即使收到取消，也要完成回滚记录并返回真实结果。
    Ok(ctx
        .file_rewind
        .as_ref()
        .zip(pending)
        .and_then(|(recorder, pending)| recorder.finish(&ctx.cwd, pending, after)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn refuses_stale_updates_and_racing_creates_without_leaving_temporary_files() {
        let dir = std::env::temp_dir().join(format!("pragent-commit-{}", uuid::Uuid::new_v4()));
        let path = dir.join("sample.txt");
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let cancel = CancellationToken::new();
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(matches!(
            commit_text(&ctx, &path, None, "ours", &cancelled),
            Err(AppError::Aborted)
        ));
        assert!(!dir.exists());
        fs::create_dir_all(&dir).unwrap();
        fs::write(&path, "original").unwrap();
        let observed = read_utf8_for_write(&path).unwrap();
        fs::write(&path, "external").unwrap();
        let stale = commit_text(&ctx, &path, Some(&observed), "ours", &cancel).unwrap_err();
        assert!(
            stale.to_string().contains("changed before commit"),
            "{stale}"
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), "external");
        let exists = commit_text(&ctx, &path, None, "ours", &cancel).unwrap_err();
        assert!(exists.to_string().contains("already exists"), "{exists}");
        assert_eq!(fs::read_to_string(&path).unwrap(), "external");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }
}
