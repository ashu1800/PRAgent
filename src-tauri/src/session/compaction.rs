use std::collections::{BTreeSet, HashMap};

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::config::models::ResolvedModel;
use crate::config::settings::{PiSettings, ThinkingBudgets, ThinkingLevel};
use crate::error::{AppError, AppResult};
use crate::llm::{
    is_context_overflow_error, AgentMessage, AssistantContentPart, LlmProvider, LlmRequest,
    LlmStreamEvent, ToolResultContentPart, UserContentPart,
};
use crate::session::manager::{bash_execution_to_user_message, estimate_msg_chars, SessionManager};
use crate::session::schema::{CompactionDetails, SessionLine, SessionPayload};

/// Automatic compaction always runs; only the trigger share is configurable.
pub(crate) const DEFAULT_AUTO_COMPACT_PERCENT: u32 = 90;

pub(crate) fn auto_compact_threshold_percent(settings: &PiSettings) -> u32 {
    settings
        .compaction
        .as_ref()
        .and_then(|config| config.threshold_percent)
        .unwrap_or(DEFAULT_AUTO_COMPACT_PERCENT)
        .clamp(1, 99)
}

pub(crate) fn keep_recent_tokens(model: &ResolvedModel, settings: &PiSettings) -> u32 {
    model.compaction_keep_recent_tokens.map_or_else(
        || {
            settings
                .compaction
                .as_ref()
                .and_then(|config| config.keep_recent_tokens)
                .unwrap_or(20_000)
        },
        std::num::NonZeroU32::get,
    )
}

pub(crate) fn overflow_keep_recent_tokens(model: &ResolvedModel, keep_recent: u32) -> u32 {
    keep_recent.min((model.context_window / 4).max(2048))
}

const SPLIT_TURN_PREFIX_PROMPT: &str = r#"You are summarizing the earlier portion of an ongoing turn before the kept recent messages/tool calls.
Provide a concise handoff of what was already tried, discovered, and decided in this turn so far:

## Turn Goal So Far
[What this turn is executing]

## Completed Steps in This Turn
- [Tool calls, files inspected, or edits made earlier in this turn]

## Open State
- [What remains or what the kept assistant/tool messages are continuing from]
"#;

const COMPACTION_PROMPT: &str = r#"You are performing a context compaction for an ongoing software engineering session.
Summarize the conversation segment below into a concise, high-signal handoff document using this exact structure:

## Goal
[What the user is trying to accomplish]

## Constraints & Preferences
- [Constraints, preferences, rules mentioned by the user]

## Progress
### Done
- [x] [Completed tasks and verified changes]
### In Progress
- [ ] [Current task]
### Blocked
- [Issues or blockers, if any]

## Key Decisions
- **[Decision]**: [Rationale]

## Next Steps
1. [Immediate next action]

## Critical Context
- [Exact file paths, symbol names, error messages, or commands needed to continue smoothly]
"#;

pub struct CompactionOutput {
    pub entry_id: String,
    pub summary: String,
    pub first_kept_entry_id: String,
    pub tokens_before: u32,
}

#[derive(Debug, Clone)]
pub struct CompactionPlan {
    pub prev_summary: Option<String>,
    pub prev_details: CompactionDetails,
    pub history_entries: Vec<SessionLine>,
    pub turn_prefix_entries: Vec<SessionLine>,
    pub first_kept_entry_id: String,
    pub is_split_turn: bool,
}

/// Computes which entries get summarized vs kept, including split-turn handling when a single
/// turn exceeds `keep_recent_tokens`.
pub fn compute_compaction_plan(
    path: &[SessionLine],
    keep_recent_tokens: u32,
) -> AppResult<CompactionPlan> {
    if path.is_empty() {
        return Err(AppError::Session("Nothing to compact".to_string()));
    }

    let last_compaction_idx = path
        .iter()
        .rposition(|e| matches!(e.payload, SessionPayload::Compaction { .. }));

    let (prev_summary, prev_details, active_entries) = if let Some(c_idx) = last_compaction_idx {
        if let SessionPayload::Compaction {
            summary,
            first_kept_entry_id,
            details,
            ..
        } = &path[c_idx].payload
        {
            let kept_start = path
                .iter()
                .position(|e| e.id == *first_kept_entry_id)
                .unwrap_or(c_idx + 1);
            let mut list = Vec::new();
            if kept_start < c_idx {
                list.extend(path[kept_start..c_idx].iter().cloned());
                list.extend(path[c_idx + 1..].iter().cloned());
            } else {
                list.extend(path[kept_start.max(c_idx + 1)..].iter().cloned());
            }
            (
                Some(summary.clone()),
                details.clone().unwrap_or_default(),
                list,
            )
        } else {
            (None, CompactionDetails::default(), path.to_vec())
        }
    } else {
        (None, CompactionDetails::default(), path.to_vec())
    };

    if active_entries.len() < 2 {
        return Err(AppError::Session(
            "Conversation is too short to compact".to_string(),
        ));
    }

    let cut_idx = find_cut_index_in_active(&active_entries, keep_recent_tokens);
    if cut_idx == 0 && prev_summary.is_none() {
        return Err(AppError::Session(
            "Conversation is too short to compact".to_string(),
        ));
    }

    let first_kept_entry_id = active_entries[cut_idx].id.clone();

    let is_turn_start = matches!(
        active_entries[cut_idx].payload,
        SessionPayload::Message {
            message: AgentMessage::User { .. }
        } | SessionPayload::SubagentMessage {
            message: AgentMessage::User { .. },
            ..
        } | SessionPayload::BashExecution { .. }
    );

    let mut is_split_turn = false;
    let (history_entries, turn_prefix_entries) = if !is_turn_start {
        if let Some(turn_start) = active_entries[..cut_idx].iter().rposition(|e| {
            matches!(
                e.payload,
                SessionPayload::Message {
                    message: AgentMessage::User { .. }
                } | SessionPayload::SubagentMessage {
                    message: AgentMessage::User { .. },
                    ..
                }
            )
        }) {
            is_split_turn = true;
            (
                active_entries[..turn_start].to_vec(),
                active_entries[turn_start..cut_idx].to_vec(),
            )
        } else {
            (active_entries[..cut_idx].to_vec(), Vec::new())
        }
    } else {
        (active_entries[..cut_idx].to_vec(), Vec::new())
    };

    Ok(CompactionPlan {
        prev_summary,
        prev_details,
        history_entries,
        turn_prefix_entries,
        first_kept_entry_id,
        is_split_turn,
    })
}

pub struct PreparedCompactionJob {
    pub plan: CompactionPlan,
    pub history_transcript: String,
    pub prefix_transcript: String,
    pub details: CompactionDetails,
    pub tokens_before: u32,
    /// Active leaf when the plan was computed; `commit_compaction_summary` refuses to
    /// append if it changed, since `first_kept_entry_id` may no longer be on the path.
    pub prepared_leaf_id: Option<String>,
}

pub struct ComputedCompactionSummary {
    pub summary: String,
    pub first_kept_entry_id: String,
    pub tokens_before: u32,
    pub details: CompactionDetails,
    pub prepared_leaf_id: Option<String>,
}

pub fn prepare_compaction_job(
    mgr: &SessionManager,
    keep_recent_tokens: u32,
) -> AppResult<PreparedCompactionJob> {
    let path: Vec<SessionLine> = mgr.active_path_entries().into_iter().cloned().collect();
    let plan = compute_compaction_plan(&path, keep_recent_tokens)?;

    let (mut history_transcript, hist_details, hist_tokens) =
        serialize_segment_for_summary(&plan.history_entries);
    if let Some(prev) = &plan.prev_summary {
        history_transcript = format!("[Previous Summary]\n{prev}\n\n{history_transcript}");
    }

    let (prefix_transcript, prefix_details, prefix_tokens) =
        serialize_segment_for_summary(&plan.turn_prefix_entries);

    let read_files: BTreeSet<String> = plan
        .prev_details
        .read_files
        .iter()
        .cloned()
        .chain(hist_details.read_files)
        .chain(prefix_details.read_files)
        .collect();
    let modified_files: BTreeSet<String> = plan
        .prev_details
        .modified_files
        .iter()
        .cloned()
        .chain(hist_details.modified_files)
        .chain(prefix_details.modified_files)
        .collect();

    let details = CompactionDetails {
        read_files: read_files.into_iter().collect(),
        modified_files: modified_files.into_iter().collect(),
    };
    let tokens_before = hist_tokens + prefix_tokens;

    Ok(PreparedCompactionJob {
        plan,
        history_transcript,
        prefix_transcript,
        details,
        tokens_before,
        prepared_leaf_id: mgr.active_leaf_id.clone(),
    })
}

pub async fn execute_compaction_job(
    job: PreparedCompactionJob,
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    custom_instructions: Option<&str>,
    cancel: CancellationToken,
) -> AppResult<ComputedCompactionSummary> {
    // The history and split-turn summaries are independent LLM calls; run them
    // together so a compaction waits for one generation instead of two.
    let mut history_prompt = COMPACTION_PROMPT.to_owned();
    if let Some(extra) = custom_instructions.filter(|extra| !extra.trim().is_empty()) {
        history_prompt.push_str(
            "

Additional focus instructions: ",
        );
        history_prompt.push_str(extra);
    }
    let history_future = summarize_transcript(
        provider,
        model,
        api_key.clone(),
        &history_prompt,
        "conversation",
        &job.history_transcript,
        cancel.clone(),
    );
    let prefix_future = summarize_transcript(
        provider,
        model,
        api_key,
        SPLIT_TURN_PREFIX_PROMPT,
        "turn_prefix",
        &job.prefix_transcript,
        cancel,
    );

    let (history_summary, prefix_summary) = tokio::join!(history_future, prefix_future);
    let history_summary = history_summary?;
    let prefix_summary = prefix_summary?;

    let summary = match (history_summary, prefix_summary) {
        (Some(h), Some(p)) => format!("{h}\n\n---\n\n{p}"),
        (Some(h), None) => h,
        (None, Some(p)) => p,
        (None, None) => {
            return Err(AppError::Session(
                "Nothing substantial to compact".to_string(),
            ));
        }
    };

    Ok(ComputedCompactionSummary {
        summary,
        first_kept_entry_id: job.plan.first_kept_entry_id,
        tokens_before: job.tokens_before,
        details: job.details,
        prepared_leaf_id: job.prepared_leaf_id,
    })
}

pub fn commit_compaction_summary(
    mgr: &mut SessionManager,
    computed: ComputedCompactionSummary,
) -> AppResult<CompactionOutput> {
    if mgr.active_leaf_id != computed.prepared_leaf_id {
        return Err(AppError::Session(
            "active leaf changed during compaction; retry".to_string(),
        ));
    }
    let appended = mgr.append_payload(SessionPayload::Compaction {
        summary: computed.summary.clone(),
        first_kept_entry_id: computed.first_kept_entry_id.clone(),
        tokens_before: computed.tokens_before,
        details: Some(computed.details),
    })?;

    Ok(CompactionOutput {
        entry_id: appended.id,
        summary: computed.summary,
        first_kept_entry_id: computed.first_kept_entry_id,
        tokens_before: computed.tokens_before,
    })
}

pub async fn run_compaction(
    mgr: &mut SessionManager,
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    keep_recent_tokens: u32,
    custom_instructions: Option<&str>,
    cancel: CancellationToken,
) -> AppResult<CompactionOutput> {
    let job = prepare_compaction_job(mgr, keep_recent_tokens)?;
    let computed =
        execute_compaction_job(job, provider, model, api_key, custom_instructions, cancel).await?;
    commit_compaction_summary(mgr, computed)
}

pub async fn run_branch_summary(
    abandoned_entries: &[SessionLine],
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    cancel: CancellationToken,
) -> AppResult<(String, CompactionDetails)> {
    let (transcript, details, _) = serialize_segment_for_summary(abandoned_entries);
    if transcript.trim().is_empty() {
        return Ok((
            "No significant context in abandoned branch.".to_string(),
            details,
        ));
    }
    let safe_branch = transcript.replace("</abandoned_branch>", "</_abandoned_branch>");
    let prompt_text = format!(
        "Summarize what was explored, decided, and changed in this abandoned conversation branch so the active branch stays informed:\n\n{COMPACTION_PROMPT}\n\n<abandoned_branch>\n{safe_branch}\n</abandoned_branch>"
    );
    let summary = call_summarizer(provider, model, api_key, prompt_text, 4096, cancel).await?;
    Ok((summary, details))
}

pub async fn complete_text_once(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    system_prompt: &str,
    prompt_text: String,
    max_tokens: u32,
    cancel: CancellationToken,
) -> AppResult<String> {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let req = LlmRequest {
        model: model.clone(),
        api_key,
        system_prompt: system_prompt.to_string(),
        messages: vec![AgentMessage::User {
            content: vec![UserContentPart::Text { text: prompt_text }],
            timestamp: chrono::Utc::now().timestamp_millis(),
        }],
        tools: Vec::new(),
        thinking_level: ThinkingLevel::Off,
        thinking_budgets: ThinkingBudgets::default(),
        max_tokens_override: Some(max_tokens),
        extra_headers: HashMap::new(),
        session_id: None,
    };

    provider.stream(req, tx, cancel).await?;

    let mut output = String::new();
    while let Some(ev) = rx.recv().await {
        match ev {
            LlmStreamEvent::TextDelta { delta, .. } => output.push_str(&delta),
            LlmStreamEvent::Error { message, .. } => return Err(AppError::Llm(message)),
            LlmStreamEvent::Done { .. } => break,
            _ => {}
        }
    }
    if output.trim().is_empty() {
        return Err(AppError::Llm("Summarizer returned empty text".to_string()));
    }
    Ok(output)
}

/// 长历史不一定符合供应商实际的上下文限制；逐段折叠为一份摘要，保留原会话记录。
async fn summarize_transcript(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    instructions: &str,
    tag: &str,
    transcript: &str,
    cancel: CancellationToken,
) -> AppResult<Option<String>> {
    const MIN_CHUNK_BYTES: usize = 1024;
    const MAX_CHUNK_BYTES: usize = 64 * 1024;
    const MAX_REQUESTS: usize = 128;

    let transcript = transcript.trim();
    if transcript.is_empty() {
        return Ok(None);
    }
    let closing_tag = format!("</{tag}>");
    let escaped_closing_tag = format!("</_{tag}>");
    let mut remaining = transcript;
    let mut summary: Option<String> = None;
    let mut limit = (model.context_window as usize).clamp(MIN_CHUNK_BYTES, MAX_CHUNK_BYTES);

    for _ in 0..MAX_REQUESTS {
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        let mut end = remaining.len().min(limit);
        while !remaining.is_char_boundary(end) {
            end -= 1;
        }
        if end < remaining.len() {
            if let Some(line_end) = remaining[..end].rfind('\n') {
                if line_end >= end / 2 {
                    end = line_end + 1;
                }
            }
        }
        let chunk = remaining[..end].replace(&closing_tag, &escaped_closing_tag);
        let rolling = summary.is_some() || end < remaining.len();
        let prompt = if let Some(previous) = &summary {
            let previous = previous.replace(&closing_tag, &escaped_closing_tag);
            format!(
                "{instructions}
Integrate the previous summary with the next segment. Return one concise, updated summary.

<{tag}>
[Previous Summary]
{previous}

[Next Segment]
{chunk}
{closing_tag}"
            )
        } else {
            format!(
                "{instructions}

<{tag}>
{chunk}
{closing_tag}"
            )
        };
        match call_summarizer(
            provider,
            model,
            api_key.clone(),
            prompt,
            if rolling { 1024 } else { 4096 },
            cancel.clone(),
        )
        .await
        {
            Ok(next) => {
                summary = Some(next);
                remaining = &remaining[end..];
                if remaining.trim().is_empty() {
                    return Ok(summary);
                }
            }
            Err(AppError::Llm(message))
                if end > MIN_CHUNK_BYTES && is_context_overflow_error(&message) =>
            {
                // 同一段重试，不推进游标，避免丢掉未总结的历史。
                limit = (end / 2).max(MIN_CHUNK_BYTES);
            }
            Err(err) => return Err(err),
        }
    }
    Err(AppError::Llm(
        "Conversation history exceeded the compaction request budget".into(),
    ))
}

async fn call_summarizer(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    prompt_text: String,
    max_tokens: u32,
    cancel: CancellationToken,
) -> AppResult<String> {
    complete_text_once(
        provider,
        model,
        api_key,
        "You are a precise technical summarizer for a coding agent.",
        prompt_text,
        max_tokens.min(model.max_tokens).max(1),
        cancel,
    )
    .await
}

fn estimate_entry_chars(entry: &SessionLine) -> usize {
    match &entry.payload {
        SessionPayload::Message { message } | SessionPayload::SubagentMessage { message, .. } => {
            estimate_msg_chars(message)
        }
        SessionPayload::BashExecution {
            command,
            output,
            exit_code,
            cancelled,
            exclude_from_context,
            ..
        } if !*exclude_from_context => estimate_msg_chars(&bash_execution_to_user_message(
            command, output, *exit_code, *cancelled,
        )),
        _ => 0,
    }
}

fn has_unpaired_leading_tool_result(slice: &[SessionLine]) -> bool {
    let mut seen_calls = std::collections::HashSet::new();
    for entry in slice {
        if let SessionPayload::Message { message }
        | SessionPayload::SubagentMessage { message, .. } = &entry.payload
        {
            match message {
                AgentMessage::Assistant { content, .. } => {
                    for p in content {
                        if let AssistantContentPart::ToolCall { id, .. } = p {
                            seen_calls.insert(id.as_str());
                        }
                    }
                }
                AgentMessage::ToolResult { tool_call_id, .. } => {
                    if !seen_calls.contains(tool_call_id.as_str()) {
                        return true;
                    }
                }
                AgentMessage::User { .. } => {}
            }
        }
    }
    false
}

fn find_cut_index_in_active(entries: &[SessionLine], keep_recent_tokens: u32) -> usize {
    let mut accumulated = 0usize;
    let target_chars = (keep_recent_tokens as usize).saturating_mul(4);
    let mut cut = None;

    for i in (0..entries.len()).rev() {
        let chars = estimate_entry_chars(&entries[i]);
        if chars > 0 {
            accumulated += chars;
            if accumulated >= target_chars {
                cut = Some(i);
                break;
            }
        }
    }

    // If total context is smaller than keep_recent_tokens (e.g. manual /compact),
    // compact the older half while keeping at least the tail entry.
    let mut cut_idx = cut.unwrap_or_else(|| (entries.len() / 2).min(entries.len() - 1));

    // Never leave an orphaned ToolResult at the cut boundary, even across intervening metadata entries.
    while cut_idx > 0
        && cut_idx < entries.len()
        && has_unpaired_leading_tool_result(&entries[cut_idx..])
    {
        cut_idx -= 1;
    }

    cut_idx
}

#[cfg(test)]
pub fn find_safe_cut_index(path: &[SessionLine], min_idx: usize, keep_recent_tokens: u32) -> usize {
    let mut accumulated = 0usize;
    let target_chars = (keep_recent_tokens as usize).saturating_mul(4);
    let mut cut = path.len();

    for i in (min_idx..path.len()).rev() {
        let chars = estimate_entry_chars(&path[i]);
        if chars > 0 {
            accumulated += chars;
            if accumulated >= target_chars {
                cut = i;
                break;
            }
        }
    }

    // Never leave an orphaned ToolResult or split ToolCall pair in turn-boundary mode,
    // including across intervening metadata entries.
    while cut > min_idx && cut < path.len() {
        let unpaired = has_unpaired_leading_tool_result(&path[cut..]);
        let is_tool_call_assistant = matches!(
            path[cut].payload,
            SessionPayload::Message {
                message: AgentMessage::Assistant { .. }
            }
        );
        if unpaired || is_tool_call_assistant {
            cut -= 1;
        } else {
            break;
        }
    }

    cut.max(min_idx)
}

fn serialize_segment_for_summary(entries: &[SessionLine]) -> (String, CompactionDetails, u32) {
    let mut read_files = BTreeSet::new();
    let mut modified_files = BTreeSet::new();
    // Maps tool_call_id -> (is_modify, path) until a non-error ToolResult confirms execution
    let mut pending_file_ops: HashMap<String, (bool, String)> = HashMap::new();
    let mut out = String::new();
    let mut total_chars = 0usize;

    for e in entries {
        match &e.payload {
            SessionPayload::Compaction {
                summary, details, ..
            } => {
                if let Some(d) = details {
                    for f in &d.read_files {
                        read_files.insert(f.clone());
                    }
                    for f in &d.modified_files {
                        modified_files.insert(f.clone());
                    }
                }
                out.push_str(&format!("[Previous Summary]\n{summary}\n\n"));
                total_chars += summary.len();
            }
            SessionPayload::Message { message }
            | SessionPayload::SubagentMessage { message, .. } => {
                total_chars += estimate_msg_chars(message);
                match message {
                    AgentMessage::User { content, .. } => {
                        let txt: String = content
                            .iter()
                            .filter_map(|p| match p {
                                UserContentPart::Text { text } => Some(text.as_str()),
                                _ => None,
                            })
                            .collect::<Vec<_>>()
                            .join("\n");
                        out.push_str(&format!("User: {txt}\n\n"));
                    }
                    AgentMessage::Assistant { content, .. } => {
                        for p in content {
                            match p {
                                AssistantContentPart::Text { text } => {
                                    out.push_str(&format!("Assistant: {text}\n"));
                                }
                                AssistantContentPart::ToolCall {
                                    id,
                                    name,
                                    arguments,
                                } => {
                                    if let Some(path) =
                                        arguments.get("path").and_then(|v| v.as_str())
                                    {
                                        match name.as_str() {
                                            "read" => {
                                                pending_file_ops
                                                    .insert(id.clone(), (false, path.to_string()));
                                            }
                                            "write" | "edit" => {
                                                pending_file_ops
                                                    .insert(id.clone(), (true, path.to_string()));
                                            }
                                            _ => {}
                                        }
                                    }
                                    out.push_str(&format!(
                                        "[ToolCall {name}]: {}\n",
                                        truncate_str(&arguments.to_string(), 300)
                                    ));
                                }
                                _ => {}
                            }
                        }
                        out.push('\n');
                    }
                    AgentMessage::ToolResult {
                        tool_call_id,
                        tool_name,
                        content,
                        is_error,
                        ..
                    } => {
                        if !*is_error {
                            if let Some((is_modify, path)) = pending_file_ops.remove(tool_call_id) {
                                if is_modify {
                                    modified_files.insert(path);
                                } else {
                                    read_files.insert(path);
                                }
                            }
                        } else {
                            pending_file_ops.remove(tool_call_id);
                        }
                        let txt: String = content
                            .iter()
                            .filter_map(|p| match p {
                                ToolResultContentPart::Text { text } => Some(text.as_str()),
                                _ => None,
                            })
                            .collect::<Vec<_>>()
                            .join("\n");
                        let status = if *is_error { "ERROR" } else { "OK" };
                        out.push_str(&format!(
                            "[ToolResult {tool_name} ({status})]: {}\n\n",
                            truncate_str(&txt, 600)
                        ));
                    }
                }
            }
            SessionPayload::BashExecution {
                command,
                output,
                exit_code,
                cancelled,
                exclude_from_context,
                ..
            } if !*exclude_from_context => {
                let msg = bash_execution_to_user_message(command, output, *exit_code, *cancelled);
                total_chars += estimate_msg_chars(&msg);
                out.push_str(&format!(
                    "[User Bash ! {command} (exit {:?})]: {}\n\n",
                    exit_code,
                    truncate_str(output, 600)
                ));
            }
            SessionPayload::BranchSummary {
                summary, details, ..
            } => {
                if let Some(d) = details {
                    for f in &d.read_files {
                        read_files.insert(f.clone());
                    }
                    for f in &d.modified_files {
                        modified_files.insert(f.clone());
                    }
                }
                out.push_str(&format!("[Branch Summary]\n{summary}\n\n"));
                total_chars += summary.len();
            }
            _ => {}
        }
    }

    let details = CompactionDetails {
        read_files: read_files.into_iter().collect(),
        modified_files: modified_files.into_iter().collect(),
    };

    (out, details, (total_chars / 4) as u32)
}

fn truncate_str(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let mut t: String = s.chars().take(max).collect();
        t.push_str("...");
        t
    }
}

#[cfg(test)]
mod retention_tests {
    use super::*;
    use crate::config::models::{
        build_resolved_providers, find_resolved_model, ModelDefinition, ModelsConfig,
    };
    use crate::config::settings::{merge_settings, CompactionSettings};
    use serde_json::json;

    #[test]
    fn exact_model_override_precedes_effective_settings_and_preserves_overflow_cap() {
        let catalog: ModelsConfig = serde_json::from_value(json!({"providers": {
            "one": {"models": [
                {"id": "same", "contextWindow": 8192, "compactionKeepRecentTokens": 3200},
                {"id": "tiny", "compactionKeepRecentTokens": 32}
            ]},
            "two": {"models": [{"id": "same"}]}
        }}))
        .unwrap();
        let catalog_json = serde_json::to_value(&catalog).unwrap();
        assert_eq!(
            catalog_json["providers"]["one"]["models"][0]["compactionKeepRecentTokens"],
            3200
        );
        assert!(catalog_json["providers"]["two"]["models"][0]
            .get("compactionKeepRecentTokens")
            .is_none());
        for invalid in [json!(0), json!(-1), json!(1.5), json!(4_294_967_296u64)] {
            assert!(serde_json::from_value::<ModelDefinition>(
                json!({"id": "bad", "compactionKeepRecentTokens": invalid})
            )
            .is_err());
        }

        let providers = build_resolved_providers(&catalog);
        let exact = find_resolved_model(&providers, "one", "same").unwrap();
        let tiny = find_resolved_model(&providers, "one", "tiny").unwrap();
        let no_override = find_resolved_model(&providers, "two", "same").unwrap();
        let unlisted = find_resolved_model(&providers, "one", "unlisted").unwrap();
        let defaults = PiSettings::default();
        let settings_with_keep = |budget| PiSettings {
            compaction: Some(CompactionSettings {
                keep_recent_tokens: Some(budget),
                ..Default::default()
            }),
            ..Default::default()
        };
        let global = settings_with_keep(6000);
        let project = settings_with_keep(5000);
        let effective = merge_settings(&global, Some(&project));
        assert_eq!(keep_recent_tokens(&no_override, &defaults), 20_000);
        assert_eq!(keep_recent_tokens(&no_override, &global), 6000);
        assert_eq!(keep_recent_tokens(&no_override, &effective), 5000);
        assert_eq!(keep_recent_tokens(&unlisted, &effective), 5000);
        assert_eq!(keep_recent_tokens(&exact, &effective), 3200);
        assert_eq!(overflow_keep_recent_tokens(&exact, 3200), 2048);
        assert_eq!(
            overflow_keep_recent_tokens(&tiny, keep_recent_tokens(&tiny, &effective)),
            32
        );
    }

    #[test]
    fn auto_compaction_threshold_defaults_to_ninety_and_clamps() {
        let settings_with_threshold = |threshold| PiSettings {
            compaction: Some(CompactionSettings {
                threshold_percent: threshold,
                ..Default::default()
            }),
            ..Default::default()
        };

        assert_eq!(auto_compact_threshold_percent(&PiSettings::default()), 90);
        assert_eq!(
            auto_compact_threshold_percent(&settings_with_threshold(Some(75))),
            75
        );
        assert_eq!(
            auto_compact_threshold_percent(&settings_with_threshold(Some(0))),
            1
        );
        assert_eq!(
            auto_compact_threshold_percent(&settings_with_threshold(Some(120))),
            99
        );

        let global = settings_with_threshold(Some(80));
        let project = settings_with_threshold(Some(65));
        let effective = merge_settings(&global, Some(&project));
        assert_eq!(auto_compact_threshold_percent(&effective), 65);
    }
}
