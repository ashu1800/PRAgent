use async_trait::async_trait;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::AppResult;
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::session::file_rewind::{lock_file_mutation, FileRewindRecorder};
use crate::tools::{
    build_structured_diff, format_display_path, resolve_tool_path, resolve_workspace_write_path,
    AgentTool, ToolContext, ToolExecutionOutput,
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
            return Ok(ToolExecutionOutput::error(
                "Missing required parameter: content",
            ));
        };
        if raw_path.is_empty() {
            return Ok(ToolExecutionOutput::error(
                "Missing required parameter: path",
            ));
        }

        let lock_target = resolve_tool_path(&ctx.cwd, raw_path);
        let _mutation = lock_file_mutation(&lock_target).await;
        let resolved = match resolve_workspace_write_path(ctx, raw_path) {
            Ok(p) => p,
            Err(e) => {
                return Ok(ToolExecutionOutput::error(format!("Access denied: {e}")));
            }
        };
        if resolved.exists() && resolved.is_dir() {
            return Ok(ToolExecutionOutput::error(format!(
                "Path is a directory, not a file: {}",
                format_display_path(&resolved)
            )));
        }
        if let Some(parent) = resolved.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        const MAX_DIFF_PREV_BYTES: u64 = 2 * 1024 * 1024;
        const ENCODING_SNIFF_BYTES: usize = 64 * 1024;
        let mut oversized_existing = false;
        let mut large_file_format = None;
        let old_snapshot = if resolved.exists() {
            let meta = tokio::fs::metadata(&resolved).await?;
            if meta.len() > MAX_DIFF_PREV_BYTES {
                oversized_existing = true;
                use tokio::io::AsyncReadExt;
                let mut f = tokio::fs::File::open(&resolved).await?;
                let mut sample = vec![0u8; ENCODING_SNIFF_BYTES];
                let n = f.read(&mut sample).await?;
                sample.truncate(n);
                // Keep a UTF-8 sample clean at the end boundary so a partial code point at 64KB
                // does not look like legacy encoding.
                while !sample.is_empty()
                    && std::str::from_utf8(&sample).is_err()
                    && sample.len() > n.saturating_sub(4)
                {
                    if sample
                        .last()
                        .is_some_and(|b| (*b & 0xC0) == 0x80 || (*b & 0x80) == 0)
                    {
                        sample.pop();
                    } else {
                        sample.pop();
                        break;
                    }
                }
                if let Some(err_hint) = detect_non_utf8_overwrite_hint(&sample, &resolved) {
                    return Ok(ToolExecutionOutput::error(err_hint));
                }
                large_file_format = String::from_utf8(sample).ok();
                None
            } else {
                let raw_bytes = tokio::fs::read(&resolved).await?;
                if let Some(err_hint) = detect_non_utf8_overwrite_hint(&raw_bytes, &resolved) {
                    return Ok(ToolExecutionOutput::error(err_hint));
                }
                String::from_utf8(raw_bytes).ok()
            }
        } else {
            None
        };

        let old_content = old_snapshot.as_deref().unwrap_or_default();
        let format_source = old_snapshot
            .as_deref()
            .or(large_file_format.as_deref())
            .unwrap_or_default();
        let existed_non_empty = oversized_existing || !old_content.is_empty();
        let disk_content = preserve_bom_and_eol(format_source, content);
        let unchanged =
            !oversized_existing && old_snapshot.as_deref() == Some(disk_content.as_str());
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
        let (diff, hunks, added, removed, first_changed) = if oversized_existing {
            (String::new(), Vec::new(), 0, 0, None)
        } else {
            build_structured_diff(&diff_old, &diff_new)
        };

        let message = if oversized_existing {
            format!(
                "Successfully wrote {} bytes to {raw_path} (overwrote >2MB file; diff omitted; prefer `edit` for targeted edits).",
                disk_content.len()
            )
        } else if existed_non_empty {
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
                "diffOmitted": oversized_existing,
                "fileUnchanged": unchanged,
                "fileRewindId": checkpoint.as_ref().map(|(id, _)| id),
                "recordedPath": checkpoint.as_ref().map(|(_, path)| path),
            })),
        })
    }
}

fn detect_non_utf8_overwrite_hint(raw_bytes: &[u8], resolved: &std::path::Path) -> Option<String> {
    if raw_bytes.is_empty() || std::str::from_utf8(raw_bytes).is_ok() {
        return None;
    }
    let display = format_display_path(resolved);
    match crate::text_encoding::decode_text(raw_bytes) {
        Some(decoded) if !decoded.is_utf8() => {
            let encoding = decoded.encoding.to_uppercase();
            Some(format!(
                "Refusing to overwrite non-UTF-8 file (detected {encoding}): {display}. The write tool only writes UTF-8; convert it first, e.g. `iconv -f {encoding} -t UTF-8 \"{display}\" > \"{display}.tmp\" && mv \"{display}.tmp\" \"{display}\"`."
            ))
        }
        None => Some(format!(
            "Refusing to overwrite binary / non-UTF-8 file: {display}. Use `bash` to inspect or modify raw bytes safely."
        )),
        _ => None,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn preserves_bom_and_crlf_when_overwriting_a_large_file() {
        let dir =
            std::env::temp_dir().join(format!("pragent-write-large-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("large.txt");
        let mut original = b"\xEF\xBB\xBF".to_vec();
        original.extend("old\r\n".repeat(500_000).as_bytes());
        assert!(original.len() > 2 * 1024 * 1024);
        std::fs::write(&file, original).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };

        let out = WriteTool
            .execute(
                json!({"path":"large.txt", "content":"new\nnext\n"}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!out.is_error, "{:?}", out.content);
        assert_eq!(
            std::fs::read(&file).unwrap(),
            b"\xEF\xBB\xBFnew\r\nnext\r\n"
        );

        std::fs::remove_dir_all(dir).unwrap();
    }
}
