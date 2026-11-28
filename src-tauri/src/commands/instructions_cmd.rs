use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::config::paths::PiPaths;
use crate::config::settings::load_settings;
use crate::config::write_file_atomic;
use crate::error::{AppError, AppResult};
use crate::resources::agents_md::{
    collect_project_directories, discover_agents_md_detailed, AgentsMdDiscoveryResult,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalInstructionSlot {
    pub target: String,   // "pragent" | "codex"
    pub kind: String,     // "base" | "override"
    pub filename: String, // "AGENTS.md" | "AGENTS.override.md"
    pub path: String,
    pub exists: bool,
    pub bytes: usize,
    pub is_active: bool,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstructionsOverview {
    pub pragent_dir: String,
    pub codex_home_dir: String,
    pub codex_global_enabled: bool,
    pub max_bytes: usize,
    pub fallback_filenames: Vec<String>,
    pub global_slots: Vec<GlobalInstructionSlot>,
    pub discovery: AgentsMdDiscoveryResult,
    pub project_directories: Vec<String>,
}

fn resolve_global_slot_path(
    paths: &PiPaths,
    target: &str,
    kind: &str,
) -> AppResult<(PathBuf, &'static str)> {
    match (target, kind) {
        ("pragent", "base") => Ok((paths.global_agents_md_path(), "AGENTS.md")),
        ("pragent", "override") => {
            Ok((paths.global_agents_override_md_path(), "AGENTS.override.md"))
        }
        ("codex", "base") => Ok((paths.codex_agents_md_path(), "AGENTS.md")),
        ("codex", "override") => Ok((paths.codex_agents_override_md_path(), "AGENTS.override.md")),
        _ => Err(AppError::InvalidArg(format!(
            "Invalid global instruction slot: target={target}, kind={kind}"
        ))),
    }
}

fn canonical_key(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

#[tauri::command]
pub async fn instructions_get_overview(cwd: Option<String>) -> AppResult<InstructionsOverview> {
    let paths = PiPaths::resolve();
    let global_settings = load_settings(&paths.global_settings_path()).unwrap_or_default();

    let clean_cwd = cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    let (discovery, project_directories) = match &clean_cwd {
        Some(dir) if dir.is_dir() => (
            discover_agents_md_detailed(dir),
            collect_project_directories(dir)
                .into_iter()
                .map(|p| p.to_string_lossy().to_string())
                .collect(),
        ),
        _ => (discover_agents_md_detailed(&paths.agent_dir), Vec::new()),
    };

    let active_paths: HashSet<PathBuf> = discovery
        .files
        .iter()
        .map(|f| canonical_key(Path::new(&f.path)))
        .collect();

    let mut global_slots = Vec::with_capacity(4);
    for (target, kind) in [
        ("pragent", "base"),
        ("pragent", "override"),
        ("codex", "override"),
        ("codex", "base"),
    ] {
        let (path, filename) = resolve_global_slot_path(&paths, target, kind)?;
        let (exists, content) = if path.is_file() {
            match std::fs::read_to_string(&path) {
                Ok(text) => (true, text),
                Err(_) => (true, String::new()),
            }
        } else {
            (false, String::new())
        };
        let bytes = content.trim_end().len();
        let is_active = active_paths.contains(&canonical_key(&path));
        global_slots.push(GlobalInstructionSlot {
            target: target.to_string(),
            kind: kind.to_string(),
            filename: filename.to_string(),
            path: path.to_string_lossy().to_string(),
            exists,
            bytes,
            is_active,
            content,
        });
    }

    Ok(InstructionsOverview {
        pragent_dir: paths.agent_dir.to_string_lossy().to_string(),
        codex_home_dir: paths.codex_home_dir().to_string_lossy().to_string(),
        codex_global_enabled: global_settings.effective_enable_codex_global_guidance(),
        max_bytes: global_settings.effective_project_doc_max_bytes(),
        fallback_filenames: global_settings.effective_project_doc_fallback_filenames(),
        global_slots,
        discovery,
        project_directories,
    })
}

#[tauri::command]
pub async fn instructions_save_global_file(
    target: String,
    kind: String,
    content: String,
) -> AppResult<String> {
    let paths = PiPaths::resolve();
    let (path, _) = resolve_global_slot_path(&paths, target.trim(), kind.trim())?;
    write_file_atomic(&path, content.as_bytes())?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn instructions_delete_global_file(target: String, kind: String) -> AppResult<()> {
    let paths = PiPaths::resolve();
    let (path, _) = resolve_global_slot_path(&paths, target.trim(), kind.trim())?;
    if path.is_file() {
        std::fs::remove_file(&path)?;
    }
    Ok(())
}
