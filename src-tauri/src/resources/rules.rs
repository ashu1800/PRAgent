use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::paths::PiPaths;
use crate::config::project_trust::{contained_path, ProjectTrust};
use crate::config::settings::{CustomRulesSettings, SessionRulesState};
use crate::config::write_file_atomic;
use crate::error::{AppError, AppResult};
use crate::resources::agents_md::collect_project_directories;

pub const MAX_RULE_BYTES: usize = 256 * 1024;
const WORKSPACE_RULE_FILENAMES: &[&str] = &[
    "AGENTS.override.md",
    "AGENTS.md",
    "CLAUDE.md",
    "AGENTS.local.md",
    "CLAUDE.local.md",
];

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct RuleMetaFile {
    name: String,
    description: String,
    updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleSetEntry {
    pub id: String,
    pub name: String,
    pub description: String,
    pub content: String,
    pub bytes: usize,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRuleCandidate {
    pub path: String,
    pub rel_path: String,
    pub filename: String,
    pub bytes: usize,
    pub selected: bool,
}

/// Validates a rule-set identifier so filenames stay safe and flat inside `~/.pragent/rules`.
pub fn validate_rule_id(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err(AppError::InvalidArg(
            "Rule ID must be 1..64 characters".to_string(),
        ));
    }
    let mut chars = trimmed.chars();
    let Some(first) = chars.next() else {
        return Err(AppError::InvalidArg("Empty rule ID".to_string()));
    };
    if !first.is_ascii_alphanumeric() {
        return Err(AppError::InvalidArg(
            "Rule ID must start with an ASCII letter or digit".to_string(),
        ));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(AppError::InvalidArg(
            "Rule ID may only contain ASCII letters, digits, '.', '_', or '-'".to_string(),
        ));
    }
    if trimmed.contains("..") {
        return Err(AppError::InvalidArg(
            "Rule ID cannot contain '..'".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Normalizes a workspace path into a deterministic settings map key across runs.
pub fn normalize_workspace_key(cwd: &Path) -> String {
    let canonical = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    canonical
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string()
}

fn rule_md_path(paths: &PiPaths, id: &str) -> PathBuf {
    paths.rules_dir().join(format!("{id}.md"))
}

fn rule_meta_path(paths: &PiPaths, id: &str) -> PathBuf {
    paths.rules_dir().join(format!("{id}.json"))
}

pub fn read_rule_entry(paths: &PiPaths, id: &str) -> AppResult<RuleSetEntry> {
    let valid = validate_rule_id(id)?;
    let md_path = rule_md_path(paths, &valid);
    if !md_path.is_file() {
        return Err(AppError::InvalidArg(format!(
            "Rule set '{valid}' not found"
        )));
    }
    let content = std::fs::read_to_string(&md_path)?;
    let meta: RuleMetaFile = rule_meta_path(paths, &valid)
        .is_file()
        .then(|| std::fs::read_to_string(rule_meta_path(paths, &valid)).ok())
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();

    Ok(RuleSetEntry {
        id: valid.clone(),
        name: if meta.name.trim().is_empty() {
            valid
        } else {
            meta.name
        },
        description: meta.description,
        bytes: content.len(),
        updated_at: meta.updated_at,
        content,
    })
}

pub fn list_rulesets(paths: &PiPaths) -> AppResult<Vec<RuleSetEntry>> {
    let dir = paths.rules_dir();
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir)? {
        let entry = entry?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if !ext.eq_ignore_ascii_case("md") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if validate_rule_id(stem).is_err() {
            continue;
        }
        if let Ok(item) = read_rule_entry(paths, stem) {
            out.push(item);
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

pub fn save_ruleset(
    paths: &PiPaths,
    id: &str,
    name: &str,
    description: &str,
    content: &str,
) -> AppResult<RuleSetEntry> {
    let valid = validate_rule_id(id)?;
    if content.len() > MAX_RULE_BYTES {
        return Err(AppError::InvalidArg(format!(
            "Rule set exceeds maximum size of {} bytes",
            MAX_RULE_BYTES
        )));
    }
    std::fs::create_dir_all(paths.rules_dir())?;
    let meta = RuleMetaFile {
        name: if name.trim().is_empty() {
            valid.clone()
        } else {
            name.trim().chars().take(64).collect()
        },
        description: description.trim().chars().take(240).collect(),
        updated_at: chrono::Utc::now().to_rfc3339(),
    };
    write_file_atomic(&rule_md_path(paths, &valid), content.as_bytes())?;
    let meta_json = serde_json::to_string_pretty(&meta)?;
    write_file_atomic(&rule_meta_path(paths, &valid), meta_json.as_bytes())?;
    read_rule_entry(paths, &valid)
}

pub fn delete_ruleset(paths: &PiPaths, id: &str) -> AppResult<()> {
    let valid = validate_rule_id(id)?;
    let md = rule_md_path(paths, &valid);
    let meta = rule_meta_path(paths, &valid);
    if md.is_file() {
        std::fs::remove_file(&md)?;
    }
    if meta.is_file() {
        std::fs::remove_file(&meta)?;
    }
    Ok(())
}

/// Reads the currently active custom rule set text for a session if enabled and non-empty.
pub fn load_active_ruleset_text(
    paths: &PiPaths,
    rules: &SessionRulesState,
) -> Option<(String, String)> {
    if !rules.enabled {
        return None;
    }
    let id = rules.active_rule_id.as_deref()?.trim();
    let valid = validate_rule_id(id).ok()?;
    let entry = read_rule_entry(paths, &valid).ok()?;
    let trimmed = entry.content.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some((entry.name, trimmed.to_string()))
}

fn rel_path_from_root(root: &Path, target: &Path) -> String {
    let canon_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let canon_target = std::fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    canon_target
        .strip_prefix(&canon_root)
        .unwrap_or(&canon_target)
        .to_string_lossy()
        .replace('\\', "/")
}

/// Discovers candidate local workspace instruction files (`AGENTS.md`, `CLAUDE.md`, etc.)
/// strictly within the trusted project root boundary.
pub fn discover_workspace_rule_candidates(
    cwd: &Path,
    trust: Option<&ProjectTrust>,
    selected_rels: &[String],
) -> Vec<WorkspaceRuleCandidate> {
    let Some(root) = trust.and_then(ProjectTrust::trusted_root) else {
        return Vec::new();
    };
    let selected_set: HashSet<String> = selected_rels
        .iter()
        .map(|s| s.trim().replace('\\', "/"))
        .collect();
    let dirs = collect_project_directories(cwd);
    let mut seen_paths = HashSet::new();
    let mut out = Vec::new();

    for dir in dirs {
        if contained_path(root, &dir).is_none() {
            continue;
        }
        for filename in WORKSPACE_RULE_FILENAMES {
            let candidate = dir.join(filename);
            let Some(safe_path) = contained_path(root, &candidate) else {
                continue;
            };
            if !safe_path.is_file() || !seen_paths.insert(safe_path.clone()) {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&safe_path) else {
                continue;
            };
            if raw.trim().is_empty() {
                continue;
            }
            let rel_path = rel_path_from_root(root, &safe_path);
            let selected = selected_set.contains(&rel_path);
            out.push(WorkspaceRuleCandidate {
                path: safe_path.to_string_lossy().to_string(),
                rel_path,
                filename: (*filename).to_string(),
                bytes: raw.len(),
                selected,
            });
        }
    }
    out
}

/// Loads checked workspace instruction files up to `max_bytes`, returning `(display_path, content)`.
pub fn load_selected_workspace_rules(
    cwd: &Path,
    trust: Option<&ProjectTrust>,
    selected_rels: &[String],
    max_bytes: usize,
) -> (Vec<(String, String)>, bool) {
    if selected_rels.is_empty() || max_bytes == 0 {
        return (Vec::new(), false);
    }
    let candidates = discover_workspace_rule_candidates(cwd, trust, selected_rels);
    let mut remaining = max_bytes;
    let mut loaded = Vec::new();
    let mut truncated = false;
    for item in candidates.into_iter().filter(|c| c.selected) {
        if remaining == 0 {
            truncated = true;
            break;
        }
        let Ok(content) = std::fs::read_to_string(&item.path) else {
            continue;
        };
        let trimmed = content.trim_end();
        if trimmed.trim().is_empty() {
            continue;
        }
        if trimmed.len() <= remaining {
            remaining -= trimmed.len();
            loaded.push((item.path, trimmed.to_string()));
        } else {
            let mut end = remaining;
            while end > 0 && !trimmed.is_char_boundary(end) {
                end -= 1;
            }
            if end > 0 {
                loaded.push((item.path, trimmed[..end].to_string()));
            }
            remaining = 0;
            truncated = true;
        }
    }
    (loaded, truncated)
}

/// Computes a fast fingerprint of the effective hot-toggle rules state so runner prompt cache
/// invalidates immediately whenever toggles, ruleset contents, or workspace selections change.
pub fn active_rules_cache_fingerprint(
    paths: &PiPaths,
    cwd: &Path,
    trust: Option<&ProjectTrust>,
    session_rules: Option<&SessionRulesState>,
    custom_rules: Option<&CustomRulesSettings>,
) -> String {
    let Some(rules) = session_rules.filter(|r| r.enabled) else {
        return "off".to_string();
    };
    let mut hasher = Sha256::new();
    hasher.update(b"on:");
    hasher.update(rules.effective_workspace_policy().as_str().as_bytes());
    hasher.update(if rules.is_capability_protocol_enabled() {
        b":cap=1:"
    } else {
        b":cap=0:"
    });
    if let Some((name, content)) = load_active_ruleset_text(paths, rules) {
        hasher.update(name.as_bytes());
        hasher.update(b":");
        hasher.update(content.as_bytes());
    }
    let key = normalize_workspace_key(cwd);
    if let Some(selected) = custom_rules.and_then(|cfg| cfg.selected_workspace_files.get(&key)) {
        for rel in selected {
            hasher.update(b"|");
            hasher.update(rel.as_bytes());
        }
        let (loaded, _) = load_selected_workspace_rules(cwd, trust, selected, MAX_RULE_BYTES);
        for (p, body) in loaded {
            hasher.update(b"|");
            hasher.update(p.as_bytes());
            hasher.update(b"=");
            hasher.update(body.as_bytes());
        }
    }
    format!("{:x}", hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::settings::WorkspaceRulePolicy;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "pragent_rules_test_{}_{}",
                std::process::id(),
                n
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn validates_rule_ids_and_rejects_traversal() {
        assert_eq!(validate_rule_id("audit-01.v2").unwrap(), "audit-01.v2");
        assert!(validate_rule_id("").is_err());
        assert!(validate_rule_id(".hidden").is_err());
        assert!(validate_rule_id("../escape").is_err());
        assert!(validate_rule_id("a..b").is_err());
        assert!(validate_rule_id("a/b").is_err());
    }

    #[test]
    fn round_trips_ruleset_crud_and_fingerprint() {
        let dir = TestDir::new();
        let paths = PiPaths::resolve_with_dir(Some(&dir.0));
        let saved = save_ruleset(
            &paths,
            "strict-audit",
            "Strict Audit",
            "Verify every diff",
            "# Rule\nAlways run tests.",
        )
        .unwrap();
        assert_eq!(saved.id, "strict-audit");
        assert_eq!(saved.name, "Strict Audit");

        let list = list_rulesets(&paths).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].content, "# Rule\nAlways run tests.");

        let rules = SessionRulesState {
            enabled: true,
            active_rule_id: Some("strict-audit".into()),
            workspace_policy: Some(WorkspaceRulePolicy::Strict),
            capability_protocol: Some(true),
            ..Default::default()
        };
        let cfg = CustomRulesSettings::default();
        let fp1 = active_rules_cache_fingerprint(&paths, &dir.0, None, Some(&rules), Some(&cfg));
        save_ruleset(
            &paths,
            "strict-audit",
            "Strict Audit",
            "Verify every diff",
            "# Rule\nAlways run lint + tests.",
        )
        .unwrap();
        let fp2 = active_rules_cache_fingerprint(&paths, &dir.0, None, Some(&rules), Some(&cfg));
        assert_ne!(fp1, fp2);
        // Disabling rules for the session must fall back to the native prompt fingerprint.
        assert_eq!(
            active_rules_cache_fingerprint(
                &paths,
                &dir.0,
                None,
                Some(&SessionRulesState::default()),
                Some(&cfg)
            ),
            "off"
        );

        delete_ruleset(&paths, "strict-audit").unwrap();
        assert!(list_rulesets(&paths).unwrap().is_empty());
    }
}
