use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct PiPaths {
    pub agent_dir: PathBuf,
    pub sessions_dir: PathBuf,
}

impl PiPaths {
    pub fn resolve() -> Self {
        Self::resolve_with_dir(None)
    }

    pub fn resolve_with_dir(custom_dir: Option<&Path>) -> Self {
        if let Some(dir) = custom_dir {
            return Self {
                agent_dir: dir.to_path_buf(),
                sessions_dir: dir.join("sessions"),
            };
        }
        if let Ok(custom) = std::env::var("PRAGENT_AGENT_DIR") {
            let trimmed = custom.trim();
            if !trimmed.is_empty() {
                let expanded = expand_tilde(trimmed);
                return Self {
                    agent_dir: expanded.clone(),
                    sessions_dir: expanded.join("sessions"),
                };
            }
        }

        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
        let app_dir = home.join(".pragent");
        // `resolve()` runs on nearly every config read; the legacy `~/.pi/agent` migration
        // only ever needs to happen once per process (it is itself idempotent via a marker).
        static MIGRATE_ONCE: std::sync::OnceLock<()> = std::sync::OnceLock::new();
        MIGRATE_ONCE.get_or_init(|| {
            migrate_legacy_config(&home.join(".pi").join("agent"), &app_dir);
        });
        Self {
            sessions_dir: app_dir.join("sessions"),
            agent_dir: app_dir,
        }
    }

    pub fn global_settings_path(&self) -> PathBuf {
        self.agent_dir.join("settings.json")
    }

    pub fn project_dir(&self, cwd: &Path) -> PathBuf {
        let native = cwd.join(".pi");
        let legacy = cwd.join(".pragent");
        if native.exists() || !legacy.exists() {
            native
        } else {
            legacy
        }
    }

    pub fn project_settings_path(&self, cwd: &Path) -> PathBuf {
        self.project_dir(cwd).join("settings.json")
    }

    pub fn project_skills_dir(&self, cwd: &Path) -> PathBuf {
        self.project_dir(cwd).join("skills")
    }

    pub fn project_prompts_dir(&self, cwd: &Path) -> PathBuf {
        self.project_dir(cwd).join("prompts")
    }

    pub fn project_system_md_path(&self, cwd: &Path) -> PathBuf {
        self.project_dir(cwd).join("SYSTEM.md")
    }

    pub fn project_append_system_md_path(&self, cwd: &Path) -> PathBuf {
        self.project_dir(cwd).join("APPEND_SYSTEM.md")
    }

    pub fn models_path(&self) -> PathBuf {
        self.agent_dir.join("models.json")
    }

    pub fn auth_path(&self) -> PathBuf {
        self.agent_dir.join("auth.json")
    }

    pub fn mcp_path(&self) -> PathBuf {
        self.agent_dir.join("mcp.json")
    }

    pub fn sessions_dir(&self) -> PathBuf {
        self.sessions_dir.clone()
    }

    pub fn file_rewind_dir(&self) -> PathBuf {
        self.agent_dir.join("file-rewind")
    }

    pub fn job_receipts_dir(&self) -> PathBuf {
        self.agent_dir.join("job-receipts")
    }

    pub fn worktrees_dir(&self) -> PathBuf {
        self.agent_dir.join("worktrees")
    }

    pub fn attachments_dir(&self) -> PathBuf {
        self.agent_dir.join("attachments")
    }

    pub fn global_skills_dir(&self) -> PathBuf {
        self.agent_dir.join("skills")
    }

    pub fn global_prompts_dir(&self) -> PathBuf {
        self.agent_dir.join("prompts")
    }

    pub fn plugins_dir(&self) -> PathBuf {
        self.agent_dir.join("plugins")
    }

    pub fn global_agents_md_path(&self) -> PathBuf {
        self.agent_dir.join("AGENTS.md")
    }

    pub fn global_agents_override_md_path(&self) -> PathBuf {
        self.agent_dir.join("AGENTS.override.md")
    }

    pub fn global_claude_md_path(&self) -> PathBuf {
        self.agent_dir.join("CLAUDE.md")
    }

    pub fn codex_home_dir(&self) -> PathBuf {
        if let Ok(custom) = std::env::var("CODEX_HOME") {
            let trimmed = custom.trim();
            if !trimmed.is_empty() {
                return expand_tilde(trimmed);
            }
        }
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".codex")
    }

    pub fn codex_agents_md_path(&self) -> PathBuf {
        self.codex_home_dir().join("AGENTS.md")
    }

    pub fn codex_agents_override_md_path(&self) -> PathBuf {
        self.codex_home_dir().join("AGENTS.override.md")
    }

    pub fn global_system_md_path(&self) -> PathBuf {
        self.agent_dir.join("SYSTEM.md")
    }

    pub fn global_append_system_md_path(&self) -> PathBuf {
        self.agent_dir.join("APPEND_SYSTEM.md")
    }

    pub fn ui_prefs_path(&self) -> PathBuf {
        self.agent_dir.join("ui-prefs.json")
    }
}

pub fn expand_tilde(raw: &str) -> PathBuf {
    if raw == "~" {
        return dirs::home_dir().unwrap_or_else(|| PathBuf::from(raw));
    }
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(raw)
}

fn migrate_legacy_config(native_dir: &Path, app_dir: &Path) {
    if !native_dir.is_dir() || native_dir == app_dir {
        return;
    }
    let marker = app_dir.join(".migrated-from-pi");
    if marker.exists() {
        return;
    }

    let _ = fs::create_dir_all(app_dir);
    for name in [
        "settings.json",
        "models.json",
        "auth.json",
        "mcp.json",
        "ui-prefs.json",
        "AGENTS.md",
        "CLAUDE.md",
        "SYSTEM.md",
        "APPEND_SYSTEM.md",
    ] {
        let source = native_dir.join(name);
        let target = app_dir.join(name);
        if source.is_file() && !target.exists() {
            let _ = fs::copy(&source, &target);
        }
    }
    for dir in ["skills", "prompts"] {
        copy_dir_if_missing(&native_dir.join(dir), &app_dir.join(dir));
    }
    let _ = fs::write(marker, "migrated from ~/.pi/agent\n");
}

fn copy_dir_if_missing(source: &Path, target: &Path) {
    if !source.is_dir() || target.exists() {
        return;
    }
    if fs::create_dir_all(target).is_err() {
        return;
    }
    let Ok(entries) = fs::read_dir(source) else {
        return;
    };
    for entry in entries.flatten() {
        let source_path = entry.path();
        let target_path = target.join(entry.file_name());
        if source_path.is_dir() {
            copy_dir_if_missing(&source_path, &target_path);
        } else if !target_path.exists() {
            // A plain file whose whole content is a short relative path that
            // resolves to something that exists is a symlink that git checked
            // out as text on Windows (core.symlinks=false). Follow it so the
            // migrated skill keeps its `scripts/` / `data/` directories.
            if let Some(resolved) = resolve_link_as_text(&source_path) {
                if resolved.is_dir() {
                    copy_dir_if_missing(&resolved, &target_path);
                    continue;
                }
                if resolved.is_file() {
                    let _ = fs::copy(&resolved, &target_path);
                    continue;
                }
            }
            let _ = fs::copy(&source_path, &target_path);
        }
    }
}

/// If `path` is a small text file whose entire content is a relative path
/// (how git checks out a symlink when `core.symlinks=false`), returns that
/// path. Does not check whether the target exists.
pub fn link_as_text_target(path: &Path) -> Option<PathBuf> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > 1024 {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains(['\n', '\r']) {
        return None;
    }
    // Only relative link targets are portable; absolute ones are machine specific
    // and almost never what a skill ships.
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() || candidate.components().count() == 0 {
        return None;
    }
    let base = path.parent()?;
    Some(base.join(candidate))
}

/// Like [`link_as_text_target`] but only returns a value when the target exists
/// and is different from the link file itself.
pub fn resolve_link_as_text(path: &Path) -> Option<PathBuf> {
    let resolved = fs::canonicalize(link_as_text_target(path)?).ok()?;
    if resolved == fs::canonicalize(path).ok()? {
        return None;
    }
    Some(resolved)
}

#[cfg(test)]
mod link_as_text_tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pragent-paths-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn detects_text_file_holding_relative_path() {
        let d = tmp_dir("detect");
        std::fs::create_dir_all(d.join("src").join("x")).unwrap();
        std::fs::write(d.join("src").join("x").join("search.py"), "print(1)").unwrap();
        let skill = d.join("skills").join("x");
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(
            skill.join("SKILL.md"),
            "---\nname: x\ndescription: d\n---\n",
        )
        .unwrap();
        // <d>/skills/x/scripts -> <d>/src/x  (two levels up from the skill folder)
        std::fs::write(skill.join("scripts"), "../../src/x").unwrap();

        let target = link_as_text_target(&skill.join("scripts")).unwrap();
        let target_norm = target.to_string_lossy().replace('\\', "/");
        assert!(target_norm.ends_with("/src/x"), "{target:?}");
        let resolved = resolve_link_as_text(&skill.join("scripts")).unwrap();
        assert!(resolved.is_dir());
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn copy_dir_if_missing_follows_link_as_text() {
        let d = tmp_dir("copy");
        std::fs::create_dir_all(d.join("repo").join("src").join("x").join("scripts")).unwrap();
        std::fs::write(
            d.join("repo")
                .join("src")
                .join("x")
                .join("scripts")
                .join("search.py"),
            "print(1)",
        )
        .unwrap();
        std::fs::create_dir_all(d.join("repo").join("src").join("x").join("data")).unwrap();
        std::fs::write(
            d.join("repo")
                .join("src")
                .join("x")
                .join("data")
                .join("db.csv"),
            "a,b",
        )
        .unwrap();
        let skills = d.join("repo").join("skills");
        std::fs::create_dir_all(skills.join("x")).unwrap();
        std::fs::write(
            skills.join("x").join("SKILL.md"),
            "---\nname: x\ndescription: d\n---\n",
        )
        .unwrap();
        // <repo>/skills/x/scripts -> <repo>/src/x/scripts
        std::fs::write(skills.join("x").join("scripts"), "../../src/x/scripts").unwrap();
        std::fs::write(skills.join("x").join("data"), "../../src/x/data").unwrap();

        let migrated = d.join("migrated").join("skills");
        copy_dir_if_missing(&skills, &migrated);

        assert!(
            migrated.join("x").join("scripts").is_dir(),
            "scripts should be a real directory"
        );
        assert!(migrated
            .join("x")
            .join("scripts")
            .join("search.py")
            .is_file());
        assert!(migrated.join("x").join("data").join("db.csv").is_file());
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn ordinary_short_text_file_is_not_treated_as_link() {
        let d = tmp_dir("plain");
        std::fs::create_dir_all(d.join("sub").join("deeper")).unwrap();
        // A normal one-line file that is not a path (contains spaces / no slash).
        std::fs::write(d.join("sub").join("deeper").join("README"), "just a note").unwrap();
        // A one-line relative path that does NOT resolve to anything.
        std::fs::write(
            d.join("sub").join("deeper").join("orphan"),
            "../../nope/zzz",
        )
        .unwrap();

        assert!(resolve_link_as_text(&d.join("sub").join("deeper").join("README")).is_none());
        assert!(resolve_link_as_text(&d.join("sub").join("deeper").join("orphan")).is_none());
        // But the orphan IS detected as a (broken) link target so callers can warn.
        assert!(link_as_text_target(&d.join("sub").join("deeper").join("orphan")).is_some());
        std::fs::remove_dir_all(&d).unwrap();
    }
}
