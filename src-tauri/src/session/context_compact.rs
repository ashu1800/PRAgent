use std::collections::HashSet;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::config::write_file_atomic_private;
use crate::error::AppResult;
use crate::llm::{AgentMessage, ToolResultContentPart};

const TOOL_RESULT_COMPACT_THRESHOLD_CHARS: usize = 48_000;
const TOOL_RESULT_HEAD_CHARS: usize = 12_000;
const TOOL_RESULT_TAIL_CHARS: usize = 8_000;
const SHADOW_MAX_BYTES: u64 = 256 * 1024 * 1024;

/// 分阶段观察掩码触发水位（60%–75% 区间）：在 90% LLM 摘要压缩前先做无损掩码。
pub(crate) const OBSERVATION_MASK_TRIGGER_PERCENT: u32 = 65;
pub(crate) const OBSERVATION_MASK_MIN_CHARS: usize = 1_200;
pub(crate) const OBSERVATION_MASK_MIN_SAVED_CHARS: usize = 8_000;
pub(crate) const OBSERVATION_MASK_PREFIX: &str = "[Observation masked:";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ObservationMaskPlan {
    pub through_entry_id: String,
    pub masked_results: usize,
    pub saved_chars: usize,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct ObservationMaskStats {
    pub masked_results: usize,
    pub saved_chars: usize,
}

/// 仅对成功的、非关键控制类且长度超阈值的纯文本工具结果执行观察掩码。
pub(crate) fn maskable_tool_result_chars(message: &AgentMessage) -> Option<usize> {
    let AgentMessage::ToolResult {
        tool_name,
        content,
        is_error,
        ..
    } = message
    else {
        return None;
    };
    if *is_error
        || super::skill_context::full_read(message).is_some()
        || matches!(
            tool_name.as_str(),
            "todo_write" | "exit_plan_mode" | "record_verification" | "ask_user"
        )
        || content.is_empty()
    {
        return None;
    }
    let mut chars = 0usize;
    let mut first_text = None;
    for part in content {
        let ToolResultContentPart::Text { text } = part else {
            return None;
        };
        if first_text.is_none() {
            first_text = Some(text.as_str());
        }
        chars = chars.saturating_add(text.chars().count());
    }
    if content.len() == 1 && first_text.is_some_and(|t| t.starts_with(OBSERVATION_MASK_PREFIX)) {
        return None;
    }
    (chars > OBSERVATION_MASK_MIN_CHARS).then_some(chars)
}

pub(crate) fn masked_observation_placeholder(tool_name: &str, original_chars: usize) -> String {
    format!(
        "{OBSERVATION_MASK_PREFIX} {tool_name} output ({original_chars} chars) omitted to preserve context budget; call the tool again if exact output is needed.]"
    )
}

/// 估算掩码某条结果实际能省下的字符数（已考虑 48k 本地小切与 SmartContext 预览可能先缩短文本）。
pub(crate) fn estimate_mask_saved_chars(
    tool_name: &str,
    raw_chars: usize,
    smart_preview_chars: Option<usize>,
) -> usize {
    let effective = if let Some(preview_chars) = smart_preview_chars {
        preview_chars
    } else if raw_chars > TOOL_RESULT_COMPACT_THRESHOLD_CHARS {
        TOOL_RESULT_HEAD_CHARS + TOOL_RESULT_TAIL_CHARS + 120
    } else {
        raw_chars
    };
    let placeholder_chars = masked_observation_placeholder(tool_name, raw_chars)
        .chars()
        .count();
    effective.saturating_sub(placeholder_chars)
}

pub(crate) fn should_mask_observations(
    context_window: u32,
    auto_compact_percent: u32,
    used_tokens: u32,
) -> bool {
    // 达到摘要阈值后不能先折叠，否则旧用量失效，本地重估可能跳过本次压缩。
    let used = u64::from(used_tokens) * 100;
    let window = u64::from(context_window);
    used >= window * u64::from(OBSERVATION_MASK_TRIGGER_PERCENT)
        && used < window * u64::from(auto_compact_percent)
}

/// 仅对 `tool_call_ids` 命中的旧工具结果做原地占位替换，保留 `ToolCall`/`ToolResult` 配对完整。
pub(crate) fn mask_tool_results_by_id(
    messages: &mut [AgentMessage],
    tool_call_ids: &HashSet<&str>,
) -> ObservationMaskStats {
    let mut stats = ObservationMaskStats::default();
    if tool_call_ids.is_empty() {
        return stats;
    }
    for message in messages.iter_mut() {
        let Some(chars) = maskable_tool_result_chars(message) else {
            continue;
        };
        let AgentMessage::ToolResult {
            tool_call_id,
            tool_name,
            content,
            ..
        } = message
        else {
            continue;
        };
        if !tool_call_ids.contains(tool_call_id.as_str()) {
            continue;
        }
        let placeholder = masked_observation_placeholder(tool_name, chars);
        let placeholder_chars = placeholder.chars().count();
        *content = vec![ToolResultContentPart::Text { text: placeholder }];
        stats.masked_results += 1;
        stats.saved_chars = stats
            .saved_chars
            .saturating_add(chars.saturating_sub(placeholder_chars));
    }
    stats
}

pub(crate) fn is_masked_observation_message(message: &AgentMessage) -> bool {
    matches!(
        message,
        AgentMessage::ToolResult { content, .. }
            if content.len() == 1
                && matches!(
                    &content[0],
                    ToolResultContentPart::Text { text } if text.starts_with(OBSERVATION_MASK_PREFIX)
                )
    )
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ContextCompactStats {
    pub compacted_results: usize,
    pub saved_chars: usize,
    pub shadow_files: Vec<String>,
}

/// 仅对成功的纯文本工具结果做确定性小切；用于 UI 统计时不写 shadow。
pub fn compact_tool_results(messages: &mut [AgentMessage]) -> ContextCompactStats {
    compact_tool_results_inner(messages, ShadowMode::UiStats)
}

/// 对模型请求副本中的超长成功工具结果做小切。shadow 写入失败时保留原文。
pub fn compact_tool_results_with_shadow(
    messages: &mut [AgentMessage],
    session_id: Option<&str>,
    shadow_root: Option<&Path>,
) -> ContextCompactStats {
    compact_tool_results_inner(
        messages,
        ShadowMode::WriteShadow {
            session_id,
            shadow_root,
        },
    )
}

/// 候选压缩校验专用：与 `compact_tool_results_with_shadow` 使用相同的可用性判定和截断结果，
/// 但不创建目录或覆盖既有 shadow 文件，避免被拒绝的候选污染活动会话。
pub(crate) fn compact_tool_results_preview(
    messages: &mut [AgentMessage],
    session_id: Option<&str>,
    shadow_root: Option<&Path>,
) -> ContextCompactStats {
    compact_tool_results_inner(
        messages,
        ShadowMode::Preview {
            session_id,
            shadow_root,
        },
    )
}

enum ShadowMode<'a> {
    UiStats,
    WriteShadow {
        session_id: Option<&'a str>,
        shadow_root: Option<&'a Path>,
    },
    Preview {
        session_id: Option<&'a str>,
        shadow_root: Option<&'a Path>,
    },
}

fn shadow_target_available(root: &Path, session_id: &str) -> bool {
    if session_id.trim().is_empty() {
        return false;
    }
    let dir = root.join(session_id);
    if dir.exists() {
        return dir.is_dir();
    }
    dir.ancestors()
        .skip(1)
        .find(|ancestor| ancestor.exists())
        .is_some_and(Path::is_dir)
}

fn compact_tool_results_inner(
    messages: &mut [AgentMessage],
    mode: ShadowMode<'_>,
) -> ContextCompactStats {
    let mut stats = ContextCompactStats::default();
    let allow_without_shadow = matches!(mode, ShadowMode::UiStats);
    let preview_available = match mode {
        ShadowMode::Preview {
            session_id: Some(id),
            shadow_root: Some(root),
        } => shadow_target_available(root, id),
        _ => false,
    };
    let shadow_dir = match mode {
        ShadowMode::WriteShadow {
            session_id: Some(id),
            shadow_root: Some(root),
        } if !id.trim().is_empty() => ensure_shadow_dir(root, id).ok(),
        _ => None,
    };
    for message in messages.iter_mut() {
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
        // 内容寻址文件名避免压缩改变消息下标后覆盖或复用错误的 shadow 备份。
        let shadow_path = shadow_dir.as_ref().map(|dir| {
            let digest = format!("{:x}", Sha256::digest(original.as_bytes()));
            dir.join(format!("{}.txt", &digest[..24]))
        });
        if let Some(path) = shadow_path.as_ref() {
            if write_shadow(path, original.as_bytes()).is_err() {
                continue;
            }
        } else if !allow_without_shadow && !preview_available {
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
    fn preview_compaction_matches_shadow_truncation_without_writing_files() {
        let root =
            std::env::temp_dir().join(format!("pragent-shadow-preview-{}", uuid::Uuid::new_v4()));
        let text = format!("HEAD{}TAIL", "x".repeat(60_000));
        let mut preview_msgs = vec![result(text.clone(), false, None)];
        let preview_stats =
            compact_tool_results_preview(&mut preview_msgs, Some("session-1"), Some(&root));
        assert_eq!(preview_stats.compacted_results, 1);
        assert!(preview_stats.shadow_files.is_empty());
        assert!(!root.exists());

        let mut missing_msgs = vec![result(text.clone(), false, None)];
        assert_eq!(
            compact_tool_results_preview(&mut missing_msgs, Some("session-1"), None)
                .compacted_results,
            0
        );

        let mut shadow_msgs = vec![result(text, false, None)];
        let shadow_stats =
            compact_tool_results_with_shadow(&mut shadow_msgs, Some("session-1"), Some(&root));
        assert_eq!(shadow_stats.compacted_results, 1);
        assert_eq!(preview_stats.saved_chars, shadow_stats.saved_chars);
        assert_eq!(
            serde_json::to_value(&preview_msgs).unwrap(),
            serde_json::to_value(&shadow_msgs).unwrap()
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn shadow_filename_is_content_addressed_across_message_indices() {
        let root =
            std::env::temp_dir().join(format!("pragent-shadow-hash-{}", uuid::Uuid::new_v4()));
        let text = format!("HEAD{}TAIL", "y".repeat(60_000));
        let mut first = vec![result(text.clone(), false, None)];
        let stats_first =
            compact_tool_results_with_shadow(&mut first, Some("session-1"), Some(&root));
        assert_eq!(stats_first.compacted_results, 1);
        assert_eq!(stats_first.shadow_files.len(), 1);

        let mut shifted = vec![
            result("short".into(), false, None),
            result(text, false, None),
        ];
        let stats_shifted =
            compact_tool_results_with_shadow(&mut shifted, Some("session-1"), Some(&root));
        assert_eq!(stats_shifted.compacted_results, 1);
        assert_eq!(stats_shifted.shadow_files, stats_first.shadow_files);
        let dir = root.join("session-1");
        assert_eq!(std::fs::read_dir(dir).unwrap().count(), 1);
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

    #[test]
    fn observation_mask_yields_to_auto_compaction_at_threshold() {
        assert!(!should_mask_observations(272_000, 90, 312_700));
        assert!(!should_mask_observations(272_000, 90, 244_800));
        assert!(should_mask_observations(272_000, 90, 244_799));
        assert!(!should_mask_observations(100_000, 75, 75_000));
        assert!(should_mask_observations(100_000, 75, 74_999));
    }

    #[test]
    fn observation_mask_filters_eligible_results_and_respects_watermark_threshold() {
        assert!(!should_mask_observations(0, 90, 100_000));
        assert!(!should_mask_observations(100_000, 60, 70_000));
        assert!(!should_mask_observations(100_000, 90, 64_999));
        assert!(should_mask_observations(100_000, 90, 65_000));

        let big = "a".repeat(3_000);
        let mut messages = vec![
            AgentMessage::ToolResult {
                tool_call_id: "c1".into(),
                tool_name: "read".into(),
                content: vec![ToolResultContentPart::Text { text: big.clone() }],
                is_error: false,
                details: None,
                timestamp: 0,
            },
            AgentMessage::ToolResult {
                tool_call_id: "c2".into(),
                tool_name: "read".into(),
                content: vec![ToolResultContentPart::Text { text: big.clone() }],
                is_error: true,
                details: None,
                timestamp: 0,
            },
            AgentMessage::ToolResult {
                tool_call_id: "c3".into(),
                tool_name: "todo_write".into(),
                content: vec![ToolResultContentPart::Text { text: big.clone() }],
                is_error: false,
                details: None,
                timestamp: 0,
            },
            AgentMessage::ToolResult {
                tool_call_id: "c4".into(),
                tool_name: "read".into(),
                content: vec![ToolResultContentPart::Text { text: big }],
                is_error: false,
                details: None,
                timestamp: 0,
            },
        ];
        let ids: HashSet<&str> = ["c1", "c2", "c3"].into_iter().collect();
        let stats = mask_tool_results_by_id(&mut messages, &ids);
        assert_eq!(stats.masked_results, 1);
        assert!(is_masked_observation_message(&messages[0]));
        assert!(!is_masked_observation_message(&messages[1]));
        assert!(!is_masked_observation_message(&messages[2]));
        assert!(!is_masked_observation_message(&messages[3]));
        // Second pass is a no-op on already-masked entries.
        assert_eq!(
            mask_tool_results_by_id(&mut messages, &ids).masked_results,
            0
        );
        // SmartContext preview length caps estimated savings.
        assert!(estimate_mask_saved_chars("bash", 30_000, Some(2_048)) < 2_048);
    }
}
