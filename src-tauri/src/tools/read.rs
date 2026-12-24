use std::fmt::Write as _;
use std::io::{Cursor, Read};

mod pdf;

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
            description: "Read the contents of a file (lines are prefixed with 1-indexed `<line>| <text>`; omit `<line>| ` prefixes when passing `oldText` to `edit`). Output is capped at 2000 lines or 50KB (whichever is hit first) and lines longer than 2000 characters are middle-folded; use `offset` and `limit` to paginate large files. Text files that are not UTF-8 (GB18030/GBK, UTF-16 with or without BOM, Windows-1252) are decoded automatically and the detected encoding is noted in the output. Supports image files (png, jpg, jpeg, gif, webp). PDF files (.pdf, case-insensitive) are detected before text decoding: text is extracted page by page with `--- page N ---` markers (up to 200 pages, 8MB extracted text, 20s budget), and `offset`/`limit` paginate the extracted lines under the same 50KB/2000-line caps. Encrypted, corrupt, or scanned/image-only PDFs return an explanatory error instead of binary data.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Path relative to the workspace, absolute path, or local file:// URL" },
                    "offset": { "type": "integer", "minimum": 1, "description": "First line to read (1-indexed; for PDFs, the line in the extracted text). Use the next offset returned by the previous page and stop at EOF." },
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

    if pdf::should_extract_pdf(resolved, &bytes) {
        return read_pdf_bytes(resolved, raw_path, &bytes, offset, limit);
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

    let mut page = match paginate_lines(text, offset, limit, ctx.edit_snapshots.is_some()) {
        Ok(page) => page,
        Err(eof) => return Ok(past_end_output(raw_path, encoding, lossy, eof)),
    };
    let mut out = std::mem::take(&mut page.out);
    if let Some(revision) = ctx.edit_snapshots.as_ref().and_then(|s| {
        s.register(
            "read",
            resolved,
            &bytes,
            std::mem::take(&mut page.snapshot_rows),
        )
    }) {
        out.insert_str(0, &format!("[revision={revision}]\n"));
    }

    let truncated = page.truncated();
    let meta_notes = pagination_notes(&page, offset, limit, encoding, lossy);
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
            "linesFolded": page.lines_folded,
            "totalLines": page.total_lines,
            "eof": !truncated,
            "nextOffset": truncated.then_some(page.end_line + 1),
            "shownLines": format!("{offset}-{}", page.end_line)
        })),
    })
}

struct LinePage {
    out: String,
    end_line: usize,
    total_lines: usize,
    hit_byte_limit: bool,
    lines_folded: bool,
    snapshot_rows: Vec<(usize, String)>,
}

impl LinePage {
    fn truncated(&self) -> bool {
        self.end_line < self.total_lines || self.hit_byte_limit
    }
}

struct PastEndInfo {
    total_lines: usize,
    past_end: bool,
    last_page: usize,
    message: String,
}

/// Shared `<line>| <text>` pagination used for both decoded text files and extracted PDF text.
fn paginate_lines(
    text: &str,
    offset: usize,
    limit: usize,
    collect_snapshots: bool,
) -> Result<LinePage, PastEndInfo> {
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
        return Err(PastEndInfo {
            total_lines,
            past_end,
            last_page,
            message,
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
        if collect_snapshots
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

    Ok(LinePage {
        out,
        end_line,
        total_lines,
        hit_byte_limit,
        lines_folded,
        snapshot_rows,
    })
}

fn pagination_notes(
    page: &LinePage,
    offset: usize,
    limit: usize,
    encoding: &str,
    lossy: bool,
) -> Vec<String> {
    let end_line = page.end_line;
    let total_lines = page.total_lines;
    let mut meta_notes: Vec<String> = Vec::new();
    if page.hit_byte_limit && end_line < total_lines {
        meta_notes.push(format!(
                "[Output truncated at 50KB limit (lines {offset}-{end_line} of {total_lines}). Use offset={} to continue.]",
                end_line + 1
            ));
    } else if page.hit_byte_limit {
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
    if page.lines_folded {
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
    meta_notes
}

fn past_end_output(
    raw_path: &str,
    encoding: &str,
    lossy: bool,
    eof: PastEndInfo,
) -> ToolExecutionOutput {
    ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text { text: eof.message }],
        is_error: eof.past_end,
        details: Some(json!({
            "path": raw_path, "encoding": encoding, "encodingLossy": lossy,
            "truncated": false, "totalLines": eof.total_lines, "shownLines": "0-0",
            "eof": true, "nextOffset": null,
            "suggestedOffset": (eof.past_end && eof.total_lines > 0).then_some(eof.last_page)
        })),
    }
}

fn read_pdf_bytes(
    resolved: &std::path::Path,
    raw_path: &str,
    bytes: &[u8],
    offset: usize,
    limit: usize,
) -> AppResult<ToolExecutionOutput> {
    let extraction = match pdf::extract_pdf_text(bytes) {
        Ok(extraction) => extraction,
        Err(err) => {
            return Ok(err_output(&format!(
                "Cannot read PDF {}: {}",
                format_display_path(resolved),
                err.message()
            )))
        }
    };
    let encoding = "utf-8";
    let lossy = false;
    let mut page = match paginate_lines(&extraction.text, offset, limit, false) {
        Ok(page) => page,
        Err(eof) => return Ok(past_end_output(raw_path, encoding, lossy, eof)),
    };
    let line_truncated = page.truncated();
    let pdf_truncated = extraction.extraction_truncated || extraction.page_limit_reached;
    let mut meta_notes = pagination_notes(&page, offset, limit, encoding, lossy);
    if extraction.page_limit_reached {
        meta_notes.push(format!(
            "[PDF has {} pages; only the first {} pages were extracted (page limit).]",
            extraction.total_pages,
            pdf::MAX_PDF_PAGES
        ));
    }
    if extraction.extraction_truncated {
        meta_notes.push(format!(
            "[PDF text extraction stopped at the {}KB extracted-text limit; later content was omitted.]",
            pdf::MAX_PDF_TEXT_BYTES / 1024
        ));
    }
    if extraction.timed_out {
        meta_notes.push(format!(
            "[PDF text extraction timed out after {} seconds; pages extracted before the timeout were kept.]",
            pdf::PDF_EXTRACT_TIMEOUT.as_secs()
        ));
    }
    if !extraction.failed_pages.is_empty() {
        meta_notes.push(format!(
            "[PDF: {} page(s) could not be parsed and were skipped: {}]",
            extraction.failed_pages.len(),
            format_page_list(&extraction.failed_pages)
        ));
    }
    if extraction.pages_without_text > 0 {
        meta_notes.push(format!(
            "[PDF: no extractable text on {} of {} parsed page(s) (possibly scanned images).]",
            extraction.pages_without_text, extraction.pages_extracted
        ));
    }
    let mut out = std::mem::take(&mut page.out);
    if !meta_notes.is_empty() {
        out.push_str("\n\n");
        out.push_str(&meta_notes.join("\n"));
    }

    Ok(ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text { text: out }],
        is_error: false,
        details: Some(json!({
            "path": raw_path,
            "format": "pdf",
            "encoding": encoding,
            "encodingLossy": lossy,
            "truncated": line_truncated || pdf_truncated,
            "pdfTruncated": pdf_truncated,
            "linesFolded": page.lines_folded,
            "totalLines": page.total_lines,
            "eof": !line_truncated,
            "nextOffset": line_truncated.then_some(page.end_line + 1),
            "shownLines": format!("{offset}-{}", page.end_line),
            "totalPages": extraction.total_pages,
            "pagesExtracted": extraction.pages_extracted,
            "pagesWithoutText": extraction.pages_without_text,
            "pageLimit": pdf::MAX_PDF_PAGES,
            "pdfTimedOut": extraction.timed_out,
            "skippedPages": extraction.failed_pages
        })),
    })
}

fn format_page_list(pages: &[u32]) -> String {
    let shown: Vec<String> = pages.iter().take(10).map(|p| p.to_string()).collect();
    if pages.len() > shown.len() {
        format!(
            "{}… (+{} more)",
            shown.join(", "),
            pages.len() - shown.len()
        )
    } else {
        shown.join(", ")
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

    #[tokio::test]
    async fn reads_pdf_text_with_page_markers_and_paginates_lines() {
        let dir = std::env::temp_dir().join(format!("pragent-pdf-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let pdf = super::pdf::fixtures::build_test_pdf(&["Hello PDF!", "Second page"]);
        // Uppercase extension must be detected case-insensitively.
        std::fs::write(dir.join("REPORT.PDF"), &pdf).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };

        let first = ReadTool
            .execute(
                json!({"path":"REPORT.PDF", "offset":1, "limit":2}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!first.is_error, "{:?}", first.content);
        let details = first.details.clone().unwrap();
        assert_eq!(details["format"], "pdf");
        assert_eq!(details["totalPages"], 2);
        assert_eq!(details["pagesExtracted"], 2);
        assert_eq!(details["shownLines"], "1-2");
        assert_eq!(details["nextOffset"], 3);
        assert_eq!(details["eof"], false);
        assert!(
            matches!(&first.content[0], ToolResultContentPart::Text { text } if text.starts_with("1| --- page 1 ---"))
        );

        // Follow nextOffset until EOF and verify both page markers are reachable.
        let mut all = String::new();
        if let ToolResultContentPart::Text { text } = &first.content[0] {
            all.push_str(text);
        }
        let mut offset = details["nextOffset"].as_u64().unwrap() as usize;
        let mut saw_eof = false;
        for _ in 0..10 {
            let out = ReadTool
                .execute(
                    json!({"path":"REPORT.PDF", "offset":offset, "limit":5}),
                    &ctx,
                    CancellationToken::new(),
                )
                .await
                .unwrap();
            assert!(!out.is_error, "{:?}", out.content);
            if let ToolResultContentPart::Text { text } = &out.content[0] {
                all.push('\n');
                all.push_str(text);
            }
            let details = out.details.unwrap();
            if details["eof"] == true {
                saw_eof = true;
                break;
            }
            offset = details["nextOffset"].as_u64().unwrap() as usize;
        }
        assert!(saw_eof, "pagination never reached EOF: {all}");
        assert!(all.contains("--- page 1 ---"), "{all}");
        assert!(all.contains("--- page 2 ---"), "{all}");
        let compact: String = all.chars().filter(|c| !c.is_whitespace()).collect();
        assert!(compact.contains("HelloPDF!"), "{all}");
        assert!(compact.contains("Secondpage"), "{all}");

        // Out-of-range offsets use the same EOF contract as text files.
        let past = ReadTool
            .execute(
                json!({"path":"REPORT.PDF", "offset":9999}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(past.is_error);
        assert!(
            matches!(&past.content[0], ToolResultContentPart::Text { text } if text.contains("beyond end of file"))
        );

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn pdf_magic_routes_non_pdf_extensions_but_plain_text_mentions_stay_text() {
        let dir = std::env::temp_dir().join(format!("pragent-pdfmagic-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        std::fs::write(
            dir.join("document.bin"),
            super::pdf::fixtures::build_test_pdf(&["Magic routed"]),
        )
        .unwrap();
        let out = ReadTool
            .execute(
                json!({"path":"document.bin"}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!out.is_error, "{:?}", out.content);
        assert_eq!(out.details.unwrap()["format"], "pdf");
        assert!(
            matches!(&out.content[0], ToolResultContentPart::Text { text } if text.contains("--- page 1 ---"))
        );

        // Plain text merely mentioning `%PDF-` later in the file must still read as text.
        std::fs::write(
            dir.join("notes.txt"),
            "the header is %PDF-1.4\nsecond line\n",
        )
        .unwrap();
        let text = ReadTool
            .execute(json!({"path":"notes.txt"}), &ctx, CancellationToken::new())
            .await
            .unwrap();
        assert!(!text.is_error, "{:?}", text.content);
        assert!(text.details.unwrap().get("format").is_none());
        assert!(
            matches!(&text.content[0], ToolResultContentPart::Text { text } if text.contains("1| the header is %PDF-1.4"))
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn pdf_problem_files_return_graceful_errors_instead_of_binary() {
        let dir = std::env::temp_dir().join(format!("pragent-pdferr-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };

        let cases: Vec<(&str, Vec<u8>, &str)> = vec![
            ("empty.pdf", Vec::new(), "empty"),
            ("fake.pdf", b"just plain text".to_vec(), "%pdf-"),
            (
                "corrupt.pdf",
                b"%PDF-1.4\nnot a real pdf body".to_vec(),
                "corrupt",
            ),
            (
                "scanned.pdf",
                super::pdf::fixtures::build_test_pdf_without_text(1),
                "scanned",
            ),
            (
                "encrypted.pdf",
                super::pdf::fixtures::build_encrypted_looking_pdf(),
                "encrypted",
            ),
        ];
        for (name, bytes, expected) in cases {
            std::fs::write(dir.join(name), &bytes).unwrap();
            let out = ReadTool
                .execute(json!({"path":name}), &ctx, CancellationToken::new())
                .await
                .unwrap();
            assert!(out.is_error, "{name} should fail: {:?}", out.content);
            let ToolResultContentPart::Text { text } = &out.content[0] else {
                panic!("{name}: expected a text-only error output");
            };
            assert!(
                text.to_ascii_lowercase().contains(expected),
                "{name}: expected {expected:?} in message: {text}"
            );
            assert!(
                text.to_ascii_lowercase().contains("pdf"),
                "{name}: message should explain the PDF problem: {text}"
            );
            // Never emit raw binary gibberish as file content.
            assert!(
                !text.contains('\u{0}'),
                "{name}: binary NUL leaked: {text:?}"
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
