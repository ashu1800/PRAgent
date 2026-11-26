use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct PiPaths {
    pub agent_dir: PathBuf,
}

impl PiPaths {
    pub fn resolve() -> Self {
        Self::resolve_with_dir(None)
    }

    pub fn resolve_with_dir(custom_dir: Option<&Path>) -> Self {
        if let Some(dir) = custom_dir {
            return Self {
                agent_dir: dir.to_path_buf(),
            };
        }
        // Native Pi environment variable first, then the legacy PRAgent override.
        for env_key in ["PI_CODING_AGENT_DIR", "PRAGENT_AGENT_DIR"] {
            if let Ok(custom) = std::env::var(env_key) {
                let trimmed = custom.trim();
                if !trimmed.is_empty() {
                    return Self {
                        agent_dir: expand_tilde(trimmed),
                    };
                }
            }
        }
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
        let native = home.join(".pi").join("agent");
        let legacy = home.join(".pragent");
        // Preserve data from older PRAgent builds only when no native Pi dir exists.
        Self {
            agent_dir: if native.exists() || !legacy.exists() {
                native
            } else {
                legacy
            },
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

    pub fn sessions_dir(&self) -> PathBuf {
        self.agent_dir.join("sessions")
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

    pub fn global_claude_md_path(&self) -> PathBuf {
        self.agent_dir.join("CLAUDE.md")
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
