use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::config::paths::PiPaths;
use crate::config::project_trust::{contained_path, ProjectTrust};
use crate::resources::skills::split_frontmatter;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptTemplateInfo {
    pub name: String,
    pub description: Option<String>,
    pub content: String,
    pub location: String,
    pub source: String,
}

#[derive(Debug, Deserialize)]
struct PromptFrontmatter {
    description: Option<String>,
}

pub fn discover_prompt_templates(cwd: &Path) -> Vec<PromptTemplateInfo> {
    let paths = PiPaths::resolve();
    let trust = ProjectTrust::inspect(&paths, cwd).ok();
    discover_prompt_templates_for_trust(&paths, cwd, trust.as_ref())
}

pub(crate) fn discover_prompt_templates_for_trust(
    paths: &PiPaths,
    cwd: &Path,
    trust: Option<&ProjectTrust>,
) -> Vec<PromptTemplateInfo> {
    let mut templates = discover_file_prompt_templates_for_trust(paths, cwd, trust);
    templates.extend(crate::plugins::enabled_prompt_templates(
        &paths.plugins_dir(),
    ));
    templates.sort_by(|a, b| a.name.cmp(&b.name));
    templates
}

pub(super) fn discover_file_prompt_templates_for_trust(
    paths: &PiPaths,
    cwd: &Path,
    trust: Option<&ProjectTrust>,
) -> Vec<PromptTemplateInfo> {
    let mut by_name: HashMap<String, PromptTemplateInfo> = HashMap::new();

    let mut dirs = vec![(paths.global_prompts_dir(), "global", None)];
    if let Some(root) = trust.and_then(ProjectTrust::trusted_root) {
        if let Some(dir) = contained_path(root, &paths.project_prompts_dir(cwd)) {
            dirs.push((dir, "project", Some(root)));
        }
    }

    for (dir, source, root) in dirs {
        if !dir.is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() && path.extension().and_then(|e| e.to_str()) == Some("md") {
                if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                    if stem.starts_with("plugin:") {
                        continue;
                    }
                    // Prompt templates are small by nature; cap the read so a stray huge file in
                    // a prompts dir cannot balloon memory and the system prompt.
                    const MAX_PROMPT_TEMPLATE_BYTES: u64 = 1024 * 1024;
                    let resolved = if let Some(root) = root {
                        let Some(resolved) = contained_path(root, &path) else {
                            continue;
                        };
                        resolved
                    } else {
                        path.clone()
                    };
                    let within_cap = std::fs::metadata(&resolved)
                        .map(|m| m.len() <= MAX_PROMPT_TEMPLATE_BYTES)
                        .unwrap_or(false);
                    if within_cap {
                        if let Ok(raw) = std::fs::read_to_string(&resolved) {
                            let (description, content) = match split_frontmatter(&raw) {
                                Some((fm_str, body)) => {
                                    let fm: Option<PromptFrontmatter> =
                                        serde_yaml::from_str(fm_str).ok();
                                    (fm.and_then(|f| f.description), body.to_string())
                                }
                                None => (None, raw),
                            };
                            by_name.insert(
                                stem.to_string(),
                                PromptTemplateInfo {
                                    name: stem.to_string(),
                                    description,
                                    content,
                                    location: path.to_string_lossy().to_string(),
                                    source: source.to_string(),
                                },
                            );
                        }
                    }
                }
            }
        }
    }

    by_name.into_values().collect()
}

pub fn expand_prompt_template(template: &str, args_str: &str) -> String {
    let args = split_shell_args(args_str);
    let raw_trimmed = args_str.trim();
    let bytes = template.as_bytes();
    let mut out = String::with_capacity(template.len() + raw_trimmed.len());
    let mut i = 0usize;

    // Single-pass scanner prevents substituted argument values from re-expanding later placeholders.
    while i < bytes.len() {
        if bytes[i] == b'$' {
            let rest = &template[i..];
            if rest.starts_with("$ARGUMENTS") {
                out.push_str(raw_trimmed);
                i += "$ARGUMENTS".len();
                continue;
            }
            if rest.starts_with("$@") {
                out.push_str(raw_trimmed);
                i += "$@".len();
                continue;
            }
            if let Some(after_prefix) = rest.strip_prefix("${@:") {
                if let Some(close_rel) = after_prefix.find('}') {
                    let inner = &after_prefix[..close_rel];
                    if let Ok(n) = inner.parse::<usize>() {
                        if (1..=9).contains(&n) {
                            if n - 1 < args.len() {
                                out.push_str(&args[n - 1..].join(" "));
                            }
                            i += "${@:".len() + close_rel + 1;
                            continue;
                        }
                    }
                }
            }
            let digits_len = rest[1..].bytes().take_while(|b| b.is_ascii_digit()).count();
            if digits_len > 0 {
                if let Ok(idx_1based) = rest[1..1 + digits_len].parse::<usize>() {
                    if idx_1based >= 1 {
                        if let Some(val) = args.get(idx_1based - 1) {
                            out.push_str(val);
                        }
                        i += 1 + digits_len;
                        continue;
                    }
                }
            }
        }

        let ch = template[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn split_shell_args(input: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;

    for ch in input.chars() {
        match quote {
            Some(q) if ch == q => quote = None,
            Some(_) => cur.push(ch),
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch.is_whitespace() => {
                if !cur.is_empty() {
                    args.push(std::mem::take(&mut cur));
                }
            }
            None => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        args.push(cur);
    }
    args
}
