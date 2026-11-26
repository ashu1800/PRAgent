use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::config::paths::PiPaths;

#[derive(Debug, Clone)]
pub struct AgentsMdFile {
    pub path: String,
    pub content: String,
}

pub fn discover_agents_md(cwd: &Path) -> Vec<AgentsMdFile> {
    let paths = PiPaths::resolve();
    let mut results = Vec::new();
    let mut seen = HashSet::new();

    // 1. Global agent dir AGENTS.md or CLAUDE.md
    for candidate in [paths.global_agents_md_path(), paths.global_claude_md_path()] {
        if candidate.is_file() {
            if let Ok(content) = std::fs::read_to_string(&candidate) {
                let canonical = candidate.to_string_lossy().to_string();
                if seen.insert(canonical.clone()) {
                    results.push(AgentsMdFile {
                        path: canonical,
                        content,
                    });
                }
            }
            break;
        }
    }

    // 2. Ancestors from enclosing git repo root (or cwd alone if no repo root) down to cwd
    let mut ancestors: Vec<PathBuf> = Vec::new();
    for p in cwd.ancestors() {
        ancestors.push(p.to_path_buf());
        if p.join(".git").exists() {
            break;
        }
    }
    // If no `.git` boundary was found anywhere above cwd, do not walk into untrusted parents.
    if !ancestors.iter().any(|p| p.join(".git").exists()) {
        ancestors.truncate(1);
    }
    ancestors.reverse();
    for dir in ancestors {
        for name in ["AGENTS.md", "CLAUDE.md"] {
            let candidate = dir.join(name);
            if candidate.is_file() {
                if let Ok(content) = std::fs::read_to_string(&candidate) {
                    let canonical = candidate.to_string_lossy().to_string();
                    if seen.insert(canonical.clone()) {
                        results.push(AgentsMdFile {
                            path: canonical,
                            content,
                        });
                    }
                }
                break;
            }
        }
    }

    results
}

/// Security invariant: load system prompt overrides from trusted global agent directory only.
/// Untrusted repository `.pragent/SYSTEM.md` files must not silently replace core safety/tool instructions.
pub fn load_system_override(_cwd: &Path) -> (Option<String>, Option<String>) {
    let paths = PiPaths::resolve();
    let global_sys = paths.global_system_md_path();
    let sys_override = if global_sys.is_file() {
        std::fs::read_to_string(global_sys).ok()
    } else {
        None
    };

    let global_append = paths.global_append_system_md_path();
    let append_override = if global_append.is_file() {
        std::fs::read_to_string(global_append).ok()
    } else {
        None
    };

    (sys_override, append_override)
}
