//! 从 ZCode / DeepSeek Harness / Claude Code / Codex CLI 以及通用 JSONL 的本地会话存储导入会话。
//!
//! 各来源的结构完全不同：
//! - ZCode 使用 `~/.zcode/cli/db/db.sqlite` 中的 `session/message/part` 表；
//! - DeepSeek Harness 使用 `~/.dsh/sessions/<encoded-cwd>/<session>/session.v4.jsonl.zstd`，
//!   文件由一串独立 zstd 帧组成，每帧解压后是一段 JSONL；
//! - Claude Code 使用 `~/.claude/projects/<encoded-cwd>/<session>.jsonl`（可用 `CLAUDE_CONFIG_DIR`
//!   或 `PRAGENT_CLAUDE_DIR` 覆盖配置目录）；
//! - Codex CLI 使用 `~/.codex/sessions/**/*.jsonl`（可用 `CODEX_HOME` 或 `PRAGENT_CODEX_DIR` 覆盖）；
//! - 通用 JSONL 读取 `~/.pragent/import/**/*.jsonl`（可用 `PRAGENT_GENERIC_IMPORT_DIR` 指定目录），
//!   接受 PRAgent 原生会话 JSONL 与简单的 `role/content` JSONL。
//!
//! 扫描只读取摘要；真正导入时才把可见消息转换为 PRAgent 的 `SessionLine`，并写入
//! `~/.pragent/sessions/<encoded-cwd>/`，因此不会修改来源数据。

mod claude;
mod codex;
mod dsh;
mod generic;
mod jsonl;
mod zcode;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::config::models::ApiProtocol;
use crate::error::{AppError, AppResult};
use crate::llm::{
    AgentMessage, AssistantContentPart, StopReason, TokenUsage, ToolResultContentPart,
    UserContentPart,
};
use crate::session::manager::SessionManager;
use crate::session::path::{list_sessions, SessionSummary};
use crate::session::schema::{SessionLine, SessionPayload};

/// 单次扫描最多返回的会话数，避免在超大历史目录上卡住弹窗。
const MAX_SCAN_SESSIONS: usize = 300;
/// 单次导入最多选择的会话数，防止误选整个历史库。
const MAX_IMPORT_SESSIONS: usize = 50;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Source {
    Zcode,
    Dsh,
    ClaudeCode,
    Codex,
    Generic,
}

impl Source {
    fn parse(value: &str) -> AppResult<Self> {
        match value {
            "zcode" => Ok(Self::Zcode),
            "dsh" => Ok(Self::Dsh),
            "claude-code" | "claude" => Ok(Self::ClaudeCode),
            "codex" | "codex-cli" => Ok(Self::Codex),
            "generic" | "jsonl" => Ok(Self::Generic),
            _ => Err(AppError::InvalidArg(format!(
                "Unknown session import source: {value}"
            ))),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Zcode => "zcode",
            Self::Dsh => "dsh",
            Self::ClaudeCode => "claude-code",
            Self::Codex => "codex",
            Self::Generic => "generic",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionImportSummary {
    id: String,
    title: String,
    cwd: String,
    updated_at: String,
    message_count: usize,
    preview: String,
    is_child: bool,
    already_imported: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionImportScan {
    source: String,
    available: bool,
    root: Option<String>,
    error: Option<String>,
    /// Non-fatal issues, e.g. a DSH session imported from a valid frame prefix.
    warnings: Vec<String>,
    sessions: Vec<SessionImportSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedSession {
    id: String,
    title: String,
    session_path: String,
    cwd: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportFailure {
    id: String,
    title: String,
    error: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionImportResult {
    imported: Vec<ImportedSession>,
    failed: Vec<ImportFailure>,
    /// Non-fatal issues, e.g. only a valid prefix of a truncated DSH session was imported.
    warnings: Vec<String>,
}

/// 适配器扫描出的中间结构；`id` 只需在来源内稳定。
pub(super) struct RawSession {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub updated_at_ms: i64,
    pub message_count: usize,
    pub preview: String,
    pub is_child: bool,
}

pub(super) struct SourceScan {
    pub root: Option<PathBuf>,
    pub error: Option<String>,
    pub sessions: Vec<RawSession>,
}

pub(super) struct ParsedSession {
    pub title: String,
    pub cwd: String,
    pub entries: Vec<SessionLine>,
}

/// JSONL 适配器共用的扫描结果（含非致命警告）。
pub(super) struct ScanOutcome {
    pub source: SourceScan,
    pub warnings: Vec<String>,
}

/// JSONL 适配器共用的导入结果。
pub(super) struct LoadOutcome {
    pub parsed: ParsedSession,
    pub warnings: Vec<String>,
}

pub(crate) fn scan(source: &str, limit: Option<usize>) -> AppResult<SessionImportScan> {
    let source = Source::parse(source)?;
    let limit = limit
        .unwrap_or(MAX_SCAN_SESSIONS)
        .clamp(1, MAX_SCAN_SESSIONS);
    let (raw, warnings) = match source {
        Source::Zcode => (zcode::scan(limit)?, Vec::new()),
        Source::Dsh => {
            let outcome = dsh::scan(limit)?;
            (outcome.source, outcome.warnings)
        }
        Source::ClaudeCode => {
            let outcome = claude::scan(limit)?;
            (outcome.source, outcome.warnings)
        }
        Source::Codex => {
            let outcome = codex::scan(limit)?;
            (outcome.source, outcome.warnings)
        }
        Source::Generic => {
            let outcome = generic::scan(limit)?;
            (outcome.source, outcome.warnings)
        }
    };
    let markers = imported_markers();
    let source_name = source.as_str().to_string();
    let sessions = raw
        .sessions
        .into_iter()
        .map(|session| {
            let marker = format!("{source_name}:{}", session.id);
            let title = normalize_title(&session.title, &session.preview, source);
            SessionImportSummary {
                id: session.id,
                title,
                cwd: session.cwd,
                updated_at: format_time(session.updated_at_ms),
                message_count: session.message_count,
                preview: truncate_chars(&session.preview, 180),
                is_child: session.is_child,
                already_imported: markers.contains(&marker),
            }
        })
        .collect();
    Ok(SessionImportScan {
        source: source_name,
        available: raw.root.is_some(),
        root: raw.root.map(|path| display_path(&path)),
        error: raw.error,
        warnings,
        sessions,
    })
}

pub(crate) fn import(
    source: &str,
    ids: &[String],
    target: &str,
    current_cwd: Option<&Path>,
) -> AppResult<SessionImportResult> {
    let source = Source::parse(source)?;
    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for id in ids {
        if seen.insert(id.clone()) {
            unique.push(id.clone());
        }
    }
    if unique.is_empty() {
        return Err(AppError::InvalidArg("Select at least one session".into()));
    }
    if unique.len() > MAX_IMPORT_SESSIONS {
        return Err(AppError::InvalidArg(format!(
            "Select at most {MAX_IMPORT_SESSIONS} sessions at a time"
        )));
    }
    let target = match target {
        "original" => None,
        "current" => Some(
            current_cwd
                .filter(|path| !path.as_os_str().is_empty())
                .ok_or_else(|| AppError::InvalidArg("A current workspace is required".into()))?,
        ),
        other => {
            return Err(AppError::InvalidArg(format!(
                "Unknown session import target: {other}"
            )))
        }
    };

    let mut imported = Vec::new();
    let mut failed = Vec::new();
    let mut warnings = Vec::new();
    for id in unique {
        let loaded = match source {
            Source::Zcode => zcode::load(&id).map(|parsed| (parsed, Vec::new())),
            Source::Dsh => dsh::load(&id).map(|outcome| (outcome.parsed, outcome.warnings)),
            Source::ClaudeCode => {
                claude::load(&id).map(|outcome| (outcome.parsed, outcome.warnings))
            }
            Source::Codex => codex::load(&id).map(|outcome| (outcome.parsed, outcome.warnings)),
            Source::Generic => generic::load(&id).map(|outcome| (outcome.parsed, outcome.warnings)),
        };
        let (parsed, session_warnings) = match loaded {
            Ok(loaded) => loaded,
            Err(err) => {
                let title = id.clone();
                failed.push(ImportFailure {
                    id,
                    title,
                    error: err.to_string(),
                });
                continue;
            }
        };
        warnings.extend(session_warnings);
        let destination = match target {
            Some(cwd) => Some(cwd.to_path_buf()),
            None => Some(PathBuf::from(&parsed.cwd)),
        }
        .expect("destination is always present");
        let result = write_imported(source, &id, &destination, parsed);
        match result {
            Ok((title, session_path, cwd)) => imported.push(ImportedSession {
                id,
                title,
                session_path,
                cwd,
            }),
            Err(err) => {
                let title = id.clone();
                failed.push(ImportFailure {
                    id,
                    title,
                    error: err.to_string(),
                });
            }
        }
    }
    Ok(SessionImportResult {
        imported,
        failed,
        warnings,
    })
}

fn write_imported(
    source: Source,
    id: &str,
    destination: &Path,
    parsed: ParsedSession,
) -> AppResult<(String, String, String)> {
    let canonical = std::fs::canonicalize(destination).map_err(|_| {
        AppError::NotFound(format!(
            "Workspace directory not found: {}",
            display_path(destination)
        ))
    })?;
    if !canonical.is_dir() {
        return Err(AppError::InvalidArg(format!(
            "Workspace path is not a directory: {}",
            display_path(destination)
        )));
    }
    let cwd = crate::workspace::format_display_path(&canonical);
    let output_dir = crate::session::path::session_dir_for_cwd(Path::new(&cwd));
    std::fs::create_dir_all(&output_dir)?;
    let origin = format!("{}:{}", source.as_str(), id);
    let path = SessionManager::write_imported_session(
        Path::new(&cwd),
        origin,
        &output_dir,
        parsed.entries,
    )?;
    Ok((parsed.title, display_path(&path), cwd))
}

fn imported_markers() -> HashSet<String> {
    // Dedupe has to see every imported session. A fixed limit would silently drop the
    // `parent_session` markers of older imports once the history grows past it and offer
    // those sessions for import again.
    imported_markers_from(list_sessions(None, usize::MAX).unwrap_or_default())
}

fn imported_markers_from(sessions: impl IntoIterator<Item = SessionSummary>) -> HashSet<String> {
    sessions
        .into_iter()
        .filter_map(|session| session.parent_session)
        .collect()
}

fn normalize_title(title: &str, preview: &str, source: Source) -> String {
    let title = title.trim();
    if !title.is_empty() {
        return truncate_chars(title, 120);
    }
    let preview = preview.trim();
    if !preview.is_empty() {
        return truncate_chars(preview, 48);
    }
    match source {
        Source::Zcode => "ZCode session".to_string(),
        Source::Dsh => "DeepSeek Harness session".to_string(),
        Source::ClaudeCode => "Claude Code session".to_string(),
        Source::Codex => "Codex session".to_string(),
        Source::Generic => "Imported JSONL session".to_string(),
    }
}

fn truncate_chars(value: &str, max: usize) -> String {
    if value.chars().count() <= max {
        return value.to_string();
    }
    let mut truncated: String = value.chars().take(max).collect();
    truncated.push('…');
    truncated
}

fn display_path(path: &Path) -> String {
    crate::workspace::format_display_path(path)
}

fn format_time(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|time| time.to_rfc3339())
        .unwrap_or_else(|| chrono::Utc::now().to_rfc3339())
}

fn message_time(value: &serde_json::Value, fallback_ms: i64) -> i64 {
    value["time"]["created"]
        .as_i64()
        .or_else(|| value["time"].as_i64())
        .or_else(|| value["createdAt"].as_i64())
        .or_else(|| value["timestamp"].as_i64())
        .unwrap_or(fallback_ms)
}

fn usage_from_tokens(value: &serde_json::Value) -> Option<TokenUsage> {
    let total = value["total"]
        .as_u64()
        .or_else(|| value["totalTokens"].as_u64());
    let input = value["input"]
        .as_u64()
        .or_else(|| value["inputTokens"].as_u64())
        .unwrap_or(0);
    let output = value["output"]
        .as_u64()
        .or_else(|| value["outputTokens"].as_u64())
        .unwrap_or(0);
    let cache_read = value["cache"]["read"]
        .as_u64()
        .or_else(|| value["cacheReadTokens"].as_u64())
        .unwrap_or(0);
    let cache_write = value["cache"]["write"]
        .as_u64()
        .or_else(|| value["cacheWriteTokens"].as_u64())
        .unwrap_or(0);
    if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }
    Some(TokenUsage {
        // 两个来源的 input 都包含缓存命中，按 PRAgent 约定拆成未缓存输入。
        input: input.saturating_sub(cache_read),
        output,
        cache_read,
        cache_write,
        total_tokens: total.unwrap_or(input.saturating_add(output)),
        duration_ms: None,
        ttft_ms: None,
    })
}

fn stop_reason(value: Option<&str>) -> StopReason {
    match value.unwrap_or("").to_ascii_lowercase().as_str() {
        "length" | "max_tokens" => StopReason::Length,
        "tooluse" | "tool_use" | "tool-calls" | "tool_calls" => StopReason::ToolUse,
        "aborted" | "interrupted" | "cancelled" => StopReason::Aborted,
        "error" | "failed" => StopReason::Error,
        _ => StopReason::Stop,
    }
}

fn api_protocol(value: Option<&str>) -> ApiProtocol {
    match value.unwrap_or("") {
        "anthropic-messages" => ApiProtocol::AnthropicMessages,
        "openai-responses" => ApiProtocol::OpenaiResponses,
        "google-generative-ai" => ApiProtocol::GoogleGenerativeAi,
        _ => ApiProtocol::OpenaiCompletions,
    }
}

/// 逐条追加线性父链，并保证导入后的 entry id 唯一。
pub(super) struct EntryBuilder {
    entries: Vec<SessionLine>,
    parent_id: Option<String>,
    used: HashSet<String>,
    next_suffix: HashMap<String, u32>,
}

impl EntryBuilder {
    pub fn new(title: &str, timestamp_ms: i64) -> Self {
        let mut builder = Self {
            entries: Vec::new(),
            parent_id: None,
            used: HashSet::new(),
            next_suffix: HashMap::new(),
        };
        let name = title.trim();
        builder.push(
            "import-title",
            timestamp_ms,
            SessionPayload::SessionInfo {
                name: (!name.is_empty()).then(|| truncate_chars(name, 120)),
            },
        );
        builder
    }

    pub fn push(&mut self, hint: &str, timestamp_ms: i64, payload: SessionPayload) -> String {
        let id = self.unique_id(hint);
        let parent_id = self.parent_id.clone();
        self.entries.push(SessionLine {
            id: id.clone(),
            parent_id,
            timestamp: format_time(timestamp_ms),
            payload,
            raw_payload: None,
        });
        self.parent_id = Some(id.clone());
        id
    }

    pub fn finish(self) -> Vec<SessionLine> {
        self.entries
    }

    fn unique_id(&mut self, hint: &str) -> String {
        let base: String = hint
            .chars()
            .filter(|ch| !ch.is_control())
            .take(160)
            .collect();
        let base = if base.trim().is_empty() {
            "import-entry".to_string()
        } else {
            base
        };
        if self.used.insert(base.clone()) {
            return base;
        }
        let next = self.next_suffix.entry(base.clone()).or_insert(1);
        loop {
            *next = next.saturating_add(1);
            let candidate = format!("{base}-{next}");
            if self.used.insert(candidate.clone()) {
                return candidate;
            }
        }
    }
}

pub(super) fn user_message(text: String, timestamp_ms: i64) -> SessionPayload {
    SessionPayload::Message {
        message: AgentMessage::User {
            content: vec![UserContentPart::Text { text }],
            timestamp: timestamp_ms,
        },
    }
}

pub(super) fn assistant_message(
    content: Vec<AssistantContentPart>,
    provider: String,
    model: String,
    api: ApiProtocol,
    usage: Option<TokenUsage>,
    stop: StopReason,
    timestamp_ms: i64,
) -> SessionPayload {
    SessionPayload::Message {
        message: AgentMessage::Assistant {
            content,
            api,
            provider,
            model,
            usage,
            stop_reason: Some(stop),
            error_message: None,
            timestamp: timestamp_ms,
        },
    }
}

pub(super) fn tool_result_message(
    tool_call_id: String,
    tool_name: String,
    text: String,
    is_error: bool,
    timestamp_ms: i64,
) -> SessionPayload {
    SessionPayload::Message {
        message: AgentMessage::ToolResult {
            tool_call_id,
            tool_name,
            content: vec![ToolResultContentPart::Text { text }],
            is_error,
            details: None,
            timestamp: timestamp_ms,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::manager::SessionManager;

    #[test]
    fn imported_session_writer_marks_origin_and_round_trips() {
        let dir =
            std::env::temp_dir().join(format!("pragent-import-writer-{}", uuid::Uuid::new_v4()));
        let workspace = dir.join("workspace");
        let sessions = dir.join("sessions");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&sessions).unwrap();
        let entries = vec![SessionLine {
            id: "entry-1".into(),
            parent_id: None,
            timestamp: "2026-12-09T00:00:00Z".into(),
            payload: user_message("hello import".into(), 1_700_000_000_000),
            raw_payload: None,
        }];
        let path = SessionManager::write_imported_session(
            &workspace,
            "zcode:source-1".into(),
            &sessions,
            entries,
        )
        .unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        let mut lines = text.lines();
        let header: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert_eq!(header["parentSession"], "zcode:source-1");
        assert_eq!(header["cwd"], workspace.to_string_lossy().as_ref());
        let entry: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert_eq!(entry["type"], "message");
        assert_eq!(entry["message"]["role"], "user");
        let loaded = SessionManager::open(&path).unwrap();
        assert_eq!(loaded.entries.len(), 1);
        assert_eq!(loaded.entries[0].id, "entry-1");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn imported_markers_are_not_truncated_at_the_old_5000_limit() {
        let sessions = (0..=5000).map(|i| SessionSummary {
            session_id: format!("session-{i}"),
            session_path: format!("/sessions/session-{i}.jsonl"),
            cwd: "/workspace".into(),
            project_cwd: None,
            name: None,
            preview_text: String::new(),
            updated_at: String::new(),
            entry_count: 0,
            has_user_message: false,
            origin: None,
            parent_session: (i == 5000).then(|| "zcode:old-import".to_string()),
        });

        let markers = imported_markers_from(sessions);

        assert_eq!(
            markers,
            HashSet::from(["zcode:old-import".to_string()]),
            "a marker beyond the old 5000-session window must still block re-import"
        );
    }

    #[test]
    fn new_sources_parse_aliases_and_keep_canonical_markers() {
        assert_eq!(
            Source::parse("claude-code").unwrap().as_str(),
            "claude-code"
        );
        assert_eq!(Source::parse("claude").unwrap().as_str(), "claude-code");
        assert_eq!(Source::parse("codex").unwrap().as_str(), "codex");
        assert_eq!(Source::parse("codex-cli").unwrap().as_str(), "codex");
        assert_eq!(Source::parse("generic").unwrap().as_str(), "generic");
        assert_eq!(Source::parse("jsonl").unwrap().as_str(), "generic");
        assert!(Source::parse("unknown").is_err());

        let sessions = ["claude-code:abc", "codex:def", "generic:notes/chat"]
            .into_iter()
            .map(|marker| SessionSummary {
                session_id: marker.to_string(),
                session_path: format!("/sessions/{marker}.jsonl"),
                cwd: "/workspace".into(),
                project_cwd: None,
                name: None,
                preview_text: String::new(),
                updated_at: String::new(),
                entry_count: 0,
                has_user_message: false,
                origin: None,
                parent_session: Some(marker.to_string()),
            });
        let markers = imported_markers_from(sessions);
        assert!(markers.contains("claude-code:abc"));
        assert!(markers.contains("codex:def"));
        assert!(markers.contains("generic:notes/chat"));

        assert_eq!(
            normalize_title("", "", Source::ClaudeCode),
            "Claude Code session"
        );
        assert_eq!(normalize_title("", "", Source::Codex), "Codex session");
        assert_eq!(
            normalize_title("", "", Source::Generic),
            "Imported JSONL session"
        );
    }

    #[test]
    fn entry_builder_deduplicates_repeated_hints() {
        let mut builder = EntryBuilder::new("title", 0);
        let ids: Vec<String> = (0..20)
            .map(|index| builder.push("same-hint", index, user_message(format!("m{index}"), index)))
            .collect();
        assert_eq!(ids[0], "same-hint");
        assert_eq!(ids[1], "same-hint-2");
        assert_eq!(ids[2], "same-hint-3");
        let unique: HashSet<_> = ids.iter().collect();
        assert_eq!(unique.len(), ids.len());
    }
}
