use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::tools::{build_structured_diff, DiffHunk};

const MAX_GIT_DIFF_BYTES: usize = 512 * 1024;

#[cfg(windows)]
fn apply_no_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn apply_no_window(_cmd: &mut Command) {}

/// Git invocation hardened against repo-local config that runs commands on read-only
/// operations (`core.fsmonitor` executes during `status`). Opening an untrusted
/// directory must never execute code just by refreshing the Changes panel.
fn git_command(dir: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.args(["-c", "core.fsmonitor=false"]).current_dir(dir);
    apply_no_window(&mut cmd);
    cmd
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileDiff {
    pub path: String,
    pub status: String,
    pub added_lines: usize,
    pub removed_lines: usize,
    pub hunks: Vec<DiffHunk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorkspaceDiff {
    pub is_git_repo: bool,
    pub branch: Option<String>,
    pub files: Vec<GitFileDiff>,
}

fn current_branch(repo_root: &Path) -> Option<String> {
    let mut cmd = git_command(repo_root);
    cmd.args(["rev-parse", "--abbrev-ref", "HEAD"]);
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let branch = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if branch.is_empty() || branch == "HEAD" {
        None
    } else {
        Some(branch)
    }
}

pub fn git_status_and_diff(cwd: &Path) -> GitWorkspaceDiff {
    let mut inside_cmd = git_command(cwd);
    inside_cmd.args(["rev-parse", "--show-toplevel"]);
    let Ok(top_out) = inside_cmd.output() else {
        return GitWorkspaceDiff {
            is_git_repo: false,
            branch: None,
            files: Vec::new(),
        };
    };

    if !top_out.status.success() {
        return GitWorkspaceDiff {
            is_git_repo: false,
            branch: None,
            files: Vec::new(),
        };
    }

    let top_str = String::from_utf8_lossy(&top_out.stdout).trim().to_string();
    let repo_root = if top_str.is_empty() {
        cwd.to_path_buf()
    } else {
        PathBuf::from(top_str)
    };
    let branch = current_branch(&repo_root);
    let canon_root = std::fs::canonicalize(&repo_root).unwrap_or_else(|_| repo_root.clone());
    let canon_cwd = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());

    let mut status_cmd = git_command(&repo_root);
    status_cmd.args(["-c", "core.quotePath=false", "status", "--porcelain"]);
    let Ok(out) = status_cmd.output() else {
        return GitWorkspaceDiff {
            is_git_repo: true,
            branch,
            files: Vec::new(),
        };
    };

    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut files = Vec::new();

    for line in stdout.lines() {
        if line.len() < 4 {
            continue;
        }
        let code = line[..2].trim().to_string();
        let raw_segment = line[3..].trim();
        let last_part = raw_segment.split(" -> ").last().unwrap_or(raw_segment);
        let rel_repo_path = unquote_git_path(last_part).replace('\\', "/");

        let full = canon_root.join(&rel_repo_path);
        if std::fs::symlink_metadata(&full)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            continue;
        }
        // If workspace `cwd` is a subdirectory of `repo_root`, filter to files inside `cwd`.
        let display_rel = if let Ok(rel_to_cwd) = full.strip_prefix(&canon_cwd) {
            rel_to_cwd.to_string_lossy().replace('\\', "/")
        } else if canon_cwd == canon_root {
            rel_repo_path.clone()
        } else {
            continue;
        };

        // Untracked directory or submodule symlink without regular file contents
        if full.is_dir() {
            files.push(GitFileDiff {
                path: display_rel,
                status: if code.is_empty() {
                    "M".to_string()
                } else {
                    code
                },
                added_lines: 0,
                removed_lines: 0,
                hunks: Vec::new(),
            });
            continue;
        }

        let (hunks, added, removed) = compute_file_diff(&canon_root, &rel_repo_path, &code);
        files.push(GitFileDiff {
            path: display_rel,
            status: if code.is_empty() {
                "M".to_string()
            } else {
                code
            },
            added_lines: added,
            removed_lines: removed,
            hunks,
        });
    }

    GitWorkspaceDiff {
        is_git_repo: true,
        branch,
        files,
    }
}

fn unquote_git_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if !(trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2) {
        return trimmed.to_string();
    }
    let inner = &trimmed[1..trimmed.len() - 1];
    let bytes = inner.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            match bytes[i + 1] {
                b'n' => {
                    out.push(b'\n');
                    i += 2;
                    continue;
                }
                b'r' => {
                    out.push(b'\r');
                    i += 2;
                    continue;
                }
                b't' => {
                    out.push(b'\t');
                    i += 2;
                    continue;
                }
                b'\\' => {
                    out.push(b'\\');
                    i += 2;
                    continue;
                }
                b'"' => {
                    out.push(b'"');
                    i += 2;
                    continue;
                }
                a @ b'0'..=b'3'
                    if i + 3 < bytes.len()
                        && (b'0'..=b'7').contains(&bytes[i + 2])
                        && (b'0'..=b'7').contains(&bytes[i + 3]) =>
                {
                    let val =
                        ((a - b'0') << 6) | ((bytes[i + 2] - b'0') << 3) | (bytes[i + 3] - b'0');
                    out.push(val);
                    i += 4;
                    continue;
                }
                _ => {}
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn read_text_capped(path: &Path, root: &Path) -> Option<String> {
    // Never follow a symlink out of the repository: a malicious repo could otherwise expose
    // files such as ~/.ssh/id_rsa through the Changes panel.
    let meta = std::fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() {
        return None;
    }
    let canon = std::fs::canonicalize(path).ok()?;
    let canon_root = std::fs::canonicalize(root).ok()?;
    if !canon.starts_with(&canon_root) {
        return None;
    }
    let f = std::fs::File::open(path).ok()?;
    let mut buf = Vec::new();
    if f.take((MAX_GIT_DIFF_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .is_err()
    {
        return None;
    }
    if buf.len() > MAX_GIT_DIFF_BYTES || buf[..buf.len().min(8192)].contains(&0) {
        return None;
    }
    String::from_utf8(buf).ok()
}

fn compute_file_diff(
    repo_root: &Path,
    rel_path: &str,
    code: &str,
) -> (Vec<DiffHunk>, usize, usize) {
    let full = repo_root.join(rel_path);
    let new_text_opt = if full.is_file() {
        match read_text_capped(&full, repo_root) {
            Some(t) => Some(t),
            None => return (Vec::new(), 0, 0), // binary, symlink or oversized
        }
    } else {
        Some(String::new())
    };
    let Some(new_text) = new_text_opt else {
        return (Vec::new(), 0, 0);
    };

    let old_text = if code == "??" {
        String::new()
    } else {
        // `cat-file blob` returns raw object bytes: no textconv/filter drivers run.
        let mut show_cmd = git_command(repo_root);
        show_cmd.args(["cat-file", "blob", &format!("HEAD:{rel_path}")]);
        let raw_old = show_cmd
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| o.stdout)
            .unwrap_or_default();
        if raw_old.len() > MAX_GIT_DIFF_BYTES || raw_old[..raw_old.len().min(8192)].contains(&0) {
            return (Vec::new(), 0, 0);
        }
        String::from_utf8_lossy(&raw_old).to_string()
    };

    let (_, hunks, added, removed, _) = build_structured_diff(&old_text, &new_text);
    (hunks, added, removed)
}
