use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde::{Deserialize, Serialize};

use super::input_queue::SessionInputQueue;
use crate::agent::state::QueuedInput;
use crate::agent::todo::{self, TodoItem};
use crate::config::models::{resolve_session_model, ResolvedProvider};
use crate::config::paths::PiPaths;
use crate::config::settings::{PiSettings, ThinkingLevel};
use crate::error::{AppError, AppResult};
use crate::llm::{AgentMessage, AssistantContentPart, ToolResultContentPart, UserContentPart};
use crate::session::goal::GoalState;
use crate::session::path::{new_session_file_path, new_session_file_path_in};
use crate::session::schema::{
    CompactionDetails, DisplayEntry, PermissionMode, SessionHeader, SessionLine, SessionPayload,
    SessionTreeNode,
};
use crate::session::team::{TeamState, TeamView};
use crate::session::timeline::{TimelineState, TimelineView};
use crate::workspace::worktree::SessionWorktree;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextStats {
    pub estimated_tokens: u32,
    pub context_window: u32,
    pub usage_ratio: f64,
    pub compaction_count: usize,
    pub system_tokens: u32,
    pub system_prompt_tokens: u32,
    pub tools_tokens: u32,
    pub messages_tokens: u32,
    pub uncached_input_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub local_compacted_results: usize,
    #[serde(default)]
    pub local_compaction_saved_chars: usize,
    #[serde(default)]
    pub local_shadow_files: usize,
    #[serde(default)]
    pub masked_results: usize,
    #[serde(default)]
    pub masked_saved_chars: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLoadedState {
    pub session_id: String,
    pub session_path: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<SessionWorktree>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub worktree_unavailable: bool,
    pub name: Option<String>,
    pub active_leaf_id: Option<String>,
    pub active_provider: String,
    pub active_model_id: String,
    pub thinking_level: ThinkingLevel,
    pub plan_mode: bool,
    #[serde(default)]
    pub permission_mode: PermissionMode,
    pub goal_state: Option<GoalState>,
    #[serde(default)]
    pub todo_list: Vec<TodoItem>,
    pub timeline_view: TimelineView,
    pub team_view: TeamView,
    pub linear_entries: Vec<DisplayEntry>,
    pub total_entries: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub load_warnings: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recovered_inputs: Vec<QueuedInput>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_unknown_tool_outcomes: bool,
    pub context_stats: ContextStats,
}

impl SessionLoadedState {
    /// 首次加载时省去工具图片的原始数据和重复的 diff，用户附件保持不变。
    pub fn slim_for_display(&mut self) {
        slim_display_entries(&mut self.linear_entries);
    }
}

/// 历史显示负载里单段工具结果正文超过此字符数时，只默认传末尾预览。
pub(crate) const MAX_DISPLAY_TOOL_TEXT_CHARS: usize = 12_000;
/// 超长工具结果默认优先传末尾，保留末尾的字符数。
pub(crate) const TAIL_DISPLAY_TOOL_TEXT_CHARS: usize = 4_000;
/// 显示负载的 details 字段：记录被按需延迟加载的文本内容下标与原始字符数。
pub(crate) const LAZY_TOOL_TEXT_PARTS_FIELD: &str = "lazyTextParts";

/// 保留图片的 MIME 类型和内容下标，展开工具记录时按需从会话取回原图。
/// 超长文本只保留末尾预览，并在 `details.lazyTextParts` 记录原文字符数，
/// 其他元数据、内容下标配对与工具调用关联保持不变。
pub(crate) fn slim_display_entries(entries: &mut [DisplayEntry]) {
    for entry in entries {
        let DisplayEntry::Message {
            message: AgentMessage::ToolResult {
                content, details, ..
            },
            ..
        } = entry
        else {
            continue;
        };
        let mut lazy_parts = serde_json::json!({});
        let mut has_lazy_text = false;
        for (index, part) in content.iter_mut().enumerate() {
            match part {
                ToolResultContentPart::Image { data, .. } => {
                    *data = String::new();
                }
                ToolResultContentPart::Text { text } => {
                    let char_count = text.chars().count();
                    if char_count <= MAX_DISPLAY_TOOL_TEXT_CHARS {
                        continue;
                    }
                    // 默认优先传末尾：只留下最后一段预览，全文按需从会话原文取回。
                    let tail: String = text
                        .chars()
                        .skip(char_count.saturating_sub(TAIL_DISPLAY_TOOL_TEXT_CHARS))
                        .collect();
                    *text = tail;
                    if let Some(obj) = lazy_parts.as_object_mut() {
                        obj.insert(
                            format!("{index}"),
                            serde_json::json!({ "totalChars": char_count }),
                        );
                    }
                    has_lazy_text = true;
                }
            }
        }
        if has_lazy_text {
            if details.as_ref().is_none_or(|d| !d.is_object()) {
                *details = Some(serde_json::json!({}));
            }
            if let Some(obj) = details.as_mut().and_then(|d| d.as_object_mut()) {
                obj.remove("diff");
                obj.insert(LAZY_TOOL_TEXT_PARTS_FIELD.to_string(), lazy_parts);
            }
        } else if let Some(obj) = details.as_mut().and_then(|d| d.as_object_mut()) {
            obj.remove("diff");
        }
    }
}

pub struct SessionContextBuild {
    pub llm_messages: Vec<AgentMessage>,
    pub(crate) result_history: crate::context::History,
    pub(crate) verification_turn: Option<String>,
    pub display_entries: Vec<DisplayEntry>,
    pub active_provider: String,
    pub active_model_id: String,
    pub thinking_level: ThinkingLevel,
    pub plan_mode: bool,
    pub goal_state: Option<GoalState>,
    pub todo_list: Vec<TodoItem>,
    compacted_todo_reminder: Option<String>,
    pub(super) compacted_skill_paths: Vec<String>,
    pub(crate) todo_result_missing: bool,
    pub timeline_state: TimelineState,
    pub team_state: TeamState,
    pub compaction_count: usize,
    pub prompt_cache_key: String,
    pub estimated_tokens: u32,
    pub local_compact_stats: crate::session::context_compact::ContextCompactStats,
    pub(crate) observation_mask_stats: crate::session::context_compact::ObservationMaskStats,
    /// Index in `llm_messages` where messages after the latest compaction boundary start.
    /// Everything before it is compaction summary + kept history, not sent as-is to the LLM.
    pub post_compaction_msg_start: usize,
    /// Usage floor used by token estimation; advances past either compaction or an active
    /// `ObservationMask` watermark so stale pre-mask `Assistant.usage` is never reused.
    pub(crate) usage_min_msg_start: usize,
}

impl SessionContextBuild {
    /// 只改本轮上下文，让估算和发送使用同一份摘要；重试不会再次追加快照。
    pub(crate) fn restore_compacted_todos(&mut self) {
        if let (Some(text), Some(AgentMessage::User { content, .. })) = (
            self.compacted_todo_reminder.take(),
            self.llm_messages.first_mut(),
        ) {
            content.push(UserContentPart::Text { text });
            self.estimated_tokens =
                estimate_messages_tokens_from(&self.llm_messages, self.usage_min_msg_start);
        }
    }

    pub fn has_post_compaction_usage(&self) -> bool {
        latest_context_usage(&self.llm_messages, self.post_compaction_msg_start).is_some()
    }

    /// 压缩后部分代理仍报告旧前缀的缓存命中。只有缓存本身就超过
    /// 本次输入估算的四倍（按每个等效字符一个 token）才改用本地估算。
    /// 服务端原始 usage 继续用于账单和缓存统计。
    pub(crate) fn stale_cache_estimate(
        &self,
        input_len: usize,
        overhead: u32,
        usage: &crate::llm::TokenUsage,
    ) -> Option<u32> {
        if self.compaction_count == 0 || usage.cache_read == 0 {
            return None;
        }
        let input =
            overhead.saturating_add(estimate_content_tokens(&self.llm_messages[..input_len]));
        if usage.cache_read <= u64::from(input) * 4 {
            return None;
        }
        let tokens = u64::from(input)
            .max(usage.input.saturating_add(usage.cache_write))
            .saturating_add(usage.output);
        Some(tokens.min(u64::from(u32::MAX)) as u32)
    }

    pub(crate) fn context_tokens(&self, overhead: u32) -> u32 {
        let messages = &self.llm_messages;
        let Some((index, usage)) = latest_context_usage(messages, self.usage_min_msg_start) else {
            return self.estimated_tokens.saturating_add(overhead);
        };
        if let Some(tokens) = self.stale_cache_estimate(index, overhead, usage) {
            return tokens.saturating_add(estimate_content_tokens(&messages[index + 1..]));
        }
        self.estimated_tokens
    }
}

#[derive(Debug, Clone)]
pub struct SessionManager {
    pub header: SessionHeader,
    pub file_path: PathBuf,
    pub persist: bool,
    pub entries: Vec<SessionLine>,
    pub index_by_id: HashMap<String, usize>,
    pub active_leaf_id: Option<String>,
    pub load_warnings: Vec<String>,
    /// Byte length of `file_path` as of our last load/write. Used under the per-append
    /// file lock to detect entries appended by another process (desktop + CLI) and to
    /// merge them instead of branching from a stale leaf.
    observed_len: u64,
    pub(super) input_queue: SessionInputQueue,
}

/// Exclusive advisory lock over the session file, held for one append transaction.
///
/// Desktop and CLI processes can both append to the same JSONL. Holding this lock while
/// refreshing the tail and writing the new lines keeps the log linear instead of letting
/// the stale writer branch off an old leaf; it also makes the failure rollback safe.
pub(crate) struct LockedSessionFile {
    file: File,
    /// File length before this transaction appended anything.
    original_len: u64,
}

impl LockedSessionFile {
    fn open(path: &Path) -> AppResult<Self> {
        // Never create the session file here: a missing transcript must surface as an error
        // instead of being replaced by an empty, headerless pseudo-session.
        // No O_APPEND: writes explicitly seek to EOF under the exclusive lock (O_APPEND
        // plus WRITE would trip clippy::ineffective_open_options, and `set_len` still needs
        // WRITE access for a race-safe rollback).
        let file = OpenOptions::new()
            .create(false)
            .write(true)
            .read(true)
            .open(path)?;
        file.lock()?;
        Ok(Self {
            file,
            original_len: 0,
        })
    }

    /// Appends `entries` as one write, returning the new file length.
    fn append(&mut self, entries: &[SessionLine], durable: bool) -> AppResult<u64> {
        let mut buf = String::new();
        for entry in entries {
            buf.push_str(&serde_json::to_string(entry)?);
            buf.push('\n');
        }
        // A crash can leave a torn last line without '\n'. Start on a fresh line so the
        // fragment stays one isolated malformed line instead of swallowing this entry.
        if self.original_len > 0 {
            let mut last = [0u8; 1];
            self.file.seek(SeekFrom::End(-1))?;
            self.file.read_exact(&mut last)?;
            if last[0] != b'\n' {
                buf.insert(0, '\n');
            }
        }
        let expected_len = self.original_len + buf.len() as u64;
        // Single write so batched lines are committed together without repeated file opens.
        self.file.seek(SeekFrom::End(0))?;
        let result = self.file.write_all(buf.as_bytes()).and_then(|()| {
            if durable {
                self.file.sync_data()
            } else {
                Ok(())
            }
        });
        if let Err(error) = result {
            let current_len = self
                .file
                .metadata()
                .map(|meta| meta.len())
                .unwrap_or(u64::MAX);
            // Only undo bytes this transaction appended. A concurrent writer may have grown
            // the file past `expected_len`; truncating then would destroy its entries.
            if can_rollback_append(current_len, self.original_len, expected_len) {
                if let Err(rollback) = self
                    .file
                    .set_len(self.original_len)
                    .and_then(|()| self.file.sync_data())
                {
                    tracing::error!(
                        "Failed to roll back an unsuccessful session append: {rollback}"
                    );
                }
            } else {
                tracing::error!(
                    "Skipped rolling back an unsuccessful session append: file length {current_len} is outside {}..={expected_len}",
                    self.original_len
                );
            }
            return Err(error.into());
        }
        Ok(expected_len)
    }
}

impl Drop for LockedSessionFile {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

/// A failed append may only be rolled back while the file still ends inside the byte range
/// this transaction wrote. If another process appended past `expected_len`, truncating to
/// `original_len` would silently destroy its entries, so the rollback must be skipped.
fn can_rollback_append(current_len: u64, original_len: u64, expected_len: u64) -> bool {
    (original_len..=expected_len).contains(&current_len)
}

/// Cross-process lease held for the whole duration of an agent run on a session file.
///
/// It is independent from the short per-append file lock: the lease keeps two desktop/CLI
/// processes from running the same session at once (which would interleave two turns), while
/// the per-append lock only serializes individual writes. Drop releases the lease.
#[derive(Debug)]
pub struct SessionRunLease {
    file: File,
}

impl Drop for SessionRunLease {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

enum LocalCompactMode<'a> {
    UiStats,
    WriteShadow(Option<&'a Path>),
    Preview(Option<&'a Path>),
}

impl SessionManager {
    /// Lock file next to the canonical session path, so different spellings of the same
    /// session (relative/absolute, symlinked) contend on the same lease.
    fn run_lease_path(&self) -> Option<PathBuf> {
        if !self.persist || self.file_path.as_os_str().is_empty() {
            return None;
        }
        let canonical =
            std::fs::canonicalize(&self.file_path).unwrap_or_else(|_| self.file_path.clone());
        Some(canonical.with_extension("run.lock"))
    }

    /// Tries to take the cross-process run lease without blocking.
    ///
    /// - `Ok(None)` — in-memory sessions have no lease (nothing to contend with).
    /// - `Err(Session)` — another desktop/CLI process currently holds the lease.
    ///
    /// The returned lease owns the locked file handle; dropping it releases the lock.
    /// The `.run.lock` file itself is left on disk (empty, harmless) so the path is stable.
    pub fn try_acquire_run_lease(&self) -> AppResult<Option<SessionRunLease>> {
        let Some(path) = self.run_lease_path() else {
            return Ok(None);
        };
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&path)?;
        match file.try_lock() {
            Ok(()) => Ok(Some(SessionRunLease { file })),
            Err(std::fs::TryLockError::WouldBlock) => Err(AppError::Session(format!(
                "This session is already running in another process: {}",
                path.display()
            ))),
            Err(std::fs::TryLockError::Error(err)) => Err(err.into()),
        }
    }
}

impl SessionManager {
    pub(crate) fn has_unrecorded_tool_results(&self) -> bool {
        let mut missing = HashSet::new();
        for entry in self.active_path_entries() {
            match &entry.payload {
                SessionPayload::Message {
                    message: AgentMessage::Assistant { content, .. },
                } => {
                    missing.extend(content.iter().filter_map(|part| match part {
                        AssistantContentPart::ToolCall { id, .. } => Some(id.as_str()),
                        _ => None,
                    }));
                }
                SessionPayload::Message {
                    message: AgentMessage::ToolResult { tool_call_id, .. },
                } => {
                    missing.remove(tool_call_id.as_str());
                }
                _ => {}
            }
        }
        !missing.is_empty()
    }

    pub fn create(
        cwd: &Path,
        default_provider: &str,
        default_model: &str,
        default_thinking: ThinkingLevel,
        parent_session: Option<String>,
    ) -> AppResult<Self> {
        Self::create_with_options(
            cwd,
            None,
            true,
            default_provider,
            default_model,
            default_thinking,
            parent_session,
        )
    }

    pub fn create_in_memory(
        cwd: &Path,
        default_provider: &str,
        default_model: &str,
        default_thinking: ThinkingLevel,
        parent_session: Option<String>,
    ) -> AppResult<Self> {
        Self::create_with_options(
            cwd,
            None,
            false,
            default_provider,
            default_model,
            default_thinking,
            parent_session,
        )
    }

    pub fn create_with_options(
        cwd: &Path,
        session_dir: Option<&Path>,
        persist: bool,
        default_provider: &str,
        default_model: &str,
        default_thinking: ThinkingLevel,
        parent_session: Option<String>,
    ) -> AppResult<Self> {
        let session_id = uuid::Uuid::new_v4().to_string();
        let file_path = if !persist {
            PathBuf::new()
        } else if let Some(dir) = session_dir {
            let ts = Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ");
            dir.join(format!("{ts}_{session_id}.jsonl"))
        } else {
            new_session_file_path(cwd, &session_id)
        };

        let header = SessionHeader {
            record_type: "session".to_string(),
            version: 3,
            id: session_id,
            timestamp: Utc::now().to_rfc3339(),
            cwd: cwd.to_string_lossy().to_string(),
            worktree: None,
            parent_session,
            origin: None,
            delegation_depth: None,
        };

        let mut observed_len = 0u64;
        if persist {
            if let Some(parent) = file_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut file = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&file_path)?;
            writeln!(file, "{}", serde_json::to_string(&header)?)?;
            observed_len = file.metadata()?.len();
        }

        let mut mgr = Self {
            header,
            file_path,
            persist,
            entries: Vec::new(),
            index_by_id: HashMap::new(),
            active_leaf_id: None,
            load_warnings: Vec::new(),
            observed_len,
            input_queue: SessionInputQueue::default(),
        };

        if !default_provider.trim().is_empty() && !default_model.trim().is_empty() {
            mgr.append_payload(SessionPayload::ModelChange {
                provider: default_provider.to_string(),
                model_id: default_model.to_string(),
                thinking_level: None,
            })?;
        }
        mgr.append_payload(SessionPayload::ThinkingLevelChange {
            thinking_level: default_thinking,
        })?;

        Ok(mgr)
    }

    /// Resets the session transcript in place to a fresh empty state while preserving
    /// its identity (`id`, `cwd`, `worktree`, parentage) and selected model/thinking level.
    pub fn reset_to_fresh(
        &mut self,
        default_provider: &str,
        default_model: &str,
        default_thinking: ThinkingLevel,
    ) -> AppResult<()> {
        let mut next_header = self.header.clone();
        next_header.timestamp = Utc::now().to_rfc3339();

        let mut next_entries = Vec::with_capacity(2);
        let mut next_index = HashMap::with_capacity(2);
        let mut parent_id: Option<String> = None;

        let mut push_entry = |payload: SessionPayload| {
            let id = short_id();
            let entry = SessionLine {
                id: id.clone(),
                parent_id: parent_id.take(),
                timestamp: Utc::now().to_rfc3339(),
                payload,
                raw_payload: None,
            };
            next_index.insert(id.clone(), next_entries.len());
            parent_id = Some(id);
            next_entries.push(entry);
        };

        if !default_provider.trim().is_empty() && !default_model.trim().is_empty() {
            push_entry(SessionPayload::ModelChange {
                provider: default_provider.to_string(),
                model_id: default_model.to_string(),
                thinking_level: None,
            });
        }
        push_entry(SessionPayload::ThinkingLevelChange {
            thinking_level: default_thinking,
        });
        let permission_mode = self.permission_mode();
        if permission_mode != PermissionMode::Full {
            push_entry(SessionPayload::PermissionModeChange { permission_mode });
        }

        let mut buf = format!("{}\n", serde_json::to_string(&next_header)?);
        for entry in &next_entries {
            buf.push_str(&serde_json::to_string(entry)?);
            buf.push('\n');
        }

        let mut next_observed_len = 0u64;
        if self.persist && !self.file_path.as_os_str().is_empty() {
            if let Some(parent) = self.file_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut file = OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .read(true)
                .open(&self.file_path)?;
            file.lock()?;
            let write_result = (|| -> AppResult<u64> {
                file.seek(SeekFrom::Start(0))?;
                let mut original = Vec::new();
                file.read_to_end(&mut original)?;
                let result = (|| -> AppResult<u64> {
                    file.set_len(0)?;
                    file.seek(SeekFrom::Start(0))?;
                    file.write_all(buf.as_bytes())?;
                    file.sync_data()?;
                    Ok(buf.len() as u64)
                })();
                if let Err(error) = result {
                    if let Err(rollback) = (|| -> std::io::Result<()> {
                        file.set_len(0)?;
                        file.seek(SeekFrom::Start(0))?;
                        file.write_all(&original)?;
                        file.sync_data()
                    })() {
                        tracing::error!(
                            "Failed to roll back an unsuccessful session clear: {rollback}"
                        );
                    }
                    return Err(error);
                }
                result
            })();
            let _ = file.unlock();
            next_observed_len = write_result?;
        }

        self.header = next_header;
        self.entries = next_entries;
        self.index_by_id = next_index;
        self.active_leaf_id = parent_id;
        self.load_warnings.clear();
        self.observed_len = next_observed_len;
        self.input_queue = SessionInputQueue::default();
        Ok(())
    }

    pub fn open(path: &Path) -> AppResult<Self> {
        if !path.exists() {
            return Err(AppError::NotFound(format!(
                "Session file not found: {}",
                path.display()
            )));
        }
        // Take a shared lock so a concurrent append (another GUI/CLI process) cannot be
        // observed half-written; the lock is released before the manager is used.
        let mut file = File::open(path)?;
        file.lock_shared()?;
        let mut content = String::new();
        let read_result = file.read_to_string(&mut content);
        let _ = file.unlock();
        read_result?;
        let mut mgr = Self::from_jsonl(path, &content)?;
        mgr.input_queue = SessionInputQueue::load(
            path,
            &mgr.header.id,
            &mgr.index_by_id,
            &mut mgr.load_warnings,
        );
        Ok(mgr)
    }

    pub(super) fn from_jsonl(path: &Path, content: &str) -> AppResult<Self> {
        let mut lines = content.lines();
        let raw_first = lines
            .next()
            .ok_or_else(|| AppError::Session("Empty session file".to_string()))?;
        let first = raw_first.trim_start_matches('\u{FEFF}');
        let header: SessionHeader = serde_json::from_str(first)
            .map_err(|e| AppError::Session(format!("Invalid session header: {e}")))?;
        if header.record_type != "session" {
            return Err(AppError::Session("Expected a session header".into()));
        }

        let mut entries = Vec::new();
        let mut index_by_id = HashMap::new();
        let mut active_leaf_id = None;
        let mut load_warnings = Vec::new();

        for (line_idx, raw_line) in lines.enumerate() {
            let line = raw_line.trim_start_matches('\u{FEFF}');
            if line.trim().is_empty() {
                continue;
            }
            match SessionLine::from_jsonl(line) {
                Ok(mut entry) => {
                    if matches!(entry.payload, SessionPayload::Unknown) {
                        entry.raw_payload = serde_json::from_str(line).ok();
                    }
                    if index_by_id.contains_key(&entry.id) {
                        // Never silently shadow an earlier entry: its children would
                        // otherwise be re-parented onto the later duplicate on reload.
                        let original_id = entry.id.clone();
                        entry.id = short_id();
                        let warning = format!(
                            "Duplicate entry id {original_id} on JSONL line {}; re-assigned as {}",
                            line_idx + 2,
                            entry.id
                        );
                        tracing::warn!(session = %path.display(), "{warning}");
                        load_warnings.push(warning);
                    }
                    let idx = entries.len();
                    index_by_id.insert(entry.id.clone(), idx);
                    if !matches!(entry.payload, SessionPayload::Unknown) {
                        active_leaf_id = Some(entry.id.clone());
                    }
                    entries.push(entry);
                }
                Err(err) => {
                    let warning = format!("Skipped malformed JSONL line {}: {err}", line_idx + 2);
                    tracing::warn!(session = %path.display(), "{warning}");
                    load_warnings.push(warning);
                }
            }
        }
        if active_leaf_id.is_none() {
            // Every entry is an Unknown payload; fall back to the last line.
            active_leaf_id = entries.last().map(|e| e.id.clone());
        }

        Ok(Self {
            header,
            file_path: path.to_path_buf(),
            persist: true,
            entries,
            index_by_id,
            active_leaf_id,
            load_warnings,
            observed_len: content.len() as u64,
            input_queue: SessionInputQueue::default(),
        })
    }

    /// Latest goal state from the session log, without building a full context.
    ///
    /// Used on abort, where only the goal phase matters and loading settings for
    /// `build_context` would be wasted work.
    pub fn last_goal_state(&self) -> Option<GoalState> {
        for line in self.entries.iter().rev() {
            if let SessionPayload::GoalUpdate { goal } = &line.payload {
                return goal.clone();
            }
        }
        None
    }

    /// 沿当前活跃分支回溯最新的 GoalState，避免仅查询目标状态时全量重建上下文。
    pub fn active_goal_state(&self) -> Option<GoalState> {
        let mut cur = self.active_leaf_id.as_deref();
        let mut visited = HashSet::new();
        while let Some(id) = cur {
            if !visited.insert(id) {
                break;
            }
            let Some(&idx) = self.index_by_id.get(id) else {
                break;
            };
            let entry = &self.entries[idx];
            if let SessionPayload::GoalUpdate { goal } = &entry.payload {
                return goal.clone();
            }
            cur = entry.parent_id.as_deref();
        }
        None
    }

    pub fn append_payload(&mut self, payload: SessionPayload) -> AppResult<SessionLine> {
        self.append_entry(
            short_id(),
            self.active_leaf_id.clone(),
            payload,
            false,
            true,
        )
    }

    pub fn append_payloads_batch(
        &mut self,
        payloads: Vec<SessionPayload>,
    ) -> AppResult<Vec<SessionLine>> {
        if payloads.is_empty() {
            return Ok(Vec::new());
        }
        if payloads.len() == 1 {
            let entry = self.append_payload(payloads.into_iter().next().expect("checked len"))?;
            return Ok(vec![entry]);
        }

        let mut locked = self.begin_write()?;
        let mut pending = Vec::with_capacity(payloads.len());
        let mut parent_id = self.active_leaf_id.clone();
        for payload in payloads {
            let id = short_id();
            let entry = SessionLine {
                id: id.clone(),
                parent_id,
                timestamp: Utc::now().to_rfc3339(),
                payload,
                raw_payload: None,
            };
            parent_id = Some(id);
            pending.push(entry);
        }

        let expected_len = match locked.as_mut() {
            Some(file) => file.append(&pending, false)?,
            None => self.observed_len,
        };
        drop(locked);
        self.commit_entries(&pending, expected_len);
        Ok(pending)
    }

    /// Appends an entry with a caller-chosen id.
    ///
    /// Idempotent: if another process already committed the same logical entry (for example
    /// both desktop and CLI restored the same queued input), the existing entry is returned
    /// instead of writing a duplicate.
    pub(crate) fn append_durable_payload(
        &mut self,
        id: String,
        payload: SessionPayload,
    ) -> AppResult<SessionLine> {
        let mut locked = self.begin_write()?;
        self.append_durable_payload_locked(locked.as_mut(), id, payload)
    }

    /// Durable append for a caller that already holds the session file lock.
    ///
    /// The transcript is reloaded under the lock first, so the entry chains onto the real
    /// latest leaf even if another writer appended since this manager loaded. Used by the
    /// single-transaction queue consumer; ordinary appends stay conservative and reject
    /// stale state in `begin_write`.
    pub(crate) fn append_durable_payload_locked(
        &mut self,
        mut locked: Option<&mut LockedSessionFile>,
        id: String,
        payload: SessionPayload,
    ) -> AppResult<SessionLine> {
        if let Some(file) = locked.as_deref_mut() {
            self.reload_transcript_locked(file)?;
        }
        if let Some(&idx) = self.index_by_id.get(&id) {
            return Ok(self.entries[idx].clone());
        }
        let entry = SessionLine {
            id,
            parent_id: self.active_leaf_id.clone(),
            timestamp: Utc::now().to_rfc3339(),
            payload,
            raw_payload: None,
        };
        let expected_len = match locked {
            Some(file) => file.append(std::slice::from_ref(&entry), true)?,
            None => self.observed_len,
        };
        self.commit_entries(std::slice::from_ref(&entry), expected_len);
        Ok(entry)
    }

    pub(crate) fn sync_session_log(&self) -> AppResult<()> {
        if self.persist {
            OpenOptions::new()
                .write(true)
                .open(&self.file_path)?
                .sync_data()?;
        }
        Ok(())
    }

    pub fn append_payload_under(
        &mut self,
        parent_id: Option<String>,
        payload: SessionPayload,
    ) -> AppResult<SessionLine> {
        self.append_entry(short_id(), parent_id, payload, false, false)
    }

    fn append_entry(
        &mut self,
        id: String,
        parent_id: Option<String>,
        payload: SessionPayload,
        durable: bool,
        follow_active_leaf: bool,
    ) -> AppResult<SessionLine> {
        let mut locked = self.begin_write()?;
        if self.index_by_id.contains_key(&id) {
            return Err(AppError::Session("Session entry already exists".into()));
        }
        // `begin_write` verified the file still matches our snapshot, so the cached
        // `active_leaf_id` is the file's latest leaf.
        let parent_id = if follow_active_leaf {
            self.active_leaf_id.clone()
        } else {
            parent_id
        };
        let entry = SessionLine {
            id,
            parent_id,
            timestamp: Utc::now().to_rfc3339(),
            payload,
            raw_payload: None,
        };
        let expected_len = match locked.as_mut() {
            Some(file) => file.append(std::slice::from_ref(&entry), durable)?,
            None => self.observed_len,
        };
        drop(locked);
        self.commit_entries(std::slice::from_ref(&entry), expected_len);
        Ok(entry)
    }

    /// Locks the session file (when persistent) and verifies nobody else appended since we
    /// loaded it. A stale manager must reload before writing: silently rebasing onto another
    /// writer's tail could interleave two runs (user/tool-result pairs from different turns).
    fn begin_write(&mut self) -> AppResult<Option<LockedSessionFile>> {
        if !self.persist || self.file_path.as_os_str().is_empty() {
            return Ok(None);
        }
        let mut locked = LockedSessionFile::open(&self.file_path)?;
        let current_len = locked.file.metadata()?.len();
        if current_len != self.observed_len {
            return Err(AppError::Session(format!(
                "Session was modified by another process (expected {} bytes, found {current_len}); reload it before writing",
                self.observed_len
            )));
        }
        locked.original_len = current_len;
        Ok(Some(locked))
    }

    /// Reloads the whole tree from disk.
    ///
    /// This is the explicit opt-in for picking up entries appended by another process
    /// (desktop/CLI). Appends never rebase implicitly; callers that want to continue a
    /// session written elsewhere must refresh first.
    pub(crate) fn refresh_from_disk(&mut self) -> AppResult<()> {
        if !self.persist || self.file_path.as_os_str().is_empty() {
            return Ok(());
        }
        let mut file = File::open(&self.file_path)?;
        file.lock_shared()?;
        let len = file.metadata()?.len();
        if len == self.observed_len {
            let _ = file.unlock();
            return Ok(());
        }
        let mut content = String::new();
        let read_result = file.read_to_string(&mut content);
        let _ = file.unlock();
        read_result?;
        self.replace_from_content(&content)
    }

    /// Reloads the in-memory tree from an already locked file handle (exclusive lock held).
    pub(crate) fn reload_transcript_locked(
        &mut self,
        locked: &mut LockedSessionFile,
    ) -> AppResult<()> {
        let len = locked.file.metadata()?.len();
        if len == self.observed_len {
            locked.original_len = len;
            return Ok(());
        }
        locked.file.seek(SeekFrom::Start(0))?;
        let mut content = String::new();
        locked.file.read_to_string(&mut content)?;
        self.replace_from_content(&content)?;
        locked.original_len = locked.file.metadata()?.len();
        Ok(())
    }

    fn replace_from_content(&mut self, content: &str) -> AppResult<()> {
        let reloaded = Self::from_jsonl(&self.file_path, content)?;
        if reloaded.header.id != self.header.id {
            return Err(AppError::Session(
                "Session file was replaced by a different session".into(),
            ));
        }
        self.entries = reloaded.entries;
        self.index_by_id = reloaded.index_by_id;
        self.active_leaf_id = reloaded.active_leaf_id;
        self.load_warnings = reloaded.load_warnings;
        self.observed_len = content.len() as u64;
        Ok(())
    }

    /// Runs `f` while holding the session file lock (the same lock appends use).
    ///
    /// Queue mutations use this so two processes cannot lose each other's queued inputs
    /// between reading and rewriting the queue file. The closure receives the locked file
    /// so it can append in the same transaction without re-acquiring the lock.
    pub(crate) fn with_session_file_lock<T>(
        &mut self,
        f: impl FnOnce(&mut Self, Option<&mut LockedSessionFile>) -> AppResult<T>,
    ) -> AppResult<T> {
        if !self.persist || self.file_path.as_os_str().is_empty() {
            return f(self, None);
        }
        let mut locked = LockedSessionFile::open(&self.file_path)?;
        locked.original_len = locked.file.metadata()?.len();
        f(self, Some(&mut locked))
    }

    fn commit_entries(&mut self, entries: &[SessionLine], expected_len: u64) {
        for entry in entries {
            let idx = self.entries.len();
            self.index_by_id.insert(entry.id.clone(), idx);
            self.active_leaf_id = Some(entry.id.clone());
            self.entries.push(entry.clone());
        }
        if self.persist {
            self.observed_len = expected_len;
        }
    }

    /// 权限属于整个会话，切换分支不能恢复早期的、更宽松的权限。
    pub(crate) fn permission_mode(&self) -> PermissionMode {
        self.entries
            .iter()
            .rev()
            .find_map(|entry| match entry.payload {
                SessionPayload::PermissionModeChange { permission_mode } => Some(permission_mode),
                _ => None,
            })
            .unwrap_or_default()
    }

    pub fn active_path_entries(&self) -> Vec<&SessionLine> {
        self.path_to_entry(self.active_leaf_id.as_deref())
    }

    pub fn path_to_entry(&self, target_id: Option<&str>) -> Vec<&SessionLine> {
        let mut path = Vec::new();
        let mut cur = target_id;
        let mut visited: HashSet<&str> = HashSet::new();

        while let Some(id) = cur {
            if !visited.insert(id) {
                break;
            }
            if let Some(&idx) = self.index_by_id.get(id) {
                let entry = &self.entries[idx];
                path.push(entry);
                cur = entry.parent_id.as_deref();
            } else {
                break;
            }
        }
        path.reverse();
        path
    }

    pub fn build_labels_map(&self) -> HashMap<String, String> {
        let mut labels = HashMap::new();
        for e in &self.entries {
            if let SessionPayload::Label { target_id, label } = &e.payload {
                match label {
                    Some(l) if !l.trim().is_empty() => {
                        labels.insert(target_id.clone(), l.clone());
                    }
                    _ => {
                        labels.remove(target_id);
                    }
                }
            }
        }
        labels
    }

    pub fn session_name(&self) -> Option<String> {
        self.entries.iter().rev().find_map(|e| match &e.payload {
            SessionPayload::SessionInfo { name } => name.clone(),
            _ => None,
        })
    }

    pub fn rebuild_team_state(&self, default_enabled: bool) -> TeamState {
        let path = self.active_path_entries();
        TeamState::rebuild(path.iter().map(|e| &e.payload), default_enabled)
    }

    pub fn build_context(&self, settings: &PiSettings) -> SessionContextBuild {
        self.build_context_inner(settings, true, None, LocalCompactMode::UiStats)
    }

    /// 活动分支上最近的 Plan Mode 状态，用于进入桌面任务前的可用性检查。
    pub(crate) fn plan_mode_active(&self) -> bool {
        let mut current = self.active_leaf_id.as_deref();
        for _ in 0..self.entries.len() {
            let Some(id) = current else { break };
            let Some(&idx) = self.index_by_id.get(id) else {
                break;
            };
            let entry = &self.entries[idx];
            if let SessionPayload::PlanModeChange { plan_mode } = &entry.payload {
                return *plan_mode;
            }
            current = entry.parent_id.as_deref();
        }
        false
    }

    /// 旧记录缺 `ModelChange` 时先固定当前会话模型，避免桌面专用模型的助手消息被回填成聊天模型。
    pub(crate) fn anchor_legacy_model(&mut self, provider: &str, model_id: &str) -> AppResult<()> {
        let (provider, model_id) = (provider.trim(), model_id.trim());
        if provider.is_empty() || model_id.is_empty() {
            return Ok(());
        }
        let mut has_model_change = false;
        let mut current = self.active_leaf_id.as_deref();
        for _ in 0..self.entries.len() {
            let Some(id) = current else { break };
            let Some(&idx) = self.index_by_id.get(id) else {
                break;
            };
            let entry = &self.entries[idx];
            if matches!(entry.payload, SessionPayload::ModelChange { .. }) {
                has_model_change = true;
                break;
            }
            current = entry.parent_id.as_deref();
        }
        if !has_model_change {
            self.append_payload(SessionPayload::ModelChange {
                provider: provider.to_string(),
                model_id: model_id.to_string(),
                thinking_level: None,
            })?;
        }
        Ok(())
    }

    /// 供 Agent 执行主循环使用的轻量上下文构建：跳过 UI 专用 `display_entries` 与标签映射构建。
    pub fn build_llm_context(&self, settings: &PiSettings) -> SessionContextBuild {
        self.build_context_inner(settings, false, None, LocalCompactMode::WriteShadow(None))
    }

    /// 与 `build_llm_context` 等价，但显式指定 `agent_dir` 作为 shadow 目录根路径。
    pub(crate) fn build_llm_context_in_agent_dir(
        &self,
        settings: &PiSettings,
        agent_dir_override: Option<&Path>,
    ) -> SessionContextBuild {
        self.build_context_inner(
            settings,
            false,
            None,
            LocalCompactMode::WriteShadow(agent_dir_override),
        )
    }

    /// 供压缩候选校验使用的无副作用上下文构建：与真实发送路径保持一致，但不写入或覆盖 shadow 文件。
    pub(crate) fn build_llm_context_for_preview(
        &self,
        settings: &PiSettings,
        agent_dir_override: Option<&Path>,
    ) -> SessionContextBuild {
        self.build_context_inner(
            settings,
            false,
            None,
            LocalCompactMode::Preview(agent_dir_override),
        )
    }

    /// 独立任务复用活动分支的模型和权限状态，不复制主会话的历史图片、消息或摘要。
    pub(crate) fn build_task_context(
        &self,
        settings: &PiSettings,
        task: AgentMessage,
    ) -> SessionContextBuild {
        self.build_context_inner(
            settings,
            false,
            Some(task),
            LocalCompactMode::WriteShadow(None),
        )
    }

    fn build_context_inner(
        &self,
        settings: &PiSettings,
        include_display_entries: bool,
        task: Option<AgentMessage>,
        local_compact_mode: LocalCompactMode<'_>,
    ) -> SessionContextBuild {
        let path = self.active_path_entries();
        let labels = if include_display_entries {
            self.build_labels_map()
        } else {
            HashMap::new()
        };

        let mut active_provider = settings.default_provider.clone().unwrap_or_default();
        let mut active_model_id = settings.default_model.clone().unwrap_or_default();
        let mut thinking_level = settings.default_thinking_level.unwrap_or_default();
        let mut plan_mode = false;
        let mut goal_state: Option<GoalState> = None;
        let mut latest_todo = None;
        let mut todo_at_compaction = None;
        let header_created_ms = chrono::DateTime::parse_from_rfc3339(&self.header.timestamp)
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(0);
        let mut timeline_state = TimelineState::new(self.header.id.clone(), header_created_ms);
        let team_default_enabled = settings
            .subagent
            .as_ref()
            .is_none_or(|s| s.is_enabled() && s.is_team_enabled());
        let mut team_state = TeamState::new(team_default_enabled);

        let mut last_compaction_idx: Option<usize> = None;
        let mut last_mask_idx: Option<usize> = None;
        let mut last_mask_through_id: Option<&str> = None;
        let mut compaction_count = 0usize;
        let mut seen_model_change = false;

        for (idx, entry) in path.iter().enumerate() {
            if task.is_none() {
                let entry_ms = chrono::DateTime::parse_from_rfc3339(&entry.timestamp)
                    .map(|dt| dt.timestamp_millis())
                    .unwrap_or(header_created_ms);
                timeline_state.apply_payload(&entry.payload, entry_ms);
                team_state.apply_payload(&entry.payload);
            }
            match &entry.payload {
                SessionPayload::ModelChange {
                    provider,
                    model_id,
                    thinking_level: level,
                } => {
                    active_provider = provider.clone();
                    active_model_id = model_id.clone();
                    if let Some(level) = level {
                        thinking_level = *level;
                    }
                    seen_model_change = true;
                }
                SessionPayload::ThinkingLevelChange { thinking_level: tl } => {
                    thinking_level = *tl;
                }
                SessionPayload::PlanModeChange { plan_mode: pm } => {
                    plan_mode = *pm;
                }
                SessionPayload::GoalUpdate { goal } => {
                    goal_state = goal.clone();
                }
                SessionPayload::TodoListUpdate { todos } => {
                    latest_todo = Some((idx, todos.as_slice()));
                }
                SessionPayload::Message {
                    message:
                        AgentMessage::Assistant {
                            provider, model, ..
                        },
                } => {
                    // Only fall back to assistant metadata for legacy transcripts without
                    // explicit ModelChange entries; otherwise a mid-run model switch would
                    // be reverted by the in-flight turn's final assistant message.
                    if !seen_model_change {
                        active_provider = provider.clone();
                        active_model_id = model.clone();
                    }
                }
                SessionPayload::Compaction { .. } => {
                    last_compaction_idx = Some(idx);
                    last_mask_idx = None;
                    last_mask_through_id = None;
                    todo_at_compaction = latest_todo;
                    compaction_count += 1;
                }
                SessionPayload::ObservationMask {
                    through_entry_id, ..
                } => {
                    last_mask_idx = Some(idx);
                    last_mask_through_id = Some(through_entry_id.as_str());
                }
                _ => {}
            }
        }

        // Display entries: full linear path for UI visibility
        let mut display_entries = Vec::new();
        if include_display_entries {
            for entry in &path {
                let label = labels.get(&entry.id).cloned();
                match &entry.payload {
                    SessionPayload::Message { message }
                    | SessionPayload::SubagentMessage { message, .. } => {
                        let source = match &entry.payload {
                            SessionPayload::SubagentMessage { source, .. } => {
                                Some(Box::new(source.clone()))
                            }
                            _ => None,
                        };
                        display_entries.push(DisplayEntry::Message {
                            id: entry.id.clone(),
                            timestamp: entry.timestamp.clone(),
                            label,
                            message: message.clone(),
                            source,
                        });
                    }
                    SessionPayload::Compaction {
                        summary,
                        first_kept_entry_id,
                        tokens_before,
                        details,
                    } => {
                        let d = details.clone().unwrap_or_default();
                        display_entries.push(DisplayEntry::Compaction {
                            id: entry.id.clone(),
                            timestamp: entry.timestamp.clone(),
                            summary: summary.clone(),
                            tokens_before: *tokens_before,
                            first_kept_entry_id: first_kept_entry_id.clone(),
                            read_files: d.read_files,
                            modified_files: d.modified_files,
                        });
                    }
                    SessionPayload::BranchSummary {
                        from_id, summary, ..
                    } => {
                        display_entries.push(DisplayEntry::BranchSummary {
                            id: entry.id.clone(),
                            timestamp: entry.timestamp.clone(),
                            from_id: from_id.clone(),
                            summary: summary.clone(),
                        });
                    }
                    SessionPayload::BashExecution {
                        command,
                        output,
                        exit_code,
                        cancelled,
                        truncated,
                        full_output_path,
                        exclude_from_context,
                    } => {
                        display_entries.push(DisplayEntry::BashExecution {
                            id: entry.id.clone(),
                            timestamp: entry.timestamp.clone(),
                            command: command.clone(),
                            output: output.clone(),
                            exit_code: *exit_code,
                            cancelled: *cancelled,
                            truncated: *truncated,
                            full_output_path: full_output_path.clone(),
                            exclude_from_context: *exclude_from_context,
                        });
                    }
                    _ => {}
                }
            }
        }

        // LLM messages: apply compaction boundary if present
        let mut llm_messages = Vec::new();
        let mut post_compaction_msg_start = 0usize;
        let mut compacted_todo_reminder = None;
        let mut compacted_skill_paths = Vec::new();
        let mut result_history = crate::context::History::default();
        let track_results = self.persist && task.is_none();
        let mut compacted_end = 0;
        if let Some(task) = task {
            llm_messages.push(task);
            goal_state = None;
            latest_todo = None;
        } else if let Some(c_idx) = last_compaction_idx {
            if let SessionPayload::Compaction {
                summary,
                first_kept_entry_id,
                details,
                ..
            } = &path[c_idx].payload
            {
                let mut kept_start = path
                    .iter()
                    .position(|e| e.id == *first_kept_entry_id)
                    .unwrap_or(c_idx + 1);
                // A boundary written by an older build or another process can point at a
                // ToolResult whose ToolCall sits just before it. Repairing the kept half
                // would drop that result as an orphan, so move the boundary back to the
                // call and keep the pair together.
                kept_start = rewind_boundary_for_tool_pair(&path, c_idx, kept_start);
                compacted_end = kept_start.min(c_idx);
                let mut checkpoint = compaction_to_user_message(summary, details.as_ref());
                // 正常终答结束压缩时的任务；之后的新请求不应再次拿到已完成任务的提示。
                let task_finished = path[c_idx + 1..]
                    .iter()
                    .any(|entry| entry.payload.is_final_reply());
                // 只从压缩时的活动路径恢复原话。后续输入仍留在原位置，不改写缓存前缀。
                if !task_finished {
                    let task_start_id = details
                        .as_ref()
                        .and_then(|details| details.task_start_id.as_deref());
                    if let (AgentMessage::User { content, .. }, Some(text)) = (
                        &mut checkpoint,
                        super::compaction::compacted_task(
                            &path[..c_idx],
                            compacted_end,
                            &self.header,
                            task_start_id,
                        ),
                    ) {
                        content.push(UserContentPart::Text { text });
                        compacted_skill_paths = super::skill_context::compacted_paths(
                            &path[..compacted_end],
                            task_start_id,
                        );
                    }
                }
                if compacted_skill_paths.is_empty() {
                    if let Some(goal) = goal_state
                        .as_ref()
                        .filter(|g| g.phase == super::goal::GoalPhase::Active)
                    {
                        compacted_skill_paths = super::skill_context::continued_goal_paths(
                            &path,
                            compacted_end,
                            &goal.goal_id,
                        );
                    }
                }
                llm_messages.push(checkpoint);
                let mut kept = Vec::new();
                for entry in path.iter().take(c_idx).skip(kept_start) {
                    push_entry_to_llm(&mut kept, entry);
                }
                let mut post = Vec::new();
                for entry in path.iter().skip(c_idx + 1) {
                    push_entry_to_llm(&mut post, entry);
                }
                // 合并修复 kept 与 post，避免 ToolCall 在 kept、真实 ToolResult 在 post 时
                // 被误拆成“伪错误结果 + 重复真实结果”（严格提供商会返回 HTTP 400）。
                let (repaired, repaired_post_start) = repair_unpaired_tool_calls_split(kept, post);
                llm_messages.extend(repaired);
                post_compaction_msg_start = 1 + repaired_post_start;
                // 只看压缩当时的状态和修复配对后保留的结果，后续更新不得改写摘要前缀。
                if let Some((idx, todos)) = todo_at_compaction {
                    if !todo_result_visible(
                        &path[idx + 1..c_idx],
                        &llm_messages[..post_compaction_msg_start],
                    ) {
                        compacted_todo_reminder = todo::format_current_todo_reminder(todos);
                    }
                }
            }
        } else {
            let mut all = Vec::new();
            for entry in &path {
                push_entry_to_llm(&mut all, entry);
            }
            llm_messages = repair_unpaired_tool_calls(all);
        }

        // 清单更新先于工具结果落盘；两者之间中断或分支时，模型仍需要看到已保存的状态。
        let todo_result_missing = latest_todo.is_some_and(|(idx, _)| {
            last_compaction_idx.is_none_or(|boundary| idx > boundary)
                && !todo_result_visible(
                    &path[idx + 1..],
                    &llm_messages[post_compaction_msg_start..],
                )
        });
        let mut usage_min_msg_start = post_compaction_msg_start;
        let mut observation_mask_stats =
            crate::session::context_compact::ObservationMaskStats::default();
        if let (Some(m_idx), Some(through_id)) = (last_mask_idx, last_mask_through_id) {
            if let Some(mask_pos) = path
                .iter()
                .take(m_idx)
                .enumerate()
                .skip(compacted_end)
                .find_map(|(idx, entry)| (entry.id == through_id).then_some(idx))
            {
                let mut mask_ids = HashSet::new();
                for (idx, entry) in path
                    .iter()
                    .enumerate()
                    .take(mask_pos + 1)
                    .skip(compacted_end)
                {
                    if last_compaction_idx == Some(idx) {
                        continue;
                    }
                    if let SessionPayload::Message {
                        message:
                            AgentMessage::ToolResult {
                                tool_call_id,
                                is_error: false,
                                ..
                            },
                    } = &entry.payload
                    {
                        if !tool_call_id.is_empty() {
                            mask_ids.insert(tool_call_id.as_str());
                        }
                    }
                }
                let mask_stats = crate::session::context_compact::mask_tool_results_by_id(
                    &mut llm_messages,
                    &mask_ids,
                );
                if mask_stats.masked_results > 0 {
                    observation_mask_stats = mask_stats;
                    // 掩码生效后，跳过掩码水位之前的所有旧 `Assistant.usage`，避免高估导致误触发压缩。
                    let post_mask_assistants = path[m_idx + 1..]
                        .iter()
                        .filter(|entry| {
                            matches!(
                                entry.payload,
                                SessionPayload::Message {
                                    message: AgentMessage::Assistant { .. }
                                } | SessionPayload::SubagentMessage {
                                    message: AgentMessage::Assistant { .. },
                                    ..
                                }
                            )
                        })
                        .count();
                    let mask_usage_floor = if post_mask_assistants == 0 {
                        llm_messages.len()
                    } else {
                        let mut seen = 0usize;
                        llm_messages
                            .iter()
                            .enumerate()
                            .rev()
                            .find_map(|(idx, msg)| {
                                if matches!(msg, AgentMessage::Assistant { .. }) {
                                    seen += 1;
                                    if seen == post_mask_assistants {
                                        return Some(idx);
                                    }
                                }
                                None
                            })
                            .unwrap_or(post_compaction_msg_start)
                    };
                    usage_min_msg_start = usage_min_msg_start.max(mask_usage_floor);
                }
            }
        }
        let local_compact_stats = match local_compact_mode {
            LocalCompactMode::UiStats => {
                crate::session::context_compact::compact_tool_results(&mut llm_messages)
            }
            LocalCompactMode::WriteShadow(agent_dir_override) => {
                let shadow_root = agent_dir_override
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| crate::config::paths::PiPaths::resolve().agent_dir)
                    .join("compaction-shadow");
                crate::session::context_compact::compact_tool_results_with_shadow(
                    &mut llm_messages,
                    Some(&self.header.id),
                    Some(&shadow_root),
                )
            }
            LocalCompactMode::Preview(agent_dir_override) => {
                let shadow_root = agent_dir_override
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| crate::config::paths::PiPaths::resolve().agent_dir)
                    .join("compaction-shadow");
                crate::session::context_compact::compact_tool_results_preview(
                    &mut llm_messages,
                    Some(&self.header.id),
                    Some(&shadow_root),
                )
            }
        };
        let estimated_tokens = estimate_messages_tokens_from(&llm_messages, usage_min_msg_start);

        if track_results {
            for entry in &path[..compacted_end] {
                result_history.record(&entry.payload);
            }
            result_history.mark_boundary();
            for entry in &path[compacted_end..] {
                result_history.record(&entry.payload);
            }
        }
        SessionContextBuild {
            llm_messages,
            result_history,
            // 用活动分支的用户轮隔离实测结果；压缩摘要和目标续跑不产生新用户轮。
            verification_turn: if settings.verification_loop == Some(true) {
                path.iter()
                    .rev()
                    .find(|entry| entry.payload.is_turn_boundary())
                    .map(|entry| entry.id.clone())
            } else {
                None
            },
            display_entries,
            active_provider,
            active_model_id,
            thinking_level,
            plan_mode,
            goal_state,
            todo_list: latest_todo.map_or_else(Vec::new, |(_, todos)| todos.to_vec()),
            compacted_todo_reminder,
            compacted_skill_paths,
            todo_result_missing,
            timeline_state,
            team_state,
            compaction_count,
            // 以活动分支上最近的摘要为界，重开会话后仍可复用同一段前缀。
            prompt_cache_key: last_compaction_idx.map_or_else(
                || self.header.id.clone(),
                |idx| format!("{}-{}", self.header.id, path[idx].id),
            ),
            estimated_tokens,
            local_compact_stats,
            observation_mask_stats,
            post_compaction_msg_start,
            usage_min_msg_start,
        }
    }

    /// 规划当前压缩纪元内可持久化的观察掩码水位：保留最近 `keep_recent_tokens` 不动，
    /// 仅当新增可节省字符数达到门槛时返回单调推进的新水位。
    pub(crate) fn plan_observation_mask(
        &self,
        keep_recent_tokens: u32,
        smart_context_active: bool,
    ) -> Option<crate::session::context_compact::ObservationMaskPlan> {
        use crate::session::context_compact::{
            estimate_mask_saved_chars, maskable_tool_result_chars, ObservationMaskPlan,
            OBSERVATION_MASK_MIN_SAVED_CHARS,
        };

        let path = self.active_path_entries();
        let last_compaction_idx = path
            .iter()
            .rposition(|entry| matches!(entry.payload, SessionPayload::Compaction { .. }));
        let compacted_end = match last_compaction_idx {
            Some(c_idx) => {
                if let SessionPayload::Compaction {
                    first_kept_entry_id,
                    ..
                } = &path[c_idx].payload
                {
                    let raw_kept = path
                        .iter()
                        .position(|e| e.id == *first_kept_entry_id)
                        .unwrap_or(c_idx + 1);
                    rewind_boundary_for_tool_pair(&path, c_idx, raw_kept).min(c_idx)
                } else {
                    c_idx + 1
                }
            }
            None => 0,
        };
        let prev_mask_pos = path
            .iter()
            .enumerate()
            .skip(last_compaction_idx.map_or(0, |c| c + 1))
            .rev()
            .find_map(|(idx, entry)| match &entry.payload {
                SessionPayload::ObservationMask {
                    through_entry_id, ..
                } => path
                    .iter()
                    .take(idx)
                    .enumerate()
                    .skip(compacted_end)
                    .find_map(|(pos, e)| (e.id == *through_entry_id).then_some(pos)),
                _ => None,
            });

        let mut recent_tokens = 0u32;
        let mut cutoff = None;
        for idx in (compacted_end..path.len()).rev() {
            if last_compaction_idx == Some(idx) {
                continue;
            }
            let entry_tokens = match &path[idx].payload {
                SessionPayload::Message { message }
                | SessionPayload::SubagentMessage { message, .. } => estimate_msg_chars(message)
                    .div_ceil(4)
                    .min(u32::MAX as usize)
                    as u32,
                _ => 0,
            };
            if entry_tokens == 0 {
                continue;
            }
            if recent_tokens >= keep_recent_tokens {
                cutoff = Some(idx);
                break;
            }
            recent_tokens = recent_tokens.saturating_add(entry_tokens);
        }
        let cutoff = cutoff?;
        if prev_mask_pos.is_some_and(|prev| cutoff <= prev) {
            return None;
        }

        let mut total_masked = 0usize;
        let mut total_saved = 0usize;
        let mut new_masked = 0usize;
        let mut new_saved = 0usize;
        let mut last_eligible_id: Option<&str> = None;
        for (idx, entry) in path.iter().enumerate().take(cutoff + 1).skip(compacted_end) {
            if last_compaction_idx == Some(idx) {
                continue;
            }
            let SessionPayload::Message { message } = &entry.payload else {
                continue;
            };
            let Some(raw_chars) = maskable_tool_result_chars(message) else {
                continue;
            };
            let AgentMessage::ToolResult {
                tool_name, details, ..
            } = message
            else {
                continue;
            };
            let preview_chars = smart_context_active
                .then(|| {
                    details
                        .as_ref()?
                        .get("smartContext")?
                        .get("preview")?
                        .as_str()
                        .map(|s| s.chars().count())
                })
                .flatten();
            let saved = estimate_mask_saved_chars(tool_name, raw_chars, preview_chars);
            if saved == 0 {
                continue;
            }
            total_masked += 1;
            total_saved = total_saved.saturating_add(saved);
            last_eligible_id = Some(entry.id.as_str());
            if prev_mask_pos.is_none_or(|prev| idx > prev) {
                new_masked += 1;
                new_saved = new_saved.saturating_add(saved);
            }
        }

        if new_masked == 0 || new_saved < OBSERVATION_MASK_MIN_SAVED_CHARS {
            return None;
        }
        Some(ObservationMaskPlan {
            through_entry_id: last_eligible_id?.to_string(),
            masked_results: total_masked,
            saved_chars: total_saved,
        })
    }

    pub fn to_loaded_state(
        &self,
        settings: &PiSettings,
        context_window: u32,
    ) -> SessionLoadedState {
        let built = self.build_context(settings);
        self.loaded_state_from_context(settings, context_window, built)
    }

    pub(crate) fn to_loaded_state_with_models(
        &self,
        settings: &PiSettings,
        providers: &[ResolvedProvider],
    ) -> SessionLoadedState {
        let mut built = self.build_context(settings);
        let resolved =
            resolve_session_model(providers, &built.active_provider, &built.active_model_id);
        let context_window = resolved
            .as_ref()
            .map_or(128_000, |model| model.context_window);
        // Report a level the model still supports: a stale tier (e.g. after an update narrowed
        // the catalog) must not surface as the slider's first option, "off".
        if let Some(model) = resolved.as_ref() {
            built.thinking_level = model.clamp_thinking_level(built.thinking_level);
        }
        self.loaded_state_from_context(settings, context_window, built)
    }

    pub fn context_stats(&self, settings: &PiSettings, context_window: u32) -> ContextStats {
        let built = self.build_llm_context(settings);
        self.context_stats_from_build(settings, context_window, &built)
    }

    pub(crate) fn context_stats_from_build(
        &self,
        settings: &PiSettings,
        context_window: u32,
        built: &SessionContextBuild,
    ) -> ContextStats {
        let sys_prompt = crate::agent::system_prompt::build_system_prompt(
            Path::new(&self.header.cwd),
            settings.shell_path.as_deref(),
        );
        let tool_defs =
            crate::tools::tool_definitions_for_selection(settings.default_tools.as_deref(), true);
        let (system_prompt_tokens, tools_tokens) =
            estimate_prompt_and_tools(&sys_prompt, &tool_defs);
        let system_tokens = system_prompt_tokens.saturating_add(tools_tokens);

        let mut uncached_input_tokens = 0u64;
        let mut cache_read_tokens = 0u64;
        let mut cache_write_tokens = 0u64;
        let mut output_tokens = 0u64;
        // Only messages after the compaction boundary count: `estimated_tokens` is
        // computed from the same slice, so mixing in pre-compaction usage would
        // under-report the context right after a compaction.
        for msg in &built.llm_messages[built.post_compaction_msg_start..] {
            if let AgentMessage::Assistant { usage: Some(u), .. } = msg {
                uncached_input_tokens = uncached_input_tokens.saturating_add(u.input);
                cache_read_tokens = cache_read_tokens.saturating_add(u.cache_read);
                cache_write_tokens = cache_write_tokens.saturating_add(u.cache_write);
                output_tokens = output_tokens.saturating_add(u.output);
            }
        }

        let estimated_tokens = built.context_tokens(system_tokens);
        let system_prompt_tokens = system_prompt_tokens.min(estimated_tokens);
        let tools_tokens = tools_tokens.min(estimated_tokens - system_prompt_tokens);
        let system_tokens = system_prompt_tokens + tools_tokens;
        let messages_tokens = estimated_tokens - system_tokens;
        let ratio = if context_window > 0 {
            (estimated_tokens as f64) / (context_window as f64)
        } else {
            0.0
        };
        ContextStats {
            estimated_tokens,
            context_window,
            usage_ratio: ratio,
            compaction_count: built.compaction_count,
            system_tokens,
            system_prompt_tokens,
            tools_tokens,
            messages_tokens,
            uncached_input_tokens,
            cache_read_tokens,
            cache_write_tokens,
            output_tokens,
            local_compacted_results: built.local_compact_stats.compacted_results,
            local_compaction_saved_chars: built.local_compact_stats.saved_chars,
            local_shadow_files: built.local_compact_stats.shadow_files.len(),
            masked_results: built.observation_mask_stats.masked_results,
            masked_saved_chars: built.observation_mask_stats.saved_chars,
        }
    }

    fn loaded_state_from_context(
        &self,
        settings: &PiSettings,
        context_window: u32,
        built: SessionContextBuild,
    ) -> SessionLoadedState {
        let context_stats = self.context_stats_from_build(settings, context_window, &built);
        SessionLoadedState {
            session_id: self.header.id.clone(),
            session_path: self.file_path.to_string_lossy().to_string(),
            cwd: self.header.cwd.clone(),
            worktree: self.header.worktree.clone(),
            worktree_unavailable: self.header.ensure_workspace_available().is_err(),
            name: self.session_name(),
            active_leaf_id: self.active_leaf_id.clone(),
            active_provider: built.active_provider,
            active_model_id: built.active_model_id,
            thinking_level: built.thinking_level,
            plan_mode: built.plan_mode,
            permission_mode: self.permission_mode(),
            goal_state: built.goal_state,
            todo_list: built.todo_list,
            timeline_view: built.timeline_state.view,
            team_view: built.team_state.to_view(),
            linear_entries: built.display_entries,
            total_entries: self.entries.len(),
            load_warnings: self.load_warnings.clone(),
            recovered_inputs: Vec::new(),
            has_unknown_tool_outcomes: false,
            context_stats,
        }
    }

    pub fn get_tree_nodes(&self) -> Vec<SessionTreeNode> {
        let active_ids: HashSet<String> = self
            .active_path_entries()
            .into_iter()
            .map(|e| e.id.clone())
            .collect();
        let labels = self.build_labels_map();

        self.entries
            .iter()
            .filter_map(|e| {
                let (entry_type, preview) = match &e.payload {
                    SessionPayload::Message { message }
                    | SessionPayload::SubagentMessage { message, .. } => match message {
                        AgentMessage::User { content, .. } => {
                            let txt = content
                                .iter()
                                .filter_map(|p| match p {
                                    UserContentPart::Text { text } => Some(text.as_str()),
                                    _ => None,
                                })
                                .collect::<Vec<_>>()
                                .join(" ");
                            ("user", truncate_preview(&txt, 90))
                        }
                        AgentMessage::Assistant { content, .. } => {
                            let txt = content
                                .iter()
                                .filter_map(|p| match p {
                                    AssistantContentPart::Text { text } => Some(text.as_str()),
                                    AssistantContentPart::ToolCall { name, .. } => {
                                        Some(name.as_str())
                                    }
                                    _ => None,
                                })
                                .collect::<Vec<_>>()
                                .join(" ");
                            ("assistant", truncate_preview(&txt, 90))
                        }
                        AgentMessage::ToolResult { tool_name, .. } => {
                            ("toolResult", format!("Tool result: {tool_name}"))
                        }
                    },
                    SessionPayload::Compaction { summary, .. } => {
                        ("compaction", truncate_preview(summary, 90))
                    }
                    SessionPayload::BranchSummary { summary, .. } => {
                        ("branch_summary", truncate_preview(summary, 90))
                    }
                    SessionPayload::ModelChange {
                        provider,
                        model_id,
                        thinking_level,
                    } => {
                        let mut preview = format!("{provider}/{model_id}");
                        if let Some(level) = thinking_level {
                            preview.push_str(&format!(" · {}", level.as_str()));
                        }
                        ("model_change", preview)
                    }
                    SessionPayload::ThinkingLevelChange { thinking_level } => (
                        "thinking_change",
                        format!("Thinking: {}", thinking_level.as_str()),
                    ),
                    SessionPayload::PermissionModeChange { permission_mode } => (
                        "permission_mode",
                        format!("Agent permissions: {}", permission_mode.as_str()),
                    ),
                    SessionPayload::PlanModeChange { plan_mode } => (
                        "plan_mode",
                        if *plan_mode {
                            "Plan mode: ON".to_string()
                        } else {
                            "Plan mode: OFF".to_string()
                        },
                    ),
                    SessionPayload::GoalUpdate { goal } => match goal {
                        Some(g) => (
                            "goal",
                            truncate_preview(
                                &format!(
                                    "Goal [{} · {}/{}]: {}",
                                    g.phase.as_str(),
                                    g.rounds_used,
                                    g.max_goal_rounds,
                                    g.objective
                                ),
                                90,
                            ),
                        ),
                        None => ("goal", "Goal cleared".to_string()),
                    },
                    SessionPayload::BashExecution {
                        command,
                        exclude_from_context,
                        ..
                    } => {
                        let prefix = if *exclude_from_context { "!!" } else { "!" };
                        ("bash", truncate_preview(&format!("{prefix} {command}"), 90))
                    }
                    SessionPayload::SubagentCatalog {
                        name, label, mode, ..
                    } => (
                        "subagent_catalog",
                        truncate_preview(&format!("Subagent {name} ({mode}): {label}"), 90),
                    ),
                    _ => return None,
                };

                Some(SessionTreeNode {
                    id: e.id.clone(),
                    parent_id: e.parent_id.clone(),
                    entry_type: entry_type.to_string(),
                    timestamp: e.timestamp.clone(),
                    preview_text: preview,
                    label: labels.get(&e.id).cloned(),
                    is_on_active_path: active_ids.contains(&e.id),
                })
            })
            .collect()
    }

    pub fn tool_image(&self, entry_id: &str, content_index: usize) -> AppResult<String> {
        let image = self.index_by_id.get(entry_id).and_then(|&idx| {
            let message = match &self.entries[idx].payload {
                SessionPayload::Message { message }
                | SessionPayload::SubagentMessage { message, .. } => message,
                _ => return None,
            };
            let AgentMessage::ToolResult { content, .. } = message else {
                return None;
            };
            content.get(content_index)
        });
        match image {
            Some(ToolResultContentPart::Image { data, .. }) => Ok(data.clone()),
            _ => Err(AppError::NotFound("未找到工具结果图片".into())),
        }
    }

    /// 按需取回历史显示裁剪掉的工具结果全文；与 `tool_image` 一样按条目与内容下标定位。
    pub fn tool_text(&self, entry_id: &str, content_index: usize) -> AppResult<String> {
        let text = self.index_by_id.get(entry_id).and_then(|&idx| {
            let message = match &self.entries[idx].payload {
                SessionPayload::Message { message }
                | SessionPayload::SubagentMessage { message, .. } => message,
                _ => return None,
            };
            let AgentMessage::ToolResult { content, .. } = message else {
                return None;
            };
            content.get(content_index)
        });
        match text {
            Some(ToolResultContentPart::Text { text }) => Ok(text.clone()),
            _ => Err(AppError::NotFound("未找到工具结果文本".into())),
        }
    }

    pub fn fork_from(&self, entry_id: &str) -> AppResult<SessionManager> {
        self.fork_prefix(entry_id, false, None, None)
    }

    pub(crate) fn fork_from_in(
        &self,
        entry_id: &str,
        session_dir: Option<&Path>,
    ) -> AppResult<SessionManager> {
        self.fork_prefix(entry_id, false, session_dir, None)
    }

    pub fn fork_before_user_message(&self, entry_id: &str) -> AppResult<SessionManager> {
        self.fork_prefix(entry_id, true, None, None)
    }

    /// 重试复用当前分支的原始请求。保留已完成的工具步骤，拒绝跨过最终回复、
    /// 新的用户请求或结果未知的工具调用，避免误重跑旧任务。
    pub fn retryable_user_message(&self, entry_id: &str) -> AppResult<&SessionLine> {
        use crate::llm::StopReason;
        let mut results = HashSet::new();
        for entry in self.active_path_entries().into_iter().rev() {
            let SessionPayload::Message { message } = &entry.payload else {
                continue;
            };
            match message {
                AgentMessage::User { .. } if entry.id == entry_id && results.is_empty() => {
                    return Ok(entry);
                }
                AgentMessage::ToolResult { tool_call_id, .. } => {
                    results.insert(tool_call_id);
                }
                AgentMessage::Assistant {
                    content,
                    stop_reason,
                    ..
                } => {
                    let mut has_calls = false;
                    for part in content {
                        if let AssistantContentPart::ToolCall { id, .. } = part {
                            has_calls = true;
                            if !results.remove(id) {
                                return Err(AppError::InvalidArg(
                                    "A tool call has no recorded result. Check its outcome before continuing.".into(),
                                ));
                            }
                        }
                    }
                    if !has_calls && !matches!(stop_reason, Some(StopReason::Error)) {
                        break;
                    }
                }
                _ => break,
            }
        }
        Err(AppError::InvalidArg(
            "Only the latest unanswered prompt on the active branch can be retried".into(),
        ))
    }

    pub(crate) fn fork_in_worktree(
        &self,
        entry_id: &str,
        before: bool,
        paths: &PiPaths,
        revision: &str,
    ) -> AppResult<SessionManager> {
        self.fork_prefix(entry_id, before, None, Some((paths, revision)))
    }

    pub(crate) fn persist_worktree(
        &mut self,
        paths: &PiPaths,
        project: &Path,
        source: &Path,
        revision: &str,
    ) -> AppResult<()> {
        let (cwd, worktree) =
            crate::workspace::worktree::create(&paths.worktrees_dir(), project, source, revision)?;
        self.header.cwd = cwd.to_string_lossy().into_owned();
        self.header.worktree = Some(worktree);
        let path = new_session_file_path_in(paths, project, &self.header.id);
        self.write_complete_session(&path).map_err(|err| {
            AppError::Session(format!(
                "Could not save the session: {err}. The worktree at {} was kept.",
                cwd.display()
            ))
        })?;
        self.persist = true;
        self.file_path = path;
        self.observed_len = std::fs::metadata(&self.file_path)?.len();
        Ok(())
    }

    fn write_complete_session(&self, path: &Path) -> AppResult<()> {
        let mut jsonl = Vec::new();
        serde_json::to_writer(&mut jsonl, &self.header)?;
        jsonl.push(b'\n');
        for entry in &self.entries {
            entry.write_jsonl(&mut jsonl)?;
        }
        crate::config::write_file_atomic_private(path, &jsonl)
    }

    pub(super) fn write_imported_branch(
        cwd: &Path,
        source: &Path,
        output_dir: &Path,
        entries: Vec<SessionLine>,
    ) -> AppResult<PathBuf> {
        Self::write_imported_session(
            cwd,
            source.to_string_lossy().into_owned(),
            output_dir,
            entries,
        )
    }

    /// 写入一条新的导入会话；`origin` 记录来源标识（如 `zcode:<session-id>`），
    /// 用于扫描时判断“已导入”，也为后续重新导入保留可追溯性。
    pub(super) fn write_imported_session(
        cwd: &Path,
        origin: String,
        output_dir: &Path,
        entries: Vec<SessionLine>,
    ) -> AppResult<PathBuf> {
        let mut session = Self::create_in_memory(cwd, "", "", ThinkingLevel::Off, Some(origin))?;
        session.entries = entries;
        let stamp = Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ");
        let path = output_dir.join(format!("{stamp}_{}.jsonl", session.header.id));
        session.write_complete_session(&path)?;
        Ok(path)
    }

    fn fork_prefix(
        &self,
        entry_id: &str,
        before: bool,
        session_dir: Option<&Path>,
        worktree: Option<(&PiPaths, &str)>,
    ) -> AppResult<SessionManager> {
        let target = self
            .index_by_id
            .get(entry_id)
            .map(|&index| &self.entries[index])
            .ok_or_else(|| AppError::NotFound(format!("Entry not found: {entry_id}")))?;
        let leaf = if before {
            if !matches!(
                target.payload,
                SessionPayload::Message {
                    message: AgentMessage::User { .. }
                }
            ) {
                return Err(AppError::InvalidArg(
                    "A user message is required".to_string(),
                ));
            }
            target.parent_id.as_deref()
        } else {
            Some(entry_id)
        };
        let mut path_entries: Vec<SessionLine> = Vec::new();
        let mut prev_kept_id: Option<String> = None;
        for e in self.path_to_entry(leaf) {
            if matches!(
                e.payload,
                SessionPayload::TimelineReport { .. } | SessionPayload::TimelineFailure { .. }
            ) {
                continue;
            }
            let mut cloned = e.clone();
            cloned.parent_id = prev_kept_id.clone();
            prev_kept_id = Some(cloned.id.clone());
            path_entries.push(cloned);
        }

        let new_id = uuid::Uuid::new_v4().to_string();
        let header = SessionHeader {
            record_type: "session".to_string(),
            version: 3,
            id: new_id,
            timestamp: Utc::now().to_rfc3339(),
            cwd: self.header.cwd.clone(),
            worktree: self.header.worktree.clone(),
            parent_session: Some(self.file_path.to_string_lossy().to_string()),
            origin: None,
            delegation_depth: None,
        };

        let mut forked = Self {
            header,
            file_path: PathBuf::new(),
            persist: false,
            index_by_id: path_entries
                .iter()
                .enumerate()
                .map(|(idx, entry)| (entry.id.clone(), idx))
                .collect(),
            active_leaf_id: prev_kept_id,
            entries: path_entries,
            load_warnings: Vec::new(),
            observed_len: 0,
            input_queue: SessionInputQueue::default(),
        };
        let permission_mode = self.permission_mode();
        if forked.permission_mode() != permission_mode {
            forked.append_payload(SessionPayload::PermissionModeChange { permission_mode })?;
        }
        let project = Path::new(self.header.project_cwd());
        if let Some((paths, revision)) = worktree {
            self.header.ensure_workspace_available()?;
            forked.persist_worktree(paths, project, Path::new(&self.header.cwd), revision)?;
        } else if self.persist {
            let new_path = match session_dir {
                Some(dir) => {
                    let ts = Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ");
                    dir.join(format!("{ts}_{}.jsonl", forked.header.id))
                }
                None => new_session_file_path(project, &forked.header.id),
            };
            forked.write_complete_session(&new_path)?;
            return Self::open(&new_path);
        }
        Ok(forked)
    }

    /// Creates a durable or in-memory subagent child session, optionally seeded with
    /// completed-turn entries from a parent session.
    #[allow(clippy::too_many_arguments)]
    pub fn create_subagent_child(
        cwd: &Path,
        persist: bool,
        session_dir: Option<&Path>,
        parent_session_id: &str,
        delegation_depth: u32,
        provider: &str,
        model_id: &str,
        thinking: ThinkingLevel,
        seed_entries: &[SessionLine],
        descriptor: SessionPayload,
        worktree: Option<SessionWorktree>,
    ) -> AppResult<Self> {
        let child_id = uuid::Uuid::new_v4().to_string();
        let file_path = if !persist {
            PathBuf::new()
        } else if let Some(dir) = session_dir {
            let ts = Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ");
            dir.join(format!("{ts}_{child_id}.jsonl"))
        } else {
            new_session_file_path(cwd, &child_id)
        };

        let header = SessionHeader {
            record_type: "session".to_string(),
            version: 3,
            id: child_id,
            timestamp: Utc::now().to_rfc3339(),
            cwd: cwd.to_string_lossy().to_string(),
            worktree,
            parent_session: Some(parent_session_id.to_string()),
            origin: Some("subagent".to_string()),
            delegation_depth: Some(delegation_depth),
        };

        let mut entries = Vec::with_capacity(seed_entries.len());
        let mut index_by_id = HashMap::new();
        let mut active_leaf_id = None;
        for e in seed_entries {
            let idx = entries.len();
            index_by_id.insert(e.id.clone(), idx);
            active_leaf_id = Some(e.id.clone());
            entries.push(e.clone());
        }

        let mut observed_len = 0u64;
        if persist {
            if let Some(parent) = file_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut file = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&file_path)?;
            writeln!(file, "{}", serde_json::to_string(&header)?)?;
            for entry in &entries {
                entry.write_jsonl(&mut file)?;
            }
            observed_len = file.metadata()?.len();
        }

        let mut mgr = Self {
            header,
            file_path,
            persist,
            entries,
            index_by_id,
            active_leaf_id,
            load_warnings: Vec::new(),
            observed_len,
            input_queue: SessionInputQueue::default(),
        };

        mgr.append_payload(descriptor)?;
        if !provider.trim().is_empty() && !model_id.trim().is_empty() {
            mgr.append_payload(SessionPayload::ModelChange {
                provider: provider.to_string(),
                model_id: model_id.to_string(),
                thinking_level: None,
            })?;
        }
        mgr.append_payload(SessionPayload::ThinkingLevelChange {
            thinking_level: thinking,
        })?;
        Ok(mgr)
    }

    /// Returns the balanced completed-turn prefix of this session's active path,
    /// excluding any currently in-flight tool-calling turn or trailing user prompt.
    /// Mirrors DeepSeek Harness `completedTurnPrefix`.
    pub fn completed_turn_prefix(&self) -> Vec<SessionLine> {
        let path = self.active_path_entries();
        if path.is_empty() {
            return Vec::new();
        }
        let mut last_balanced_end: Option<usize> = None;
        let mut pending_tool_calls: HashSet<String> = HashSet::new();

        for (idx, line) in path.iter().enumerate() {
            match &line.payload {
                SessionPayload::Message { message }
                | SessionPayload::SubagentMessage { message, .. } => match message {
                    AgentMessage::Assistant { content, .. } => {
                        pending_tool_calls.clear();
                        for part in content {
                            if let AssistantContentPart::ToolCall { id, .. } = part {
                                pending_tool_calls.insert(id.clone());
                            }
                        }
                        if pending_tool_calls.is_empty() {
                            last_balanced_end = Some(idx);
                        }
                    }
                    AgentMessage::ToolResult { tool_call_id, .. } => {
                        pending_tool_calls.remove(tool_call_id);
                        if pending_tool_calls.is_empty() {
                            last_balanced_end = Some(idx);
                        }
                    }
                    AgentMessage::User { .. } => {
                        // A trailing user prompt without a completed assistant turn starts an in-flight turn.
                        pending_tool_calls.clear();
                    }
                },
                SessionPayload::Compaction { .. } | SessionPayload::BranchSummary { .. }
                    if pending_tool_calls.is_empty() =>
                {
                    last_balanced_end = Some(idx);
                }
                _ => {}
            }
        }

        let Some(end_idx) = last_balanced_end else {
            return Vec::new();
        };
        path[..=end_idx].iter().map(|e| (*e).clone()).collect()
    }

    /// Extracts all subagent catalog entries recorded on this session's active branch,
    /// excluding entries inherited before `inherited_entry_count` (for forked sessions).
    pub fn own_subagent_catalog(&self) -> Vec<SubagentCatalogRecord> {
        let inherited = self.inherited_entry_count();
        let mut records = Vec::new();
        for (idx, line) in self.entries.iter().enumerate() {
            if idx < inherited {
                continue;
            }
            if let SessionPayload::SubagentCatalog {
                child_id,
                name,
                label,
                mode,
                provider,
                model_id,
                created_at,
            } = &line.payload
            {
                records.push(SubagentCatalogRecord {
                    child_id: child_id.clone(),
                    name: name.clone(),
                    label: label.clone(),
                    mode: mode.clone(),
                    provider: provider.clone(),
                    model_id: model_id.clone(),
                    created_at: *created_at,
                });
            }
        }
        records
    }

    /// Reads this child session's own subagent descriptor (ignoring any inherited entries).
    pub fn own_subagent_descriptor(&self) -> Option<SubagentDescriptorRecord> {
        self.entries
            .iter()
            .rev()
            .find_map(|line| match &line.payload {
                SessionPayload::SubagentDescriptor {
                    mode,
                    label,
                    agent_provider,
                    agent_model,
                    thinking_level,
                    inherited_entry_count,
                    permission_mode,
                } => Some(SubagentDescriptorRecord {
                    mode: mode.clone(),
                    label: label.clone(),
                    agent_provider: agent_provider.clone(),
                    agent_model: agent_model.clone(),
                    thinking_level: *thinking_level,
                    inherited_entry_count: *inherited_entry_count,
                    permission_mode: permission_mode.clone(),
                }),
                _ => None,
            })
    }

    /// Latest settlement this session recorded itself (entries inherited by a fork are ignored).
    pub fn own_subagent_settlement(&self) -> Option<SubagentSettlementRecord> {
        let inherited = self.inherited_entry_count();
        self.entries
            .iter()
            .skip(inherited)
            .rev()
            .find_map(|line| match &line.payload {
                SessionPayload::SubagentSettled {
                    status,
                    started_at,
                    finished_at,
                } => Some(SubagentSettlementRecord {
                    status: status.clone(),
                    started_at: *started_at,
                    finished_at: *finished_at,
                }),
                _ => None,
            })
    }

    pub fn inherited_entry_count(&self) -> usize {
        self.own_subagent_descriptor()
            .map(|d| d.inherited_entry_count)
            .unwrap_or(0)
    }
}

#[derive(Debug, Clone)]
pub struct SubagentCatalogRecord {
    pub child_id: String,
    pub name: String,
    pub label: String,
    pub mode: String,
    pub provider: String,
    pub model_id: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubagentSettlementRecord {
    pub status: String,
    pub started_at: i64,
    pub finished_at: i64,
}

#[derive(Debug, Clone)]
pub struct SubagentDescriptorRecord {
    pub mode: String,
    pub label: String,
    pub agent_provider: String,
    pub agent_model: String,
    pub thinking_level: ThinkingLevel,
    pub inherited_entry_count: usize,
    pub permission_mode: Option<String>,
}

pub fn bash_execution_to_user_message(
    command: &str,
    output: &str,
    exit_code: Option<i32>,
    cancelled: bool,
) -> AgentMessage {
    let status = if cancelled {
        "cancelled".to_string()
    } else if let Some(code) = exit_code {
        format!("exit code {code}")
    } else {
        "completed".to_string()
    };
    let text = format!(
        "User executed shell command (`{status}`):\n```bash\n{command}\n```\nOutput:\n```\n{output}\n```"
    );
    AgentMessage::User {
        content: vec![UserContentPart::Text { text }],
        timestamp: Utc::now().timestamp_millis(),
    }
}

/// 只认本次状态更新之后、实际留在模型上下文中的成功结果，不能用旧清单或补齐的失败结果去重。
fn todo_result_visible(after_update: &[&SessionLine], messages: &[AgentMessage]) -> bool {
    let Some(id) = messages.iter().rev().find_map(|message| match message {
        AgentMessage::ToolResult {
            tool_name,
            tool_call_id,
            is_error: false,
            ..
        } if tool_name == todo::TODO_WRITE_TOOL_NAME => Some(tool_call_id.as_str()),
        _ => None,
    }) else {
        return false;
    };
    after_update
        .iter()
        .any(|entry| tool_result_call_id(&entry.payload) == Some(id))
}

fn tool_result_call_id(payload: &SessionPayload) -> Option<&str> {
    match payload {
        SessionPayload::Message {
            message: AgentMessage::ToolResult { tool_call_id, .. },
        }
        | SessionPayload::SubagentMessage {
            message: AgentMessage::ToolResult { tool_call_id, .. },
            ..
        } => Some(tool_call_id),
        _ => None,
    }
}

fn assistant_has_tool_call(payload: &SessionPayload, tool_call_id: &str) -> bool {
    let content = match payload {
        SessionPayload::Message {
            message: AgentMessage::Assistant { content, .. },
        }
        | SessionPayload::SubagentMessage {
            message: AgentMessage::Assistant { content, .. },
            ..
        } => content,
        _ => return false,
    };
    content
        .iter()
        .any(|part| matches!(part, AssistantContentPart::ToolCall { id, .. } if id == tool_call_id))
}

/// Returns the adjusted kept-start index for a compaction boundary that lands on a
/// ToolResult. The matching ToolCall must be after the previous compaction boundary so
/// summarized history is not pulled back into the live context.
pub(super) fn rewind_boundary_for_tool_pair(
    path: &[&SessionLine],
    boundary_idx: usize,
    kept_start: usize,
) -> usize {
    if kept_start >= boundary_idx {
        return kept_start;
    }
    let segment_start = path[..kept_start]
        .iter()
        .rposition(|entry| matches!(entry.payload, SessionPayload::Compaction { .. }))
        .map_or(0, |idx| idx + 1);
    let mut rewind_to = kept_start;
    // Boundary 可能落在 call 和 result 之间的宿主元数据上。扫描整个保留
    // 区间，而不是只检查首项，避免后续合法 ToolResult 被修复逻辑误删。
    for entry in &path[kept_start..boundary_idx] {
        let Some(tool_call_id) = tool_result_call_id(&entry.payload) else {
            continue;
        };
        if let Some(offset) = path[segment_start..kept_start]
            .iter()
            .rposition(|candidate| assistant_has_tool_call(&candidate.payload, tool_call_id))
        {
            rewind_to = rewind_to.min(segment_start + offset);
        }
    }
    rewind_to
}

fn repair_unpaired_tool_calls(messages: Vec<AgentMessage>) -> Vec<AgentMessage> {
    repair_unpaired_tool_calls_split(messages, Vec::new()).0
}

fn repair_unpaired_tool_calls_split(
    kept: Vec<AgentMessage>,
    post: Vec<AgentMessage>,
) -> (Vec<AgentMessage>, usize) {
    let total = kept.len() + post.len();
    let mut out = Vec::with_capacity(total);
    let mut post_start: Option<usize> = None;
    let mut iter = kept
        .into_iter()
        .map(|m| (false, m))
        .chain(post.into_iter().map(|m| (true, m)))
        .peekable();

    while let Some((is_post, msg)) = iter.next() {
        // 协议要求 ToolResult 必须紧跟对应的 Assistant ToolCall；
        // 任何孤立、错位或重复的 ToolResult 都会触发严格提供商 HTTP 400，直接丢弃。
        if matches!(msg, AgentMessage::ToolResult { .. }) {
            continue;
        }
        if is_post && post_start.is_none() {
            post_start = Some(out.len());
        }
        let expected_calls: Vec<(String, String, i64)> = match &msg {
            AgentMessage::Assistant {
                content, timestamp, ..
            } => content
                .iter()
                .filter_map(|p| match p {
                    crate::llm::AssistantContentPart::ToolCall { id, name, .. } => {
                        Some((id.clone(), name.clone(), *timestamp))
                    }
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        };
        out.push(msg);
        if expected_calls.is_empty() {
            continue;
        }
        let expected_ids: HashSet<&str> = expected_calls
            .iter()
            .map(|(id, _, _)| id.as_str())
            .collect();
        let mut seen_ids: HashSet<String> = HashSet::new();
        while matches!(iter.peek(), Some((_, AgentMessage::ToolResult { .. }))) {
            let (res_is_post, next_msg) = iter.next().expect("peeked");
            let AgentMessage::ToolResult { tool_call_id, .. } = &next_msg else {
                unreachable!()
            };
            if !expected_ids.contains(tool_call_id.as_str())
                || !seen_ids.insert(tool_call_id.clone())
            {
                continue;
            }
            if res_is_post && post_start.is_none() {
                post_start = Some(out.len());
            }
            out.push(next_msg);
        }
        for (tc_id, tc_name, ts) in expected_calls {
            if !seen_ids.contains(&tc_id) {
                out.push(AgentMessage::ToolResult {
                    tool_call_id: tc_id,
                    tool_name: tc_name,
                    content: vec![crate::llm::ToolResultContentPart::Text {
                        text: "Tool outcome is unknown: no result was recorded. Check the actual state before retrying.".to_string(),
                    }],
                    is_error: true,
                    details: None,
                    timestamp: ts,
                });
            }
        }
    }
    let final_post_start = post_start.unwrap_or(out.len());
    (out, final_post_start)
}

fn push_entry_to_llm(out: &mut Vec<AgentMessage>, entry: &SessionLine) {
    match &entry.payload {
        SessionPayload::Message { message } | SessionPayload::SubagentMessage { message, .. } => {
            let mut message = message.clone();
            // 仅当前桌面任务经 for_turn 发送已授权画面。普通对话和压缩不能转发历史截图。
            if let AgentMessage::ToolResult {
                tool_name, content, ..
            } = &mut message
            {
                if matches!(tool_name.as_str(), "computer_observe" | "cua_repl") {
                    content.retain(|part| !matches!(part, ToolResultContentPart::Image { .. }));
                }
            }
            out.push(message)
        }
        SessionPayload::BranchSummary {
            summary, details, ..
        } => {
            out.push(compaction_to_user_message(summary, details.as_ref()));
        }
        SessionPayload::BashExecution {
            command,
            output,
            exit_code,
            cancelled,
            exclude_from_context,
            ..
        } if !*exclude_from_context => {
            out.push(bash_execution_to_user_message(
                command, output, *exit_code, *cancelled,
            ));
        }
        _ => {}
    }
}

fn compaction_to_user_message(summary: &str, details: Option<&CompactionDetails>) -> AgentMessage {
    let mut text = format!(
        "The conversation history before this point was compacted into the following summary:\n\n<summary>\n{summary}\n</summary>"
    );
    if let Some(d) = details {
        if !d.read_files.is_empty() {
            text.push_str(&format!(
                "\n\n<read-files>\n{}\n</read-files>",
                d.read_files.join("\n")
            ));
        }
        if !d.modified_files.is_empty() {
            text.push_str(&format!(
                "\n\n<modified-files>\n{}\n</modified-files>",
                d.modified_files.join("\n")
            ));
        }
    }
    AgentMessage::User {
        content: vec![UserContentPart::Text { text }],
        timestamp: Utc::now().timestamp_millis(),
    }
}

pub(crate) fn estimate_prompt_and_tools(
    prompt: &str,
    tools: &[crate::llm::ToolDefinition],
) -> (u32, u32) {
    let tool_bytes = serde_json::to_string(tools)
        .map(|s| s.len())
        .unwrap_or(2800);
    (
        estimate_text_equiv_chars(prompt).div_ceil(4) as u32,
        tool_bytes.div_ceil(3) as u32,
    )
}

fn latest_context_usage(
    messages: &[AgentMessage],
    start: usize,
) -> Option<(usize, &crate::llm::TokenUsage)> {
    use crate::llm::StopReason;
    (start..messages.len())
        .rev()
        .find_map(|i| match &messages[i] {
            AgentMessage::Assistant {
                usage: Some(usage),
                stop_reason,
                ..
            } if !matches!(stop_reason, Some(StopReason::Error | StopReason::Aborted))
                && usage.effective_total() > 0 =>
            {
                Some((i, usage))
            }
            _ => None,
        })
}

pub fn estimate_messages_tokens(messages: &[AgentMessage]) -> u32 {
    estimate_messages_tokens_from(messages, 0)
}

pub fn estimate_messages_tokens_from(messages: &[AgentMessage], min_usage_idx: usize) -> u32 {
    // 压缩前的 usage 属于旧上下文。保留原文仍参与估算，但不能复用旧用量。
    let (base, tail) = latest_context_usage(messages, min_usage_idx)
        .map(|(i, usage)| {
            (
                usage.effective_total().min(u64::from(u32::MAX)) as u32,
                &messages[i + 1..],
            )
        })
        .unwrap_or((0, messages));
    base.saturating_add(estimate_content_tokens(tail))
}

pub(crate) fn estimate_content_tokens(messages: &[AgentMessage]) -> u32 {
    messages.iter().fold(0u32, |tokens, msg| {
        tokens.saturating_add(estimate_msg_chars(msg).div_ceil(4).min(u32::MAX as usize) as u32)
    })
}

/// Converts text into 4-chars-per-token equivalent length, preserving exact byte lengths
/// for ASCII while avoiding ~2x undercounting on CJK/non-ASCII text.
pub fn estimate_text_equiv_chars(text: &str) -> usize {
    if text.is_ascii() {
        return text.len();
    }
    text.chars()
        .map(|ch| if ch.is_ascii() { 1 } else { 5 })
        .sum()
}

pub fn estimate_msg_chars(msg: &AgentMessage) -> usize {
    match msg {
        AgentMessage::User { content, .. } => content
            .iter()
            .map(|p| match p {
                UserContentPart::Text { text } => estimate_text_equiv_chars(text),
                UserContentPart::Image { .. } => 6400,
            })
            .sum(),
        AgentMessage::Assistant { content, .. } => content
            .iter()
            .map(|p| match p {
                AssistantContentPart::Text { text } => estimate_text_equiv_chars(text),
                AssistantContentPart::Thinking { thinking, .. } => {
                    estimate_text_equiv_chars(thinking)
                }
                AssistantContentPart::ToolCall {
                    name, arguments, ..
                } => {
                    estimate_text_equiv_chars(name)
                        + estimate_text_equiv_chars(&arguments.to_string())
                }
            })
            .sum(),
        AgentMessage::ToolResult { content, .. } => content
            .iter()
            .map(|p| match p {
                crate::llm::ToolResultContentPart::Text { text } => estimate_text_equiv_chars(text),
                crate::llm::ToolResultContentPart::Image { .. } => 6400,
            })
            .sum(),
    }
}

fn truncate_preview(s: &str, max_chars: usize) -> String {
    let single_line = s.replace(['\r', '\n'], " ");
    let trimmed = single_line.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_string()
    } else {
        let mut out: String = trimmed.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

/// Entry id shared by every `SessionLine` writer (runner, commands, CLI).
/// 12 hex chars = 48 bits: the JSONL tree indexes by this id, so 8 chars
/// (32 bits, ~1% collision at 10k entries) was too narrow.
pub(crate) fn short_id() -> String {
    uuid::Uuid::new_v4().to_string()[..12].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::models::ApiProtocol;
    use crate::llm::{TokenUsage, ToolResultContentPart};

    fn user(text: &str) -> AgentMessage {
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: text.to_string(),
            }],
            timestamp: 1,
        }
    }

    fn assistant(parts: Vec<AssistantContentPart>, usage: Option<TokenUsage>) -> AgentMessage {
        AgentMessage::Assistant {
            content: parts,
            api: ApiProtocol::OpenaiCompletions,
            provider: "p".to_string(),
            model: "m".to_string(),
            usage,
            stop_reason: None,
            error_message: None,
            timestamp: 1,
        }
    }

    fn tool_call(id: &str) -> AssistantContentPart {
        AssistantContentPart::ToolCall {
            id: id.to_string(),
            name: "read".to_string(),
            arguments: serde_json::json!({}),
        }
    }

    fn tool_result(id: &str) -> AgentMessage {
        AgentMessage::ToolResult {
            tool_call_id: id.to_string(),
            tool_name: "read".to_string(),
            content: vec![ToolResultContentPart::Text {
                text: "ok".to_string(),
            }],
            is_error: false,
            details: None,
            timestamp: 1,
        }
    }

    #[test]
    fn slim_display_entries_keeps_rendered_data() {
        let user_with_image = DisplayEntry::Message {
            id: "u".into(),
            timestamp: "t".into(),
            label: None,
            message: AgentMessage::User {
                content: vec![
                    UserContentPart::Text {
                        text: "look".into(),
                    },
                    UserContentPart::Image {
                        data: "AAAA".into(),
                        mime_type: "image/png".into(),
                    },
                ],
                timestamp: 1,
            },
            source: None,
        };
        let tool_with_image = DisplayEntry::Message {
            id: "tr".into(),
            timestamp: "t".into(),
            label: None,
            message: AgentMessage::ToolResult {
                tool_call_id: "c".into(),
                tool_name: "read".into(),
                content: vec![
                    ToolResultContentPart::Text {
                        text: "shot".into(),
                    },
                    ToolResultContentPart::Image {
                        data: "BBBB".into(),
                        mime_type: "image/png".into(),
                    },
                ],
                is_error: false,
                details: Some(serde_json::json!({
                    "path": "a.png",
                    "diff": "unified diff",
                    "hunks": [{ "oldStart": 1, "lines": [] }],
                })),
                timestamp: 1,
            },
            source: None,
        };
        let mut mgr = in_memory_mgr();
        let DisplayEntry::Message { message, .. } = &tool_with_image else {
            unreachable!()
        };
        let entry = mgr
            .append_payload(SessionPayload::Message {
                message: message.clone(),
            })
            .unwrap();
        let mut entries = vec![user_with_image, tool_with_image];
        slim_display_entries(&mut entries);

        let DisplayEntry::Message {
            message: AgentMessage::User { content, .. },
            ..
        } = &entries[0]
        else {
            panic!("user entry changed kind");
        };
        assert_eq!(content.len(), 2, "user-attached image must be kept");

        let DisplayEntry::Message {
            message: AgentMessage::ToolResult {
                content, details, ..
            },
            ..
        } = &entries[1]
        else {
            panic!("tool entry changed kind");
        };
        assert_eq!(content.len(), 2);
        assert!(matches!(
            &content[0],
            ToolResultContentPart::Text { text } if text == "shot"
        ));
        assert!(matches!(
            &content[1],
            ToolResultContentPart::Image { data, mime_type } if data.is_empty() && mime_type == "image/png"
        ));
        assert_eq!(mgr.tool_image(&entry.id, 1).unwrap(), "BBBB");
        assert!(mgr.tool_image(&entry.id, 0).is_err());
        assert!(mgr.tool_image(&entry.id, 2).is_err());
        let details = details.as_ref().expect("details kept");
        assert!(details.get("diff").is_none(), "redundant diff dropped");
        assert!(details.get("hunks").is_some(), "hunks kept for DiffView");
        assert!(details.get(LAZY_TOOL_TEXT_PARTS_FIELD).is_none());
    }

    fn tool_result_with_text(
        id: &str,
        text: String,
        details: Option<serde_json::Value>,
    ) -> DisplayEntry {
        DisplayEntry::Message {
            id: id.into(),
            timestamp: "t".into(),
            label: None,
            message: AgentMessage::ToolResult {
                tool_call_id: "call-1".into(),
                tool_name: "bash".into(),
                content: vec![ToolResultContentPart::Text { text }],
                is_error: false,
                details,
                timestamp: 1,
            },
            source: None,
        }
    }

    #[test]
    fn slim_display_entries_lazily_keeps_tail_meta_and_full_text_access() {
        let large_text = format!(
            "HEAD{}{}TAIL-MARK",
            "x".repeat(MAX_DISPLAY_TOOL_TEXT_CHARS),
            "y".repeat(16)
        );
        let total_chars = large_text.chars().count();
        assert!(total_chars > MAX_DISPLAY_TOOL_TEXT_CHARS);
        let mut entries = vec![
            tool_result_with_text(
                "t-large",
                large_text.clone(),
                Some(serde_json::json!({
                    "path": "a.txt",
                    "diff": "unified diff",
                    "hunks": [{ "oldStart": 1, "lines": [] }],
                })),
            ),
            tool_result_with_text(
                "t-small",
                "ok".to_string(),
                Some(serde_json::json!({
                    "path": "b.txt",
                    "diff": "small diff",
                })),
            ),
            tool_result_with_text(
                "t-none-details",
                format!("{}END", "z".repeat(MAX_DISPLAY_TOOL_TEXT_CHARS + 1)),
                None,
            ),
        ];
        let mut mgr = in_memory_mgr();
        let mut saved_ids: Vec<String> = Vec::new();
        for entry in entries.iter() {
            let DisplayEntry::Message { message, .. } = entry else {
                unreachable!()
            };
            saved_ids.push(
                mgr.append_payload(SessionPayload::Message {
                    message: message.clone(),
                })
                .unwrap()
                .id,
            );
        }
        slim_display_entries(&mut entries);

        let DisplayEntry::Message {
            message: AgentMessage::ToolResult {
                content, details, ..
            },
            ..
        } = &entries[0]
        else {
            panic!("large tool entry changed kind");
        };
        assert_eq!(content.len(), 1, "content part pairing is kept");
        let ToolResultContentPart::Text { text } = &content[0] else {
            panic!("large text part changed kind");
        };
        assert_eq!(text.chars().count(), TAIL_DISPLAY_TOOL_TEXT_CHARS);
        assert!(
            text.ends_with("TAIL-MARK"),
            "default display payload prefers the tail"
        );
        let details = details.as_ref().expect("large details kept");
        assert!(details.get("diff").is_none(), "redundant diff dropped");
        assert!(details.get("path").is_some(), "path metadata kept");
        assert!(details.get("hunks").is_some(), "hunks kept for DiffView");
        assert_eq!(
            details[LAZY_TOOL_TEXT_PARTS_FIELD]["0"]["totalChars"].as_i64(),
            Some(total_chars as i64),
            "lazy marker records the original char count by content index"
        );
        assert_eq!(mgr.tool_text(&saved_ids[0], 0).unwrap(), large_text);
        assert!(mgr.tool_text(&saved_ids[0], 1).is_err());

        let DisplayEntry::Message {
            message: AgentMessage::ToolResult {
                content, details, ..
            },
            ..
        } = &entries[1]
        else {
            panic!("small tool entry changed kind");
        };
        assert!(matches!(
            &content[0],
            ToolResultContentPart::Text { text } if text == "ok"
        ));
        let details = details.as_ref().expect("small details kept");
        assert!(details.get("diff").is_none());
        assert!(details.get(LAZY_TOOL_TEXT_PARTS_FIELD).is_none());
        assert_eq!(mgr.tool_text(&saved_ids[1], 0).unwrap(), "ok");

        let DisplayEntry::Message {
            message: AgentMessage::ToolResult {
                content, details, ..
            },
            ..
        } = &entries[2]
        else {
            panic!("details-less tool entry changed kind");
        };
        let ToolResultContentPart::Text { text } = &content[0] else {
            panic!("details-less text part changed kind");
        };
        assert!(text.ends_with("END"));
        let details = details.as_ref().expect("lazy marker details created");
        assert_eq!(
            details[LAZY_TOOL_TEXT_PARTS_FIELD]["0"]["totalChars"].as_i64(),
            Some((MAX_DISPLAY_TOOL_TEXT_CHARS + 4) as i64)
        );
        assert!(mgr.tool_text(&saved_ids[2], 0).unwrap().ends_with("END"));
    }

    #[test]
    fn repair_drops_orphan_tool_result_but_keeps_pairs() {
        let msgs = vec![
            tool_result("orphan"),
            user("hi"),
            assistant(vec![tool_call("x")], None),
            tool_result("x"),
        ];
        let out = repair_unpaired_tool_calls(msgs);
        let ids: Vec<&str> = out
            .iter()
            .filter_map(|m| match m {
                AgentMessage::ToolResult { tool_call_id, .. } => Some(tool_call_id.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(ids, vec!["x"], "orphan dropped, real pair kept");
        assert_eq!(out.len(), 3);
    }

    #[test]
    fn repair_split_pairs_cross_boundary_and_drops_duplicates_and_strays() {
        // 跨压缩边界：ToolCall 在 kept，真实 ToolResult 在 post，必须配对且不生成伪错误。
        let (repaired, post_start) = repair_unpaired_tool_calls_split(
            vec![assistant(vec![tool_call("c1")], None)],
            vec![
                tool_result("c1"),
                tool_result("c1"),
                tool_result("foreign"),
                user("after"),
            ],
        );
        assert_eq!(repaired.len(), 3);
        assert_eq!(post_start, 1);
        assert!(matches!(
            &repaired[1],
            AgentMessage::ToolResult {
                tool_call_id,
                is_error: false,
                ..
            } if tool_call_id == "c1"
        ));
        assert!(matches!(&repaired[2], AgentMessage::User { .. }));

        // 历史中后续错位出现的同 ID ToolResult 也必须丢弃。
        let out = repair_unpaired_tool_calls(vec![
            assistant(vec![tool_call("c2")], None),
            tool_result("c2"),
            user("mid"),
            tool_result("c2"),
        ]);
        let res_count = out
            .iter()
            .filter(|m| matches!(m, AgentMessage::ToolResult { .. }))
            .count();
        assert_eq!(res_count, 1);
    }

    #[test]
    fn repair_synthesizes_missing_tool_result() {
        let msgs = vec![assistant(vec![tool_call("y")], None), user("next")];
        let out = repair_unpaired_tool_calls(msgs);
        assert_eq!(out.len(), 3);
        assert!(matches!(
            &out[1],
            AgentMessage::ToolResult {
                tool_call_id,
                is_error: true,
                content,
                ..
            } if tool_call_id == "y" && matches!(content.as_slice(), [ToolResultContentPart::Text { text }] if text.contains("outcome is unknown"))
        ));
        let mut mgr = in_memory_mgr();
        let call = mgr
            .append_payload(SessionPayload::Message {
                message: assistant(vec![tool_call("y")], None),
            })
            .unwrap();
        assert!(mgr.has_unrecorded_tool_results());
        mgr.append_payload_under(
            call.parent_id,
            SessionPayload::Message {
                message: user("another branch"),
            },
        )
        .unwrap();
        assert!(!mgr.has_unrecorded_tool_results());
        mgr.append_payload_under(
            Some(call.id),
            SessionPayload::Message {
                message: tool_result("y"),
            },
        )
        .unwrap();
        assert!(!mgr.has_unrecorded_tool_results());
    }

    #[test]
    fn legacy_duplicate_id_entry_loads_without_a_warning() {
        // An older build wrote `timeline_failure` with a payload field named `id`, so the
        // line carries two `id` keys. Loading it must repair the line instead of reporting
        // "history or queue may be incomplete".
        let content = concat!(
            "{\"type\":\"session\",\"version\":3,\"id\":\"s1\",",
            "\"timestamp\":\"2026-01-01T00:00:00Z\",\"cwd\":\".\"}
",
            "{\"id\":\"entry-1\",\"parentId\":null,\"timestamp\":\"t\",",
            "\"type\":\"timeline_failure\",\"id\":\"report-1\",\"message\":\"boom\"}
",
        );
        let mgr = SessionManager::from_jsonl(Path::new("test.jsonl"), content).unwrap();
        assert!(mgr.load_warnings.is_empty(), "{:?}", mgr.load_warnings);
        assert_eq!(mgr.entries.len(), 1);
        assert_eq!(mgr.entries[0].id, "entry-1");
        assert_eq!(mgr.active_leaf_id.as_deref(), Some("entry-1"));
    }

    #[test]
    fn desktop_screenshot_stays_local_outside_its_task() {
        let mut mgr = in_memory_mgr();
        let mut message = tool_result("shot");
        if let AgentMessage::ToolResult {
            tool_name, content, ..
        } = &mut message
        {
            *tool_name = "computer_observe".into();
            content.push(ToolResultContentPart::Image {
                data: "fixture-image".into(),
                mime_type: "image/jpeg".into(),
            });
        }
        let saved = mgr
            .append_payload(SessionPayload::Message { message })
            .unwrap();
        let mut history = vec![];
        push_entry_to_llm(&mut history, &saved);
        assert!(
            matches!(&history[0], AgentMessage::ToolResult {content, ..} if matches!(content.as_slice(), [ToolResultContentPart::Text { .. }]))
        );
        assert_eq!(mgr.tool_image(&saved.id, 1).unwrap(), "fixture-image");
    }

    fn in_memory_mgr() -> SessionManager {
        SessionManager::create_in_memory(Path::new("."), "", "", ThinkingLevel::Off, None).unwrap()
    }

    #[test]
    fn last_goal_state_follows_the_newest_goal_entry() {
        let mut mgr = in_memory_mgr();
        assert_eq!(mgr.last_goal_state(), None);

        let goal = GoalState::new("ship the release".to_string(), 64);
        mgr.append_payload(SessionPayload::GoalUpdate {
            goal: Some(goal.clone()),
        })
        .unwrap();
        assert_eq!(mgr.last_goal_state().map(|g| g.goal_id), Some(goal.goal_id));

        let paused = crate::session::goal::pause_goal_on_abort(mgr.last_goal_state().as_ref())
            .expect("active goal should pause");
        mgr.append_payload(SessionPayload::GoalUpdate {
            goal: Some(paused.clone()),
        })
        .unwrap();
        assert_eq!(mgr.last_goal_state().map(|g| g.phase), Some(paused.phase));
        assert_eq!(paused.phase, crate::session::goal::GoalPhase::Paused);

        mgr.append_payload(SessionPayload::GoalUpdate { goal: None })
            .unwrap();
        assert_eq!(mgr.last_goal_state(), None);
    }

    #[test]
    fn todo_list_replays_updates_and_restores_per_branch() {
        use crate::agent::todo::{TodoItem, TodoStatus};

        let mut mgr = in_memory_mgr();
        let settings = PiSettings::default();
        let initial = vec![
            TodoItem {
                id: "inspect".into(),
                content: "Inspect files".into(),
                status: TodoStatus::Completed,
            },
            TodoItem {
                id: "edit".into(),
                content: "Implement todoList".into(),
                status: TodoStatus::InProgress,
            },
        ];
        let first_update = mgr
            .append_payload(SessionPayload::TodoListUpdate {
                todos: initial.clone(),
            })
            .unwrap();
        assert_eq!(mgr.build_context(&settings).todo_list, initial);
        assert_eq!(mgr.to_loaded_state(&settings, 128_000).todo_list, initial);

        let updated = vec![
            TodoItem {
                id: "inspect".into(),
                content: "Inspect files".into(),
                status: TodoStatus::Completed,
            },
            TodoItem {
                id: "edit".into(),
                content: "Implement todoList".into(),
                status: TodoStatus::Completed,
            },
            TodoItem {
                id: "verify".into(),
                content: "Run tests".into(),
                status: TodoStatus::InProgress,
            },
        ];
        mgr.append_payload(SessionPayload::TodoListUpdate {
            todos: updated.clone(),
        })
        .unwrap();
        assert_eq!(mgr.build_context(&settings).todo_list, updated);
        assert_eq!(mgr.to_loaded_state(&settings, 128_000).todo_list, updated);

        let forked = mgr.fork_from(&first_update.id).unwrap();
        assert_eq!(forked.build_context(&settings).todo_list, initial);

        mgr.append_payload(SessionPayload::TodoListUpdate { todos: vec![] })
            .unwrap();
        assert!(mgr.build_context(&settings).todo_list.is_empty());
        assert!(mgr.to_loaded_state(&settings, 128_000).todo_list.is_empty());
        assert_eq!(
            forked.to_loaded_state(&settings, 128_000).todo_list,
            initial
        );
    }

    #[test]
    fn compacted_todo_snapshot_stays_in_the_summary_after_updates() {
        use crate::agent::todo::TodoStatus;

        let mut mgr = in_memory_mgr();
        let settings = PiSettings::default();
        let todos = vec![TodoItem {
            id: "inspect".into(),
            content: "Inspect sample".into(),
            status: TodoStatus::InProgress,
        }];
        let args = serde_json::json!({ "todos": todos });
        let call = AssistantContentPart::ToolCall {
            id: "plan".into(),
            name: todo::TODO_WRITE_TOOL_NAME.into(),
            arguments: args.clone(),
        };
        mgr.append_payload(SessionPayload::Message {
            message: assistant(vec![call], None),
        })
        .unwrap();
        mgr.append_payload(SessionPayload::TodoListUpdate { todos })
            .unwrap();
        let interrupted = mgr.build_llm_context(&settings);
        assert!(interrupted.todo_result_missing);
        assert!(matches!(
            interrupted.llm_messages.last(),
            Some(AgentMessage::ToolResult { is_error: true, .. })
        ));

        let result = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::ToolResult {
                    tool_call_id: "plan".into(),
                    tool_name: todo::TODO_WRITE_TOOL_NAME.into(),
                    content: vec![ToolResultContentPart::Text {
                        text: args.to_string(),
                    }],
                    is_error: false,
                    details: None,
                    timestamp: 1,
                },
            })
            .unwrap();
        // 切在结果上会回退到工具调用，完整清单仍可见，无需再补一份。
        mgr.append_payload(SessionPayload::Compaction {
            summary: "first".into(),
            first_kept_entry_id: result.id,
            tokens_before: 5000,
            details: None,
        })
        .unwrap();
        let paired = mgr.build_llm_context(&settings);
        assert!(paired.compacted_todo_reminder.is_none());
        assert!(!paired.todo_result_missing);

        let kept = mgr
            .append_payload(SessionPayload::Message {
                message: user("continue"),
            })
            .unwrap();
        mgr.append_payload(SessionPayload::Compaction {
            summary: "checkpoint".into(),
            first_kept_entry_id: kept.id,
            tokens_before: 5000,
            details: None,
        })
        .unwrap();

        let summary = |built: &SessionContextBuild| {
            let AgentMessage::User { content, .. } = &built.llm_messages[0] else {
                panic!()
            };
            serde_json::to_string(content).unwrap()
        };
        let mut built = mgr.build_llm_context(&settings);
        assert!(!built.todo_result_missing);
        assert!(!summary(&built).contains("Inspect sample"));
        let before = built.estimated_tokens;
        built.restore_compacted_todos();
        let original = summary(&built);
        assert!(original.contains("Inspect sample"));
        assert!(built.estimated_tokens > before);
        built.restore_compacted_todos();
        assert_eq!(summary(&built), original);

        mgr.append_payload(SessionPayload::Message {
            message: assistant(vec![], usage(500)),
        })
        .unwrap();
        mgr.append_payload(SessionPayload::TodoListUpdate { todos: vec![] })
            .unwrap();
        let mut updated = mgr.build_llm_context(&settings);
        updated.restore_compacted_todos();
        assert!(updated.todo_list.is_empty());
        assert!(updated.todo_result_missing);
        assert_eq!(summary(&updated), original);
        assert_eq!(updated.estimated_tokens, 500);
    }

    #[test]
    fn edit_fork_excludes_target_message_and_keeps_original() {
        let mut mgr = in_memory_mgr();
        let initial = mgr.active_leaf_id.clone();
        let target = mgr
            .append_payload(SessionPayload::Message {
                message: user("original prompt"),
            })
            .unwrap();
        let reply = mgr
            .append_payload(SessionPayload::Message {
                message: assistant(vec![], None),
            })
            .unwrap();
        let forked = mgr.fork_before_user_message(&target.id).unwrap();
        assert_eq!(forked.active_leaf_id, initial);
        assert_ne!(forked.header.id, mgr.header.id);
        assert_eq!(mgr.active_leaf_id.as_deref(), Some(reply.id.as_str()));
        assert!(mgr.fork_before_user_message(&reply.id).is_err());
        assert_eq!(
            mgr.fork_from(&target.id).unwrap().active_leaf_id,
            Some(target.id)
        );
    }

    #[test]
    fn retryable_user_message_requires_an_unanswered_active_prompt() {
        let mut mgr = in_memory_mgr();
        let prompt = mgr
            .append_payload(SessionPayload::Message {
                message: user("retry me"),
            })
            .unwrap();
        assert_eq!(
            mgr.retryable_user_message(&prompt.id).unwrap().id,
            prompt.id,
            "the unanswered prompt stays retryable in place"
        );

        let reply = mgr
            .append_payload(SessionPayload::Message {
                message: assistant(vec![], None),
            })
            .unwrap();
        assert!(
            mgr.retryable_user_message(&prompt.id).is_err(),
            "a prompt that already has a reply must not be retried"
        );
        assert!(
            mgr.retryable_user_message(&reply.id).is_err(),
            "assistant entries are not retryable prompts"
        );

        let other_branch = mgr
            .append_payload_under(
                None,
                SessionPayload::Message {
                    message: user("other branch"),
                },
            )
            .unwrap();
        assert!(
            mgr.retryable_user_message(&prompt.id).is_err(),
            "prompts on an abandoned branch are not retryable"
        );
        assert_eq!(
            mgr.retryable_user_message(&other_branch.id).unwrap().id,
            other_branch.id
        );
        assert!(mgr.retryable_user_message("missing-entry").is_err());
    }

    fn usage(input: u64) -> Option<TokenUsage> {
        Some(TokenUsage {
            input,
            output: 0,
            cache_read: 0,
            cache_write: 0,
            total_tokens: input,
            ..Default::default()
        })
    }

    #[test]
    fn context_usage_skips_invalid_samples_and_counts_only_trailing_content() {
        use crate::llm::StopReason;
        let mut sample = usage(100).unwrap();
        sample.total_tokens = 126;
        let mut messages = vec![user("old"), assistant(vec![], Some(sample))];
        for reason in [StopReason::Error, StopReason::Aborted] {
            let mut failed = assistant(vec![], usage(500_000));
            if let AgentMessage::Assistant { stop_reason, .. } = &mut failed {
                *stop_reason = Some(reason);
            }
            messages.push(failed);
        }
        messages.push(assistant(vec![], usage(0)));
        messages.push(user("abcde"));
        assert_eq!(estimate_messages_tokens(&messages), 128);
        assert_eq!(estimate_messages_tokens_from(&messages, 2), 3);
        let parts = TokenUsage {
            input: 40,
            output: 6,
            cache_read: 3,
            cache_write: 2,
            ..Default::default()
        };
        assert_eq!(
            estimate_messages_tokens(&[assistant(vec![], Some(parts))]),
            51
        );
    }

    #[test]
    fn compaction_keeps_unread_group_before_steers_and_notices() {
        use crate::session::compaction::prepare_compaction_job_for_active_turn;
        let mut mgr = in_memory_mgr();
        let mut append = |message| {
            mgr.append_payload(SessionPayload::Message { message })
                .unwrap()
                .id
        };
        append(user("已结束的任务"));
        append(assistant(
            vec![AssistantContentPart::Text {
                text: "完成".repeat(500),
            }],
            None,
        ));
        let task = append(user("核对订单，并导出"));
        append(assistant(vec![tool_call("old")], None));
        append(tool_result("old"));
        append(user("先不要导出"));
        let group = append(assistant(vec![tool_call("a"), tool_call("b")], None));
        append(tool_result("a"));
        append(tool_result("b"));
        append(user("再查缺项"));
        append(user("<system-reminder>宿主提醒</system-reminder>"));
        for budget in [0, 1, 3] {
            let job = prepare_compaction_job_for_active_turn(&mgr, budget).unwrap();
            assert_eq!(job.plan.first_kept_entry_id, group);
            assert_eq!(job.plan.turn_prefix_entries[0].id, task);
            assert!(job.prefix_transcript.contains("先不要导出"));
            assert!(!job.history_transcript.contains("核对订单"));
        }
    }

    fn audit_skill() -> crate::resources::skills::SkillInfo {
        crate::resources::skills::SkillInfo {
            name: "audit".into(),
            description: "Review".into(),
            location: "/skills/audit/SKILL.md".into(),
            source: "global".into(),
            enabled: true,
            warning: String::new(),
        }
    }

    fn skill_read(id: &str, rule: &str) -> AgentMessage {
        let path = audit_skill().location;
        AgentMessage::ToolResult {
            tool_call_id: id.into(),
            tool_name: "read".into(),
            content: vec![ToolResultContentPart::Text {
                text: format!("<path>{path}</path>\n<type>file</type>\n<content>\n1: {rule}\n\n(End of file - total 1 lines)\n</content>"),
            }],
            is_error: false,
            details: Some(serde_json::json!({
                "path": path, "offset": 1, "totalLines": 1,
                "lines": [{"number": 1, "text": rule}]
            })),
            timestamp: 1,
        }
    }

    #[test]
    fn skill_projection_requires_a_visible_complete_unchanged_read() {
        let mut built = in_memory_mgr().build_llm_context(&PiSettings::default());
        let mut partial = skill_read("partial", "first");
        if let AgentMessage::ToolResult {
            details: Some(d), ..
        } = &mut partial
        {
            d["totalLines"] = 2.into();
        }
        let mut failed = skill_read("failed", "first");
        if let AgentMessage::ToolResult { is_error, .. } = &mut failed {
            *is_error = true;
        }
        let mut masked = skill_read("masked", "first");
        if let AgentMessage::ToolResult { content, .. } = &mut masked {
            *content = vec![ToolResultContentPart::Text {
                text: "[Observation masked: read]".into(),
            }];
        }
        built.llm_messages = vec![
            partial,
            failed,
            masked,
            skill_read("a", "first"),
            skill_read("b", "updated"),
            skill_read("c", "updated"),
        ];
        built.project_skills(&[audit_skill()]);
        let text = |i: usize| match &built.llm_messages[i] {
            AgentMessage::ToolResult { content, .. } => match &content[0] {
                ToolResultContentPart::Text { text } => text.as_str(),
                _ => unreachable!(),
            },
            _ => unreachable!(),
        };
        assert!(text(0).contains("first") && text(1).contains("first"));
        assert!(text(2).contains("masked") && text(3).contains("first"));
        assert!(text(4).contains("updated") && text(5).contains("unchanged"));
        let truncated = skill_read("d", "rule... (line truncated to 2000 chars)");
        assert!(crate::session::skill_context::full_read(&truncated).is_none());
        let long = skill_read("e", &"a".repeat(1800));
        assert!(crate::session::context_compact::maskable_tool_result_chars(&long).is_none());
        assert_eq!(
            built.estimated_tokens,
            estimate_messages_tokens(&built.llm_messages)
        );
    }

    #[test]
    fn skill_recovery_requires_an_unfinished_task_and_currently_enabled_path() {
        let mut mgr = in_memory_mgr();
        let goal = GoalState::new("Audit".into(), 10);
        mgr.append_payload(SessionPayload::GoalUpdate {
            goal: Some(goal.clone()),
        })
        .unwrap();
        let task = mgr
            .append_payload(SessionPayload::Message {
                message: user("Audit this"),
            })
            .unwrap()
            .id;
        for message in [
            assistant(vec![tool_call("audit")], None),
            skill_read("audit", "rule"),
        ] {
            mgr.append_payload(SessionPayload::Message { message })
                .unwrap();
        }
        let project = |mgr: &SessionManager, skill| {
            let mut built = mgr.build_llm_context(&PiSettings::default());
            built.project_skills(std::slice::from_ref(&skill));
            built.project_skills(&[skill]);
            serde_json::to_string(&built.llm_messages[0]).unwrap()
        };
        for id in ["step1", "step2"] {
            let kept = mgr
                .append_payload(SessionPayload::Message {
                    message: assistant(vec![tool_call(id)], None),
                })
                .unwrap()
                .id;
            mgr.append_payload(SessionPayload::Message {
                message: tool_result(id),
            })
            .unwrap();
            mgr.append_payload(SessionPayload::Compaction {
                first_kept_entry_id: kept,
                summary: "Checkpoint".into(),
                tokens_before: 8_000,
                details: Some(CompactionDetails {
                    task_start_id: Some(task.clone()),
                    ..Default::default()
                }),
            })
            .unwrap();
            let checkpoint = project(&mgr, audit_skill());
            assert_eq!(checkpoint.matches("<skills-at-compaction>").count(), 1);
            assert!(checkpoint.contains("/skills/audit/SKILL.md"));
        }
        let mut disabled = audit_skill();
        disabled.enabled = false;
        assert!(!project(&mgr, disabled).contains("<skills-at-compaction>"));
        let mut replaced = audit_skill();
        replaced.location = "/other/audit/SKILL.md".into();
        assert!(!project(&mgr, replaced).contains("<skills-at-compaction>"));
        let mut done = assistant(
            vec![AssistantContentPart::Text {
                text: "Done".into(),
            }],
            None,
        );
        if let AgentMessage::Assistant { stop_reason, .. } = &mut done {
            *stop_reason = Some(crate::llm::StopReason::Stop);
        }
        mgr.append_payload(SessionPayload::Message {
            message: done.clone(),
        })
        .unwrap();
        assert!(!project(&mgr, audit_skill()).contains("<skills-at-compaction>"));
        mgr.append_payload(SessionPayload::Message {
            message: user(&format!(
                "<goal_continue goalId=\"{}\">Continue</goal_continue>",
                goal.goal_id
            )),
        })
        .unwrap();
        assert!(project(&mgr, audit_skill()).contains("<skills-at-compaction>"));
        for message in [done, user("Next task")] {
            mgr.append_payload(SessionPayload::Message { message })
                .unwrap();
        }
        assert!(!project(&mgr, audit_skill()).contains("<skills-at-compaction>"));
    }

    #[test]
    fn compaction_restores_only_missing_inflight_instructions() {
        let mut mgr = in_memory_mgr();
        let settings = PiSettings::default();
        let append = |mgr: &mut SessionManager, message| {
            mgr.append_payload(SessionPayload::Message { message })
                .unwrap()
                .id
        };
        append(&mut mgr, user("已结束的旧任务"));
        append(
            &mut mgr,
            assistant(
                vec![AssistantContentPart::Text {
                    text: "完成".into(),
                }],
                None,
            ),
        );
        append(
            &mut mgr,
            AgentMessage::User {
                content: vec![
                    UserContentPart::Text {
                        text: "核对订单\n\n<attached_files>\n附件正文\n</attached_files>".into(),
                    },
                    UserContentPart::Image {
                        data: "image-data".into(),
                        mime_type: "image/png".into(),
                    },
                ],
                timestamp: 1,
            },
        );
        append(&mut mgr, assistant(vec![tool_call("old")], None));
        append(&mut mgr, tool_result("old"));
        append(&mut mgr, user("改成只读"));
        for notice in [
            "<goal_continue round=\"2\">自动续跑</goal_continue>",
            "<background_job_completed job_id=\"a\">后台日志</background_job_completed>",
            "<system-reminder>系统提醒</system-reminder>",
        ] {
            append(&mut mgr, user(notice));
        }
        mgr.append_payload(SessionPayload::SubagentMessage {
            message: user("子代理回执"),
            source: crate::session::schema::MessageSource::SubagentSettled {
                sender_session_id: "worker".into(),
                sender_name: "worker".into(),
                stop_reason: "completed".into(),
                summary: "done".into(),
            },
        })
        .unwrap();
        let recent = append(&mut mgr, assistant(vec![tool_call("recent")], None));
        append(&mut mgr, tool_result("recent"));
        append(&mut mgr, user("只列出缺项"));
        mgr.append_payload(SessionPayload::Compaction {
            summary: "进度".into(),
            first_kept_entry_id: recent,
            tokens_before: 2000,
            details: None,
        })
        .unwrap();
        append(&mut mgr, user("先停下"));
        let built = mgr.build_llm_context(&settings);
        assert_eq!(built.post_compaction_msg_start, 4);
        let messages = serde_json::to_string(&built.llm_messages).unwrap();
        for text in ["核对订单", "改成只读", "只列出缺项", "先停下"] {
            assert_eq!(messages.matches(text).count(), 1, "{text}");
        }
        for text in [
            "已结束的旧任务",
            "附件正文",
            "image-data",
            "自动续跑",
            "后台日志",
            "系统提醒",
            "子代理回执",
        ] {
            assert!(!messages.contains(text), "{text}");
        }
        assert!(messages.find("核对订单").unwrap() < messages.find("改成只读").unwrap());
        assert!(matches!(
            built.llm_messages[1],
            AgentMessage::Assistant { .. }
        ));
        assert!(matches!(
            built.llm_messages[2],
            AgentMessage::ToolResult { .. }
        ));
        assert_eq!(
            built.estimated_tokens,
            estimate_messages_tokens(&built.llm_messages)
        );
        let display = mgr.build_context(&settings).display_entries;
        assert!(!serde_json::to_string(&display)
            .unwrap()
            .contains("<task-at-compaction>"));

        append(
            &mut mgr,
            assistant(
                vec![AssistantContentPart::Text {
                    text: "已完成".into(),
                }],
                None,
            ),
        );
        let completed =
            serde_json::to_string(&mgr.build_llm_context(&settings).llm_messages).unwrap();
        assert!(!completed.contains("核对订单"));
        assert!(!completed.contains("<task-at-compaction>"));

        // 上一轮正常结束后再压缩，不能从更早的摘要边界捞回已结束的任务。
        append(
            &mut mgr,
            assistant(
                vec![AssistantContentPart::Text {
                    text: "已停止".into(),
                }],
                None,
            ),
        );
        append(&mut mgr, user("新任务：检查库存"));
        let next = append(&mut mgr, assistant(vec![tool_call("inventory")], None));
        append(&mut mgr, tool_result("inventory"));
        mgr.append_payload(SessionPayload::Compaction {
            summary: "新进度".into(),
            first_kept_entry_id: next,
            tokens_before: 2000,
            details: None,
        })
        .unwrap();
        let next = serde_json::to_string(&mgr.build_llm_context(&settings).llm_messages).unwrap();
        assert!(next.contains("新任务：检查库存"));
        assert!(
            !next.contains("核对订单") && !next.contains("改成只读") && !next.contains("先停下")
        );
    }

    #[test]
    fn compaction_in_child_restores_only_its_parents_instructions() {
        use crate::session::schema::MessageSource;

        let mut mgr = in_memory_mgr();
        mgr.header.origin = Some("subagent".into());
        mgr.header.parent_session = Some("parent".into());
        for (sender, text) in [("parent", "核对授权范围"), ("peer", "其他代理的消息")]
        {
            mgr.append_payload(SessionPayload::SubagentMessage {
                message: user(text),
                source: MessageSource::AgentMessage {
                    sender_session_id: sender.into(),
                    sender_name: sender.into(),
                },
            })
            .unwrap();
        }
        let kept = mgr
            .append_payload(SessionPayload::Message {
                message: assistant(vec![tool_call("verify")], None),
            })
            .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: tool_result("verify"),
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Compaction {
            summary: "进度".into(),
            first_kept_entry_id: kept.id,
            tokens_before: 2000,
            details: None,
        })
        .unwrap();
        let built = mgr.build_llm_context(&PiSettings::default());
        let checkpoint = serde_json::to_string(&built.llm_messages[0]).unwrap();
        assert!(checkpoint.contains("parent agent") && checkpoint.contains("核对授权范围"));
        assert!(!checkpoint.contains("其他代理的消息"));
    }

    #[test]
    fn compaction_bounds_task_without_losing_the_latest_correction() {
        let mut mgr = in_memory_mgr();
        for text in [
            format!("检查清单{}不得写入", "甲".repeat(4000)),
            format!("只看第二项{}等我确认", "乙".repeat(4000)),
        ] {
            mgr.append_payload(SessionPayload::Message {
                message: user(&text),
            })
            .unwrap();
        }
        let kept = mgr
            .append_payload(SessionPayload::Message {
                message: assistant(vec![tool_call("check")], None),
            })
            .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: tool_result("check"),
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Compaction {
            summary: "短摘要".into(),
            first_kept_entry_id: kept.id,
            tokens_before: 9000,
            details: None,
        })
        .unwrap();
        let built = mgr.build_llm_context(&PiSettings::default());
        let checkpoint = serde_json::to_string(&built.llm_messages[0]).unwrap();
        for text in ["检查清单", "不得写入", "只看第二项", "等我确认"] {
            assert!(checkpoint.contains(text), "未保留：{text}");
        }
        assert!(checkpoint.chars().count() < 2600);
    }

    #[test]
    fn compaction_boundary_on_tool_result_keeps_the_pair() {
        let mut mgr = in_memory_mgr();
        mgr.append_payload(SessionPayload::Message {
            message: user("go"),
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: assistant(vec![tool_call("x")], None),
        })
        .unwrap();
        let result = mgr
            .append_payload(SessionPayload::Message {
                message: tool_result("x"),
            })
            .unwrap();
        // An older/foreign boundary can point at the result instead of its call.
        mgr.append_payload(SessionPayload::Compaction {
            summary: "summary".to_string(),
            first_kept_entry_id: result.id.clone(),
            tokens_before: 10,
            details: None,
        })
        .unwrap();

        let built = mgr.build_context(&PiSettings::default());
        let call_idx = built.llm_messages.iter().position(|m| {
            matches!(m, AgentMessage::Assistant { content, .. }
                if content.iter().any(|p| matches!(p, AssistantContentPart::ToolCall { id, .. } if id == "x")))
        });
        let result_idx = built.llm_messages.iter().position(
            |m| matches!(m, AgentMessage::ToolResult { tool_call_id, .. } if tool_call_id == "x"),
        );

        let call_idx = call_idx.expect("the call must be kept with its result");
        let result_idx = result_idx.expect("the unpaired result must not be dropped");
        assert!(call_idx < result_idx, "call must precede its result");
    }

    #[test]
    fn post_compaction_boundary_excludes_pre_compaction_usage() {
        let mut mgr = in_memory_mgr();
        let pre = mgr
            .append_payload(SessionPayload::Message {
                message: assistant(vec![], usage(5000)),
            })
            .unwrap();
        mgr.append_payload(SessionPayload::Compaction {
            summary: "s".to_string(),
            first_kept_entry_id: pre.id.clone(),
            tokens_before: 5000,
            details: None,
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: user("after"),
        })
        .unwrap();

        let built = mgr.build_context(&PiSettings::default());
        // kept segment = [pre assistant]; boundary sits after summary + kept history
        assert_eq!(built.post_compaction_msg_start, 2);
        assert!(built.llm_messages[built.post_compaction_msg_start..]
            .iter()
            .all(|m| !matches!(m, AgentMessage::Assistant { usage: Some(_), .. })));

        let state = mgr.to_loaded_state(&PiSettings::default(), 128_000);
        assert_eq!(
            state.context_stats.uncached_input_tokens, 0,
            "pre-compaction usage must not leak into totals"
        );
        // Without post-boundary usage, the estimate falls back to chars/4 + system tokens
        assert!(state.context_stats.estimated_tokens > state.context_stats.system_tokens);
    }

    #[test]
    fn compacted_context_counts_tool_results_and_accepts_fresh_usage() {
        let mut mgr = in_memory_mgr();
        let settings = PiSettings::default();
        let kept = mgr
            .append_payload(SessionPayload::Message {
                message: user("recent"),
            })
            .unwrap();
        let original_key = mgr.build_llm_context(&settings).prompt_cache_key;
        mgr.append_payload(SessionPayload::Compaction {
            summary: "summary".into(),
            first_kept_entry_id: kept.id,
            tokens_before: 273_592,
            details: None,
        })
        .unwrap();
        let compacted = mgr.build_llm_context(&settings);
        assert_ne!(original_key, compacted.prompt_cache_key);
        let input = compacted.context_tokens(8_200);
        mgr.append_payload(SessionPayload::Message {
            message: assistant(
                vec![tool_call("x")],
                Some(TokenUsage {
                    input: 882,
                    cache_read: 272_952,
                    output: 42,
                    total_tokens: 273_876,
                    ..Default::default()
                }),
            ),
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: tool_result("x"),
        })
        .unwrap();
        let built = mgr.build_llm_context(&settings);
        assert_eq!(built.prompt_cache_key, compacted.prompt_cache_key);
        assert_eq!(built.context_tokens(8_200), input + 42 + 1);
        mgr.append_payload(SessionPayload::Message {
            message: assistant(
                vec![],
                Some(TokenUsage {
                    input: 500,
                    cache_read: 8_000,
                    output: 70,
                    total_tokens: 8_570,
                    ..Default::default()
                }),
            ),
        })
        .unwrap();
        assert_eq!(
            mgr.build_llm_context(&settings).context_tokens(8_200),
            8_570
        );
    }

    #[test]
    fn context_parts_match_total_with_zero_or_small_reported_usage() {
        let mut mgr = in_memory_mgr();
        mgr.append_payload(SessionPayload::Message {
            message: user("a longer user message after opening the session"),
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: assistant(vec![], usage(0)),
        })
        .unwrap();
        let settings = PiSettings::default();
        let stats = mgr.to_loaded_state(&settings, 32_000).context_stats;
        assert!(stats.system_tokens > 0);
        assert!(stats.messages_tokens > 0);
        assert_eq!(
            stats.estimated_tokens,
            stats.system_tokens + stats.messages_tokens
        );

        mgr.append_payload(SessionPayload::Message {
            message: assistant(vec![], usage(3)),
        })
        .unwrap();
        let stats = mgr.to_loaded_state(&settings, 32_000).context_stats;
        assert_eq!(stats.estimated_tokens, 3);
        assert_eq!(
            stats.system_tokens,
            stats.system_prompt_tokens + stats.tools_tokens
        );
        assert_eq!(
            stats.estimated_tokens,
            stats.system_tokens + stats.messages_tokens
        );
        assert_eq!(stats.usage_ratio, 3.0 / 32_000.0);
    }

    #[test]
    fn open_regenerates_duplicate_ids_and_skips_unknown_for_leaf() {
        let dir = std::env::temp_dir().join(format!("pragent_dup_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        let header = SessionHeader {
            worktree: None,
            record_type: "session".to_string(),
            version: 3,
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            cwd: dir.to_string_lossy().to_string(),
            parent_session: None,
            origin: None,
            delegation_depth: None,
        };
        let line = |id: &str, body: &str| {
            format!(
                r#"{{"id":"{id}","parentId":null,"timestamp":"2026-01-01T00:00:01Z","type":"message","message":{{"role":"user","content":[{{"type":"text","text":"{body}"}}],"timestamp":1}}}}"#
            )
        };
        let unknown = r#"{"id":"u9","parentId":null,"timestamp":"2026-01-01T00:00:02Z","type":"future_kind"}"#;
        std::fs::write(
            &path,
            format!(
                "{}\n{}\n{}\n{}\n",
                serde_json::to_string(&header).unwrap(),
                line("dup", "first"),
                line("dup", "second"),
                unknown
            ),
        )
        .unwrap();

        let mgr = SessionManager::open(&path).unwrap();
        // Line 1 is the header (parsed separately); lines 2-4 are entries.
        assert_eq!(mgr.entries.len(), 3);
        assert_eq!(mgr.index_by_id.len(), 3, "duplicate id must not shadow");
        assert_eq!(mgr.load_warnings.len(), 1);
        assert!(mgr.load_warnings[0].contains("Duplicate entry id dup"));
        assert_ne!(
            mgr.entries[0].id, mgr.entries[1].id,
            "duplicate must be regenerated"
        );
        assert_eq!(
            mgr.active_leaf_id.as_deref(),
            Some(mgr.entries[1].id.as_str()),
            "leaf is the last non-Unknown entry (the regenerated duplicate), not u9"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_model_is_anchored_before_desktop_assistant_messages() {
        let dir = std::env::temp_dir().join(format!("pragent_anchor_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut mgr = SessionManager::create_with_options(
            &dir,
            Some(&dir),
            true,
            "",
            "",
            ThinkingLevel::Off,
            None,
        )
        .unwrap();
        let assistant = |provider: &str, model: &str| AgentMessage::Assistant {
            content: vec![],
            api: ApiProtocol::OpenaiCompletions,
            provider: provider.to_string(),
            model: model.to_string(),
            usage: None,
            stop_reason: None,
            error_message: None,
            timestamp: 2,
        };
        mgr.append_payload(SessionPayload::Message {
            message: user("legacy chat"),
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: assistant("chat-prov", "chat-model"),
        })
        .unwrap();
        let before = mgr.build_context(&PiSettings::default());
        assert_eq!(
            (
                before.active_provider.as_str(),
                before.active_model_id.as_str()
            ),
            ("chat-prov", "chat-model")
        );
        mgr.anchor_legacy_model(&before.active_provider, &before.active_model_id)
            .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: assistant("desk-prov", "desk-model"),
        })
        .unwrap();
        let after = mgr.build_context(&PiSettings::default());
        assert_eq!(
            (
                after.active_provider.as_str(),
                after.active_model_id.as_str()
            ),
            ("chat-prov", "chat-model")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mid_run_model_change_is_not_reverted_by_inflight_assistant_message() {
        let dir = std::env::temp_dir().join(format!("pragent_model_sw_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut mgr = SessionManager::create_with_options(
            &dir,
            Some(&dir),
            true,
            "prov-a",
            "model-old",
            ThinkingLevel::Medium,
            None,
        )
        .unwrap();
        let path = mgr.file_path.clone();

        mgr.append_payload(SessionPayload::Message {
            message: user("start task"),
        })
        .unwrap();
        // User switches model mid-run while an old-model turn is still finishing.
        mgr.append_payload(SessionPayload::ModelChange {
            provider: "prov-b".to_string(),
            model_id: "model-new".to_string(),
            thinking_level: None,
        })
        .unwrap();
        // In-flight assistant message generated by the previous model finishes later.
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::Assistant {
                content: vec![],
                api: ApiProtocol::OpenaiCompletions,
                provider: "prov-a".to_string(),
                model: "model-old".to_string(),
                usage: None,
                stop_reason: None,
                error_message: None,
                timestamp: 2,
            },
        })
        .unwrap();

        let built = mgr.build_context(&PiSettings::default());
        assert_eq!(built.active_provider, "prov-b");
        assert_eq!(built.active_model_id, "model-new");

        // Reopen from disk (simulating app restart): new model must persist.
        let reopened = SessionManager::open(&path).unwrap();
        let reopened_built = reopened.build_context(&PiSettings::default());
        assert_eq!(reopened_built.active_provider, "prov-b");
        assert_eq!(reopened_built.active_model_id, "model-new");

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn persistent_mgr(dir: &Path) -> SessionManager {
        SessionManager::create_with_options(dir, Some(dir), true, "", "", ThinkingLevel::Off, None)
            .unwrap()
    }

    #[test]
    fn rollback_only_covers_bytes_this_append_wrote() {
        assert!(can_rollback_append(100, 100, 150));
        assert!(can_rollback_append(130, 100, 150));
        assert!(
            !can_rollback_append(151, 100, 150),
            "a concurrent append past this transaction must survive"
        );
        assert!(
            !can_rollback_append(99, 100, 150),
            "the file shrank below this transaction's baseline"
        );
    }

    #[test]
    fn permission_mode_defaults_full_and_survives_reload_and_fork() {
        let dir = std::env::temp_dir().join(format!("pragent_permission_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut mgr = persistent_mgr(&dir);
        assert_eq!(mgr.permission_mode(), PermissionMode::Full);
        let anchor = mgr.active_path_entries().last().unwrap().id.clone();
        mgr.append_payload(SessionPayload::PermissionModeChange {
            permission_mode: PermissionMode::ReadOnly,
        })
        .unwrap();
        assert_eq!(
            SessionManager::open(&mgr.file_path)
                .unwrap()
                .permission_mode(),
            PermissionMode::ReadOnly
        );
        let forked = mgr.fork_from(&anchor).unwrap();
        assert_eq!(forked.permission_mode(), PermissionMode::ReadOnly);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stale_writer_is_rejected_until_it_reloads() {
        let dir = std::env::temp_dir().join(format!("pragent_conc_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut desktop = persistent_mgr(&dir);
        let mut cli = SessionManager::open(&desktop.file_path).unwrap();

        let a = desktop
            .append_payload(SessionPayload::Message {
                message: user("from desktop"),
            })
            .unwrap();
        let stale = cli
            .append_payload(SessionPayload::Message {
                message: user("from cli"),
            })
            .expect_err("a stale writer must not rebase onto the desktop tail");
        assert!(
            stale.to_string().contains("modified by another process"),
            "unexpected error: {stale}"
        );

        cli.refresh_from_disk().unwrap();
        let b = cli
            .append_payload(SessionPayload::Message {
                message: user("from cli"),
            })
            .unwrap();
        assert_eq!(
            b.parent_id.as_deref(),
            Some(a.id.as_str()),
            "after an explicit refresh the CLI continues the desktop leaf"
        );

        assert!(
            desktop
                .append_payload(SessionPayload::Message {
                    message: user("desktop again"),
                })
                .is_err(),
            "the desktop must also notice the CLI append"
        );
        desktop.refresh_from_disk().unwrap();
        let c = desktop
            .append_payload(SessionPayload::Message {
                message: user("desktop again"),
            })
            .unwrap();
        assert_eq!(c.parent_id.as_deref(), Some(b.id.as_str()));

        let reopened = SessionManager::open(&desktop.file_path).unwrap();
        let active: Vec<&str> = reopened
            .active_path_entries()
            .iter()
            .map(|entry| entry.id.as_str())
            .collect();
        assert_eq!(active.last().copied(), Some(c.id.as_str()));
        assert!(active.contains(&a.id.as_str()));
        assert!(active.contains(&b.id.as_str()));
        assert_eq!(
            reopened.entries.len(),
            4,
            "thinking entry + three messages, all on one branch"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stale_manager_rejects_an_external_tail_until_refreshed() {
        let dir = std::env::temp_dir().join(format!("pragent_ext_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut mgr = persistent_mgr(&dir);
        let anchor = mgr.active_leaf_id.clone();
        let external = SessionLine {
            id: "external-1".to_string(),
            parent_id: anchor,
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            payload: SessionPayload::Message {
                message: user("written by another process"),
            },
            raw_payload: None,
        };
        {
            use std::io::Write as _;
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&mgr.file_path)
                .unwrap();
            writeln!(file, "{}", serde_json::to_string(&external).unwrap()).unwrap();
        }

        assert!(
            mgr.append_payload(SessionPayload::Message {
                message: user("after the external entry"),
            })
            .is_err(),
            "the external append must not be silently rebased"
        );
        mgr.refresh_from_disk().unwrap();
        let appended = mgr
            .append_payload(SessionPayload::Message {
                message: user("after the external entry"),
            })
            .unwrap();
        assert_eq!(appended.parent_id.as_deref(), Some("external-1"));
        assert!(mgr.entries.iter().any(|entry| entry.id == "external-1"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn truncated_log_is_rejected_until_refreshed() {
        let dir = std::env::temp_dir().join(format!("pragent_trunc_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut mgr = persistent_mgr(&dir);
        let kept = mgr
            .append_payload(SessionPayload::Message {
                message: user("kept"),
            })
            .unwrap();
        let rolled_back = mgr
            .append_payload(SessionPayload::Message {
                message: user("rolled back"),
            })
            .unwrap();

        // Simulate another process rolling its failed append back after ours.
        let content = std::fs::read_to_string(&mgr.file_path).unwrap();
        let lines: Vec<&str> = content.lines().collect();
        let keep_until = lines
            .iter()
            .position(|line| line.contains(&kept.id))
            .expect("kept entry line");
        std::fs::write(&mgr.file_path, lines[..=keep_until].join("\n") + "\n").unwrap();

        assert!(
            mgr.append_payload(SessionPayload::Message {
                message: user("after rollback"),
            })
            .is_err(),
            "a stale in-memory tail must not be appended to"
        );
        mgr.refresh_from_disk().unwrap();
        let next = mgr
            .append_payload(SessionPayload::Message {
                message: user("after rollback"),
            })
            .unwrap();
        assert_eq!(
            next.parent_id.as_deref(),
            Some(kept.id.as_str()),
            "after refresh the new entry follows the truncated log"
        );
        let reopened = SessionManager::open(&mgr.file_path).unwrap();
        assert_eq!(reopened.active_leaf_id.as_deref(), Some(next.id.as_str()));
        assert!(
            !reopened
                .entries
                .iter()
                .any(|entry| entry.id == rolled_back.id),
            "truncated entries must not reappear"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn durable_append_is_idempotent_after_an_explicit_refresh() {
        let dir = std::env::temp_dir().join(format!("pragent_idem_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut desktop = persistent_mgr(&dir);
        let mut cli = SessionManager::open(&desktop.file_path).unwrap();
        let id = "queued-input-1".to_string();

        let first = desktop
            .append_durable_payload(
                id.clone(),
                SessionPayload::Message {
                    message: user("once"),
                },
            )
            .unwrap();
        assert!(
            cli.append_durable_payload(
                id.clone(),
                SessionPayload::Message {
                    message: user("duplicate"),
                },
            )
            .is_err(),
            "the CLI must reload before adopting a durable entry"
        );
        cli.refresh_from_disk().unwrap();
        let second = cli
            .append_durable_payload(
                id.clone(),
                SessionPayload::Message {
                    message: user("duplicate"),
                },
            )
            .unwrap();

        assert_eq!(
            second.id, first.id,
            "the existing durable entry is returned"
        );
        let reopened = SessionManager::open(&desktop.file_path).unwrap();
        assert_eq!(
            reopened
                .entries
                .iter()
                .filter(|entry| entry.id == id)
                .count(),
            1,
            "the logical entry must exist exactly once"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn run_lease_is_exclusive_and_does_not_touch_appends() {
        let dir = std::env::temp_dir().join(format!("pragent_lease_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mgr = persistent_mgr(&dir);
        let lease = mgr
            .try_acquire_run_lease()
            .unwrap()
            .expect("the first lease is granted");

        assert!(
            mgr.try_acquire_run_lease()
                .unwrap_err()
                .to_string()
                .contains("already running"),
            "the same process must not take a second lease"
        );
        let other = SessionManager::open(&mgr.file_path).unwrap();
        assert!(
            other.try_acquire_run_lease().is_err(),
            "another manager must see the held lease"
        );

        drop(lease);
        assert!(
            other.try_acquire_run_lease().unwrap().is_some(),
            "releasing the lease lets the next run start"
        );

        let memory =
            SessionManager::create_in_memory(Path::new("."), "", "", ThinkingLevel::Off, None)
                .unwrap();
        assert!(
            memory.try_acquire_run_lease().unwrap().is_none(),
            "in-memory sessions have no lease"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reset_to_fresh_clears_history_and_tokens_while_preserving_identity() {
        let dir = std::env::temp_dir().join(format!("pragent_reset_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut mgr = persistent_mgr(&dir);
        let original_id = mgr.header.id.clone();
        let original_cwd = mgr.header.cwd.clone();
        mgr.append_payload(SessionPayload::SessionInfo {
            name: Some("old title".to_string()),
        })
        .unwrap();
        mgr.append_payload(SessionPayload::PlanModeChange { plan_mode: true })
            .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: user("hello before clear"),
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::Assistant {
                content: vec![AssistantContentPart::Text {
                    text: "reply".to_string(),
                }],
                api: crate::config::models::ApiProtocol::default(),
                provider: "mock".to_string(),
                model: "mock-model".to_string(),
                usage: Some(crate::llm::TokenUsage {
                    input: 1200,
                    output: 340,
                    cache_read: 500,
                    cache_write: 100,
                    total_tokens: 2140,
                    duration_ms: None,
                    ttft_ms: None,
                }),
                stop_reason: Some(crate::llm::StopReason::Stop),
                error_message: None,
                timestamp: 1,
            },
        })
        .unwrap();

        mgr.reset_to_fresh("mock", "mock-model", ThinkingLevel::High)
            .unwrap();

        assert_eq!(mgr.header.id, original_id);
        assert_eq!(mgr.header.cwd, original_cwd);
        assert!(mgr.session_name().is_none());
        assert!(!mgr.plan_mode_active());
        assert_eq!(mgr.entries.len(), 2);

        let reopened = SessionManager::open(&mgr.file_path).unwrap();
        let state = reopened.to_loaded_state(&PiSettings::default(), 128_000);
        assert_eq!(state.session_id, original_id);
        assert!(state.name.is_none());
        assert!(!state.plan_mode);
        assert!(state.goal_state.is_none());
        assert!(state.linear_entries.is_empty());
        assert_eq!(state.active_provider, "mock");
        assert_eq!(state.active_model_id, "mock-model");
        assert_eq!(state.thinking_level, ThinkingLevel::High);
        assert_eq!(state.context_stats.uncached_input_tokens, 0);
        assert_eq!(state.context_stats.cache_read_tokens, 0);
        assert_eq!(state.context_stats.cache_write_tokens, 0);
        assert_eq!(state.context_stats.output_tokens, 0);
        assert_eq!(state.context_stats.messages_tokens, 0);
        assert_eq!(state.context_stats.compaction_count, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn observation_mask_persists_watermark_ignores_stale_usage_and_resets_on_compaction() {
        use crate::llm::{StopReason, TokenUsage, ToolResultContentPart};

        let dir = std::env::temp_dir().join(format!("pragent-obs-mask-{}", uuid::Uuid::new_v4()));
        let mut mgr = SessionManager::create_with_options(
            &dir,
            Some(&dir),
            true,
            "mock",
            "mock-model",
            ThinkingLevel::Off,
            None,
        )
        .unwrap();
        let settings = PiSettings::default();
        let large_a = "A".repeat(12_000);
        let large_b = "B".repeat(12_000);

        let u1 = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "step 1".into(),
                    }],
                    timestamp: 1,
                },
            })
            .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: assistant(vec![tool_call("c1")], None),
        })
        .unwrap();
        let tr1 = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::ToolResult {
                    tool_call_id: "c1".into(),
                    tool_name: "read".into(),
                    content: vec![ToolResultContentPart::Text {
                        text: large_a.clone(),
                    }],
                    is_error: false,
                    details: None,
                    timestamp: 2,
                },
            })
            .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: assistant(
                vec![tool_call("c2")],
                Some(TokenUsage {
                    input: 80_000,
                    output: 500,
                    cache_read: 0,
                    cache_write: 0,
                    total_tokens: 80_500,
                    duration_ms: None,
                    ttft_ms: None,
                }),
            ),
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::ToolResult {
                tool_call_id: "c2".into(),
                tool_name: "read".into(),
                content: vec![ToolResultContentPart::Text { text: large_b }],
                is_error: false,
                details: None,
                timestamp: 3,
            },
        })
        .unwrap();

        let unmasked = mgr.build_llm_context(&settings);
        let unmasked_tokens = unmasked.estimated_tokens;
        assert!(unmasked_tokens > 80_000);

        // With keep_recent=1000, tr1 falls behind the cutoff while tr2 remains unmasked.
        let plan = mgr
            .plan_observation_mask(1_000, false)
            .expect("expected mask plan for tr1");
        assert_eq!(plan.through_entry_id, tr1.id);
        assert_eq!(plan.masked_results, 1);
        assert!(
            plan.saved_chars >= crate::session::context_compact::OBSERVATION_MASK_MIN_SAVED_CHARS
        );

        mgr.append_payload(SessionPayload::ObservationMask {
            through_entry_id: plan.through_entry_id,
            masked_results: plan.masked_results,
            saved_chars: plan.saved_chars,
            tokens_before: unmasked_tokens,
        })
        .unwrap();
        // Watermark is monotonic: planning again with the same history is a no-op.
        assert!(mgr.plan_observation_mask(1_000, false).is_none());

        let reopened = SessionManager::open(&mgr.file_path).unwrap();
        let masked_build = reopened.build_context(&settings);
        assert_eq!(masked_build.observation_mask_stats.masked_results, 1);
        assert_eq!(
            masked_build.context_tokens(7_200),
            masked_build.estimated_tokens + 7_200
        );
        let masked_stats = reopened.context_stats_from_build(&settings, 128_000, &masked_build);
        assert_eq!(masked_stats.masked_results, 1);
        assert!(masked_stats.masked_saved_chars > 0);
        assert!(
            masked_build.estimated_tokens < 10_000,
            "stale pre-mask usage must be ignored (got {})",
            masked_build.estimated_tokens
        );
        assert!(masked_build
            .llm_messages
            .iter()
            .any(crate::session::context_compact::is_masked_observation_message));
        // UI display entries keep original full text untouched.
        assert!(masked_build.display_entries.iter().any(|entry| matches!(
            entry,
            DisplayEntry::Message {
                message: AgentMessage::ToolResult { tool_call_id, content, .. },
                ..
            } if tool_call_id == "c1"
                && matches!(&content[0], ToolResultContentPart::Text { text } if text == &large_a)
        )));

        // Fresh assistant usage after the mask is respected again.
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::Assistant {
                content: vec![AssistantContentPart::Text { text: "ok".into() }],
                api: crate::config::models::ApiProtocol::default(),
                provider: "mock".into(),
                model: "mock-model".into(),
                usage: Some(TokenUsage {
                    input: 4_200,
                    output: 100,
                    cache_read: 0,
                    cache_write: 0,
                    total_tokens: 4_300,
                    duration_ms: None,
                    ttft_ms: None,
                }),
                stop_reason: Some(StopReason::Stop),
                error_message: None,
                timestamp: 4,
            },
        })
        .unwrap();
        let post_mask = mgr.build_llm_context(&settings);
        assert_eq!(post_mask.estimated_tokens, 4_300);
        assert_eq!(post_mask.context_tokens(7_200), 4_300);

        // A later compaction resets the mask watermark so kept messages stay intact.
        mgr.append_payload(SessionPayload::Compaction {
            summary: "summary".into(),
            first_kept_entry_id: u1.id,
            tokens_before: 4_300,
            details: None,
        })
        .unwrap();
        let after_compact = mgr.build_llm_context(&settings);
        assert!(
            !after_compact
                .llm_messages
                .iter()
                .any(crate::session::context_compact::is_masked_observation_message),
            "subsequent compaction must reset earlier observation mask watermark"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
