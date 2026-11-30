use std::collections::HashSet;
use std::path::{Component, Path};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

use super::manager::{short_id, SessionManager};
use super::schema::{SessionLine, SessionPayload};
use super::task_evidence::TaskEvidenceTarget;
use super::team::TeamTaskStatus;
use crate::error::{AppError, AppResult};

const MAX_ARTIFACTS: usize = 12;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ArtifactLink {
    File { path: String },
    Link { url: String },
}

impl ArtifactLink {
    fn validate(self, mgr: &SessionManager) -> AppResult<(Self, Option<String>)> {
        match self {
            Self::File { path } => {
                let path = path.trim().replace('\\', "/");
                if !valid_relative_path(&path) {
                    return Err(invalid_link(
                        "Use a relative path to a file inside the workspace",
                    ));
                }
                mgr.header.ensure_workspace_available()?;
                let cwd = Path::new(&mgr.header.cwd);
                if !cwd.is_absolute() {
                    return Err(invalid_link("The task has no absolute workspace path"));
                }
                let root = cwd.canonicalize()?;
                let file = root.join(path).canonicalize().map_err(|_| {
                    invalid_link("The artifact file is not available in this workspace")
                })?;
                if !file.starts_with(&root) || !file.is_file() {
                    return Err(invalid_link(
                        "The artifact must be a file in this workspace",
                    ));
                }
                let path = file
                    .strip_prefix(&root)
                    .ok()
                    .and_then(|path| path.to_str())
                    .ok_or_else(|| invalid_link("The artifact path is not valid UTF-8"))?
                    .replace(std::path::MAIN_SEPARATOR, "/");
                if !valid_relative_path(&path) {
                    return Err(invalid_link(
                        "The file path cannot be opened in the workbench",
                    ));
                }
                let workspace =
                    format!("{:x}", Sha256::digest(root.as_os_str().as_encoded_bytes()));
                Ok((Self::File { path }, Some(workspace)))
            }
            Self::Link { url } => {
                let url = url.trim();
                if url.len() <= 2048
                    && !url.chars().any(char::is_control)
                    && !url.contains(['?', '\\'])
                    && url
                        .get(..8)
                        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"))
                {
                    if let Ok(link) = Url::parse(url) {
                        if link.host_str().is_some()
                            && link.username().is_empty()
                            && link.password().is_none()
                            && link.as_str().len() <= 2048
                        {
                            return Ok((Self::Link { url: link.into() }, None));
                        }
                    }
                }
                Err(invalid_link(
                    "Use an HTTPS link without credentials or query parameters",
                ))
            }
        }
    }
}

fn valid_relative_path(path: &str) -> bool {
    path.trim() == path
        && path.len() <= 1024
        && !path.contains('\\')
        && !path.chars().any(char::is_control)
        && !path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == ".." || part.contains(':'))
        && Path::new(path)
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
}

fn invalid_link(message: &str) -> AppError {
    AppError::InvalidArg(message.into())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskArtifact {
    id: String,
    label: String,
    #[serde(flatten)]
    link: ArtifactLink,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspace: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum ArtifactChange {
    Add { artifact: TaskArtifact },
    Remove { id: String },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum ArtifactEdit {
    Add { label: String, link: ArtifactLink },
    Remove { id: String },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskArtifacts {
    revision: String,
    cwd: String,
    items: Vec<TaskArtifact>,
}

fn snapshot(path: &[&SessionLine], target: &TaskEvidenceTarget) -> Option<Vec<TaskArtifact>> {
    let first = match target {
        TaskEvidenceTarget::Timeline { tree_id, task_id } => {
            let mut first = None;
            let mut tree_present = false;
            for (index, entry) in path.iter().enumerate() {
                match &entry.payload {
                    SessionPayload::TimelineTreeUpdate { tree, .. } if &tree.id == tree_id => {
                        tree_present = true;
                        if tree.tasks.iter().any(|task| &task.id == task_id) {
                            first.get_or_insert(index);
                        } else {
                            first = None;
                        }
                    }
                    SessionPayload::TimelineRemove { tree_id: removed } if removed == tree_id => {
                        first = None;
                        tree_present = false;
                    }
                    SessionPayload::TimelineImport { tree, .. }
                        if !tree_present && &tree.id == tree_id =>
                    {
                        tree_present = true;
                        first = tree
                            .tasks
                            .iter()
                            .any(|task| &task.id == task_id)
                            .then_some(index);
                    }
                    _ => {}
                }
            }
            first?
        }
        TaskEvidenceTarget::Team { task_id } => {
            let mut first = None;
            let mut latest = None;
            for (index, entry) in path.iter().enumerate() {
                if let SessionPayload::TeamTaskUpdate { task, .. } = &entry.payload {
                    if &task.id == task_id
                        && latest.is_none_or(|revision| task.revision >= revision)
                    {
                        latest = Some(task.revision);
                        if task.status == TeamTaskStatus::Deleted {
                            first = None;
                        } else {
                            first.get_or_insert(index);
                        }
                    }
                }
            }
            first?
        }
    };
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    for entry in path[first..].iter().rev() {
        if let SessionPayload::TaskArtifactChange {
            target: owner,
            change,
        } = &entry.payload
        {
            if owner == target {
                match change {
                    ArtifactChange::Remove { id } => {
                        seen.insert(id.as_str());
                    }
                    ArtifactChange::Add { artifact } if seen.insert(artifact.id.as_str()) => {
                        items.push(artifact.clone());
                        if items.len() == MAX_ARTIFACTS {
                            break;
                        }
                    }
                    ArtifactChange::Add { .. } => {}
                }
            }
        }
    }
    items.reverse();
    Some(items)
}

fn task_missing() -> AppError {
    AppError::NotFound("Task not found on the active session branch".into())
}

pub(crate) fn list(mgr: &SessionManager, target: &TaskEvidenceTarget) -> AppResult<TaskArtifacts> {
    let items = snapshot(&mgr.active_path_entries(), target).ok_or_else(task_missing)?;
    Ok(TaskArtifacts {
        revision: mgr.active_leaf_id.clone().ok_or_else(task_missing)?,
        cwd: mgr.header.cwd.clone(),
        items,
    })
}

fn ensure_revision(mgr: &SessionManager, expected_revision: &str) -> AppResult<()> {
    if mgr.active_leaf_id.as_deref() != Some(expected_revision) {
        return Err(AppError::Session(
            "The active branch changed. Reload the artifacts and try again.".into(),
        ));
    }
    Ok(())
}

pub(crate) fn destination(
    mgr: &SessionManager,
    target: &TaskEvidenceTarget,
    expected_revision: &str,
    id: &str,
) -> AppResult<ArtifactLink> {
    ensure_revision(mgr, expected_revision)?;
    let artifact = list(mgr, target)?
        .items
        .into_iter()
        .find(|item| item.id == id)
        .ok_or_else(|| {
            AppError::NotFound("Artifact not found on the active session branch".into())
        })?;
    let (link, workspace) = artifact.link.clone().validate(mgr)?;
    if workspace != artifact.workspace || link != artifact.link {
        return Err(invalid_link(
            "The artifact no longer points to its original workspace location",
        ));
    }
    Ok(link)
}

pub(crate) fn edit(
    mgr: &mut SessionManager,
    target: TaskEvidenceTarget,
    expected_revision: &str,
    edit: ArtifactEdit,
) -> AppResult<TaskArtifacts> {
    ensure_revision(mgr, expected_revision)?;
    let mut result = list(mgr, &target)?;
    let change = match edit {
        ArtifactEdit::Add { label, link } => {
            if result.items.len() == MAX_ARTIFACTS {
                return Err(invalid_link("A task can have at most 12 artifacts"));
            }
            let label = label.trim().to_owned();
            if label.is_empty()
                || label.chars().count() > 120
                || label.chars().any(char::is_control)
            {
                return Err(invalid_link(
                    "Use an artifact label between 1 and 120 characters",
                ));
            }
            let (link, workspace) = link.validate(mgr)?;
            if result.items.iter().any(|artifact| artifact.link == link) {
                return Err(invalid_link("This artifact is already linked to the task"));
            }
            let artifact = TaskArtifact {
                id: uuid::Uuid::new_v4().to_string(),
                label,
                link,
                workspace,
            };
            result.items.push(artifact.clone());
            ArtifactChange::Add { artifact }
        }
        ArtifactEdit::Remove { id } => {
            let index = result
                .items
                .iter()
                .position(|artifact| artifact.id == id)
                .ok_or_else(|| {
                    AppError::NotFound("Artifact not found on the active session branch".into())
                })?;
            result.items.remove(index);
            ArtifactChange::Remove { id }
        }
    };
    result.revision = mgr
        .append_durable_payload(
            short_id(),
            SessionPayload::TaskArtifactChange { target, change },
        )?
        .id;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::settings::ThinkingLevel;
    use crate::session::team::TeamTaskSnapshot;
    use crate::session::timeline::{patch_tasks, TimelineTaskPatch, TimelineTree};

    struct Fixture(std::path::PathBuf);

    impl Fixture {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("pragent-artifacts-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(path.join("project/reports")).unwrap();
            std::fs::create_dir(path.join("sessions")).unwrap();
            std::fs::write(path.join("project/reports/验收.txt"), "verified").unwrap();
            std::fs::write(path.join("outside.txt"), "external").unwrap();
            Self(path)
        }

        fn session(&self) -> SessionManager {
            SessionManager::create_with_options(
                &self.0.join("project"),
                Some(&self.0.join("sessions")),
                true,
                "mock",
                "model",
                ThinkingLevel::Off,
                None,
            )
            .unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn team_task(status: TeamTaskStatus, revision: u64) -> SessionPayload {
        SessionPayload::TeamTaskUpdate {
            task: TeamTaskSnapshot {
                id: "task-1".into(),
                revision,
                status,
                subject: "Task".into(),
                description: String::new(),
                owner_id: None,
                owner_name: None,
                blocked_by: vec![],
                write_scopes: vec![],
            },
            completion: None,
        }
    }

    fn add(link: ArtifactLink) -> ArtifactEdit {
        ArtifactEdit::Add {
            label: "验证产物".into(),
            link,
        }
    }

    #[test]
    fn artifacts_follow_only_the_task_branch_and_reopen_from_disk() {
        let fixture = Fixture::new();
        let mut mgr = fixture.session();
        let team = TaskEvidenceTarget::Team {
            task_id: "task-1".into(),
        };
        assert!(list(&mgr, &team).is_err());
        let base = mgr
            .append_payload(team_task(TeamTaskStatus::Pending, 1))
            .unwrap()
            .id;
        let file = ArtifactLink::File {
            path: "reports/验收.txt".into(),
        };
        let added = edit(&mut mgr, team.clone(), &base, add(file.clone())).unwrap();
        let artifact = &added.items[0];
        assert_eq!(
            destination(&mgr, &team, &added.revision, &artifact.id).unwrap(),
            file
        );
        assert!(edit(
            &mut mgr,
            team.clone(),
            &base,
            ArtifactEdit::Remove {
                id: artifact.id.clone()
            }
        )
        .is_err());
        assert!(edit(&mut mgr, team.clone(), &added.revision, add(file.clone())).is_err());
        let replayed = SessionManager::open(&mgr.file_path).unwrap();
        assert_eq!(list(&replayed, &team).unwrap().items[0].label, "验证产物");
        assert_eq!(
            destination(&replayed, &team, &added.revision, &artifact.id).unwrap(),
            file
        );

        mgr.active_leaf_id = Some(base);
        assert!(list(&mgr, &team).unwrap().items.is_empty());
        assert!(destination(&mgr, &team, &added.revision, &artifact.id).is_err());
        mgr.active_leaf_id = Some(added.revision.clone());
        std::fs::remove_file(fixture.0.join("project/reports/验收.txt")).unwrap();
        assert!(destination(&mgr, &team, &added.revision, &artifact.id).is_err());
        let removed = edit(
            &mut mgr,
            team.clone(),
            &added.revision,
            ArtifactEdit::Remove {
                id: artifact.id.clone(),
            },
        )
        .unwrap();
        assert!(removed.items.is_empty());
        assert!(list(&SessionManager::open(&mgr.file_path).unwrap(), &team)
            .unwrap()
            .items
            .is_empty());

        mgr.active_leaf_id = Some(added.revision);
        mgr.append_payload(team_task(TeamTaskStatus::Deleted, 2))
            .unwrap();
        mgr.append_payload(team_task(TeamTaskStatus::Pending, 1))
            .unwrap();
        assert!(list(&mgr, &team).is_err());
    }

    #[test]
    fn timeline_links_are_not_transferred_to_a_recreated_task() {
        let fixture = Fixture::new();
        let mut mgr = fixture.session();
        let target = TaskEvidenceTarget::Timeline {
            tree_id: "plan".into(),
            task_id: "check".into(),
        };
        let patch = TimelineTaskPatch {
            id: "check".into(),
            title: Some("Check".into()),
            ..Default::default()
        };
        let tree = TimelineTree {
            id: "plan".into(),
            title: "Plan".into(),
            description: String::new(),
            tasks: patch_tasks(&[], &[patch], 1, 12, false).unwrap(),
            created_at: 1,
            last_task_update: None,
        };
        let import = || SessionPayload::TimelineImport {
            call_id: "import".into(),
            tree: tree.clone(),
            annotations: vec![],
        };
        let initial = mgr.append_payload(import()).unwrap().id;
        let linked = edit(
            &mut mgr,
            target.clone(),
            &initial,
            add(ArtifactLink::Link {
                url: "https://example.org/report#results".into(),
            }),
        )
        .unwrap();
        mgr.append_payload(import()).unwrap();
        assert_eq!(list(&mgr, &target).unwrap().items[0].id, linked.items[0].id);
        mgr.append_payload(SessionPayload::TimelineRemove {
            tree_id: "plan".into(),
        })
        .unwrap();
        assert!(list(&mgr, &target).is_err());
        mgr.append_payload(import()).unwrap();
        assert!(list(&mgr, &target).unwrap().items.is_empty());
    }

    #[test]
    fn rejects_unsafe_targets_without_creating_any_log_entries() {
        let fixture = Fixture::new();
        let mut mgr = fixture.session();
        let target = TaskEvidenceTarget::Team {
            task_id: "task-1".into(),
        };
        let base = mgr
            .append_payload(team_task(TeamTaskStatus::Pending, 1))
            .unwrap()
            .id;
        for path in [
            "",
            "../outside.txt",
            "reports/../reports/验收.txt",
            "reports",
            "C:outside.txt",
            "\\\\server\\file",
        ] {
            assert!(
                edit(
                    &mut mgr,
                    target.clone(),
                    &base,
                    add(ArtifactLink::File { path: path.into() })
                )
                .is_err(),
                "{path}"
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(
                fixture.0.join("outside.txt"),
                fixture.0.join("project/alias.txt"),
            )
            .unwrap();
            assert!(edit(
                &mut mgr,
                target.clone(),
                &base,
                add(ArtifactLink::File {
                    path: "alias.txt".into()
                })
            )
            .is_err());
        }
        for url in [
            "https:host.test",
            "file:///test",
            "javascript:alert(1)",
            "http://host.test",
            "https://user:secret@host.test",
            "https://host.test/?key=secret",
        ] {
            assert!(
                edit(
                    &mut mgr,
                    target.clone(),
                    &base,
                    add(ArtifactLink::Link { url: url.into() })
                )
                .is_err(),
                "{url}"
            );
        }
        assert_eq!(mgr.active_leaf_id.as_deref(), Some(base.as_str()));
        assert!(list(&mgr, &target).unwrap().items.is_empty());
    }
}
