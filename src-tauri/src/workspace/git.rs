use std::borrow::Cow;
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output, Stdio};

use serde::{Deserialize, Serialize};
use similar::{DiffOp, TextDiff};

use crate::error::{AppError, AppResult};
use crate::tools::{build_structured_diff, DiffHunk};

const MAX_GIT_DIFF_BYTES: usize = 512 * 1024;

pub(super) fn git_command(dir: &Path) -> Command {
    git_command_with_program(dir, OsStr::new("git"))
}

pub(super) fn git_command_with_program(dir: &Path, program: &OsStr) -> Command {
    let mut cmd = Command::new(program);
    cmd.args(["-c", "core.fsmonitor=false"])
        .current_dir(dir)
        .env("GIT_NO_REPLACE_OBJECTS", "1");
    for name in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
    ] {
        cmd.env_remove(name);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
}

impl GitFileDiff {
    fn new(
        path: String,
        status: u8,
        texts: Option<(String, String)>,
        unavailable_reason: Option<&str>,
    ) -> Self {
        let (hunks, added_lines, removed_lines) = texts
            .map(|(old, new)| {
                let (_, hunks, added, removed, _) = build_structured_diff(&old, &new);
                (hunks, added, removed)
            })
            .unwrap_or_default();
        Self {
            path,
            status: if status == b'?' {
                "??".into()
            } else {
                char::from(status).to_string()
            },
            added_lines,
            removed_lines,
            hunks,
            unavailable_reason: unavailable_reason.map(str::to_owned),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorkspaceDiff {
    pub is_git_repo: bool,
    pub branch: Option<String>,
    pub head_sha: Option<String>,
    pub files: Vec<GitFileDiff>,
    #[serde(default)]
    pub staged: Vec<GitFileDiff>,
    #[serde(default)]
    pub unstaged: Vec<GitFileDiff>,
    #[serde(default)]
    pub commit_snapshot: Option<String>,
    #[serde(default)]
    pub commit_issue: Option<GitReviewIssue>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[serde(rename_all = "camelCase")]
pub enum GitReviewIssue {
    #[error("The workspace is not the Git repository root")]
    NotRepositoryRoot,
    #[error("HEAD is detached")]
    DetachedHead,
    #[error("A Git operation is in progress")]
    OperationInProgress,
    #[error("The Git index is locked")]
    IndexLocked,
    #[error("The checked-out branch changed")]
    BranchChanged,
    #[error("The branch tip changed")]
    HeadChanged,
    #[error("The staged contents changed")]
    IndexChanged,
    #[error("The staged snapshot could not be verified")]
    Unavailable,
}

#[derive(Debug, thiserror::Error)]
pub enum GitCommitError {
    #[error(transparent)]
    Review(#[from] GitReviewIssue),
    #[error(transparent)]
    App(#[from] AppError),
}

#[derive(PartialEq, Eq)]
struct Head {
    reference: Option<String>,
    parent: Option<String>,
}

impl Head {
    fn read(root: &Path) -> Option<Self> {
        Self::read_with(root, OsStr::new("git"))
    }

    fn read_with(root: &Path, program: &OsStr) -> Option<Self> {
        let reference = git_string_with(root, program, &["symbolic-ref", "--quiet", "HEAD"]);
        let target = reference.as_deref().unwrap_or("HEAD");
        let out = git_command_with_program(root, program)
            .args(["rev-parse", "--quiet", "--verify", target])
            .output()
            .ok()?;
        let parent = if out.status.success() {
            Some(object_id(&out.stdout)?)
        } else if reference.is_some() && out.status.code() == Some(1) {
            None
        } else {
            return None;
        };
        Some(Self { reference, parent })
    }

    fn snapshot(&self, tree: &str) -> Option<String> {
        let branch = self.reference.as_deref()?.strip_prefix("refs/heads/")?;
        Some(format!(
            "v1:{branch}:{}:{tree}",
            self.parent.as_deref().unwrap_or("-")
        ))
    }

    fn check_snapshot(&self, tree: &str, snapshot: &str) -> Result<(), GitReviewIssue> {
        let branch = self
            .reference
            .as_deref()
            .and_then(|reference| reference.strip_prefix("refs/heads/"))
            .ok_or(GitReviewIssue::DetachedHead)?;
        let mut fields = snapshot.split(':');
        let (Some("v1"), Some(reviewed_branch), Some(parent), Some(reviewed_tree), None) = (
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
        ) else {
            return Err(GitReviewIssue::Unavailable);
        };
        if reviewed_branch.is_empty()
            || (parent != "-" && !is_oid(parent))
            || !is_oid(reviewed_tree)
        {
            Err(GitReviewIssue::Unavailable)
        } else if branch != reviewed_branch {
            Err(GitReviewIssue::BranchChanged)
        } else if self.parent.as_deref().unwrap_or("-") != parent {
            Err(GitReviewIssue::HeadChanged)
        } else if tree != reviewed_tree {
            Err(GitReviewIssue::IndexChanged)
        } else {
            Ok(())
        }
    }
}

fn output_text(bytes: &[u8]) -> Option<&str> {
    let text = std::str::from_utf8(bytes).ok()?;
    Some(text.strip_suffix('\n').unwrap_or(text))
}

fn git_string(root: &Path, args: &[&str]) -> Option<String> {
    git_string_with(root, OsStr::new("git"), args)
}

fn git_string_with(root: &Path, program: &OsStr, args: &[&str]) -> Option<String> {
    let out = git_command_with_program(root, program)
        .args(args)
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| output_text(&out.stdout).map(str::to_owned))?
}

fn is_oid(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub(super) fn object_id(bytes: &[u8]) -> Option<String> {
    let text = output_text(bytes)?;
    is_oid(text).then(|| text.to_owned())
}

pub(super) fn repo_root(cwd: &Path) -> Option<PathBuf> {
    fs::canonicalize(git_string(cwd, &["rev-parse", "--show-toplevel"])?).ok()
}

fn index_path(root: &Path) -> Option<PathBuf> {
    git_string(
        root,
        &["rev-parse", "--path-format=absolute", "--git-path", "index"],
    )
    .map(PathBuf::from)
}

pub(super) struct TempDir(pub(super) PathBuf);

impl TempDir {
    pub(super) fn new() -> io::Result<Self> {
        let path = std::env::temp_dir().join(format!("pragent-git-{}", uuid::Uuid::new_v4()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&path)?;
        }
        #[cfg(not(unix))]
        fs::create_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct IndexLock {
    path: PathBuf,
    file: Option<File>,
}

impl IndexLock {
    fn acquire(index: &Path) -> io::Result<Self> {
        let mut name = index.as_os_str().to_owned();
        name.push(".lock");
        let path = PathBuf::from(name);
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        Ok(Self {
            path,
            file: Some(file),
        })
    }
}

impl Drop for IndexLock {
    fn drop(&mut self) {
        drop(self.file.take());
        let _ = fs::remove_file(&self.path);
    }
}

fn index_tree(root: &Path, real_index: &Path) -> Option<String> {
    let dir = TempDir::new().ok()?;
    let copy = dir.0.join("index");
    match fs::copy(real_index, &copy) {
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return None,
    }
    let out = git_command(root)
        .env("GIT_INDEX_FILE", copy)
        .arg("write-tree")
        .output()
        .ok()?;
    out.status.success().then(|| object_id(&out.stdout))?
}

fn operation_in_progress(root: &Path) -> Option<bool> {
    let paths = git_string(
        root,
        &[
            "rev-parse",
            "--git-path",
            "MERGE_HEAD",
            "--git-path",
            "CHERRY_PICK_HEAD",
            "--git-path",
            "REVERT_HEAD",
            "--git-path",
            "rebase-merge",
            "--git-path",
            "rebase-apply",
            "--git-path",
            "sequencer",
        ],
    )?;
    for marker in paths.lines() {
        if root.join(marker).try_exists().ok()? {
            return Some(true);
        }
    }
    Some(false)
}

fn verify_operation(root: &Path) -> Result<(), GitReviewIssue> {
    match operation_in_progress(root) {
        Some(false) => Ok(()),
        Some(true) => Err(GitReviewIssue::OperationInProgress),
        None => Err(GitReviewIssue::Unavailable),
    }
}

fn staged_raw(root: &Path, head: &Head, tree: &str) -> Option<Vec<u8>> {
    let empty;
    let base = if let Some(parent) = &head.parent {
        parent.as_str()
    } else {
        empty = git_string(root, &["mktree"])?;
        &empty
    };
    let out = git_command(root)
        .args([
            "diff-tree",
            "-r",
            "--no-commit-id",
            "--raw",
            "-z",
            "--no-abbrev",
            "-M",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=none",
            base,
            tree,
            "--",
        ])
        .output()
        .ok()?;
    out.status.success().then_some(out.stdout)
}

fn zero_oid(oid: &str) -> bool {
    oid.bytes().all(|byte| byte == b'0')
}

fn staged_blob(root: &Path, mode: &str, oid: &str) -> Option<String> {
    match mode {
        "000000" if zero_oid(oid) => Some(String::new()),
        "100644" | "100755" if is_oid(oid) => git_blob(root, oid),
        _ => None,
    }
}

fn staged_diffs(root: &Path, cwd: &Path, raw: &[u8]) -> (Vec<GitFileDiff>, bool) {
    let mut fields = raw.split(|byte| *byte == 0);
    let mut result = Vec::new();
    let mut complete = true;
    while let Some(header) = fields.next().filter(|header| !header.is_empty()) {
        let record = std::str::from_utf8(header)
            .ok()
            .and_then(|value| value.strip_prefix(':'));
        let Some(record) = record else {
            return (result, false);
        };
        let parts: Vec<_> = record.split_ascii_whitespace().collect();
        let [old_mode, new_mode, old_oid, new_oid, kind] = parts.as_slice() else {
            return (result, false);
        };
        let Some(&status) = kind.as_bytes().first() else {
            return (result, false);
        };
        let Some(origin) = fields.next() else {
            return (result, false);
        };
        let target = if matches!(status, b'R' | b'C') {
            let Some(target) = fields.next() else {
                return (result, false);
            };
            target
        } else {
            origin
        };
        let Some(path) = std::str::from_utf8(target)
            .ok()
            .filter(|path| !path.is_empty())
        else {
            complete = false;
            continue;
        };
        if std::str::from_utf8(origin).is_err() {
            complete = false;
        }
        if let Some(path) = display_path(root, cwd, path) {
            let (texts, unavailable_reason) = if old_oid == new_oid {
                (None, Some("metadataOnly"))
            } else {
                let texts =
                    staged_blob(root, old_mode, old_oid).zip(staged_blob(root, new_mode, new_oid));
                let reason = if texts.is_none() {
                    Some(if matches!(status, b'U' | b'A' | b'D') {
                        "conflict"
                    } else {
                        "binaryOrTooLarge"
                    })
                } else {
                    None
                };
                (texts, reason)
            };
            result.push(GitFileDiff::new(path, status, texts, unavailable_reason));
        }
    }
    (result, complete)
}

fn worktree_status(root: &Path) -> Option<Vec<u8>> {
    worktree_status_with(root, None)
}

fn worktree_status_with(root: &Path, bounded: Option<&OsStr>) -> Option<Vec<u8>> {
    let command = || git_command_with_program(root, bounded.unwrap_or(OsStr::new("git")));
    let mut filters = command();
    filters.args([
        "config",
        "--null",
        "--name-only",
        "--get-regexp",
        r"^filter\..*\.(clean|process|required)$",
    ]);
    let (status, keys) = capture_status(&mut filters, bounded.is_some())?;
    if !status.success() && status.code() != Some(1) {
        return None;
    }
    let mut cmd = command();
    // 使用 GIT_CONFIG_COUNT/KEY/VALUE 传递配置覆盖，避免 filter subsection 名包含 `=`
    // 时 `-c key=value` 被 Git 在首个 `=` 处拆分导致禁用绕过。
    let mut cfg_idx = 0usize;
    for key in std::str::from_utf8(&keys).ok()?.split_terminator('\0') {
        let value = if key.ends_with(".required") {
            "false"
        } else {
            ""
        };
        cmd.env(format!("GIT_CONFIG_KEY_{cfg_idx}"), key);
        cmd.env(format!("GIT_CONFIG_VALUE_{cfg_idx}"), value);
        cfg_idx += 1;
    }
    if cfg_idx > 0 {
        cmd.env("GIT_CONFIG_COUNT", cfg_idx.to_string());
    }
    cmd.env("GIT_OPTIONAL_LOCKS", "0").args([
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--no-renames",
        "--ignore-submodules=dirty",
    ]);
    let (status, output) = capture_status(&mut cmd, bounded.is_some())?;
    status.success().then_some(output)
}

fn capture_status(
    command: &mut Command,
    bounded: bool,
) -> Option<(std::process::ExitStatus, Vec<u8>)> {
    if !bounded {
        let output = command.output().ok()?;
        return Some((output.status, output.stdout));
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut output = Vec::new();
    let read = child.stdout.take().and_then(|pipe| {
        pipe.take((MAX_GIT_DIFF_BYTES + 1) as u64)
            .read_to_end(&mut output)
            .ok()
    });
    if read.is_none() || output.len() > MAX_GIT_DIFF_BYTES {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    }
    Some((child.wait().ok()?, output))
}

fn display_path(root: &Path, cwd: &Path, path: &str) -> Option<String> {
    let full = root.join(path);
    let relative = full.strip_prefix(cwd).ok()?.to_str()?;
    #[cfg(windows)]
    let relative = relative.replace('\\', "/");
    #[cfg(not(windows))]
    let relative = relative.to_owned();
    Some(relative)
}

pub(crate) fn workspace_status(cwd: &Path) -> AppResult<serde_json::Value> {
    use serde_json::json;

    let cwd = cwd.canonicalize()?;
    let excluded = cwd
        .ancestors()
        .find(|dir| dir.join(".git").exists())
        .unwrap_or(&cwd);
    let program = super::path_program("git", excluded)
        .ok_or_else(|| AppError::Tool("Git is unavailable".into()))?;
    let root = git_string_with(&cwd, program.as_os_str(), &["rev-parse", "--show-toplevel"])
        .and_then(|root| fs::canonicalize(root).ok());
    let Some(root) = root.filter(|root| cwd.starts_with(root)) else {
        return Ok(json!({"isGitRepo": false, "files": []}));
    };
    if program.canonicalize()?.starts_with(&root) {
        return Err(AppError::Tool(
            "Git executable must be outside the repository".into(),
        ));
    }
    let status = worktree_status_with(&root, Some(program.as_os_str())).ok_or_else(|| {
        AppError::Tool("Git status is unavailable or exceeds its output limit".into())
    })?;
    let head = Head::read_with(&root, program.as_os_str());
    let mut files = Vec::new();
    let mut omitted = false;
    for record in status
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
    {
        let [index, worktree, b' ', path @ ..] = record else {
            omitted = true;
            continue;
        };
        let Some(path) = std::str::from_utf8(path).ok() else {
            omitted = true;
            continue;
        };
        let Some(path) = display_path(&root, &cwd, path) else {
            continue;
        };
        if files.len() >= 500 {
            omitted = true;
            break;
        }
        files.push(
            json!({"path": path, "index": char::from(*index), "worktree": char::from(*worktree)}),
        );
    }
    Ok(
        json!({"isGitRepo": true, "branch": head.as_ref().and_then(|head| head.reference.as_deref()?.strip_prefix("refs/heads/")),
        "headSha": head.as_ref().and_then(|head| head.parent.as_deref()), "files": files, "omitted": omitted }),
    )
}

fn worktree_diffs(root: &Path, cwd: &Path, tree: Option<&str>, status: &[u8]) -> Vec<GitFileDiff> {
    status
        .split(|byte| *byte == 0)
        .filter_map(|record| {
            let [index, worktree, b' ', path @ ..] = record else {
                return None;
            };
            if *worktree == b' ' || path.is_empty() {
                return None;
            }
            let path = std::str::from_utf8(path).ok()?;
            let display = display_path(root, cwd, path)?;
            let full = root.join(path);
            let texts = match (*index, *worktree) {
                (b'?', b'?') => read_text_capped(&full, root).map(|new| (String::new(), new)),
                (b'U', _) | (_, b'U') | (b'A', b'A') | (b'D', b'D') => None,
                (_, code) => {
                    let spec = format!("{}:{path}", tree.unwrap_or_default());
                    let new = if code == b'D' {
                        Some(String::new())
                    } else {
                        read_text_capped(&full, root)
                    };
                    git_blob(root, &spec).zip(new).map(|(old, new)| {
                        let (old, new) = hunk_text_pair(&old, &new);
                        (old.into_owned(), new.into_owned())
                    })
                }
            };
            let unavailable_reason = if texts.is_some() {
                None
            } else if matches!(
                (*index, *worktree),
                (b'U', _) | (_, b'U') | (b'A', b'A') | (b'D', b'D')
            ) {
                Some("conflict")
            } else {
                Some("binaryOrTooLarge")
            };
            Some(GitFileDiff::new(
                display,
                *worktree,
                texts,
                unavailable_reason,
            ))
        })
        .collect()
}

pub fn git_status_and_diff(cwd: &Path) -> GitWorkspaceDiff {
    let Some(root) = repo_root(cwd) else {
        return GitWorkspaceDiff::default();
    };
    let mut result = GitWorkspaceDiff {
        is_git_repo: true,
        ..GitWorkspaceDiff::default()
    };
    let Ok(cwd) = fs::canonicalize(cwd) else {
        return result;
    };
    let head = Head::read(&root);
    result.branch = head
        .as_ref()
        .and_then(|head| head.reference.as_deref()?.strip_prefix("refs/heads/"))
        .map(str::to_owned);
    result.head_sha = head.as_ref().and_then(|head| head.parent.clone());
    let tree = index_path(&root).and_then(|index| index_tree(&root, &index));
    if let (Some(head), Some(tree)) = (&head, &tree) {
        if let Some(raw) = staged_raw(&root, head, tree) {
            let (staged, complete) = staged_diffs(&root, &cwd, &raw);
            if !staged.is_empty() {
                let review = if cwd != root {
                    Err(GitReviewIssue::NotRepositoryRoot)
                } else if !complete {
                    Err(GitReviewIssue::Unavailable)
                } else {
                    verify_operation(&root)
                        .and_then(|()| head.snapshot(tree).ok_or(GitReviewIssue::DetachedHead))
                };
                match review {
                    Ok(snapshot) => result.commit_snapshot = Some(snapshot),
                    Err(issue) => result.commit_issue = Some(issue),
                }
            }
            result.staged = staged;
        }
    }
    if let Some(status) = worktree_status(&root) {
        result.unstaged = worktree_diffs(&root, &cwd, tree.as_deref(), &status);
    }
    let mut aggregate = std::collections::BTreeMap::<_, GitFileDiff>::new();
    for diff in result.staged.iter().chain(&result.unstaged) {
        aggregate
            .entry(diff.path.clone())
            .and_modify(|entry| {
                entry.status.push_str(&diff.status);
                entry.added_lines += diff.added_lines;
                entry.removed_lines += diff.removed_lines;
                entry.hunks.extend(diff.hunks.iter().cloned());
            })
            .or_insert_with(|| diff.clone());
    }
    result.files = aggregate.into_values().collect();
    result
}

pub fn git_stage_file(cwd: &Path, rel_path: &str) -> AppResult<()> {
    let path = Path::new(rel_path);
    if rel_path.is_empty()
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(AppError::InvalidArg(
            "A workspace-relative file path is required".into(),
        ));
    }
    let target = cwd.join(path);
    let metadata = fs::symlink_metadata(&target);
    match metadata {
        Ok(metadata) if metadata.file_type().is_dir() => {
            return Err(AppError::InvalidArg(
                "Only one file can be staged at a time".into(),
            ));
        }
        Ok(_) => {
            crate::workspace::ensure_within_workspace(cwd, &target)?;
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            crate::workspace::ensure_write_path_within_workspace(cwd, &target)?;
            let tracked = run_git(git_command(cwd).args([
                "--literal-pathspecs",
                "ls-files",
                "-z",
                "--",
                rel_path,
            ]))?;
            let git_path = if cfg!(windows) {
                rel_path.replace('\\', "/")
            } else {
                rel_path.to_owned()
            };
            if tracked.stdout != [git_path.as_bytes(), b"\0"].concat() {
                return Err(AppError::InvalidArg(
                    "Only one tracked file can be staged for deletion".into(),
                ));
            }
        }
        Err(error) => {
            return Err(AppError::Tool(format!(
                "Could not inspect Git path: {error}"
            )))
        }
    }
    run_git(git_command(cwd).args(["--literal-pathspecs", "add", "-A", "--", rel_path]))?;
    Ok(())
}

pub fn git_unstage_file(cwd: &Path, rel_path: &str) -> AppResult<()> {
    let path = Path::new(rel_path);
    if rel_path.is_empty()
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(AppError::InvalidArg(
            "A workspace-relative file path is required".into(),
        ));
    }
    let root = repo_root(cwd).ok_or_else(|| AppError::InvalidArg("Not a Git repository".into()))?;
    if operation_in_progress(&root) != Some(false) {
        return Err(AppError::InvalidArg(
            "Resolve the active Git operation before unstaging".into(),
        ));
    }
    let diff = git_status_and_diff(cwd);
    if !diff.staged.iter().any(|file| file.path == rel_path) {
        return Err(AppError::InvalidArg(
            "This exact file is no longer staged".into(),
        ));
    }
    let head = Head::read(&root)
        .ok_or_else(|| AppError::InvalidArg("Could not resolve Git HEAD".into()))?;
    let parse_path = if cfg!(windows) {
        rel_path.replace('\\', "/")
    } else {
        rel_path.to_owned()
    };
    let indexed = run_git(git_command(cwd).args([
        "--literal-pathspecs",
        "ls-files",
        "-z",
        "--",
        &parse_path,
    ]))?;
    if indexed
        .stdout
        .split(|byte| *byte == 0)
        .any(|item| !item.is_empty() && item != parse_path.as_bytes())
    {
        return Err(AppError::InvalidArg(
            "Cannot unstage a file/directory replacement one path at a time".into(),
        ));
    }
    let mut cmd = git_command(cwd);
    cmd.arg("--literal-pathspecs");
    if let Some(parent) = head.parent {
        let original = run_git(git_command(cwd).args([
            "--literal-pathspecs",
            "ls-tree",
            "-z",
            &parent,
            "--",
            &parse_path,
        ]))?;
        if original.stdout.starts_with(b"040000 tree ") {
            return Err(AppError::InvalidArg(
                "Cannot unstage a file/directory replacement one path at a time".into(),
            ));
        }
        cmd.args([
            "restore",
            "--staged",
            "--source",
            &parent,
            "--",
            &parse_path,
        ]);
    } else {
        cmd.args(["update-index", "--force-remove", "--", &parse_path]);
    }
    run_git(&mut cmd)?;
    Ok(())
}

struct IndexEntry {
    mode: String,
    oid: String,
}

fn normalize_hunk_lf(text: &str) -> Cow<'_, str> {
    if text.contains("\r\n") {
        Cow::Owned(text.replace("\r\n", "\n"))
    } else {
        Cow::Borrowed(text)
    }
}

/// Hunk matching normalizes CRLF only when the file has other changes; line-ending-only edits
/// are diffed as raw bytes so their hunks can be staged individually.
fn hunk_text_pair<'a>(old: &'a str, new: &'a str) -> (Cow<'a, str>, Cow<'a, str>) {
    let old_normalized = normalize_hunk_lf(old);
    let new_normalized = normalize_hunk_lf(new);
    if old_normalized == new_normalized {
        (Cow::Borrowed(old), Cow::Borrowed(new))
    } else {
        (old_normalized, new_normalized)
    }
}

/// Rejects files whose attributes would make `hash-object --path` rewrite the staged content in
/// a way partial hunk staging cannot preserve (custom filters, ident expansion, encoding).
fn ensure_hunk_staging_supported(root: &Path, git_path: &str) -> AppResult<()> {
    let out = run_git(git_command(root).args([
        "check-attr",
        "-z",
        "filter",
        "ident",
        "working-tree-encoding",
        "--",
        git_path,
    ]))?;
    let fields: Vec<&[u8]> = out.stdout.split(|byte| *byte == 0).collect();
    let mut index = 0;
    while index + 2 < fields.len() {
        let attr = fields[index + 1];
        let value = fields[index + 2];
        if value != b"unspecified" && value != b"unset" {
            let reason = match attr {
                b"filter" => "a Git filter (such as Git LFS)",
                b"ident" => "Git ident expansion",
                b"working-tree-encoding" => "a working-tree encoding",
                _ => {
                    index += 3;
                    continue;
                }
            };
            return Err(AppError::InvalidArg(format!(
                "Hunk staging is unavailable for files using {reason}; stage the whole file instead."
            )));
        }
        index += 3;
    }
    Ok(())
}

fn validate_hunk_rel_path(rel_path: &str) -> AppResult<PathBuf> {
    let path = Path::new(rel_path);
    if rel_path.is_empty()
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(AppError::InvalidArg(
            "A workspace-relative file path is required".into(),
        ));
    }
    Ok(path.to_path_buf())
}

fn resolve_hunk_target(cwd: &Path, rel_path: &str) -> AppResult<(PathBuf, String)> {
    let path = validate_hunk_rel_path(rel_path)?;
    let cwd = fs::canonicalize(cwd).map_err(|_| {
        AppError::NotFound(format!("Workspace directory not found: {}", cwd.display()))
    })?;
    let root =
        repo_root(&cwd).ok_or_else(|| AppError::InvalidArg("Not a Git repository".into()))?;
    let target = cwd.join(&path);
    // 已存在则解析 symlink 并确保仍在工作区；不存在时也要验证最近的祖先目录。
    let target = if fs::symlink_metadata(&target).is_ok() {
        crate::workspace::ensure_within_workspace(&cwd, &target)?
    } else {
        crate::workspace::ensure_write_path_within_workspace(&cwd, &target)?
    };
    let relative = target
        .strip_prefix(&root)
        .map_err(|_| AppError::InvalidArg("Path is outside the Git repository".into()))?;
    let git_path = if cfg!(windows) {
        relative.to_string_lossy().replace('\\', "/")
    } else {
        relative.to_string_lossy().into_owned()
    };
    Ok((root, git_path))
}

fn read_index_entry(root: &Path, git_path: &str) -> AppResult<Option<IndexEntry>> {
    let out = run_git(git_command(root).args([
        "--literal-pathspecs",
        "ls-files",
        "--full-name",
        "-s",
        "-z",
        "--",
        git_path,
    ]))?;
    let text = String::from_utf8(out.stdout)
        .map_err(|_| AppError::Tool("Git index contains a non-UTF-8 path".into()))?;
    let mut records = text
        .split('\0')
        .filter(|record| !record.is_empty())
        .filter_map(|record| {
            let (meta, path) = record.split_once('\t')?;
            (path == git_path).then_some(meta)
        });
    let Some(meta) = records.next() else {
        return Ok(None);
    };
    if records.next().is_some() {
        return Err(AppError::InvalidArg(
            "Multiple index entries match this path".into(),
        ));
    }
    let mut fields = meta.split_ascii_whitespace();
    let mode = fields
        .next()
        .ok_or_else(|| AppError::Tool("Invalid Git index entry".into()))?;
    let oid = fields
        .next()
        .ok_or_else(|| AppError::Tool("Invalid Git index entry".into()))?;
    let stage = fields
        .next()
        .ok_or_else(|| AppError::Tool("Invalid Git index entry".into()))?;
    if stage != "0" {
        return Err(AppError::InvalidArg(
            "Resolve conflicted files before staging individual hunks".into(),
        ));
    }
    if !is_oid(oid) || zero_oid(oid) {
        return Err(AppError::InvalidArg(
            "This file has no tracked content to stage a hunk against".into(),
        ));
    }
    if !matches!(mode, "100644" | "100755") {
        return Err(AppError::InvalidArg(
            "Only regular text files support hunk staging".into(),
        ));
    }
    Ok(Some(IndexEntry {
        mode: mode.to_string(),
        oid: oid.to_string(),
    }))
}

fn same_hunk(a: &DiffHunk, b: &DiffHunk) -> bool {
    a.old_start == b.old_start
        && a.old_lines == b.old_lines
        && a.new_start == b.new_start
        && a.new_lines == b.new_lines
        && a.lines.len() == b.lines.len()
        && a.lines.iter().zip(&b.lines).all(|(left, right)| {
            left.kind == right.kind
                && left.old_line == right.old_line
                && left.new_line == right.new_line
                && left.content == right.content
        })
}

type HunkEdit = (usize, usize, usize, usize);

fn edit_for_op(op: &DiffOp) -> Option<HunkEdit> {
    match op {
        DiffOp::Equal { .. } => None,
        DiffOp::Delete {
            old_index, old_len, ..
        } => Some((*old_index, *old_len, 0, 0)),
        DiffOp::Insert {
            old_index,
            new_index,
            new_len,
        } => Some((*old_index, 0, *new_index, *new_len)),
        DiffOp::Replace {
            old_index,
            old_len,
            new_index,
            new_len,
        } => Some((*old_index, *old_len, *new_index, *new_len)),
    }
}

fn collect_hunk_edits(
    old_text: &str,
    new_text: &str,
    wanted: &DiffHunk,
    selected_only: bool,
) -> AppResult<Vec<HunkEdit>> {
    let (_, hunks, _, _, _) = build_structured_diff(old_text, new_text);
    let selected = hunks
        .iter()
        .position(|hunk| same_hunk(hunk, wanted))
        .ok_or_else(|| {
            AppError::InvalidArg("This diff hunk has changed. Refresh and try again.".into())
        })?;
    let diff = TextDiff::from_lines(old_text, new_text);
    let groups = diff.grouped_ops(3);
    if groups.len() != hunks.len() {
        return Err(AppError::Internal(
            "Git diff hunk layout could not be verified".into(),
        ));
    }
    let mut edits = Vec::new();
    for (index, group) in groups.iter().enumerate() {
        let is_selected = index == selected;
        if selected_only != is_selected {
            continue;
        }
        for op in group {
            if let Some(edit) = edit_for_op(op) {
                edits.push(edit);
            }
        }
    }
    if edits.is_empty() {
        return Err(AppError::InvalidArg(
            "This diff hunk has no changes to apply".into(),
        ));
    }
    Ok(edits)
}

fn apply_hunk_edits(old_text: &str, new_text: &str, edits: &[HunkEdit]) -> AppResult<String> {
    let old_lines: Vec<&str> = old_text.split_inclusive('\n').collect();
    let new_lines: Vec<&str> = new_text.split_inclusive('\n').collect();
    let mut output = String::with_capacity(old_text.len() + new_text.len() / 4);
    let mut cursor = 0usize;
    for &(old_index, old_len, new_index, new_len) in edits {
        let old_end = old_index
            .checked_add(old_len)
            .ok_or_else(|| AppError::InvalidArg("Invalid diff hunk range".into()))?;
        let new_end = new_index
            .checked_add(new_len)
            .ok_or_else(|| AppError::InvalidArg("Invalid diff hunk range".into()))?;
        if old_index < cursor || old_end > old_lines.len() || new_end > new_lines.len() {
            return Err(AppError::InvalidArg("Invalid diff hunk range".into()));
        }
        for line in &old_lines[cursor..old_index] {
            output.push_str(line);
        }
        for line in &new_lines[new_index..new_end] {
            output.push_str(line);
        }
        cursor = old_end;
    }
    if cursor > old_lines.len() {
        return Err(AppError::InvalidArg("Invalid diff hunk range".into()));
    }
    for line in &old_lines[cursor..] {
        output.push_str(line);
    }
    Ok(output)
}

fn update_index_content(
    root: &Path,
    mode: &str,
    git_path: &str,
    content: &str,
    clean_filter: bool,
) -> AppResult<()> {
    let mut cmd = git_command(root);
    cmd.args(["hash-object", "-w"]);
    if clean_filter {
        // Hashes through the path's clean conversion (eol/autocrlf and attributes) so staged
        // hunks keep the repository's normalized content instead of mixing worktree line endings.
        cmd.arg(format!("--path={git_path}"));
    }
    cmd.arg("--stdin")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(git_io_error)?;
    {
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| AppError::Tool("Could not write Git blob".into()))?;
        stdin.write_all(content.as_bytes()).map_err(git_io_error)?;
    }
    let output = child.wait_with_output().map_err(git_io_error)?;
    let output = checked_output(output)?;
    let oid = object_id(&output.stdout)
        .ok_or_else(|| AppError::Internal("Git returned an invalid blob id".into()))?;
    let cacheinfo = format!("{mode},{oid},{git_path}");
    run_git(git_command(root).args(["update-index", "--cacheinfo", &cacheinfo]))?;
    Ok(())
}

pub fn git_stage_hunk(cwd: &Path, rel_path: &str, hunk: &DiffHunk) -> AppResult<()> {
    let (root, git_path) = resolve_hunk_target(cwd, rel_path)?;
    if operation_in_progress(&root) != Some(false) {
        return Err(AppError::InvalidArg(
            "Resolve the active Git operation before staging a hunk".into(),
        ));
    }
    ensure_hunk_staging_supported(&root, &git_path)?;
    let entry = read_index_entry(&root, &git_path)?.ok_or_else(|| {
        AppError::InvalidArg(
            "Stage the whole file first; hunk staging requires an indexed file".into(),
        )
    })?;
    let worktree = root.join(&git_path);
    let meta = fs::symlink_metadata(&worktree).map_err(|_| {
        AppError::InvalidArg("Only existing modified files support hunk staging".into())
    })?;
    if !meta.file_type().is_file() {
        return Err(AppError::InvalidArg(
            "Only regular modified files support hunk staging".into(),
        ));
    }
    let new_original = read_text_capped(&worktree, &root).ok_or_else(|| {
        AppError::InvalidArg("This file is binary or exceeds the Git diff size limit".into())
    })?;
    let old_original = git_blob(&root, &entry.oid).ok_or_else(|| {
        AppError::InvalidArg("The indexed file is binary or exceeds the Git diff size limit".into())
    })?;
    let (old_text, new_text) = hunk_text_pair(&old_original, &new_original);
    let edits = collect_hunk_edits(old_text.as_ref(), new_text.as_ref(), hunk, true)?;
    let content = apply_hunk_edits(&old_original, &new_original, &edits)?;
    update_index_content(&root, &entry.mode, &git_path, &content, true)
}

pub fn git_unstage_hunk(cwd: &Path, rel_path: &str, hunk: &DiffHunk) -> AppResult<()> {
    let (root, git_path) = resolve_hunk_target(cwd, rel_path)?;
    if operation_in_progress(&root) != Some(false) {
        return Err(AppError::InvalidArg(
            "Resolve the active Git operation before unstaging a hunk".into(),
        ));
    }
    let entry = read_index_entry(&root, &git_path)?
        .ok_or_else(|| AppError::InvalidArg("This file has no staged changes".into()))?;
    let head = Head::read(&root)
        .ok_or_else(|| AppError::InvalidArg("Could not resolve Git HEAD".into()))?;
    let parent = head.parent.ok_or_else(|| {
        AppError::InvalidArg("Unstage added files as a whole before any commit exists".into())
    })?;
    let head_blob = git_blob(&root, &format!("{parent}:{git_path}")).ok_or_else(|| {
        AppError::InvalidArg(
            "Added files, renamed files, and binary files must be unstaged as a whole".into(),
        )
    })?;
    let index_blob = git_blob(&root, &entry.oid).ok_or_else(|| {
        AppError::InvalidArg("The indexed file is binary or exceeds the Git diff size limit".into())
    })?;
    let edits = collect_hunk_edits(&head_blob, &index_blob, hunk, false)?;
    let content = apply_hunk_edits(&head_blob, &index_blob, &edits)?;
    update_index_content(&root, &entry.mode, &git_path, &content, false)
}

pub fn git_commit_snapshot(
    cwd: &Path,
    message: &str,
    snapshot: &str,
) -> Result<String, GitCommitError> {
    let message = message.trim();
    if message.is_empty() {
        return Err(AppError::InvalidArg("Commit message is required".into()).into());
    }
    let root = repo_root(cwd).ok_or(GitReviewIssue::NotRepositoryRoot)?;
    if fs::canonicalize(cwd).ok().as_ref() != Some(&root) {
        return Err(GitReviewIssue::NotRepositoryRoot.into());
    }
    verify_operation(&root)?;
    let index = index_path(&root).ok_or(GitReviewIssue::Unavailable)?;
    let _lock = IndexLock::acquire(&index).map_err(|error| {
        if error.kind() == io::ErrorKind::AlreadyExists {
            GitCommitError::Review(GitReviewIssue::IndexLocked)
        } else {
            AppError::Tool(format!("Could not lock Git index: {error}")).into()
        }
    })?;
    let head = Head::read(&root).ok_or(GitReviewIssue::Unavailable)?;
    let tree = index_tree(&root, &index).ok_or(GitReviewIssue::Unavailable)?;
    head.check_snapshot(&tree, snapshot)?;
    let raw = staged_raw(&root, &head, &tree).ok_or(GitReviewIssue::Unavailable)?;
    if raw.is_empty() {
        return Err(GitReviewIssue::Unavailable.into());
    }
    verify_operation(&root)?;
    let branch = head
        .reference
        .as_deref()
        .ok_or(GitReviewIssue::DetachedHead)?;
    let hooks = TempDir::new()
        .map_err(|error| AppError::Tool(format!("Could not disable Git hooks: {error}")))?;
    let hooks_config = format!("core.hooksPath={}", hooks.0.display());
    let mut commit = git_command(&root);
    commit.args([
        "-c",
        &hooks_config,
        "-c",
        "commit.gpgsign=false",
        "commit-tree",
        &tree,
    ]);
    if let Some(parent) = &head.parent {
        commit.args(["-p", parent]);
    }
    let out = run_git(commit.args(["-m", message]))?;
    let sha = object_id(&out.stdout)
        .ok_or_else(|| AppError::Internal("Git returned an invalid commit id".into()))?;

    verify_operation(&root)?;
    Head::read(&root)
        .ok_or(GitReviewIssue::Unavailable)?
        .check_snapshot(&tree, snapshot)?;
    let old = head
        .parent
        .as_deref()
        .map(str::to_owned)
        .unwrap_or_else(|| "0".repeat(sha.len()));
    let update = run_git(git_command(&root).args([
        "-c",
        &hooks_config,
        "update-ref",
        "--no-deref",
        branch,
        &sha,
        &old,
    ]));
    if let Err(error) = update {
        if let Some(current) = Head::read(&root) {
            current.check_snapshot(&tree, snapshot)?;
        }
        return Err(error.into());
    }
    Ok(sha)
}

fn git_io_error(error: io::Error) -> AppError {
    AppError::Tool(format!("git failed: {error}"))
}

fn checked_output(out: Output) -> AppResult<Output> {
    if !out.status.success() {
        return Err(AppError::Tool(format!(
            "git failed: {}",
            String::from_utf8_lossy(&out.stderr)
                .trim()
                .chars()
                .take(400)
                .collect::<String>()
        )));
    }
    Ok(out)
}

pub(super) fn run_git(cmd: &mut Command) -> AppResult<Output> {
    checked_output(cmd.output().map_err(git_io_error)?)
}

fn capped_text(reader: impl Read) -> Option<String> {
    let mut bytes = Vec::new();
    reader
        .take((MAX_GIT_DIFF_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > MAX_GIT_DIFF_BYTES || bytes.contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn git_blob(root: &Path, spec: &str) -> Option<String> {
    let mut child = git_command(root)
        .args(["cat-file", "blob", spec])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let text = child.stdout.take().and_then(capped_text);
    if text.is_none() {
        let _ = child.kill();
    }
    child.wait().ok()?.success().then_some(text)?
}

fn read_text_capped(path: &Path, root: &Path) -> Option<String> {
    if !fs::symlink_metadata(path).ok()?.file_type().is_file() {
        return None;
    }
    let canonical = fs::canonicalize(path).ok()?;
    if !canonical.starts_with(root) {
        return None;
    }
    capped_text(File::open(canonical).ok()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Repo(TempDir);

    impl Repo {
        fn new() -> Self {
            let repo = Self(TempDir::new().unwrap());
            repo.git(&["init", "--quiet", "--initial-branch=main"]);
            for (key, value) in [
                ("user.name", "PRAgent Test"),
                ("user.email", "test@example.test"),
                ("commit.gpgsign", "false"),
                ("core.autocrlf", "false"),
            ] {
                repo.git(&["config", "--local", key, value]);
            }
            repo
        }

        fn path(&self) -> &Path {
            &self.0 .0
        }

        fn git(&self, args: &[&str]) -> String {
            let out = run_git(git_command(self.path()).args(args)).unwrap();
            output_text(&out.stdout).unwrap().to_owned()
        }

        fn write(&self, path: &str, contents: impl AsRef<[u8]>) {
            fs::write(self.path().join(path), contents).unwrap();
        }

        fn stage(&self, path: &str) {
            git_stage_file(self.path(), path).unwrap();
        }

        fn review(&self) -> GitWorkspaceDiff {
            git_status_and_diff(self.path())
        }

        fn commit(&self, snapshot: &str) -> String {
            git_commit_snapshot(self.path(), "reviewed", snapshot).unwrap()
        }

        fn baseline(&self) {
            self.write("tracked.txt", "base\n");
            self.stage("tracked.txt");
            self.commit(&self.review().commit_snapshot.unwrap());
        }
    }

    fn added_text(diff: &GitFileDiff) -> Vec<&str> {
        diff.hunks
            .iter()
            .flat_map(|hunk| &hunk.lines)
            .filter(|line| line.kind == "add")
            .map(|line| line.content.as_str())
            .collect()
    }

    #[test]
    fn staged_and_unstaged_use_distinct_baselines_and_commit_keeps_worktree() {
        let repo = Repo::new();
        repo.baseline();
        repo.write("tracked.txt", "base\nstaged\n");
        repo.stage("tracked.txt");
        repo.write("tracked.txt", "base\nstaged\nunstaged\n");
        repo.write("new.txt", "untracked\n");

        let reviewed = repo.review();
        assert_eq!(added_text(&reviewed.staged[0]), ["staged"]);
        assert_eq!(added_text(&reviewed.unstaged[0]), ["unstaged"]);
        let index = repo.path().join(".git/index");
        let before = fs::read(&index).unwrap();
        let sha = repo.commit(&reviewed.commit_snapshot.unwrap());
        assert_eq!(fs::read(&index).unwrap(), before);
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), sha);
        assert_eq!(repo.git(&["show", "HEAD:tracked.txt"]), "base\nstaged");
        assert_eq!(
            fs::read_to_string(repo.path().join("tracked.txt")).unwrap(),
            "base\nstaged\nunstaged\n"
        );
        assert!(repo.review().staged.is_empty());
        assert_eq!(repo.review().unstaged.len(), 2);
    }

    #[test]
    fn unstage_changes_only_one_file_and_respects_unborn_head() {
        let repo = Repo::new();
        repo.write("tracked.txt", "original\n");
        repo.stage("tracked.txt");
        git_unstage_file(repo.path(), "tracked.txt").unwrap();
        assert!(repo.review().staged.is_empty());
        assert_eq!(
            fs::read_to_string(repo.path().join("tracked.txt")).unwrap(),
            "original\n"
        );
        repo.baseline();
        repo.write("tracked.txt", "modified\n");
        repo.stage("tracked.txt");
        repo.write("other.txt", "other\n");
        repo.stage("other.txt");
        git_unstage_file(repo.path(), "tracked.txt").unwrap();
        assert_eq!(
            repo.review()
                .staged
                .iter()
                .map(|file| file.path.as_str())
                .collect::<Vec<_>>(),
            ["other.txt"]
        );
        assert_eq!(
            fs::read_to_string(repo.path().join("tracked.txt")).unwrap(),
            "modified\n"
        );
    }

    #[test]
    fn stale_snapshot_is_rejected_when_index_branch_or_parent_changes() {
        let repo = Repo::new();
        repo.baseline();
        let parent = repo.git(&["rev-parse", "HEAD"]);
        repo.write("tracked.txt", "original reviewed content\n");
        repo.stage("tracked.txt");
        let original = repo.review().commit_snapshot.unwrap();
        repo.write("tracked.txt", "different staged content\n");
        repo.stage("tracked.txt");
        assert!(matches!(
            git_commit_snapshot(repo.path(), "stale index", &original),
            Err(GitCommitError::Review(GitReviewIssue::IndexChanged))
        ));
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), parent);
        assert_eq!(
            repo.git(&["show", ":tracked.txt"]),
            "different staged content"
        );

        let reviewed = repo.review().commit_snapshot.unwrap();
        repo.git(&["switch", "--quiet", "-c", "other"]);
        assert!(matches!(
            git_commit_snapshot(repo.path(), "stale branch", &reviewed),
            Err(GitCommitError::Review(GitReviewIssue::BranchChanged))
        ));
        repo.git(&["switch", "--quiet", "main"]);
        let tree = repo.git(&["rev-parse", "HEAD^{tree}"]);
        let moved = repo.git(&["commit-tree", &tree, "-p", &parent, "-m", "outside commit"]);
        repo.git(&["update-ref", "refs/heads/main", &moved, &parent]);
        assert!(matches!(
            git_commit_snapshot(repo.path(), "stale parent", &reviewed),
            Err(GitCommitError::Review(GitReviewIssue::HeadChanged))
        ));
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), moved);
    }

    #[test]
    fn untracked_literal_paths_and_deletions_can_be_staged() {
        let repo = Repo::new();
        let literal = "-a[1].txt";
        repo.write(literal, "new file\n");
        repo.write("-a1.txt", "not selected\n");
        #[cfg(unix)]
        repo.write(":(glob)*", "magic remains literal\n");
        let reviewed = repo.review();
        let untracked = reviewed
            .unstaged
            .iter()
            .find(|diff| diff.path == literal)
            .unwrap();
        assert_eq!(untracked.status, "??");
        assert_eq!(added_text(untracked), ["new file"]);
        assert!(git_stage_file(repo.path(), ".").is_err());
        assert!(git_stage_file(repo.path(), "../outside").is_err());
        repo.stage(literal);
        #[cfg(unix)]
        repo.stage(":(glob)*");
        let reviewed = repo.review();
        assert!(!reviewed.staged.iter().any(|diff| diff.path == "-a1.txt"));
        assert_eq!(reviewed.unstaged.len(), 1);
        assert_eq!(reviewed.branch.as_deref(), Some("main"));
        repo.commit(&reviewed.commit_snapshot.unwrap());
        fs::remove_file(repo.path().join(literal)).unwrap();
        repo.stage(literal);
        assert_eq!(repo.review().staged[0].status, "D");

        fs::create_dir(repo.path().join("folder")).unwrap();
        repo.write("folder/one.txt", "one\n");
        repo.write("folder/two.txt", "two\n");
        repo.stage("folder/one.txt");
        repo.stage("folder/two.txt");
        repo.commit(&repo.review().commit_snapshot.unwrap());
        fs::remove_file(repo.path().join("folder/one.txt")).unwrap();
        fs::remove_file(repo.path().join("folder/two.txt")).unwrap();
        fs::remove_dir(repo.path().join("folder")).unwrap();
        assert!(git_stage_file(repo.path(), "folder").is_err());
        assert!(repo.review().staged.is_empty());
    }

    #[test]
    fn rename_crlf_and_binary_render_without_phantom_file_edits() {
        let repo = Repo::new();
        repo.git(&["config", "--local", "core.autocrlf", "true"]);
        repo.write("old name.txt", "first\r\nsecond\r\n");
        repo.write("binary.bin", b"\0before");
        repo.stage("old name.txt");
        repo.stage("binary.bin");
        repo.commit(&repo.review().commit_snapshot.unwrap());
        repo.git(&["mv", "old name.txt", "new name.txt"]);
        repo.write("new name.txt", "first\r\nsecond\r\nthird\r\n");
        repo.write("binary.bin", b"plain text\n");
        repo.stage("binary.bin");
        let reviewed = repo.review();
        let rename = reviewed
            .staged
            .iter()
            .find(|diff| diff.status == "R")
            .unwrap();
        assert_eq!(rename.path, "new name.txt");
        assert_eq!((rename.added_lines, rename.removed_lines), (0, 0));
        assert_eq!(rename.unavailable_reason.as_deref(), Some("metadataOnly"));
        let binary = reviewed
            .staged
            .iter()
            .find(|diff| diff.path == "binary.bin")
            .unwrap();
        assert!(binary.hunks.is_empty());
        assert_eq!(
            binary.unavailable_reason.as_deref(),
            Some("binaryOrTooLarge")
        );
        assert_eq!(added_text(&reviewed.unstaged[0]), ["third"]);
        assert_eq!(reviewed.unstaged[0].removed_lines, 0);
    }

    #[test]
    fn refuses_subdirectory_linked_worktree_operation_and_locked_index() {
        let repo = Repo::new();
        repo.baseline();
        let other = TempDir::new().unwrap();
        let worktree = other.0.join("worktree");
        repo.git(&[
            "worktree",
            "add",
            "-qb",
            "linked",
            worktree.to_str().unwrap(),
        ]);
        fs::write(worktree.join("tracked.txt"), "staged\n").unwrap();
        git_stage_file(&worktree, "tracked.txt").unwrap();
        let reviewed = git_status_and_diff(&worktree).commit_snapshot.unwrap();
        let git_dir = git_string(&worktree, &["rev-parse", "--absolute-git-dir"]).unwrap();
        let marker = Path::new(&git_dir).join("MERGE_HEAD");
        fs::write(&marker, repo.git(&["rev-parse", "HEAD"])).unwrap();
        assert!(git_status_and_diff(&worktree).commit_snapshot.is_none());
        assert_eq!(
            git_status_and_diff(&worktree).commit_issue,
            Some(GitReviewIssue::OperationInProgress)
        );
        assert!(matches!(
            git_commit_snapshot(&worktree, "during merge", &reviewed),
            Err(GitCommitError::Review(GitReviewIssue::OperationInProgress))
        ));
        fs::remove_file(marker).unwrap();

        let sub = worktree.join("sub");
        fs::create_dir(&sub).unwrap();
        assert!(git_status_and_diff(&sub).commit_snapshot.is_none());
        assert!(matches!(
            git_commit_snapshot(&sub, "not repo root", &reviewed),
            Err(GitCommitError::Review(GitReviewIssue::NotRepositoryRoot))
        ));
        let index = index_path(&worktree).unwrap();
        let lock = IndexLock::acquire(&index).unwrap();
        assert!(matches!(
            git_commit_snapshot(&worktree, "locked index", &reviewed),
            Err(GitCommitError::Review(GitReviewIssue::IndexLocked))
        ));
        drop(lock);
        assert!(git_commit_snapshot(&worktree, "reviewed", &reviewed).is_ok());
    }

    #[test]
    fn refresh_does_not_invoke_clean_filter_and_commit_does_not_invoke_hooks() {
        let repo = Repo::new();
        repo.baseline();
        repo.write(".gitattributes", "tracked.txt filter=verify\n");
        repo.git(&[
            "config",
            "--local",
            "filter.verify.clean",
            "echo ran > filter-ran; cat",
        ]);
        repo.write("tracked.txt", "modified content\n");
        assert_eq!(added_text(&repo.review().unstaged[0]), ["modified content"]);
        assert!(!repo.path().join("filter-ran").exists());

        repo.git(&["config", "--local", "--unset", "filter.verify.clean"]);
        repo.stage("tracked.txt");
        let hooks = repo.path().join(".git/hooks");
        let hook = hooks.join("reference-transaction");
        fs::write(&hook, "#!/bin/sh\necho ran > hook-ran\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }
        repo.git(&[
            "config",
            "--local",
            "core.hooksPath",
            hooks.to_str().unwrap(),
        ]);
        repo.git(&["config", "--local", "commit.gpgsign", "true"]);
        repo.commit(&repo.review().commit_snapshot.unwrap());
        assert!(!repo.path().join("hook-ran").exists());
        assert!(!repo
            .git(&["cat-file", "commit", "HEAD"])
            .contains("gpgsig "));
    }

    #[test]
    fn hunk_staging_and_unstaging_preserve_other_changes() {
        let repo = Repo::new();
        let base: String = (1..=30).map(|i| format!("line {i}\n")).collect();
        repo.write("tracked.txt", &base);
        repo.stage("tracked.txt");
        repo.commit(&repo.review().commit_snapshot.unwrap());

        let updated = base
            .replace("line 3\n", "line 3 changed\n")
            .replace("line 25\n", "line 25 changed\n");
        repo.write("tracked.txt", &updated);
        let reviewed = repo.review();
        let unstaged = reviewed
            .unstaged
            .iter()
            .find(|diff| diff.path == "tracked.txt")
            .unwrap();
        assert_eq!(unstaged.status, "M");
        assert_eq!(unstaged.hunks.len(), 2);

        git_stage_hunk(repo.path(), "tracked.txt", &unstaged.hunks[0]).unwrap();
        let expected_index = base.replace("line 3\n", "line 3 changed\n");
        assert_eq!(
            repo.git(&["show", ":tracked.txt"]),
            expected_index.trim_end_matches('\n')
        );
        assert_eq!(
            fs::read_to_string(repo.path().join("tracked.txt")).unwrap(),
            updated
        );
        let reviewed = repo.review();
        assert_eq!(reviewed.staged[0].hunks.len(), 1);
        assert_eq!(reviewed.unstaged[0].hunks.len(), 1);

        let stale = reviewed.unstaged[0].hunks[0].clone();
        repo.write(
            "tracked.txt",
            updated.replace("line 28\n", "line 28 changed\n"),
        );
        assert!(git_stage_hunk(repo.path(), "tracked.txt", &stale).is_err());

        repo.write("tracked.txt", &updated);
        repo.stage("tracked.txt");
        let reviewed = repo.review();
        assert_eq!(reviewed.staged[0].hunks.len(), 2);
        git_unstage_hunk(repo.path(), "tracked.txt", &reviewed.staged[0].hunks[0]).unwrap();
        let reviewed = repo.review();
        assert_eq!(reviewed.staged.len(), 1);
        assert_eq!(reviewed.staged[0].hunks.len(), 1);
        assert_eq!(reviewed.unstaged.len(), 1);
        let expected_index = base.replace("line 25\n", "line 25 changed\n");
        assert_eq!(
            repo.git(&["show", ":tracked.txt"]),
            expected_index.trim_end_matches('\n')
        );
        assert_eq!(
            fs::read_to_string(repo.path().join("tracked.txt")).unwrap(),
            updated
        );

        repo.write("new.txt", "new\n");
        let reviewed = repo.review();
        let untracked = reviewed
            .unstaged
            .iter()
            .find(|diff| diff.path == "new.txt")
            .unwrap();
        assert!(git_stage_hunk(repo.path(), "new.txt", &untracked.hunks[0]).is_err());
    }

    #[test]
    fn hunk_staging_applies_autocrlf_clean_conversion() {
        let repo = Repo::new();
        repo.git(&["config", "--local", "core.autocrlf", "true"]);
        repo.write("crlf.txt", "one\ntwo\nthree\n");
        repo.stage("crlf.txt");
        repo.commit(&repo.review().commit_snapshot.unwrap());
        repo.write("crlf.txt", "one\r\nTWO\r\nthree\r\n");
        let reviewed = repo.review();
        let unstaged = reviewed
            .unstaged
            .iter()
            .find(|diff| diff.path == "crlf.txt")
            .unwrap();
        assert_eq!(unstaged.hunks.len(), 1);
        git_stage_hunk(repo.path(), "crlf.txt", &unstaged.hunks[0]).unwrap();
        assert_eq!(repo.git(&["show", ":crlf.txt"]), "one\nTWO\nthree");
        let reviewed = repo.review();
        assert_eq!(reviewed.staged[0].hunks.len(), 1);
        assert!(
            reviewed.unstaged.is_empty(),
            "clean conversion should make the CRLF worktree match the staged blob"
        );
    }

    #[test]
    fn hunk_staging_allows_line_ending_only_changes() {
        let repo = Repo::new();
        repo.write("eol.txt", "one\ntwo\n");
        repo.stage("eol.txt");
        repo.commit(&repo.review().commit_snapshot.unwrap());
        repo.write("eol.txt", "one\r\ntwo\r\n");
        let reviewed = repo.review();
        let unstaged = reviewed
            .unstaged
            .iter()
            .find(|diff| diff.path == "eol.txt")
            .expect("line-ending-only change should be listed");
        let hunk = unstaged
            .hunks
            .first()
            .expect("line-ending-only change should produce a hunk");
        git_stage_hunk(repo.path(), "eol.txt", hunk).unwrap();
        let out = run_git(git_command(repo.path()).args(["cat-file", "-p", ":eol.txt"])).unwrap();
        assert_eq!(out.stdout, b"one\r\ntwo\r\n");
        assert!(repo.review().unstaged.is_empty());
    }

    #[test]
    fn hunk_staging_rejects_files_with_custom_git_filters() {
        let repo = Repo::new();
        repo.write(".gitattributes", "*.txt filter=mock\n");
        repo.git(&["config", "--local", "filter.mock.clean", "cat"]);
        repo.git(&["config", "--local", "filter.mock.smudge", "cat"]);
        repo.write("tracked.txt", "base\n");
        repo.stage("tracked.txt");
        repo.commit(&repo.review().commit_snapshot.unwrap());
        repo.write("tracked.txt", "changed\n");
        let reviewed = repo.review();
        let unstaged = reviewed
            .unstaged
            .iter()
            .find(|diff| diff.path == "tracked.txt")
            .unwrap();
        let err = git_stage_hunk(repo.path(), "tracked.txt", &unstaged.hunks[0]).unwrap_err();
        assert!(
            err.to_string().contains("Git filter"),
            "unexpected error: {err}"
        );
    }
}
