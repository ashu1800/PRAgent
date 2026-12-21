use std::fmt::Write as _;
use std::io::{Cursor, Read};

use async_trait::async_trait;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ExtendedColorType, GenericImageView, ImageEncoder, ImageFormat};
use serde_json::json;
use tokio_util::sync::CancellationToken;

pub const MAX_IMAGE_EDGE: u32 = 2000;
pub const MAX_IMAGE_BYTES: usize = 3_500_000;

pub struct NormalizedImage {
    pub data: Vec<u8>,
    pub mime_type: String,
    pub note: Option<String>,
}

/// Resizes and/or re-encodes oversized images so vision payloads fit model dimension and size limits.
pub fn normalize_image_for_llm(bytes: &[u8], mime_type: &str) -> NormalizedImage {
    let mut reader = match image::ImageReader::new(Cursor::new(bytes)).with_guessed_format() {
        Ok(reader) => reader,
        Err(_) => {
            return NormalizedImage {
                data: Vec::new(),
                mime_type: mime_type.to_string(),
                note: Some("image header could not be decoded".to_string()),
            };
        }
    };
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(64 * 1024 * 1024);
    limits.max_image_width = Some(12_000);
    limits.max_image_height = Some(12_000);
    reader.limits(limits);
    let Ok(decoded) = reader.decode() else {
        return NormalizedImage {
            data: Vec::new(),
            mime_type: mime_type.to_string(),
            note: Some("image could not be decoded within limits".to_string()),
        };
    };

    let (orig_w, orig_h) = decoded.dimensions();
    if orig_w <= MAX_IMAGE_EDGE && orig_h <= MAX_IMAGE_EDGE && bytes.len() <= MAX_IMAGE_BYTES {
        return NormalizedImage {
            data: bytes.to_vec(),
            mime_type: mime_type.to_string(),
            note: None,
        };
    }

    let mut current: DynamicImage = if orig_w > MAX_IMAGE_EDGE || orig_h > MAX_IMAGE_EDGE {
        decoded.resize(MAX_IMAGE_EDGE, MAX_IMAGE_EDGE, FilterType::Lanczos3)
    } else {
        decoded
    };

    // Preserve lossless PNG for alpha/UI screenshots when original is PNG, unless an opaque
    // resized PNG balloons past JPEG size (e.g. solid-color / smooth gradients).
    if mime_type == "image/png" {
        let mut png_buf = Vec::new();
        if current
            .write_to(&mut Cursor::new(&mut png_buf), ImageFormat::Png)
            .is_ok()
            && png_buf.len() <= MAX_IMAGE_BYTES
        {
            let mut prefer_png = true;
            if !current.color().has_alpha() {
                let rgb = current.to_rgb8();
                let (fw, fh) = rgb.dimensions();
                let mut jpg_buf = Vec::new();
                if JpegEncoder::new_with_quality(&mut jpg_buf, 85)
                    .write_image(rgb.as_raw(), fw, fh, ExtendedColorType::Rgb8)
                    .is_ok()
                    && jpg_buf.len() < png_buf.len()
                    && jpg_buf.len() <= MAX_IMAGE_BYTES
                {
                    return NormalizedImage {
                        note: Some(format!(
                            "normalized {}x{} -> {}x{}, {} -> {} bytes (image/jpeg)",
                            orig_w,
                            orig_h,
                            fw,
                            fh,
                            bytes.len(),
                            jpg_buf.len()
                        )),
                        data: jpg_buf,
                        mime_type: "image/jpeg".to_string(),
                    };
                }
                prefer_png = png_buf.len() <= MAX_IMAGE_BYTES;
            }
            if prefer_png {
                let (fw, fh) = current.dimensions();
                return NormalizedImage {
                    note: Some(format!(
                        "normalized {}x{} -> {}x{}, {} -> {} bytes (image/png)",
                        orig_w,
                        orig_h,
                        fw,
                        fh,
                        bytes.len(),
                        png_buf.len()
                    )),
                    data: png_buf,
                    mime_type: "image/png".to_string(),
                };
            }
        }
    }

    // Encode as JPEG with adaptive quality and step-down resolution until under MAX_IMAGE_BYTES.
    for scale_step in 0..3 {
        if scale_step > 0 {
            let (cw, ch) = current.dimensions();
            let nw = ((cw as f32) * 0.75).round().max(320.0) as u32;
            let nh = ((ch as f32) * 0.75).round().max(320.0) as u32;
            current = current.resize(nw, nh, FilterType::Lanczos3);
        }
        let rgb = current.to_rgb8();
        let (fw, fh) = rgb.dimensions();
        for &quality in &[85u8, 72, 55] {
            let mut jpg_buf = Vec::new();
            let encoder = JpegEncoder::new_with_quality(&mut jpg_buf, quality);
            if encoder
                .write_image(rgb.as_raw(), fw, fh, ExtendedColorType::Rgb8)
                .is_ok()
                && (jpg_buf.len() <= MAX_IMAGE_BYTES || (scale_step == 2 && quality == 55))
            {
                return NormalizedImage {
                    note: Some(format!(
                        "normalized {}x{} -> {}x{}, {} -> {} bytes (image/jpeg)",
                        orig_w,
                        orig_h,
                        fw,
                        fh,
                        bytes.len(),
                        jpg_buf.len()
                    )),
                    data: jpg_buf,
                    mime_type: "image/jpeg".to_string(),
                };
            }
        }
    }

    NormalizedImage {
        data: bytes.to_vec(),
        mime_type: mime_type.to_string(),
        note: None,
    }
}

use crate::error::{AppError, AppResult};
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::{
    format_display_path, resolve_read_input, AgentTool, ToolContext, ToolExecutionOutput,
    MAX_TOOL_BYTES, MAX_TOOL_LINES,
};

const MAX_READ_TEXT_BYTES: u64 = 20 * 1024 * 1024;
const MAX_READ_IMAGE_RAW_BYTES: u64 = 25 * 1024 * 1024;
const MAX_READ_LINE_CHARS: usize = 2000;

pub struct ReadTool;

#[async_trait]
impl AgentTool for ReadTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "read".to_string(),
            description: "Read the contents of a file (lines are prefixed with 1-indexed `<line>| <text>`; omit `<line>| ` prefixes when passing `oldText` to `edit`). Output is capped at 2000 lines or 50KB (whichever is hit first) and lines longer than 2000 characters are middle-folded; use `offset` and `limit` to paginate large files. Text files that are not UTF-8 (GB18030/GBK, UTF-16 with or without BOM, Windows-1252) are decoded automatically and the detected encoding is noted in the output. Supports image files (png, jpg, jpeg, gif, webp).".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Path relative to the workspace, absolute path, or local file:// URL" },
                    "offset": { "type": "integer", "minimum": 1, "description": "First line to read (1-indexed). Use the next offset returned by the previous page and stop at EOF." },
                    "limit": { "type": "integer", "minimum": 1, "description": "Maximum number of lines to read (up to 2000)" }
                },
                "required": ["path"]
            }),
        }
    }

    async fn execute(
        &self,
        args: serde_json::Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        let raw_path = args
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if raw_path.is_empty() {
            return Ok(err_output("Missing required parameter: path"));
        }

        let offset = match args.get("offset") {
            None | Some(serde_json::Value::Null) => 1,
            Some(value) => {
                let Some(n) = value.as_u64().filter(|n| *n > 0) else {
                    if let Some(n) = value.as_i64().filter(|n| *n < 1) {
                        return Ok(err_output(&format!(
                            "Invalid parameter 'offset': {n}. `offset` must be >= 1 (1-indexed line number). To inspect the end of a file, read with a positive `offset` near the end or use `bash` (`tail`)."
                        )));
                    }
                    return Ok(err_output(
                        "Invalid parameter `offset`: expected a positive integer (1-indexed).",
                    ));
                };
                match usize::try_from(n) {
                    Ok(n) => n,
                    Err(_) => {
                        return Ok(err_output("`offset` exceeds the supported integer range."))
                    }
                }
            }
        };
        let limit = match args.get("limit") {
            None | Some(serde_json::Value::Null) => MAX_TOOL_LINES,
            Some(value) => {
                let Some(n) = value.as_u64().filter(|n| *n > 0) else {
                    if let Some(n) = value.as_i64().filter(|n| *n < 1) {
                        return Ok(err_output(&format!(
                            "Invalid parameter 'limit': {n}. `limit` must be >= 1."
                        )));
                    }
                    return Ok(err_output(
                        "Invalid parameter `limit`: expected a positive integer.",
                    ));
                };
                n.min(MAX_TOOL_LINES as u64) as usize
            }
        };

        let ctx = ctx.clone();
        let raw_path = raw_path.to_owned();
        let worker = tokio::task::spawn_blocking(move || read_file(&ctx, &raw_path, offset, limit));
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(AppError::Aborted),
            result = worker => result.map_err(|e| AppError::Tool(format!("Read worker failed: {e}")))?,
        }
    }
}

fn read_file(
    ctx: &ToolContext,
    raw_path: &str,
    offset: usize,
    limit: usize,
) -> AppResult<ToolExecutionOutput> {
    let (resolved, spelling) = match resolve_read_input(ctx, raw_path) {
        Ok(p) => p,
        Err(e @ AppError::NotFound(_)) => {
            return Ok(err_output(&format!(
                "{e}\nUse `ls` or `find` to check the exact path. For generated files, confirm the producing command finished and the file still exists."
            )))
        }
        Err(e) => return Ok(err_output(&e.to_string())),
    };
    let mut result = read_resolved(
        ctx,
        &resolved,
        spelling.as_deref().unwrap_or(raw_path),
        offset,
        limit,
    )?;
    if let Some(name) = spelling {
        if let Some(ToolResultContentPart::Text { text }) = result.content.first_mut() {
            text.push_str(&format!("\n\n[Resolved file path: {name:?}]"));
        }
        if let Some(details) = &mut result.details {
            details["requestedPath"] = json!(raw_path);
        }
    }
    Ok(result)
}

fn read_resolved(
    ctx: &ToolContext,
    resolved: &std::path::Path,
    raw_path: &str,
    offset: usize,
    limit: usize,
) -> AppResult<ToolExecutionOutput> {
    let meta = std::fs::metadata(resolved)?;
    if !meta.is_file() {
        return Ok(super::non_file_error(resolved, &meta));
    }
    let mime = image_mime_for_path(resolved);
    let max_bytes = if mime.is_some() {
        MAX_READ_IMAGE_RAW_BYTES
    } else {
        MAX_READ_TEXT_BYTES
    };
    if meta.len() > max_bytes {
        return Ok(err_output(&format!(
            "File too large to read ({} bytes > {} MB limit).",
            meta.len(),
            max_bytes / (1024 * 1024)
        )));
    }
    if let Some(mime) = mime.filter(|_| !ctx.supports_image) {
        return Ok(ToolExecutionOutput::text_with_details(
                format!("Image file [{mime}] ({} bytes), but the active model does not support image inputs.", meta.len()),
                json!({ "path": raw_path }),
            ));
    }
    // 日志在读取期间可能继续增长，实际读取量也必须受限。
    let mut bytes = Vec::with_capacity(meta.len() as usize + 1);
    std::fs::File::open(resolved)?
        .take(max_bytes + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max_bytes {
        return Ok(err_output(
            "File grew beyond the read limit. Read a smaller file or inspect slices with `bash`.",
        ));
    }
    if let Some(mime) = mime {
        let norm = normalize_image_for_llm(&bytes, mime);
        if norm.data.is_empty() {
            return Ok(err_output(&format!(
                "Image could not be decoded safely: {}",
                norm.note.as_deref().unwrap_or("unknown image error")
            )));
        }
        let out_mime = norm.mime_type;
        let out_len = norm.data.len();
        let encoded = BASE64.encode(&norm.data);
        let summary = match norm.note {
            Some(note) => format!("Read image file [{out_mime}] ({out_len} bytes; {note})"),
            None => format!("Read image file [{out_mime}] ({out_len} bytes)"),
        };
        return Ok(ToolExecutionOutput {
            content: vec![
                ToolResultContentPart::Text { text: summary },
                ToolResultContentPart::Image {
                    data: encoded,
                    mime_type: out_mime,
                },
            ],
            is_error: false,
            details: Some(json!({ "path": raw_path })),
        });
    }

    // 常见的 UTF-8 文件直接借用原始字节；含 NUL 的数据先走 UTF-16 识别。
    let decoded;
    let (text, encoding, lossy) = if let Some(s) = std::str::from_utf8(&bytes)
        .ok()
        .filter(|s| !s.contains('\0'))
    {
        (s.strip_prefix('\u{feff}').unwrap_or(s), "utf-8", false)
    } else {
        let Some(value) =
            crate::text_encoding::decode_text(&bytes).filter(|d| !d.text.contains('\0'))
        else {
            return Ok(err_output(&format!(
                    "Cannot read {} as text: it looks like a binary file. Use `bash` to inspect the raw bytes.",
                    format_display_path(resolved)
                )));
        };
        decoded = value;
        (decoded.text.as_str(), decoded.encoding, decoded.had_errors)
    };

    let total_lines =
        text.matches('\n').count() + usize::from(!text.is_empty() && !text.ends_with('\n'));
    if offset > total_lines {
        // The last valid page reports EOF. An explicitly requested nonexistent
        // line is still an error, with a usable offset for the final page.
        let past_end = offset > total_lines.max(1);
        let last_page = total_lines.saturating_sub(limit) + 1;
        let message = if total_lines == 0 && past_end {
            format!("Offset {offset} is beyond end of file (empty file, 0 lines). No page is available.")
        } else if past_end {
            format!("Offset {offset} is beyond end of file ({total_lines} lines total). Use offset={last_page} and limit={limit} for the last page.")
        } else {
            "(empty file — 0 lines, EOF)".to_string()
        };
        return Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text { text: message }],
            is_error: past_end,
            details: Some(json!({
                "path": raw_path, "encoding": encoding, "encodingLossy": lossy,
                "truncated": false, "totalLines": total_lines, "shownLines": "0-0",
                "eof": true, "nextOffset": null,
                "suggestedOffset": (past_end && total_lines > 0).then_some(last_page)
            })),
        });
    }

    let start_idx = offset - 1;
    let mut out = String::new();
    let mut end_line = start_idx;
    let mut hit_byte_limit = false;
    let mut lines_folded = false;
    let mut snapshot_rows = Vec::new();

    for (i, line) in text
        .split_terminator('\n')
        .enumerate()
        .skip(start_idx)
        .take(limit)
    {
        let original_line = line;
        let line = line.trim_end_matches('\r');
        let folded = (line.len() > MAX_READ_LINE_CHARS)
            .then(|| crate::tools::fold_long_line(line, MAX_READ_LINE_CHARS));
        let shown = folded.as_deref().unwrap_or(line);
        let previous_len = out.len();
        if previous_len > 0 {
            out.push('\n');
        }
        write!(out, "{}| {shown}", i + 1).unwrap();
        if out.len() > MAX_TOOL_BYTES {
            out.truncate(previous_len);
            hit_byte_limit = true;
            break;
        }
        if ctx.edit_snapshots.is_some()
            && shown == line
            && (original_line == line
                || ((i + 1 < total_lines || text.ends_with('\n'))
                    && original_line.strip_suffix('\r') == Some(line)))
        {
            snapshot_rows.push((
                i + 1,
                out[previous_len..].trim_start_matches('\n').to_string(),
            ));
        }
        lines_folded |= shown != line;
        end_line = i + 1;
    }
    if let Some(revision) = ctx
        .edit_snapshots
        .as_ref()
        .and_then(|s| s.register("read", resolved, &bytes, snapshot_rows))
    {
        out.insert_str(0, &format!("[revision={revision}]\n"));
    }

    let truncated = end_line < total_lines || hit_byte_limit;
    let mut meta_notes: Vec<String> = Vec::new();
    if hit_byte_limit && end_line < total_lines {
        meta_notes.push(format!(
                "[Output truncated at 50KB limit (lines {offset}-{end_line} of {total_lines}). Use offset={} to continue.]",
                end_line + 1
            ));
    } else if hit_byte_limit {
        meta_notes.push(format!(
            "[Output truncated at 50KB limit on line {end_line} of {total_lines}.]"
        ));
    } else if end_line < total_lines {
        meta_notes.push(format!(
            "[Showing lines {offset}-{end_line} of {total_lines}. Use offset={} to continue.]",
            end_line + 1
        ));
    } else if offset > 1 || total_lines == limit {
        meta_notes.push(format!("[End of file at line {total_lines}.]"));
    }
    if lines_folded {
        meta_notes.push(format!(
                "[Some long lines were folded at {MAX_READ_LINE_CHARS} characters; use `bash` if you need exact untruncated slices.]"
            ));
    }
    if encoding != "utf-8" || lossy {
        if lossy {
            meta_notes.push(format!(
                "[Decoded as {encoding} (lossy: some invalid byte sequences were replaced).]"
            ));
        } else {
            meta_notes.push(format!("[Decoded as {encoding}.]"));
        }
    }
    if !meta_notes.is_empty() {
        out.push_str("\n\n");
        out.push_str(&meta_notes.join("\n"));
    }

    Ok(ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text { text: out }],
        is_error: false,
        details: Some(json!({
            "path": raw_path,
            "encoding": encoding,
            "encodingLossy": lossy,
            "truncated": truncated,
            "linesFolded": lines_folded,
            "totalLines": total_lines,
            "eof": !truncated,
            "nextOffset": truncated.then_some(end_line + 1),
            "shownLines": format!("{offset}-{end_line}")
        })),
    })
}

pub fn image_mime_for_path(path: &std::path::Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

fn err_output(msg: &str) -> ToolExecutionOutput {
    ToolExecutionOutput::error(msg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pagination_distinguishes_eof_from_a_stale_offset() {
        let dir = std::env::temp_dir().join(format!("pragent-eof-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        for contents in ["a\nb\nc", "a\r\nb\r\nc\r\n"] {
            std::fs::write(dir.join("page"), contents).unwrap();
            for (offset, next, shown, error) in [
                (1, Some(3), "1-2", false),
                (3, None, "3-3", false),
                (4, None, "0-0", true),
                (100, None, "0-0", true),
            ] {
                let out = ReadTool
                    .execute(
                        json!({"path":"page", "offset":offset, "limit":2}),
                        &ctx,
                        CancellationToken::new(),
                    )
                    .await
                    .unwrap();
                assert_eq!(out.is_error, error);
                let details = out.details.unwrap();
                assert_eq!(details["totalLines"], 3);
                assert_eq!(details["shownLines"], shown);
                assert_eq!(details["nextOffset"], json!(next));
                assert_eq!(details["eof"], next.is_none());
                if offset == 3 {
                    assert!(
                        matches!(&out.content[0], ToolResultContentPart::Text {text} if text.contains("End of file at line 3"))
                    );
                }
                if error {
                    assert_eq!(details["suggestedOffset"], 2);
                    assert!(
                        matches!(&out.content[0], ToolResultContentPart::Text {text} if text.contains("offset=2"))
                    );
                }
            }
        }
        std::fs::write(dir.join("page"), "").unwrap();
        assert!(!read_file(&ctx, "page", 1, 100).unwrap().is_error);
        assert!(read_file(&ctx, "page", 2, 100).unwrap().is_error);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn read_reports_the_resolved_spelling_and_rejects_ambiguity() {
        let dir = std::env::temp_dir().join(format!("pragent-copy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let exact = "it's here.txt";
        let copied = "it’s\u{202f}here.txt";
        std::fs::write(dir.join(exact), "hello").unwrap();
        let url = url::Url::from_file_path(dir.join(exact)).unwrap();
        for path in [copied, url.as_str()] {
            let out = ReadTool
                .execute(json!({"path":path}), &ctx, CancellationToken::new())
                .await
                .unwrap();
            assert!(!out.is_error, "{:?}", out.content);
            assert!(
                matches!(&out.content[0], ToolResultContentPart::Text {text} if text.contains("1| hello") && text.contains(exact))
            );
            assert_eq!(out.details.unwrap()["requestedPath"], path);
        }
        std::fs::write(dir.join("it’s here.txt"), "other").unwrap();
        let out = read_file(&ctx, copied, 1, 2).unwrap();
        assert!(out.is_error);
        assert!(
            matches!(&out.content[0], ToolResultContentPart::Text {text} if text.contains("Multiple similar"))
        );
        let missing = read_file(&ctx, "expired.png", 1, 2).unwrap();
        assert!(missing.is_error);
        assert!(
            matches!(&missing.content[0], ToolResultContentPart::Text {text} if text.contains("find"))
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn dense_page_counts_empty_lines_and_only_reports_visible_folds() {
        let dir = std::env::temp_dir().join(format!("pragent-page-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut text = "\n".repeat(1_000_000);
        text.push_str(&format!("{}\r\n", "a".repeat(2000)).repeat(25));
        text.push_str(&"界".repeat(2001));
        std::fs::write(dir.join("log.txt"), text).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        for (offset, end, folded) in [(1_000_001, 1_000_025, false), (1_000_026, 1_000_026, true)] {
            let out = ReadTool
                .execute(
                    json!({"path":"log.txt", "offset":offset}),
                    &ctx,
                    CancellationToken::new(),
                )
                .await
                .unwrap();
            let details = out.details.unwrap();
            assert_eq!(details["totalLines"], 1_000_026);
            assert_eq!(details["shownLines"], format!("{offset}-{end}"));
            assert_eq!(details["linesFolded"], folded);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn text_only_model_uses_image_limit_not_text_limit() {
        let dir = std::env::temp_dir().join(format!("pragent-image-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = std::fs::File::create(dir.join("page.png")).unwrap();
        file.set_len(MAX_READ_TEXT_BYTES + 1).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let out = ReadTool
            .execute(json!({"path":"page.png"}), &ctx, CancellationToken::new())
            .await
            .unwrap();
        assert!(!out.is_error, "{:?}", out.content);
        assert!(
            matches!(&out.content[0], ToolResultContentPart::Text { text } if text.contains("does not support image"))
        );
        drop(file);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn rejects_wrong_types_for_offset_and_limit() {
        let dir = std::env::temp_dir().join(format!("pragent-read-types-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("sample.txt"), "one\ntwo\nthree\n").unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };

        for (args, parameter) in [
            (json!({"path":"sample.txt", "offset":"2"}), "offset"),
            (json!({"path":"sample.txt", "limit":"2"}), "limit"),
        ] {
            let out = ReadTool
                .execute(args, &ctx, CancellationToken::new())
                .await
                .unwrap();
            assert!(out.is_error, "{parameter} with the wrong type must fail");
            let text = format!("{:?}", out.content);
            assert!(text.contains(parameter), "{text}");
            assert!(text.contains("integer"), "{text}");
        }

        std::fs::remove_dir_all(dir).unwrap();
    }
}
