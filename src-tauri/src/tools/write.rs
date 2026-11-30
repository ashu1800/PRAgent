use async_trait::async_trait;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::AppResult;
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::session::file_rewind::{FileRewindRecorder, FILE_MUTATION_LOCK};
use crate::tools::{
    build_structured_diff, format_display_path, resolve_workspace_write_path, AgentTool,
    ToolContext, ToolExecutionOutput,
};

pub struct WriteTool;

#[async_trait]
impl AgentTool for WriteTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "write".to_string(),
            description: "Create a new file or completely overwrite an existing file (creating parent directories automatically). When overwriting an existing text file, preserves its UTF-8 BOM and CRLF/LF line endings. Prefer `edit` when modifying parts of an existing file.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Path to the file to write (relative to workspace root, or absolute)" },
                    "content": { "type": "string", "description": "Full content to write to the file" }
                },
                "required": ["path", "content"]
            }),
        }
    }

    async fn execute(
        &self,
        args: serde_json::Value,
        ctx: &ToolContext,
        _cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        let raw_path = args
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let Some(content) = args.get("content").and_then(|v| v.as_str()) else {
            return Ok(ToolExecutionOutput {
                content: vec![ToolResultContentPart::Text {
                    text: "Missing required parameter: content".to_string(),
                }],
                is_error: true,
                details: None,
            });
        };
        if raw_path.is_empty() {
            return Ok(ToolExecutionOutput {
                content: vec![ToolResultContentPart::Text {
                    text: "Missing required parameter: path".to_string(),
                }],
                is_error: true,
                details: None,
            });
        }

        let _mutation = FILE_MUTATION_LOCK.lock().await;
        let resolved = match resolve_workspace_write_path(ctx, raw_path) {
            Ok(p) => p,
            Err(e) => {
                return Ok(ToolExecutionOutput {
                    content: vec![ToolResultContentPart::Text {
                        text: format!("Access denied: {e}"),
                    }],
                    is_error: true,
                    details: None,
                });
            }
        };
        if resolved.exists() && resolved.is_dir() {
            return Ok(ToolExecutionOutput {
                content: vec![ToolResultContentPart::Text {
                    text: format!(
                        "Path is a directory, not a file: {}",
                        format_display_path(&resolved)
                    ),
                }],
                is_error: true,
                details: None,
            });
        }
        if let Some(parent) = resolved.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        const MAX_DIFF_PREV_BYTES: u64 = 2 * 1024 * 1024;
        let old_snapshot = if resolved.exists() {
            match tokio::fs::metadata(&resolved).await {
                Ok(m) if m.len() <= MAX_DIFF_PREV_BYTES => {
                    tokio::fs::read_to_string(&resolved).await.ok()
                }
                _ => None,
            }
        } else {
            None
        };

        let old_content = old_snapshot.as_deref().unwrap_or_default();
        let existed_non_empty = !old_content.is_empty();
        let disk_content = preserve_bom_and_eol(old_content, content);
        let unchanged = old_snapshot.as_deref() == Some(disk_content.as_str());
        let pending = ctx.file_rewind.as_ref().and_then(|_| {
            FileRewindRecorder::capture(&ctx.cwd, &resolved, old_snapshot.as_deref(), &disk_content)
        });
        if !unchanged {
            crate::config::write_file_atomic(&resolved, disk_content.as_bytes())?;
        }
        let checkpoint = ctx
            .file_rewind
            .as_ref()
            .zip(pending)
            .and_then(|(recorder, pending)| recorder.finish(&ctx.cwd, pending, &disk_content));

        let diff_old = old_content
            .strip_prefix('\u{FEFF}')
            .unwrap_or(old_content)
            .replace("\r\n", "\n");
        let diff_new = content
            .strip_prefix('\u{FEFF}')
            .unwrap_or(content)
            .replace("\r\n", "\n");
        let (diff, hunks, added, removed, first_changed) =
            build_structured_diff(&diff_old, &diff_new);

        let message = if existed_non_empty {
            format!(
                "Successfully wrote {} bytes to {raw_path} (+{added} -{removed}, overwrote existing file; prefer `edit` for targeted edits).",
                disk_content.len()
            )
        } else {
            format!(
                "Successfully wrote {} bytes to {raw_path}",
                disk_content.len()
            )
        };

        Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text { text: message }],
            is_error: false,
            details: Some(json!({
                "path": raw_path,
                "diff": diff,
                "hunks": hunks,
                "addedLines": added,
                "removedLines": removed,
                "firstChangedLine": first_changed,
                "overwroteExisting": existed_non_empty,
                "fileUnchanged": unchanged,
                "fileRewindId": checkpoint.as_ref().map(|(id, _)| id),
                "recordedPath": checkpoint.as_ref().map(|(_, path)| path),
            })),
        })
    }
}

/// Preserves UTF-8 BOM and CRLF line endings of an existing file when `write`
/// overwrites it from LF-normalized JSON tool arguments.
fn preserve_bom_and_eol(old_content: &str, new_content: &str) -> String {
    if old_content.is_empty() {
        return new_content.to_string();
    }
    let (had_bom, old_body) = match old_content.strip_prefix('\u{FEFF}') {
        Some(rest) => (true, rest),
        None => (false, old_content),
    };
    let use_crlf = crate::tools::edit::detect_crlf(old_body);
    let mut out = String::with_capacity(new_content.len() + 32);
    if had_bom && !new_content.starts_with('\u{FEFF}') {
        out.push('\u{FEFF}');
    }
    if use_crlf {
        let normalized = new_content.replace("\r\n", "\n").replace('\n', "\r\n");
        out.push_str(&normalized);
    } else {
        out.push_str(new_content);
    }
    out
}
