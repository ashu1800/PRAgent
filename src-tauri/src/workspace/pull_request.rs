use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use url::Url;

use super::git::{git_command_with_program, object_id};
use super::path_program;

const FIND: &str = r#"
query Find($owner: String!, $repo: String!, $branch: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequests(first: 30, headRefName: $branch, states: [OPEN]) {
      pageInfo { hasNextPage }
      nodes { number headRefName headRepository { nameWithOwner } }
    }
  }
}"#;

const DETAILS: &str = r#"
query Details($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number title state isDraft baseRefName headRefName headRefOid changedFiles
      headRepository { nameWithOwner }
      files(first: 40) {
        pageInfo { hasNextPage }
        nodes { path changeType additions deletions }
      }
      commits(last: 1) { nodes { commit { oid statusCheckRollup {
        state
        contexts(first: 50) {
          pageInfo { hasNextPage }
          nodes {
            __typename
            ... on CheckRun { name status conclusion }
            ... on StatusContext { context state }
          }
        }
      } } } }
    }
  }
}"#;

#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PullRequestLookup {
    Found {
        review: Box<PullRequestReview>,
    },
    NoRepository,
    UnsupportedRemote,
    MissingCli,
    NeedsBranch,
    InvalidNumber,
    NotFound {
        repository: String,
        branch: Option<String>,
    },
    Ambiguous {
        repository: String,
        numbers: Vec<u32>,
    },
    Unauthorized,
    RateLimited,
    TimedOut,
    Unavailable,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestReview {
    repository: String,
    number: u32,
    title: String,
    state: String,
    is_draft: bool,
    base_ref: String,
    head_ref: String,
    head_sha: String,
    local_sha: Option<String>,
    checks_state: CheckState,
    checks: Vec<PullRequestCheck>,
    more_checks: bool,
    changed_files: u32,
    files: Vec<PullRequestFile>,
    more_files: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum CheckState {
    Passed,
    Failed,
    Pending,
    Skipped,
    Cancelled,
    Unreported,
}

#[derive(Debug, Serialize)]
struct PullRequestCheck {
    name: String,
    state: CheckState,
    detail: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PullRequestFile {
    path: String,
    change_type: String,
    additions: u32,
    deletions: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Repo(String, String);

fn repository_boundary(cwd: &Path) -> &Path {
    cwd.ancestors()
        .filter(|dir| dir.join(".git").exists())
        .last()
        .unwrap_or(cwd)
}

impl Repo {
    fn from_remote(remote: &str) -> Option<Self> {
        let url;
        let slug = if let Some(path) = remote.strip_prefix("git@github.com:") {
            path
        } else {
            url = Url::parse(remote).ok()?;
            let allowed = match url.scheme() {
                "https" => url.username().is_empty() && url.port_or_known_default() == Some(443),
                "ssh" => url.username() == "git" && matches!(url.port(), None | Some(22)),
                _ => false,
            };
            if !allowed
                || url.host_str() != Some("github.com")
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
            {
                return None;
            }
            url.path().strip_prefix('/')?
        };
        let slug = slug.strip_suffix('/').unwrap_or(slug);
        Self::parse(slug.strip_suffix(".git").unwrap_or(slug))
    }

    fn parse(slug: &str) -> Option<Self> {
        let (owner, name) = slug.split_once('/')?;
        let valid = |part: &str| {
            !matches!(part, "" | "." | "..")
                && part.len() <= 100
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
        };
        (valid(owner) && valid(name))
            .then(|| Self(owner.to_ascii_lowercase(), name.to_ascii_lowercase()))
    }

    fn slug(&self) -> String {
        format!("{}/{}", self.0, self.1)
    }
}

async fn read_output(reader: impl AsyncRead + Unpin, max: usize) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take((max + 1) as u64)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() > max {
        return Err(std::io::Error::other("PR lookup output limit exceeded"));
    }
    Ok(bytes)
}

async fn run(
    mut command: Command,
    max: usize,
) -> std::io::Result<(std::process::ExitStatus, Vec<u8>, Vec<u8>)> {
    command
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn()?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| std::io::Error::other("Missing stdout"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| std::io::Error::other("Missing stderr"))?;
    tokio::try_join!(
        child.wait(),
        read_output(stdout, max),
        read_output(stderr, 16 * 1024)
    )
}

async fn git(program: &Path, cwd: &Path, args: &[&str]) -> Option<String> {
    let mut command = Command::from(git_command_with_program(cwd, program.as_os_str()));
    command.args(args);
    let (status, stdout, _) = run(command, 64 * 1024).await.ok()?;
    status.success().then_some(())?;
    String::from_utf8(stdout)
        .ok()
        .map(|text| text.trim_end_matches(['\n', '\r']).to_owned())
}

async fn remote(program: &Path, root: &Path, name: &str) -> Option<Repo> {
    let url = git(program, root, &["remote", "get-url", "--", name]).await?;
    Repo::from_remote(&url)
}

async fn graphql(
    cli: &Path,
    repo: &Repo,
    query: &str,
    variable: &str,
    typed: bool,
) -> Result<Value, PullRequestLookup> {
    let mut command = Command::new(cli);
    if let Some(folder) = cli.parent() {
        command.current_dir(folder);
    }
    command
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env_remove("GH_DEBUG")
        .env_remove("GH_FORCE_TTY")
        .env_remove("GH_REPO")
        .args([
            "api",
            "graphql",
            "--hostname",
            "github.com",
            "--method",
            "POST",
            "-f",
        ])
        .arg(format!("query={query}"))
        .args([
            "-f",
            &format!("owner={}", repo.0),
            "-f",
            &format!("repo={}", repo.1),
        ])
        .args([if typed { "-F" } else { "-f" }, variable]);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let (status, stdout, stderr) = run(command, 512 * 1024)
        .await
        .map_err(|_| PullRequestLookup::Unavailable)?;
    let mut response: Value = serde_json::from_slice(&stdout).unwrap_or(Value::Null);
    if status.success() && response.get("errors").is_none() {
        return response
            .pointer_mut("/data/repository")
            .filter(|data| data.is_object())
            .map(Value::take)
            .ok_or(PullRequestLookup::Unavailable);
    }
    let stderr = String::from_utf8_lossy(&stderr);
    let errors = response
        .get("errors")
        .and_then(Value::as_array)
        .into_iter()
        .flatten();
    let error_types: Vec<_> = errors
        .filter_map(|error| error.get("type").and_then(Value::as_str))
        .collect();
    Err(
        if stderr.contains("HTTP 429")
            || stderr.contains("rate limit")
            || error_types.contains(&"RATE_LIMITED")
        {
            PullRequestLookup::RateLimited
        } else if status.code() == Some(4)
            || stderr.contains("gh auth login")
            || stderr.contains("HTTP 401")
            || stderr.contains("HTTP 403")
            || error_types
                .iter()
                .any(|error| matches!(*error, "FORBIDDEN" | "UNAUTHORIZED"))
        {
            PullRequestLookup::Unauthorized
        } else if query == DETAILS
            && error_types.as_slice() == ["NOT_FOUND"]
            && response
                .pointer("/data/repository/pullRequest")
                .is_some_and(Value::is_null)
        {
            PullRequestLookup::NotFound {
                repository: repo.slug(),
                branch: None,
            }
        } else {
            PullRequestLookup::Unavailable
        },
    )
}

fn nodes(page: Option<&Value>) -> &[Value] {
    page.and_then(|page| page.get("nodes"))
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn has_more(page: Option<&Value>) -> bool {
    page.and_then(|page| page.pointer("/pageInfo/hasNextPage"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn check_state(raw: &str) -> CheckState {
    match raw {
        "SUCCESS" => CheckState::Passed,
        "FAILURE" | "ERROR" | "ACTION_REQUIRED" | "TIMED_OUT" | "STALE" | "STARTUP_FAILURE" => {
            CheckState::Failed
        }
        "EXPECTED"
        | "PENDING"
        | "QUEUED"
        | "IN_PROGRESS"
        | "REQUESTED"
        | "WAITING"
        | "PENDING_DETERMINATION" => CheckState::Pending,
        "SKIPPED" | "NEUTRAL" => CheckState::Skipped,
        "CANCELLED" => CheckState::Cancelled,
        _ => CheckState::Unreported,
    }
}

fn check(value: &Value) -> Option<PullRequestCheck> {
    let (name, detail) = match value.get("__typename")?.as_str()? {
        "CheckRun" => {
            let status = value.get("status")?.as_str()?;
            let detail = if status == "COMPLETED" {
                value
                    .get("conclusion")
                    .and_then(Value::as_str)
                    .unwrap_or(status)
            } else {
                status
            };
            (value.get("name")?.as_str()?, detail)
        }
        "StatusContext" => (
            value.get("context")?.as_str()?,
            value.get("state")?.as_str()?,
        ),
        _ => return None,
    };
    Some(PullRequestCheck {
        name: name.to_owned(),
        detail: detail.to_owned(),
        state: check_state(detail),
    })
}

fn review(
    details: &Value,
    repo: &Repo,
    number: u32,
    local_sha: Option<String>,
) -> Result<PullRequestReview, PullRequestLookup> {
    if details.is_null() {
        return Err(PullRequestLookup::NotFound {
            repository: repo.slug(),
            branch: None,
        });
    }
    let field = |key| {
        details
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or(PullRequestLookup::Unavailable)
    };
    let head_sha = field("headRefOid")?;
    if details.get("number").and_then(Value::as_u64) != Some(number.into())
        || object_id(head_sha.as_bytes()).is_none()
    {
        return Err(PullRequestLookup::Unavailable);
    }
    let rollup = details
        .pointer("/commits/nodes/0/commit")
        .filter(|commit| commit.get("oid").and_then(Value::as_str) == Some(head_sha.as_str()))
        .and_then(|commit| commit.get("statusCheckRollup"));
    let contexts = rollup.and_then(|rollup| rollup.get("contexts"));
    let checks: Vec<_> = nodes(contexts).iter().take(50).filter_map(check).collect();
    let more_checks = has_more(contexts) || nodes(contexts).len() > checks.len();
    let mut checks_state = check_state(
        rollup
            .and_then(|rollup| rollup.get("state"))
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    if checks.is_empty()
        || (checks_state == CheckState::Passed
            && checks.iter().all(|item| item.state != CheckState::Passed))
    {
        checks_state = CheckState::Unreported;
    }
    let changed_files = details
        .get("changedFiles")
        .and_then(Value::as_u64)
        .and_then(|count| u32::try_from(count).ok())
        .ok_or(PullRequestLookup::Unavailable)?;
    let files_page = details.get("files");
    let files: Vec<PullRequestFile> = nodes(files_page)
        .iter()
        .take(40)
        .filter_map(|item| serde_json::from_value(item.clone()).ok())
        .collect();
    let more_files = has_more(files_page)
        || changed_files as usize > files.len()
        || nodes(files_page).len() > files.len();
    Ok(PullRequestReview {
        repository: repo.slug(),
        number,
        title: field("title")?,
        state: field("state")?,
        is_draft: details
            .get("isDraft")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        base_ref: field("baseRefName")?,
        head_ref: field("headRefName")?,
        head_sha,
        local_sha,
        checks_state,
        checks,
        more_checks,
        changed_files,
        files,
        more_files,
    })
}

fn matches_head(value: &Value, head: &Repo, branch: &str) -> bool {
    value.get("headRefName").and_then(Value::as_str) == Some(branch)
        && value
            .pointer("/headRepository/nameWithOwner")
            .and_then(Value::as_str)
            .and_then(Repo::parse)
            .as_ref()
            == Some(head)
}

fn find_number(
    result: &Value,
    base: &Repo,
    head: &Repo,
    branch: &str,
) -> Result<u32, PullRequestLookup> {
    let candidates = result
        .get("pullRequests")
        .filter(|page| page.get("nodes").is_some_and(Value::is_array))
        .ok_or(PullRequestLookup::Unavailable)?;
    let numbers: Vec<_> = nodes(Some(candidates))
        .iter()
        .take(30)
        .filter(|candidate| matches_head(candidate, head, branch))
        .filter_map(|candidate| {
            candidate
                .get("number")
                .and_then(Value::as_u64)
                .and_then(|number| u32::try_from(number).ok())
        })
        .collect();
    if has_more(Some(candidates)) || nodes(Some(candidates)).len() > 30 || numbers.len() > 1 {
        return Err(PullRequestLookup::Ambiguous {
            repository: base.slug(),
            numbers,
        });
    }
    numbers
        .first()
        .copied()
        .ok_or_else(|| PullRequestLookup::NotFound {
            repository: base.slug(),
            branch: Some(branch.to_owned()),
        })
}

async fn lookup(cwd: &Path, number: Option<u32>) -> Result<PullRequestReview, PullRequestLookup> {
    if number.is_some_and(|value| value == 0 || value > i32::MAX as u32) {
        return Err(PullRequestLookup::InvalidNumber);
    }
    if !cwd.is_absolute() {
        return Err(PullRequestLookup::NoRepository);
    }
    let cwd = cwd
        .canonicalize()
        .map_err(|_| PullRequestLookup::NoRepository)?;
    let boundary = repository_boundary(&cwd);
    let program = path_program("git", boundary).ok_or(PullRequestLookup::NoRepository)?;
    let root = git(&program, &cwd, &["rev-parse", "--show-toplevel"])
        .await
        .and_then(|path| PathBuf::from(path).canonicalize().ok())
        .ok_or(PullRequestLookup::NoRepository)?;
    if !cwd.starts_with(&root) || !root.starts_with(boundary) || program.starts_with(&root) {
        return Err(PullRequestLookup::NoRepository);
    }
    let (origin, upstream, local_head, local_ref) = tokio::join!(
        remote(&program, &root, "origin"),
        remote(&program, &root, "upstream"),
        git(&program, &root, &["rev-parse", "--verify", "HEAD"]),
        git(&program, &root, &["symbolic-ref", "--quiet", "HEAD"]),
    );
    let base = upstream
        .or_else(|| origin.clone())
        .ok_or(PullRequestLookup::UnsupportedRemote)?;
    let local_sha = local_head
        .as_deref()
        .and_then(|sha| object_id(sha.as_bytes()));
    let cli = path_program("gh", &root).ok_or(PullRequestLookup::MissingCli)?;
    let mut matched = None;
    let number = match number {
        Some(number) => number,
        None => {
            let reference = local_ref.as_deref().ok_or(PullRequestLookup::NeedsBranch)?;
            let branch = reference
                .strip_prefix("refs/heads/")
                .ok_or(PullRequestLookup::NeedsBranch)?;
            let tracking = git(
                &program,
                &root,
                &[
                    "for-each-ref",
                    "--count=1",
                    "--format=%(refname)%09%(upstream:remotename)%09%(upstream:remoteref)",
                    "--",
                    reference,
                ],
            )
            .await;
            let mut source = (origin.unwrap_or_else(|| base.clone()), branch.to_owned());
            if let Some((remote_name, tracked_branch)) = tracking.as_deref().and_then(|text| {
                let (name, upstream) = text.split_once('\t')?;
                let (remote, remote_ref) = upstream.split_once('\t')?;
                (name == reference && !remote.is_empty())
                    .then_some((remote, remote_ref.strip_prefix("refs/heads/")?))
            }) {
                let repo = remote(&program, &root, remote_name)
                    .await
                    .ok_or(PullRequestLookup::UnsupportedRemote)?;
                source = (repo, tracked_branch.to_owned());
            }
            let result = graphql(&cli, &base, FIND, &format!("branch={}", source.1), false).await?;
            let number = find_number(&result, &base, &source.0, &source.1)?;
            matched = Some(source);
            number
        }
    };
    let result = graphql(&cli, &base, DETAILS, &format!("number={number}"), true).await?;
    let details = result
        .get("pullRequest")
        .ok_or(PullRequestLookup::Unavailable)?;
    if let Some((head, branch)) = matched {
        if details.get("state").and_then(Value::as_str) != Some("OPEN")
            || !matches_head(details, &head, &branch)
        {
            return Err(PullRequestLookup::NotFound {
                repository: base.slug(),
                branch: Some(branch),
            });
        }
    }
    review(details, &base, number, local_sha)
}

pub async fn lookup_pull_request(cwd: &Path, number: Option<u32>) -> PullRequestLookup {
    match tokio::time::timeout(Duration::from_secs(20), lookup(cwd, number)).await {
        Ok(Ok(review)) => PullRequestLookup::Found {
            review: Box::new(review),
        },
        Ok(Err(result)) => result,
        Err(_) => PullRequestLookup::TimedOut,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_github_remotes_and_rejects_other_hosts_and_credentials() {
        let expected = Repo::parse("my-org/project.test");
        for remote in [
            "https://github.com/My-Org/Project.Test.git",
            "git@github.com:my-org/project.test.git",
            "ssh://git@github.com/my-org/project.test.git",
        ] {
            assert_eq!(Repo::from_remote(remote), expected);
        }
        for remote in [
            "https://github.com.evil.test/my-org/project.test",
            "https://github.com:8080/my-org/project.test",
            "https://token@github.com/my-org/project.test",
            "https://github.com/my-org/project.test?token=secret",
            "git@github.com:my-org/project.test/extra",
            "https://github.com/my-org/%2e%2e",
            "ssh://git@my-server.test/my-org/project.test.git",
        ] {
            assert!(Repo::from_remote(remote).is_none(), "{remote}");
        }
    }

    #[test]
    fn excludes_the_enclosing_checkout_before_starting_git_from_a_subdirectory() {
        let temp = super::super::git::TempDir::new().unwrap();
        let root = temp.0.join("repo");
        let nested = root.join("nested");
        let cwd = nested.join("src");
        std::fs::create_dir_all(&cwd).unwrap();
        assert_eq!(repository_boundary(&cwd), cwd);
        std::fs::create_dir(root.join(".git")).unwrap();
        assert_eq!(repository_boundary(&cwd), root);
        std::fs::write(nested.join(".git"), "gitdir: ../worktrees/nested\n").unwrap();
        assert_eq!(repository_boundary(&cwd), root);
    }

    #[test]
    fn matches_a_fork_and_branch_exactly_and_refuses_an_incomplete_match() {
        let base = Repo::parse("owner/project").unwrap();
        let head = Repo::parse("contributor/project").unwrap();
        let mut result = json!({ "pullRequests": { "pageInfo": { "hasNextPage": false }, "nodes": [
            {"number": 1, "headRefName": "topic", "headRepository": {"nameWithOwner": "another/Project"}},
            {"number": 2, "headRefName": "Topic", "headRepository": {"nameWithOwner": "Contributor/Project"}},
            {"number": 3, "headRefName": "topic", "headRepository": {"nameWithOwner": "Contributor/Project"}},
            {"number": 4, "headRefName": "topic", "headRepository": null}
        ] } });
        assert_eq!(find_number(&result, &base, &head, "topic").unwrap(), 3);
        assert!(matches!(
            find_number(&result, &base, &head, "none"),
            Err(PullRequestLookup::NotFound { .. })
        ));
        result["pullRequests"]["pageInfo"]["hasNextPage"] = json!(true);
        assert!(
            matches!(find_number(&result, &base, &head, "topic"), Err(PullRequestLookup::Ambiguous { numbers, .. }) if numbers == [3])
        );
        result["pullRequests"]["pageInfo"]["hasNextPage"] = json!(false);
        result["pullRequests"]["nodes"].as_array_mut().unwrap().push(
            json!({"number": 5, "headRefName": "topic", "headRepository": {"nameWithOwner": "Contributor/Project"}}),
        );
        assert!(
            matches!(find_number(&result, &base, &head, "topic"), Err(PullRequestLookup::Ambiguous { numbers, .. }) if numbers == [3, 5])
        );
    }

    #[test]
    fn reports_only_checks_on_the_head_commit_and_marks_partial_lists() {
        let repo = Repo::parse("owner/project").unwrap();
        let remote = "1".repeat(40);
        let local = "2".repeat(40);
        let mut details = json!({
            "number": 7, "title": "Review", "state": "OPEN", "isDraft": true,
            "baseRefName": "main", "headRefName": "topic", "headRefOid": remote,
            "changedFiles": 3, "files": {"pageInfo": {"hasNextPage": true}, "nodes": [
                {"path": "src/lib.rs", "changeType": "MODIFIED", "additions": 3, "deletions": 1}
            ]},
            "commits": {"nodes": [{"commit": {"oid": remote, "statusCheckRollup": {
                "state": "FAILURE", "contexts": {"pageInfo": {"hasNextPage": true}, "nodes": [
                    {"__typename": "CheckRun", "name": "test", "status": "COMPLETED", "conclusion": "FAILURE"},
                    {"__typename": "CheckRun", "name": "lint", "status": "IN_PROGRESS", "conclusion": null},
                    {"__typename": "StatusContext", "context": "build", "state": "SUCCESS"}
                ]}
            }}}]}
        });
        let snapshot = review(&details, &repo, 7, Some(local.clone())).unwrap();
        assert_eq!(snapshot.checks_state, CheckState::Failed);
        assert_eq!(
            snapshot
                .checks
                .iter()
                .map(|check| check.state)
                .collect::<Vec<_>>(),
            [CheckState::Failed, CheckState::Pending, CheckState::Passed]
        );
        assert!(snapshot.more_checks && snapshot.more_files);
        assert_eq!(snapshot.files[0].additions, 3);
        assert_ne!(
            snapshot.local_sha.as_deref(),
            Some(snapshot.head_sha.as_str())
        );

        details["commits"]["nodes"][0]["commit"]["oid"] = json!(local);
        let outdated = review(&details, &repo, 7, None).unwrap();
        assert_eq!(outdated.checks_state, CheckState::Unreported);
        assert!(outdated.checks.is_empty());
        details["commits"]["nodes"][0]["commit"]["oid"] = json!(remote);
        details["commits"]["nodes"][0]["commit"]["statusCheckRollup"] = json!({
            "state": "SUCCESS", "contexts": {"nodes": [
                {"__typename": "CheckRun", "name": "test", "status": "COMPLETED", "conclusion": "SKIPPED"}
            ]}
        });
        let skipped = review(&details, &repo, 7, None).unwrap();
        assert_eq!(skipped.checks_state, CheckState::Unreported);
        assert_eq!(skipped.checks[0].state, CheckState::Skipped);
    }

    #[tokio::test]
    async fn rejects_invalid_number_and_non_workspace_before_launching_cli() {
        assert!(matches!(
            lookup_pull_request(Path::new("."), Some(0)).await,
            PullRequestLookup::InvalidNumber
        ));
        assert!(matches!(
            lookup_pull_request(Path::new("."), None).await,
            PullRequestLookup::NoRepository
        ));
        assert!(read_output(&b"oversized"[..], 4).await.is_err());
    }
}
