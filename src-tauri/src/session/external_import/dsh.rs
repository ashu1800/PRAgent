//! DeepSeek Harness 适配器：读取 `~/.dsh/sessions/<encoded-cwd>/<session>/session.v4.jsonl.zstd`。
//!
//! 文件不是普通的 `.jsonl`：它按追加写入分成若干独立 zstd 帧，每帧解压后可能包含一条或
//! 多条 JSONL 记录。帧与帧之间没有额外分隔，直接以下一个 zstd magic 为界。

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::Value;

use super::{
    api_protocol, assistant_message, message_time, stop_reason, truncate_chars, usage_from_tokens,
    EntryBuilder, ParsedSession, RawSession, SourceScan,
};
use crate::error::{AppError, AppResult};
use crate::llm::{AssistantContentPart, ToolResultContentPart, UserContentPart};
use crate::session::schema::SessionPayload;

const ZSTD_MAGIC: [u8; 4] = [0x28, 0xb5, 0x2f, 0xfd];
const MAX_COMPRESSED_BYTES: u64 = 128 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES: usize = 512 * 1024 * 1024;
/// 扫描摘要只需要文件开头的少量帧，也要防止压缩炸弹把整段历史解压进内存。
const MAX_PREFIX_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;
/// Bound zstd's window allocation so a crafted frame cannot claim a multi-GiB window.
const MAX_DECODER_WINDOW_LOG: u32 = 27; // 128 MiB
const MAX_RECORDS: usize = 200_000;

/// 扫描结果连同非致命警告一起返回；DSH 文件尾部帧可能因追加写入中断而不完整。
pub(super) struct DshScanOutcome {
    pub source: SourceScan,
    pub warnings: Vec<String>,
}

pub(super) struct DshLoadOutcome {
    pub parsed: ParsedSession,
    pub warnings: Vec<String>,
}

pub(super) fn scan(limit: usize) -> AppResult<DshScanOutcome> {
    let Some(root) = sessions_root() else {
        return Ok(DshScanOutcome {
            source: SourceScan {
                root: None,
                error: None,
                sessions: Vec::new(),
            },
            warnings: Vec::new(),
        });
    };
    if !root.is_dir() {
        return Ok(DshScanOutcome {
            source: SourceScan {
                root: Some(root),
                error: None,
                sessions: Vec::new(),
            },
            warnings: Vec::new(),
        });
    }
    let (sessions, warnings) = scan_root(&root, limit)?;
    Ok(DshScanOutcome {
        source: SourceScan {
            root: Some(root),
            error: None,
            sessions,
        },
        warnings,
    })
}

pub(super) fn load(id: &str) -> AppResult<DshLoadOutcome> {
    if !is_safe_session_id(id) {
        return Err(AppError::InvalidArg(
            "Invalid DeepSeek Harness session id".into(),
        ));
    }
    let root = sessions_root().ok_or_else(|| {
        AppError::NotFound("DeepSeek Harness session directory was not found".into())
    })?;
    let file = find_session_file(&root, id)
        .ok_or_else(|| AppError::NotFound(format!("DeepSeek Harness session not found: {id}")))?;
    let (parsed, warning) = load_file(&file)?;
    Ok(DshLoadOutcome {
        parsed,
        warnings: warning
            .into_iter()
            .map(|warning| format!("{id}: {warning}"))
            .collect(),
    })
}

fn sessions_root() -> Option<PathBuf> {
    let home = std::env::var("DSH_HOME")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".dsh")))?;
    Some(home.join("sessions"))
}

fn is_safe_session_id(id: &str) -> bool {
    id.starts_with("session-")
        && id.len() <= 96
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

fn scan_root(root: &Path, limit: usize) -> AppResult<(Vec<RawSession>, Vec<String>)> {
    let home = root.parent().unwrap_or(root);
    let cache_dir = home
        .join("storages")
        .join("session_projcache")
        .join("sessions");
    let mut files = Vec::new();
    let entries = std::fs::read_dir(root)?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Ok(sessions) = std::fs::read_dir(&path) else {
            continue;
        };
        for session in sessions.flatten() {
            let dir = session.path();
            if !dir.is_dir() {
                continue;
            }
            let Some(file) = session_file_in(&dir) else {
                continue;
            };
            let Some(uuid) = session_uuid(&dir) else {
                continue;
            };
            let modified = std::fs::metadata(&file)
                .and_then(|metadata| metadata.modified())
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or_default();
            files.push((modified, file, uuid));
        }
    }
    files.sort_by_key(|item| std::cmp::Reverse(item.0));
    let mut sessions = Vec::new();
    let mut warnings = Vec::new();
    for (modified, file, uuid) in files {
        if sessions.len() >= limit {
            break;
        }
        // 扫描弹窗只需要标题、首条消息和工作区。优先读 DSH 自己维护的 projcache，
        // 没有缓存时只解压文件开头的少量帧，绝不为了列表解析整段历史。
        let summary = match cache_summary(&cache_dir, &uuid, modified) {
            Some(session) => Some(session),
            None => match prefix_summary(&file, &uuid, modified) {
                Ok((session, warning)) => {
                    if let Some(warning) = warning {
                        warnings.push(format!("{uuid}: {warning}"));
                    }
                    Some(session)
                }
                Err(_) => None,
            },
        };
        if let Some(session) = summary {
            if !session.title.trim().is_empty() || !session.preview.trim().is_empty() {
                sessions.push(session);
            }
        }
    }
    Ok((sessions, warnings))
}

fn session_uuid(dir: &Path) -> Option<String> {
    let name = dir.file_name()?.to_string_lossy().to_string();
    let uuid = name.strip_prefix("session-").unwrap_or(&name).to_string();
    if uuid.is_empty()
        || !uuid
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return None;
    }
    Some(uuid)
}

fn cache_summary(cache_dir: &Path, uuid: &str, modified: i64) -> Option<RawSession> {
    let bytes = std::fs::read(cache_dir.join(format!("{uuid}.json"))).ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    let identity = &value["record"]["identity"];
    let rows = &value["record"]["rows"];
    let cwd = identity["cwd"].as_str()?.trim().to_string();
    if cwd.is_empty() {
        return None;
    }
    let title = rows["title"]["val"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    let preview = rows["titleInput"]["val"]["first"]["text"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    if title.is_empty() && preview.is_empty() {
        return None;
    }
    let last_prompt = rows["sessionListMetadata"]["val"]["lastPromptAt"]
        .as_i64()
        .unwrap_or(modified);
    Some(RawSession {
        id: format!("session-{uuid}"),
        title,
        cwd,
        updated_at_ms: modified.max(last_prompt),
        // projcache 不保存消息明细；导入时再完整统计，列表不显示误导性的 0。
        message_count: 0,
        preview,
        is_child: false,
    })
}

fn prefix_summary(
    path: &Path,
    uuid: &str,
    modified: i64,
) -> AppResult<(RawSession, Option<String>)> {
    let (records, warning) = read_prefix_records(path, 64, 2048)?;
    let header = records
        .iter()
        .find(|record| record["type"].as_str() == Some("session"))
        .ok_or_else(|| AppError::Session("DeepSeek Harness session header is missing".into()))?;
    if header["version"].as_u64() != Some(4) {
        return Err(AppError::Session(
            "Unsupported DeepSeek Harness session version".into(),
        ));
    }
    let cwd = header["cwd"].as_str().unwrap_or("").trim().to_string();
    if cwd.is_empty() {
        return Err(AppError::Session(
            "DeepSeek Harness session has no workspace path".into(),
        ));
    }
    let header_id = header["id"]
        .as_str()
        .filter(|value| is_safe_session_id(value))
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("session-{uuid}"));
    let title = records
        .iter()
        .filter(|record| record["type"].as_str() == Some("session/title"))
        .filter_map(|record| record["data"]["title"].as_str())
        .next_back()
        .unwrap_or("")
        .trim()
        .to_string();
    let preview = records
        .iter()
        .find(|record| is_visible_user(record))
        .map(user_text)
        .unwrap_or_default();
    Ok((
        RawSession {
            id: header_id,
            title,
            cwd,
            updated_at_ms: modified,
            message_count: 0,
            preview,
            is_child: header["delegationDepth"].as_i64().unwrap_or(0) > 0,
        },
        warning,
    ))
}

fn read_prefix_records(
    path: &Path,
    max_frames: usize,
    max_records: usize,
) -> AppResult<(Vec<Value>, Option<String>)> {
    let bytes = read_session_bytes(path)?;
    let mut records = Vec::new();
    let warning = if path.extension().and_then(|value| value.to_str()) == Some("zstd") {
        let decoded = decode_zstd_frames(&bytes, Some(max_frames), MAX_PREFIX_DECOMPRESSED_BYTES)?;
        let text = String::from_utf8(decoded.text)
            .map_err(|_| AppError::Session("DeepSeek Harness session is not valid UTF-8".into()))?;
        push_prefix_lines(&text, max_records, &mut records);
        decoded.warning
    } else {
        let text = String::from_utf8(bytes)
            .map_err(|_| AppError::Session("DeepSeek Harness session is not valid UTF-8".into()))?;
        push_prefix_lines(&text, max_records, &mut records);
        None
    };
    Ok((records, warning))
}

fn push_prefix_lines(text: &str, max_records: usize, records: &mut Vec<Value>) {
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Ok(record) = serde_json::from_str::<Value>(line) {
            records.push(record);
            if records.len() >= max_records {
                return;
            }
        }
    }
}

fn find_session_file(root: &Path, id: &str) -> Option<PathBuf> {
    let uuid = id.strip_prefix("session-").unwrap_or(id);
    let entries = std::fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let workspace = entry.path();
        if !workspace.is_dir() {
            continue;
        }
        for candidate_id in [id, uuid] {
            let candidate = workspace.join(candidate_id);
            if let Some(file) = session_file_in(&candidate) {
                return Some(file);
            }
        }
    }
    None
}

fn session_file_in(dir: &Path) -> Option<PathBuf> {
    for name in ["session.v4.jsonl.zstd", "session.v4.jsonl"] {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(test)]
struct ParsedFile {
    header: Header,
    title: String,
    preview: String,
    message_count: usize,
}

#[cfg(test)]
struct Header {
    id: String,
    cwd: String,
}

#[cfg(test)]
fn parse_file(path: &Path) -> AppResult<ParsedFile> {
    let (records, _) = read_records(path)?;
    let header_value = records
        .iter()
        .find(|record| record["type"].as_str() == Some("session"))
        .ok_or_else(|| AppError::Session("DeepSeek Harness session header is missing".into()))?;
    let version = header_value["version"].as_u64().unwrap_or(0);
    if version != 4 {
        return Err(AppError::Session(format!(
            "Unsupported DeepSeek Harness session version: {version}"
        )));
    }
    let id = header_value["id"]
        .as_str()
        .filter(|value| is_safe_session_id(value))
        .ok_or_else(|| AppError::Session("Invalid DeepSeek Harness session id".into()))?
        .to_string();
    let cwd = header_value["cwd"].as_str().unwrap_or("").to_string();
    let title = records
        .iter()
        .filter(|record| record["type"].as_str() == Some("session/title"))
        .filter_map(|record| record["data"]["title"].as_str())
        .next_back()
        .unwrap_or("")
        .trim()
        .to_string();

    let mut count = 0;
    let mut preview = String::new();
    for record in &records {
        match record["type"].as_str() {
            Some("user/message") if is_visible_user(record) => {
                count += 1;
                if preview.is_empty() {
                    preview = user_text(record);
                }
            }
            Some("assistant/message") if has_assistant_content(record) => {
                count += 1;
            }
            _ => {}
        }
    }
    let title = if title.is_empty() {
        truncate_chars(&preview, 48)
    } else {
        truncate_chars(&title, 120)
    };
    Ok(ParsedFile {
        header: Header { id, cwd },
        title,
        preview,
        message_count: count,
    })
}

fn read_session_bytes(path: &Path) -> AppResult<Vec<u8>> {
    let metadata = std::fs::metadata(path)?;
    if !metadata.is_file() {
        return Err(AppError::InvalidArg(
            "Expected a DeepSeek Harness session file".into(),
        ));
    }
    if metadata.len() > MAX_COMPRESSED_BYTES {
        return Err(AppError::Session(
            "DeepSeek Harness session exceeds the 128 MiB input limit".into(),
        ));
    }
    // DSH keeps appending frames: cap the actual read too, not just the metadata check.
    let file = std::fs::File::open(path)?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_COMPRESSED_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_COMPRESSED_BYTES {
        return Err(AppError::Session(
            "DeepSeek Harness session exceeds the 128 MiB input limit".into(),
        ));
    }
    Ok(bytes)
}

fn read_records(path: &Path) -> AppResult<(Vec<Value>, Option<String>)> {
    let bytes = read_session_bytes(path)?;

    let (text, warning) = if path.extension().and_then(|value| value.to_str()) == Some("zstd") {
        let (decoded, warning) = decompress_frames(&bytes)?;
        (
            String::from_utf8(decoded).map_err(|_| {
                AppError::Session("DeepSeek Harness session is not valid UTF-8".into())
            })?,
            warning,
        )
    } else {
        (
            String::from_utf8(bytes).map_err(|_| {
                AppError::Session("DeepSeek Harness session is not valid UTF-8".into())
            })?,
            None,
        )
    };
    let mut records = Vec::new();
    for (index, line) in text.trim_start_matches('\u{feff}').lines().enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if records.len() == MAX_RECORDS {
            return Err(AppError::Session(
                "DeepSeek Harness session exceeds the 200,000 record limit".into(),
            ));
        }
        let record = serde_json::from_str::<Value>(line).map_err(|err| {
            AppError::Session(format!(
                "Invalid DeepSeek Harness session record at line {}: {err}",
                index + 1
            ))
        })?;
        records.push(record);
    }
    Ok((records, warning))
}

#[derive(Debug)]
struct DecodedFrames {
    text: Vec<u8>,
    /// Number of complete frames; asserted by unit tests.
    #[allow(dead_code)]
    frames: usize,
    warning: Option<String>,
}

/// Decodes concatenated zstd frames by asking zstd itself where each frame ends.
/// Scanning for the magic bytes inside the payload can split a valid frame because
/// the four-byte magic may occur in compressed data.
fn decode_zstd_frames(
    bytes: &[u8],
    max_frames: Option<usize>,
    max_output: usize,
) -> AppResult<DecodedFrames> {
    if !bytes.starts_with(&ZSTD_MAGIC) {
        return Err(AppError::Session(
            "DeepSeek Harness session does not start with a zstd frame".into(),
        ));
    }
    let mut text = Vec::new();
    let mut remaining = bytes;
    let mut frames = 0usize;
    let mut warning = None;

    while !remaining.is_empty() {
        if max_frames.is_some_and(|limit| frames >= limit) {
            break;
        }
        if !remaining.starts_with(&ZSTD_MAGIC) {
            warning = Some(incomplete_tail_warning(frames, remaining.len()));
            break;
        }
        let budget = max_output.saturating_sub(text.len());
        if budget == 0 {
            if max_frames.is_some() && frames > 0 {
                warning = Some(format!(
                    "stopped after {frames} complete zstd frame(s) at the decompressed prefix limit of {max_output} byte(s)"
                ));
                break;
            }
            return Err(AppError::Session(
                "DeepSeek Harness session exceeds the decompressed size limit".into(),
            ));
        }
        let mut decoder = match zstd::stream::read::Decoder::with_buffer(remaining) {
            Ok(decoder) => decoder.single_frame(),
            Err(err) => {
                if frames == 0 {
                    return Err(frame_error(frames, err));
                }
                warning = Some(incomplete_tail_warning(frames, remaining.len()));
                break;
            }
        };
        if let Err(err) = decoder.set_parameter(zstd::zstd_safe::DParameter::WindowLogMax(
            MAX_DECODER_WINDOW_LOG,
        )) {
            if frames == 0 {
                return Err(frame_error(frames, err));
            }
            warning = Some(incomplete_tail_warning(frames, remaining.len()));
            break;
        }
        let mut frame = Vec::new();
        let read = (&mut decoder)
            .take(budget as u64 + 1)
            .read_to_end(&mut frame);
        let after = decoder.into_inner();
        let consumed = remaining.len().saturating_sub(after.len());
        match read {
            Ok(_) if frame.len() > budget => {
                if max_frames.is_some() && frames > 0 {
                    warning = Some(format!(
                        "stopped after {frames} complete zstd frame(s) at the decompressed prefix limit of {max_output} byte(s)"
                    ));
                    break;
                }
                return Err(AppError::Session(
                    "DeepSeek Harness session exceeds the decompressed size limit".into(),
                ));
            }
            Ok(_) if consumed == 0 => {
                if frames == 0 {
                    return Err(AppError::Session(
                        "DeepSeek Harness session contains an empty zstd frame".into(),
                    ));
                }
                warning = Some(incomplete_tail_warning(frames, remaining.len()));
                break;
            }
            Ok(_) => {
                text.extend_from_slice(&frame);
                remaining = after;
                frames += 1;
            }
            Err(err) => {
                if frames == 0 {
                    return Err(frame_error(frames, err));
                }
                warning = Some(incomplete_tail_warning(frames, remaining.len()));
                break;
            }
        }
    }

    Ok(DecodedFrames {
        text,
        frames,
        warning,
    })
}

fn frame_error(index: usize, err: std::io::Error) -> AppError {
    AppError::Session(format!(
        "Cannot decompress DeepSeek Harness session frame {}: {err}",
        index + 1
    ))
}

fn incomplete_tail_warning(frames: usize, tail_bytes: usize) -> String {
    format!(
        "recovered {frames} complete zstd frame(s); skipped an incomplete tail of {tail_bytes} byte(s). The session was still appended or was interrupted while writing."
    )
}

fn decompress_frames(bytes: &[u8]) -> AppResult<(Vec<u8>, Option<String>)> {
    let decoded = decode_zstd_frames(bytes, None, MAX_DECOMPRESSED_BYTES)?;
    Ok((decoded.text, decoded.warning))
}

fn is_visible_user(record: &Value) -> bool {
    record["data"]["role"].as_str() == Some("user")
        && record["data"]["source"]["kind"].as_str() == Some("user")
        && record["data"]["content"]
            .as_array()
            .is_some_and(|content| !content.is_empty())
}

fn user_text(record: &Value) -> String {
    let mut texts = Vec::new();
    if let Some(content) = record["data"]["content"].as_array() {
        for part in content {
            if part["type"].as_str() == Some("text") {
                let text = part["text"].as_str().unwrap_or("").trim();
                if !text.is_empty() {
                    texts.push(text.to_string());
                }
            }
        }
    }
    texts.join("\n")
}

#[cfg(test)]
fn has_assistant_content(record: &Value) -> bool {
    record["data"]["message"]["content"]
        .as_array()
        .is_some_and(|content| {
            content.iter().any(|part| {
                let kind = part["type"].as_str().unwrap_or("");
                match kind {
                    "text" => !part["text"].as_str().unwrap_or("").trim().is_empty(),
                    "reasoning" => !part["text"].as_str().unwrap_or("").trim().is_empty(),
                    "tool-call" => true,
                    _ => false,
                }
            })
        })
}

fn load_file(path: &Path) -> AppResult<(ParsedSession, Option<String>)> {
    let (records, warning) = read_records(path)?;
    let header_value = records
        .iter()
        .find(|record| record["type"].as_str() == Some("session"))
        .ok_or_else(|| AppError::Session("DeepSeek Harness session header is missing".into()))?;
    if header_value["version"].as_u64() != Some(4) {
        return Err(AppError::Session(
            "Unsupported DeepSeek Harness session version".into(),
        ));
    }
    let cwd = header_value["cwd"].as_str().unwrap_or("").to_string();
    if cwd.trim().is_empty() {
        return Err(AppError::Session(
            "DeepSeek Harness session has no workspace path".into(),
        ));
    }
    let mut title = records
        .iter()
        .filter(|record| record["type"].as_str() == Some("session/title"))
        .filter_map(|record| record["data"]["title"].as_str())
        .next_back()
        .unwrap_or("")
        .trim()
        .to_string();
    let first_user = records
        .iter()
        .find(|record| is_visible_user(record))
        .map(user_text)
        .unwrap_or_default();
    if title.is_empty() {
        title = truncate_chars(&first_user, 48);
    }
    let mut builder: Option<EntryBuilder> = None;
    let mut seen_users = HashSet::new();
    let mut call_names: HashMap<String, String> = HashMap::new();

    for record in &records {
        match record["type"].as_str() {
            Some("session") => {
                if builder.is_none() {
                    let created = record["createdAt"]
                        .as_i64()
                        .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
                    builder = Some(EntryBuilder::new(&title, created));
                }
            }
            Some("user/message") if is_visible_user(record) => {
                let id = record["data"]["id"].as_str().unwrap_or("").to_string();
                if !id.is_empty() && !seen_users.insert(id.clone()) {
                    continue;
                }
                let timestamp = message_time(record, chrono::Utc::now().timestamp_millis());
                let content = user_content(record);
                if content.is_empty() {
                    continue;
                }
                let builder = builder.get_or_insert_with(|| EntryBuilder::new(&title, timestamp));
                builder.push(
                    &format!("user-{}", if id.is_empty() { "message" } else { &id }),
                    timestamp,
                    SessionPayload::Message {
                        message: crate::llm::AgentMessage::User { content, timestamp },
                    },
                );
            }
            Some("assistant/message") => {
                let timestamp = message_time(record, chrono::Utc::now().timestamp_millis());
                let mut content = Vec::new();
                if let Some(parts) = record["data"]["message"]["content"].as_array() {
                    for part in parts {
                        match part["type"].as_str() {
                            Some("text") => {
                                let text = part["text"].as_str().unwrap_or("");
                                if !text.trim().is_empty() {
                                    content.push(AssistantContentPart::Text {
                                        text: text.to_string(),
                                    });
                                }
                            }
                            Some("reasoning") => {
                                let thinking = part["text"].as_str().unwrap_or("");
                                if !thinking.trim().is_empty() {
                                    content.push(AssistantContentPart::Thinking {
                                        thinking: thinking.to_string(),
                                        thinking_signature: part["thinkingSignature"]
                                            .as_str()
                                            .map(ToString::to_string),
                                    });
                                }
                            }
                            Some("tool-call") => {
                                let Some(call_id) = part["id"].as_str() else {
                                    continue;
                                };
                                if call_id.is_empty() {
                                    continue;
                                }
                                let name = part["name"].as_str().unwrap_or("tool").to_string();
                                call_names.insert(call_id.to_string(), name.clone());
                                content.push(AssistantContentPart::ToolCall {
                                    id: call_id.to_string(),
                                    name,
                                    arguments: tool_arguments(&part["arguments"]),
                                });
                            }
                            _ => {}
                        }
                    }
                }
                if content.is_empty() {
                    continue;
                }
                let source = &record["data"]["message"]["source"];
                let provider = source["provider"].as_str().unwrap_or("").to_string();
                let model = source["model"].as_str().unwrap_or("").to_string();
                let api = api_protocol(source["replayState"]["response"]["api"].as_str());
                let stop = stop_reason(source["replayState"]["response"]["stopReason"].as_str());
                let usage = usage_from_tokens(&record["data"]["usage"]);
                let message_id = record["data"]["message"]["id"]
                    .as_str()
                    .map(ToString::to_string)
                    .unwrap_or_else(|| format!("assistant-{timestamp}"));
                let builder = builder.get_or_insert_with(|| EntryBuilder::new(&title, timestamp));
                builder.push(
                    &format!("assistant-{message_id}"),
                    timestamp,
                    assistant_message(content, provider, model, api, usage, stop, timestamp),
                );
            }
            Some("tool/result") => {
                let message = &record["data"]["message"];
                let Some(call_id) = message["toolCallId"].as_str() else {
                    continue;
                };
                let tool_name = call_names
                    .get(call_id)
                    .cloned()
                    .unwrap_or_else(|| "tool".to_string());
                let timestamp = message_time(record, chrono::Utc::now().timestamp_millis());
                let content = tool_result_content(message);
                let is_error = message["isError"].as_bool().unwrap_or(false);
                let builder = builder.get_or_insert_with(|| EntryBuilder::new(&title, timestamp));
                builder.push(
                    &format!("tool-result-{call_id}"),
                    timestamp,
                    SessionPayload::Message {
                        message: crate::llm::AgentMessage::ToolResult {
                            tool_call_id: call_id.to_string(),
                            tool_name,
                            content,
                            is_error,
                            details: None,
                            timestamp,
                        },
                    },
                );
            }
            _ => {}
        }
    }

    let builder = builder.ok_or_else(|| {
        AppError::Session("DeepSeek Harness session has no importable messages".into())
    })?;
    let title = if !title.is_empty() {
        truncate_chars(&title, 120)
    } else if !first_user.is_empty() {
        truncate_chars(&first_user, 48)
    } else {
        "DeepSeek Harness session".to_string()
    };
    Ok((
        ParsedSession {
            title,
            cwd,
            entries: builder.finish(),
        },
        warning,
    ))
}

fn user_content(record: &Value) -> Vec<UserContentPart> {
    let mut content = Vec::new();
    if let Some(parts) = record["data"]["content"].as_array() {
        for part in parts {
            match part["type"].as_str() {
                Some("text") => {
                    let text = part["text"].as_str().unwrap_or("");
                    if !text.trim().is_empty() {
                        content.push(UserContentPart::Text {
                            text: text.to_string(),
                        });
                    }
                }
                Some("image") => {
                    if let (Some(data), Some(mime)) = (
                        part["data"].as_str(),
                        part["mimeType"]
                            .as_str()
                            .or_else(|| part["mediaType"].as_str()),
                    ) {
                        content.push(UserContentPart::Image {
                            data: data.to_string(),
                            mime_type: mime.to_string(),
                        });
                    }
                }
                _ => {}
            }
        }
    }
    content
}

fn tool_result_content(message: &Value) -> Vec<ToolResultContentPart> {
    let mut content = Vec::new();
    if let Some(parts) = message["content"].as_array() {
        for part in parts {
            match part["type"].as_str() {
                Some("text") => {
                    let text = part["text"].as_str().unwrap_or("");
                    if !text.trim().is_empty() {
                        content.push(ToolResultContentPart::Text {
                            text: text.to_string(),
                        });
                    }
                }
                Some("image") => {
                    if let (Some(data), Some(mime)) = (
                        part["data"].as_str(),
                        part["mimeType"]
                            .as_str()
                            .or_else(|| part["mediaType"].as_str()),
                    ) {
                        content.push(ToolResultContentPart::Image {
                            data: data.to_string(),
                            mime_type: mime.to_string(),
                        });
                    }
                }
                _ => {}
            }
        }
    }
    if content.is_empty() {
        content.push(ToolResultContentPart::Text {
            text: String::new(),
        });
    }
    content
}

fn tool_arguments(value: &Value) -> Value {
    if let Some(text) = value.as_str() {
        return serde_json::from_str(text).unwrap_or_else(|_| value.clone());
    }
    value.clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn frame(records: &[Value]) -> Vec<u8> {
        let mut text = String::new();
        for record in records {
            text.push_str(&serde_json::to_string(record).unwrap());
            text.push('\n');
        }
        zstd::stream::encode_all(text.as_bytes(), 3).unwrap()
    }

    fn fixture() -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("pragent-dsh-import-{}", uuid::Uuid::new_v4()));
        // 真实 DSH 目录名是裸 uuid；旧版本才带 `session-` 前缀。
        let session_dir = dir.join("sessions").join("--C-work--").join("test-1");
        std::fs::create_dir_all(&session_dir).unwrap();
        let file = session_dir.join("session.v4.jsonl.zstd");
        let mut bytes = Vec::new();
        bytes.extend(frame(&[
            json!({
                "type": "session",
                "version": 4,
                "id": "session-test-1",
                "createdAt": 1_700_000_000_000i64,
                "cwd": r"C:\work",
                "delegationDepth": 0
            }),
            json!({
                "type": "session/title",
                "seq": 1,
                "time": 1_700_000_000_050i64,
                "data": {"title": "DSH demo"}
            }),
        ]));
        bytes.extend(frame(&[json!({
            "type": "user/message",
            "seq": 2,
            "time": 1_700_000_000_100i64,
            "data": {
                "role": "user",
                "id": "u1",
                "source": {"kind": "user"},
                "content": [{"type": "text", "text": "hi from DSH"}]
            }
        })]));
        bytes.extend(frame(&[json!({
            "type": "user/message",
            "seq": 3,
            "time": 1_700_000_000_150i64,
            "data": {
                "role": "user",
                "id": "u2",
                "source": {"kind": "progress-rules"},
                "content": [{"type": "text", "text": "internal reminder"}]
            }
        })]));
        bytes.extend(frame(&[json!({
            "type": "assistant/message",
            "seq": 4,
            "time": 1_700_000_000_200i64,
            "data": {
                "message": {
                    "role": "assistant",
                    "id": "a1",
                    "source": {
                        "kind": "model",
                        "provider": "provider-x",
                        "model": "model-y",
                        "replayState": {
                            "response": {
                                "api": "openai-completions",
                                "stopReason": "toolUse"
                            }
                        }
                    },
                    "content": [
                        {"type": "reasoning", "text": "think first"},
                        {"type": "text", "text": "answer text"},
                        {"type": "tool-call", "id": "call-1", "name": "Read", "arguments": "{\"path\":\"README.md\"}"}
                    ]
                },
                "usage": {
                    "inputTokens": 100,
                    "outputTokens": 20,
                    "totalTokens": 120,
                    "cacheReadTokens": 40
                }
            }
        })]));
        bytes.extend(frame(&[json!({
            "type": "tool/result",
            "seq": 5,
            "time": 1_700_000_000_300i64,
            "data": {
                "message": {
                    "role": "tool",
                    "toolCallId": "call-1",
                    "content": [{"type": "text", "text": "file body"}],
                    "isError": false
                }
            }
        })]));
        std::fs::write(&file, bytes).unwrap();
        (dir, file)
    }

    #[test]
    fn dsh_scan_and_load_merge_frames_and_keep_tool_pairs() {
        let (dir, file) = fixture();
        let summary = parse_file(&file).unwrap();
        assert_eq!(summary.header.id, "session-test-1");
        assert_eq!(summary.header.cwd, r"C:\work");
        assert_eq!(summary.title, "DSH demo");
        assert_eq!(summary.preview, "hi from DSH");
        assert_eq!(summary.message_count, 2);

        let (parsed, warnings) = load_file(&file).unwrap();
        assert!(warnings.is_none());
        assert_eq!(parsed.title, "DSH demo");
        let values: Vec<_> = parsed
            .entries
            .iter()
            .map(|entry| serde_json::to_value(&entry.payload).unwrap())
            .collect();
        assert_eq!(values[0]["type"], "session_info");
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "user"
                && value["message"]["content"][0]["text"] == "hi from DSH"
        }));
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "assistant"
                && value["message"]["content"].as_array().is_some_and(|parts| {
                    parts.iter().any(|part| part["type"] == "thinking")
                        && parts.iter().any(|part| part["type"] == "toolCall")
                })
        }));
        assert!(values.iter().any(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "toolResult"
                && value["message"]["toolCallId"] == "call-1"
                && value["message"]["content"][0]["text"] == "file body"
        }));
        assert!(!values
            .iter()
            .any(|value| value.to_string().contains("internal reminder")));
        assert!(find_session_file(&dir.join("sessions"), "session-test-1").is_some());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn dsh_scan_reads_projcache_without_reparsing_history() {
        let (home, _file) = fixture();
        assert!(cache_summary(&home.join("missing"), "test-1", 1).is_none());
        let cache_dir = home
            .join("storages")
            .join("session_projcache")
            .join("sessions");
        std::fs::create_dir_all(&cache_dir).unwrap();
        std::fs::write(
            cache_dir.join("test-1.json"),
            serde_json::to_vec(&json!({
                "version": 7,
                "record": {
                    "identity": {"cwd": r"D:\cached"},
                    "rows": {
                        "title": {"val": "cached title"},
                        "titleInput": {"val": {"first": {"text": "cached preview"}}},
                        "sessionListMetadata": {"val": {"lastPromptAt": 1_700_000_000_500i64}}
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let (sessions, warnings) = scan_root(&home.join("sessions"), 10).unwrap();
        assert!(warnings.is_empty());
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "session-test-1");
        assert_eq!(sessions[0].title, "cached title");
        assert_eq!(sessions[0].preview, "cached preview");
        assert_eq!(sessions[0].cwd, r"D:\cached");
        assert_eq!(sessions[0].message_count, 0);
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn decode_uses_real_zstd_frame_boundaries_not_payload_magic() {
        // Random bytes plus injected magic sequences are incompressible enough that
        // zstd stores them in raw blocks, so the frame payload itself contains the
        // four-byte magic. A naive magic scan would split the frame there.
        fn payload(seed: u64) -> Vec<u8> {
            let mut state = seed;
            let mut data = Vec::new();
            while data.len() < 64 * 1024 {
                // splitmix64: fully avalanched output is incompressible, so zstd stores
                // it in raw blocks together with the injected magic bytes.
                state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
                let mut z = state;
                z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
                z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
                data.extend_from_slice(&(z ^ (z >> 31)).to_le_bytes());
                if data.len() % 4096 < 8 {
                    data.extend_from_slice(&ZSTD_MAGIC);
                }
            }
            data
        }

        let mut found = None;
        for seed in 1..200 {
            let data = payload(seed);
            let compressed = zstd::stream::encode_all(data.as_slice(), 1).unwrap();
            if compressed
                .windows(ZSTD_MAGIC.len())
                .skip(1)
                .any(|window| window == ZSTD_MAGIC)
            {
                found = Some((data, compressed));
                break;
            }
        }
        let (data, compressed) = found.expect("no zstd frame payload contained magic bytes");
        let decoded = decode_zstd_frames(&compressed, None, MAX_DECOMPRESSED_BYTES).unwrap();
        assert_eq!(decoded.frames, 1);
        assert_eq!(decoded.text, data);
        assert!(decoded.warning.is_none());
    }

    #[test]
    fn decode_recovers_complete_frames_before_a_truncated_tail() {
        let first_text = "{\"type\":\"session\"}\n";
        let second_text = "{\"type\":\"user/message\"}\n";
        let first = zstd::stream::encode_all(first_text.as_bytes(), 3).unwrap();
        let second = zstd::stream::encode_all(second_text.as_bytes(), 3).unwrap();
        let mut bytes = first;
        bytes.extend_from_slice(&second[..second.len() / 2]);

        let decoded = decode_zstd_frames(&bytes, None, MAX_DECOMPRESSED_BYTES).unwrap();
        assert_eq!(decoded.frames, 1);
        assert_eq!(decoded.text, first_text.as_bytes());
        let warning = decoded.warning.expect("truncated tail must be reported");
        assert!(warning.contains("skipped an incomplete tail"), "{warning}");
    }

    #[test]
    fn decode_stops_at_the_decompressed_size_limit() {
        let text = "x".repeat(4096);
        let compressed = zstd::stream::encode_all(text.as_bytes(), 3).unwrap();
        let err = decode_zstd_frames(&compressed, None, 128).unwrap_err();
        assert!(err.to_string().contains("decompressed size limit"), "{err}");
    }

    #[test]
    fn load_file_survives_a_truncated_final_frame_and_warns() {
        let (dir, file) = fixture();
        let mut bytes = std::fs::read(&file).unwrap();
        let tail = zstd::stream::encode_all(&b"{\"type\":\"session/title\"}\n"[..], 3).unwrap();
        bytes.extend_from_slice(&tail[..tail.len() / 2]);
        std::fs::write(&file, bytes).unwrap();

        let (parsed, warning) = load_file(&file).unwrap();
        assert!(warning.is_some());
        assert_eq!(parsed.title, "DSH demo");
        let _ = std::fs::remove_dir_all(dir);
    }
}
