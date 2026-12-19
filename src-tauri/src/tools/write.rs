use std::borrow::Cow;
use std::io::Read;
use std::path::Path;

use async_trait::async_trait;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::tools::{
    commit_file, file_diff, run_file_mutation, AgentTool, ToolContext, ToolExecutionOutput,
    MAX_DIFF_BYTES,
};

pub struct WriteTool;

#[async_trait]
impl AgentTool for WriteTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "write".to_string(),
            description: "Create a new file or completely overwrite an existing file (creating parent directories automatically). Preserves UTF-8 BOM and CRLF/LF line endings; refuses binary or non-UTF-8 files. Prefer `edit` when modifying parts of an existing file.".to_string(),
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
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        run_file_mutation(args, ctx, cancel, write_file).await
    }
}

fn write_file(
    args: &serde_json::Value,
    ctx: &ToolContext,
    raw_path: &str,
    resolved: &Path,
    cancel: &CancellationToken,
) -> AppResult<ToolExecutionOutput> {
    let Some(content) = args.get("content").and_then(|v| v.as_str()) else {
        return Ok(ToolExecutionOutput::error(
            "Missing required parameter: content",
        ));
    };
    if content.contains('\0') {
        return Ok(ToolExecutionOutput::error(
            "`content` must be text without NUL bytes.",
        ));
    }
    let meta = match std::fs::metadata(resolved) {
        Ok(meta) if !meta.is_file() => return Ok(super::non_file_error(resolved, &meta)),
        Ok(meta) => Some(meta),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    let len = meta.as_ref().map_or(0, std::fs::Metadata::len);
    let oversized_existing = len > MAX_DIFF_BYTES as u64;
    let mut old_snapshot = None;
    let (disk_content, unchanged) = if oversized_existing {
        let mut file = std::fs::File::open(resolved)?;
        let Some(result) = inspect_large_file(&mut file, len, content, cancel)? else {
            return Ok(ToolExecutionOutput::error(format!(
                "Refusing to overwrite binary / non-UTF-8 file: {raw_path}."
            )));
        };
        result
    } else if meta.is_some() {
        let mut bytes = Vec::with_capacity(len as usize + 1);
        std::fs::File::open(resolved)?
            .take(len + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 != len {
            return Ok(ToolExecutionOutput::error(
                "File changed while reading; read it again before retrying.",
            ));
        }
        let old = match super::editable_text(bytes, resolved) {
            Ok(old) => old,
            Err(msg) => return Ok(ToolExecutionOutput::error(msg)),
        };
        let bom = old.starts_with('\u{feff}');
        let body = if content.starts_with('\u{feff}') {
            old.as_str()
        } else {
            old.strip_prefix('\u{feff}').unwrap_or(&old)
        };
        // 对只差换行格式的重写保留原始字节，包括混合换行的文件。
        let same = body == content
            || (body.ends_with('\n') == content.ends_with('\n')
                && body.lines().eq(content.lines()));
        let disk = if same {
            Cow::Borrowed(content)
        } else {
            let crlf = old.contains('\n').then(|| super::edit::detect_crlf(&old));
            preserve_format(content, bom, crlf)
        };
        old_snapshot = Some(old);
        (disk, same)
    } else {
        (Cow::Borrowed(content), false)
    };
    let diff = if unchanged || oversized_existing {
        None
    } else {
        file_diff(old_snapshot.as_deref().unwrap_or_default(), &disk_content)
    };
    let omitted = !unchanged && diff.is_none();
    let (diff, hunks, added, removed, first_changed) = diff.unwrap_or_default();
    let checkpoint = if unchanged {
        None
    } else {
        commit_file(
            ctx,
            resolved,
            old_snapshot.as_deref(),
            &disk_content,
            cancel,
        )?
    };
    let written = disk_content.len();
    let message = if unchanged {
        format!("No changes needed in {raw_path}; content is identical.")
    } else if omitted {
        format!("Successfully wrote {written} bytes to {raw_path} (large file; diff omitted).")
    } else if len > 0 {
        format!("Successfully wrote {written} bytes to {raw_path} (+{added} -{removed}, overwrote existing file; prefer `edit` for targeted edits).")
    } else {
        format!("Successfully wrote {written} bytes to {raw_path}")
    };
    Ok(ToolExecutionOutput::text_with_details(
        message,
        json!({
            "path": raw_path,
            "diff": diff,
            "hunks": hunks,
            "addedLines": added,
            "removedLines": removed,
            "firstChangedLine": first_changed,
            "overwroteExisting": len > 0,
            "diffOmitted": omitted,
            "fileUnchanged": unchanged,
            "fileRewindId": checkpoint.as_ref().map(|(id, _)| id),
            "recordedPath": checkpoint.as_ref().map(|(_, path)| path),
        }),
    ))
}

// 大文件不保留快照。把块末尾不完整的 UTF-8 字符或 CR 留给下一块一起解析。
fn inspect_large_file<'a>(
    file: &mut std::fs::File,
    len: u64,
    content: &'a str,
    cancel: &CancellationToken,
) -> AppResult<Option<(Cow<'a, str>, bool)>> {
    let mut remaining = len;
    let mut buf = vec![0; 64 * 1024];
    let mut carry = 0;
    let mut bom = false;
    let (mut crlf, mut lines) = (0usize, 0usize);
    let mut pending = Some(content.as_bytes());
    while remaining != 0 {
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        let size = remaining.min((buf.len() - carry) as u64) as usize;
        let end = carry + size;
        file.read_exact(&mut buf[carry..end])?;
        let first = remaining == len;
        remaining -= size as u64;
        let valid = match std::str::from_utf8(&buf[..end]) {
            Ok(_) => end,
            Err(e) if remaining > 0 && e.error_len().is_none() => e.valid_up_to(),
            Err(_) => return Ok(None),
        };
        let consumed = valid - usize::from(remaining > 0 && buf[..valid].ends_with(b"\r"));
        let mut bytes = &buf[..consumed];
        if bytes.contains(&0) {
            return Ok(None);
        }
        if first {
            if let Some(body) = bytes.strip_prefix(crate::text_encoding::UTF8_BOM_BYTES) {
                bom = true;
                if !content.starts_with('\u{feff}') {
                    bytes = body;
                }
            }
        }
        // 校验时顺便比较内容，不再为判断是否免写而重读整份文件。
        for line in bytes.split_inclusive(|&b| b == b'\n') {
            if let Some(body) = line.strip_suffix(b"\n") {
                lines += 1;
                crlf += usize::from(body.ends_with(b"\r"));
                pending = pending
                    .and_then(|p| p.strip_prefix(body.strip_suffix(b"\r").unwrap_or(body)))
                    .and_then(|p| p.strip_prefix(b"\n").or_else(|| p.strip_prefix(b"\r\n")));
            } else {
                pending = pending.and_then(|p| p.strip_prefix(line));
            }
        }
        buf.copy_within(consumed..end, 0);
        carry = end - consumed;
    }
    if file.metadata()?.len() != len {
        return Err(AppError::Tool(
            "File changed while reading; read it again before retrying.".into(),
        ));
    }
    if pending == Some(&[]) {
        return Ok(Some((Cow::Borrowed(content), true)));
    }
    let style = (lines > 0).then_some(crlf * 2 >= lines);
    Ok(Some((preserve_format(content, bom, style), false)))
}

fn preserve_format(content: &str, bom: bool, crlf: Option<bool>) -> Cow<'_, str> {
    let mut out = match crlf {
        Some(true) if content.contains('\n') => {
            Cow::Owned(content.replace("\r\n", "\n").replace('\n', "\r\n"))
        }
        Some(false) if content.contains("\r\n") => Cow::Owned(content.replace("\r\n", "\n")),
        _ => Cow::Borrowed(content),
    };
    if bom && !content.starts_with('\u{feff}') {
        out.to_mut().insert(0, '\u{feff}');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn refuses_invalid_bytes_beyond_first_chunk() {
        let dir = std::env::temp_dir().join(format!("pragent-late-byte-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("large.txt");
        let mut original = vec![b'a'; 2 * 1024 * 1024];
        original.push(0xff);
        std::fs::write(&file, &original).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let out = WriteTool
            .execute(
                json!({"path":"large.txt","content":"new"}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(out.is_error, "{:?}", out.content);
        assert_eq!(std::fs::read(&file).unwrap(), original);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn keeps_lf_and_detects_unchanged_overwrite() {
        let dir = std::env::temp_dir().join(format!("pragent-lf-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("lf.txt");
        std::fs::write(&file, "\u{feff}one\ntwo\n").unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let out = WriteTool
            .execute(
                json!({"path":"lf.txt","content":"one\r\ntwo\r\n"}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(out.details.unwrap()["fileUnchanged"], true);
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "\u{feff}one\ntwo\n"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn preserves_mixed_endings_when_only_line_style_differs() {
        let dir = std::env::temp_dir().join(format!("pragent-mixed-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let path = dir.join("mixed.txt");
        for size in [1, MAX_DIFF_BYTES] {
            let body = format!("one\r\ntwo\n{}", "x".repeat(size));
            let original = format!("\u{feff}{body}");
            std::fs::write(&path, &original).unwrap();
            let out = WriteTool
                .execute(
                    json!({"path":"mixed.txt", "content":body.replace("\r\n", "\n")}),
                    &ctx,
                    CancellationToken::new(),
                )
                .await
                .unwrap();
            assert_eq!(out.details.unwrap()["fileUnchanged"], true);
            assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn validates_utf8_and_crlf_across_chunk_boundaries() {
        let dir = std::env::temp_dir().join(format!("pragent-chunks-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("large.txt");
        // 第一块以中文首字节结尾，第二块带上该字节后刚好在 CR 后截断。
        let mut text = "x".repeat(65535);
        text.push('中');
        text.push_str(&"x".repeat(65532));
        text.push_str("\r\n");
        text.push_str(&"x".repeat(MAX_DIFF_BYTES));
        std::fs::write(&path, &text).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let out = WriteTool
            .execute(
                json!({"path":"large.txt", "content":text}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(out.details.unwrap()["fileUnchanged"], true);
        let out = WriteTool
            .execute(
                json!({"path":"large.txt", "content":"one\ntwo"}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!out.is_error);
        assert_eq!(std::fs::read_to_string(path).unwrap(), "one\r\ntwo");
        std::fs::remove_dir_all(dir).unwrap();
    }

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
