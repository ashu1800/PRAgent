use std::fs::{self, File};
use std::io::{ErrorKind, Read};
use std::path::Path;

use regex::{Match, Regex, RegexBuilder};
use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::llm::{AgentMessage, AssistantContentPart, UserContentPart};
use crate::session::manager::SessionManager;
use crate::session::schema::SessionPayload;

const MAX_QUERY_CHARS: usize = 128;
const MAX_HITS: usize = 30;
const MAX_SESSIONS: usize = 100;
const MAX_DIR_ENTRIES: usize = 4_096;
const MAX_SESSION_BYTES: u64 = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchHit {
    session_id: String,
    session_path: String,
    cwd: String,
    session_name: Option<String>,
    entry_id: String,
    snippet: String,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchResult {
    hits: Vec<SessionSearchHit>,
    limited: bool,
}

/// Searches only persisted active branches under the application's session root.
pub fn search_sessions(root: &Path, query: &str) -> AppResult<SessionSearchResult> {
    let query = query.trim();
    let mut result = SessionSearchResult::default();
    if query.is_empty() {
        return Ok(result);
    }
    if query.chars().take(MAX_QUERY_CHARS + 1).count() > MAX_QUERY_CHARS {
        return Err(AppError::InvalidArg(
            "Session search query is too long".into(),
        ));
    }
    let needle = RegexBuilder::new(&regex::escape(query))
        .case_insensitive(true)
        .build()
        .map_err(|e| AppError::InvalidArg(e.to_string()))?;
    let root = match root.canonicalize() {
        Ok(path) => path,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(result),
        Err(error) => return Err(error.into()),
    };

    // ponytail: bounded scan of recent session files; use a local index only if this limit is too restrictive.
    let mut directories = vec![(root.clone(), true)];
    let mut candidates = Vec::new();
    let mut seen = 0;
    'listing: while let Some((dir, top_level)) = directories.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if top_level => return Err(error.into()),
            Err(_) => {
                result.limited = true;
                continue;
            }
        };
        for entry in entries {
            if seen == MAX_DIR_ENTRIES {
                result.limited = true;
                break 'listing;
            }
            seen += 1;
            let Ok((entry, file_type)) = entry.and_then(|entry| {
                let file_type = entry.file_type()?;
                Ok((entry, file_type))
            }) else {
                result.limited = true;
                continue;
            };
            let path = entry.path();
            if top_level && file_type.is_dir() {
                // Windows junctions can appear as directories; only enumerate real descendants.
                if let Ok(path) = path.canonicalize() {
                    if path.parent() == Some(root.as_path()) {
                        directories.push((path, false));
                    }
                }
            } else if file_type.is_file() && path.extension().is_some_and(|ext| ext == "jsonl") {
                let modified = entry.metadata().and_then(|meta| meta.modified()).ok();
                candidates.push((modified, path));
            }
        }
    }
    candidates.sort_unstable_by(|(a_time, a_path), (b_time, b_path)| {
        b_time.cmp(a_time).then_with(|| b_path.cmp(a_path))
    });
    result.limited |= candidates.len() > MAX_SESSIONS;

    let mut budget = MAX_TOTAL_BYTES;
    for (_, path) in candidates.into_iter().take(MAX_SESSIONS) {
        let Ok(checked) = path.canonicalize() else {
            result.limited = true;
            continue;
        };
        if checked != path || !checked.starts_with(&root) {
            continue;
        }
        let Ok(file) = File::open(&checked) else {
            result.limited = true;
            continue;
        };
        let cap = MAX_SESSION_BYTES.min(budget);
        if !file
            .metadata()
            .is_ok_and(|meta| meta.is_file() && meta.len() < cap)
        {
            result.limited = true;
            continue;
        }
        let mut bytes = Vec::new();
        let read = file.take(cap).read_to_end(&mut bytes);
        budget -= bytes.len() as u64;
        if read.is_err() || bytes.len() as u64 == cap {
            result.limited = true;
            continue;
        }
        let Some(manager) = std::str::from_utf8(&bytes)
            .ok()
            .and_then(|text| SessionManager::from_jsonl(&path, text).ok())
        else {
            result.limited = true;
            continue;
        };
        if manager.header.record_type != "session"
            || manager.header.origin.as_deref() == Some("subagent")
        {
            continue;
        }
        let session_name = manager
            .session_name()
            .map(|name| name.chars().take(120).collect::<String>());
        let session_path = path.to_string_lossy();
        if session_path.len() > 4_096 || manager.header.id.len() > 128 {
            result.limited = true;
            continue;
        }
        let cwd = manager
            .header
            .project_cwd()
            .chars()
            .take(256)
            .collect::<String>();
        for entry in manager.active_path_entries().into_iter().rev() {
            let SessionPayload::Message { message } = &entry.payload else {
                continue;
            };
            if let Some(snippet) = find_message_text(message, &needle) {
                if entry.id.len() > 128 {
                    result.limited = true;
                    continue;
                }
                if result.hits.len() == MAX_HITS {
                    result.limited = true;
                    return Ok(result);
                }
                result.hits.push(SessionSearchHit {
                    session_id: manager.header.id.clone(),
                    session_path: session_path.to_string(),
                    cwd: cwd.clone(),
                    session_name: session_name.clone(),
                    entry_id: entry.id.clone(),
                    snippet,
                });
            }
        }
    }
    Ok(result)
}

fn find_message_text(message: &AgentMessage, query: &Regex) -> Option<String> {
    match message {
        AgentMessage::User { content, .. } => {
            let raw = content
                .iter()
                .filter_map(|part| match part {
                    UserContentPart::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            let body = raw
                .split_once("\n\n<attached_files>\n")
                .map_or(raw.as_str(), |(body, _)| body)
                .trim();
            if (body.starts_with("<goal_continue ") && body.ends_with("</goal_continue>"))
                || (body.starts_with("<system-reminder>") && body.ends_with("</system-reminder>"))
            {
                return None;
            }
            query.find(body).map(|matched| snippet(body, matched))
        }
        AgentMessage::Assistant { content, .. } => content.iter().find_map(|part| {
            let AssistantContentPart::Text { text } = part else {
                return None;
            };
            query.find(text).map(|matched| snippet(text, matched))
        }),
        AgentMessage::ToolResult { .. } => None,
    }
}

fn snippet(text: &str, matched: Match<'_>) -> String {
    let start = text[..matched.start()]
        .char_indices()
        .rev()
        .take(48)
        .last()
        .map_or(matched.start(), |(i, _)| i);
    let end = text[matched.end()..]
        .char_indices()
        .nth(72)
        .map_or(text.len(), |(i, _)| matched.end() + i);
    let excerpt = text[start..end]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        "{}{excerpt}{}",
        if start > 0 { "…" } else { "" },
        if end < text.len() { "…" } else { "" }
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::models::ApiProtocol;
    use crate::config::settings::ThinkingLevel;
    use crate::llm::ToolResultContentPart;

    #[test]
    fn search_keeps_active_branch_and_only_indexes_message_body() {
        let root = std::env::temp_dir().join(format!("pragent-search-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let mut session = SessionManager::create_with_options(
            &root,
            Some(&root),
            true,
            "test",
            "model",
            ThinkingLevel::Off,
            None,
        )
        .unwrap();
        let base = session
            .append_payload(SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "第一条 NÉEDLE\n\n<attached_files>\nprivate附件\n</attached_files>"
                            .into(),
                    }],
                    timestamp: 0,
                },
            })
            .unwrap();
        session
            .append_payload(SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "private旧分支".into(),
                    }],
                    timestamp: 1,
                },
            })
            .unwrap();
        let active = session
            .append_payload_under(
                Some(base.id),
                SessionPayload::Message {
                    message: AgentMessage::Assistant {
                        content: vec![
                            AssistantContentPart::Thinking {
                                thinking: "private推理".into(),
                                thinking_signature: None,
                            },
                            AssistantContentPart::Text {
                                text: format!("{} 这是 néedle 的结果", "测".repeat(80)),
                            },
                        ],
                        api: ApiProtocol::OpenaiCompletions,
                        provider: "test".into(),
                        model: "model".into(),
                        usage: None,
                        stop_reason: None,
                        error_message: None,
                        timestamp: 2,
                    },
                },
            )
            .unwrap();
        session
            .append_payload(SessionPayload::Message {
                message: AgentMessage::ToolResult {
                    tool_call_id: "call".into(),
                    tool_name: "read".into(),
                    content: vec![ToolResultContentPart::Text {
                        text: "private工具".into(),
                    }],
                    is_error: false,
                    details: None,
                    timestamp: 3,
                },
            })
            .unwrap();
        let found = search_sessions(&root, "NéEdLe").unwrap();
        let private = search_sessions(&root, "private").unwrap();
        for i in 0..=MAX_HITS {
            session
                .append_payload(SessionPayload::Message {
                    message: AgentMessage::User {
                        content: vec![UserContentPart::Text {
                            text: format!("repeat-search {i}"),
                        }],
                        timestamp: 4,
                    },
                })
                .unwrap();
        }
        let limited = search_sessions(&root, "repeat-search").unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert!(limited.limited);
        assert_eq!(limited.hits.len(), MAX_HITS);
        assert!(!found.limited);
        assert_eq!(found.hits.len(), 2);
        assert_eq!(found.hits[0].entry_id, active.id);
        assert!(found.hits[0].snippet.starts_with('…'));
        assert!(found.hits[0].snippet.contains("这是 néedle 的结果"));
        assert_eq!(found.hits[1].snippet, "第一条 NÉEDLE");
        assert!(private.hits.is_empty());
    }
}
