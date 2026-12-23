use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::config::paths::PiPaths;
use crate::config::project_trust::{contained_path, ProjectTrust};
use crate::config::settings::{load_settings, DEFAULT_PROJECT_DOC_MAX_BYTES};
use crate::config::write_file_atomic;
use crate::error::{AppError, AppResult};
use crate::tools::truncate_utf8_prefix;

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentsMdScope {
    CodexGlobal,
    Global,
    Project,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentsMdFile {
    pub path: String,
    pub filename: String,
    pub scope: AgentsMdScope,
    pub is_override: bool,
    pub is_fallback: bool,
    pub bytes: usize,
    pub truncated: bool,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentsMdDiscoveryResult {
    pub files: Vec<AgentsMdFile>,
    pub total_bytes: usize,
    pub max_bytes: usize,
    pub truncated: bool,
    pub skipped_files: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct AgentsMdDiscoveryOptions {
    pub global_dir: PathBuf,
    pub codex_home_dir: Option<PathBuf>,
    pub max_bytes: usize,
    pub fallback_filenames: Vec<String>,
}

impl Default for AgentsMdDiscoveryOptions {
    fn default() -> Self {
        Self::from_paths(&PiPaths::resolve())
    }
}

impl AgentsMdDiscoveryOptions {
    fn from_paths(paths: &PiPaths) -> Self {
        let global_settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
        let codex_home_dir = if global_settings.effective_enable_codex_global_guidance() {
            Some(paths.codex_home_dir())
        } else {
            None
        };
        Self {
            global_dir: paths.agent_dir.clone(),
            codex_home_dir,
            max_bytes: global_settings.effective_project_doc_max_bytes(),
            fallback_filenames: global_settings.effective_project_doc_fallback_filenames(),
        }
    }
}

/// Discovers AGENTS.md (and AGENTS.override.md / fallback) files using Codex-compatible
/// hierarchical precedence: Codex Global -> PRAgent Global -> Git root down to `cwd`.
pub fn discover_agents_md(cwd: &Path) -> Vec<AgentsMdFile> {
    discover_agents_md_detailed(cwd).files
}

/// Discovers AGENTS.md files with full metadata, byte totals, and truncation reporting.
pub fn discover_agents_md_detailed(cwd: &Path) -> AgentsMdDiscoveryResult {
    let paths = PiPaths::resolve();
    let trust = ProjectTrust::inspect(&paths, cwd).ok();
    discover_agents_md_for_trust(&paths, cwd, trust.as_ref())
}

/// Builds the plugin-facing instruction overview for an explicit set of discovery options.
pub fn collect_instructions_overview_with_paths(
    paths: &PiPaths,
    cwd: Option<&Path>,
    max_bytes: usize,
    fallback_filenames: Vec<String>,
    codex_global_enabled: bool,
) -> AppResult<InstructionsOverview> {
    let clean_cwd = cwd.filter(|dir| dir.is_dir());
    let opts = AgentsMdDiscoveryOptions {
        global_dir: paths.agent_dir.clone(),
        codex_home_dir: codex_global_enabled.then(|| paths.codex_home_dir()),
        max_bytes,
        fallback_filenames: normalize_fallback_filenames(&fallback_filenames),
    };
    let trust = clean_cwd.and_then(|dir| ProjectTrust::inspect(paths, dir).ok());
    let (discovery, project_directories) = match clean_cwd {
        Some(dir) => (
            discover_agents_md_with_options(
                dir,
                &opts,
                trust.as_ref().and_then(ProjectTrust::trusted_root),
            ),
            collect_project_directories(dir)
                .into_iter()
                .map(|path| path.to_string_lossy().to_string())
                .collect(),
        ),
        None => (
            discover_agents_md_with_options(&paths.agent_dir, &opts, None),
            Vec::new(),
        ),
    };

    let active_paths: HashSet<PathBuf> = discovery
        .files
        .iter()
        .map(|file| canonical_key(Path::new(&file.path)))
        .collect();

    let mut global_slots = Vec::with_capacity(4);
    for (target, kind) in [
        ("pragent", "base"),
        ("pragent", "override"),
        ("codex", "base"),
        ("codex", "override"),
    ] {
        let (path, filename) = resolve_global_slot_path(paths, target, kind)?;
        let (exists, content) = if path.is_file() {
            match std::fs::read_to_string(&path) {
                Ok(text) => (true, text),
                Err(_) => (true, String::new()),
            }
        } else {
            (false, String::new())
        };
        let bytes = content.trim_end().len();
        global_slots.push(GlobalInstructionSlot {
            target: target.to_string(),
            kind: kind.to_string(),
            filename: filename.to_string(),
            path: path.to_string_lossy().to_string(),
            exists,
            bytes,
            is_active: active_paths.contains(&canonical_key(&path)),
            content,
        });
    }

    Ok(InstructionsOverview {
        pragent_dir: paths.agent_dir.to_string_lossy().to_string(),
        codex_home_dir: paths.codex_home_dir().to_string_lossy().to_string(),
        codex_global_enabled,
        max_bytes: opts.max_bytes,
        fallback_filenames: opts.fallback_filenames,
        global_slots,
        discovery,
        project_directories,
    })
}

pub fn normalize_fallback_filenames(list: &[String]) -> Vec<String> {
    const MAX_FALLBACK_FILES: usize = 32;
    const MAX_FILENAME_CHARS: usize = 120;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in list {
        let trimmed = item.trim();
        if trimmed.is_empty()
            || trimmed == "AGENTS.md"
            || trimmed == "AGENTS.override.md"
            || trimmed == "."
            || trimmed == ".."
            || trimmed.contains(['/', '\\'])
            || trimmed.chars().count() > MAX_FILENAME_CHARS
        {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
            if out.len() >= MAX_FALLBACK_FILES {
                break;
            }
        }
    }
    out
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

fn canonical_key(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

pub fn save_global_instruction_file(
    paths: &PiPaths,
    target: &str,
    kind: &str,
    content: &str,
) -> AppResult<String> {
    let (path, _) = resolve_global_slot_path(paths, target.trim(), kind.trim())?;
    write_file_atomic(&path, content.as_bytes())?;
    Ok(path.to_string_lossy().to_string())
}

pub fn delete_global_instruction_file(paths: &PiPaths, target: &str, kind: &str) -> AppResult<()> {
    let (path, _) = resolve_global_slot_path(paths, target.trim(), kind.trim())?;
    if path.is_file() {
        std::fs::remove_file(&path)?;
    }
    Ok(())
}

pub(crate) fn discover_agents_md_for_trust(
    paths: &PiPaths,
    cwd: &Path,
    trust: Option<&ProjectTrust>,
) -> AgentsMdDiscoveryResult {
    discover_agents_md_with_options(
        cwd,
        &AgentsMdDiscoveryOptions::from_paths(paths),
        trust.and_then(ProjectTrust::trusted_root),
    )
}

fn discover_agents_md_with_options(
    cwd: &Path,
    opts: &AgentsMdDiscoveryOptions,
    project_root: Option<&Path>,
) -> AgentsMdDiscoveryResult {
    if opts.max_bytes == 0 {
        return AgentsMdDiscoveryResult {
            files: Vec::new(),
            total_bytes: 0,
            max_bytes: 0,
            truncated: false,
            skipped_files: Vec::new(),
        };
    }

    let mut raw_candidates: Vec<(PathBuf, String, AgentsMdScope, bool, bool, String)> = Vec::new();
    let mut seen_dirs: HashSet<PathBuf> = HashSet::new();

    // 1. Optional Codex global scope ($CODEX_HOME or ~/.codex): AGENTS.override.md -> AGENTS.md
    if let Some(ref codex_dir) = opts.codex_home_dir {
        let norm_codex = normalize_dir_key(codex_dir);
        if norm_codex != normalize_dir_key(&opts.global_dir) && seen_dirs.insert(norm_codex) {
            if let Some(found) =
                pick_first_non_empty_in_dir(codex_dir, AgentsMdScope::CodexGlobal, &[], None)
            {
                raw_candidates.push(found);
            }
        }
    }

    // 2. PRAgent global scope (~/.pragent): AGENTS.override.md -> AGENTS.md -> fallback_filenames
    let norm_global = normalize_dir_key(&opts.global_dir);
    if seen_dirs.insert(norm_global) {
        if let Some(found) = pick_first_non_empty_in_dir(
            &opts.global_dir,
            AgentsMdScope::Global,
            &opts.fallback_filenames,
            None,
        ) {
            raw_candidates.push(found);
        }
    }

    // 3. Project hierarchy: Git repository root (if any) down to `cwd`.
    // Each directory contributes at most one non-empty file: AGENTS.override.md -> AGENTS.md -> fallback_filenames.
    let project_dirs = project_root
        .and_then(|root| contained_path(root, cwd))
        .zip(project_root)
        .map(|(dir, root)| {
            dir.ancestors()
                .take_while(|parent| parent.starts_with(root))
                .map(Path::to_path_buf)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    for dir in project_dirs {
        let norm_dir = normalize_dir_key(&dir);
        if !seen_dirs.insert(norm_dir) {
            continue;
        }
        if let Some(found) = pick_first_non_empty_in_dir(
            &dir,
            AgentsMdScope::Project,
            &opts.fallback_filenames,
            project_root,
        ) {
            raw_candidates.push(found);
        }
    }

    // Apply shared byte budget (project_doc_max_bytes, default 32 KiB)
    let mut files = Vec::new();
    let mut skipped_files = Vec::new();
    let mut remaining = opts.max_bytes;
    let mut total_bytes = 0usize;
    let mut any_truncated = false;

    for (path, filename, scope, is_override, is_fallback, content) in raw_candidates {
        let path_str = path.to_string_lossy().to_string();
        if remaining == 0 {
            any_truncated = true;
            skipped_files.push(path_str);
            continue;
        }

        let len = content.len();
        if len <= remaining {
            remaining -= len;
            total_bytes += len;
            files.push(AgentsMdFile {
                path: path_str,
                filename,
                scope,
                is_override,
                is_fallback,
                bytes: len,
                truncated: false,
                content,
            });
        } else {
            let sliced = truncate_utf8_prefix(&content, remaining)
                .trim_end()
                .to_string();
            let used = sliced.len();
            remaining = 0;
            any_truncated = true;
            if used > 0 {
                total_bytes += used;
                files.push(AgentsMdFile {
                    path: path_str,
                    filename,
                    scope,
                    is_override,
                    is_fallback,
                    bytes: used,
                    truncated: true,
                    content: sliced,
                });
            } else {
                skipped_files.push(path_str);
            }
        }
    }

    AgentsMdDiscoveryResult {
        files,
        total_bytes,
        max_bytes: opts.max_bytes,
        truncated: any_truncated,
        skipped_files,
    }
}

/// Finds directories from the enclosing Git root down to `cwd` (inclusive).
/// If no `.git` directory/file is found in `cwd` or its ancestors, returns `[cwd]`.
pub fn collect_project_directories(cwd: &Path) -> Vec<PathBuf> {
    let mut chain = Vec::new();
    let mut cur = Some(cwd);
    let mut found_git_root = false;

    while let Some(dir) = cur {
        chain.push(dir.to_path_buf());
        if dir.join(".git").exists() {
            found_git_root = true;
            break;
        }
        cur = dir.parent();
    }

    if !found_git_root {
        return if cwd.as_os_str().is_empty() {
            Vec::new()
        } else {
            vec![cwd.to_path_buf()]
        };
    }

    chain.reverse();
    chain
}

fn pick_first_non_empty_in_dir(
    dir: &Path,
    scope: AgentsMdScope,
    fallback_filenames: &[String],
    project_root: Option<&Path>,
) -> Option<(PathBuf, String, AgentsMdScope, bool, bool, String)> {
    if !dir.is_dir() {
        return None;
    }

    let mut ordered_candidates: Vec<(String, bool, bool)> = vec![
        ("AGENTS.override.md".to_string(), true, false),
        ("AGENTS.md".to_string(), false, false),
    ];

    for fb in fallback_filenames {
        let trimmed = fb.trim();
        if trimmed.is_empty() || trimmed == "AGENTS.override.md" || trimmed == "AGENTS.md" {
            continue;
        }
        if !ordered_candidates
            .iter()
            .any(|(existing, _, _)| existing == trimmed)
        {
            ordered_candidates.push((trimmed.to_string(), false, true));
        }
    }

    for (filename, is_override, is_fallback) in ordered_candidates {
        let candidate_path = dir.join(&filename);
        let candidate_path = if let Some(root) = project_root {
            let Some(path) = contained_path(root, &candidate_path) else {
                continue;
            };
            path
        } else {
            candidate_path
        };
        if !candidate_path.is_file() {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&candidate_path) else {
            continue;
        };
        let normalized = raw.trim_end();
        if normalized.trim().is_empty() {
            // Codex rule: empty files are ignored so fallback/base files can still match
            continue;
        }
        return Some((
            candidate_path,
            filename,
            scope,
            is_override,
            is_fallback,
            normalized.to_string(),
        ));
    }

    None
}

fn normalize_dir_key(dir: &Path) -> PathBuf {
    std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf())
}

/// Checks for global SYSTEM.md and APPEND_SYSTEM.md overrides (~/.pragent/).
/// Security invariant: even trusted project directories must NOT override or replace
/// the base system prompt via SYSTEM.md / APPEND_SYSTEM.md; project-level guidance
/// uses AGENTS.md / AGENTS.override.md inside the delimited # Project Context section.
pub fn load_system_override(_cwd: &Path) -> (Option<String>, Option<String>) {
    load_global_system_override(&PiPaths::resolve())
}

pub(crate) fn load_global_system_override(paths: &PiPaths) -> (Option<String>, Option<String>) {
    let read_global = |p: PathBuf| -> Option<String> {
        if p.is_file() {
            std::fs::read_to_string(&p)
                .ok()
                .filter(|c| !c.trim().is_empty())
        } else {
            None
        }
    };

    let sys_override = read_global(paths.global_system_md_path());
    let append_override = read_global(paths.global_append_system_md_path());

    (sys_override, append_override)
}

pub fn default_max_bytes() -> usize {
    DEFAULT_PROJECT_DOC_MAX_BYTES
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "pragent_agents_md_test_{}_{}",
                std::process::id(),
                n
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn mk_opts(global: &Path, codex: Option<&Path>) -> AgentsMdDiscoveryOptions {
        AgentsMdDiscoveryOptions {
            global_dir: global.to_path_buf(),
            codex_home_dir: codex.map(|p| p.to_path_buf()),
            max_bytes: DEFAULT_PROJECT_DOC_MAX_BYTES,
            fallback_filenames: vec!["CLAUDE.md".to_string()],
        }
    }

    #[test]
    fn override_precedence_and_empty_file_skipping() {
        let tmp = TestDir::new();
        let global = tmp.path().join("global");
        let repo = tmp.path().join("repo");
        let sub = repo.join("packages/app");
        std::fs::create_dir_all(&global).unwrap();
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(&sub).unwrap();

        std::fs::write(global.join("AGENTS.md"), "Global base instructions").unwrap();
        // Empty override in repo root must be ignored, falling back to AGENTS.md
        std::fs::write(repo.join("AGENTS.override.md"), "   \n  ").unwrap();
        std::fs::write(repo.join("AGENTS.md"), "Repo root guidance").unwrap();
        std::fs::write(
            repo.join("CLAUDE.md"),
            "Should not be loaded alongside AGENTS.md",
        )
        .unwrap();
        // Subdirectory has non-empty AGENTS.override.md which wins over sub/AGENTS.md
        std::fs::write(sub.join("AGENTS.md"), "Sub base guidance").unwrap();
        std::fs::write(sub.join("AGENTS.override.md"), "Sub override guidance").unwrap();

        let root = repo.canonicalize().unwrap();
        let res = discover_agents_md_with_options(&sub, &mk_opts(&global, None), Some(&root));
        assert_eq!(res.files.len(), 3);
        assert_eq!(res.files[0].scope, AgentsMdScope::Global);
        assert_eq!(res.files[0].content, "Global base instructions");
        assert_eq!(res.files[1].scope, AgentsMdScope::Project);
        assert_eq!(res.files[1].filename, "AGENTS.md");
        assert_eq!(res.files[1].content, "Repo root guidance");
        assert_eq!(res.files[2].scope, AgentsMdScope::Project);
        assert_eq!(res.files[2].filename, "AGENTS.override.md");
        assert!(res.files[2].is_override);
        assert_eq!(res.files[2].content, "Sub override guidance");
        assert!(!res.truncated);
    }

    #[test]
    fn fallback_filename_normalization_limits_entries_and_length() {
        let mut items = vec![
            "AGENTS.md".to_string(),
            "../escape".to_string(),
            "CLAUDE.md".to_string(),
            "a".repeat(121),
        ];
        for index in 0..40 {
            items.push(format!("FALLBACK_{index}.md"));
        }
        let out = normalize_fallback_filenames(&items);
        assert_eq!(out.len(), 32);
        assert_eq!(out[0], "CLAUDE.md");
        assert!(out
            .iter()
            .all(|name| name != "AGENTS.md" && name.chars().count() <= 120));
    }

    #[test]
    fn codex_global_and_project_doc_budget_truncation() {
        let tmp = TestDir::new();
        let global = tmp.path().join("pragent");
        let codex = tmp.path().join("codex");
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&global).unwrap();
        std::fs::create_dir_all(&codex).unwrap();
        std::fs::create_dir_all(repo.join(".git")).unwrap();

        std::fs::write(codex.join("AGENTS.md"), "Codex global guidance").unwrap();
        std::fs::write(repo.join("AGENTS.md"), "A".repeat(40)).unwrap();

        let mut opts = mk_opts(&global, Some(&codex));
        opts.max_bytes = 30;
        let root = repo.canonicalize().unwrap();
        let res = discover_agents_md_with_options(&repo, &opts, Some(&root));
        assert!(res.truncated);
        assert!(res.total_bytes <= 30);
        assert_eq!(res.files.len(), 2);
        assert_eq!(res.files[0].scope, AgentsMdScope::CodexGlobal);
        assert!(res.files[1].truncated);

        // max_bytes == 0 disables discovery completely
        opts.max_bytes = 0;
        let disabled = discover_agents_md_with_options(&repo, &opts, Some(&root));
        assert!(disabled.files.is_empty());
        assert_eq!(disabled.total_bytes, 0);
    }
}
