//! 通用 JSONL 适配器：只读扫描 `~/.pragent/import/**/*.jsonl`。
//!
//! 目录可用 `PRAGENT_GENERIC_IMPORT_DIR` 覆盖；会话 id 是文件相对该目录、去掉 `.jsonl`
//! 后缀的路径（例如 `notes/chat.jsonl` 的 id 是 `notes/chat`）。
//!
//! 支持两种 JSONL：
//! 1. PRAgent 原生会话文件（`session` 头 + `SessionLine` 行），可直接重新导入；
//! 2. 简单格式：可选元数据行与消息行：
//!    `{"type":"session","cwd":"/workspace","title":"可选标题"}`
//!    `{"role":"user","content":"你好"}`
//!    `{"role":"assistant","content":[{"type":"text","text":"..."},{"type":"toolCall","id":"c1","name":"Read","arguments":{}}]}`
//!    `{"role":"tool","toolCallId":"c1","toolName":"Read","content":"结果","isError":false}`
//!    `content` 可为字符串或内容块数组（`text` / `thinking` / `toolCall` / `image`）；
//!    每行可选 `timestamp`（ISO-8601 字符串或毫秒/秒数字）。未知字段与未知记录类型会被忽略。

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use super::jsonl::{
    file_modified_ms, parse_jsonl_full, parse_jsonl_prefix, parse_timestamp_value, read_full_text,
    read_prefix_text, tool_content_text, MAX_SCAN_PREFIX_BYTES,
};
use super::{
    api_protocol, assistant_message, stop_reason, tool_result_message, truncate_chars,
    EntryBuilder, LoadOutcome, ParsedSession, RawSession, ScanOutcome, SourceScan,
};
use crate::config::models::ApiProtocol;
use crate::error::{AppError, AppResult};
use crate::llm::{AgentMessage, AssistantContentPart, StopReason, TokenUsage, UserContentPart};
use crate::session::schema::SessionPayload;

const SOURCE_LABEL: &str = "Generic";
const MAX_SCAN_DEPTH: usize = 8;
const MAX_SCAN_FILES: usize = 20_000;

pub(super) fn scan(limit: usize) -> AppResult<ScanOutcome> {
    let Some(root) = generic_root() else {
        return Ok(empty_outcome(None));
    };
    scan_from_root(&root, limit)
}

pub(super) fn load(id: &str) -> AppResult<LoadOutcome> {
    if !is_safe_generic_id(id) {
        return Err(AppError::InvalidArg("Invalid generic session id".into()));
    }
    let root = generic_root().ok_or_else(|| {
        AppError::NotFound("Generic session import directory was not found".into())
    })?;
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

fn generic_root() -> Option<PathBuf> {
    if let Ok(value) = std::env::var("PRAGENT_GENERIC_IMPORT_DIR") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    dirs::home_dir().map(|home| home.join(".pragent").join("import"))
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

fn is_safe_generic_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 240 {
        return false;
    }
    id.split('/').all(|part| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && !part.contains('\\')
            && !part.contains(':')
            && !part.chars().any(|ch| ch.is_control())
    })
}

fn relative_session_id(root: &Path, path: &Path) -> Option<String> {
    let relative = path.strip_prefix(root).ok()?;
    let without_extension = relative.with_extension("");
    let mut parts = Vec::new();
    for component in without_extension.components() {
        match component {
            Component::Normal(value) => parts.push(value.to_str()?.to_string()),
            _ => return None,
        }
    }
    let id = parts.join("/");
    is_safe_generic_id(&id).then_some(id)
}

fn path_for_id(root: &Path, id: &str) -> Option<PathBuf> {
    if !is_safe_generic_id(id) {
        return None;
    }
    let mut path = root.to_path_buf();
    for part in id.split('/') {
        path.push(part);
    }
    let mut file_name = path.into_os_string();
    file_name.push(".jsonl");
    Some(PathBuf::from(file_name))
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
        if let Ok(Some((session, file_warnings))) = prefix_summary(root, &path, modified) {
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

fn prefix_summary(
    root: &Path,
    path: &Path,
    modified: i64,
) -> AppResult<Option<(RawSession, Vec<String>)>> {
    let Some(id) = relative_session_id(root, path) else {
        return Ok(None);
    };
    let text = read_prefix_text(path, MAX_SCAN_PREFIX_BYTES, SOURCE_LABEL)?;
    let set = parse_jsonl_prefix(&text);
    let (meta, events) = parse_generic_records(&set.records, modified);
    let cwd = meta.cwd.clone().unwrap_or_default();
    if cwd.trim().is_empty() {
        return Ok(None);
    }
    let mut message_count = 0usize;
    let mut preview = String::new();
    for event in &events {
        match event {
            GenericEvent::User { content, .. } => {
                message_count += 1;
                if preview.is_empty() {
                    preview = user_content_text(content);
                }
            }
            GenericEvent::Assistant { .. } => message_count += 1,
            GenericEvent::ToolResult { .. } => {}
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
            is_child: false,
        },
        set.warnings,
    )))
}

fn load_from_root(root: &Path, id: &str) -> AppResult<LoadOutcome> {
    if !is_safe_generic_id(id) {
        return Err(AppError::InvalidArg("Invalid generic session id".into()));
    }
    let path = path_for_id(root, id)
        .ok_or_else(|| AppError::InvalidArg("Invalid generic session id".into()))?;
    if !path.is_file() {
        return Err(AppError::NotFound(format!(
            "Generic session not found: {id}"
        )));
    }
    let (parsed, warnings) = load_file(&path, id)?;
    Ok(LoadOutcome {
        parsed,
        warnings: warnings
            .into_iter()
            .map(|warning| format!("{id}: {warning}"))
            .collect(),
    })
}

fn load_file(path: &Path, id: &str) -> AppResult<(ParsedSession, Vec<String>)> {
    let modified = file_modified_ms(path);
    let text = read_full_text(path, SOURCE_LABEL)?;
    let set = parse_jsonl_full(&text)?;
    let (meta, events) = parse_generic_records(&set.records, modified);
    let cwd = meta.cwd.clone().unwrap_or_default();
    if cwd.trim().is_empty() {
        return Err(AppError::Session(format!(
            "Generic session has no workspace path: {id}"
        )));
    }
    if events.is_empty() {
        return Err(AppError::Session(format!(
            "Generic session has no importable messages: {id}"
        )));
    }
    let parsed = build_parsed(meta, events);
    Ok((parsed, set.warnings))
}

struct GenericMeta {
    cwd: Option<String>,
    title: String,
    title_priority: u8,
    provider: Option<String>,
    model: Option<String>,
    api: Option<String>,
    first_timestamp: Option<i64>,
    last_timestamp: Option<i64>,
}

enum GenericEvent {
    User {
        hint: String,
        content: Vec<UserContentPart>,
        timestamp: i64,
    },
    Assistant {
        hint: String,
        content: Vec<AssistantContentPart>,
        api: ApiProtocol,
        provider: String,
        model: String,
        usage: Option<TokenUsage>,
        stop: StopReason,
        timestamp: i64,
    },
    ToolResult {
        hint: String,
        call_id: String,
        tool_name: Option<String>,
        text: String,
        is_error: bool,
        timestamp: i64,
    },
}

fn parse_generic_records(records: &[Value], fallback_ms: i64) -> (GenericMeta, Vec<GenericEvent>) {
    let mut meta = GenericMeta {
        cwd: None,
        title: String::new(),
        title_priority: 0,
        provider: None,
        model: None,
        api: None,
        first_timestamp: None,
        last_timestamp: None,
    };
    let mut events = Vec::new();
    let mut last_timestamp = fallback_ms;

    for (index, record) in records.iter().enumerate() {
        let message_obj = record
            .get("message")
            .filter(|value| value.is_object())
            .unwrap_or(record);
        let timestamp = record
            .get("timestamp")
            .and_then(parse_timestamp_value)
            .or_else(|| message_obj.get("timestamp").and_then(parse_timestamp_value))
            .or_else(|| record.get("createdAt").and_then(parse_timestamp_value))
            .or_else(|| {
                record
                    .get("time")
                    .and_then(|time| time.get("created").or(Some(time)))
                    .and_then(parse_timestamp_value)
            })
            .unwrap_or(last_timestamp);
        last_timestamp = timestamp;
        if meta.first_timestamp.is_none() {
            meta.first_timestamp = Some(timestamp);
        }
        meta.last_timestamp = Some(timestamp);

        if meta.cwd.is_none() {
            let cwd = record["cwd"]
                .as_str()
                .or_else(|| record["payload"]["cwd"].as_str())
                .or_else(|| message_obj["cwd"].as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty());
            if let Some(cwd) = cwd {
                meta.cwd = Some(cwd.to_string());
            }
        }
        if meta.provider.is_none() {
            meta.provider = message_obj["provider"]
                .as_str()
                .or_else(|| record["provider"].as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(ToString::to_string);
        }
        if meta.model.is_none() {
            meta.model = message_obj["model"]
                .as_str()
                .or_else(|| record["model"].as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(ToString::to_string);
        }
        if meta.api.is_none() {
            meta.api = message_obj["api"]
                .as_str()
                .or_else(|| message_obj["apiProtocol"].as_str())
                .or_else(|| record["api"].as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(ToString::to_string);
        }

        match record["type"].as_str() {
            Some("session") | Some("meta") | Some("session_meta") | Some("metadata") => {
                if meta.title_priority <= 1 {
                    if let Some(title) = record["title"]
                        .as_str()
                        .or_else(|| record["name"].as_str())
                        .or_else(|| record["payload"]["title"].as_str())
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                    {
                        meta.title = title.to_string();
                        meta.title_priority = 1;
                    }
                }
                continue;
            }
            Some("session_info") => {
                if meta.title_priority <= 1 {
                    if let Some(title) = record["name"]
                        .as_str()
                        .or_else(|| record["payload"]["name"].as_str())
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                    {
                        meta.title = title.to_string();
                        meta.title_priority = 1;
                    }
                }
                continue;
            }
            _ => {}
        }

        let Some(role) = message_obj["role"]
            .as_str()
            .or_else(|| record["role"].as_str())
        else {
            continue;
        };
        match role {
            "user" => parse_user_record(record, message_obj, index, timestamp, &mut events),
            "assistant" => parse_assistant_record(
                meta.api.as_deref(),
                record,
                message_obj,
                index,
                timestamp,
                &mut events,
            ),
            "tool" | "toolResult" | "tool_result" | "tool-result" => {
                parse_tool_record(record, message_obj, index, timestamp, &mut events);
            }
            _ => {}
        }
    }
    (meta, events)
}

fn entry_hint(record: &Value, index: usize) -> String {
    record["id"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("line-{}", index + 1))
}

fn parse_user_record(
    record: &Value,
    message_obj: &Value,
    index: usize,
    timestamp: i64,
    events: &mut Vec<GenericEvent>,
) {
    let mut content = Vec::new();
    let mut results = Vec::new();
    match &message_obj["content"] {
        Value::String(text) => {
            if !text.trim().is_empty() {
                content.push(UserContentPart::Text {
                    text: text.trim().to_string(),
                });
            }
        }
        Value::Array(blocks) => {
            for block in blocks {
                match block["type"].as_str() {
                    Some("text") | Some("input_text") => {
                        if let Some(text) = block["text"]
                            .as_str()
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                        {
                            content.push(UserContentPart::Text {
                                text: text.to_string(),
                            });
                        }
                    }
                    Some("image") | Some("image_url") => {
                        let data = block["data"]
                            .as_str()
                            .or_else(|| block["source"]["data"].as_str());
                        let mime = block["mimeType"]
                            .as_str()
                            .or_else(|| block["mime_type"].as_str())
                            .or_else(|| block["source"]["media_type"].as_str())
                            .or_else(|| block["source"]["mimeType"].as_str());
                        if let (Some(data), Some(mime)) = (data, mime) {
                            content.push(UserContentPart::Image {
                                data: data.to_string(),
                                mime_type: mime.to_string(),
                            });
                        }
                    }
                    Some("tool_result") => {
                        let Some(call_id) = block["tool_use_id"]
                            .as_str()
                            .or_else(|| block["toolCallId"].as_str())
                            .or_else(|| block["tool_call_id"].as_str())
                            .or_else(|| block["callId"].as_str())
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
                        results.push((call_id.to_string(), None, text, is_error));
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    let hint = entry_hint(record, index);
    if !content.is_empty() {
        events.push(GenericEvent::User {
            hint: format!("user-{hint}"),
            content,
            timestamp,
        });
    }
    for (call_id, tool_name, text, is_error) in results {
        events.push(GenericEvent::ToolResult {
            hint: format!("tool-result-{call_id}"),
            call_id,
            tool_name,
            text,
            is_error,
            timestamp,
        });
    }
}

fn parse_assistant_record(
    meta_api: Option<&str>,
    record: &Value,
    message_obj: &Value,
    index: usize,
    timestamp: i64,
    events: &mut Vec<GenericEvent>,
) {
    let mut content = Vec::new();
    match &message_obj["content"] {
        Value::String(text) => {
            if !text.trim().is_empty() {
                content.push(AssistantContentPart::Text {
                    text: text.trim().to_string(),
                });
            }
        }
        Value::Array(blocks) => {
            for block in blocks {
                match block["type"].as_str() {
                    Some("text") | Some("output_text") | Some("input_text") => {
                        if let Some(text) = block["text"]
                            .as_str()
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                        {
                            content.push(AssistantContentPart::Text {
                                text: text.to_string(),
                            });
                        }
                    }
                    Some("thinking") | Some("reasoning") => {
                        let thinking = block["thinking"]
                            .as_str()
                            .or_else(|| block["text"].as_str())
                            .map(str::trim)
                            .filter(|value| !value.is_empty());
                        if let Some(thinking) = thinking {
                            let signature = block["thinkingSignature"]
                                .as_str()
                                .or_else(|| block["signature"].as_str())
                                .map(str::trim)
                                .filter(|value| !value.is_empty())
                                .map(ToString::to_string);
                            content.push(AssistantContentPart::Thinking {
                                thinking: thinking.to_string(),
                                thinking_signature: signature,
                            });
                        }
                    }
                    Some("toolCall")
                    | Some("tool_call")
                    | Some("tool_use")
                    | Some("function_call") => {
                        let Some(call_id) = block["id"]
                            .as_str()
                            .or_else(|| block["callId"].as_str())
                            .or_else(|| block["call_id"].as_str())
                            .or_else(|| block["toolCallId"].as_str())
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                        else {
                            continue;
                        };
                        let name = block["name"]
                            .as_str()
                            .or_else(|| block["toolName"].as_str())
                            .or_else(|| block["tool_name"].as_str())
                            .unwrap_or("tool")
                            .to_string();
                        let raw_arguments = block
                            .get("arguments")
                            .or_else(|| block.get("input"))
                            .or_else(|| block.get("args"))
                            .unwrap_or(&Value::Null);
                        content.push(AssistantContentPart::ToolCall {
                            id: call_id.to_string(),
                            name,
                            arguments: generic_arguments(raw_arguments),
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
    let hint = entry_hint(record, index);
    let api = api_protocol(
        message_obj["api"]
            .as_str()
            .or_else(|| message_obj["apiProtocol"].as_str())
            .or_else(|| record["api"].as_str())
            .or(meta_api),
    );
    let provider = message_obj["provider"]
        .as_str()
        .or_else(|| record["provider"].as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("generic")
        .to_string();
    let model = message_obj["model"]
        .as_str()
        .or_else(|| record["model"].as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let usage = generic_usage(&message_obj["usage"]);
    let stop = stop_reason(
        message_obj["stopReason"]
            .as_str()
            .or_else(|| message_obj["stop_reason"].as_str())
            .or_else(|| message_obj["stop"].as_str()),
    );
    events.push(GenericEvent::Assistant {
        hint: format!("assistant-{hint}"),
        content,
        api,
        provider,
        model,
        usage,
        stop,
        timestamp,
    });
}

fn parse_tool_record(
    record: &Value,
    message_obj: &Value,
    index: usize,
    timestamp: i64,
    events: &mut Vec<GenericEvent>,
) {
    let Some(call_id) = message_obj["toolCallId"]
        .as_str()
        .or_else(|| message_obj["tool_call_id"].as_str())
        .or_else(|| message_obj["tool_use_id"].as_str())
        .or_else(|| message_obj["callId"].as_str())
        .or_else(|| message_obj["call_id"].as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return;
    };
    let tool_name = message_obj["toolName"]
        .as_str()
        .or_else(|| message_obj["tool_name"].as_str())
        .or_else(|| message_obj["name"].as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string);
    let content_value = if message_obj
        .get("content")
        .is_some_and(|value| !value.is_null())
    {
        &message_obj["content"]
    } else {
        &message_obj["output"]
    };
    let text = tool_content_text(content_value);
    let is_error = message_obj["isError"]
        .as_bool()
        .or_else(|| message_obj["is_error"].as_bool())
        .or_else(|| message_obj["error"].as_bool())
        .unwrap_or(false);
    let hint = entry_hint(record, index);
    events.push(GenericEvent::ToolResult {
        hint: format!("tool-result-{hint}"),
        call_id: call_id.to_string(),
        tool_name,
        text,
        is_error,
        timestamp,
    });
}

fn generic_arguments(value: &Value) -> Value {
    match value {
        Value::String(text) => serde_json::from_str(text).unwrap_or_else(|_| value.clone()),
        Value::Null => json!({}),
        other => other.clone(),
    }
}

fn generic_usage(value: &Value) -> Option<TokenUsage> {
    if !value.is_object() {
        return None;
    }
    let input = value["input"]
        .as_u64()
        .or_else(|| value["inputTokens"].as_u64())
        .or_else(|| value["input_tokens"].as_u64())
        .unwrap_or(0);
    let output = value["output"]
        .as_u64()
        .or_else(|| value["outputTokens"].as_u64())
        .or_else(|| value["output_tokens"].as_u64())
        .unwrap_or(0);
    let cache_read = value["cacheRead"]
        .as_u64()
        .or_else(|| value["cache_read"].as_u64())
        .or_else(|| value["cacheReadTokens"].as_u64())
        .or_else(|| value["cache_read_input_tokens"].as_u64())
        .unwrap_or(0);
    let cache_write = value["cacheWrite"]
        .as_u64()
        .or_else(|| value["cache_write"].as_u64())
        .or_else(|| value["cacheWriteTokens"].as_u64())
        .or_else(|| value["cache_creation_input_tokens"].as_u64())
        .unwrap_or(0);
    if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }
    let fallback_total = input
        .saturating_add(output)
        .saturating_add(cache_read)
        .saturating_add(cache_write);
    let total = value["totalTokens"]
        .as_u64()
        .or_else(|| value["total_tokens"].as_u64())
        .or_else(|| value["total"].as_u64())
        .filter(|value| *value != 0)
        .unwrap_or(fallback_total);
    Some(TokenUsage {
        input,
        output,
        cache_read,
        cache_write,
        total_tokens: total,
        duration_ms: value["durationMs"].as_u64(),
        ttft_ms: value["ttftMs"].as_u64(),
    })
}

fn user_content_text(content: &[UserContentPart]) -> String {
    let mut texts = Vec::new();
    for part in content {
        if let UserContentPart::Text { text } = part {
            if !text.trim().is_empty() {
                texts.push(text.trim().to_string());
            }
        }
    }
    texts.join("\n")
}

fn build_parsed(meta: GenericMeta, events: Vec<GenericEvent>) -> ParsedSession {
    let cwd = meta.cwd.unwrap_or_default();
    let first_user = events
        .iter()
        .find_map(|event| match event {
            GenericEvent::User { content, .. } => Some(user_content_text(content)),
            _ => None,
        })
        .unwrap_or_default();
    let title = if !meta.title.trim().is_empty() {
        truncate_chars(meta.title.trim(), 120)
    } else if !first_user.trim().is_empty() {
        truncate_chars(first_user.trim(), 48)
    } else {
        "Imported JSONL session".to_string()
    };
    let started_at = meta.first_timestamp.unwrap_or_default();
    let mut builder = EntryBuilder::new(&title, started_at);
    let mut call_names: HashMap<String, String> = HashMap::new();

    for event in events {
        match event {
            GenericEvent::User {
                hint,
                content,
                timestamp,
            } => {
                builder.push(
                    &hint,
                    timestamp,
                    SessionPayload::Message {
                        message: AgentMessage::User { content, timestamp },
                    },
                );
            }
            GenericEvent::Assistant {
                hint,
                content,
                api,
                provider,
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
                    assistant_message(content, provider, model, api, usage, stop, timestamp),
                );
            }
            GenericEvent::ToolResult {
                hint,
                call_id,
                tool_name,
                text,
                is_error,
                timestamp,
            } => {
                let tool_name = tool_name
                    .or_else(|| call_names.get(&call_id).cloned())
                    .unwrap_or_else(|| "tool".to_string());
                builder.push(
                    &hint,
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
    use crate::session::schema::SessionLine;

    fn write_file(root: &Path, rel: &str, lines: &[String]) -> PathBuf {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, lines.join("\n")).unwrap();
        path
    }

    #[test]
    fn generic_simple_jsonl_scan_and_load_preserve_messages_and_tools() {
        let root =
            std::env::temp_dir().join(format!("pragent-generic-import-{}", uuid::Uuid::new_v4()));
        let lines = vec![
            json!({"type": "session", "cwd": r"C:\generic-work", "title": "Generic demo"})
                .to_string(),
            json!({
                "role": "user",
                "content": "hello generic",
                "timestamp": "2025-03-04T05:06:07.000Z"
            })
            .to_string(),
            "malformed line here".to_string(),
            json!({
                "role": "assistant",
                "provider": "openai",
                "model": "gpt-test",
                "timestamp": "2025-03-04T05:06:08.000Z",
                "content": [
                    {"type": "thinking", "thinking": "plan it"},
                    {"type": "text", "text": "calling tool"},
                    {"type": "toolCall", "id": "call-9", "name": "Read", "arguments": "{\"path\":\"a.txt\"}"}
                ]
            })
            .to_string(),
            json!({
                "role": "tool",
                "toolCallId": "call-9",
                "content": "file content",
                "isError": true,
                "timestamp": "2025-03-04T05:06:09.000Z"
            })
            .to_string(),
        ];
        let path = write_file(&root, "notes/chat.jsonl", &lines);

        let scan = scan_from_root(&root, 10).unwrap();
        assert_eq!(scan.source.sessions.len(), 1);
        let session = &scan.source.sessions[0];
        assert_eq!(session.id, "notes/chat");
        assert_eq!(session.cwd, r"C:\generic-work");
        assert_eq!(session.title, "Generic demo");
        assert_eq!(session.preview, "hello generic");
        assert_eq!(session.message_count, 2);
        assert_eq!(session.updated_at_ms, 1_741_064_769_000);
        assert!(
            scan.warnings.iter().any(|w| w.contains("line 3")),
            "{:?}",
            scan.warnings
        );
        assert_eq!(
            path_for_id(&root, "notes/chat").as_deref(),
            Some(path.as_path())
        );

        let outcome = load_from_root(&root, "notes/chat").unwrap();
        assert_eq!(outcome.parsed.title, "Generic demo");
        assert_eq!(outcome.parsed.cwd, r"C:\generic-work");
        assert!(
            outcome
                .warnings
                .iter()
                .any(|w| w.contains("notes/chat: skipped malformed JSON at line 3")),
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
                && value["message"]["content"][0]["text"] == "hello generic"
        }));
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "assistant"
                && value["message"]["provider"] == "openai"
                && value["message"]["model"] == "gpt-test"
                && value["message"]["content"].as_array().is_some_and(|parts| {
                    parts
                        .iter()
                        .any(|part| part["type"] == "thinking" && part["thinking"] == "plan it")
                        && parts
                            .iter()
                            .any(|part| part["type"] == "text" && part["text"] == "calling tool")
                        && parts.iter().any(|part| {
                            part["type"] == "toolCall"
                                && part["name"] == "Read"
                                && part["arguments"]["path"] == "a.txt"
                        })
                })
        }));
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "toolResult"
                && value["message"]["toolCallId"] == "call-9"
                && value["message"]["toolName"] == "Read"
                && value["message"]["isError"] == true
                && value["message"]["content"][0]["text"] == "file content"
        }));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn generic_native_pragent_session_round_trips() {
        let root =
            std::env::temp_dir().join(format!("pragent-generic-native-{}", uuid::Uuid::new_v4()));
        let header = json!({
            "type": "session",
            "version": 3,
            "id": "native-session-id",
            "timestamp": "2025-04-01T00:00:00.000Z",
            "cwd": r"C:\native-work"
        })
        .to_string();
        let entries = vec![
            SessionLine {
                id: "entry-1".into(),
                parent_id: None,
                timestamp: "2025-04-01T00:00:00.000Z".into(),
                payload: SessionPayload::SessionInfo {
                    name: Some("Native title".into()),
                },
                raw_payload: None,
            },
            SessionLine {
                id: "entry-2".into(),
                parent_id: Some("entry-1".into()),
                timestamp: "2025-04-01T00:00:01.000Z".into(),
                payload: SessionPayload::Message {
                    message: AgentMessage::User {
                        content: vec![UserContentPart::Text {
                            text: "native question".into(),
                        }],
                        timestamp: 1_743_465_601_000,
                    },
                },
                raw_payload: None,
            },
            SessionLine {
                id: "entry-3".into(),
                parent_id: Some("entry-2".into()),
                timestamp: "2025-04-01T00:00:02.000Z".into(),
                payload: assistant_message(
                    vec![
                        AssistantContentPart::Text {
                            text: "native answer".into(),
                        },
                        AssistantContentPart::ToolCall {
                            id: "native-call".into(),
                            name: "Bash".into(),
                            arguments: json!({"command": "pwd"}),
                        },
                    ],
                    "anthropic".into(),
                    "claude-test".into(),
                    ApiProtocol::AnthropicMessages,
                    None,
                    StopReason::ToolUse,
                    1_743_465_602_000,
                ),
                raw_payload: None,
            },
            SessionLine {
                id: "entry-4".into(),
                parent_id: Some("entry-3".into()),
                timestamp: "2025-04-01T00:00:03.000Z".into(),
                payload: SessionPayload::Message {
                    message: AgentMessage::ToolResult {
                        tool_call_id: "native-call".into(),
                        tool_name: "Bash".into(),
                        content: vec![crate::llm::ToolResultContentPart::Text {
                            text: "/workspace".into(),
                        }],
                        is_error: false,
                        details: None,
                        timestamp: 1_743_465_603_000,
                    },
                },
                raw_payload: None,
            },
        ];
        let mut lines = vec![header];
        for entry in &entries {
            lines.push(serde_json::to_string(entry).unwrap());
        }
        write_file(&root, "native.jsonl", &lines);

        let scan = scan_from_root(&root, 10).unwrap();
        assert_eq!(scan.source.sessions.len(), 1);
        assert_eq!(scan.source.sessions[0].id, "native");
        assert_eq!(scan.source.sessions[0].title, "Native title");
        assert_eq!(scan.source.sessions[0].cwd, r"C:\native-work");
        assert_eq!(scan.source.sessions[0].preview, "native question");
        assert_eq!(scan.source.sessions[0].message_count, 2);

        let outcome = load_from_root(&root, "native").unwrap();
        assert_eq!(outcome.parsed.title, "Native title");
        let values: Vec<_> = outcome
            .parsed
            .entries
            .iter()
            .map(|entry| serde_json::to_value(&entry.payload).unwrap())
            .collect();
        assert!(values.iter().any(|value| {
            value["message"]["role"] == "user"
                && value["message"]["content"][0]["text"] == "native question"
        }));
        assert!(values.iter().any(|value| {
            value["message"]["role"] == "assistant"
                && value["message"]["api"] == "anthropic-messages"
                && value["message"]["provider"] == "anthropic"
                && value["message"]["model"] == "claude-test"
                && value["message"]["stopReason"] == "toolUse"
        }));
        assert!(values.iter().any(|value| {
            value["message"]["role"] == "toolResult"
                && value["message"]["toolCallId"] == "native-call"
                && value["message"]["toolName"] == "Bash"
                && value["message"]["content"][0]["text"] == "/workspace"
        }));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn generic_reports_truncated_tail_skips_missing_cwd_and_rejects_unsafe_ids() {
        let root =
            std::env::temp_dir().join(format!("pragent-generic-edge-{}", uuid::Uuid::new_v4()));
        write_file(
            &root,
            "a/nocwd.jsonl",
            &[json!({"role": "user", "content": "missing cwd"}).to_string()],
        );
        write_file(
            &root,
            "a/truncated.jsonl",
            &[
                json!({"type": "session", "cwd": r"C:\edge"}).to_string(),
                json!({"role": "user", "content": "first"}).to_string(),
                "{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",".to_string(),
            ],
        );
        let scan = scan_from_root(&root, 10).unwrap();
        assert_eq!(scan.source.sessions.len(), 1);
        assert_eq!(scan.source.sessions[0].id, "a/truncated");
        assert!(
            scan.warnings.iter().any(|w| w.contains("line 3")),
            "{:?}",
            scan.warnings
        );

        let outcome = load_from_root(&root, "a/truncated").unwrap();
        assert!(
            outcome
                .warnings
                .iter()
                .any(|w| w.contains("truncated final line")),
            "{:?}",
            outcome.warnings
        );

        let err = load_from_root(&root, "../escape").err().unwrap();
        assert!(
            err.to_string().contains("Invalid generic session id"),
            "{err}"
        );
        let missing = load_from_root(&root, "does/not/exist").err().unwrap();
        assert!(missing.to_string().contains("not found"), "{missing}");

        let limited = scan_from_root(&root, 1).unwrap();
        assert_eq!(limited.source.sessions.len(), 1);
        assert_eq!(limited.source.sessions[0].id, "a/truncated");
        let _ = std::fs::remove_dir_all(root);
    }
}
