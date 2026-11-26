pub mod bash;
pub mod edit;
pub mod find;
pub mod grep;
pub mod ls;
pub mod read;
pub mod write;

use std::path::{Path, PathBuf};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use similar::{ChangeTag, TextDiff};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::config::paths::expand_tilde;
use crate::error::AppResult;
use crate::llm::{ToolDefinition, ToolResultContentPart};

pub const MAX_TOOL_LINES: usize = 2000;
pub const MAX_TOOL_BYTES: usize = 50 * 1024; // 50 KB

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: String, // "context" | "add" | "del"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_line: Option<usize>,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone)]
pub struct ToolExecutionOutput {
    pub content: Vec<ToolResultContentPart>,
    pub is_error: bool,
    pub details: Option<serde_json::Value>,
}

#[derive(Debug, Clone)]
pub struct ToolContext {
    pub cwd: PathBuf,
    pub supports_image: bool,
    pub shell_path_override: Option<String>,
    pub output_tx: Option<mpsc::UnboundedSender<(String, String)>>, // (stream, chunk)
}

#[async_trait]
pub trait AgentTool: Send + Sync {
    fn definition(&self) -> ToolDefinition;
    async fn execute(
        &self,
        args: serde_json::Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput>;
}

pub const ALL_BUILTIN_TOOL_NAMES: &[&str] =
    &["read", "write", "edit", "bash", "grep", "find", "ls"];

pub fn all_builtin_tools() -> Vec<Box<dyn AgentTool>> {
    vec![
        Box::new(read::ReadTool),
        Box::new(write::WriteTool),
        Box::new(edit::EditTool),
        Box::new(bash::BashTool),
        Box::new(grep::GrepTool),
        Box::new(find::FindTool),
        Box::new(ls::LsTool),
    ]
}

pub fn tools_for_selection(selection: Option<&[String]>) -> Vec<Box<dyn AgentTool>> {
    let all = all_builtin_tools();
    let Some(allowed) = selection else {
        return all;
    };
    let normalized: Vec<String> = allowed
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    all.into_iter()
        .filter(|t| {
            let name = t.definition().name.to_ascii_lowercase();
            normalized.iter().any(|n| n == &name)
        })
        .collect()
}

pub fn tool_definitions_for_selection(
    selection: Option<&[String]>,
    include_goal_tools: bool,
) -> Vec<ToolDefinition> {
    let mut defs: Vec<ToolDefinition> = tools_for_selection(selection)
        .into_iter()
        .map(|t| t.definition())
        .collect();
    let no_tools_requested = selection.is_some_and(|s| s.is_empty());
    if include_goal_tools && !no_tools_requested {
        defs.extend(goal_tool_definitions());
    }
    defs
}

/// Persistent long-running goal tools modeled after DeepSeek Harness `@deepseek-ai/dsh-tool-goal`.
pub fn goal_tool_definitions() -> Vec<ToolDefinition> {
    vec![
        ToolDefinition {
            name: "get_goal".to_string(),
            description: "Inspect the current session's persistent long-running goal state (goalId, revision, objective, phase, roundsUsed, maxGoalRounds), or null if none.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {}
            }),
        },
        ToolDefinition {
            name: "create_goal".to_string(),
            description: "Create a persistent long-running goal for multi-turn autonomous execution in this session (at most one unfinished goal can exist at a time).".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "objective": {
                        "type": "string",
                        "description": "Clear, verifiable statement of the end-to-end objective"
                    },
                    "max_goal_rounds": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 2000,
                        "description": "Optional round cap for automatic continuation (default 256)"
                    }
                },
                "required": ["objective"]
            }),
        },
        ToolDefinition {
            name: "update_goal".to_string(),
            description: "Update the current goal state with compare-and-set revision checks (`edit`, `pause`, `resume`, `complete`, `blocked`). Call `complete` when verified done, or `blocked` when stuck awaiting user/external action.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "goal_id": { "type": "string", "description": "Current goal ID" },
                    "revision": { "type": "integer", "minimum": 1, "description": "Expected current revision from get_goal or system guidance" },
                    "action": {
                        "type": "string",
                        "enum": ["edit", "pause", "resume", "complete", "blocked"],
                        "description": "Transition action to perform"
                    },
                    "objective": { "type": "string", "description": "Updated objective (used with `edit`)" },
                    "max_goal_rounds": { "type": "integer", "minimum": 1, "maximum": 2000, "description": "Updated round limit (used with `edit` or `resume`)" },
                    "blocked_reason": { "type": "string", "description": "Human-readable explanation required when action is `blocked`" },
                    "summary": { "type": "string", "description": "Optional completion summary when action is `complete`" }
                },
                "required": ["goal_id", "revision", "action"]
            }),
        },
    ]
}

/// Interactive tool exposed when DeepSeek Harness-style Plan Mode is active.
pub fn exit_plan_mode_tool_definition() -> ToolDefinition {
    ToolDefinition {
        name: "exit_plan_mode".to_string(),
        description: "Present your finished Markdown implementation plan to the user for review before making code changes or running mutating commands. Only call this once exploration and design are complete.".to_string(),
        parameters: serde_json::json!({
            "type": "object",
            "properties": {
                "title": {
                    "type": "string",
                    "description": "Concise title summarizing the implementation plan"
                },
                "plan": {
                    "type": "string",
                    "description": "Complete, structured Markdown plan covering objective, target files, ordered steps, edge cases, and verification"
                }
            },
            "required": ["plan"]
        }),
    }
}

pub fn resolve_tool_path(cwd: &Path, raw_path: &str) -> PathBuf {
    let trimmed = raw_path.trim();
    let stripped = trimmed.strip_prefix('@').unwrap_or(trimmed);
    let expanded = expand_tilde(stripped);
    if expanded.is_absolute() {
        expanded
    } else {
        cwd.join(expanded)
    }
}

/// Resolves an existing file or directory path strictly within canonical `cwd`.
pub fn resolve_workspace_path_existing(cwd: &Path, raw_path: &str) -> AppResult<PathBuf> {
    let candidate = resolve_tool_path(cwd, raw_path);
    crate::workspace::ensure_within_workspace(cwd, &candidate)
}

/// Resolves a read target: permits files inside canonical `cwd`, plus read-only access
/// to global Pi skill directories (`~/.pragent/skills`) referenced by `<available_skills>`.
pub fn resolve_workspace_read_path(cwd: &Path, raw_path: &str) -> AppResult<PathBuf> {
    let candidate = resolve_tool_path(cwd, raw_path);
    match crate::workspace::ensure_within_workspace(cwd, &candidate) {
        Ok(canon) => Ok(canon),
        Err(orig_err) => {
            if candidate.exists() {
                let global_skills = crate::config::paths::PiPaths::resolve().global_skills_dir();
                if let (Ok(canon_skills), Ok(canon_target)) = (
                    std::fs::canonicalize(&global_skills),
                    std::fs::canonicalize(&candidate),
                ) {
                    if canon_target.starts_with(&canon_skills) {
                        return Ok(canon_target);
                    }
                }
            }
            Err(orig_err)
        }
    }
}

/// Resolves a write/edit target path strictly within canonical `cwd` (even if not created yet).
pub fn resolve_workspace_write_path(cwd: &Path, raw_path: &str) -> AppResult<PathBuf> {
    let candidate = resolve_tool_path(cwd, raw_path);
    crate::workspace::ensure_write_path_within_workspace(cwd, &candidate)
}

pub fn build_structured_diff(
    old_text: &str,
    new_text: &str,
) -> (String, Vec<DiffHunk>, usize, usize, Option<usize>) {
    let diff = TextDiff::from_lines(old_text, new_text);
    let unified = diff
        .unified_diff()
        .context_radius(3)
        .header("a", "b")
        .to_string();

    let mut hunks = Vec::new();
    let mut added_lines = 0usize;
    let mut removed_lines = 0usize;
    let mut first_changed_line: Option<usize> = None;

    for group in diff.grouped_ops(3) {
        let mut lines = Vec::new();
        let mut old_start = usize::MAX;
        let mut new_start = usize::MAX;
        let mut old_count = 0usize;
        let mut new_count = 0usize;

        for op in group {
            for change in diff.iter_changes(&op) {
                let o_idx = change.old_index().map(|i| i + 1);
                let n_idx = change.new_index().map(|i| i + 1);
                if let Some(oi) = o_idx {
                    old_start = old_start.min(oi);
                }
                if let Some(ni) = n_idx {
                    new_start = new_start.min(ni);
                }
                let kind = match change.tag() {
                    ChangeTag::Equal => {
                        old_count += 1;
                        new_count += 1;
                        "context"
                    }
                    ChangeTag::Insert => {
                        new_count += 1;
                        added_lines += 1;
                        if first_changed_line.is_none() {
                            first_changed_line = n_idx;
                        }
                        "add"
                    }
                    ChangeTag::Delete => {
                        old_count += 1;
                        removed_lines += 1;
                        if first_changed_line.is_none() {
                            first_changed_line = o_idx;
                        }
                        "del"
                    }
                };
                let text = change
                    .to_string_lossy()
                    .trim_end_matches(['\r', '\n'])
                    .to_string();
                lines.push(DiffLine {
                    kind: kind.to_string(),
                    old_line: o_idx,
                    new_line: n_idx,
                    content: text,
                });
            }
        }

        hunks.push(DiffHunk {
            old_start: if old_start == usize::MAX {
                1
            } else {
                old_start
            },
            old_lines: old_count,
            new_start: if new_start == usize::MAX {
                1
            } else {
                new_start
            },
            new_lines: new_count,
            lines,
        });
    }

    (
        unified,
        hunks,
        added_lines,
        removed_lines,
        first_changed_line,
    )
}

pub fn truncate_utf8_prefix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

pub fn truncate_utf8_suffix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut start = s.len() - max_bytes;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    &s[start..]
}
