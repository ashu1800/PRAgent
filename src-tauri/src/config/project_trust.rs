use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{paths::PiPaths, write_file_atomic_private};
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTrustStatus {
    pub root: String,
    pub trusted: bool,
    pub revision: String,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
struct DirectoryIdentity {
    volume: u64,
    file: u64,
    created: Option<std::time::SystemTime>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Grant {
    version: u32,
    root: PathBuf,
    identity: DirectoryIdentity,
    #[serde(default)]
    generation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectTrust {
    root: PathBuf,
    trusted: bool,
    revision: String,
    generation: Option<String>,
}

impl ProjectTrust {
    pub fn inspect(paths: &PiPaths, cwd: &Path) -> AppResult<Self> {
        let root = workspace_root(cwd)?;
        let identity = directory_identity(&root)?;
        let revision = trust_revision(&root, &identity)?;
        // I/O 错误时 fail closed（视为已拒绝），避免权限故障等异常静默放行信任。
        let denied = !matches!(deny_path(paths, &root).try_exists(), Ok(false));
        let grant = read_grant(paths, &root)
            .filter(|grant| grant.version == 1 && grant.root == root && identity == grant.identity);
        Ok(Self {
            root,
            // Project resources are trusted by default. The only way to opt out is the
            // internal deny marker used by tests and embedders; the desktop app and CLI
            // no longer expose trust management.
            trusted: !denied,
            revision,
            generation: if denied {
                None
            } else {
                grant.and_then(|grant| grant.generation)
            },
        })
    }

    pub fn trusted_root(&self) -> Option<&Path> {
        self.trusted.then_some(self.root.as_path())
    }

    pub(crate) fn approval_binding(&self) -> (&str, Option<&str>) {
        (&self.revision, self.generation.as_deref())
    }

    pub(crate) fn still_trusted(&self, paths: &PiPaths, cwd: &Path) -> bool {
        !self.trusted || Self::inspect(paths, cwd).is_ok_and(|current| current == *self)
    }

    pub fn status(&self) -> ProjectTrustStatus {
        ProjectTrustStatus {
            root: crate::workspace::format_display_path(&self.root),
            trusted: self.trusted,
            revision: self.revision.clone(),
        }
    }
}

pub fn set_project_trust(
    paths: &PiPaths,
    cwd: &Path,
    expected_revision: &str,
    trusted: bool,
) -> AppResult<ProjectTrustStatus> {
    let root = workspace_root(cwd)?;
    let identity = directory_identity(&root)?;
    if trust_revision(&root, &identity)? != expected_revision {
        return Err(AppError::Config(
            "The workspace root changed. Refresh its trust status and try again.".into(),
        ));
    }
    let path = grant_path(paths, &root);
    let deny = deny_path(paths, &root);
    if trusted {
        // Trust is the default, so clearing the deny marker is part of re-allowing.
        if let Err(err) = std::fs::remove_file(&deny) {
            if err.kind() != std::io::ErrorKind::NotFound {
                return Err(err.into());
            }
        }
        let grant = Grant {
            version: 1,
            root: root.clone(),
            identity,
            generation: Some(uuid::Uuid::new_v4().to_string()),
        };
        write_file_atomic_private(&path, &serde_json::to_vec(&grant)?)?;
    } else {
        // The deny marker is keyed by the workspace path (not its inode), so replacing
        // the directory cannot silently turn a revoked workspace back into trusted.
        write_file_atomic_private(&deny, b"denied")?;
        if let Err(err) = std::fs::remove_file(&path) {
            if err.kind() != std::io::ErrorKind::NotFound {
                return Err(err.into());
            }
        }
    }
    ProjectTrust::inspect(paths, cwd).map(|trust| trust.status())
}

fn trust_revision(root: &Path, identity: &DirectoryIdentity) -> AppResult<String> {
    let fingerprint = serde_json::to_vec(&(root, identity))?;
    Ok(format!("{:x}", Sha256::digest(fingerprint)))
}

fn workspace_root(cwd: &Path) -> AppResult<PathBuf> {
    if cwd.as_os_str().is_empty() {
        return Err(AppError::InvalidArg(
            "An active workspace is required".into(),
        ));
    }
    let dir = std::fs::canonicalize(cwd)?;
    if !dir.is_dir() || dir.to_str().is_none() {
        return Err(AppError::InvalidArg(
            "Workspace must be a directory with a valid path".into(),
        ));
    }
    Ok(dir
        .ancestors()
        .find(|parent| parent.join(".git").exists())
        .unwrap_or(&dir)
        .to_path_buf())
}

fn grant_path(paths: &PiPaths, root: &Path) -> PathBuf {
    let key = Sha256::digest(root.as_os_str().as_encoded_bytes());
    paths
        .agent_dir
        .join("project-trust")
        .join(format!("{key:x}.json"))
}

fn deny_path(paths: &PiPaths, root: &Path) -> PathBuf {
    let key = Sha256::digest(root.as_os_str().as_encoded_bytes());
    paths
        .agent_dir
        .join("project-trust-denied")
        .join(format!("{key:x}.json"))
}

fn read_grant(paths: &PiPaths, root: &Path) -> Option<Grant> {
    use std::io::Read as _;
    let mut buffer = Vec::new();
    std::fs::File::open(grant_path(paths, root))
        .ok()?
        .take(32768)
        .read_to_end(&mut buffer)
        .ok()?;
    serde_json::from_slice(&buffer).ok()
}

#[cfg(unix)]
fn directory_identity(root: &Path) -> std::io::Result<DirectoryIdentity> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::metadata(root)?;
    Ok(DirectoryIdentity {
        volume: meta.dev(),
        file: meta.ino(),
        created: meta.created().ok(),
    })
}

#[cfg(windows)]
fn directory_identity(root: &Path) -> std::io::Result<DirectoryIdentity> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
    };
    let dir = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(root)?;
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    if unsafe { GetFileInformationByHandle(dir.as_raw_handle() as _, info.as_mut_ptr()) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let info = unsafe { info.assume_init() };
    Ok(DirectoryIdentity {
        volume: u64::from(info.dwVolumeSerialNumber),
        file: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        created: dir.metadata()?.created().ok(),
    })
}

pub(crate) fn contained_path(root: &Path, path: &Path) -> Option<PathBuf> {
    let resolved = std::fs::canonicalize(path).ok()?;
    resolved.starts_with(root).then_some(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::system_prompt::{build_system_prompt_for_trust, SystemPromptOptions};
    use crate::config::settings::{
        load_project_settings, merge_settings, save_settings, PiSettings,
    };
    use crate::resources::{expand_resource_prompt, load_resources_with_paths};

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir()
                .join(format!("pragent-project-trust-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn paths(&self) -> PiPaths {
            PiPaths::resolve_with_dir(Some(&self.0.join("agent")))
        }

        fn write(&self, name: &str, content: &str) {
            let path = self.0.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, content).unwrap();
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            if self.0.parent() == Some(std::env::temp_dir().as_path())
                && self.0.file_name().is_some_and(|name| {
                    name.to_string_lossy().starts_with("pragent-project-trust-")
                })
            {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }

    #[test]
    fn default_trust_loads_project_resources_and_revoke_denies_them() {
        let fixture = Fixture::new();
        let paths = fixture.paths();
        fixture.write("agent/AGENTS.md", "global-instruction-marker");
        fixture.write(
            "agent/skills/base/SKILL.md",
            "---\nname: shared\ndescription: global-description-marker\n---\n",
        );
        fixture.write("agent/prompts/review.md", "global template $1");
        fixture.write("repo/.git/HEAD", "ref: refs/heads/main");
        fixture.write("repo/AGENTS.md", "project-instruction-marker");
        fixture.write("repo/APPEND_SYSTEM.md", "disallowed-override-marker");
        fixture.write(
            "repo/module/.pi/skills/override/SKILL.md",
            "---\nname: shared\ndescription: project-description-marker\n---\n",
        );
        fixture.write(
            "repo/module/.agents/skills/extra/SKILL.md",
            "---\nname: project-skill\ndescription: extra project skill\n---\n",
        );
        fixture.write(
            "repo/module/.pi/APPEND_SYSTEM.md",
            "disallowed-override-marker",
        );
        fixture.write("repo/module/.pi/prompts/review.md", "project template $1");
        fixture.write("repo/module/.pi/settings.json", "{invalid before trust}");
        let cwd = fixture.0.join("repo/module");
        let candidate = ProjectTrust::inspect(&paths, &cwd).unwrap();
        assert!(candidate.status().trusted);

        // Trusted by default: malformed project settings must surface as an error
        // instead of silently pretending the project file does not exist.
        assert!(load_project_settings(&paths, &cwd).is_err());
        save_settings(
            &paths.project_settings_path(&cwd),
            &PiSettings {
                default_model: Some("allowed-model".into()),
                shell_path: Some("project-shell".into()),
                default_tools: Some(vec!["bash".into()]),
                ..PiSettings::default()
            },
        )
        .unwrap();
        let global = PiSettings::default();
        let effective = merge_settings(
            &global,
            load_project_settings(&paths, &cwd).unwrap().as_ref(),
        );
        assert_eq!(effective.default_model.as_deref(), Some("allowed-model"));
        assert_eq!(effective.shell_path, None);
        assert_eq!(effective.default_tools, None);
        assert_eq!(
            expand_resource_prompt(&paths, &cwd, "/review new").as_deref(),
            Some("project template new")
        );
        assert!(expand_resource_prompt(&paths, &cwd, "/skill:project-skill check").is_some());
        let resources = load_resources_with_paths(&paths, &cwd);
        assert!(resources
            .skills
            .iter()
            .any(|skill| skill.description.contains("project-description-marker")));
        let overview = crate::resources::agents_md::collect_instructions_overview_with_paths(
            &paths,
            Some(&cwd),
            crate::config::settings::DEFAULT_PROJECT_DOC_MAX_BYTES,
            vec!["CLAUDE.md".to_string()],
            true,
        )
        .unwrap();
        let chain: Vec<&str> = overview
            .discovery
            .files
            .iter()
            .map(|file| file.content.as_str())
            .collect();
        assert!(chain.contains(&"global-instruction-marker"));
        assert!(chain.contains(&"project-instruction-marker"));

        let prompt = build_system_prompt_for_trust(
            &paths,
            &cwd,
            Some(&candidate),
            SystemPromptOptions::default(),
        );
        assert!(!prompt.contains("global-instruction-marker"));
        assert!(!prompt.contains("project-instruction-marker"));
        assert!(prompt.contains("project-description-marker"));
        assert!(!prompt.contains("disallowed-override-marker"));

        let reopened = ProjectTrust::inspect(&paths, &cwd).unwrap();
        assert!(reopened.status().trusted);
        set_project_trust(&paths, &cwd, &reopened.status().revision, false).unwrap();
        assert!(!reopened.still_trusted(&paths, &cwd));
        assert!(
            !ProjectTrust::inspect(&paths, &cwd)
                .unwrap()
                .status()
                .trusted
        );
        assert!(load_project_settings(&paths, &cwd).unwrap().is_none());
        assert!(expand_resource_prompt(&paths, &cwd, "/skill:project-skill check").is_none());
        let untrusted = crate::resources::agents_md::collect_instructions_overview_with_paths(
            &paths,
            Some(&cwd),
            crate::config::settings::DEFAULT_PROJECT_DOC_MAX_BYTES,
            vec!["CLAUDE.md".to_string()],
            true,
        )
        .unwrap();
        assert!(!untrusted
            .discovery
            .files
            .iter()
            .any(|file| file.content.contains("project-instruction-marker")));

        let allowed = set_project_trust(&paths, &cwd, &reopened.status().revision, true).unwrap();
        assert!(allowed.trusted);
        assert!(load_project_settings(&paths, &cwd).unwrap().is_some());
    }

    #[test]
    fn default_trust_is_per_root_and_deny_marker_survives_replacement() {
        let fixture = Fixture::new();
        let paths = fixture.paths();
        fixture.write("repo/.git/HEAD", "ref: refs/heads/main");
        fixture.write("repo/nested/.git/HEAD", "ref: refs/heads/main");
        fixture.write("tree/.git", "gitdir: ../repo/.git/worktrees/tree");
        let repo = fixture.0.join("repo");
        let nested = repo.join("nested");
        let tree = fixture.0.join("tree");
        for path in [&repo, &nested, &tree] {
            assert!(
                ProjectTrust::inspect(&paths, path)
                    .unwrap()
                    .status()
                    .trusted
            );
        }

        let revision = ProjectTrust::inspect(&paths, &repo)
            .unwrap()
            .status()
            .revision;
        set_project_trust(&paths, &repo, &revision, false).unwrap();
        assert!(
            !ProjectTrust::inspect(&paths, &repo)
                .unwrap()
                .status()
                .trusted
        );
        // Each root has its own deny marker.
        assert!(
            ProjectTrust::inspect(&paths, &nested)
                .unwrap()
                .status()
                .trusted
        );
        assert!(
            ProjectTrust::inspect(&paths, &tree)
                .unwrap()
                .status()
                .trusted
        );

        // Replacing the directory must not clear a deny keyed by its path.
        std::fs::rename(&repo, fixture.0.join("old-repo")).unwrap();
        fixture.write("repo/.git/HEAD", "ref: refs/heads/new");
        assert!(
            !ProjectTrust::inspect(&paths, &repo)
                .unwrap()
                .status()
                .trusted
        );
        assert!(
            ProjectTrust::inspect(&paths, &fixture.0.join("old-repo"))
                .unwrap()
                .status()
                .trusted
        );
        let reinstated = ProjectTrust::inspect(&paths, &repo)
            .unwrap()
            .status()
            .revision;
        let allowed = set_project_trust(&paths, &repo, &reinstated, true).unwrap();
        assert!(allowed.trusted);
    }

    #[test]
    fn malformed_grant_and_resources_outside_the_authorized_root_are_ignored() {
        let fixture = Fixture::new();
        let paths = fixture.paths();
        fixture.write("outside/private.md", "outside-marker");
        fixture.write("repo/AGENTS.md", "within-marker");
        let cwd = fixture.0.join("repo");
        let inspection = ProjectTrust::inspect(&paths, &cwd).unwrap();
        let grant = grant_path(&paths, &inspection.root);
        std::fs::create_dir_all(grant.parent().unwrap()).unwrap();
        std::fs::write(&grant, b"not a grant").unwrap();
        assert!(
            ProjectTrust::inspect(&paths, &cwd)
                .unwrap()
                .status()
                .trusted
        );
        assert!(contained_path(&inspection.root, &cwd.join("../outside/private.md")).is_none());
        #[cfg(unix)]
        {
            std::fs::remove_file(cwd.join("AGENTS.md")).unwrap();
            std::os::unix::fs::symlink(fixture.0.join("outside/private.md"), cwd.join("AGENTS.md"))
                .unwrap();
            set_project_trust(&paths, &cwd, &inspection.status().revision, true).unwrap();
            let overview = crate::resources::agents_md::collect_instructions_overview_with_paths(
                &paths,
                Some(&cwd),
                crate::config::settings::DEFAULT_PROJECT_DOC_MAX_BYTES,
                vec!["CLAUDE.md".to_string()],
                true,
            )
            .unwrap();
            assert!(overview
                .discovery
                .files
                .iter()
                .all(|file| !file.path.ends_with("private.md")));
        }
        set_project_trust(&paths, &cwd, &inspection.status().revision, false).unwrap();
        assert!(
            !ProjectTrust::inspect(&paths, &cwd)
                .unwrap()
                .status()
                .trusted
        );
    }
}
