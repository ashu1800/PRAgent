use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::workspace::format_display_path;

use super::git::{git_command, object_id, repo_root, run_git, TempDir};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionWorktree {
    pub project_cwd: String,
    pub branch: String,
    pub base_commit: String,
    pub git_dir: PathBuf,
}

fn absolute_git_dir(cwd: &Path) -> AppResult<PathBuf> {
    let output = run_git(git_command(cwd).args(["rev-parse", "--absolute-git-dir"]))?;
    let text = std::str::from_utf8(&output.stdout)
        .map_err(|_| AppError::Tool("Git returned a non-UTF-8 directory".into()))?;
    Ok(fs::canonicalize(text.strip_suffix('\n').unwrap_or(text))?)
}

impl SessionWorktree {
    pub fn is_available(&self, cwd: &Path) -> bool {
        let marker = cwd.join(".git");
        let Ok(canonical_marker) = marker.canonicalize() else {
            return false;
        };
        format_display_path(&canonical_marker) == format_display_path(&marker)
            && read_pointer(&marker, "gitdir: ").as_ref() == Some(&self.git_dir)
            && read_pointer(&self.git_dir.join("gitdir"), "").as_ref() == Some(&canonical_marker)
            && fs::metadata(self.git_dir.join("HEAD")).is_ok_and(|metadata| metadata.is_file())
    }
}

fn read_pointer(path: &Path, prefix: &str) -> Option<PathBuf> {
    if !fs::symlink_metadata(path).ok()?.is_file() || fs::metadata(path).ok()?.len() > 8192 {
        return None;
    }
    let content = fs::read_to_string(path).ok()?;
    let target = content
        .trim_end_matches(['\r', '\n'])
        .strip_prefix(prefix)?;
    if target.is_empty() {
        return None;
    }
    path.parent()?.join(target).canonicalize().ok()
}

fn local_git(cwd: &Path) -> Command {
    let mut command = git_command(cwd);
    command
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_NO_LAZY_FETCH", "1");
    command
}

pub(crate) fn create(
    storage: &Path,
    project: &Path,
    source: &Path,
    revision: &str,
) -> AppResult<(PathBuf, SessionWorktree)> {
    if !project.is_absolute() {
        return Err(AppError::InvalidArg(
            "An absolute project directory is required".into(),
        ));
    }
    let revision = revision.trim();
    if revision.is_empty()
        || revision.starts_with('-')
        || revision.len() > 256
        || revision.chars().any(char::is_control)
    {
        return Err(AppError::InvalidArg(
            "A Git branch, tag, or commit is required".into(),
        ));
    }
    let root = repo_root(source)
        .ok_or_else(|| AppError::InvalidArg("The workspace is not a Git repository".into()))?;
    if source.canonicalize()? != root {
        return Err(AppError::InvalidArg(
            "Open the Git repository root to create a session worktree".into(),
        ));
    }
    let output = run_git(local_git(&root).args([
        "rev-parse",
        "--verify",
        "--end-of-options",
        &format!("{revision}^{{commit}}"),
    ]))
    .map_err(|_| {
        AppError::InvalidArg("The selected Git revision does not resolve to a commit".into())
    })?;
    let commit = object_id(&output.stdout)
        .ok_or_else(|| AppError::Tool("Git returned an invalid commit id".into()))?;

    fs::create_dir_all(storage)?;
    let storage = fs::canonicalize(storage)?;
    if storage.starts_with(&root) || repo_root(&storage).is_some() {
        return Err(AppError::InvalidArg(
            "The worktree storage directory must be outside existing Git worktrees".into(),
        ));
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    let destination = storage.join(&id);
    if fs::symlink_metadata(&destination).is_ok() {
        return Err(AppError::Tool(
            "The worktree destination already exists".into(),
        ));
    }
    let branch = format!("pragent/{}", &id[..16]);
    let location = format_display_path(&destination);
    let hooks = TempDir::new()?;
    let hooks_config = format!("core.hooksPath={}", hooks.0.display());
    let result = (|| -> AppResult<PathBuf> {
        run_git(local_git(&root).args([
            "-c",
            &hooks_config,
            "worktree",
            "add",
            "--no-checkout",
            "-b",
            &branch,
            "--",
            &location,
            &commit,
        ]))?;
        let git_dir = absolute_git_dir(&destination)?;
        if repo_root(&destination) != Some(destination.canonicalize()?)
            || read_pointer(&git_dir.join("gitdir"), "")
                != Some(destination.join(".git").canonicalize()?)
        {
            return Err(AppError::Tool(
                "Git did not register the new worktree at the expected path".into(),
            ));
        }
        let filters = git_command(&destination)
            .args([
                "config",
                "--null",
                "--name-only",
                "--get-regexp",
                r"^filter\..*\.(process|smudge|required)$",
            ])
            .output()?;
        if !filters.status.success() && filters.status.code() != Some(1) {
            return Err(AppError::Tool(
                "Could not inspect Git checkout filters".into(),
            ));
        }
        let filter_keys = std::str::from_utf8(&filters.stdout)
            .map_err(|_| AppError::Tool("Git returned a non-UTF-8 filter name".into()))?;
        let mut checkout = local_git(&destination);
        checkout.args(["-c", &hooks_config, "-c", "submodule.recurse=false"]);
        // 使用 GIT_CONFIG_COUNT/KEY/VALUE 禁用 filter，避免 subsection 名含 `=` 时绕过 `-c`。
        let mut cfg_idx = 0usize;
        for key in filter_keys.split_terminator('\0') {
            let value = if key.ends_with(".required") {
                "false"
            } else {
                ""
            };
            checkout.env(format!("GIT_CONFIG_KEY_{cfg_idx}"), key);
            checkout.env(format!("GIT_CONFIG_VALUE_{cfg_idx}"), value);
            cfg_idx += 1;
        }
        if cfg_idx > 0 {
            checkout.env("GIT_CONFIG_COUNT", cfg_idx.to_string());
        }
        run_git(checkout.args([
            "-c",
            "core.sparseCheckout=false",
            "read-tree",
            "-m",
            "-u",
            &commit,
        ]))?;
        Ok(git_dir)
    })();
    let git_dir = result.map_err(|err| {
        AppError::Tool(format!(
            "Could not initialize the Git worktree at {location}: {err}. Any created files and branch were kept."
        ))
    })?;
    Ok((
        PathBuf::from(format_display_path(&fs::canonicalize(destination)?)),
        SessionWorktree {
            project_cwd: project.to_string_lossy().into_owned(),
            branch,
            base_commit: commit,
            git_dir,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::paths::PiPaths;
    use crate::config::settings::ThinkingLevel;
    use crate::llm::{AgentMessage, UserContentPart};
    use crate::session::manager::SessionManager;
    use crate::session::path::{encode_cwd, list_sessions_in_root};
    use crate::session::schema::SessionPayload;
    use crate::workspace::git::{git_commit_snapshot, git_stage_file, git_status_and_diff};

    fn git(cwd: &Path, args: &[&str]) -> String {
        let output = run_git(git_command(cwd).args(args)).unwrap();
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    }

    #[test]
    fn forks_from_commits_without_copying_worktree_changes_or_index() {
        let sandbox = TempDir::new().unwrap();
        let project = sandbox.0.join("项目");
        let storage = sandbox.0.join("worktrees");
        fs::create_dir(&project).unwrap();
        git(&project, &["init", "--initial-branch=main"]);
        git(&project, &["config", "user.name", "Test"]);
        git(&project, &["config", "user.email", "test@example.invalid"]);
        git(&project, &["config", "commit.gpgsign", "false"]);
        fs::write(project.join("file.txt"), "initial\n").unwrap();
        fs::write(project.join(".gitattributes"), "file.txt filter=probe\n").unwrap();
        git(&project, &["add", "."]);
        git(&project, &["commit", "-m", "initial"]);
        git(&project, &["tag", "baseline"]);
        fs::write(project.join("file.txt"), "next\n").unwrap();
        git(&project, &["commit", "-am", "next"]);
        fs::write(project.join("file.txt"), "staged\n").unwrap();
        git(&project, &["add", "file.txt"]);
        fs::write(project.join("file.txt"), "dirty\n").unwrap();
        fs::write(project.join("untracked.txt"), "not copied\n").unwrap();
        let index = fs::read(project.join(".git/index")).unwrap();
        let head = git(&project, &["rev-parse", "HEAD"]);
        git(&project, &["config", "filter.probe.process", "exit 42"]);
        git(&project, &["config", "filter.probe.smudge", "exit 43"]);
        git(&project, &["config", "filter.probe.required", "true"]);

        assert!(create(&storage, &project, &project, "missing-ref").is_err());
        assert!(!storage.exists());
        let (first, first_meta) = create(&storage, &project, &project, "baseline").unwrap();
        let (second, second_meta) = create(&storage, &project, &first, "HEAD").unwrap();
        assert_ne!(first, second);
        assert_ne!(first_meta.branch, second_meta.branch);
        assert_eq!(first_meta.base_commit, second_meta.base_commit);
        assert_ne!(first_meta.base_commit, head);
        for (cwd, meta) in [(&first, &first_meta), (&second, &second_meta)] {
            assert!(meta.is_available(cwd));
            assert_eq!(
                fs::read_to_string(cwd.join("file.txt")).unwrap().trim(),
                "initial"
            );
            assert!(!cwd.join("untracked.txt").exists());
            assert_eq!(git(cwd, &["branch", "--show-current"]), meta.branch);
        }
        git(&project, &["config", "--remove-section", "filter.probe"]);
        fs::write(first.join("file.txt"), "isolated\n").unwrap();
        assert!(git_status_and_diff(&second).files.is_empty());
        git_stage_file(&first, "file.txt").unwrap();
        let snapshot = git_status_and_diff(&first).commit_snapshot.unwrap();
        let commit = git_commit_snapshot(&first, "isolated commit", &snapshot).unwrap();
        assert_eq!(git(&first, &["rev-parse", "HEAD"]), commit);
        assert_eq!(
            git(&second, &["rev-parse", "HEAD"]),
            second_meta.base_commit
        );
        assert_eq!(git(&project, &["rev-parse", "HEAD"]), head);
        assert_eq!(fs::read(project.join(".git/index")).unwrap(), index);
        assert_eq!(
            fs::read_to_string(project.join("file.txt")).unwrap(),
            "dirty\n"
        );
    }

    #[test]
    fn persisted_session_reopens_with_project_and_rejects_a_replaced_worktree() {
        let sandbox = TempDir::new().unwrap();
        let project = sandbox.0.join("project");
        fs::create_dir(&project).unwrap();
        git(&project, &["init", "--initial-branch=main"]);
        git(
            &project,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--allow-empty",
                "-m",
                "initial",
            ],
        );
        let paths = PiPaths::resolve_with_dir(Some(&sandbox.0.join("pragent")));
        let mut session =
            SessionManager::create_in_memory(&project, "mock", "model", ThinkingLevel::Off, None)
                .unwrap();
        let prompt = session
            .append_payload(SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "isolated prompt".into(),
                    }],
                    timestamp: 1,
                },
            })
            .unwrap();
        session
            .persist_worktree(&paths, &project, &project, "HEAD")
            .unwrap();
        let cwd = PathBuf::from(&session.header.cwd);
        let reopened = SessionManager::open(&session.file_path).unwrap();
        assert_eq!(reopened.header.project_cwd(), project.to_str().unwrap());
        assert_eq!(reopened.header.cwd, cwd.to_str().unwrap());
        assert!(reopened.header.ensure_workspace_available().is_ok());
        let forked = reopened
            .fork_in_worktree(&prompt.id, false, &paths, "HEAD")
            .unwrap();
        let forked = SessionManager::open(&forked.file_path).unwrap();
        assert_ne!(forked.header.cwd, reopened.header.cwd);
        assert_eq!(forked.active_leaf_id.as_deref(), Some(prompt.id.as_str()));
        let summaries =
            list_sessions_in_root(&paths.sessions_dir().join(encode_cwd(&project)), true, 10)
                .unwrap();
        assert_eq!(summaries.len(), 2);
        assert!(summaries
            .iter()
            .all(|summary| summary.project_cwd.as_deref() == project.to_str()));
        fs::remove_file(cwd.join(".git")).unwrap();
        git(&cwd, &["init", "--initial-branch=main"]);
        assert!(reopened.header.ensure_workspace_available().is_err());
        assert!(forked.header.ensure_workspace_available().is_ok());
    }
}
