pub mod git;
pub mod ides;
pub mod navigation;
pub mod pull_request;
pub mod remote;
pub(crate) mod structure;
pub mod worktree;

pub(super) const MAX_TEXT_PREVIEW_BYTES: usize = 512 * 1024;

pub(crate) fn path_program(name: &str, excluded: &Path) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    path_program_in(name, excluded, std::env::split_paths(&paths))
}

fn path_program_in(
    name: &str,
    excluded: &Path,
    folders: impl IntoIterator<Item = PathBuf>,
) -> Option<PathBuf> {
    let name = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    folders.into_iter().find_map(|folder| {
        if !folder.is_absolute() || folder.starts_with(excluded) {
            return None;
        }
        let directory = folder.canonicalize().ok()?;
        if directory.starts_with(excluded) {
            return None;
        }
        let entry = directory.join(&name);
        let target = entry.canonicalize().ok()?;
        (target.is_file() && !target.starts_with(excluded)).then_some(entry)
    })
}

use std::collections::HashSet;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

#[cfg(all(test, unix))]
#[test]
fn tool_lookup_keeps_the_alias_and_excludes_workspace_paths_and_targets() {
    use std::os::unix::fs::symlink;

    let temp = git::TempDir::new().unwrap();
    let root = temp.0.canonicalize().unwrap();
    let workspace = root.join("workspace");
    let bin = root.join("bin");
    let external_alias = root.join("alias-bin");
    let outside_target = bin.join("rustup");
    let workspace_target = workspace.join("rustup");
    let outside_entry = bin.join("rust-analyzer");
    let workspace_entry = workspace.join("rust-analyzer");
    std::fs::create_dir(&workspace).unwrap();
    std::fs::create_dir(&bin).unwrap();
    std::fs::write(&outside_target, "external executable").unwrap();
    std::fs::write(&workspace_target, "workspace executable").unwrap();
    symlink(&workspace, &external_alias).unwrap();
    symlink(&outside_target, workspace_entry).unwrap();
    symlink(&workspace_target, &outside_entry).unwrap();
    assert_eq!(
        path_program_in("rust-analyzer", &workspace, [external_alias, bin.clone()]),
        None
    );
    std::fs::remove_file(&outside_entry).unwrap();
    symlink(outside_target, &outside_entry).unwrap();
    assert_eq!(
        path_program_in("rust-analyzer", &workspace, [bin]),
        Some(outside_entry)
    );
}

const MAX_IMAGE_PREVIEW_BYTES: u64 = 10 * 1024 * 1024; // 10 MB
const MAX_TREE_NODES: usize = 5_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTreeNode {
    pub name: String,
    pub rel_path: String,
    pub is_dir: bool,
    pub size: Option<u64>,
    pub children: Option<Vec<FileTreeNode>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePreviewPayload {
    pub rel_path: String,
    pub kind: String, // "text" | "image" | "binary"
    pub content: Option<String>,
    pub mime_type: Option<String>,
    pub size: u64,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

/// Formats a filesystem path for display in tool/UI errors, removing Windows
/// verbatim `\\?\` / `\\?\UNC\` prefixes produced by `std::fs::canonicalize`.
pub fn format_display_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return stripped.to_string();
        }
    }
    raw.into_owned()
}

/// Canonicalizes `target` and verifies it resides strictly inside canonical `cwd`.
pub fn ensure_within_workspace(cwd: &Path, target: &Path) -> AppResult<PathBuf> {
    let canon_cwd = std::fs::canonicalize(cwd).map_err(|_| {
        AppError::NotFound(format!(
            "Workspace directory not found: {}",
            format_display_path(cwd)
        ))
    })?;
    let canon_target = std::fs::canonicalize(target).map_err(|_| {
        AppError::NotFound(format!("Path not found: {}", format_display_path(target)))
    })?;
    if !canon_target.starts_with(&canon_cwd) {
        return Err(AppError::InvalidArg(format!(
            "Access denied: {} is outside the workspace root {}. Use a path inside the workspace, \
             or switch the session to Full Access permission to reach other directories.",
            format_display_path(target),
            format_display_path(&canon_cwd)
        )));
    }
    Ok(canon_target)
}

/// Verifies that a target path intended for creation or modification resides strictly inside
/// canonical `cwd`, even if leaf directories or the file itself do not exist yet.
pub fn ensure_write_path_within_workspace(cwd: &Path, target: &Path) -> AppResult<PathBuf> {
    if let Ok(meta) = std::fs::symlink_metadata(target) {
        if meta.file_type().is_symlink() {
            // 悬空 symlink 的 exists() 为 false，必须先用 symlink_metadata 拦截越界链接。
            return ensure_within_workspace(cwd, target);
        }
        return ensure_within_workspace(cwd, target);
    }

    let canon_cwd = std::fs::canonicalize(cwd).map_err(|_| {
        AppError::NotFound(format!(
            "Workspace directory not found: {}",
            format_display_path(cwd)
        ))
    })?;

    let mut existing = target.to_path_buf();
    let mut tail_parts: Vec<std::ffi::OsString> = Vec::new();
    while std::fs::symlink_metadata(&existing).is_err() {
        let Some(name) = existing.file_name() else {
            return Err(AppError::InvalidArg(format!(
                "Access denied: invalid write path ({})",
                format_display_path(target)
            )));
        };
        if name == ".." {
            return Err(AppError::InvalidArg(format!(
                "Access denied: parent traversal in non-existent path ({})",
                format_display_path(target)
            )));
        }
        if name != "." {
            tail_parts.push(name.to_os_string());
        }
        let Some(parent) = existing.parent() else {
            return Err(AppError::InvalidArg(format!(
                "Access denied: write path escapes workspace root ({})",
                format_display_path(target)
            )));
        };
        existing = parent.to_path_buf();
    }
    if std::fs::symlink_metadata(&existing)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return ensure_within_workspace(cwd, &existing);
    }

    let canon_ancestor = std::fs::canonicalize(&existing).map_err(|_| {
        AppError::NotFound(format!(
            "Ancestor directory not found: {}",
            format_display_path(&existing)
        ))
    })?;
    if !canon_ancestor.starts_with(&canon_cwd) {
        return Err(AppError::InvalidArg(format!(
            "Access denied: {} is outside the workspace root {}. Use a path inside the workspace, \
             or switch the session to Full Access permission to reach other directories.",
            format_display_path(target),
            format_display_path(&canon_cwd)
        )));
    }

    let mut out = canon_ancestor;
    for part in tail_parts.into_iter().rev() {
        if part == ".." || part == Component::ParentDir.as_os_str() {
            return Err(AppError::InvalidArg(
                "Access denied: parent traversal inside write path".to_string(),
            ));
        }
        out.push(part);
    }
    Ok(out)
}

pub fn list_workspace_tree(
    cwd: &Path,
    rel_path: Option<&str>,
    max_depth: usize,
) -> AppResult<Vec<FileTreeNode>> {
    let raw_target = match rel_path {
        Some(r) if !r.trim().is_empty() => cwd.join(r.trim()),
        _ => cwd.to_path_buf(),
    };
    let target = ensure_within_workspace(cwd, &raw_target)?;
    if !target.is_dir() {
        return Err(AppError::NotFound(format!(
            "Directory not found: {}",
            target.display()
        )));
    }
    let canon_cwd = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let depth = max_depth.min(4);
    let allowed = collect_tree_paths(&target, depth);
    let mut budget = MAX_TREE_NODES;
    read_dir_recursive(&canon_cwd, &target, depth, &allowed, &mut budget)
}

fn collect_tree_paths(root: &Path, max_depth: usize) -> HashSet<PathBuf> {
    let mut allowed = HashSet::new();
    let walker = WalkBuilder::new(root)
        .max_depth(Some(max_depth))
        .hidden(false)
        .require_git(false)
        .filter_entry(|entry| {
            // Only `.git` is force-skipped; build/dependency dirs are governed by .gitignore.
            !matches!(entry.file_name().to_str(), Some(".git" | ".DS_Store"))
        })
        .build();
    for entry in walker.flatten() {
        allowed.insert(entry.path().to_path_buf());
    }
    allowed
}

fn read_dir_recursive(
    root: &Path,
    dir: &Path,
    depth_left: usize,
    allowed: &HashSet<PathBuf>,
    budget: &mut usize,
) -> AppResult<Vec<FileTreeNode>> {
    let mut entries: Vec<FileTreeNode> = Vec::new();
    if *budget == 0 {
        return Ok(entries);
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Ok(entries);
    };

    for entry in rd.flatten() {
        if *budget == 0 {
            break;
        }
        let path = entry.path();
        if !allowed.contains(&path) {
            continue;
        }
        *budget = budget.saturating_sub(1);
        let name = entry.file_name().to_string_lossy().to_string();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            // Keep the tree inside the workspace and avoid infinite symlink loops.
            continue;
        }
        let is_dir = ft.is_dir();
        let rel = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        let size = if is_dir {
            None
        } else {
            std::fs::metadata(&path).ok().map(|m| m.len())
        };
        let children = if is_dir && depth_left > 1 {
            Some(read_dir_recursive(
                root,
                &path,
                depth_left - 1,
                allowed,
                budget,
            )?)
        } else {
            None
        };
        entries.push(FileTreeNode {
            name,
            rel_path: rel,
            is_dir,
            size,
            children,
        });
    }

    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });

    Ok(entries)
}

pub fn search_workspace_files(cwd: &Path, query: &str, limit: usize) -> Vec<String> {
    let q = query.trim().to_ascii_lowercase();
    let canon_cwd = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let mut results = Vec::new();

    for entry in WalkBuilder::new(&canon_cwd)
        .hidden(false)
        .require_git(false)
        .filter_entry(|e| {
            // Only `.git` is force-skipped; build/dependency dirs are governed by .gitignore.
            e.file_name() != ".git"
        })
        .build()
        .flatten()
    {
        let path = entry.path();
        if entry.path_is_symlink() {
            let Ok(canon) = std::fs::canonicalize(path) else {
                continue;
            };
            if !canon.starts_with(&canon_cwd) {
                continue;
            }
        }
        if path.is_file() {
            let rel = path
                .strip_prefix(&canon_cwd)
                .unwrap_or(path)
                .to_string_lossy()
                .replace('\\', "/");
            if q.is_empty() || rel.to_ascii_lowercase().contains(&q) {
                results.push(rel);
                if results.len() >= limit {
                    break;
                }
            }
        }
    }

    results
}

pub fn read_file_preview(cwd: &Path, rel_path: &str) -> AppResult<FilePreviewPayload> {
    read_file_preview_with_limit(cwd, rel_path, None)
}

pub(crate) fn read_rpc_preview(cwd: &Path, rel_path: &str) -> AppResult<FilePreviewPayload> {
    read_file_preview_with_limit(cwd, rel_path, Some(MAX_TEXT_PREVIEW_BYTES))
}

fn read_file_preview_with_limit(
    cwd: &Path,
    rel_path: &str,
    strict_limit: Option<usize>,
) -> AppResult<FilePreviewPayload> {
    let clean = rel_path.trim().trim_start_matches(['/', '\\']);
    let candidate = if Path::new(rel_path.trim()).is_absolute() {
        Path::new(rel_path.trim()).to_path_buf()
    } else {
        cwd.join(clean)
    };
    let full = ensure_within_workspace(cwd, &candidate)?;
    if !full.is_file() {
        return Err(AppError::NotFound(format!(
            "File not found: {}",
            format_display_path(&full)
        )));
    }
    let meta = std::fs::metadata(&full)?;
    let size = meta.len();
    let too_large = || AppError::InvalidArg("Preview exceeds its size limit".into());
    if strict_limit.is_some_and(|limit| size > limit as u64) {
        return Err(too_large());
    }

    let read_bounded = |limit: usize| -> AppResult<Vec<u8>> {
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        if strict_limit.is_some() {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
        }
        let file = options.open(&full)?;
        if !file.metadata()?.is_file() {
            return Err(AppError::InvalidArg(
                "Preview requires a regular file".into(),
            ));
        }
        let mut bytes = Vec::new();
        file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
        Ok(bytes)
    };

    if let Some(mime) = detect_image_mime(&full) {
        if size > MAX_IMAGE_PREVIEW_BYTES {
            return Ok(FilePreviewPayload {
                rel_path: rel_path.to_string(),
                kind: "binary".to_string(),
                content: None,
                mime_type: Some(mime.to_string()),
                size,
                truncated: true,
                revision: None,
            });
        }
        let limit = strict_limit.unwrap_or(MAX_IMAGE_PREVIEW_BYTES as usize);
        let bytes = read_bounded(limit)?;
        if bytes.len() > limit {
            return Err(too_large());
        }
        return Ok(FilePreviewPayload {
            rel_path: rel_path.to_string(),
            kind: "image".to_string(),
            content: Some(BASE64.encode(&bytes)),
            mime_type: Some(mime.to_string()),
            size,
            truncated: false,
            revision: None,
        });
    }

    let buf = read_bounded(strict_limit.unwrap_or(MAX_TEXT_PREVIEW_BYTES))?;
    if strict_limit.is_some_and(|limit| buf.len() > limit) {
        return Err(too_large());
    }
    let truncated = buf.len() > MAX_TEXT_PREVIEW_BYTES;
    let slice_len = buf.len().min(MAX_TEXT_PREVIEW_BYTES);
    let slice = &buf[..slice_len];

    let text_opt = match std::str::from_utf8(slice) {
        Ok(s) => Some(s.to_string()),
        Err(err) if truncated && err.error_len().is_none() => {
            // Trim partial trailing multi-byte UTF-8 sequence split across the 512 KB boundary
            let valid_len = err.valid_up_to();
            Some(String::from_utf8_lossy(&slice[..valid_len]).into_owned())
        }
        // Legacy encodings (GB18030/GBK, UTF-16, Windows-1252) are common for
        // Chinese Windows sources and logs; preview them instead of calling the file binary.
        Err(_) => crate::text_encoding::decode_text(slice).map(|decoded| decoded.text),
    };

    match text_opt {
        Some(text) => Ok(FilePreviewPayload {
            rel_path: rel_path.to_string(),
            kind: "text".to_string(),
            revision: (!truncated && navigation::supports_source(&full))
                .then(|| navigation::revision(&text)),
            content: Some(text),
            mime_type: Some("text/plain".to_string()),
            size,
            truncated,
        }),
        None => Ok(FilePreviewPayload {
            rel_path: rel_path.to_string(),
            kind: "binary".to_string(),
            content: None,
            mime_type: None,
            size,
            truncated: false,
            revision: None,
        }),
    }
}

fn detect_image_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}
