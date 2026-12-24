//! Codex CLI 适配器：只读扫描 `~/.codex/sessions/**/*.jsonl`。
//!
//! Codex 配置目录按 `PRAGENT_CODEX_DIR`、`CODEX_HOME`、`~/.codex` 顺序解析。
//! 文件是一个 `session_meta` 头加若干事件行：对话内容主要位于 `response_item`
//!（`message`、`reasoning`、`function_call`、`function_call_output` 等），
//! `event_msg` 中的 `user_message` / `agent_message` 只作为缺少 `response_item`
//! 时的后备。未知记录类型、参数异常的行会被忽略，损坏行跳过并记入警告。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::jsonl::{
    file_modified_ms, is_safe_session_id, parse_jsonl_full, parse_jsonl_prefix,
    parse_timestamp_value, read_full_text, read_prefix_text, tool_content_text,
    MAX_SCAN_PREFIX_BYTES,
};
use super::{
    assistant_message, tool_result_message, truncate_chars, user_message, EntryBuilder,
    LoadOutcome, ParsedSession, RawSession, ScanOutcome, SourceScan,
};
use crate::config::models::ApiProtocol;
use crate::error::{AppError, AppResult};
use crate::llm::{AssistantContentPart, StopReason};

const SOURCE_LABEL: &str = "Codex";
const MAX_SCAN_DEPTH: usize = 8;
const MAX_SCAN_FILES: usize = 20_000;

pub(super) fn scan(limit: usize) -> AppResult<ScanOutcome> {
    let Some(root) = sessions_root() else {
        return Ok(empty_outcome(None));
    };
    scan_from_root(&root, limit)
}

pub(super) fn load(id: &str) -> AppResult<LoadOutcome> {
    if !is_safe_session_id(id) {
        return Err(AppError::InvalidArg("Invalid Codex session id".into()));
    }
    let root = sessions_root()
        .ok_or_else(|| AppError::NotFound("Codex session directory was not found".into()))?;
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

fn codex_home() -> Option<PathBuf> {
    for key in ["PRAGENT_CODEX_DIR", "CODEX_HOME"] {
        if let Ok(value) = std::env::var(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(PathBuf::from(trimmed));
            }
        }
    }
    dirs::home_dir().map(|home| home.join(".codex"))
}

fn sessions_root() -> Option<PathBuf> {
    codex_home().map(|home| home.join("sessions"))
}

fn is_jsonl(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("jsonl"))
}

fn collect_jsonl(dir: &Path, depth: usize, files: &mut Vec<(i64, PathBuf)>) {
    if depth == 0 || files.len() >= MAX_SCAN_FILES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if files.len() >= MAX_SCAN_FILES {
            return;
        }
        let path = entry.path();
        if path.is_dir() {
            collect_jsonl(&path, depth - 1, files);
        } else if path.is_file() && is_jsonl(&path) {
            files.push((file_modified_ms(&path), path));
        }
    }
}

fn scan_from_root(root: &Path, limit: usize) -> AppResult<ScanOutcome> {
    if !root.is_dir() {
        return Ok(empty_outcome(Some(root.to_path_buf())));
    }
    let mut files = Vec::new();
    collect_jsonl(root, MAX_SCAN_DEPTH, &mut files);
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

fn prefix_session_id(records: &[Value]) -> Option<String> {
    records.iter().find_map(|record| {
        if record["type"].as_str() != Some("session_meta") {
            return None;
        }
        record["payload"]["id"]
            .as_str()
            .or_else(|| record["id"].as_str())
            .map(str::trim)
            .filter(|value| is_safe_session_id(value))
            .map(ToString::to_string)
    })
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
            CodexEvent::User { text, .. } => {
                message_count += 1;
                if preview.is_empty() {
                    preview = text.clone();
                }
            }
            CodexEvent::Assistant { .. } => message_count += 1,
            CodexEvent::ToolResult { .. } => {}
        }
    }
    if message_count == 0 {
        return Ok(None);
    }
    Ok(Some((
        RawSession {
            id,
            title: meta.title.trim().to_string(),
            cwd,
            updated_at_ms: meta.last_timestamp.unwrap_or(modified),
            message_count,
            preview,
            is_child: meta.is_child,
        },
        set.warnings,
    )))
}

fn load_from_root(root: &Path, id: &str) -> AppResult<LoadOutcome> {
    if !root.is_dir() {
        return Err(AppError::NotFound(format!("Codex session not found: {id}")));
    }
    let file = find_session_file(root, id)
        .ok_or_else(|| AppError::NotFound(format!("Codex session not found: {id}")))?;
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
    let mut files = Vec::new();
    collect_jsonl(root, MAX_SCAN_DEPTH, &mut files);
    let suffix = format!("-{id}");
    for (_, path) in &files {
        let Some(stem) = path.file_stem().and_then(|stem| stem.to_str()) else {
            continue;
        };
        if stem == id || stem.ends_with(&suffix) {
            return Some(path.clone());
        }
    }
    // 文件名与 session_meta.id 不一致时，退回到读取文件前缀匹配。
    for (_, path) in files {
        if let Ok(text) = read_prefix_text(&path, 64 * 1024, SOURCE_LABEL) {
            let set = parse_jsonl_prefix(&text);
            if prefix_session_id(&set.records).as_deref() == Some(id) {
                return Some(path);
            }
        }
    }
    None
}

fn load_file(path: &Path, id: &str) -> AppResult<(ParsedSession, Vec<String>)> {
    let modified = file_modified_ms(path);
    let text = read_full_text(path, SOURCE_LABEL)?;
    let set = parse_jsonl_full(&text)?;
    let (meta, events) = parse_records(&set.records, modified);
    let cwd = meta.cwd.clone().unwrap_or_default();
    if cwd.trim().is_empty() {
        return Err(AppError::Session(format!(
            "Codex session has no workspace path: {id}"
        )));
    }
    if events.is_empty() {
        return Err(AppError::Session(format!(
            "Codex session has no importable messages: {id}"
        )));
    }
    let parsed = build_parsed(meta, events);
    Ok((parsed, set.warnings))
}

struct CodexMeta {
    cwd: Option<String>,
    session_id: Option<String>,
    model: String,
    title: String,
    is_child: bool,
    first_timestamp: Option<i64>,
    last_timestamp: Option<i64>,
}

enum CodexEvent {
    User {
        hint: String,
        text: String,
        timestamp: i64,
    },
    Assistant {
        hint: String,
        content: Vec<AssistantContentPart>,
        stop: StopReason,
        timestamp: i64,
    },
    ToolResult {
        timestamp: i64,
        call_id: String,
        text: String,
        is_error: bool,
    },
}

struct CodexToolCall {
    call_id: String,
    name: String,
    arguments: Value,
}

fn parse_records(records: &[Value], fallback_ms: i64) -> (CodexMeta, Vec<CodexEvent>) {
    let mut meta = CodexMeta {
        cwd: None,
        session_id: None,
        model: String::new(),
        title: String::new(),
        is_child: false,
        first_timestamp: None,
        last_timestamp: None,
    };
    let mut primary = Vec::new();
    let mut fallback = Vec::new();
    let mut last_timestamp = fallback_ms;

    for (index, record) in records.iter().enumerate() {
        let payload = &record["payload"];
        let timestamp = record
            .get("timestamp")
            .and_then(parse_timestamp_value)
            .or_else(|| payload.get("timestamp").and_then(parse_timestamp_value))
            .unwrap_or(last_timestamp);
        last_timestamp = timestamp;
        if meta.first_timestamp.is_none() {
            meta.first_timestamp = Some(timestamp);
        }
        meta.last_timestamp = Some(timestamp);

        if meta.cwd.is_none() {
            let cwd = record["cwd"]
                .as_str()
                .or_else(|| payload["cwd"].as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty());
            if let Some(cwd) = cwd {
                meta.cwd = Some(cwd.to_string());
            }
        }

        match record["type"].as_str() {
            Some("session_meta") => {
                if meta.session_id.is_none() {
                    let id = payload["id"]
                        .as_str()
                        .or_else(|| record["id"].as_str())
                        .map(str::trim)
                        .filter(|value| is_safe_session_id(value));
                    if let Some(id) = id {
                        meta.session_id = Some(id.to_string());
                    }
                }
                if meta.title.is_empty() {
                    if let Some(title) = payload["title"]
                        .as_str()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                    {
                        meta.title = title.to_string();
                    }
                }
                if meta.model.is_empty() {
                    if let Some(model) = payload["model"]
                        .as_str()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                    {
                        meta.model = model.to_string();
                    }
                }
                let forked = payload["forked_from_id"]
                    .as_str()
                    .or_else(|| payload["parent_session_id"].as_str())
                    .is_some_and(|value| !value.trim().is_empty());
                if forked {
                    meta.is_child = true;
                }
            }
            Some("turn_context") => {
                if meta.model.is_empty() {
                    if let Some(model) = payload["model"]
                        .as_str()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                    {
                        meta.model = model.to_string();
                    }
                }
            }
            Some("response_item") => match payload["type"].as_str() {
                Some("message") => {
                    parse_message_item(payload, index, timestamp, &mut primary);
                }
                Some("function_call") => {
                    if let Some(call) = tool_call_from_item(payload, "function_call") {
                        primary.push(CodexEvent::Assistant {
                            hint: format!("assistant-{}", call.call_id),
                            content: vec![AssistantContentPart::ToolCall {
                                id: call.call_id,
                                name: call.name,
                                arguments: call.arguments,
                            }],
                            stop: StopReason::ToolUse,
                            timestamp,
                        });
                    }
                }
                Some("custom_tool_call") => {
                    if let Some(call) = tool_call_from_item(payload, "custom_tool_call") {
                        primary.push(CodexEvent::Assistant {
                            hint: format!("assistant-{}", call.call_id),
                            content: vec![AssistantContentPart::ToolCall {
                                id: call.call_id,
                                name: call.name,
                                arguments: call.arguments,
                            }],
                            stop: StopReason::ToolUse,
                            timestamp,
                        });
                    }
                }
                Some("local_shell_call") => {
                    if let Some(call) = tool_call_from_item(payload, "local_shell_call") {
                        primary.push(CodexEvent::Assistant {
                            hint: format!("assistant-{}", call.call_id),
                            content: vec![AssistantContentPart::ToolCall {
                                id: call.call_id,
                                name: call.name,
                                arguments: call.arguments,
                            }],
                            stop: StopReason::ToolUse,
                            timestamp,
                        });
                    }
                }
                Some("reasoning") => {
                    parse_reasoning_item(payload, index, timestamp, &mut primary);
                }
                Some(
                    "function_call_output" | "custom_tool_call_output" | "local_shell_call_output",
                ) => {
                    parse_tool_output_item(payload, timestamp, &mut primary);
                }
                _ => {}
            },
            Some("event_msg") => match payload["type"].as_str() {
                Some("user_message") => {
                    if let Some(text) = payload["message"]
                        .as_str()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                    {
                        fallback.push(CodexEvent::User {
                            hint: format!("user-event-{}", index + 1),
                            text: text.to_string(),
                            timestamp,
                        });
                    }
                }
                Some("agent_message") => {
                    if let Some(text) = payload["message"]
                        .as_str()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                    {
                        fallback.push(CodexEvent::Assistant {
                            hint: format!("assistant-event-{}", index + 1),
                            content: vec![AssistantContentPart::Text {
                                text: text.to_string(),
                            }],
                            stop: StopReason::Stop,
                            timestamp,
                        });
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }

    let events = if primary.is_empty() {
        fallback
    } else {
        primary
    };
    (meta, events)
}

fn parse_message_item(payload: &Value, index: usize, timestamp: i64, events: &mut Vec<CodexEvent>) {
    let role = payload["role"].as_str().unwrap_or("");
    if role != "user" && role != "assistant" {
        return;
    }
    let hint = payload["id"]
        .as_str()
        .or_else(|| payload["uuid"].as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("line-{}", index + 1));

    let mut texts = Vec::new();
    match &payload["content"] {
        Value::String(text) => {
            if !text.trim().is_empty() {
                texts.push(text.trim().to_string());
            }
        }
        Value::Array(blocks) => {
            for block in blocks {
                match block["type"].as_str() {
                    Some("input_text") | Some("output_text") | Some("text") => {
                        if let Some(text) = block["text"]
                            .as_str()
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                        {
                            texts.push(text.to_string());
                        }
                    }
                    Some("refusal") => {
                        if let Some(text) = block["refusal"]
                            .as_str()
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                        {
                            texts.push(text.to_string());
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    if texts.is_empty() {
        return;
    }
    if role == "user" {
        events.push(CodexEvent::User {
            hint: format!("user-{hint}"),
            text: texts.join("\n"),
            timestamp,
        });
    } else {
        events.push(CodexEvent::Assistant {
            hint: format!("assistant-{hint}"),
            content: texts
                .into_iter()
                .map(|text| AssistantContentPart::Text { text })
                .collect(),
            stop: StopReason::Stop,
            timestamp,
        });
    }
}

fn tool_arguments(value: &Value) -> Value {
    match value {
        Value::String(text) => serde_json::from_str(text).unwrap_or_else(|_| value.clone()),
        Value::Null => json!({}),
        other => other.clone(),
    }
}

fn call_id_from_item(payload: &Value) -> Option<String> {
    payload["call_id"]
        .as_str()
        .or_else(|| payload["id"].as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
}

fn tool_call_from_item(payload: &Value, item_type: &str) -> Option<CodexToolCall> {
    let call_id = call_id_from_item(payload)?;
    let (name, arguments) = if item_type == "local_shell_call" {
        let arguments = match payload.get("action") {
            Some(action) if !action.is_null() => action.clone(),
            _ => payload["command"].clone(),
        };
        ("local_shell".to_string(), tool_arguments(&arguments))
    } else if item_type == "custom_tool_call" {
        (
            payload["name"].as_str().unwrap_or("tool").to_string(),
            tool_arguments(payload.get("input").unwrap_or(&payload["arguments"])),
        )
    } else {
        (
            payload["name"].as_str().unwrap_or("tool").to_string(),
            tool_arguments(payload.get("arguments").unwrap_or(&Value::Null)),
        )
    };
    Some(CodexToolCall {
        call_id,
        name,
        arguments,
    })
}

fn parse_reasoning_item(
    payload: &Value,
    index: usize,
    timestamp: i64,
    events: &mut Vec<CodexEvent>,
) {
    let mut texts = Vec::new();
    for key in ["summary", "content"] {
        if let Some(parts) = payload[key].as_array() {
            for part in parts {
                if let Some(text) = part["text"]
                    .as_str()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    texts.push(text.to_string());
                }
            }
        }
    }
    if let Some(text) = payload["text"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        texts.push(text.to_string());
    }
    if texts.is_empty() {
        return;
    }
    let signature = payload["encrypted_content"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string);
    events.push(CodexEvent::Assistant {
        hint: format!("assistant-reasoning-{}", index + 1),
        content: vec![AssistantContentPart::Thinking {
            thinking: texts.join("\n"),
            thinking_signature: signature,
        }],
        stop: StopReason::Stop,
        timestamp,
    });
}

fn parse_tool_output_item(payload: &Value, timestamp: i64, events: &mut Vec<CodexEvent>) {
    let Some(call_id) = call_id_from_item(payload) else {
        return;
    };
    let output = if !payload["output"].is_null() {
        &payload["output"]
    } else {
        &payload["content"]
    };
    let text = tool_content_text(output);
    let is_error = payload["is_error"]
        .as_bool()
        .or_else(|| payload["isError"].as_bool())
        .or_else(|| (payload["status"].as_str() == Some("error")).then_some(true))
        .unwrap_or(false);
    events.push(CodexEvent::ToolResult {
        timestamp,
        call_id,
        text,
        is_error,
    });
}

fn build_parsed(meta: CodexMeta, events: Vec<CodexEvent>) -> ParsedSession {
    let cwd = meta.cwd.unwrap_or_default();
    let first_user = events
        .iter()
        .find_map(|event| match event {
            CodexEvent::User { text, .. } => Some(text.clone()),
            _ => None,
        })
        .unwrap_or_default();
    let title = if !meta.title.trim().is_empty() {
        truncate_chars(meta.title.trim(), 120)
    } else if !first_user.trim().is_empty() {
        truncate_chars(first_user.trim(), 48)
    } else {
        "Codex session".to_string()
    };
    let started_at = meta.first_timestamp.unwrap_or_default();
    let model = meta.model;
    let mut builder = EntryBuilder::new(&title, started_at);
    let mut call_names: HashMap<String, String> = HashMap::new();

    for event in events {
        match event {
            CodexEvent::User {
                hint,
                text,
                timestamp,
            } => {
                builder.push(&hint, timestamp, user_message(text, timestamp));
            }
            CodexEvent::Assistant {
                hint,
                content,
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
                        "openai".to_string(),
                        model.clone(),
                        ApiProtocol::OpenaiResponses,
                        None,
                        stop,
                        timestamp,
                    ),
                );
            }
            CodexEvent::ToolResult {
                timestamp,
                call_id,
                text,
                is_error,
            } => {
                let tool_name = call_names
                    .get(&call_id)
                    .cloned()
                    .unwrap_or_else(|| "tool".to_string());
                builder.push(
                    &format!("tool-result-{call_id}"),
                    timestamp,
                    tool_result_message(call_id, tool_name, text, is_error, timestamp),
                );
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

    fn fixture_lines() -> Vec<String> {
        vec![
            json!({
                "timestamp": "2025-02-01T10:00:00.000Z",
                "type": "session_meta",
                "payload": {
                    "id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
                    "timestamp": "2025-02-01T10:00:00.000Z",
                    "cwd": r"C:\codex-work",
                    "originator": "codex_cli_rs",
                    "cli_version": "1.0.0"
                }
            })
            .to_string(),
            json!({
                "timestamp": "2025-02-01T10:00:00.100Z",
                "type": "turn_context",
                "payload": {"cwd": r"C:\codex-work", "model": "gpt-5-codex"}
            })
            .to_string(),
            json!({
                "timestamp": "2025-02-01T10:00:01.000Z",
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": "hello from Codex"}]
                }
            })
            .to_string(),
            json!({
                "timestamp": "2025-02-01T10:00:01.000Z",
                "type": "event_msg",
                "payload": {"type": "user_message", "message": "duplicate event msg text"}
            })
            .to_string(),
            json!({
                "timestamp": "2025-02-01T10:00:02.000Z",
                "type": "response_item",
                "payload": {
                    "type": "reasoning",
                    "summary": [{"type": "summary_text", "text": "think about shell"}]
                }
            })
            .to_string(),
            json!({
                "timestamp": "2025-02-01T10:00:03.000Z",
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "running a command"}]
                }
            })
            .to_string(),
            json!({
                "timestamp": "2025-02-01T10:00:04.000Z",
                "type": "response_item",
                "payload": {
                    "type": "function_call",
                    "call_id": "call-1",
                    "name": "shell",
                    "arguments": "{\"command\":\"dir\"}"
                }
            })
            .to_string(),
            json!({
                "timestamp": "2025-02-01T10:00:05.000Z",
                "type": "response_item",
                "payload": {
                    "type": "function_call_output",
                    "call_id": "call-1",
                    "output": "file list"
                }
            })
            .to_string(),
        ]
    }

    fn write_session(root: &Path, rel: &str, lines: &[String]) -> PathBuf {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, lines.join("\n")).unwrap();
        path
    }

    #[test]
    fn codex_scan_and_load_keep_messages_and_tool_pairs() {
        let root =
            std::env::temp_dir().join(format!("pragent-codex-import-{}", uuid::Uuid::new_v4()));
        let sessions = root.join("sessions");
        let id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
        let path = write_session(
            &sessions,
            &format!("2025/02/01/rollout-2025-02-01T10-00-00-{id}.jsonl"),
            &fixture_lines(),
        );

        let scan = scan_from_root(&sessions, 10).unwrap();
        assert_eq!(scan.source.sessions.len(), 1);
        let session = &scan.source.sessions[0];
        assert_eq!(session.id, id);
        assert_eq!(session.cwd, r"C:\codex-work");
        assert_eq!(session.preview, "hello from Codex");
        assert_eq!(session.message_count, 4);
        assert!(!session.is_child);
        assert_eq!(session.updated_at_ms, 1_738_404_005_000);
        assert!(scan.warnings.is_empty(), "{:?}", scan.warnings);
        assert!(find_session_file(&sessions, id).as_deref() == Some(path.as_path()));

        let outcome = load_from_root(&sessions, id).unwrap();
        assert_eq!(outcome.parsed.title, "hello from Codex");
        assert_eq!(outcome.parsed.cwd, r"C:\codex-work");
        assert!(outcome.warnings.is_empty(), "{:?}", outcome.warnings);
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
                && value["message"]["content"][0]["text"] == "hello from Codex"
        }));
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "assistant"
                && value["message"]["model"] == "gpt-5-codex"
                && value["message"]["content"].as_array().is_some_and(|parts| {
                    parts.iter().any(|part| {
                        part["type"] == "thinking" && part["thinking"] == "think about shell"
                    })
                })
        }));
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "assistant"
                && value["message"]["model"] == "gpt-5-codex"
                && value["message"]["content"].as_array().is_some_and(|parts| {
                    parts.iter().any(|part| {
                        part["type"] == "toolCall"
                            && part["name"] == "shell"
                            && part["arguments"]["command"] == "dir"
                    })
                })
        }));
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "toolResult"
                && value["message"]["toolCallId"] == "call-1"
                && value["message"]["toolName"] == "shell"
                && value["message"]["content"][0]["text"] == "file list"
        }));
        assert!(!values
            .iter()
            .any(|value| value.to_string().contains("duplicate event msg text")));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn codex_malformed_truncated_lines_warn_and_forked_meta_is_child() {
        let root = std::env::temp_dir().join(format!(
            "pragent-codex-import-truncated-{}",
            uuid::Uuid::new_v4()
        ));
        let sessions = root.join("sessions");
        let id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
        let mut lines = fixture_lines();
        lines[0] = json!({
            "timestamp": "2025-02-01T10:00:00.000Z",
            "type": "session_meta",
            "payload": {
                "id": id,
                "cwd": r"C:\codex-work",
                "forked_from_id": "parent-session-id"
            }
        })
        .to_string();
        lines.push("{not valid json".to_string());
        write_session(&sessions, &format!("2025/02/01/rollout-{id}.jsonl"), &lines);
        let scan = scan_from_root(&sessions, 10).unwrap();
        assert_eq!(scan.source.sessions.len(), 1);
        assert!(scan.source.sessions[0].is_child);
        assert!(
            scan.warnings.iter().any(|w| w.contains("line 9")),
            "{:?}",
            scan.warnings
        );

        let outcome = load_from_root(&sessions, id).unwrap();
        assert!(
            outcome
                .warnings
                .iter()
                .any(|w| w.contains("truncated final line")),
            "{:?}",
            outcome.warnings
        );
        assert_eq!(outcome.parsed.cwd, r"C:\codex-work");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn codex_falls_back_to_event_msg_when_response_items_are_absent() {
        let root = std::env::temp_dir().join(format!(
            "pragent-codex-import-fallback-{}",
            uuid::Uuid::new_v4()
        ));
        let sessions = root.join("sessions");
        let id = "cccccccc-cccc-cccc-cccc-cccccccccccc";
        let lines = vec![
            json!({
                "timestamp": "2025-02-01T10:00:00.000Z",
                "type": "session_meta",
                "payload": {"id": id, "cwd": r"C:\fallback"}
            })
            .to_string(),
            json!({
                "timestamp": "2025-02-01T10:00:01.000Z",
                "type": "event_msg",
                "payload": {"type": "user_message", "message": "fallback question"}
            })
            .to_string(),
            json!({
                "timestamp": "2025-02-01T10:00:02.000Z",
                "type": "event_msg",
                "payload": {"type": "agent_message", "message": "fallback answer"}
            })
            .to_string(),
        ];
        write_session(&sessions, &format!("2025/02/01/rollout-{id}.jsonl"), &lines);
        let outcome = load_from_root(&sessions, id).unwrap();
        assert_eq!(outcome.parsed.title, "fallback question");
        let values: Vec<_> = outcome
            .parsed
            .entries
            .iter()
            .map(|entry| serde_json::to_value(&entry.payload).unwrap())
            .collect();
        assert!(values.iter().any(|value| {
            value["message"]["role"] == "user"
                && value["message"]["content"][0]["text"] == "fallback question"
        }));
        assert!(values.iter().any(|value| {
            value["message"]["role"] == "assistant"
                && value["message"]["content"][0]["text"] == "fallback answer"
        }));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn codex_scan_respects_limit_and_skips_missing_cwd() {
        let root = std::env::temp_dir().join(format!(
            "pragent-codex-import-limit-{}",
            uuid::Uuid::new_v4()
        ));
        let sessions = root.join("sessions");
        let valid = |id: &str, cwd: Option<&str>| {
            let mut payload = json!({"id": id});
            if let Some(cwd) = cwd {
                payload["cwd"] = json!(cwd);
            }
            vec![
                json!({"type": "session_meta", "payload": payload}).to_string(),
                json!({
                    "type": "response_item",
                    "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": format!("hi {id}")}]}
                })
                .to_string(),
            ]
        };
        write_session(
            &sessions,
            "2025/02/02/rollout-eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee.jsonl",
            &valid("eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee", None),
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
        write_session(
            &sessions,
            "2025/02/01/rollout-dddddddd-dddd-dddd-dddd-dddddddddddd.jsonl",
            &valid("dddddddd-dddd-dddd-dddd-dddddddddddd", Some(r"C:\one")),
        );
        let scan = scan_from_root(&sessions, 10).unwrap();
        assert_eq!(scan.source.sessions.len(), 1);
        assert_eq!(
            scan.source.sessions[0].id,
            "dddddddd-dddd-dddd-dddd-dddddddddddd"
        );
        let limited = scan_from_root(&sessions, 1).unwrap();
        assert_eq!(limited.source.sessions.len(), 1);
        let err = load_from_root(&sessions, "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee")
            .err()
            .unwrap();
        assert!(err.to_string().contains("workspace path"), "{err}");
        let _ = std::fs::remove_dir_all(root);
    }
}
