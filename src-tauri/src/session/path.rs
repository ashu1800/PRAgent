use std::path::{Path, PathBuf};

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
    let ts = Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ");
    session_dir_for_cwd(cwd).join(format!("{ts}_{session_id}.jsonl"))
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
        if let Ok(Some(summary)) = read_session_summary(&p) {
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

fn read_session_summary(path: &Path) -> AppResult<Option<SessionSummary>> {
    let content = std::fs::read_to_string(path)?;
    let mut lines = content.lines();
    let Some(raw_first) = lines.next() else {
        return Ok(None);
    };
    let first = raw_first.trim_start_matches('\u{FEFF}');
    let Ok(header) = serde_json::from_str::<SessionHeader>(first) else {
        return Ok(None);
    };
    if header.record_type != "session" {
        return Ok(None);
    }

    let mut entry_count = 0usize;
    let mut name: Option<String> = None;
    let mut preview_text = String::new();
    let mut updated_at = header.timestamp.clone();
    let mut has_user_message = false;

    for line in lines {
        if line.trim().is_empty() {
            continue;
        }
        entry_count += 1;
        if let Ok(parsed) = serde_json::from_str::<SessionLine>(line) {
            updated_at = parsed.timestamp.clone();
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

    if preview_text.is_empty() {
        preview_text = "New session".to_string();
    }

    Ok(Some(SessionSummary {
        session_id: header.id,
        session_path: path.to_string_lossy().to_string(),
        cwd: header.cwd,
        name,
        preview_text,
        updated_at,
        entry_count,
        has_user_message,
        origin: header.origin,
        parent_session: header.parent_session,
    }))
}
