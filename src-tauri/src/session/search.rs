use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, ErrorKind, Read};
use std::path::Path;

use regex::{Match, Regex, RegexBuilder};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::llm::{AgentMessage, AssistantContentPart, UserContentPart};
use crate::session::manager::SessionManager;
use crate::session::schema::{SessionHeader, SessionPayload};

const MAX_QUERY_CHARS: usize = 128;
const MAX_HITS: usize = 100;
const MAX_SESSIONS: usize = 250;
const MAX_DIR_ENTRIES: usize = 8_192;
const MAX_SESSION_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
const MAX_HEADER_BYTES: u64 = 64 * 1024;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SessionSearchFilters {
    project: Option<String>,
    updated_since: Option<chrono::DateTime<chrono::Utc>>,
    archive: ArchiveFilter,
    archived_session_ids: HashSet<String>,
    include_old_branches: bool,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
enum ArchiveFilter {
    #[default]
    Active,
    Archived,
    All,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchHit {
    session_id: String,
    session_path: String,
    cwd: String,
    session_name: Option<String>,
    entry_id: String,
    branch_leaf_id: Option<String>,
    snippet: String,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum SearchLimitReason {
    Hits,
    ScanBudget,
    SessionCount,
    DirectoryEntries,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchResult {
    hits: Vec<SessionSearchHit>,
    limited: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    limit_reason: Option<SearchLimitReason>,
}

fn mark_limited(result: &mut SessionSearchResult, reason: SearchLimitReason) {
    result.limited = true;
    result.limit_reason.get_or_insert(reason);
}

pub fn search_sessions(
    root: &Path,
    query: &str,
    filters: &SessionSearchFilters,
) -> AppResult<SessionSearchResult> {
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
                mark_limited(&mut result, SearchLimitReason::ScanBudget);
                continue;
            }
        };
        for entry in entries {
            if seen == MAX_DIR_ENTRIES {
                mark_limited(&mut result, SearchLimitReason::DirectoryEntries);
                break 'listing;
            }
            seen += 1;
            let Ok((entry, file_type)) = entry.and_then(|entry| {
                let file_type = entry.file_type()?;
                Ok((entry, file_type))
            }) else {
                mark_limited(&mut result, SearchLimitReason::ScanBudget);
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
                if let Some(since) = filters.updated_since {
                    let Some(modified) = modified else {
                        mark_limited(&mut result, SearchLimitReason::ScanBudget);
                        continue;
                    };
                    if chrono::DateTime::<chrono::Utc>::from(modified) < since {
                        continue;
                    }
                }
                candidates.push((modified, path));
            }
        }
    }
    candidates.sort_unstable_by(|(a_time, a_path), (b_time, b_path)| {
        b_time.cmp(a_time).then_with(|| b_path.cmp(a_path))
    });
    let mut budget = MAX_TOTAL_BYTES;
    let mut sessions = 0;
    for (_, path) in candidates {
        if budget == 0 || sessions == MAX_SESSIONS {
            mark_limited(
                &mut result,
                if budget == 0 {
                    SearchLimitReason::ScanBudget
                } else {
                    SearchLimitReason::SessionCount
                },
            );
            break;
        }
        let Ok(checked) = path.canonicalize() else {
            mark_limited(&mut result, SearchLimitReason::ScanBudget);
            continue;
        };
        if checked != path || !checked.starts_with(&root) {
            continue;
        }
        let Ok(file) = File::open(&checked) else {
            mark_limited(&mut result, SearchLimitReason::ScanBudget);
            continue;
        };
        let Ok(metadata) = file.metadata() else {
            mark_limited(&mut result, SearchLimitReason::ScanBudget);
            continue;
        };
        if !metadata.is_file() {
            mark_limited(&mut result, SearchLimitReason::ScanBudget);
            continue;
        }
        let cap = MAX_SESSION_BYTES.min(budget);
        let mut reader = BufReader::new(file.take(cap));
        let mut bytes = Vec::new();
        let header_read = reader
            .by_ref()
            .take(MAX_HEADER_BYTES)
            .read_until(b'\n', &mut bytes);
        budget -= bytes.len() as u64;
        let Some(header) = header_read.ok().and_then(|_| parse_header(&bytes)) else {
            budget -= reader.buffer().len() as u64;
            mark_limited(&mut result, SearchLimitReason::ScanBudget);
            continue;
        };
        if !matches_filters(&header, filters) {
            budget -= reader.buffer().len() as u64;
            continue;
        }
        sessions += 1;
        if metadata.len() >= cap {
            budget -= reader.buffer().len() as u64;
            mark_limited(&mut result, SearchLimitReason::ScanBudget);
            continue;
        }
        let header_length = bytes.len();
        let read = reader.read_to_end(&mut bytes);
        budget -= (bytes.len() - header_length) as u64;
        if read.is_err() || bytes.len() as u64 == cap {
            mark_limited(&mut result, SearchLimitReason::ScanBudget);
            continue;
        }
        let Some(manager) = std::str::from_utf8(&bytes)
            .ok()
            .and_then(|text| SessionManager::from_jsonl(&path, text).ok())
        else {
            mark_limited(&mut result, SearchLimitReason::ScanBudget);
            continue;
        };
        if !manager.load_warnings.is_empty() {
            mark_limited(&mut result, SearchLimitReason::ScanBudget);
        }
        let session_name = manager
            .session_name()
            .map(|name| name.chars().take(120).collect::<String>());
        let session_path = path.to_string_lossy();
        if session_path.len() > 4_096 || manager.header.id.len() > 128 {
            mark_limited(&mut result, SearchLimitReason::ScanBudget);
            continue;
        }
        let cwd = manager
            .header
            .project_cwd()
            .chars()
            .take(256)
            .collect::<String>();
        let active = manager.active_path_entries();
        let active_ids: HashSet<_> = active.iter().map(|entry| entry.id.as_str()).collect();
        let mut leaf_by_id = HashMap::new();
        let entries: Box<dyn Iterator<Item = _>> = if filters.include_old_branches {
            Box::new(manager.entries.iter().rev())
        } else {
            Box::new(active.into_iter().rev())
        };
        for entry in entries {
            let active = active_ids.contains(entry.id.as_str());
            let leaf = if !active {
                let leaf = leaf_by_id
                    .remove(entry.id.as_str())
                    .unwrap_or(entry.id.as_str());
                if !matches!(entry.payload, SessionPayload::Unknown) || leaf != entry.id {
                    if let Some(parent) = entry.parent_id.as_deref() {
                        leaf_by_id.entry(parent).or_insert(leaf);
                    }
                }
                Some(leaf)
            } else {
                None
            };
            let SessionPayload::Message { message } = &entry.payload else {
                continue;
            };
            if let Some(snippet) = find_message_text(message, &needle) {
                if entry.id.len() > 128 || leaf.is_some_and(|leaf| leaf.len() > 128) {
                    mark_limited(&mut result, SearchLimitReason::ScanBudget);
                    continue;
                }
                if result.hits.len() == MAX_HITS {
                    mark_limited(&mut result, SearchLimitReason::Hits);
                    return Ok(result);
                }
                result.hits.push(SessionSearchHit {
                    session_id: manager.header.id.clone(),
                    session_path: session_path.to_string(),
                    cwd: cwd.clone(),
                    session_name: session_name.clone(),
                    entry_id: entry.id.clone(),
                    branch_leaf_id: leaf.map(str::to_owned),
                    snippet,
                });
            }
        }
    }
    Ok(result)
}

fn parse_header(bytes: &[u8]) -> Option<SessionHeader> {
    if !bytes.ends_with(b"\n") {
        return None;
    }
    let text = std::str::from_utf8(bytes)
        .ok()?
        .trim_start_matches('\u{feff}');
    let header: SessionHeader = serde_json::from_str(text).ok()?;
    (header.record_type == "session").then_some(header)
}

fn matches_filters(header: &SessionHeader, filters: &SessionSearchFilters) -> bool {
    if header.origin.as_deref() == Some("subagent")
        || filters.project.as_deref().is_some_and(|project| {
            if cfg!(windows) {
                let key = |path: &str| {
                    path.trim_end_matches(['/', '\\'])
                        .replace('/', "\\")
                        .to_lowercase()
                };
                key(project) != key(header.project_cwd())
            } else {
                Path::new(project) != Path::new(header.project_cwd())
            }
        })
    {
        return false;
    }
    let archived = filters.archived_session_ids.contains(&header.id);
    match filters.archive {
        ArchiveFilter::Active => !archived,
        ArchiveFilter::Archived => archived,
        ArchiveFilter::All => true,
    }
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
        let old = session
            .append_payload(SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "private旧分支".into(),
                    }],
                    timestamp: 1,
                },
            })
            .unwrap();
        let old_tip = session
            .append_payload(SessionPayload::SessionInfo {
                name: Some("old branch marker".into()),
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
        let filters = SessionSearchFilters::default();
        let found = search_sessions(&root, "NéEdLe", &filters).unwrap();
        let private = search_sessions(&root, "private", &filters).unwrap();
        let archived = SessionSearchFilters {
            project: Some(root.to_string_lossy().into_owned()),
            updated_since: Some(chrono::Utc::now() - chrono::Duration::days(1)),
            archive: ArchiveFilter::Archived,
            archived_session_ids: HashSet::from([session.header.id.clone()]),
            include_old_branches: true,
        };
        let old_match = search_sessions(&root, "旧", &archived).unwrap();
        assert_eq!(old_match.hits.len(), 1);
        assert_eq!(old_match.hits[0].entry_id, old.id);
        assert_eq!(
            old_match.hits[0].branch_leaf_id.as_deref(),
            Some(old_tip.id.as_str())
        );
        assert!(search_sessions(&root, "附件", &archived)
            .unwrap()
            .hits
            .is_empty());
        let wrong_project = SessionSearchFilters {
            project: Some("/elsewhere/project".into()),
            ..archived
        };
        assert!(search_sessions(&root, "旧", &wrong_project)
            .unwrap()
            .hits
            .is_empty());
        let future = SessionSearchFilters {
            project: None,
            updated_since: Some(chrono::Utc::now() + chrono::Duration::days(1)),
            ..wrong_project
        };
        assert!(search_sessions(&root, "旧", &future)
            .unwrap()
            .hits
            .is_empty());
        let active_only = SessionSearchFilters {
            updated_since: None,
            archive: ArchiveFilter::Active,
            ..future
        };
        assert!(search_sessions(&root, "旧", &active_only)
            .unwrap()
            .hits
            .is_empty());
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
        let limited = search_sessions(&root, "repeat-search", &filters).unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert!(limited.limited);
        assert!(matches!(
            limited.limit_reason,
            Some(SearchLimitReason::Hits)
        ));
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
