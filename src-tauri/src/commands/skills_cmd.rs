use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri_plugin_dialog::DialogExt;

use crate::config::paths::PiPaths;
use crate::config::settings::{load_settings, save_settings, update_global_settings};
use crate::config::write_file_atomic;
use crate::error::{AppError, AppResult};
use crate::resources::skills::{
    discover_all_skills, discover_all_skills_with_paths, discover_skills_in_dir, parse_skill_file,
    split_frontmatter, SkillInfo,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillsOverview {
    pub global_dir: String,
    pub project_dir: Option<String>,
    pub skills: Vec<SkillInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDocument {
    pub name: String,
    pub description: String,
    pub body: String,
    pub location: String,
    pub source: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSkillParams {
    pub name: String,
    pub description: String,
    pub body: String,
    pub scope: String, // "global" | "project"
    pub cwd: Option<String>,
    pub original_location: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSkillCandidate {
    pub name: String,
    pub description: String,
    pub location: String,
    pub source_dir: String,
    pub already_installed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalAgentSkillsGroup {
    pub agent_id: String,
    pub agent_name: String,
    pub searched_paths: Vec<String>,
    pub skills: Vec<ExternalSkillCandidate>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSkillsParams {
    pub sources: Vec<String>,
    pub scope: String, // "global" | "project"
    pub cwd: Option<String>,
    pub overwrite: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSkillsResult {
    pub imported: Vec<String>,
    pub skipped: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct FrontmatterFields {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
}

fn effective_cwd_path_with(paths: &PiPaths, cwd: Option<&str>) -> PathBuf {
    cwd.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| paths.agent_dir.clone())
}

fn effective_cwd_path(cwd: Option<&str>) -> PathBuf {
    effective_cwd_path_with(&PiPaths::resolve(), cwd)
}

fn project_dir_if_configured(paths: &PiPaths, cwd: Option<&str>) -> Option<PathBuf> {
    cwd.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|raw| paths.project_skills_dir(&PathBuf::from(raw)))
}

fn managed_roots(paths: &PiPaths, cwd: Option<&str>) -> Vec<PathBuf> {
    let mut roots = vec![paths.global_skills_dir()];
    if let Some(raw) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let cwd_path = PathBuf::from(raw);
        roots.push(paths.project_skills_dir(&cwd_path));
        roots.push(cwd_path.join(".pragent").join("skills"));
        roots.push(cwd_path.join(".agents").join("skills"));
    }
    roots
}

fn ensure_within_managed_roots(target: &Path, roots: &[PathBuf]) -> AppResult<PathBuf> {
    let canon_target = std::fs::canonicalize(target).map_err(|e| {
        AppError::InvalidArg(format!("Skill path not found ({}): {e}", target.display()))
    })?;
    if canon_target.file_name().and_then(|n| n.to_str()) != Some("SKILL.md")
        || !canon_target.is_file()
    {
        return Err(AppError::InvalidArg(
            "Target must be a SKILL.md file".to_string(),
        ));
    }
    let allowed = roots.iter().any(|root| {
        std::fs::canonicalize(root)
            .map(|canon_root| canon_target.starts_with(&canon_root))
            .unwrap_or(false)
    });
    if !allowed {
        return Err(AppError::InvalidArg(
            "Skill path is outside managed skill directories".to_string(),
        ));
    }
    Ok(canon_target)
}

pub fn sanitize_skill_slug(raw: &str) -> AppResult<String> {
    let mut slug = String::with_capacity(raw.len());
    let mut last_dash = false;
    for ch in raw.trim().chars() {
        let invalid = ch.is_control()
            || ch.is_whitespace()
            || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|');
        if invalid {
            if !last_dash && !slug.is_empty() {
                slug.push('-');
                last_dash = true;
            }
        } else {
            slug.push(ch);
            last_dash = ch == '-';
        }
    }
    let cleaned = slug.trim_matches(|c| c == '-' || c == '.').to_string();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return Err(AppError::InvalidArg(
            "Skill name produces an empty or invalid folder name".to_string(),
        ));
    }
    Ok(cleaned)
}

fn format_skill_markdown(name: &str, description: &str, body: &str) -> AppResult<String> {
    let fm = FrontmatterFields {
        name: Some(name.trim().to_string()),
        description: Some(description.trim().to_string()),
    };
    let yaml = serde_yaml::to_string(&fm)
        .map_err(|e| AppError::InvalidArg(format!("Failed to serialize frontmatter: {e}")))?;
    let yaml_trimmed = yaml.trim_start_matches("---\n").trim_end();
    let body_trimmed = body.trim_start_matches(['\r', '\n']);
    if body_trimmed.is_empty() {
        Ok(format!("---\n{yaml_trimmed}\n---\n"))
    } else {
        Ok(format!("---\n{yaml_trimmed}\n---\n\n{body_trimmed}\n"))
    }
}

fn target_skills_root(paths: &PiPaths, scope: &str, cwd: Option<&str>) -> AppResult<PathBuf> {
    if scope == "project" {
        let raw = cwd
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::InvalidArg("Active workspace required for project scope".to_string())
            })?;
        Ok(paths.project_skills_dir(&PathBuf::from(raw)))
    } else {
        Ok(paths.global_skills_dir())
    }
}

pub fn build_skills_overview(cwd: Option<&str>) -> SkillsOverview {
    build_skills_overview_with_paths(&PiPaths::resolve(), cwd)
}

pub fn build_skills_overview_with_paths(paths: &PiPaths, cwd: Option<&str>) -> SkillsOverview {
    let cwd_path = effective_cwd_path_with(paths, cwd);
    let skills = discover_all_skills_with_paths(paths, &cwd_path);
    SkillsOverview {
        global_dir: paths.global_skills_dir().to_string_lossy().to_string(),
        project_dir: project_dir_if_configured(paths, cwd).map(|p| p.to_string_lossy().to_string()),
        skills,
    }
}

pub fn set_skill_enabled_impl(
    name: &str,
    enabled: bool,
    cwd: Option<&str>,
) -> AppResult<SkillsOverview> {
    set_skill_enabled_with_paths(&PiPaths::resolve(), name, enabled, cwd)
}

pub fn set_skill_enabled_with_paths(
    paths: &PiPaths,
    name: &str,
    enabled: bool,
    cwd: Option<&str>,
) -> AppResult<SkillsOverview> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidArg("Skill name is required".to_string()));
    }
    let global_path = paths.global_settings_path();
    update_global_settings(&global_path, |settings| {
        let mut disabled = settings.disabled_skills.clone();
        if enabled {
            disabled.retain(|n| n != trimmed);
        } else if !disabled.iter().any(|n| n == trimmed) {
            disabled.push(trimmed.to_string());
        }
        serde_json::json!({ "disabledSkills": disabled })
    })?;

    // If re-enabling, also clear from current project's settings.json if overridden there.
    if enabled {
        if let Some(raw_cwd) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
            let cwd_path = Path::new(raw_cwd);
            let trust = crate::config::project_trust::ProjectTrust::inspect(paths, cwd_path).ok();
            if let Some(proj_path) = trust
                .as_ref()
                .and_then(crate::config::project_trust::ProjectTrust::trusted_root)
                .and_then(|root| {
                    crate::config::project_trust::contained_path(
                        root,
                        &paths.project_settings_path(cwd_path),
                    )
                })
            {
                if let Ok(mut proj_settings) = load_settings(&proj_path) {
                    let before = proj_settings.disabled_skills.len();
                    proj_settings.disabled_skills.retain(|n| n != trimmed);
                    if proj_settings.disabled_skills.len() != before {
                        let _ = save_settings(&proj_path, &proj_settings);
                    }
                }
            }
        }
    }

    Ok(build_skills_overview_with_paths(paths, cwd))
}

pub fn save_skill_impl(params: SaveSkillParams) -> AppResult<SkillInfo> {
    save_skill_with_paths(&PiPaths::resolve(), params)
}

pub fn save_skill_with_paths(paths: &PiPaths, params: SaveSkillParams) -> AppResult<SkillInfo> {
    let name = params.name.trim();
    let description = params.description.trim();
    if name.is_empty() {
        return Err(AppError::InvalidArg("Skill name is required".to_string()));
    }
    if description.is_empty() {
        return Err(AppError::InvalidArg(
            "Skill description is required".to_string(),
        ));
    }

    let content = format_skill_markdown(name, description, &params.body)?;

    let target_file = if let Some(orig) = params
        .original_location
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        let roots = managed_roots(paths, params.cwd.as_deref());
        ensure_within_managed_roots(Path::new(orig), &roots)?
    } else {
        let root = target_skills_root(paths, &params.scope, params.cwd.as_deref())?;
        let slug = sanitize_skill_slug(name)?;
        let skill_file = root.join(&slug).join("SKILL.md");
        if skill_file.exists() {
            return Err(AppError::InvalidArg(format!(
                "Skill already exists at {}",
                skill_file.display()
            )));
        }
        skill_file
    };

    if let Some(parent) = target_file.parent() {
        std::fs::create_dir_all(parent)?;
    }
    write_file_atomic(&target_file, content.as_bytes())?;

    let source = if params.scope == "project" {
        "project".to_string()
    } else {
        "global".to_string()
    };
    Ok(
        parse_skill_file(&target_file, &source, false).unwrap_or(SkillInfo {
            name: name.to_string(),
            description: description.to_string(),
            location: target_file.to_string_lossy().to_string(),
            source,
            enabled: true,
            warning: String::new(),
        }),
    )
}

pub fn delete_skill_impl(location: &str, cwd: Option<&str>) -> AppResult<()> {
    delete_skill_with_paths(&PiPaths::resolve(), location, cwd)
}

pub fn delete_skill_with_paths(
    paths: &PiPaths,
    location: &str,
    cwd: Option<&str>,
) -> AppResult<()> {
    let roots = managed_roots(paths, cwd);
    let canon_target = ensure_within_managed_roots(Path::new(location), &roots)?;

    let skill_name = parse_skill_file(&canon_target, "global", true).map(|s| s.name);

    // If SKILL.md sits in its own dedicated subdirectory directly under a skill root (and has
    // no nested sibling SKILL.md), remove the entire skill folder so helper scripts don't orphan.
    let parent_dir = canon_target
        .parent()
        .ok_or_else(|| AppError::InvalidArg("Skill file has no parent directory".to_string()))?;
    let is_root_dir = roots.iter().any(|root| {
        std::fs::canonicalize(root)
            .map(|canon_root| canon_root == parent_dir)
            .unwrap_or(false)
    });

    if !is_root_dir {
        let nested_others = ignore::WalkBuilder::new(parent_dir)
            .hidden(false)
            .max_depth(Some(4))
            .build()
            .flatten()
            .filter(|e| {
                let p = e.path();
                p.is_file()
                    && p.file_name().and_then(|n| n.to_str()) == Some("SKILL.md")
                    && std::fs::canonicalize(p).ok().as_deref() != Some(canon_target.as_path())
            })
            .count();
        if nested_others == 0 {
            std::fs::remove_dir_all(parent_dir)?;
        } else {
            std::fs::remove_file(&canon_target)?;
        }
    } else {
        std::fs::remove_file(&canon_target)?;
    }

    if let Some(name) = skill_name {
        let global_path = paths.global_settings_path();
        let _ = update_global_settings(&global_path, |settings| {
            let mut disabled = settings.disabled_skills.clone();
            let before = disabled.len();
            disabled.retain(|n| n != &name);
            if disabled.len() == before {
                serde_json::json!({})
            } else {
                serde_json::json!({ "disabledSkills": disabled })
            }
        });
    }

    Ok(())
}

fn external_agent_specs(cwd: Option<&str>) -> Vec<(&'static str, &'static str, Vec<PathBuf>)> {
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    let cwd_pb = cwd
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    let mut codex_dirs = Vec::new();
    if let Ok(codex_home) = std::env::var("CODEX_HOME") {
        let trimmed = codex_home.trim();
        if !trimmed.is_empty() {
            codex_dirs.push(PathBuf::from(trimmed).join("skills"));
        }
    }
    codex_dirs.push(home.join(".codex").join("skills"));
    if let Some(ref c) = cwd_pb {
        codex_dirs.push(c.join(".codex").join("skills"));
    }

    let mut claude_dirs = vec![home.join(".claude").join("skills")];
    if let Some(ref c) = cwd_pb {
        claude_dirs.push(c.join(".claude").join("skills"));
    }

    let mut antigravity_dirs = vec![
        home.join(".gemini").join("antigravity").join("skills"),
        home.join(".gemini").join("config").join("skills"),
        home.join(".gemini").join("skills"),
    ];
    if let Some(ref c) = cwd_pb {
        antigravity_dirs.push(c.join(".gemini").join("skills"));
    }

    let mut cursor_dirs = vec![home.join(".cursor").join("skills")];
    if let Some(ref c) = cwd_pb {
        cursor_dirs.push(c.join(".cursor").join("skills"));
    }

    let mut windsurf_dirs = vec![home.join(".codeium").join("windsurf").join("skills")];
    if let Some(ref c) = cwd_pb {
        windsurf_dirs.push(c.join(".windsurf").join("skills"));
    }

    let mut trae_dirs = vec![home.join(".trae").join("skills")];
    if let Some(ref c) = cwd_pb {
        trae_dirs.push(c.join(".trae").join("skills"));
    }

    vec![
        ("claude-code", "Claude Code", claude_dirs),
        ("codex", "Codex", codex_dirs),
        ("antigravity", "Antigravity / Gemini", antigravity_dirs),
        ("cursor", "Cursor", cursor_dirs),
        (
            "pi",
            "Pi Coding Agent",
            vec![home.join(".pi").join("agent").join("skills")],
        ),
        ("windsurf", "Windsurf", windsurf_dirs),
        (
            "opencode",
            "OpenCode",
            vec![
                home.join(".config").join("opencode").join("skills"),
                home.join(".opencode").join("skills"),
            ],
        ),
        ("trae", "Trae", trae_dirs),
        (
            "agents",
            "Shared (.agents)",
            vec![home.join(".agents").join("skills")],
        ),
    ]
}

pub fn scan_external_agents_impl(cwd: Option<&str>) -> Vec<ExternalAgentSkillsGroup> {
    let paths = PiPaths::resolve();
    let own_global_canon = std::fs::canonicalize(paths.global_skills_dir()).ok();
    let installed_names: HashSet<String> = discover_all_skills(&effective_cwd_path(cwd))
        .into_iter()
        .map(|s| s.name)
        .collect();

    let mut groups = Vec::new();
    for (agent_id, agent_name, raw_dirs) in external_agent_specs(cwd) {
        let mut seen_dirs = HashSet::new();
        let mut searched_paths = Vec::new();
        let mut skills = Vec::new();
        let mut seen_skill_locations = HashSet::new();

        for dir in raw_dirs {
            if !seen_dirs.insert(dir.clone()) {
                continue;
            }
            searched_paths.push(dir.to_string_lossy().to_string());
            if !dir.is_dir() {
                continue;
            }
            if let (Some(ref own), Ok(canon_dir)) = (&own_global_canon, std::fs::canonicalize(&dir))
            {
                if &canon_dir == own {
                    continue;
                }
            }
            for info in discover_skills_in_dir(&dir, agent_id, true) {
                if !seen_skill_locations.insert(info.location.clone()) {
                    continue;
                }
                let source_dir = Path::new(&info.location)
                    .parent()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_default();
                let already_installed = installed_names.contains(&info.name);
                skills.push(ExternalSkillCandidate {
                    name: info.name,
                    description: info.description,
                    location: info.location,
                    source_dir,
                    already_installed,
                });
            }
        }
        skills.sort_by(|a, b| a.name.cmp(&b.name));
        groups.push(ExternalAgentSkillsGroup {
            agent_id: agent_id.to_string(),
            agent_name: agent_name.to_string(),
            searched_paths,
            skills,
        });
    }
    groups
}

fn should_skip_copy_entry(name: &str) -> bool {
    matches!(
        name,
        ".git" | "node_modules" | "target" | "__pycache__" | ".DS_Store" | "Thumbs.db"
    )
}

fn copy_dir_filtered(src: &Path, dst: &Path, depth: usize) -> AppResult<()> {
    if depth > 6 {
        return Ok(());
    }
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if should_skip_copy_entry(&name_str) {
            continue;
        }
        let from = entry.path();
        let to = dst.join(&name);
        if file_type.is_dir() {
            copy_dir_filtered(&from, &to, depth + 1)?;
        } else if file_type.is_file() {
            // Git on Windows (core.symlinks=false) checks symlinks out as tiny text
            // files holding the link target. Follow those so a skill's `scripts/`
            // or `data/` directory survives the import instead of arriving as a
            // 30-byte file containing "../../src/foo/scripts".
            if let Some(resolved) = crate::config::paths::resolve_link_as_text(&from) {
                if resolved.is_dir() {
                    copy_dir_filtered(&resolved, &to, depth + 1)?;
                    continue;
                }
                if resolved.is_file() {
                    std::fs::copy(&resolved, &to)?;
                    continue;
                }
            }
            std::fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

fn ensure_valid_skill_md(
    skill_dir: &Path,
    fallback_name: &str,
    fallback_desc: &str,
) -> AppResult<()> {
    let md_path = skill_dir.join("SKILL.md");
    let raw = std::fs::read_to_string(&md_path)?;
    if let Some((fm_str, body)) = split_frontmatter(&raw) {
        let fm: FrontmatterFields = serde_yaml::from_str(fm_str).unwrap_or(FrontmatterFields {
            name: None,
            description: None,
        });
        let has_name = fm.name.as_deref().is_some_and(|s| !s.trim().is_empty());
        let has_desc = fm
            .description
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        if has_name && has_desc {
            return Ok(());
        }
        let fixed_name = fm
            .name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| fallback_name.to_string());
        let fixed_desc = fm
            .description
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| fallback_desc.to_string());
        let formatted = format_skill_markdown(&fixed_name, &fixed_desc, body)?;
        return write_file_atomic(&md_path, formatted.as_bytes());
    }

    let formatted = format_skill_markdown(fallback_name, fallback_desc, &raw)?;
    write_file_atomic(&md_path, formatted.as_bytes())
}

fn import_single_skill_file(
    skill_md_path: &Path,
    target_root: &Path,
    overwrite: bool,
    result: &mut ImportSkillsResult,
) {
    let Some(info) = parse_skill_file(skill_md_path, "import", true) else {
        result.errors.push(format!(
            "Failed to parse skill file: {}",
            skill_md_path.display()
        ));
        return;
    };

    let slug = match sanitize_skill_slug(&info.name) {
        Ok(s) => s,
        Err(e) => {
            result.errors.push(format!("{}: {e}", info.name));
            return;
        }
    };

    let src_dir = match skill_md_path.parent() {
        Some(p) => p,
        None => {
            result.errors.push(format!(
                "Skill file has no parent directory: {}",
                skill_md_path.display()
            ));
            return;
        }
    };

    let dest_dir = target_root.join(&slug);
    if let (Ok(canon_src), Ok(canon_dst)) = (
        std::fs::canonicalize(src_dir),
        std::fs::canonicalize(&dest_dir),
    ) {
        if canon_src == canon_dst {
            result.skipped.push(info.name);
            return;
        }
    }

    if dest_dir.exists() && !overwrite {
        result.skipped.push(info.name);
        return;
    }

    // Build the copy in a staging sibling first so a failed overwrite leaves the old skill intact.
    let staging = target_root.join(format!(".{slug}.importing-{}", uuid::Uuid::new_v4()));
    let is_standalone_md = skill_md_path.file_name().and_then(|n| n.to_str()) != Some("SKILL.md");
    let res = if is_standalone_md {
        std::fs::create_dir_all(&staging)
            .and_then(|_| std::fs::copy(skill_md_path, staging.join("SKILL.md")).map(|_| ()))
            .map_err(AppError::Io)
    } else {
        copy_dir_filtered(src_dir, &staging, 0)
    };
    let res = res
        .and_then(|()| ensure_valid_skill_md(&staging, &info.name, &info.description))
        .and_then(|()| replace_dir(&staging, &dest_dir));
    if res.is_err() {
        let _ = std::fs::remove_dir_all(&staging);
    }

    match res {
        Ok(()) => result.imported.push(info.name),
        Err(e) => result.errors.push(format!("{}: {e}", info.name)),
    }
}

/// Moves `staging` into place at `dest`, restoring the previous `dest` if the final rename fails.
fn replace_dir(staging: &Path, dest: &Path) -> AppResult<()> {
    if !dest.exists() {
        return std::fs::rename(staging, dest).map_err(AppError::Io);
    }
    let backup = dest.with_file_name(format!(
        ".{}.backup-{}",
        dest.file_name().and_then(|n| n.to_str()).unwrap_or("skill"),
        uuid::Uuid::new_v4()
    ));
    std::fs::rename(dest, &backup)?;
    if let Err(e) = std::fs::rename(staging, dest) {
        let _ = std::fs::rename(&backup, dest);
        return Err(AppError::Io(e));
    }
    let _ = std::fs::remove_dir_all(&backup);
    Ok(())
}

pub fn import_skills_impl(params: ImportSkillsParams) -> AppResult<ImportSkillsResult> {
    import_skills_with_paths(&PiPaths::resolve(), params)
}

pub fn import_skills_with_paths(
    paths: &PiPaths,
    params: ImportSkillsParams,
) -> AppResult<ImportSkillsResult> {
    let target_root = target_skills_root(paths, &params.scope, params.cwd.as_deref())?;
    std::fs::create_dir_all(&target_root)?;

    let mut result = ImportSkillsResult {
        imported: Vec::new(),
        skipped: Vec::new(),
        errors: Vec::new(),
    };

    for raw in params.sources {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let src = PathBuf::from(trimmed);
        if src.is_file() {
            import_single_skill_file(&src, &target_root, params.overwrite, &mut result);
        } else if src.is_dir() {
            let direct = src.join("SKILL.md");
            if direct.is_file() {
                import_single_skill_file(&direct, &target_root, params.overwrite, &mut result);
            } else {
                let nested: Vec<PathBuf> = ignore::WalkBuilder::new(&src)
                    .hidden(false)
                    .max_depth(Some(4))
                    .build()
                    .flatten()
                    .filter_map(|e| {
                        let p = e.path();
                        if p.is_file() && p.file_name().and_then(|n| n.to_str()) == Some("SKILL.md")
                        {
                            Some(p.to_path_buf())
                        } else {
                            None
                        }
                    })
                    .collect();
                if nested.is_empty() {
                    result
                        .errors
                        .push(format!("No SKILL.md found in directory: {}", src.display()));
                } else {
                    for skill_file in nested {
                        import_single_skill_file(
                            &skill_file,
                            &target_root,
                            params.overwrite,
                            &mut result,
                        );
                    }
                }
            }
        } else {
            result
                .errors
                .push(format!("Path does not exist: {trimmed}"));
        }
    }

    Ok(result)
}

#[tauri::command]
pub async fn skills_list_all(cwd: Option<String>) -> AppResult<SkillsOverview> {
    Ok(build_skills_overview(cwd.as_deref()))
}

#[tauri::command]
pub async fn skills_set_enabled(
    name: String,
    enabled: bool,
    cwd: Option<String>,
) -> AppResult<SkillsOverview> {
    set_skill_enabled_impl(&name, enabled, cwd.as_deref())
}

#[tauri::command]
pub async fn skills_read_content(
    location: String,
    cwd: Option<String>,
) -> AppResult<SkillDocument> {
    let paths = PiPaths::resolve();
    let target = PathBuf::from(&location);
    let canon = std::fs::canonicalize(&target)
        .map_err(|e| AppError::InvalidArg(format!("Skill file not found ({location}): {e}")))?;
    if !canon.is_file() || canon.file_name().and_then(|n| n.to_str()) != Some("SKILL.md") {
        return Err(AppError::InvalidArg(
            "Target must be a SKILL.md file".to_string(),
        ));
    }

    let managed = managed_roots(&paths, cwd.as_deref());
    let is_managed = managed.iter().any(|r| {
        std::fs::canonicalize(r)
            .map(|cr| canon.starts_with(&cr))
            .unwrap_or(false)
    });
    let is_external = external_agent_specs(cwd.as_deref())
        .into_iter()
        .flat_map(|(_, _, dirs)| dirs)
        .any(|r| {
            std::fs::canonicalize(r)
                .map(|cr| canon.starts_with(&cr))
                .unwrap_or(false)
        });
    if !is_managed && !is_external {
        return Err(AppError::InvalidArg(
            "Skill path is outside authorized skill directories".to_string(),
        ));
    }

    let raw = std::fs::read_to_string(&canon)?;
    let in_global_root = std::fs::canonicalize(paths.global_skills_dir())
        .map(|g| canon.starts_with(&g))
        .unwrap_or(false);
    let source = if !is_managed {
        "external"
    } else if in_global_root {
        "global"
    } else {
        "project"
    };
    let parsed = parse_skill_file(&canon, source, true)
        .ok_or_else(|| AppError::InvalidArg("Invalid SKILL.md".to_string()))?;
    let body = split_frontmatter(&raw)
        .map(|(_, b)| b.trim_start_matches(['\r', '\n']).to_string())
        .unwrap_or(raw);
    let disabled =
        crate::resources::skills::effective_disabled_skills(&effective_cwd_path(cwd.as_deref()));

    Ok(SkillDocument {
        name: parsed.name.clone(),
        description: parsed.description,
        body,
        location: canon.to_string_lossy().to_string(),
        source: parsed.source,
        enabled: !disabled.contains(&parsed.name),
    })
}

#[tauri::command]
pub async fn skills_save(params: SaveSkillParams) -> AppResult<SkillInfo> {
    save_skill_impl(params)
}

#[tauri::command]
pub async fn skills_delete(location: String, cwd: Option<String>) -> AppResult<()> {
    delete_skill_impl(&location, cwd.as_deref())
}

#[tauri::command]
pub async fn skills_scan_external_agents(
    cwd: Option<String>,
) -> AppResult<Vec<ExternalAgentSkillsGroup>> {
    Ok(scan_external_agents_impl(cwd.as_deref()))
}

#[tauri::command]
pub async fn skills_import(params: ImportSkillsParams) -> AppResult<ImportSkillsResult> {
    import_skills_impl(params)
}

#[tauri::command]
pub async fn skills_pick_source(app: tauri::AppHandle, mode: String) -> AppResult<Option<String>> {
    let picked = if mode == "file" {
        app.dialog()
            .file()
            .add_filter("Skill Markdown", &["md"])
            .blocking_pick_file()
    } else {
        app.dialog().file().blocking_pick_folder()
    };
    Ok(picked.map(|fp| fp.to_string()))
}
