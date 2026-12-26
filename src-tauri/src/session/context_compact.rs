use std::path::{Path, PathBuf};

use crate::config::write_file_atomic_private;
use crate::error::AppResult;
use crate::llm::{AgentMessage, ToolResultContentPart};

const TOOL_RESULT_COMPACT_THRESHOLD_CHARS: usize = 48_000;
const TOOL_RESULT_HEAD_CHARS: usize = 12_000;
const TOOL_RESULT_TAIL_CHARS: usize = 8_000;
const SHADOW_MAX_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ContextCompactStats {
    pub compacted_results: usize,
    pub saved_chars: usize,
    pub shadow_files: Vec<String>,
}

/// 仅对成功的纯文本工具结果做确定性小切；用于 UI 统计时不写 shadow。
pub fn compact_tool_results(messages: &mut [AgentMessage]) -> ContextCompactStats {
    compact_tool_results_inner(messages, None, None, true)
}

/// 对模型请求副本中的超长成功工具结果做小切。shadow 写入失败时保留原文。
pub fn compact_tool_results_with_shadow(
    messages: &mut [AgentMessage],
    session_id: Option<&str>,
    shadow_root: Option<&Path>,
) -> ContextCompactStats {
    compact_tool_results_inner(messages, session_id, shadow_root, false)
}

fn compact_tool_results_inner(
    messages: &mut [AgentMessage],
    session_id: Option<&str>,
    shadow_root: Option<&Path>,
    allow_without_shadow: bool,
) -> ContextCompactStats {
    let mut stats = ContextCompactStats::default();
    let shadow_dir = match (session_id, shadow_root) {
        (Some(id), Some(root)) if !id.trim().is_empty() => ensure_shadow_dir(root, id).ok(),
        _ => None,
    };
    for (index, message) in messages.iter_mut().enumerate() {
        let AgentMessage::ToolResult {
            content,
            is_error,
            details,
            ..
        } = message
        else {
            continue;
        };
        if *is_error || details.is_some() || content.len() != 1 {
            continue;
        }
        let ToolResultContentPart::Text { text } = &mut content[0] else {
            continue;
        };
        let char_count = text.chars().count();
        if char_count <= TOOL_RESULT_COMPACT_THRESHOLD_CHARS {
            continue;
        }
        let original = text.clone();
        let shadow_path = shadow_dir
            .as_ref()
            .map(|dir| dir.join(format!("{index:08}.txt")));
        if let Some(path) = shadow_path.as_ref() {
            if write_shadow(path, original.as_bytes()).is_err() {
                continue;
            }
        } else if !allow_without_shadow {
            // 生产路径没有可靠的 shadow 目标时必须保留原文。
            continue;
        }
        let head: String = original.chars().take(TOOL_RESULT_HEAD_CHARS).collect();
        let tail: String = original
            .chars()
            .skip(char_count.saturating_sub(TOOL_RESULT_TAIL_CHARS))
            .collect();
        let omitted = char_count.saturating_sub(head.chars().count() + tail.chars().count());
        *text = format!(
            "{head}\n\n[本地上下文小切：中间 {omitted} 个字符已省略；原始工具结果保存在 PRAgent 会话记录与本地 shadow 备份中。]\n\n{tail}"
        );
        stats.compacted_results += 1;
        stats.saved_chars += char_count.saturating_sub(text.chars().count());
        if let Some(path) = shadow_path {
            stats.shadow_files.push(path.to_string_lossy().into_owned());
        }
    }
    stats
}

fn ensure_shadow_dir(root: &Path, session_id: &str) -> AppResult<PathBuf> {
    let dir = root.join(session_id);
    std::fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
    }
    rotate_shadow_dir(&dir)?;
    Ok(dir)
}

fn write_shadow(path: &Path, bytes: &[u8]) -> AppResult<()> {
    if let Ok(existing) = std::fs::read(path) {
        if existing == bytes {
            return Ok(());
        }
    }
    write_file_atomic_private(path, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

fn rotate_shadow_dir(dir: &Path) -> AppResult<()> {
    let mut files = Vec::new();
    let mut total = 0u64;
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        let size = entry.metadata()?.len();
        total = total.saturating_add(size);
        files.push((entry.path(), entry.metadata()?.modified().ok(), size));
    }
    files.sort_by_key(|(_, modified, _)| *modified);
    for (path, _, size) in files {
        if total <= SHADOW_MAX_BYTES {
            break;
        }
        let _ = std::fs::remove_file(path);
        total = total.saturating_sub(size);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::ToolResultContentPart;

    fn result(text: String, is_error: bool, details: Option<serde_json::Value>) -> AgentMessage {
        AgentMessage::ToolResult {
            tool_call_id: "call-1".into(),
            tool_name: "read".into(),
            content: vec![ToolResultContentPart::Text { text }],
            is_error,
            details,
            timestamp: 0,
        }
    }

    #[test]
    fn compacts_only_long_success_text_and_keeps_head_tail_with_shadow() {
        let root = std::env::temp_dir().join(format!("pragent-shadow-{}", uuid::Uuid::new_v4()));
        let mut messages = vec![result(
            format!("HEAD{}TAIL", "x".repeat(60_000)),
            false,
            None,
        )];
        let stats = compact_tool_results_with_shadow(&mut messages, Some("session-1"), Some(&root));
        assert_eq!(stats.compacted_results, 1);
        assert_eq!(stats.shadow_files.len(), 1);
        let shadow = std::fs::read_to_string(&stats.shadow_files[0]).unwrap();
        assert!(shadow.starts_with("HEAD"));
        assert!(shadow.ends_with("TAIL"));
        let compacted = match &messages[0] {
            AgentMessage::ToolResult { content, .. } => match &content[0] {
                ToolResultContentPart::Text { text } => text,
                _ => unreachable!(),
            },
            _ => unreachable!(),
        };
        assert!(compacted.starts_with("HEAD"));
        assert!(compacted.ends_with("TAIL"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn missing_shadow_destination_fails_closed() {
        let mut messages = vec![result("x".repeat(60_000), false, None)];
        assert_eq!(
            compact_tool_results_with_shadow(&mut messages, Some("session-1"), None)
                .compacted_results,
            0
        );
    }

    #[test]
    fn keeps_errors_details_and_short_results_unchanged() {
        let short = "short".to_string();
        let error = "e".repeat(60_000);
        let detailed = "d".repeat(60_000);
        let mut messages = vec![
            result(short.clone(), false, None),
            result(error.clone(), true, None),
            result(
                detailed.clone(),
                false,
                Some(serde_json::json!({"status":"ok"})),
            ),
        ];
        assert_eq!(compact_tool_results(&mut messages).compacted_results, 0);
    }
}
