//! Claude Code 适配器：只读扫描 `~/.claude/projects/<encoded-cwd>/*.jsonl`。
//!
//! 配置目录按 `PRAGENT_CLAUDE_DIR`、`CLAUDE_CONFIG_DIR`、`~/.claude` 顺序解析，
//! 会话文件位于其下的 `projects/<encoded-cwd>/<session>.jsonl`。
//! 文件是逐行 JSON：`user` / `assistant` 记录携带 `message` 内容，另有 `summary`、
//! `custom-title` 等元数据记录；`isSidechain` 的子代理记录、`isMeta` 的系统注入记录与
//! 未知记录类型会被忽略。损坏或截断的行跳过并记入警告。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::jsonl::{
    file_modified_ms, is_safe_session_id, parse_jsonl_full, parse_jsonl_prefix, read_full_text,
    read_prefix_text, record_timestamp_ms, tool_content_text, MAX_SCAN_PREFIX_BYTES,
};
use super::{
    assistant_message, stop_reason, tool_result_message, truncate_chars, user_message,
    EntryBuilder, LoadOutcome, ParsedSession, RawSession, ScanOutcome, SourceScan,
};
use crate::config::models::ApiProtocol;
use crate::error::{AppError, AppResult};
use crate::llm::{AssistantContentPart, TokenUsage};

const SOURCE_LABEL: &str = "Claude Code";

pub(super) fn scan(limit: usize) -> AppResult<ScanOutcome> {
    let Some(root) = projects_root() else {
        return Ok(empty_outcome(None));
    };
    scan_from_root(&root, limit)
}

pub(super) fn load(id: &str) -> AppResult<LoadOutcome> {
    if !is_safe_session_id(id) {
        return Err(AppError::InvalidArg(
            "Invalid Claude Code session id".into(),
        ));
    }
    let root = projects_root()
        .ok_or_else(|| AppError::NotFound("Claude Code session directory was not found".into()))?;
    load_from_root(&root, id)
}

fn empty_outcome(root: Option<PathBuf>) -> ScanOutcome {
    ScanOutcome {
        source: SourceScan {
            root,
            error: None,
            sessions: Vec::new(),
        },
        warnings: Vec::new(),
    }
}

fn config_root() -> Option<PathBuf> {
    for key in ["PRAGENT_CLAUDE_DIR", "CLAUDE_CONFIG_DIR"] {
        if let Ok(value) = std::env::var(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(PathBuf::from(trimmed));
            }
        }
    }
    dirs::home_dir().map(|home| home.join(".claude"))
}

fn projects_root() -> Option<PathBuf> {
    config_root().map(|root| root.join("projects"))
}

fn is_jsonl(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("jsonl"))
}

fn scan_from_root(root: &Path, limit: usize) -> AppResult<ScanOutcome> {
    if !root.is_dir() {
        return Ok(empty_outcome(Some(root.to_path_buf())));
    }
    let mut files = Vec::new();
    if let Ok(projects) = std::fs::read_dir(root) {
        for project in projects.flatten() {
            let project_dir = project.path();
            if !project_dir.is_dir() {
                continue;
            }
            let Ok(entries) = std::fs::read_dir(&project_dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file() && is_jsonl(&path) {
                    files.push((file_modified_ms(&path), path));
                }
            }
        }
    }
    files.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));
    let mut sessions = Vec::new();
    let mut warnings = Vec::new();
    for (modified, path) in files {
        if sessions.len() >= limit {
            break;
        }
        if let Ok(Some((session, file_warnings))) = prefix_summary(&path, modified) {
            for warning in file_warnings {
                warnings.push(format!("{}: {warning}", session.id));
            }
            sessions.push(session);
        }
    }
    Ok(ScanOutcome {
        source: SourceScan {
            root: Some(root.to_path_buf()),
            error: None,
            sessions,
        },
        warnings,
    })
}

fn file_stem_id(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?.trim();
    is_safe_session_id(stem).then(|| stem.to_string())
}

fn prefix_summary(path: &Path, modified: i64) -> AppResult<Option<(RawSession, Vec<String>)>> {
    let Some(stem) = file_stem_id(path) else {
        return Ok(None);
    };
    let text = read_prefix_text(path, MAX_SCAN_PREFIX_BYTES, SOURCE_LABEL)?;
    let set = parse_jsonl_prefix(&text);
    let (meta, events) = parse_records(&set.records, modified);
    let cwd = meta.cwd.clone().unwrap_or_default();
    if cwd.trim().is_empty() {
        return Ok(None);
    }
    let id = meta
        .session_id
        .as_deref()
        .filter(|value| is_safe_session_id(value))
        .map(ToString::to_string)
        .unwrap_or(stem);
    let mut message_count = 0usize;
    let mut preview = String::new();
    for event in &events {
        match event {
            ClaudeEvent::User { text, .. } => {
                message_count += 1;
                if preview.is_empty() {
                    preview = text.clone();
                }
            }
            ClaudeEvent::Assistant { .. } => message_count += 1,
            ClaudeEvent::ToolResults { .. } => {}
        }
    }
    if message_count == 0 {
        return Ok(None);
    }
    let title = if meta.title_priority > 0 {
        meta.title.trim().to_string()
    } else {
        String::new()
    };
    Ok(Some((
        RawSession {
            id,
            title,
            cwd,
            updated_at_ms: meta.last_timestamp.unwrap_or(modified),
            message_count,
            preview,
            is_child: false,
        },
        set.warnings,
    )))
}

fn load_from_root(root: &Path, id: &str) -> AppResult<LoadOutcome> {
    if !root.is_dir() {
        return Err(AppError::NotFound(format!(
            "Claude Code session not found: {id}"
        )));
    }
    let file = find_session_file(root, id)
        .ok_or_else(|| AppError::NotFound(format!("Claude Code session not found: {id}")))?;
    let (parsed, warnings) = load_file(&file, id)?;
    Ok(LoadOutcome {
        parsed,
        warnings: warnings
            .into_iter()
            .map(|warning| format!("{id}: {warning}"))
            .collect(),
    })
}

fn find_session_file(root: &Path, id: &str) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    let projects = std::fs::read_dir(root).ok()?;
    for project in projects.flatten() {
        let project_dir = project.path();
        if !project_dir.is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&project_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() || !is_jsonl(&path) {
                continue;
            }
            if path.file_stem().and_then(|stem| stem.to_str()) == Some(id) {
                return Some(path);
            }
            candidates.push(path);
        }
    }
    // 文件名与 sessionId 不一致时，退回到读取文件前缀进行匹配。
    for path in candidates {
        if let Ok(text) = read_prefix_text(&path, 64 * 1024, SOURCE_LABEL) {
            let set = parse_jsonl_prefix(&text);
            if prefix_session_id(&set.records).as_deref() == Some(id) {
                return Some(path);
            }
        }
    }
    None
}

fn prefix_session_id(records: &[Value]) -> Option<String> {
    records.iter().find_map(|record| {
        record["sessionId"]
            .as_str()
            .map(str::trim)
            .filter(|value| is_safe_session_id(value))
            .map(ToString::to_string)
    })
}

fn load_file(path: &Path, id: &str) -> AppResult<(ParsedSession, Vec<String>)> {
    let modified = file_modified_ms(path);
    let text = read_full_text(path, SOURCE_LABEL)?;
    let set = parse_jsonl_full(&text)?;
    let (meta, events) = parse_records(&set.records, modified);
    let cwd = meta.cwd.clone().unwrap_or_default();
    if cwd.trim().is_empty() {
        return Err(AppError::Session(format!(
            "Claude Code session has no workspace path: {id}"
        )));
    }
    if events.is_empty() {
        return Err(AppError::Session(format!(
            "Claude Code session has no importable messages: {id}"
        )));
    }
    let parsed = build_parsed(meta, events);
    Ok((parsed, set.warnings))
}

struct ClaudeMeta {
    cwd: Option<String>,
    session_id: Option<String>,
    title: String,
    title_priority: u8,
    first_timestamp: Option<i64>,
    last_timestamp: Option<i64>,
}

enum ClaudeEvent {
    User {
        hint: String,
        text: String,
        timestamp: i64,
    },
    Assistant {
        hint: String,
        content: Vec<AssistantContentPart>,
        model: String,
        usage: Option<TokenUsage>,
        stop: crate::llm::StopReason,
        timestamp: i64,
    },
    ToolResults {
        timestamp: i64,
        results: Vec<ClaudeToolResult>,
    },
}

struct ClaudeToolResult {
    call_id: String,
    text: String,
    is_error: bool,
}

fn parse_records(records: &[Value], fallback_ms: i64) -> (ClaudeMeta, Vec<ClaudeEvent>) {
    let mut meta = ClaudeMeta {
        cwd: None,
        session_id: None,
        title: String::new(),
        title_priority: 0,
        first_timestamp: None,
        last_timestamp: None,
    };
    let mut events = Vec::new();
    let mut last_timestamp = fallback_ms;

    for (index, record) in records.iter().enumerate() {
        let timestamp = record_timestamp_ms(record, last_timestamp);
        last_timestamp = timestamp;
        if meta.first_timestamp.is_none() {
            meta.first_timestamp = Some(timestamp);
        }
        meta.last_timestamp = Some(timestamp);

        if meta.cwd.is_none() {
            if let Some(cwd) = record["cwd"]
                .as_str()
                .map(str::trim)
                .filter(|v| !v.is_empty())
            {
                meta.cwd = Some(cwd.to_string());
            }
        }
        if meta.session_id.is_none() {
            if let Some(session_id) = record["sessionId"]
                .as_str()
                .map(str::trim)
                .filter(|value| is_safe_session_id(value))
            {
                meta.session_id = Some(session_id.to_string());
            }
        }

        match record["type"].as_str() {
            Some("summary") => {
                if meta.title_priority < 1 {
                    if let Some(summary) = record["summary"]
                        .as_str()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                    {
                        meta.title = summary.to_string();
                        meta.title_priority = 1;
                    }
                }
                continue;
            }
            Some("custom-title") => {
                if let Some(title) = record["customTitle"]
                    .as_str()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    meta.title = title.to_string();
                    meta.title_priority = 2;
                }
                continue;
            }
            Some("user") | Some("assistant") => {}
            _ => continue,
        }

        if record["isSidechain"].as_bool() == Some(true)
            || record["isMeta"].as_bool() == Some(true)
            || record["isCompactSummary"].as_bool() == Some(true)
            || record["isApiErrorMessage"].as_bool() == Some(true)
        {
            continue;
        }

        let hint = record_hint(record, index);
        match record["type"].as_str() {
            Some("user") => parse_user_record(record, &hint, timestamp, &mut events),
            Some("assistant") => parse_assistant_record(record, &hint, timestamp, &mut events),
            _ => {}
        }
    }
    (meta, events)
}

fn record_hint(record: &Value, index: usize) -> String {
    record["uuid"]
        .as_str()
        .or_else(|| record["message"]["id"].as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("line-{}", index + 1))
}

fn parse_user_record(record: &Value, hint: &str, timestamp: i64, events: &mut Vec<ClaudeEvent>) {
    let mut texts = Vec::new();
    let mut results = Vec::new();
    match &record["message"]["content"] {
        Value::String(text) => {
            if let Some(text) = non_empty_trimmed(text) {
                texts.push(text);
            }
        }
        Value::Array(blocks) => {
            for block in blocks {
                match block["type"].as_str() {
                    Some("text") | Some("input_text") => {
                        if let Some(text) = block["text"].as_str().and_then(non_empty_trimmed) {
                            texts.push(text);
                        }
                    }
                    Some("tool_result") => {
                        let Some(call_id) = block["tool_use_id"]
                            .as_str()
                            .or_else(|| block["toolUseId"].as_str())
                            .or_else(|| block["tool_call_id"].as_str())
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                        else {
                            continue;
                        };
                        let text = tool_content_text(&block["content"]);
                        let is_error = block["is_error"]
                            .as_bool()
                            .or_else(|| block["isError"].as_bool())
                            .unwrap_or(false);
                        results.push(ClaudeToolResult {
                            call_id: call_id.to_string(),
                            text,
                            is_error,
                        });
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    if !texts.is_empty() {
        events.push(ClaudeEvent::User {
            hint: format!("user-{hint}"),
            text: texts.join("\n"),
            timestamp,
        });
    }
    if !results.is_empty() {
        events.push(ClaudeEvent::ToolResults { timestamp, results });
    }
}

fn parse_assistant_record(
    record: &Value,
    hint: &str,
    timestamp: i64,
    events: &mut Vec<ClaudeEvent>,
) {
    let message = &record["message"];
    let mut content = Vec::new();
    match &message["content"] {
        Value::String(text) => {
            if let Some(text) = non_empty_trimmed(text) {
                content.push(AssistantContentPart::Text { text });
            }
        }
        Value::Array(blocks) => {
            for block in blocks {
                match block["type"].as_str() {
                    Some("text") | Some("output_text") => {
                        if let Some(text) = block["text"].as_str().and_then(non_empty_trimmed) {
                            content.push(AssistantContentPart::Text { text });
                        }
                    }
                    Some("thinking") | Some("reasoning") => {
                        let thinking = block["thinking"]
                            .as_str()
                            .or_else(|| block["text"].as_str())
                            .and_then(non_empty_trimmed);
                        if let Some(thinking) = thinking {
                            let signature = block["signature"]
                                .as_str()
                                .or_else(|| block["thinkingSignature"].as_str())
                                .map(str::trim)
                                .filter(|value| !value.is_empty())
                                .map(ToString::to_string);
                            content.push(AssistantContentPart::Thinking {
                                thinking,
                                thinking_signature: signature,
                            });
                        }
                    }
                    Some("tool_use") => {
                        let Some(call_id) = block["id"]
                            .as_str()
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                        else {
                            continue;
                        };
                        let name = block["name"].as_str().unwrap_or("tool").to_string();
                        let arguments = match block.get("input") {
                            Some(input) if !input.is_null() => input.clone(),
                            _ => block
                                .get("arguments")
                                .filter(|value| !value.is_null())
                                .cloned()
                                .unwrap_or_else(|| Value::Object(Default::default())),
                        };
                        content.push(AssistantContentPart::ToolCall {
                            id: call_id.to_string(),
                            name,
                            arguments,
                        });
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    if content.is_empty() {
        return;
    }
    let model = message["model"].as_str().unwrap_or("").to_string();
    let usage = claude_usage(&message["usage"]);
    let stop = stop_reason(message["stop_reason"].as_str());
    events.push(ClaudeEvent::Assistant {
        hint: format!("assistant-{hint}"),
        content,
        model,
        usage,
        stop,
        timestamp,
    });
}

fn non_empty_trimmed(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn claude_usage(value: &Value) -> Option<TokenUsage> {
    let input = value["input_tokens"]
        .as_u64()
        .or_else(|| value["inputTokens"].as_u64())
        .unwrap_or(0);
    let output = value["output_tokens"]
        .as_u64()
        .or_else(|| value["outputTokens"].as_u64())
        .unwrap_or(0);
    let cache_read = value["cache_read_input_tokens"]
        .as_u64()
        .or_else(|| value["cacheReadInputTokens"].as_u64())
        .unwrap_or(0);
    let cache_write = value["cache_creation_input_tokens"]
        .as_u64()
        .or_else(|| value["cacheCreationInputTokens"].as_u64())
        .unwrap_or(0);
    if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }
    Some(TokenUsage {
        input,
        output,
        cache_read,
        cache_write,
        total_tokens: input
            .saturating_add(output)
            .saturating_add(cache_read)
            .saturating_add(cache_write),
        duration_ms: None,
        ttft_ms: None,
    })
}

fn build_parsed(meta: ClaudeMeta, events: Vec<ClaudeEvent>) -> ParsedSession {
    let cwd = meta.cwd.unwrap_or_default();
    let first_user = events
        .iter()
        .find_map(|event| match event {
            ClaudeEvent::User { text, .. } => Some(text.clone()),
            _ => None,
        })
        .unwrap_or_default();
    let title = if !meta.title.trim().is_empty() {
        truncate_chars(meta.title.trim(), 120)
    } else if !first_user.trim().is_empty() {
        truncate_chars(first_user.trim(), 48)
    } else {
        "Claude Code session".to_string()
    };
    let started_at = meta.first_timestamp.unwrap_or_default();
    let mut builder = EntryBuilder::new(&title, started_at);
    let mut call_names: HashMap<String, String> = HashMap::new();

    for event in events {
        match event {
            ClaudeEvent::User {
                hint,
                text,
                timestamp,
            } => {
                builder.push(&hint, timestamp, user_message(text, timestamp));
            }
            ClaudeEvent::Assistant {
                hint,
                content,
                model,
                usage,
                stop,
                timestamp,
            } => {
                for part in &content {
                    if let AssistantContentPart::ToolCall { id, name, .. } = part {
                        call_names.insert(id.clone(), name.clone());
                    }
                }
                builder.push(
                    &hint,
                    timestamp,
                    assistant_message(
                        content,
                        "anthropic".to_string(),
                        model,
                        ApiProtocol::AnthropicMessages,
                        usage,
                        stop,
                        timestamp,
                    ),
                );
            }
            ClaudeEvent::ToolResults { timestamp, results } => {
                for result in results {
                    let tool_name = call_names
                        .get(&result.call_id)
                        .cloned()
                        .unwrap_or_else(|| "tool".to_string());
                    builder.push(
                        &format!("tool-result-{}", result.call_id),
                        timestamp,
                        tool_result_message(
                            result.call_id,
                            tool_name,
                            result.text,
                            result.is_error,
                            timestamp,
                        ),
                    );
                }
            }
        }
    }
    ParsedSession {
        title,
        cwd,
        entries: builder.finish(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write_session(root: &Path, project: &str, filename: &str, lines: &[String]) -> PathBuf {
        let dir = root.join(project);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(filename);
        std::fs::write(&path, lines.join("\n")).unwrap();
        path
    }

    fn fixture_lines() -> Vec<String> {
        vec![
            json!({
                "type": "summary",
                "summary": "Claude summary title",
                "leafUuid": "u2"
            })
            .to_string(),
            json!({
                "type": "user",
                "uuid": "u1",
                "sessionId": "11111111-1111-1111-1111-111111111111",
                "cwd": r"C:\work",
                "timestamp": "2025-01-02T03:04:05.000Z",
                "message": {"role": "user", "content": "hello from Claude"}
            })
            .to_string(),
            json!({
                "type": "assistant",
                "uuid": "u2",
                "sessionId": "11111111-1111-1111-1111-111111111111",
                "cwd": r"C:\work",
                "timestamp": "2025-01-02T03:04:06.000Z",
                "message": {
                    "id": "msg-1",
                    "role": "assistant",
                    "model": "claude-sonnet-4",
                    "stop_reason": "tool_use",
                    "content": [
                        {"type": "thinking", "thinking": "check files", "signature": "sig-1"},
                        {"type": "text", "text": "Let me read it."},
                        {"type": "tool_use", "id": "toolu-1", "name": "Read", "input": {"path": "README.md"}}
                    ],
                    "usage": {
                        "input_tokens": 10,
                        "output_tokens": 20,
                        "cache_read_input_tokens": 5,
                        "cache_creation_input_tokens": 2
                    }
                }
            })
            .to_string(),
            "this is not json".to_string(),
            json!({
                "type": "user",
                "uuid": "u3",
                "sessionId": "11111111-1111-1111-1111-111111111111",
                "cwd": r"C:\work",
                "timestamp": "2025-01-02T03:04:07.000Z",
                "message": {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "toolu-1",
                            "content": [{"type": "text", "text": "file body"}],
                            "is_error": false
                        }
                    ]
                }
            })
            .to_string(),
            json!({
                "type": "assistant",
                "uuid": "u-sidechain",
                "isSidechain": true,
                "cwd": r"C:\work",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "internal sidechain noise"}]
                }
            })
            .to_string(),
        ]
    }

    #[test]
    fn claude_scan_and_load_keep_messages_and_tool_pairs() {
        let root =
            std::env::temp_dir().join(format!("pragent-claude-import-{}", uuid::Uuid::new_v4()));
        let projects = root.join("projects");
        let id = "11111111-1111-1111-1111-111111111111";
        let _path = write_session(
            &projects,
            "C--work",
            &format!("{id}.jsonl"),
            &fixture_lines(),
        );

        let scan = scan_from_root(&projects, 10).unwrap();
        assert_eq!(scan.source.sessions.len(), 1);
        let session = &scan.source.sessions[0];
        assert_eq!(session.id, id);
        assert_eq!(session.cwd, r"C:\work");
        assert_eq!(session.title, "Claude summary title");
        assert_eq!(session.preview, "hello from Claude");
        assert_eq!(session.message_count, 2);
        assert_eq!(session.updated_at_ms, 1_735_787_047_000);
        assert!(
            scan.warnings.iter().any(|w| w.contains("line 4")),
            "{:?}",
            scan.warnings
        );

        let outcome = load_from_root(&projects, id).unwrap();
        assert_eq!(outcome.parsed.title, "Claude summary title");
        assert_eq!(outcome.parsed.cwd, r"C:\work");
        assert!(
            outcome.warnings.iter().any(|w| w.contains("line 4")),
            "{:?}",
            outcome.warnings
        );
        let values: Vec<_> = outcome
            .parsed
            .entries
            .iter()
            .map(|entry| serde_json::to_value(&entry.payload).unwrap())
            .collect();
        assert_eq!(values[0]["type"], "session_info");
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "user"
                && value["message"]["content"][0]["text"] == "hello from Claude"
        }));
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "assistant"
                && value["message"]["content"].as_array().is_some_and(|parts| {
                    parts
                        .iter()
                        .any(|part| part["type"] == "thinking" && part["thinking"] == "check files")
                        && parts
                            .iter()
                            .any(|part| part["type"] == "toolCall" && part["name"] == "Read")
                })
        }));
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "toolResult"
                && value["message"]["toolCallId"] == "toolu-1"
                && value["message"]["toolName"] == "Read"
                && value["message"]["content"][0]["text"] == "file body"
        }));
        assert!(!values
            .iter()
            .any(|value| value.to_string().contains("sidechain noise")));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn claude_find_by_session_id_and_limit_and_truncated_tail() {
        let root = std::env::temp_dir().join(format!(
            "pragent-claude-import-edge-{}",
            uuid::Uuid::new_v4()
        ));
        let projects = root.join("projects");
        let id = "11111111-1111-1111-1111-111111111111";
        let mut lines = fixture_lines();
        let last = lines.len() - 1;
        lines[last] = "{\"type\":\"assistant\",\"message\":{\"content\":[".to_string();
        let path = write_session(&projects, "proj-a", "renamed-file.jsonl", &lines);
        assert!(find_session_file(&projects, id).as_deref() == Some(path.as_path()));

        let outcome = load_from_root(&projects, id).unwrap();
        assert!(outcome
            .warnings
            .iter()
            .any(|warning| warning.contains("possibly a truncated final line")));

        // 另一个项目里更新的会话应排在前面，limit=1 只返回它。
        let other = json!({
            "type": "user",
            "uuid": "o1",
            "sessionId": "33333333-3333-3333-3333-333333333333",
            "cwd": r"D:\other",
            "timestamp": "2025-01-03T00:00:00.000Z",
            "message": {"role": "user", "content": "newer"}
        })
        .to_string();
        // 手动设置比文件 A 更新的修改时间。
        std::thread::sleep(std::time::Duration::from_millis(20));
        write_session(&projects, "proj-b", "other.jsonl", &[other]);
        let scan = scan_from_root(&projects, 1).unwrap();
        assert_eq!(scan.source.sessions.len(), 1);
        assert_eq!(
            scan.source.sessions[0].id,
            "33333333-3333-3333-3333-333333333333"
        );
        let none = scan_from_root(&root.join("missing"), 10).unwrap();
        assert!(none.source.root.is_some());
        assert!(none.source.sessions.is_empty());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn claude_scan_and_load_skip_sessions_without_cwd() {
        let root = std::env::temp_dir().join(format!(
            "pragent-claude-import-nocwd-{}",
            uuid::Uuid::new_v4()
        ));
        let projects = root.join("projects");
        let lines = vec![json!({
            "type": "user",
            "uuid": "u1",
            "sessionId": "44444444-4444-4444-4444-444444444444",
            "message": {"role": "user", "content": "no workspace"}
        })
        .to_string()];
        write_session(
            &projects,
            "unknown",
            "44444444-4444-4444-4444-444444444444.jsonl",
            &lines,
        );
        let scan = scan_from_root(&projects, 10).unwrap();
        assert!(scan.source.sessions.is_empty());
        let err = load_from_root(&projects, "44444444-4444-4444-4444-444444444444")
            .err()
            .unwrap();
        assert!(err.to_string().contains("workspace path"), "{err}");
        let _ = std::fs::remove_dir_all(root);
    }
}
