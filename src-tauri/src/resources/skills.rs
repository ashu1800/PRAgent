use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::config::paths::PiPaths;
use crate::config::project_trust::{contained_path, ProjectTrust};
use crate::config::settings::{load_project_settings_for_trust, load_settings, merge_settings};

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
    /// Non-empty when the skill folder contains a broken "symlink checked out as
    /// text" entry (git on Windows without symlink privileges). The skill's
    /// SKILL.md still loads, but its scripts/data are missing.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub warning: String,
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
    let trust = ProjectTrust::inspect(paths, cwd).ok();
    disabled_skills_for_trust(paths, cwd, trust.as_ref())
}

fn disabled_skills_for_trust(
    paths: &PiPaths,
    cwd: &Path,
    trust: Option<&ProjectTrust>,
) -> HashSet<String> {
    let global = load_settings(&paths.global_settings_path()).unwrap_or_default();
    let project = load_project_settings_for_trust(paths, cwd, trust)
        .ok()
        .flatten();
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
    let trust = ProjectTrust::inspect(paths, cwd).ok();
    discover_skills_for_trust(paths, cwd, trust.as_ref())
}

pub(crate) fn discover_skills_for_trust(
    paths: &PiPaths,
    cwd: &Path,
    trust: Option<&ProjectTrust>,
) -> Vec<SkillInfo> {
    let mut list = discover_all_skills_for_trust(paths, cwd, trust);
    list.retain(|s| s.enabled);
    list
}

pub fn discover_all_skills(cwd: &Path) -> Vec<SkillInfo> {
    discover_all_skills_with_paths(&PiPaths::resolve(), cwd)
}

pub fn discover_all_skills_with_paths(paths: &PiPaths, cwd: &Path) -> Vec<SkillInfo> {
    let trust = ProjectTrust::inspect(paths, cwd).ok();
    discover_all_skills_for_trust(paths, cwd, trust.as_ref())
}

fn discover_all_skills_for_trust(
    paths: &PiPaths,
    cwd: &Path,
    trust: Option<&ProjectTrust>,
) -> Vec<SkillInfo> {
    let mut by_name: HashMap<_, _> =
        discover_skills_in_dir(&paths.global_skills_dir(), "global", false)
            .into_iter()
            .map(|item| (item.name.clone(), item))
            .collect();
    if let Some(root) = trust.and_then(ProjectTrust::trusted_root) {
        for candidate in [
            paths.project_skills_dir(cwd),
            cwd.join(".agents").join("skills"),
        ] {
            if let Some(dir) = contained_path(root, &candidate) {
                for item in discover_skills_in_dir_with_root(&dir, "project", false, Some(root)) {
                    by_name.insert(item.name.clone(), item);
                }
            }
        }
    }
    let disabled = disabled_skills_for_trust(paths, cwd, trust);
    let mut list: Vec<_> = by_name.into_values().collect();
    for item in &mut list {
        item.enabled = !disabled.contains(&item.name);
    }
    list.sort_by(|left, right| left.name.cmp(&right.name));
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
    discover_skills_in_dir_with_root(root, source, allow_missing_desc, None)
}

fn discover_skills_in_dir_with_root(
    root: &Path,
    source: &str,
    allow_missing_desc: bool,
    project_root: Option<&Path>,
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
        .filter_map(|path| {
            let resolved = match project_root {
                Some(root) => contained_path(root, &path)?,
                None => path,
            };
            let mut skill = parse_skill_file(&resolved, source, allow_missing_desc)?;
            // read 回执使用规范化路径；全局目录可能经由符号链接访问。
            let location = if project_root.is_some() {
                resolved
            } else {
                resolved.canonicalize().unwrap_or(resolved)
            };
            skill.location = crate::workspace::format_display_path(&location);
            Some(skill)
        })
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
            warning: broken_link_warning(path),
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
        warning: broken_link_warning(path),
    })
}

/// Scans a skill folder for entries that look like a symlink git checked out as
/// text but whose target no longer exists (the skill was copied without the
/// sibling directory the link pointed at). Returns a human-readable warning, or
/// an empty string when everything resolves.
pub fn broken_link_warning(skill_md: &Path) -> String {
    let Some(dir) = skill_md.parent() else {
        return String::new();
    };
    let mut broken: Vec<String> = Vec::new();
    let walker = ignore::WalkBuilder::new(dir)
        .hidden(false)
        .max_depth(Some(3))
        .build();
    for entry in walker.flatten() {
        let p = entry.path();
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        if let Some(target) = crate::config::paths::link_as_text_target(p) {
            broken.push(format!(
                "{} -> {}",
                p.strip_prefix(dir)
                    .unwrap_or(p)
                    .to_string_lossy()
                    .replace('\\', "/"),
                target.display()
            ));
        }
    }
    if broken.is_empty() {
        return String::new();
    }
    format!(
        "Skill folder has broken symlink(s) checked out as text (scripts/data may be missing): {}",
        broken.join("; ")
    )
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

// Use the same token estimate as session accounting. Only the model-facing
// directory is bounded; discovery, the picker and /skill:name stay exhaustive.
const CATALOG_TOKENS: usize = 2_048;

pub fn format_skills_xml(skills: &[SkillInfo]) -> String {
    catalog_for_task(skills, "")
}

pub(crate) fn catalog_for_task(skills: &[SkillInfo], task: &str) -> String {
    use crate::session::manager::estimate_text_equiv_chars as cost;
    const OPEN: &str = "<available_skills>\n";
    const CLOSE: &str = "</available_skills>";
    let mut entries: Vec<_> = skills.iter().filter(|s| s.enabled).collect();
    if entries.is_empty() {
        return String::new();
    }
    let budget = CATALOG_TOKENS * 4 - cost(OPEN) - cost(CLOSE);
    let mut out = String::from(OPEN);
    let mut remaining = budget;
    let mut fits = true;
    for skill in &entries {
        let row = skill_xml(skill, false);
        let Some(rest) = remaining.checked_sub(cost(&row)) else {
            fits = false;
            break;
        };
        out.push_str(&row);
        remaining = rest;
    }
    if fits {
        out.push_str(CLOSE);
        return out;
    }

    // Rank only on overflow, using the initial task, not tool responses or summaries.
    // Stable ties keep the discovery order independent of filesystem enumeration.
    let query: String = task.chars().take(4096).collect::<String>().to_lowercase();
    let terms: Vec<_> = query
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| word.len() >= 3)
        .take(32)
        .collect();
    entries.sort_by_cached_key(|s| {
        let name = s.name.to_lowercase();
        let desc = s.description.to_lowercase();
        let explicit = query.contains(&format!("use the skill \"{name}\""))
            || query.contains(&format!("/skill:{name}"));
        let hits = terms
            .iter()
            .filter(|&&word| desc.contains(word) || name.contains(word))
            .count();
        std::cmp::Reverse((explicit, query.contains(&name), hits))
    });
    out.truncate(OPEN.len());
    let notice = |n: usize| {
        format!("  <!-- {n} skills omitted for space; users can still select them with /skill:name. -->\n")
    };
    remaining = budget - cost(&notice(entries.len()));
    let mut omitted = 0;
    for skill in entries {
        let row = skill_xml(skill, true);
        if let Some(rest) = remaining.checked_sub(cost(&row)) {
            out.push_str(&row);
            remaining = rest;
        } else {
            omitted += 1;
        }
    }
    if omitted != 0 {
        out.push_str(&notice(omitted));
    }
    out.push_str(CLOSE);
    out
}

fn skill_xml(skill: &SkillInfo, compact: bool) -> String {
    let field = |value: &str| {
        if compact {
            if let Some((end, _)) = value.char_indices().nth(120) {
                return format!("{}…", escape_xml(&value[..end]));
            }
        }
        escape_xml(value)
    };
    let warning = if skill.warning.is_empty() {
        String::new()
    } else {
        format!("\n    <warning>{}</warning>", field(&skill.warning))
    };
    format!(
        "  <skill>\n    <name>{}</name>\n    <description>{}</description>\n    <location>{}</location>{warning}\n  </skill>\n",
        escape_xml(&skill.name), field(&skill.description), escape_xml(&skill.location),
    )
}

pub(crate) fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[cfg(test)]
mod warning_tests {
    use super::*;

    #[test]
    fn skill_catalog_bounds_escaped_xml_and_prioritizes_current_task_only_on_overflow() {
        let mut skills: Vec<_> = (0..120)
            .map(|n| SkillInfo {
                name: format!("case-{n:03}"),
                description: "中文<&>".repeat(80),
                location: format!("/skills/{n}/SKILL.md"),
                source: "global".into(),
                enabled: true,
                warning: String::new(),
            })
            .collect();
        skills[119].warning = "broken & missing".into();
        skills[118].description = "Inspect telemetry".into();
        skills[117].enabled = false;
        let xml = catalog_for_task(&skills, "Use the skill \"case-119\" for telemetry");
        assert!(
            crate::session::manager::estimate_text_equiv_chars(&xml).div_ceil(4) <= CATALOG_TOKENS
        );
        assert!(xml.contains("<location>/skills/119/SKILL.md</location>"));
        assert!(xml.contains("<warning>broken &amp; missing</warning>"));
        assert!(xml.contains("<name>case-118</name>") && !xml.contains("<name>case-117</name>"));
        assert!(xml.contains("skills omitted") && xml.ends_with("</available_skills>"));
        assert_eq!(
            xml.matches("<skill>").count(),
            xml.matches("</skill>").count()
        );
        assert!(xml.contains("&lt;&amp;&gt;"));
        assert_eq!(
            xml,
            catalog_for_task(&skills, "Use the skill \"case-119\" for telemetry")
        );
        assert_eq!(
            format_skills_xml(&skills[..2]),
            catalog_for_task(&skills[..2], "case-001")
        );
    }

    #[test]
    fn skill_with_broken_link_as_text_gets_warning() {
        let d = std::env::temp_dir().join(format!("pragent-skills-{}", uuid::Uuid::new_v4()));
        let skill = d.join("skills").join("ui");
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(
            skill.join("SKILL.md"),
            "---\nname: ui\ndescription: UI skill\n---\nbody\n",
        )
        .unwrap();
        std::fs::write(skill.join("scripts"), "../../src/ui/scripts").unwrap();

        let infos = discover_skills_in_dir(&skill.join(".."), "global", false);
        assert_eq!(infos.len(), 1);
        assert_eq!(
            infos[0].location,
            crate::workspace::format_display_path(&skill.join("SKILL.md").canonicalize().unwrap())
        );
        assert!(
            infos[0].warning.contains("broken symlink"),
            "{warning}",
            warning = infos[0].warning
        );
        assert!(
            infos[0].warning.contains("scripts"),
            "{warning}",
            warning = infos[0].warning
        );

        let xml = format_skills_xml(&infos);
        assert!(xml.contains("<warning>"), "{xml}");
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn healthy_skill_has_no_warning_element() {
        let d = std::env::temp_dir().join(format!("pragent-skills-{}", uuid::Uuid::new_v4()));
        let skill = d.join("skills").join("ok");
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(
            skill.join("SKILL.md"),
            "---\nname: ok\ndescription: fine\n---\nbody\n",
        )
        .unwrap();
        let infos = discover_skills_in_dir(&d.join("skills"), "global", false);
        assert!(infos[0].warning.is_empty());
        assert!(!format_skills_xml(&infos).contains("<warning>"));
        std::fs::remove_dir_all(&d).unwrap();
    }
}
