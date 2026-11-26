use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::config::paths::PiPaths;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillInfo {
    pub name: String,
    pub description: String,
    pub location: String,
    pub source: String, // "global" | "project"
}

#[derive(Debug, Deserialize)]
struct SkillFrontmatter {
    name: Option<String>,
    description: Option<String>,
}

pub fn discover_skills(cwd: &Path) -> Vec<SkillInfo> {
    let paths = PiPaths::resolve();
    let mut by_name: HashMap<String, SkillInfo> = HashMap::new();

    let dirs = [
        (paths.global_skills_dir(), "global"),
        (paths.project_skills_dir(cwd), "project"),
        (cwd.join(".agents").join("skills"), "project"),
    ];

    for (root, source) in dirs {
        if !root.is_dir() {
            continue;
        }
        let mut skill_paths: Vec<std::path::PathBuf> = ignore::WalkBuilder::new(&root)
            .hidden(false)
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

        for path in skill_paths {
            if let Some(info) = parse_skill_file(&path, source) {
                by_name.insert(info.name.clone(), info);
            }
        }
    }

    let mut list: Vec<SkillInfo> = by_name.into_values().collect();
    list.sort_by(|a, b| a.name.cmp(&b.name));
    list
}

fn parse_skill_file(path: &Path, source: &str) -> Option<SkillInfo> {
    let raw = std::fs::read_to_string(path).ok()?;
    let (fm_str, _) = split_frontmatter(&raw)?;
    let fm: SkillFrontmatter = serde_yaml::from_str(fm_str).ok()?;
    let description = fm.description?.trim().to_string();
    if description.is_empty() {
        return None;
    }
    let fallback_name = path
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .unwrap_or("skill")
        .to_string();
    let name = fm
        .name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_name);

    Some(SkillInfo {
        name,
        description,
        location: path.to_string_lossy().to_string(),
        source: source.to_string(),
    })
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
