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

    pub fn global_skills_dir(&self) -> PathBuf {
        self.agent_dir.join("skills")
    }

    pub fn global_prompts_dir(&self) -> PathBuf {
        self.agent_dir.join("prompts")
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
            let _ = fs::copy(&source_path, &target_path);
        }
    }
}
