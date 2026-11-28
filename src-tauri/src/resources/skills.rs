use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::config::paths::PiPaths;
use crate::config::settings::{load_settings, merge_settings};

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillInfo {
    pub name: String,
    pub description: String,
    pub location: String,
    pub source: String, // "global" | "project" | external agent id
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Deserialize)]
struct SkillFrontmatter {
    name: Option<String>,
    description: Option<String>,
}

pub fn effective_disabled_skills(cwd: &Path) -> HashSet<String> {
    effective_disabled_skills_with_paths(&PiPaths::resolve(), cwd)
}

pub fn effective_disabled_skills_with_paths(paths: &PiPaths, cwd: &Path) -> HashSet<String> {
    let global = load_settings(&paths.global_settings_path()).unwrap_or_default();
    let proj_path = paths.project_settings_path(cwd);
    let project = if proj_path.exists() {
        load_settings(&proj_path).ok()
    } else {
        None
    };
    let merged = merge_settings(&global, project.as_ref());
    merged
        .disabled_skills
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

pub fn discover_skills(cwd: &Path) -> Vec<SkillInfo> {
    discover_skills_with_paths(&PiPaths::resolve(), cwd)
}

pub fn discover_skills_with_paths(paths: &PiPaths, cwd: &Path) -> Vec<SkillInfo> {
    let mut list = discover_all_skills_with_paths(paths, cwd);
    list.retain(|s| s.enabled);
    list
}

pub fn discover_all_skills(cwd: &Path) -> Vec<SkillInfo> {
    discover_all_skills_with_paths(&PiPaths::resolve(), cwd)
}

pub fn discover_all_skills_with_paths(paths: &PiPaths, cwd: &Path) -> Vec<SkillInfo> {
    let global_dir = paths.global_skills_dir();
    let project_dir = paths.project_skills_dir(cwd);
    let agents_dir = cwd.join(".agents").join("skills");
    let dirs = [
        (global_dir.as_path(), "global"),
        (project_dir.as_path(), "project"),
        (agents_dir.as_path(), "project"),
    ];
    let disabled = effective_disabled_skills_with_paths(paths, cwd);
    let mut list = discover_skills_from_dirs(&dirs, false);
    for item in &mut list {
        item.enabled = !disabled.contains(&item.name);
    }
    list
}

pub fn discover_skills_from_dirs(
    dirs: &[(&Path, &str)],
    allow_missing_desc: bool,
) -> Vec<SkillInfo> {
    let mut by_name: HashMap<String, SkillInfo> = HashMap::new();

    for &(root, source) in dirs {
        for info in discover_skills_in_dir(root, source, allow_missing_desc) {
            by_name.insert(info.name.clone(), info);
        }
    }

    let mut list: Vec<SkillInfo> = by_name.into_values().collect();
    list.sort_by(|a, b| a.name.cmp(&b.name));
    list
}

pub fn discover_skills_in_dir(
    root: &Path,
    source: &str,
    allow_missing_desc: bool,
) -> Vec<SkillInfo> {
    if !root.is_dir() {
        return Vec::new();
    }
    // Skip dot-directories (`.git`, `.obsidian`, …) while still descending into the root itself,
    // which may be a `.agents/skills` or `.claude/skills` path. Skill folders never start with `.`.
    let mut skill_paths: Vec<std::path::PathBuf> = ignore::WalkBuilder::new(root)
        .hidden(true)
        .max_depth(Some(4))
        .build()
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.is_file() && path.file_name().and_then(|n| n.to_str()) == Some("SKILL.md") {
                Some(path.to_path_buf())
            } else {
                None
            }
        })
        .collect();
    skill_paths.sort();

    skill_paths
        .into_iter()
        .filter_map(|path| parse_skill_file(&path, source, allow_missing_desc))
        .collect()
}

pub fn parse_skill_file(path: &Path, source: &str, allow_missing_desc: bool) -> Option<SkillInfo> {
    let raw = std::fs::read_to_string(path).ok()?;
    // SKILL.md is named after its folder; a standalone `foo.md` is named after its own stem.
    let is_skill_md = path.file_name().and_then(|n| n.to_str()) == Some("SKILL.md");
    let fallback_source = if is_skill_md {
        path.parent().and_then(|p| p.file_name())
    } else {
        path.file_stem()
    };
    let fallback_name = fallback_source
        .and_then(|n| n.to_str())
        .unwrap_or("skill")
        .to_string();

    if let Some((fm_str, body)) = split_frontmatter(&raw) {
        let fm: SkillFrontmatter = serde_yaml::from_str(fm_str).unwrap_or(SkillFrontmatter {
            name: None,
            description: None,
        });
        let raw_desc = fm.description.unwrap_or_default().trim().to_string();
        let description = if raw_desc.is_empty() {
            if !allow_missing_desc {
                return None;
            }
            first_nonempty_line(body).unwrap_or_else(|| fallback_name.clone())
        } else {
            raw_desc
        };
        let name = fm
            .name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_name);

        return Some(SkillInfo {
            name,
            description,
            location: path.to_string_lossy().to_string(),
            source: source.to_string(),
            enabled: true,
        });
    }

    if !allow_missing_desc {
        return None;
    }

    let description = first_nonempty_line(&raw).unwrap_or_else(|| fallback_name.clone());
    Some(SkillInfo {
        name: fallback_name,
        description,
        location: path.to_string_lossy().to_string(),
        source: source.to_string(),
        enabled: true,
    })
}

fn first_nonempty_line(text: &str) -> Option<String> {
    for line in text.lines() {
        let trimmed = line.trim().trim_start_matches('#').trim();
        if !trimmed.is_empty() {
            return Some(trimmed.chars().take(160).collect());
        }
    }
    None
}

pub fn split_frontmatter(raw: &str) -> Option<(&str, &str)> {
    let normalized = raw.strip_prefix('\u{FEFF}').unwrap_or(raw);
    let rest = normalized
        .strip_prefix("---\r\n")
        .or_else(|| normalized.strip_prefix("---\n"))?;

    let mut offset = 0usize;
    for raw_line in rest.split_inclusive('\n') {
        let trimmed = raw_line.trim_end_matches('\n').trim_end_matches('\r');
        if trimmed == "---" {
            let fm = &rest[..offset].trim_end_matches(['\r', '\n']);
            let body = &rest[offset + raw_line.len()..];
            return Some((fm, body));
        }
        offset += raw_line.len();
    }
    if rest.trim_end_matches('\r') == "---" {
        return Some(("", ""));
    }
    None
}

pub fn format_skills_xml(skills: &[SkillInfo]) -> String {
    if skills.is_empty() {
        return String::new();
    }
    let mut out = String::from("<available_skills>\n");
    for s in skills {
        out.push_str(&format!(
            "  <skill>\n    <name>{}</name>\n    <description>{}</description>\n    <location>{}</location>\n  </skill>\n",
            escape_xml(&s.name),
            escape_xml(&s.description),
            escape_xml(&s.location)
        ));
    }
    out.push_str("</available_skills>");
    out
}

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
