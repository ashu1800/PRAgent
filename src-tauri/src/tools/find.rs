use std::path::Path;
use std::time::SystemTime;

use async_trait::async_trait;
use globset::{Glob, GlobSet, GlobSetBuilder};
use ignore::WalkBuilder;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::AppResult;
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::{
    format_display_path, resolve_workspace_read_path, AgentTool, ToolContext, ToolExecutionOutput,
    MAX_TOOL_BYTES,
};

const DEFAULT_FIND_LIMIT: usize = 1000;

pub struct FindTool;

#[async_trait]
impl AgentTool for FindTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "find".to_string(),
            description: "Search for files and directories by glob pattern. Always respects `.gitignore` (directories excluded by `.gitignore` are not traversed; use `bash` if you need ignored artifacts), returns workspace-relative paths (directories end with '/') sorted newest-modified first.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Glob pattern to match files or directories. Patterns without `/` (e.g. '*.ts') match basenames recursively; patterns with `/` (e.g. 'src/**/test*') match workspace- or search-relative paths." },
                    "path": { "type": "string", "description": "Directory to search in (defaults to workspace root)" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 5000, "description": "Maximum number of results to return (default: 1000)" }
                },
                "required": ["pattern"]
            }),
        }
    }

    async fn execute(
        &self,
        args: serde_json::Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        let Some(raw_pattern) = args.get("pattern").and_then(|v| v.as_str()) else {
            return Ok(err_output("Missing required parameter: pattern"));
        };
        let pattern = raw_pattern.trim();
        if pattern.is_empty() {
            return Ok(err_output("Parameter 'pattern' must not be empty."));
        }

        let raw_path = args
            .get("path")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(".");
        let limit = args
            .get("limit")
            .and_then(|v| v.as_u64())
            .map(|n| n.clamp(1, 5000) as usize)
            .unwrap_or(DEFAULT_FIND_LIMIT);

        let globset = match compile_find_glob(pattern) {
            Ok(gs) => gs,
            Err(msg) => return Ok(err_output(&msg)),
        };

        let target = match resolve_workspace_read_path(ctx, raw_path) {
            Ok(p) => p,
            Err(e) => return Ok(err_output(&e.to_string())),
        };
        if !target.is_dir() {
            return Ok(err_output(&format!(
                "Not a directory: {}",
                format_display_path(&target)
            )));
        }

        let cwd = ctx.cwd.clone();
        let cancel_clone = cancel.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            run_find_blocking(&cwd, &target, &globset, limit, &cancel_clone)
        })
        .await
        .map_err(|e| crate::error::AppError::Tool(format!("find worker failed: {e}")))?;

        let (matches, total_matched, limit_reached) = match outcome {
            Ok(v) => v,
            Err(msg) => return Ok(err_output(&msg)),
        };

        if matches.is_empty() {
            return Ok(ToolExecutionOutput {
                content: vec![ToolResultContentPart::Text {
                    text: "No files found matching pattern.".to_string(),
                }],
                is_error: false,
                details: Some(json!({
                    "totalFound": 0,
                    "limitReached": false,
                    "truncated": false
                })),
            });
        }

        let mut lines = Vec::new();
        let mut bytes = 0usize;
        let mut byte_truncated = false;
        for m in &matches {
            if bytes + m.len() + 1 > MAX_TOOL_BYTES {
                byte_truncated = true;
                break;
            }
            bytes += m.len() + 1;
            lines.push(m.clone());
        }

        let mut text = lines.join("\n");
        let mut notices = Vec::new();
        if limit_reached {
            notices.push(format!(
                "[{limit} results limit reached. Narrow 'pattern' or 'path', or increase 'limit'.]"
            ));
        }
        if byte_truncated {
            notices.push(format!(
                "[Output truncated at {} KB limit.]",
                MAX_TOOL_BYTES / 1024
            ));
        }
        if !notices.is_empty() {
            text.push_str("\n\n");
            text.push_str(&notices.join("\n"));
        }

        Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text { text }],
            is_error: false,
            details: Some(json!({
                "totalFound": total_matched,
                "returned": lines.len(),
                "limitReached": limit_reached,
                "truncated": byte_truncated || limit_reached
            })),
        })
    }
}

fn compile_find_glob(pattern: &str) -> Result<GlobSet, String> {
    let mut builder = GlobSetBuilder::new();
    let replaced = pattern.replace('\\', "/");
    let normalized = replaced.trim_start_matches("./");
    let primary = Glob::new(normalized).map_err(|e| format!("Invalid glob pattern: {e}"))?;
    builder.add(primary);
    if !normalized.contains('/') && !normalized.contains("**") {
        let nested = Glob::new(&format!("**/{normalized}"))
            .map_err(|e| format!("Invalid glob pattern: {e}"))?;
        builder.add(nested);
    }
    builder
        .build()
        .map_err(|e| format!("Failed to compile glob: {e}"))
}

fn run_find_blocking(
    cwd: &Path,
    target: &Path,
    globset: &GlobSet,
    limit: usize,
    cancel: &CancellationToken,
) -> Result<(Vec<String>, usize, bool), String> {
    const MAX_FIND_ENTRIES: usize = 200_000;
    let canon_cwd = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let mut hits: Vec<(String, SystemTime)> = Vec::new();
    let mut visited = 0usize;
    for entry in WalkBuilder::new(target)
        .hidden(false)
        .require_git(false)
        .filter_entry(|e| {
            // Only `.git` is force-skipped; build/dependency dirs are governed by .gitignore.
            e.file_name() != ".git"
        })
        .build()
        .flatten()
    {
        if cancel.is_cancelled() {
            return Err("Find cancelled.".to_string());
        }
        visited += 1;
        if visited > MAX_FIND_ENTRIES {
            break;
        }
        let path = entry.path();
        if path == target {
            continue;
        }
        if entry.path_is_symlink() {
            let Ok(canon) = std::fs::canonicalize(path) else {
                continue;
            };
            if !canon.starts_with(&canon_cwd) {
                continue;
            }
        }
        let is_dir = path.is_dir();
        let rel = path
            .strip_prefix(&canon_cwd)
            .or_else(|_| path.strip_prefix(cwd))
            .or_else(|_| path.strip_prefix(target))
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| format_display_path(path))
            .replace('\\', "/");
        let name = entry.file_name().to_string_lossy();
        if globset.is_match(rel.as_str()) || globset.is_match(name.as_ref()) {
            let display = if is_dir { format!("{rel}/") } else { rel };
            let mtime = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            hits.push((display, mtime));
        }
    }

    // Sort newest modified first, breaking ties alphabetically
    hits.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let total = hits.len();
    let limit_reached = total > limit;
    let paths = hits.into_iter().take(limit).map(|(p, _)| p).collect();
    Ok((paths, total, limit_reached))
}

fn err_output(msg: &str) -> ToolExecutionOutput {
    ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text {
            text: msg.to_string(),
        }],
        is_error: true,
        details: None,
    }
}
