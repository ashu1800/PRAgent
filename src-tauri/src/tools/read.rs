use std::fmt::Write as _;
use std::io::{Cursor, Read};
use std::path::Path;

use async_trait::async_trait;
use image::ImageFormat;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::tools::{format_display_path, AgentTool, ToolContext, ToolExecutionOutput};

use super::fs_backend;

/// DeepSeek Harness `tool-fs` 的默认 read 窗口。
pub const MAX_IMAGE_EDGE: u32 = 2000;

pub const READ_LIMIT: usize = 2000;
pub const READ_MAX_LINE_LENGTH: usize = 2000;
pub const READ_MAX_BYTES: usize = 50 * 1024;
pub const READ_STREAM_MIN_SIZE: u64 = 10 * 1024 * 1024;

const BINARY_SAMPLE_BYTES: usize = 8192;
const READ_STREAM_CHUNK_BYTES: usize = 16 * 1024;

/// 资源展开和附件预览仍复用的图像规范化 helper；canonical `read` 不会调用它。
pub struct NormalizedImage {
    pub data: Vec<u8>,
    pub mime_type: String,
    pub note: Option<String>,
}

pub fn normalize_image_for_llm(bytes: &[u8], mime_type: &str) -> NormalizedImage {
    let Ok(image) = image::load_from_memory(bytes) else {
        return NormalizedImage {
            data: Vec::new(),
            mime_type: mime_type.to_owned(),
            note: Some("image could not be decoded".into()),
        };
    };
    if bytes.len() <= 3_500_000 && image.width() <= 2000 && image.height() <= 2000 {
        return NormalizedImage {
            data: bytes.to_vec(),
            mime_type: mime_type.to_owned(),
            note: None,
        };
    }
    let image = image.resize(2000, 2000, image::imageops::FilterType::Lanczos3);
    let mut output = Vec::new();
    let (mime, format) = if mime_type == "image/png" {
        ("image/png", ImageFormat::Png)
    } else {
        ("image/jpeg", ImageFormat::Jpeg)
    };
    if image
        .write_to(&mut Cursor::new(&mut output), format)
        .is_err()
    {
        return NormalizedImage {
            data: Vec::new(),
            mime_type: mime_type.to_owned(),
            note: Some("image could not be encoded".into()),
        };
    }
    NormalizedImage {
        data: output,
        mime_type: mime.into(),
        note: Some("image normalized for model limits".into()),
    }
}

pub fn image_mime_for_path(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

pub struct ReadTool;

#[derive(Debug, Clone)]
struct ReadArgs {
    file_path: String,
    offset: u64,
    limit: usize,
}

#[derive(Debug, Clone)]
struct FileTextLine {
    number: u64,
    text: String,
}

#[derive(Debug, Clone)]
struct ReadWindow {
    offset: u64,
    limit: usize,
    max_line_length: usize,
    max_bytes: usize,
}

#[derive(Debug, Clone)]
struct WindowResult {
    lines: Vec<FileTextLine>,
    total_lines: u64,
    truncated_by_bytes: bool,
}

struct WindowBuilder {
    request: ReadWindow,
    lines: Vec<FileTextLine>,
    total_lines: u64,
    output_bytes: usize,
    truncated_by_bytes: bool,
    line_buffer: String,
    line_buffer_units: usize,
    line_has_text: bool,
}

struct Utf8StreamDecoder {
    carry: Vec<u8>,
}

fn parse_args(args: &serde_json::Value) -> Result<ReadArgs, String> {
    fs_backend::validate_keys(args, &["file_path", "offset", "limit"])?;
    let file_path = args
        .get("file_path")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "file_path must be a string".to_string())?;
    if file_path.trim().is_empty() {
        return Err("file_path must be a non-empty string".into());
    }
    let offset = match args.get("offset") {
        None => 1u64,
        Some(value) => parse_positive_integer(value, "offset")?,
    };
    let limit_number = match args.get("limit") {
        None => READ_LIMIT as u64,
        Some(value) => parse_positive_integer(value, "limit")?,
    };
    if limit_number > READ_LIMIT as u64 {
        return Err(format!(
            "limit must be less than or equal to {}",
            READ_LIMIT
        ));
    }
    Ok(ReadArgs {
        file_path: file_path.to_owned(),
        offset,
        limit: limit_number as usize,
    })
}

fn parse_positive_integer(value: &serde_json::Value, name: &str) -> Result<u64, String> {
    let Some(number) = value.as_u64() else {
        return Err(format!("{name} must be a positive integer"));
    };
    if number == 0 {
        return Err(format!("{name} must be a positive integer"));
    }
    Ok(number)
}

pub(crate) fn valid_read_arguments(args: &serde_json::Value) -> bool {
    parse_args(args).is_ok()
}

fn should_stream(size: u64) -> bool {
    size >= READ_STREAM_MIN_SIZE
}

fn utf16_units(ch: char) -> usize {
    if (ch as u32) > 0xFFFF {
        2
    } else {
        1
    }
}

fn utf16_len(value: &str) -> usize {
    let mut len = 0usize;
    for ch in value.chars() {
        len += utf16_units(ch);
    }
    len
}

fn truncate_line(line: &str, max_line_length: usize) -> String {
    if utf16_len(line) <= max_line_length {
        return line.to_owned();
    }
    let mut units = 0usize;
    let mut end = 0usize;
    for ch in line.chars() {
        let width = utf16_units(ch);
        if units + width > max_line_length {
            break;
        }
        units += width;
        end += ch.len_utf8();
    }
    format!(
        "{}... (line truncated to {} chars)",
        &line[..end],
        max_line_length
    )
}

fn ut8_sequence_width(first: u8) -> usize {
    match first {
        0x00..=0x7F => 1,
        0xC2..=0xDF => 2,
        0xE0..=0xEF => 3,
        0xF0..=0xF4 => 4,
        _ => 0,
    }
}

fn ut8_second_byte_ok(first: u8, second: u8) -> bool {
    match first {
        0xE0 => (0xA0..=0xBF).contains(&second),
        0xED => (0x80..=0x9F).contains(&second),
        0xF0 => (0x90..=0xBF).contains(&second),
        0xF4 => (0x80..=0x8F).contains(&second),
        _ => (0x80..=0xBF).contains(&second),
    }
}

fn ut8_partial_prefix_ok(first: u8, tail: &[u8]) -> bool {
    for (index, byte) in tail.iter().enumerate() {
        if index == 0 {
            if !ut8_second_byte_ok(first, *byte) {
                return false;
            }
        } else if !(0x80..=0xBF).contains(byte) {
            return false;
        }
    }
    true
}

fn ut8_sequence_ok(first: u8, tail: &[u8]) -> bool {
    let width = ut8_sequence_width(first);
    if width == 1 {
        return true;
    }
    if tail.len() + 1 != width {
        return false;
    }
    ut8_partial_prefix_ok(first, tail)
}

impl Utf8StreamDecoder {
    fn new() -> Self {
        Self { carry: Vec::new() }
    }

    fn decode_chunk(&mut self, chunk: &[u8]) -> Result<String, String> {
        let mut data: Vec<u8> = Vec::new();
        data.extend_from_slice(&self.carry);
        data.extend_from_slice(chunk);
        self.carry = Vec::new();

        let mut complete = 0usize;
        let mut index = 0usize;
        while index < data.len() {
            let first = data[index];
            let width = ut8_sequence_width(first);
            if width == 0 {
                return Err("invalid UTF-8 text".into());
            }
            let remaining = data.len() - index;
            if remaining < width {
                if !ut8_partial_prefix_ok(first, &data[index + 1..]) {
                    return Err("invalid UTF-8 text".into());
                }
                self.carry.extend_from_slice(&data[index..]);
                break;
            }
            if !ut8_sequence_ok(first, &data[index + 1..index + width]) {
                return Err("invalid UTF-8 text".into());
            }
            index += width;
            complete = index;
        }
        if complete == 0 {
            return Ok(String::new());
        }
        std::str::from_utf8(&data[..complete])
            .map(|text| text.to_owned())
            .map_err(|_| "invalid UTF-8 text".to_string())
    }

    fn finish(&self) -> Result<(), String> {
        if self.carry.is_empty() {
            Ok(())
        } else {
            Err("invalid UTF-8 text".into())
        }
    }
}

impl WindowBuilder {
    fn new(request: ReadWindow) -> Self {
        Self {
            request,
            lines: Vec::new(),
            total_lines: 0u64,
            output_bytes: 0usize,
            truncated_by_bytes: false,
            line_buffer: String::new(),
            line_buffer_units: 0usize,
            line_has_text: false,
        }
    }

    fn wants_next_line(&self) -> bool {
        !self.truncated_by_bytes
            && self.total_lines + 1 >= self.request.offset
            && self.lines.len() < self.request.limit
    }

    fn append_to_line_buffer(&mut self, segment: &str) {
        if !self.wants_next_line() {
            return;
        }
        let cap = self.request.max_line_length + 2;
        for ch in segment.chars() {
            let units = utf16_units(ch);
            if self.line_buffer_units + units > cap {
                break;
            }
            self.line_buffer.push(ch);
            self.line_buffer_units += units;
        }
    }

    fn push_chunk(&mut self, chunk: &str) {
        let mut start = 0usize;
        for (index, byte) in chunk.bytes().enumerate() {
            if byte == b'\n' {
                self.append_to_line_buffer(&chunk[start..index]);
                self.flush_line();
                self.line_has_text = false;
                start = index + 1;
            }
        }
        self.append_to_line_buffer(&chunk[start..]);
        if start < chunk.len() {
            self.line_has_text = true;
        }
    }

    fn flush_line(&mut self) {
        let mut raw = self.line_buffer.as_str().to_owned();
        if raw.ends_with("\r") {
            raw.pop();
        }
        self.consume_line(&raw);
        self.line_buffer = String::new();
        self.line_buffer_units = 0usize;
    }

    fn consume_line(&mut self, raw_line: &str) {
        let wanted = self.wants_next_line();
        self.total_lines += 1;
        if !wanted {
            return;
        }
        let line = truncate_line(raw_line, self.request.max_line_length);
        let separator = if self.lines.is_empty() { 0 } else { 1 };
        let line_bytes = line.len() + separator;
        if self.output_bytes + line_bytes > self.request.max_bytes {
            self.truncated_by_bytes = true;
            return;
        }
        self.output_bytes += line_bytes;
        self.lines.push(FileTextLine {
            number: self.total_lines,
            text: line,
        });
    }

    fn finish(&mut self, display_path: &str) -> Result<WindowResult, String> {
        if self.line_has_text {
            self.flush_line();
        }
        if !self.truncated_by_bytes
            && self.request.offset > self.total_lines
            && !(self.total_lines == 0 && self.request.offset == 1)
        {
            return Err(format!(
                "offset {} is out of range for \"{}\" ({} lines)",
                self.request.offset, display_path, self.total_lines
            ));
        }
        let lines = std::mem::take(&mut self.lines);
        Ok(WindowResult {
            lines,
            total_lines: self.total_lines,
            truncated_by_bytes: self.truncated_by_bytes,
        })
    }
}

fn format_read_output(display_path: &str, offset: u64, window: &WindowResult) -> String {
    let end_line = window
        .lines
        .last()
        .map(|line| line.number)
        .unwrap_or(offset - 1);
    let truncated_by_bytes = window.truncated_by_bytes;
    let next = end_line + 1;
    let footer = if truncated_by_bytes {
        format!(
            "(Output capped. Showing lines {}-{}. Use offset={} to continue.)",
            offset, end_line, next
        )
    } else if end_line < window.total_lines {
        format!(
            "(Showing lines {}-{} of {}. Use offset={} to continue.)",
            offset, end_line, window.total_lines, next
        )
    } else {
        format!("(End of file - total {} lines)", window.total_lines)
    };
    let mut body = String::new();
    if window.lines.is_empty() {
        body.push_str(&footer);
    } else {
        for (index, line) in window.lines.iter().enumerate() {
            if index > 0 {
                body.push('\n');
            }
            let _ = write!(body, "{}: {}", line.number, line.text);
        }
        body.push_str("\n\n");
        body.push_str(&footer);
    }
    format!("<path>{display_path}</path>\n<type>file</type>\n<content>\n{body}\n</content>")
}

fn build_details(display_path: &str, input: &ReadArgs, window: &WindowResult) -> serde_json::Value {
    let mut lines: Vec<serde_json::Value> = Vec::new();
    for line in window.lines.iter() {
        lines.push(json!({
            "number": line.number,
            "text": line.text.as_str(),
        }));
    }
    json!({
        "path": display_path,
        "offset": input.offset,
        "lines": lines,
        "totalLines": window.total_lines,
    })
}

fn load_window(
    path: &Path,
    display_path: &str,
    input: &ReadArgs,
    cancel: &CancellationToken,
) -> AppResult<Result<WindowResult, String>> {
    if cancel.is_cancelled() {
        return Err(AppError::Aborted);
    }
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Err(format!("cannot read \"{display_path}\": not found")))
        }
        Err(error) => {
            return Ok(Err(format!("cannot read \"{display_path}\": {error}")));
        }
    };
    if !metadata.is_file() {
        return Ok(Err(format!(
            "cannot read \"{display_path}\": not a regular file"
        )));
    }

    let request = ReadWindow {
        offset: input.offset,
        limit: input.limit,
        max_line_length: READ_MAX_LINE_LENGTH,
        max_bytes: READ_MAX_BYTES,
    };
    let mut builder = WindowBuilder::new(request);

    if should_stream(metadata.len()) {
        let mut file = match std::fs::File::open(path) {
            Ok(file) => file,
            Err(error) => {
                return Ok(Err(format!("cannot read \"{display_path}\": {error}")));
            }
        };
        let mut chunk = [0u8; READ_STREAM_CHUNK_BYTES];
        let mut decoder = Utf8StreamDecoder::new();
        let mut sample_left = BINARY_SAMPLE_BYTES;
        let mut first_text = true;
        loop {
            if cancel.is_cancelled() {
                return Err(AppError::Aborted);
            }
            let count = match file.read(&mut chunk) {
                Ok(0) => break,
                Ok(count) => count,
                Err(ref error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => {
                    return Ok(Err(format!("cannot read \"{display_path}\": {error}")));
                }
            };
            let sample_len = count.min(sample_left);
            if chunk[..sample_len].contains(&0) {
                return Ok(Err(format!("cannot read \"{display_path}\": binary file")));
            }
            sample_left -= sample_len;
            let text = match decoder.decode_chunk(&chunk[..count]) {
                Ok(text) => text,
                Err(_) => {
                    return Ok(Err(format!(
                        "cannot read \"{display_path}\": not valid UTF-8 text"
                    )));
                }
            };
            if !text.is_empty() {
                // 与 TextDecoder 一致，仅跳过文件开头的一个 BOM，而非每块开头。
                let decoded = if first_text {
                    text.strip_prefix('\u{feff}').unwrap_or(&text)
                } else {
                    &text
                };
                first_text = false;
                builder.push_chunk(decoded);
            }
            if cancel.is_cancelled() {
                return Err(AppError::Aborted);
            }
        }
        if decoder.finish().is_err() {
            return Ok(Err(format!(
                "cannot read \"{display_path}\": not valid UTF-8 text"
            )));
        }
    } else {
        let bytes = match std::fs::read(path) {
            Ok(bytes) => bytes,
            Err(error) => {
                return Ok(Err(format!("cannot read \"{display_path}\": {error}")));
            }
        };
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        if bytes[..bytes.len().min(BINARY_SAMPLE_BYTES)].contains(&0) {
            return Ok(Err(format!("cannot read \"{display_path}\": binary file")));
        }
        let text = match std::str::from_utf8(&bytes) {
            Ok(text) => text.strip_prefix('\u{feff}').unwrap_or(text),
            Err(_) => {
                return Ok(Err(format!(
                    "cannot read \"{display_path}\": not valid UTF-8 text"
                )));
            }
        };
        builder.push_chunk(text);
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
    }

    if cancel.is_cancelled() {
        return Err(AppError::Aborted);
    }
    match builder.finish(display_path) {
        Ok(window) => Ok(Ok(window)),
        Err(error) => Ok(Err(error)),
    }
}

fn file_stem_lower(lower: &str) -> &str {
    match lower.rsplit_once('.') {
        Some((stem, _)) if !stem.is_empty() => stem,
        _ => lower,
    }
}

fn suggest_similar_siblings(ctx: &ToolContext, raw_path: &str) -> Vec<String> {
    let candidate = crate::tools::resolve_tool_path(&ctx.cwd, raw_path);
    let Some(parent) = candidate.parent() else {
        return Vec::new();
    };
    let Some(target_name) = candidate.file_name().and_then(|s| s.to_str()) else {
        return Vec::new();
    };
    if (ctx.strict_workspace_reads || !ctx.allow_outside_workspace)
        && crate::workspace::ensure_within_workspace(&ctx.cwd, parent).is_err()
    {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(parent) else {
        return Vec::new();
    };
    let target_lower = target_name.to_lowercase();
    let target_stem = file_stem_lower(&target_lower);
    let target_tokens: Vec<&str> = target_stem
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| s.len() >= 2)
        .collect();
    let mut scored: Vec<(usize, String)> = Vec::new();
    for entry in entries.flatten().take(512) {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() {
            continue;
        }
        let lower = name.to_lowercase();
        let stem = file_stem_lower(&lower);
        let mut score = 0usize;
        if stem == target_stem {
            score = 1000;
        } else if (target_stem.len() >= 2 && lower.contains(target_stem))
            || (stem.len() >= 2 && target_stem.contains(stem))
        {
            score = 500;
        } else if !target_tokens.is_empty() {
            let shared = target_tokens.iter().filter(|t| lower.contains(**t)).count();
            if shared > 0 {
                score = shared * 120;
            }
        }
        if score > 0 {
            scored.push((score, name));
        }
    }
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    scored.into_iter().take(5).map(|(_, name)| name).collect()
}

#[async_trait]
impl AgentTool for ReadTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "read".into(),
            description: "Read a UTF-8 text file and return line-numbered content.".into(),
            parameters: json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "file_path": { "type": "string", "description": "Path to read, resolved by the filesystem backend." },
                    "offset": { "type": "integer", "minimum": 1, "description": "1-based first line to return. Defaults to 1." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": READ_LIMIT, "description": "Maximum number of lines to return. Defaults to 2000." }
                },
                "required": ["file_path"]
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
        let input = match parse_args(&args) {
            Ok(input) => input,
            Err(error) => return Ok(ToolExecutionOutput::error(error)),
        };
        let resolved = match fs_backend::resolve_read(ctx, &input.file_path) {
            Ok(path) => path,
            Err(AppError::NotFound(msg)) => {
                tracing::debug!(
                    target: "pragent::tool_errors",
                    tool = "read",
                    outcome = "read_not_found",
                    "Read path not found"
                );
                let suggestions = suggest_similar_siblings(ctx, &input.file_path);
                let text = if suggestions.is_empty() {
                    msg
                } else {
                    format!(
                        "{msg}\nSimilar entries in the same directory:\n- {}",
                        suggestions.join("\n- ")
                    )
                };
                return Ok(ToolExecutionOutput {
                    content: vec![crate::llm::ToolResultContentPart::Text { text }],
                    is_error: true,
                    details: Some(json!({
                        "recoverableMiss": true,
                        "errorKind": "read_not_found",
                    })),
                });
            }
            Err(error) => return Ok(ToolExecutionOutput::error(error.to_string())),
        };
        let display_path = format_display_path(&resolved);
        let window = match load_window(&resolved, &display_path, &input, &cancel)? {
            Ok(window) => window,
            Err(error) => return Ok(ToolExecutionOutput::error(error)),
        };
        let rendered = format_read_output(&display_path, input.offset, &window);
        let details = build_details(&display_path, &input, &window);
        Ok(ToolExecutionOutput::text_with_details(rendered, details))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::ToolResultContentPart;
    use crate::tools::ToolContext;
    use tokio_util::sync::CancellationToken;

    fn request(offset: u64, limit: usize, max_line_length: usize, max_bytes: usize) -> ReadWindow {
        ReadWindow {
            offset,
            limit,
            max_line_length,
            max_bytes,
        }
    }

    fn window_from(chunks: &[&str], req: ReadWindow) -> Result<WindowResult, String> {
        let mut builder = WindowBuilder::new(req);
        for chunk in chunks {
            builder.push_chunk(chunk);
        }
        builder.finish("test.txt")
    }

    #[test]
    fn parses_canonical_arguments_and_rejects_legacy() {
        let parsed = parse_args(&json!({"file_path": "a"})).unwrap();
        assert_eq!(parsed.offset, 1);
        assert_eq!(parsed.limit, READ_LIMIT);
        let parsed = parse_args(&json!({"file_path": "a", "offset": 2, "limit": 3})).unwrap();
        assert_eq!(parsed.offset, 2);
        assert_eq!(parsed.limit, 3);
        assert!(valid_read_arguments(&json!({"file_path": "a"})));
        assert!(!valid_read_arguments(&json!({"path": "a"})));

        assert!(parse_args(&json!({})).is_err());
        assert!(parse_args(&json!({"file_path": "   "})).is_err());
        assert!(parse_args(&json!({"file_path": "a", "path": "b"})).is_err());
        assert!(parse_args(&json!({"file_path": "a", "oldText": "x"})).is_err());
        assert!(parse_args(&json!({"file_path": "a", "offset": 0})).is_err());
        assert!(parse_args(&json!({"file_path": "a", "offset": -1})).is_err());
        assert!(parse_args(&json!({"file_path": "a", "limit": 0})).is_err());
        for bad in [json!(true), json!(null), json!(1.5), json!("2")] {
            assert!(!valid_read_arguments(&json!({"file_path":"a","limit":bad})));
            assert!(!valid_read_arguments(
                &json!({"file_path":"a","offset":bad})
            ));
        }
        assert_eq!(
            parse_args(&json!({"file_path": "a", "limit": 2001})).unwrap_err(),
            "limit must be less than or equal to 2000"
        );
        assert!(parse_args(&json!({"file_path": "a", "limit": 2000})).is_ok());
    }

    #[test]
    fn uses_10_mib_streaming_threshold() {
        assert!(!should_stream(READ_STREAM_MIN_SIZE - 1));
        assert!(should_stream(READ_STREAM_MIN_SIZE));
        assert!(should_stream(READ_STREAM_MIN_SIZE + 1));
    }

    #[test]
    fn renders_empty_file_and_rejects_out_of_range_offset() {
        let mut empty_builder =
            WindowBuilder::new(request(1, READ_LIMIT, READ_MAX_LINE_LENGTH, READ_MAX_BYTES));
        let empty = empty_builder.finish("src/empty.txt").unwrap();
        assert_eq!(empty.total_lines, 0);
        assert_eq!(empty.lines.len(), 0);
        let rendered = format_read_output("src/empty.txt", 1, &empty);
        assert_eq!(
            rendered,
            "<path>src/empty.txt</path>\n<type>file</type>\n<content>\n(End of file - total 0 lines)\n</content>"
        );
        let mut oob_builder =
            WindowBuilder::new(request(2, READ_LIMIT, READ_MAX_LINE_LENGTH, READ_MAX_BYTES));
        let error = oob_builder.finish("src/empty.txt").unwrap_err();
        assert_eq!(
            error,
            "offset 2 is out of range for \"src/empty.txt\" (0 lines)"
        );
    }

    #[test]
    fn windows_chunks_and_strips_one_trailing_carriage_return() {
        let window = window_from(
            &["one\r", "\ntwo\nthree"],
            request(1, READ_LIMIT, READ_MAX_LINE_LENGTH, READ_MAX_BYTES),
        )
        .unwrap();
        assert_eq!(window.total_lines, 3);
        assert_eq!(window.lines.len(), 3);
        assert_eq!(window.lines[0].text, "one");
        assert_eq!(window.lines[1].text, "two");
        assert_eq!(window.lines[2].text, "three");
        assert!(!window.truncated_by_bytes);

        let page = format_read_output("a.txt", 1, &window);
        assert!(page.contains("1: one\n2: two\n3: three\n\n(End of file - total 3 lines)"));
        let tail = format_read_output("a.txt", 3, &window);
        assert!(tail.contains("3: three\n\n(End of file - total 3 lines)"));

        let last_line = window_from(
            &["a\n"],
            request(1, READ_LIMIT, READ_MAX_LINE_LENGTH, READ_MAX_BYTES),
        )
        .unwrap();
        assert_eq!(last_line.total_lines, 1);
        assert_eq!(last_line.lines.len(), 1);
    }

    #[test]
    fn caps_lines_truncates_long_lines_and_reports_byte_cap() {
        let long = "x".repeat(2005);
        let window = window_from(
            &[long.as_str()],
            request(1, READ_LIMIT, READ_MAX_LINE_LENGTH, READ_MAX_BYTES),
        )
        .unwrap();
        assert!(window.lines[0]
            .text
            .ends_with("... (line truncated to 2000 chars)"));
        assert!(window.lines[0].text.starts_with("xxxxxxxxxx"));

        let page = window_from(&["a\nb\nc\n"], request(2, 1, 100, READ_MAX_BYTES)).unwrap();
        assert_eq!(page.total_lines, 3);
        assert_eq!(page.lines.len(), 1);
        assert_eq!(page.lines[0].number, 2);
        assert!(format_read_output("a.txt", 2, &page)
            .contains("(Showing lines 2-2 of 3. Use offset=3 to continue.)"));

        let capped = window_from(&["abc\ndef\nghi\n"], request(1, 2000, 100, 5)).unwrap();
        assert_eq!(capped.total_lines, 3);
        assert_eq!(capped.lines.len(), 1);
        assert!(capped.truncated_by_bytes);
        assert!(format_read_output("a.txt", 1, &capped)
            .contains("(Output capped. Showing lines 1-1. Use offset=2 to continue.)"));
    }

    #[test]
    fn streams_utf8_across_chunk_boundaries_and_rejects_invalids() {
        let bytes = "a中😀b\n".as_bytes();
        let mut decoder = Utf8StreamDecoder::new();
        assert_eq!(decoder.decode_chunk(&bytes[..2]).unwrap(), "a");
        assert_eq!(decoder.decode_chunk(&bytes[2..5]).unwrap(), "中");
        assert_eq!(decoder.decode_chunk(&bytes[5..]).unwrap(), "😀b\n");
        assert!(decoder.finish().is_ok());

        let overlong: [u8; 2] = [0xC0, 0xAF];
        let mut overlong_decoder = Utf8StreamDecoder::new();
        assert!(overlong_decoder.decode_chunk(&overlong).is_err());
        let surrogate: [u8; 3] = [0xED, 0xA0, 0x80];
        let mut surrogate_decoder = Utf8StreamDecoder::new();
        assert!(surrogate_decoder.decode_chunk(&surrogate).is_err());

        let partial: [u8; 2] = [0xE4, 0xB8];
        let mut incomplete = Utf8StreamDecoder::new();
        assert!(incomplete.decode_chunk(&partial).unwrap().is_empty());
        assert!(incomplete.finish().is_err());
    }

    #[test]
    fn builds_only_canonical_details() {
        let window = window_from(
            &["a\n"],
            request(1, READ_LIMIT, READ_MAX_LINE_LENGTH, READ_MAX_BYTES),
        )
        .unwrap();
        let input = ReadArgs {
            file_path: "src/a.txt".into(),
            offset: 1,
            limit: READ_LIMIT,
        };
        let details = build_details("src/a.txt", &input, &window);
        assert_eq!(details["path"], "src/a.txt");
        assert_eq!(details["offset"], 1);
        assert_eq!(details["lines"][0]["number"], 1);
        assert_eq!(details["lines"][0]["text"], "a");
        assert_eq!(details["totalLines"], 1);
        assert!(details.get("truncated").is_none());
        assert!(details.get("nextOffset").is_none());
        assert!(details.get("version").is_none());
    }

    #[tokio::test]
    async fn binary_text_is_rejected_by_read_edit_and_write() {
        let dir = std::env::temp_dir().join(format!("pragent-nul-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let path = dir.join("sample");
        let original = b"a\0b";
        std::fs::write(&path, original).unwrap();
        let cancel = CancellationToken::new();
        let read = ReadTool
            .execute(json!({"file_path":"sample"}), &ctx, cancel.clone())
            .await
            .unwrap();
        let edit = crate::tools::edit::EditTool
            .execute(
                json!({"file_path":"sample","old_string":"a","new_string":"c"}),
                &ctx,
                cancel.clone(),
            )
            .await
            .unwrap();
        let write = crate::tools::write::WriteTool
            .execute(
                json!({"file_path":"sample","content":"new"}),
                &ctx,
                cancel.clone(),
            )
            .await
            .unwrap();
        let bytes = std::fs::read(&path).unwrap();
        std::fs::File::create(&path)
            .unwrap()
            .set_len(READ_STREAM_MIN_SIZE)
            .unwrap();
        let streamed = ReadTool
            .execute(json!({"file_path":"sample"}), &ctx, cancel)
            .await
            .unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        assert!(read.is_error && edit.is_error && write.is_error && streamed.is_error);
        assert_eq!(bytes, original);
    }

    #[tokio::test]
    async fn executes_read_with_display_path_details_errors_and_abort() {
        let dir =
            std::env::temp_dir().join(format!("pragent-read-native-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("sample.txt"), "\u{feff}alpha\r\nbeta\n").unwrap();
        std::fs::write(dir.join("empty.txt"), "").unwrap();
        std::fs::write(dir.join("bad.txt"), [0xB1u8, 0xA3u8]).unwrap();
        std::fs::create_dir_all(dir.join("sub")).unwrap();

        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let resolved = crate::tools::resolve_workspace_read_path(&ctx, "sample.txt").unwrap();
        let display = format_display_path(&resolved);

        let out = ReadTool
            .execute(
                json!({"file_path": "sample.txt"}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!out.is_error);
        let ToolResultContentPart::Text { text } = &out.content[0] else {
            panic!("expected read text");
        };
        assert!(text.contains(&format!(
            "<path>{display}</path>\n<type>file</type>\n<content>\n"
        )));
        assert!(text.contains("1: alpha\n2: beta\n\n(End of file - total 2 lines)"));
        let details = out.details.unwrap();
        assert_eq!(details["path"], display.as_str());
        assert_eq!(details["offset"], 1);
        assert_eq!(details["lines"].as_array().unwrap().len(), 2);
        assert_eq!(details["totalLines"], 2);

        let empty = ReadTool
            .execute(
                json!({"file_path": "empty.txt"}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!empty.is_error);
        let ToolResultContentPart::Text { text: empty_text } = &empty.content[0] else {
            panic!("expected read text");
        };
        assert!(empty_text.contains("(End of file - total 0 lines)"));
        assert_eq!(empty.details.unwrap()["lines"].as_array().unwrap().len(), 0);

        let oob = ReadTool
            .execute(
                json!({"file_path": "sample.txt", "offset": 3}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(oob.is_error);
        let ToolResultContentPart::Text { text: oob_text } = &oob.content[0] else {
            panic!("expected error text");
        };
        assert!(oob_text.contains(&format!(
            "offset 3 is out of range for \"{display}\" (2 lines)"
        )));

        let dir_target = ReadTool
            .execute(json!({"file_path": "sub"}), &ctx, CancellationToken::new())
            .await
            .unwrap();
        assert!(dir_target.is_error);
        let ToolResultContentPart::Text { text: dir_text } = &dir_target.content[0] else {
            panic!("expected error text");
        };
        assert!(dir_text.contains("not a regular file"));

        let invalid = ReadTool
            .execute(
                json!({"file_path": "bad.txt"}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(invalid.is_error);
        let ToolResultContentPart::Text { text: invalid_text } = &invalid.content[0] else {
            panic!("expected error text");
        };
        assert!(invalid_text.contains("not valid UTF-8 text"));

        let cancel = CancellationToken::new();
        cancel.cancel();
        let aborted = ReadTool
            .execute(json!({"file_path": "sample.txt"}), &ctx, cancel)
            .await;
        assert!(matches!(aborted, Err(AppError::Aborted)));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn missing_read_suggests_similar_siblings_and_marks_recoverable_miss() {
        let dir = std::env::temp_dir().join(format!("pragent-read-miss-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("keys_test.go"), "package api\n").unwrap();
        std::fs::write(dir.join("keys_handler.go"), "package api\n").unwrap();
        std::fs::write(dir.join(".gitignore"), "target/\n").unwrap();
        std::fs::write(dir.join("unrelated.md"), "doc\n").unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };

        let missing = ReadTool
            .execute(
                json!({"file_path": "keys_integration_test.go"}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(missing.is_error);
        assert_eq!(
            missing.details.as_ref().unwrap()["recoverableMiss"],
            json!(true)
        );
        assert_eq!(
            missing.details.as_ref().unwrap()["errorKind"],
            json!("read_not_found")
        );
        let ToolResultContentPart::Text { text } = &missing.content[0] else {
            panic!("expected text");
        };
        assert!(text.contains("keys_test.go"), "{text}");
        assert!(text.contains("keys_handler.go"), "{text}");
        assert!(!text.contains(".gitignore"), "{text}");
        assert!(!text.contains("unrelated.md"), "{text}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
