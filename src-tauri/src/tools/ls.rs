use std::cmp::Ordering;

use async_trait::async_trait;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::AppResult;
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::{
    format_display_path, resolve_workspace_read_path, AgentTool, ToolContext, ToolExecutionOutput,
    MAX_TOOL_BYTES,
};

const DEFAULT_LS_LIMIT: usize = 500;

pub struct LsTool;

#[async_trait]
impl AgentTool for LsTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "ls".to_string(),
            description: "List directory contents sorted alphabetically (directories end with '/'). Includes hidden dotfiles.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Directory to list (defaults to workspace root)" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 5000, "description": "Maximum number of entries to return (default: 500)" }
                }
            }),
        }
    }

    async fn execute(
        &self,
        args: serde_json::Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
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
            .unwrap_or(DEFAULT_LS_LIMIT);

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

        // Symlinks are only followed when they stay inside the workspace; outside of it (full
        // access mode, global skills dir) there is no boundary to enforce, so list them as-is.
        let bound = !ctx.allow_outside_workspace;
        let canon_cwd = std::fs::canonicalize(&ctx.cwd).unwrap_or_else(|_| ctx.cwd.clone());
        let mut entries: Vec<(bool, String)> = Vec::new();
        let mut rd = tokio::fs::read_dir(&target).await?;
        while let Some(entry) = rd.next_entry().await? {
            if cancel.is_cancelled() {
                return Ok(err_output("Directory listing cancelled."));
            }
            let Ok(ft) = entry.file_type().await else {
                continue;
            };
            if ft.is_symlink() && bound {
                let Ok(canon) = std::fs::canonicalize(entry.path()) else {
                    continue;
                };
                if !canon.starts_with(&canon_cwd) {
                    continue;
                }
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let is_dir = if ft.is_symlink() {
                tokio::fs::metadata(entry.path())
                    .await
                    .map(|m| m.is_dir())
                    .unwrap_or(false)
            } else {
                ft.is_dir()
            };
            let display = if is_dir { format!("{name}/") } else { name };
            entries.push((is_dir, display));
        }

        // Case-insensitive alphabetical order (directories suffixed with '/')
        entries.sort_by(|a, b| match a.1.to_lowercase().cmp(&b.1.to_lowercase()) {
            Ordering::Equal => a.1.cmp(&b.1),
            other => other,
        });

        let total = entries.len();
        let limit_reached = total > limit;
        let mut lines = Vec::new();
        let mut bytes = 0usize;
        let mut byte_truncated = false;

        for (_, name) in entries.into_iter().take(limit) {
            if bytes + name.len() + 1 > MAX_TOOL_BYTES {
                byte_truncated = true;
                break;
            }
            bytes += name.len() + 1;
            lines.push(name);
        }

        if lines.is_empty() && total == 0 {
            return Ok(ToolExecutionOutput {
                content: vec![ToolResultContentPart::Text {
                    text: "(empty directory)".to_string(),
                }],
                is_error: false,
                details: Some(json!({
                    "entryCount": 0,
                    "limitReached": false,
                    "truncated": false
                })),
            });
        }

        let mut text = lines.join("\n");
        let mut notices = Vec::new();
        if limit_reached {
            notices.push(format!(
                "[{limit} entries limit reached out of {total} total. Increase 'limit' if needed.]"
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
                "entryCount": total,
                "returned": lines.len(),
                "limitReached": limit_reached,
                "truncated": byte_truncated || limit_reached
            })),
        })
    }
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
