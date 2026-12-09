//! ZCode 适配器：只读扫描 `~/.zcode/cli/db/db.sqlite`。
//!
//! 会话主体在 `session`，可见消息在 `message`，消息内容在 `part`。ZCode 把工具调用
//! 和工具输出都放在同一个 `part` 里，因此导入时会拆成 PRAgent 的 assistant 消息 +
//! tool result 消息两条 entry，保持后续上下文重放的配对关系。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{params, Connection, OpenFlags};
use serde_json::Value;

use super::{
    api_protocol, assistant_message, message_time, stop_reason, tool_result_message,
    truncate_chars, usage_from_tokens, user_message, EntryBuilder, ParsedSession, RawSession,
    SourceScan,
};
use crate::config::models::ApiProtocol;
use crate::error::{AppError, AppResult};
use crate::llm::AssistantContentPart;

const MAX_DB_BYTES: u64 = 4 * 1024 * 1024 * 1024;

pub(super) fn scan(limit: usize) -> AppResult<SourceScan> {
    let Some(db) = db_path() else {
        return Ok(SourceScan {
            root: None,
            error: None,
            sessions: Vec::new(),
        });
    };
    if !db.is_file() {
        return Ok(SourceScan {
            root: Some(db),
            error: None,
            sessions: Vec::new(),
        });
    }
    scan_db(&db, limit).map(|sessions| SourceScan {
        root: Some(db),
        error: None,
        sessions,
    })
}

pub(super) fn load(id: &str) -> AppResult<ParsedSession> {
    let db = db_path()
        .ok_or_else(|| AppError::NotFound("ZCode session database was not found".into()))?;
    if !db.is_file() {
        return Err(AppError::NotFound(
            "ZCode session database was not found".into(),
        ));
    }
    load_db(&db, id)
}

fn db_path() -> Option<PathBuf> {
    if let Ok(value) = std::env::var("PRAGENT_ZCODE_DB") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    let home = dirs::home_dir()?;
    let candidates = [
        home.join(".zcode").join("cli").join("db").join("db.sqlite"),
        home.join(".zcode").join("db").join("db.sqlite"),
    ];
    candidates.into_iter().find(|path| path.is_file())
}

fn open_db(path: &Path) -> AppResult<Connection> {
    let metadata = std::fs::metadata(path)?;
    if !metadata.is_file() {
        return Err(AppError::InvalidArg(format!(
            "Expected a ZCode SQLite database: {}",
            path.display()
        )));
    }
    if metadata.len() == 0 || metadata.len() > MAX_DB_BYTES {
        return Err(AppError::Session(
            "ZCode session database has an unexpected size".into(),
        ));
    }
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|err| AppError::Session(format!("Cannot open ZCode session database: {err}")))?;
    connection
        .busy_timeout(Duration::from_secs(3))
        .map_err(|err| AppError::Session(format!("Cannot configure ZCode database: {err}")))?;
    Ok(connection)
}

fn scan_db(path: &Path, limit: usize) -> AppResult<Vec<RawSession>> {
    let connection = open_db(path)?;
    let mut statement = connection
        .prepare(
            "select id, title, directory, path, time_created, time_updated
             from session
             where parent_id is null
             order by time_updated desc
             limit ?1",
        )
        .map_err(|err| AppError::Session(format!("Cannot read ZCode sessions: {err}")))?;
    let rows = statement
        .query_map(params![limit as i64], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, i64>(5)?,
            ))
        })
        .map_err(|err| AppError::Session(format!("Cannot read ZCode sessions: {err}")))?;

    let mut sessions = Vec::new();
    for row in rows {
        let (id, title, directory, path, created, updated) =
            row.map_err(|err| AppError::Session(format!("Cannot read ZCode session: {err}")))?;
        let cwd = directory.or(path).unwrap_or_default();
        if cwd.trim().is_empty() {
            continue;
        }
        let (message_count, preview) = summarize(&connection, &id)?;
        if message_count == 0 {
            continue;
        }
        sessions.push(RawSession {
            id,
            title: title.unwrap_or_default(),
            cwd,
            updated_at_ms: updated.max(created),
            message_count,
            preview,
            is_child: false,
        });
    }
    Ok(sessions)
}

fn summarize(connection: &Connection, session_id: &str) -> AppResult<(usize, String)> {
    let mut statement = connection
        .prepare("select id, data from message where session_id = ?1 order by rowid")
        .map_err(|err| AppError::Session(format!("Cannot read ZCode messages: {err}")))?;
    let rows = statement
        .query_map(params![session_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|err| AppError::Session(format!("Cannot read ZCode messages: {err}")))?;

    let mut count = 0;
    let mut preview = String::new();
    let mut first_user_message: Option<String> = None;
    for row in rows {
        let (id, data) = row
            .map_err(|err| AppError::Session(format!("Cannot read ZCode message record: {err}")))?;
        let Ok(value) = serde_json::from_str::<Value>(&data) else {
            continue;
        };
        match value["role"].as_str() {
            Some("user") if is_visible_user(&value) => {
                count += 1;
                if first_user_message.is_none() {
                    first_user_message = Some(id);
                }
            }
            Some("assistant") => count += 1,
            _ => {}
        }
    }
    if let Some(message_id) = first_user_message {
        preview = user_text_for_message(connection, &message_id)?.unwrap_or_default();
    }
    Ok((count, preview))
}

fn user_text_for_message(connection: &Connection, message_id: &str) -> AppResult<Option<String>> {
    let mut statement = connection
        .prepare(
            "select data from part
             where message_id = ?1
             order by sequence, rowid",
        )
        .map_err(|err| AppError::Session(format!("Cannot read ZCode parts: {err}")))?;
    let rows = statement
        .query_map(params![message_id], |row| row.get::<_, String>(0))
        .map_err(|err| AppError::Session(format!("Cannot read ZCode parts: {err}")))?;
    let mut texts = Vec::new();
    for row in rows {
        let data =
            row.map_err(|err| AppError::Session(format!("Cannot read ZCode part: {err}")))?;
        let Ok(value) = serde_json::from_str::<Value>(&data) else {
            continue;
        };
        if value["type"].as_str() == Some("text")
            && value["synthetic"].as_bool() != Some(true)
            && !value["text"].as_str().unwrap_or("").trim().is_empty()
        {
            texts.push(value["text"].as_str().unwrap_or("").trim().to_string());
        }
    }
    Ok((!texts.is_empty()).then(|| texts.join("\n")))
}

fn is_visible_user(value: &Value) -> bool {
    if value["role"].as_str() != Some("user") {
        return false;
    }
    if value["synthetic"].as_bool() == Some(true) {
        return false;
    }
    if value["metadata"]["visibility"].as_str() == Some("model-only") {
        return false;
    }
    if let Some(origin) = value["semantics"]["origin"].as_str() {
        if origin != "real_user" {
            return false;
        }
    }
    if let Some(visibility) = value["semantics"]["uiVisibility"].as_str() {
        if visibility != "visible" {
            return false;
        }
    }
    true
}

fn load_db(path: &Path, session_id: &str) -> AppResult<ParsedSession> {
    let connection = open_db(path)?;
    let session = connection
        .query_row(
            "select id, title, directory, path, time_created
             from session
             where id = ?1 and parent_id is null",
            params![session_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            },
        )
        .map_err(|_| AppError::NotFound(format!("ZCode session not found: {session_id}")))?;
    let (_, title, directory, path_column, created) = session;
    let cwd = directory.or(path_column).unwrap_or_default();
    if cwd.trim().is_empty() {
        return Err(AppError::Session(format!(
            "ZCode session has no workspace path: {session_id}"
        )));
    }

    let mut messages = Vec::new();
    let mut message_statement = connection
        .prepare("select id, data from message where session_id = ?1 order by rowid")
        .map_err(|err| AppError::Session(format!("Cannot read ZCode messages: {err}")))?;
    let rows = message_statement
        .query_map(params![session_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|err| AppError::Session(format!("Cannot read ZCode messages: {err}")))?;
    for row in rows {
        let (id, data) = row
            .map_err(|err| AppError::Session(format!("Cannot read ZCode message record: {err}")))?;
        let Ok(value) = serde_json::from_str::<Value>(&data) else {
            continue;
        };
        messages.push((id, value));
    }

    let mut parts: HashMap<String, Vec<Value>> = HashMap::new();
    let mut part_statement = connection
        .prepare(
            "select message_id, data from part
             where session_id = ?1
             order by message_id, sequence, rowid",
        )
        .map_err(|err| AppError::Session(format!("Cannot read ZCode parts: {err}")))?;
    let rows = part_statement
        .query_map(params![session_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|err| AppError::Session(format!("Cannot read ZCode parts: {err}")))?;
    for row in rows {
        let (message_id, data) =
            row.map_err(|err| AppError::Session(format!("Cannot read ZCode part record: {err}")))?;
        let Ok(value) = serde_json::from_str::<Value>(&data) else {
            continue;
        };
        parts.entry(message_id).or_default().push(value);
    }

    let preview = messages
        .iter()
        .find(|(_, value)| is_visible_user(value))
        .and_then(|(id, _)| parts.get(id).and_then(|parts| visible_user_text(parts)))
        .unwrap_or_default();
    let title = title
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| truncate_chars(&preview, 48));
    let mut builder = EntryBuilder::new(&title, created);

    for (message_id, message) in messages {
        let timestamp = message_time(&message, created);
        match message["role"].as_str() {
            Some("user") if is_visible_user(&message) => {
                let Some(parts) = parts.get(&message_id) else {
                    continue;
                };
                let Some(text) = visible_user_text(parts) else {
                    continue;
                };
                builder.push(
                    &format!("user-{message_id}"),
                    timestamp,
                    user_message(text, timestamp),
                );
            }
            Some("assistant") => {
                let Some(message_parts) = parts.get(&message_id) else {
                    continue;
                };
                let mut content = Vec::new();
                let mut tools: Vec<(String, String, String, bool, i64)> = Vec::new();
                for part in message_parts {
                    match part["type"].as_str() {
                        Some("text") => {
                            let text = part["text"].as_str().unwrap_or("");
                            if part["synthetic"].as_bool() == Some(true) || text.trim().is_empty() {
                                continue;
                            }
                            content.push(AssistantContentPart::Text {
                                text: text.to_string(),
                            });
                        }
                        Some("reasoning") => {
                            let thinking = part["text"].as_str().unwrap_or("");
                            if thinking.trim().is_empty() {
                                continue;
                            }
                            content.push(AssistantContentPart::Thinking {
                                thinking: thinking.to_string(),
                                thinking_signature: None,
                            });
                        }
                        Some("tool") => {
                            let Some(call_id) = part["callID"].as_str() else {
                                continue;
                            };
                            if call_id.is_empty() {
                                continue;
                            }
                            let tool_name = part["tool"].as_str().unwrap_or("tool");
                            let state = &part["state"];
                            let arguments = state["input"].clone();
                            content.push(AssistantContentPart::ToolCall {
                                id: call_id.to_string(),
                                name: tool_name.to_string(),
                                arguments: arguments.clone(),
                            });
                            let output = tool_output(state);
                            let is_error = state["status"].as_str() == Some("error");
                            let finished = state["time"]["end"].as_i64().unwrap_or(timestamp);
                            tools.push((
                                call_id.to_string(),
                                tool_name.to_string(),
                                output,
                                is_error,
                                finished,
                            ));
                        }
                        _ => {}
                    }
                }
                if content.is_empty() {
                    continue;
                }
                let usage = usage_from_tokens(&message["tokens"]);
                let provider = message["providerId"].as_str().unwrap_or("").to_string();
                let model = message["modelId"].as_str().unwrap_or("").to_string();
                let stop = stop_reason(message["finish"].as_str());
                let api = if provider.contains("anthropic") {
                    api_protocol(Some("anthropic-messages"))
                } else if provider.contains("google") || provider.contains("gemini") {
                    api_protocol(Some("google-generative-ai"))
                } else {
                    ApiProtocol::OpenaiCompletions
                };
                builder.push(
                    &format!("assistant-{message_id}"),
                    timestamp,
                    assistant_message(content, provider, model, api, usage, stop, timestamp),
                );
                for (call_id, tool_name, output, is_error, finished) in tools {
                    builder.push(
                        &format!("tool-{call_id}"),
                        finished,
                        tool_result_message(call_id, tool_name, output, is_error, finished),
                    );
                }
            }
            _ => {}
        }
    }

    let title = if title.trim().is_empty() {
        "ZCode session".to_string()
    } else {
        title
    };
    Ok(ParsedSession {
        title,
        cwd,
        entries: builder.finish(),
    })
}

fn visible_user_text(parts: &[Value]) -> Option<String> {
    let mut texts = Vec::new();
    for part in parts {
        if part["type"].as_str() != Some("text") {
            continue;
        }
        if part["synthetic"].as_bool() == Some(true) {
            continue;
        }
        let text = part["text"].as_str().unwrap_or("").trim();
        if !text.is_empty() {
            texts.push(text.to_string());
        }
    }
    (!texts.is_empty()).then(|| texts.join("\n"))
}

fn tool_output(state: &Value) -> String {
    let output = &state["output"];
    if let Some(text) = output.as_str() {
        return text.to_string();
    }
    if output.is_null() {
        return String::new();
    }
    if let Some(text) = output["text"].as_str() {
        return text.to_string();
    }
    if let Some(text) = output["content"].as_str() {
        return text.to_string();
    }
    serde_json::to_string(output).unwrap_or_else(|_| String::new())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::{params, Connection};
    use serde_json::json;

    fn fixture() -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("pragent-zcode-import-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("db.sqlite");
        let connection = Connection::open(&db).unwrap();
        connection
            .execute_batch(
                "create table session (
                    id text primary key, title text, directory text, path text,
                    parent_id text, time_created integer, time_updated integer
                 );
                 create table message (
                    id text primary key, session_id text, time_created integer,
                    time_updated integer, data text, sequence integer
                 );
                 create table part (
                    id text primary key, message_id text, session_id text,
                    time_created integer, time_updated integer, data text, sequence integer
                 );",
            )
            .unwrap();
        connection
            .execute(
                "insert into session values (?1, ?2, ?3, ?4, null, ?5, ?6)",
                params![
                    "s1",
                    "ZCode demo",
                    r"C:\work",
                    r"C:\work",
                    1_700_000_000_000i64,
                    1_700_000_100_000i64
                ],
            )
            .unwrap();
        let user = json!({
            "role": "user",
            "time": {"created": 1_700_000_000_100i64},
            "semantics": {"origin": "real_user", "kind": "user_prompt", "uiVisibility": "visible"},
            "synthetic": false
        });
        connection
            .execute(
                "insert into message values (?1, 's1', ?2, ?2, ?3, null)",
                params!["m-user", 1_700_000_000_100i64, user.to_string()],
            )
            .unwrap();
        connection
            .execute(
                "insert into part values (?1, 'm-user', 's1', ?2, ?2, ?3, 0)",
                params![
                    "p-user-text",
                    1_700_000_000_100i64,
                    json!({"type":"text","text":"hello from ZCode","time":{"start":1_700_000_000_100i64}}).to_string()
                ],
            )
            .unwrap();
        let synthetic = json!({
            "role": "user",
            "time": {"created": 1_700_000_000_200i64},
            "semantics": {"origin": "agent_runtime", "uiVisibility": "hidden"},
            "synthetic": true
        });
        connection
            .execute(
                "insert into message values (?1, 's1', ?2, ?2, ?3, null)",
                params!["m-synthetic", 1_700_000_000_200i64, synthetic.to_string()],
            )
            .unwrap();
        connection
            .execute(
                "insert into part values (?1, 'm-synthetic', 's1', ?2, ?2, ?3, 0)",
                params![
                    "p-synthetic-text",
                    1_700_000_000_200i64,
                    json!({"type":"text","text":"do not import me","synthetic":true}).to_string()
                ],
            )
            .unwrap();
        let assistant = json!({
            "role": "assistant",
            "time": {"created": 1_700_000_000_300i64, "completed": 1_700_000_001_300i64},
            "providerId": "new-provider",
            "modelId": "glm-5.3-flash",
            "finish": "tool-calls",
            "tokens": {"total": 100, "input": 80, "output": 20, "cache": {"read": 30, "write": 0}}
        });
        connection
            .execute(
                "insert into message values (?1, 's1', ?2, ?2, ?3, 1)",
                params!["m-assistant", 1_700_000_000_300i64, assistant.to_string()],
            )
            .unwrap();
        for (index, part) in [
            json!({"type":"reasoning","text":"think first","time":{"start":1_700_000_000_300i64}}),
            json!({"type":"text","text":"answer text","time":{"start":1_700_000_000_300i64}}),
            json!({
                "type": "tool",
                "callID": "call-1",
                "tool": "Read",
                "state": {
                    "status": "completed",
                    "input": {"path": "README.md"},
                    "output": "file body",
                    "time": {"start": 1_700_000_000_300i64, "end": 1_700_000_000_900i64}
                }
            }),
        ]
        .into_iter()
        .enumerate()
        {
            connection
                .execute(
                    "insert into part values (?1, 'm-assistant', 's1', ?2, ?2, ?3, ?4)",
                    params![
                        format!("p-assistant-{index}"),
                        1_700_000_000_300i64,
                        part.to_string(),
                        index as i64
                    ],
                )
                .unwrap();
        }
        connection
            .execute(
                "insert into message values (?1, 's1', ?2, ?2, ?3, 2)",
                params![
                    "m-assistant-2",
                    1_700_000_001_400i64,
                    json!({
                        "role": "assistant",
                        "time": {"created": 1_700_000_001_400i64},
                        "providerId": "new-provider",
                        "modelId": "glm-5.3-flash",
                        "finish": "stop"
                    })
                    .to_string()
                ],
            )
            .unwrap();
        connection
            .execute(
                "insert into part values (?1, 'm-assistant-2', 's1', ?2, ?2, ?3, 0)",
                params![
                    "p-assistant-2-text",
                    1_700_000_001_400i64,
                    json!({"type":"text","text":"done","time":{"start":1_700_000_001_400i64}})
                        .to_string()
                ],
            )
            .unwrap();
        db
    }

    #[test]
    fn zcode_scan_and_load_keep_visible_messages_and_tool_pairs() {
        let db = fixture();
        let scan = scan_db(&db, 10).unwrap();
        assert_eq!(scan.len(), 1);
        assert_eq!(scan[0].title, "ZCode demo");
        assert_eq!(scan[0].preview, "hello from ZCode");
        assert_eq!(scan[0].message_count, 3);

        let parsed = load_db(&db, "s1").unwrap();
        assert_eq!(parsed.cwd, r"C:\work");
        assert!(parsed.entries.len() >= 5);
        let values: Vec<_> = parsed
            .entries
            .iter()
            .map(|entry| serde_json::to_value(&entry.payload).unwrap())
            .collect();
        assert_eq!(values[0]["type"], "session_info");
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "user"
                && value["message"]["content"][0]["text"] == "hello from ZCode"
        }));
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "assistant"
                && value["message"]["content"]
                    .as_array()
                    .is_some_and(|parts| parts.iter().any(|part| part["type"] == "toolCall"))
        }));
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "toolResult"
                && value["message"]["toolCallId"] == "call-1"
                && value["message"]["content"][0]["text"] == "file body"
        }));
        assert!(!values
            .iter()
            .any(|value| { value.to_string().contains("do not import me") }));
        let _ = std::fs::remove_dir_all(db.parent().unwrap());
    }
}
