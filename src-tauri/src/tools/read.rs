use std::io::Cursor;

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

use crate::error::AppResult;
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::{
    format_display_path, resolve_workspace_read_path, truncate_utf8_prefix, AgentTool, ToolContext,
    ToolExecutionOutput, MAX_TOOL_BYTES, MAX_TOOL_LINES,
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
                    "path": { "type": "string", "description": "Path to the file to read (relative to workspace root, or absolute)" },
                    "offset": { "type": "integer", "minimum": 1, "description": "Line number to start reading from (1-indexed)" },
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
        _cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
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

        let resolved = match resolve_workspace_read_path(ctx, raw_path) {
            Ok(p) => p,
            Err(e) => return Ok(err_output(&e.to_string())),
        };
        if !resolved.exists() {
            return Ok(err_output(&format!(
                "File not found: {}",
                format_display_path(&resolved)
            )));
        }
        if resolved.is_dir() {
            return Ok(err_output(&format!(
                "Path is a directory, not a file: {} (use `ls` or `find` to inspect directory contents).",
                format_display_path(&resolved)
            )));
        }
        let file_meta = tokio::fs::metadata(&resolved).await?;

        if let Some(mime) = image_mime_for_path(&resolved) {
            if file_meta.len() > MAX_READ_IMAGE_RAW_BYTES {
                return Ok(err_output(&format!(
                    "Image file too large to read ({} bytes > {} MB limit).",
                    file_meta.len(),
                    MAX_READ_IMAGE_RAW_BYTES / (1024 * 1024)
                )));
            }
            if file_meta.len() > MAX_READ_TEXT_BYTES {
                return Ok(err_output(&format!(
                "File too large to read cleanly ({} bytes > {} MB limit). Inspect slices with bash/head/tail.",
                file_meta.len(),
                MAX_READ_TEXT_BYTES / (1024 * 1024)
            )));
            }
            let bytes = tokio::fs::read(&resolved).await?;
            if ctx.supports_image {
                let mime_owned = mime.to_string();
                let norm = tokio::task::spawn_blocking(move || {
                    normalize_image_for_llm(&bytes, &mime_owned)
                })
                .await
                .map_err(|e| {
                    crate::error::AppError::Tool(format!("image decode task failed: {e}"))
                })?;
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
            } else {
                return Ok(ToolExecutionOutput {
                    content: vec![ToolResultContentPart::Text {
                        text: format!(
                            "Image file [{mime}] ({} bytes) read, but the active model does not support image inputs.",
                            bytes.len()
                        ),
                    }],
                    is_error: false,
                    details: Some(json!({ "path": raw_path })),
                });
            }
        }

        if file_meta.len() > MAX_READ_TEXT_BYTES {
            return Ok(err_output(&format!(
                "File too large to read cleanly ({} bytes > {} MB limit). Inspect slices with bash/head/tail.",
                file_meta.len(),
                MAX_READ_TEXT_BYTES / (1024 * 1024)
            )));
        }
        let bytes = tokio::fs::read(&resolved).await?;
        let decoded = match crate::text_encoding::decode_text(&bytes) {
            Some(decoded) => decoded,
            None => {
                return Ok(err_output(&format!(
                    "Cannot read {0} as text: it is not valid UTF-8, GB18030/GBK, UTF-16 or Windows-1252 (it looks like a binary file, e.g. an archive, image or compiled artifact). Use `bash` to inspect the raw bytes (for example `xxd \"{0}\" | head`).",
                    format_display_path(&resolved)
                )));
            }
        };
        let encoding = decoded.encoding;
        let lossy = decoded.had_errors;
        let text = decoded.text;

        if text.is_empty() {
            if offset > 1 {
                return Ok(err_output(&format!(
                    "Offset {offset} is beyond end of file (0 lines total)."
                )));
            }
            return Ok(ToolExecutionOutput {
                content: vec![ToolResultContentPart::Text {
                    text: "(empty file — 0 bytes)".to_string(),
                }],
                is_error: false,
                details: Some(json!({
                    "path": raw_path,
                    "encoding": encoding,
                    "truncated": false,
                    "totalLines": 0,
                    "shownLines": "0-0"
                })),
            });
        }

        let mut lines: Vec<&str> = text.split('\n').collect();
        if text.ends_with('\n') {
            lines.pop();
        }
        let total_lines = lines.len();

        if offset > total_lines {
            return Ok(err_output(&format!(
                "Offset {offset} is beyond end of file ({total_lines} lines total)."
            )));
        }

        let start_idx = offset - 1;
        let mut out = String::new();
        let mut end_line = start_idx;
        let mut hit_byte_limit = false;
        let mut lines_folded = false;

        for (i, line) in lines.iter().enumerate().skip(start_idx).take(limit) {
            let line_clean = line.trim_end_matches('\r');
            let folded = crate::tools::fold_long_line(line_clean, MAX_READ_LINE_CHARS);
            if folded.len() != line_clean.len() || folded != line_clean {
                lines_folded = true;
            }
            let formatted = format!("{}| {folded}", i + 1);
            let addition_len = formatted.len() + if out.is_empty() { 0 } else { 1 };
            if out.len() + addition_len > MAX_TOOL_BYTES {
                if out.is_empty() {
                    out.push_str(truncate_utf8_prefix(&formatted, MAX_TOOL_BYTES));
                    end_line = i + 1;
                }
                hit_byte_limit = true;
                break;
            }
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(&formatted);
            end_line = i + 1;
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
                "shownLines": format!("{offset}-{end_line}")
            })),
        })
    }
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
