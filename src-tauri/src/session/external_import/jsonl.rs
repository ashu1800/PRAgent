//! 外部 JSONL 会话文件共用的有界读取与解析工具。
//!
//! 扫描列表只读取文件前缀，导入时才完整读取；两者都限制文件大小、记录数与警告数量，
//! 避免被超大文件或损坏文件拖垮。

use std::io::Read;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde_json::Value;

use crate::error::{AppError, AppResult};

/// 单个会话文件读取上限，防止把异常大的历史文件整个读入内存。
pub(super) const MAX_SESSION_BYTES: u64 = 128 * 1024 * 1024;
/// 单个会话最多解析的 JSONL 记录数。
pub(super) const MAX_RECORDS: usize = 200_000;
/// 扫描摘要时最多读取的字节数。
pub(super) const MAX_SCAN_PREFIX_BYTES: usize = 512 * 1024;
/// 扫描摘要时最多解析的记录数。
const MAX_SCAN_RECORDS: usize = 4096;
/// 单次解析最多保留多少条损坏行警告，其余合并为一条。
const MAX_MALFORMED_WARNINGS: usize = 10;

pub(super) struct RecordSet {
    pub records: Vec<Value>,
    pub warnings: Vec<String>,
}

/// 完整读取一个 JSONL 会话文件；拒绝非文件、超大文件与非 UTF-8 内容。
pub(super) fn read_full_text(path: &Path, label: &str) -> AppResult<String> {
    let metadata = std::fs::metadata(path)?;
    if !metadata.is_file() {
        return Err(AppError::InvalidArg(format!(
            "Expected a {label} session file: {}",
            path.display()
        )));
    }
    if metadata.len() > MAX_SESSION_BYTES {
        return Err(AppError::Session(format!(
            "{label} session exceeds the 128 MiB input limit"
        )));
    }
    let file = std::fs::File::open(path)?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_SESSION_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SESSION_BYTES {
        return Err(AppError::Session(format!(
            "{label} session exceeds the 128 MiB input limit"
        )));
    }
    let text = String::from_utf8(bytes)
        .map_err(|_| AppError::Session(format!("{label} session is not valid UTF-8")))?;
    Ok(match text.strip_prefix('\u{feff}') {
        Some(trimmed) => trimmed.to_string(),
        None => text,
    })
}

/// 只读取文件前缀用于扫描摘要。被截断的尾部残行会被丢弃，不产生误报警告。
pub(super) fn read_prefix_text(path: &Path, max_bytes: usize, label: &str) -> AppResult<String> {
    let metadata = std::fs::metadata(path)?;
    if !metadata.is_file() {
        return Err(AppError::InvalidArg(format!(
            "Expected a {label} session file: {}",
            path.display()
        )));
    }
    let file = std::fs::File::open(path)?;
    let mut bytes = Vec::new();
    file.take(max_bytes as u64 + 1).read_to_end(&mut bytes)?;
    let truncated = bytes.len() > max_bytes;
    if truncated {
        bytes.truncate(max_bytes);
        match bytes.iter().rposition(|byte| *byte == b'\n') {
            Some(position) => bytes.truncate(position + 1),
            None => bytes.clear(),
        }
    }
    Ok(String::from_utf8_lossy(&bytes)
        .trim_start_matches('\u{feff}')
        .to_string())
}

/// 解析完整 JSONL 文本；损坏行跳过并记录警告，超出记录上限则报错。
pub(super) fn parse_jsonl_full(text: &str) -> AppResult<RecordSet> {
    let parsed = parse_lines(text, MAX_RECORDS);
    if parsed.hit_limit {
        return Err(AppError::Session(format!(
            "session exceeds the {MAX_RECORDS} record limit"
        )));
    }
    Ok(RecordSet {
        records: parsed.records,
        warnings: parsed.warnings,
    })
}

/// 解析扫描用前缀；达到记录上限后静默停止，不报错。
pub(super) fn parse_jsonl_prefix(text: &str) -> RecordSet {
    let parsed = parse_lines(text, MAX_SCAN_RECORDS);
    RecordSet {
        records: parsed.records,
        warnings: parsed.warnings,
    }
}

struct ParsedLines {
    records: Vec<Value>,
    warnings: Vec<String>,
    hit_limit: bool,
}

fn parse_lines(text: &str, max_records: usize) -> ParsedLines {
    let mut records = Vec::new();
    let mut malformed: Vec<(usize, String)> = Vec::new();
    let mut malformed_count = 0usize;
    let mut last_non_empty_line = 0usize;
    let mut last_was_malformed = false;
    let mut hit_limit = false;

    for (index, raw) in text.lines().enumerate() {
        let line_number = index + 1;
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        last_non_empty_line = line_number;
        if records.len() >= max_records {
            hit_limit = true;
            break;
        }
        match serde_json::from_str::<Value>(line) {
            Ok(record) => {
                records.push(record);
                last_was_malformed = false;
            }
            Err(err) => {
                malformed_count += 1;
                last_was_malformed = true;
                if malformed.len() < MAX_MALFORMED_WARNINGS {
                    malformed.push((line_number, err.to_string()));
                }
            }
        }
    }

    let mut warnings = Vec::new();
    for (line_number, err) in malformed {
        if last_was_malformed && line_number == last_non_empty_line {
            warnings.push(format!(
                "skipped malformed JSON at line {line_number} (possibly a truncated final line): {err}"
            ));
        } else {
            warnings.push(format!(
                "skipped malformed JSON at line {line_number}: {err}"
            ));
        }
    }
    if malformed_count > MAX_MALFORMED_WARNINGS {
        warnings.push(format!(
            "skipped {} additional malformed JSON line(s)",
            malformed_count - MAX_MALFORMED_WARNINGS
        ));
    }
    ParsedLines {
        records,
        warnings,
        hit_limit,
    }
}

/// 解析时间戳：支持毫秒/秒数字与 ISO-8601/RFC3339 字符串。
pub(super) fn parse_timestamp_value(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => {
            if let Some(raw) = number.as_i64() {
                Some(normalize_epoch_ms(raw))
            } else {
                number.as_f64().map(|raw| normalize_epoch_ms(raw as i64))
            }
        }
        Value::String(text) => parse_timestamp_str(text),
        _ => None,
    }
}

fn normalize_epoch_ms(raw: i64) -> i64 {
    // 10^11 ms 约为 1973 年；更小的绝对值按秒处理。
    let magnitude = raw.unsigned_abs();
    if magnitude >= 100_000_000_000 {
        raw
    } else if magnitude >= 1_000_000_000 {
        raw.saturating_mul(1000)
    } else {
        raw
    }
}

fn parse_timestamp_str(raw: &str) -> Option<i64> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    if let Ok(number) = text.parse::<i64>() {
        return Some(normalize_epoch_ms(number));
    }
    if let Ok(time) = chrono::DateTime::parse_from_rfc3339(text) {
        return Some(time.timestamp_millis());
    }
    if let Ok(time) = chrono::DateTime::parse_from_str(text, "%Y-%m-%d %H:%M:%S%.f %:z") {
        return Some(time.timestamp_millis());
    }
    for format in [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%d %H:%M:%S",
    ] {
        if let Ok(time) = chrono::NaiveDateTime::parse_from_str(text, format) {
            return Some(time.and_utc().timestamp_millis());
        }
    }
    None
}

/// 从记录顶层常见字段读取时间戳，读不到时使用 fallback。
pub(super) fn record_timestamp_ms(record: &Value, fallback: i64) -> i64 {
    record
        .get("timestamp")
        .and_then(parse_timestamp_value)
        .or_else(|| record.get("createdAt").and_then(parse_timestamp_value))
        .or_else(|| {
            record
                .get("time")
                .and_then(|time| time.get("created").or(Some(time)))
                .and_then(parse_timestamp_value)
        })
        .unwrap_or(fallback)
}

pub(super) fn file_modified_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or_default()
}

/// 会话 id 只能由安全字符组成，防止从来源 id 拼出越界文件路径。
pub(super) fn is_safe_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 160
        && id != "."
        && id != ".."
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
}

pub(super) fn value_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => {
            let text = text.trim();
            (!text.is_empty()).then(|| text.to_string())
        }
        Value::Number(_) | Value::Bool(_) => Some(value.to_string()),
        _ => None,
    }
}

/// 把工具输出/内容字段规整为纯文本：支持字符串、文本块数组与带 text/content 的对象。
pub(super) fn tool_content_text(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_string();
    }
    if let Some(parts) = value.as_array() {
        let mut texts = Vec::new();
        for part in parts {
            if let Some(text) = part.as_str() {
                if !text.trim().is_empty() {
                    texts.push(text.to_string());
                }
            } else if part["type"].as_str() == Some("text")
                || part["type"].as_str() == Some("output_text")
                || part["type"].as_str() == Some("input_text")
            {
                if let Some(text) = part["text"].as_str() {
                    if !text.trim().is_empty() {
                        texts.push(text.to_string());
                    }
                }
            } else if let Some(text) = part.get("text").and_then(value_text) {
                texts.push(text);
            }
        }
        return texts.join("\n");
    }
    if value.is_object() {
        for key in ["text", "content", "output", "message"] {
            if let Some(inner) = value.get(key) {
                let text = tool_content_text(inner);
                if !text.is_empty() {
                    return text;
                }
            }
        }
        return serde_json::to_string(value).unwrap_or_default();
    }
    if value.is_null() {
        return String::new();
    }
    value.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_jsonl_reports_malformed_and_truncated_final_lines() {
        let set = parse_jsonl_full("{\"a\":1}\nnot-json\n{\"b\":").unwrap();
        assert_eq!(set.records.len(), 1);
        assert_eq!(set.warnings.len(), 2);
        assert!(set.warnings[0].contains("line 2"), "{:?}", set.warnings);
        assert!(set.warnings[1].contains("line 3"), "{:?}", set.warnings);
        assert!(
            set.warnings[1].contains("truncated final line"),
            "{:?}",
            set.warnings
        );
    }

    #[test]
    fn parse_jsonl_prefix_ignores_partial_trailing_line_when_read_is_truncated() {
        let dir =
            std::env::temp_dir().join(format!("pragent-jsonl-prefix-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        std::fs::write(
            &path,
            "{\"type\":\"session\",\"cwd\":\"/work\"}\n{\"role\":\"user\",\"content\":\"hi\"}\n{\"role\":\"assistant\",\"content\":\"partial",
        )
        .unwrap();
        let text = read_prefix_text(&path, 85, "Generic").unwrap();
        let set = parse_jsonl_prefix(&text);
        assert_eq!(set.records.len(), 2, "{:?}", set.warnings);
        assert!(set.warnings.is_empty(), "{:?}", set.warnings);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn timestamp_parsing_accepts_rfc3339_and_epoch_seconds() {
        let iso = parse_timestamp_value(&serde_json::json!("2025-01-02T03:04:05.006Z"));
        assert_eq!(iso, Some(1_735_787_045_006));
        let seconds = parse_timestamp_value(&serde_json::json!(1_735_787_045i64));
        assert_eq!(seconds, Some(1_735_787_045_000));
        let millis = parse_timestamp_value(&serde_json::json!(1_735_787_045_006i64));
        assert_eq!(millis, Some(1_735_787_045_006));
    }
}
