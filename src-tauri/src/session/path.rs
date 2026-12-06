use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::config::paths::PiPaths;
use crate::error::AppResult;
use crate::llm::{AgentMessage, UserContentPart};
use crate::session::schema::{SessionHeader, SessionLine, SessionPayload};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub session_id: String,
    pub session_path: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_cwd: Option<String>,
    pub name: Option<String>,
    pub preview_text: String,
    pub updated_at: String,
    pub entry_count: usize,
    pub has_user_message: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session: Option<String>,
}

pub fn encode_cwd(cwd: &Path) -> String {
    let raw = cwd.to_string_lossy();
    let trimmed = raw.trim_start_matches(['/', '\\']);
    let replaced: String = trimmed
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' => '-',
            _ => c,
        })
        .collect();
    format!("--{replaced}--")
}

pub fn session_dir_for_cwd(cwd: &Path) -> PathBuf {
    PiPaths::resolve().sessions_dir().join(encode_cwd(cwd))
}

pub fn new_session_file_path(cwd: &Path, session_id: &str) -> PathBuf {
    new_session_file_path_in(&PiPaths::resolve(), cwd, session_id)
}

pub(crate) fn new_session_file_path_in(paths: &PiPaths, cwd: &Path, session_id: &str) -> PathBuf {
    let ts = Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ");
    paths
        .sessions_dir()
        .join(encode_cwd(cwd))
        .join(format!("{ts}_{session_id}.jsonl"))
}

pub fn list_sessions(cwd_filter: Option<&Path>, limit: usize) -> AppResult<Vec<SessionSummary>> {
    let paths = PiPaths::resolve();
    let root = match cwd_filter {
        Some(cwd) => session_dir_for_cwd(cwd),
        None => paths.sessions_dir(),
    };
    list_sessions_in_root(&root, cwd_filter.is_some(), limit)
}

pub fn list_sessions_in_root(
    root: &Path,
    single_dir: bool,
    limit: usize,
) -> AppResult<Vec<SessionSummary>> {
    if !root.exists() {
        return Ok(Vec::new());
    }

    let mut jsonl_files = Vec::new();
    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                jsonl_files.push(p);
            } else if !single_dir && p.is_dir() {
                if let Ok(sub_entries) = std::fs::read_dir(&p) {
                    for sub in sub_entries.flatten() {
                        let sp = sub.path();
                        if sp.is_file() && sp.extension().and_then(|e| e.to_str()) == Some("jsonl")
                        {
                            jsonl_files.push(sp);
                        }
                    }
                }
            }
        }
    }

    let mut summaries = Vec::new();
    for p in jsonl_files {
        if let Some(summary) = cached_session_summary(&p) {
            if summary.origin.as_deref() == Some("subagent") {
                continue;
            }
            summaries.push(summary);
        }
    }

    summaries.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.session_path.cmp(&a.session_path))
    });
    summaries.truncate(limit);
    Ok(summaries)
}

/// Lines scanned per session file for the list view. Only the first user preview and the
/// latest name are needed; `updated_at` comes from the file mtime so long files are not
/// read in full just to sort the list.
const SUMMARY_SCAN_LINES: usize = 50;
/// Bytes read from the tail to find the latest `SessionInfo` (renames are appended).
const SUMMARY_TAIL_BYTES: u64 = 64 * 1024;

pub(crate) fn read_session_header(path: &Path) -> AppResult<SessionHeader> {
    use std::io::{BufRead, Read};
    let file = std::fs::File::open(path)?;
    let mut line = String::new();
    std::io::BufReader::new(file.take(64 * 1024)).read_line(&mut line)?;
    let header: SessionHeader = serde_json::from_str(line.trim_start_matches('\u{FEFF}'))?;
    if header.record_type != "session" {
        return Err(crate::error::AppError::InvalidArg(
            "Invalid session header".into(),
        ));
    }
    Ok(header)
}

#[derive(Clone)]
struct CachedSummary {
    modified: Option<std::time::SystemTime>,
    len: u64,
    summary: Option<SessionSummary>,
}

/// `session_list` runs after every open/create/fork and on every workspace switch. Scanning a
/// file means reading its head and tail; the files themselves rarely change, so memoize by
/// (mtime, size). Appends and renames both bump mtime, so entries self-invalidate.
static SUMMARY_CACHE: LazyLock<Mutex<HashMap<PathBuf, CachedSummary>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

const SUMMARY_CACHE_MAX: usize = 512;

fn cached_session_summary(path: &Path) -> Option<SessionSummary> {
    let meta = std::fs::metadata(path).ok();
    let modified = meta.as_ref().and_then(|m| m.modified().ok());
    let len = meta.as_ref().map_or(0, |m| m.len());
    {
        let cache = SUMMARY_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = cache.get(path) {
            if hit.modified == modified && hit.len == len {
                return hit.summary.clone();
            }
        }
    }

    let summary = read_session_summary(path).ok().flatten();
    let mut cache = SUMMARY_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= SUMMARY_CACHE_MAX {
        cache.clear();
    }
    cache.insert(
        path.to_path_buf(),
        CachedSummary {
            modified,
            len,
            summary: summary.clone(),
        },
    );
    summary
}

fn read_session_summary(path: &Path) -> AppResult<Option<SessionSummary>> {
    // mtime tracks the last appended entry (entries are appended line by line); fall back
    // to the header timestamp if the stat fails rather than failing the whole list.
    let updated_at = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .map(|t| chrono::DateTime::<Utc>::from(t).to_rfc3339())
        .unwrap_or_default();

    let mut file = std::fs::File::open(path)?;
    let file_len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut entry_count = 0usize;
    let mut name: Option<String> = None;
    let mut preview_text = String::new();
    let mut has_user_message = false;

    let header = {
        use std::io::BufRead;
        let mut lines = std::io::BufReader::new(&mut file).lines();
        let Some(raw_first) = lines.next() else {
            return Ok(None);
        };
        let first = raw_first?.trim_start_matches('\u{FEFF}').to_string();
        let Ok(parsed_header) = serde_json::from_str::<SessionHeader>(&first) else {
            return Ok(None);
        };
        if parsed_header.record_type != "session" {
            return Ok(None);
        }

        let mut scanned_to_eof = true;
        for (line_idx, line) in lines.enumerate() {
            if line_idx >= SUMMARY_SCAN_LINES {
                scanned_to_eof = false;
                break;
            }
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            entry_count += 1;
            // Most lines are tool results (often hundreds of KB of file bodies or base64
            // images) and assistant turns; parsing them costs far more than the whole list
            // needs. Only user messages and `SessionInfo` markers contribute to a summary.
            if !line.contains("\"user\"") && !line.contains("session_info") {
                continue;
            }
            if let Ok(parsed) = SessionLine::from_jsonl(&line) {
                match parsed.payload {
                    SessionPayload::SessionInfo { name: Some(val) } => {
                        name = Some(val);
                    }
                    SessionPayload::SessionInfo { name: None } => {}
                    SessionPayload::Message {
                        message: AgentMessage::User { content, .. },
                    } => {
                        has_user_message = true;
                        if preview_text.is_empty() {
                            for part in content {
                                if let UserContentPart::Text { text } = part {
                                    let clean = text.trim();
                                    if !clean.is_empty() {
                                        preview_text = clean.chars().take(120).collect();
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        (parsed_header, scanned_to_eof)
    };
    let (header, scanned_to_eof) = header;
    // Renames append `SessionInfo` at the end, which the bounded head scan misses whenever a
    // session exceeds `SUMMARY_SCAN_LINES` — even when total file size is still <= 64 KB.
    // Skip `SessionInfo { name: None }` queue markers so they never mask the real title.
    if !scanned_to_eof {
        use std::io::{Read, Seek, SeekFrom};
        let tail_start = file_len.saturating_sub(SUMMARY_TAIL_BYTES);
        let mut tail = String::new();
        if file.seek(SeekFrom::Start(tail_start)).is_ok() && file.read_to_string(&mut tail).is_ok()
        {
            for line in tail.lines().rev() {
                // Renames are the only tail payload that matters; skip parsing tool results.
                if !line.contains("session_info") {
                    continue;
                }
                let Ok(parsed) = SessionLine::from_jsonl(line) else {
                    continue;
                };
                if let SessionPayload::SessionInfo { name: Some(latest) } = parsed.payload {
                    name = Some(latest);
                    break;
                }
            }
        }
    }

    if preview_text.is_empty() {
        preview_text = "New session".to_string();
    }
    let updated_at = if updated_at.is_empty() {
        header.timestamp.clone()
    } else {
        updated_at
    };

    Ok(Some(SessionSummary {
        session_id: header.id,
        session_path: path.to_string_lossy().to_string(),
        cwd: header.cwd,
        project_cwd: header.worktree.map(|worktree| worktree.project_cwd),
        name,
        preview_text,
        updated_at,
        entry_count,
        has_user_message,
        origin: header.origin,
        parent_session: header.parent_session,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_skips_heavy_tool_lines_but_keeps_preview_and_user_flag() {
        let dir =
            std::env::temp_dir().join(format!("pragent_summary_filter_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        let header = SessionHeader {
            worktree: None,
            record_type: "session".to_string(),
            version: 3,
            id: "sess-filter".to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            cwd: dir.to_string_lossy().to_string(),
            parent_session: None,
            origin: None,
            delegation_depth: None,
        };
        // A tool result with a multi-hundred-KB base64 blob sits between the user prompt and
        // the end of the head scan. It must not break preview detection, and must not be parsed.
        let tool_result = format!(
            r#"{{"id":"tr","parentId":"a","timestamp":"2026-01-01T00:00:02Z","type":"message","message":{{"role":"toolResult","toolCallId":"c1","toolName":"read","content":[{{"type":"image","data":"{}","mimeType":"image/png"}}],"isError":false,"timestamp":1}}}}"#,
            "A".repeat(400_000)
        );
        let user = r#"{"id":"u","parentId":null,"timestamp":"2026-01-01T00:00:01Z","type":"message","message":{"role":"user","content":[{"type":"text","text":"  修复会话加载性能  "}],"timestamp":1}}"#;
        let body = format!(
            "{}\n{user}\n{tool_result}\n",
            serde_json::to_string(&header).unwrap()
        );
        std::fs::write(&path, body).unwrap();

        let summary = read_session_summary(&path).unwrap().unwrap();
        assert_eq!(summary.preview_text, "修复会话加载性能");
        assert!(summary.has_user_message);
        assert_eq!(summary.entry_count, 2, "every non-empty line is counted");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn summary_picks_up_rename_appended_after_head_scan() {
        let dir = std::env::temp_dir().join(format!("pragent_summary_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        let header = SessionHeader {
            worktree: None,
            record_type: "session".to_string(),
            version: 3,
            id: "sess".to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            cwd: dir.to_string_lossy().to_string(),
            parent_session: None,
            origin: None,
            delegation_depth: None,
        };
        let filler = (0..80)
            .map(|i| {
                format!(
                    r#"{{"id":"f{i}","parentId":null,"timestamp":"2026-01-01T00:00:01Z","type":"message","message":{{"role":"user","content":[{{"type":"text","text":"{}"}}],"timestamp":1}}}}"#,
                    "x".repeat(2000)
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let rename = r#"{"id":"n1","parentId":null,"timestamp":"2026-01-01T00:00:09Z","type":"session_info","name":"renamed"}"#;
        std::fs::write(
            &path,
            format!(
                "{}\n{filler}\n{rename}\n",
                serde_json::to_string(&header).unwrap()
            ),
        )
        .unwrap();
        assert!(std::fs::metadata(&path).unwrap().len() > SUMMARY_TAIL_BYTES);

        let summary = read_session_summary(&path).unwrap().unwrap();
        assert_eq!(summary.name.as_deref(), Some("renamed"));
        assert!(
            summary.updated_at.starts_with("20"),
            "mtime-based updated_at"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn summary_picks_up_rename_after_scan_limit_under_tail_bytes_and_skips_none_markers() {
        let dir =
            std::env::temp_dir().join(format!("pragent_summary_small_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        let header = SessionHeader {
            worktree: None,
            record_type: "session".to_string(),
            version: 3,
            id: "sess-small".to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            cwd: dir.to_string_lossy().to_string(),
            parent_session: None,
            origin: None,
            delegation_depth: None,
        };
        let filler = (0..65)
            .map(|i| {
                format!(
                    r#"{{"id":"f{i}","parentId":null,"timestamp":"2026-01-01T00:00:01Z","type":"message","message":{{"role":"user","content":[{{"type":"text","text":"prompt {i}"}}],"timestamp":1}}}}"#,
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let rename = r#"{"id":"n1","parentId":null,"timestamp":"2026-01-01T00:00:09Z","type":"session_info","name":"指南针2611 Go 项目熟悉"}"#;
        let none_marker = r#"{"id":"n2","parentId":null,"timestamp":"2026-01-01T00:00:10Z","type":"session_info","name":null}"#;
        std::fs::write(
            &path,
            format!(
                "{}\n{filler}\n{rename}\n{none_marker}\n",
                serde_json::to_string(&header).unwrap()
            ),
        )
        .unwrap();
        assert!(std::fs::metadata(&path).unwrap().len() <= SUMMARY_TAIL_BYTES);

        let summary = read_session_summary(&path).unwrap().unwrap();
        assert_eq!(summary.name.as_deref(), Some("指南针2611 Go 项目熟悉"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
