use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicUsize, Ordering};

use futures::stream::{self, StreamExt, TryStreamExt};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::config::models::ResolvedModel;
use crate::config::settings::{PiSettings, ThinkingBudgets, ThinkingLevel};
use crate::error::{AppError, AppResult};
use crate::llm::{
    is_context_overflow_error, AgentMessage, AssistantContentPart, LlmProvider, LlmRequest,
    LlmStreamEvent, StopReason, ToolResultContentPart, UserContentPart,
};
use crate::session::manager::{
    bash_execution_to_user_message, estimate_msg_chars, estimate_text_equiv_chars,
    SessionContextBuild, SessionManager,
};
use crate::session::schema::{CompactionDetails, SessionLine, SessionPayload};

/// Automatic compaction always runs; only the trigger share is configurable.
pub(crate) const DEFAULT_AUTO_COMPACT_PERCENT: u32 = 90;
pub(crate) const DEFAULT_SUMMARY_RESERVE_TOKENS: u32 = 2_500;
const MAX_SUMMARY_READ_FILES: usize = 80;
const MAX_SUMMARY_MODIFIED_FILES: usize = 60;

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

/// Estimates empirical `actual_tokens / raw_equiv_tokens` from the latest post-compaction
/// assistant usage, falling back to `1.0` when no reliable sample exists yet.
pub(crate) fn estimate_empirical_scale(
    context_build: &SessionContextBuild,
    fixed_overhead_tokens: u32,
) -> f64 {
    let Some((reported_prompt, raw_msg_tokens)) =
        context_build.latest_post_compaction_usage_sample()
    else {
        return 1.0;
    };
    if raw_msg_tokens < 256 || reported_prompt <= fixed_overhead_tokens {
        return 1.0;
    }
    let empirical_msg = reported_prompt.saturating_sub(fixed_overhead_tokens);
    (f64::from(empirical_msg) / f64::from(raw_msg_tokens)).clamp(1.0, 4.0)
}

/// Computes the calibrated `keep_recent_tokens` budget (in 4-char equiv tokens for
/// `compute_compaction_plan`) so a single compaction leaves generous free runway below the
/// auto-compact trigger instead of repeatedly trimming tiny slivers across consecutive turns.
pub(crate) fn compute_calibrated_keep_recent_tokens(
    context_window: u32,
    threshold_percent: u32,
    configured_keep_recent: u32,
    fixed_overhead_tokens: u32,
    summary_reserve_tokens: u32,
    empirical_scale: f64,
) -> u32 {
    if context_window == 0 {
        return configured_keep_recent.max(1);
    }
    let trigger_tokens =
        ((u64::from(context_window) * u64::from(threshold_percent.clamp(1, 99))) / 100) as u32;
    let non_kept_tokens = fixed_overhead_tokens.saturating_add(summary_reserve_tokens);
    let available_runway = trigger_tokens.saturating_sub(non_kept_tokens);
    let forty_pct = ((u64::from(available_runway) * 40) / 100) as u32;
    let floor = configured_keep_recent.min(2_048);
    let min_floor = configured_keep_recent.clamp(1, 512);
    let max_kept_real = forty_pct.max(floor).min(available_runway.max(min_floor));
    let desired_kept_real = configured_keep_recent.min(max_kept_real);
    let scale = if empirical_scale.is_finite() && empirical_scale >= 1.0 {
        empirical_scale.min(4.0)
    } else {
        1.0
    };
    ((f64::from(desired_kept_real) / scale).round() as u32).max(min_floor)
}

pub(crate) fn calibrated_overflow_keep_recent_tokens(
    model: &ResolvedModel,
    keep_recent: u32,
    fixed_overhead_tokens: u32,
    empirical_scale: f64,
) -> u32 {
    let base = overflow_keep_recent_tokens(model, keep_recent);
    let min_floor = base.clamp(1, 512);
    let available = model
        .context_window
        .saturating_sub(fixed_overhead_tokens.saturating_add(DEFAULT_SUMMARY_RESERVE_TOKENS));
    let third = ((u64::from(available) / 3) as u32).max(1_024);
    let desired_real = base.min(third).min(available.max(min_floor));
    let scale = if empirical_scale.is_finite() && empirical_scale >= 1.0 {
        empirical_scale.min(4.0)
    } else {
        1.0
    };
    ((f64::from(desired_real) / scale).round() as u32).max(min_floor)
}

pub(crate) fn estimate_prompt_and_tools_tokens(
    system_prompt: &str,
    tools: &[crate::llm::ToolDefinition],
    extra_tools: &[&crate::llm::ToolDefinition],
) -> u32 {
    let sys_tokens = (estimate_text_equiv_chars(system_prompt) / 4) as u32;
    let base_bytes = serde_json::to_string(tools)
        .map(|s| s.len())
        .unwrap_or(2800);
    let extra_bytes: usize = extra_tools
        .iter()
        .map(|tool| serde_json::to_string(tool).map(|s| s.len()).unwrap_or(256))
        .sum();
    // JSON schemas tokenize at ~3 bytes/token rather than 4 bytes/token.
    let tools_tokens = (base_bytes.saturating_add(extra_bytes) / 3) as u32;
    sys_tokens.saturating_add(tools_tokens)
}

pub(crate) fn resolve_manual_compaction_keep_recent(
    mgr: &SessionManager,
    built: &SessionContextBuild,
    session_model: &ResolvedModel,
    settings: &PiSettings,
) -> u32 {
    let sys_prompt = crate::agent::system_prompt::build_system_prompt(
        std::path::Path::new(&mgr.header.cwd),
        settings.shell_path.as_deref(),
    );
    let tool_defs =
        crate::tools::tool_definitions_for_selection(settings.default_tools.as_deref(), true);
    let fixed_overhead = estimate_prompt_and_tools_tokens(&sys_prompt, &tool_defs, &[]);
    let scale = estimate_empirical_scale(built, fixed_overhead);
    let configured = keep_recent_tokens(session_model, settings);
    let threshold = auto_compact_threshold_percent(settings);
    compute_calibrated_keep_recent_tokens(
        session_model.context_window,
        threshold,
        configured,
        fixed_overhead,
        DEFAULT_SUMMARY_RESERVE_TOKENS,
        scale,
    )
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

const COMPACTION_PROMPT: &str = r#"You are creating a durable handoff checkpoint for an ongoing software-engineering session.
Summarize the supplied conversation faithfully and concisely. The checkpoint must let another coding agent continue the user's latest request without repeating completed work.

Use this structure (keep every section; write "(none)" when empty):

## Primary Request and Intent
- [The user's original and evolving goals; preserve exact wording when it matters]

## Constraints & Preferences
- [User requirements, language/style preferences, safety constraints, and explicit corrections]

## Key Technical Context
- [Architecture, technologies, relevant behavior, and decisions with rationale]

## Files and Changes
- [Exact paths and symbols; what changed or was inspected; distinguish planned from completed]

## Progress and Verification
- [Completed work and exact checks/results; never claim an unrun check passed]

## Open Issues and Next Step
- [Unresolved blockers/questions, unfinished requests, then the single most useful next action]

## Critical Details
- [Commands, errors, configuration values, identifiers, and other facts required to continue]

Rules:
- Write in the dominant language of the conversation. Preserve exact paths, commands, identifiers, error strings, and numeric values verbatim.
- Prefer concrete facts over generic descriptions. Retain failures and negative results as well as successes.
- Do not mark work complete unless the transcript verifies it; keep pending work explicit.
- Merge prior summaries with newer facts, correcting stale state instead of copying it forward.
- Do not invent facts, omit user corrections, or include hidden reasoning.
- Output only the checkpoint text."#;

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

    if history_entries.is_empty() && turn_prefix_entries.is_empty() {
        return Err(AppError::Session(
            "Conversation is too short to compact".to_string(),
        ));
    }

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

fn merge_bounded_file_lists(
    prior: &[String],
    hist: Vec<String>,
    prefix: Vec<String>,
    cap: usize,
) -> Vec<String> {
    let mut set: BTreeSet<String> = hist.into_iter().chain(prefix).collect();
    for path in prior {
        if set.len() >= cap {
            break;
        }
        set.insert(path.clone());
    }
    set.into_iter().take(cap).collect()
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
        history_transcript = if history_transcript.trim().is_empty() {
            format!("[Previous Summary]\n{prev}")
        } else {
            format!("[Previous Summary]\n{prev}\n\n{history_transcript}")
        };
    }

    let (prefix_transcript, prefix_details, prefix_tokens) =
        serialize_segment_for_summary(&plan.turn_prefix_entries);

    let details = CompactionDetails {
        read_files: merge_bounded_file_lists(
            &plan.prev_details.read_files,
            hist_details.read_files,
            prefix_details.read_files,
            MAX_SUMMARY_READ_FILES,
        ),
        modified_files: merge_bounded_file_lists(
            &plan.prev_details.modified_files,
            hist_details.modified_files,
            prefix_details.modified_files,
            MAX_SUMMARY_MODIFIED_FILES,
        ),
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
    let mut history_prompt = COMPACTION_PROMPT.to_owned();
    if let Some(extra) = custom_instructions.filter(|extra| !extra.trim().is_empty()) {
        history_prompt.push_str("\n\nAdditional focus instructions: ");
        history_prompt.push_str(extra);
    }

    let has_history_entries = !job.plan.history_entries.is_empty();
    let has_prefix = !job.prefix_transcript.trim().is_empty();
    let has_history_text = !job.history_transcript.trim().is_empty();

    let summary = if !has_history_entries && job.plan.prev_summary.is_some() && has_prefix {
        // Re-summarizing `prev_summary` by itself wastes a full LLM round-trip and bloats the
        // checkpoint; merge prior summary + current turn prefix in one unified request.
        let combined = format!(
            "{}\n\n[Current Ongoing Turn (Earlier Steps)]\n{}",
            job.history_transcript.trim(),
            job.prefix_transcript.trim()
        );
        summarize_transcript(
            provider,
            model,
            api_key,
            &history_prompt,
            "conversation",
            &combined,
            cancel,
        )
        .await?
    } else if has_history_entries && has_prefix {
        // Summarize historical turns and current split-turn prefix concurrently in 1 RTT.
        let history_future = summarize_transcript_with_limit(
            provider,
            model,
            api_key.clone(),
            &history_prompt,
            "conversation",
            &job.history_transcript,
            3072,
            cancel.clone(),
        );
        let prefix_future = summarize_transcript_with_limit(
            provider,
            model,
            api_key,
            SPLIT_TURN_PREFIX_PROMPT,
            "turn_prefix",
            &job.prefix_transcript,
            1536,
            cancel,
        );
        let (history_summary, prefix_summary) = tokio::join!(history_future, prefix_future);
        match (history_summary?, prefix_summary?) {
            (Some(h), Some(p)) => Some(format!("{h}\n\n---\n\n{p}")),
            (Some(h), None) => Some(h),
            (None, Some(p)) => Some(p),
            (None, None) => None,
        }
    } else if has_history_text {
        summarize_transcript(
            provider,
            model,
            api_key,
            &history_prompt,
            "conversation",
            &job.history_transcript,
            cancel,
        )
        .await?
    } else if has_prefix {
        summarize_transcript_with_limit(
            provider,
            model,
            api_key,
            SPLIT_TURN_PREFIX_PROMPT,
            "turn_prefix",
            &job.prefix_transcript,
            2048,
            cancel,
        )
        .await?
    } else {
        None
    };

    let Some(summary) = summary else {
        return Err(AppError::Session(
            "Nothing substantial to compact".to_string(),
        ));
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
    complete_text_internal(
        provider,
        model,
        api_key,
        system_prompt,
        prompt_text,
        max_tokens,
        false,
        cancel,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn complete_text_internal(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    system_prompt: &str,
    prompt_text: String,
    max_tokens: u32,
    allow_length_truncation: bool,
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
    let mut stop_reason = None;
    while let Some(ev) = rx.recv().await {
        match ev {
            LlmStreamEvent::TextDelta { delta, .. } => output.push_str(&delta),
            LlmStreamEvent::Error { message, .. } => return Err(AppError::Llm(message)),
            LlmStreamEvent::Done {
                stop_reason: reason,
            } => {
                stop_reason = Some(reason);
                break;
            }
            _ => {}
        }
    }
    if stop_reason.is_none() {
        return Err(AppError::Llm(
            "Summarizer stream ended before completion".to_string(),
        ));
    }
    match stop_reason {
        Some(StopReason::Stop | StopReason::ToolUse) => {}
        Some(StopReason::Length) => {
            if allow_length_truncation && output.trim().chars().count() >= 80 {
                // Keep complete lines generated before the token limit instead of discarding the
                // whole compaction pass and forcing retry loops.
                if let Some(last_nl) = output.rfind('\n') {
                    let prefix = output[..last_nl].trim_end();
                    if prefix.chars().count() >= 80 {
                        return Ok(prefix.to_string());
                    }
                }
                return Ok(output.trim_end().to_string());
            }
            return Err(AppError::Llm(
                "Summarizer output was truncated at the token limit".to_string(),
            ));
        }
        Some(StopReason::Aborted) => return Err(AppError::Aborted),
        Some(StopReason::Error) | None => {
            return Err(AppError::Llm(
                "Summarizer ended without a successful completion".to_string(),
            ));
        }
    }
    if output.trim().is_empty() {
        return Err(AppError::Llm("Summarizer returned empty text".to_string()));
    }
    Ok(output)
}

fn safe_transcript_bytes_for_model(model: &ResolvedModel) -> usize {
    let cw = model.context_window.max(4_096);
    let reserved = 1_500_u32.saturating_add(4_096.min(model.max_tokens));
    let safe_tokens = cw.saturating_sub(reserved).max(cw / 2).max(1_024);
    (safe_tokens as usize).saturating_mul(2)
}

fn pre_split_transcript(transcript: &str, max_bytes: usize) -> Vec<(Vec<usize>, String)> {
    if transcript.len() <= max_bytes || max_bytes < 1024 {
        return vec![(vec![0], transcript.to_string())];
    }
    let chunk_count = transcript.len().div_ceil(max_bytes).max(2);
    let target_bytes = transcript.len().div_ceil(chunk_count);
    let mut chunks = Vec::with_capacity(chunk_count);
    let mut rest = transcript;
    let mut idx = 0usize;

    while rest.len() > max_bytes {
        let mut split = target_bytes.min(rest.len());
        while split > 0 && !rest.is_char_boundary(split) {
            split -= 1;
        }
        if let Some(para) = rest[..split].rfind("\n\n") {
            if para >= split / 2 {
                split = para + 2;
            }
        } else if let Some(line) = rest[..split].rfind('\n') {
            if line >= split / 2 {
                split = line + 1;
            }
        }
        if split == 0 {
            split = rest
                .char_indices()
                .nth(1)
                .map(|(pos, _)| pos)
                .unwrap_or(rest.len());
        }
        let (head, tail) = rest.split_at(split);
        if !head.trim().is_empty() {
            chunks.push((vec![idx], head.to_string()));
            idx += 1;
        }
        rest = tail;
    }
    if !rest.trim().is_empty() {
        chunks.push((vec![idx], rest.to_string()));
    }
    if chunks.is_empty() {
        vec![(vec![0], transcript.to_string())]
    } else {
        chunks
    }
}

/// 长历史按消息行预分块后并发提炼，再分层归并；单个超限分片会自适应细分重试。
async fn summarize_transcript(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    instructions: &str,
    tag: &str,
    transcript: &str,
    cancel: CancellationToken,
) -> AppResult<Option<String>> {
    summarize_transcript_with_limit(
        provider,
        model,
        api_key,
        instructions,
        tag,
        transcript,
        4096,
        cancel,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn summarize_transcript_with_limit(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    instructions: &str,
    tag: &str,
    transcript: &str,
    final_output_limit: u32,
    cancel: CancellationToken,
) -> AppResult<Option<String>> {
    const MIN_CHUNK_BYTES: usize = 1024;
    const MAX_REQUESTS: usize = 128;
    const MAX_CONCURRENT_REQUESTS: usize = 6;

    let transcript = transcript.trim();
    if transcript.is_empty() {
        return Ok(None);
    }
    let safe_bytes = safe_transcript_bytes_for_model(model);
    let mut summaries = pre_split_transcript(transcript, safe_bytes);
    let request_count = AtomicUsize::new(0);
    let mut directive = String::new();
    let mut output_limit = if summaries.len() == 1 {
        final_output_limit
    } else {
        1536
    };

    loop {
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        let work = summaries
            .into_iter()
            .map(|(order, text)| SummaryChunk { order, text })
            .collect();
        summaries = summarize_chunks(
            provider,
            model,
            api_key.clone(),
            instructions,
            tag,
            &directive,
            work,
            output_limit,
            MIN_CHUNK_BYTES,
            MAX_REQUESTS,
            MAX_CONCURRENT_REQUESTS,
            &request_count,
            cancel.clone(),
        )
        .await?;
        summaries.sort_by(|left, right| left.0.cmp(&right.0));
        if summaries.len() == 1 {
            return Ok(summaries.pop().map(|(_, summary)| summary));
        }

        // 合并小组，避免每次请求都重复携带不断增长的滚动摘要。
        summaries = summaries
            .chunks(4)
            .enumerate()
            .map(|(group_idx, group)| {
                let text = group
                    .iter()
                    .enumerate()
                    .map(|(idx, (_, summary))| {
                        format!(
                            "[Chronological checkpoint {}]\n{summary}",
                            group_idx * 4 + idx + 1
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n\n");
                (vec![group_idx], text)
            })
            .collect();
        directive = "Merge these chronological checkpoints into one concise, internally consistent handoff. Newer facts override stale ones; preserve unresolved tasks, exact technical details, and verified versus unverified status.".to_string();
        output_limit = if summaries.len() == 1 {
            final_output_limit
        } else {
            1536
        };
    }
}

#[derive(Clone)]
struct SummaryChunk {
    /// Lexicographic position keeps split chunks and parallel results in source order.
    order: Vec<usize>,
    text: String,
}

/// Summarizes independent chunks with bounded concurrency and retries only oversized chunks.
#[allow(clippy::too_many_arguments)]
async fn summarize_chunks(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    instructions: &str,
    tag: &str,
    directive: &str,
    chunks: Vec<SummaryChunk>,
    max_tokens: u32,
    min_chunk_bytes: usize,
    max_requests: usize,
    concurrency: usize,
    request_count: &AtomicUsize,
    cancel: CancellationToken,
) -> AppResult<Vec<(Vec<usize>, String)>> {
    let mut pending = chunks;
    let mut completed = Vec::new();
    let closing_tag = format!("</{tag}>");
    let escaped_closing_tag = format!("</_{tag}>");

    while !pending.is_empty() {
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        let batch = std::mem::take(&mut pending);
        let results = stream::iter(batch.into_iter().map(|chunk| {
            let api_key = api_key.clone();
            let cancel = cancel.clone();
            let closing_tag = closing_tag.clone();
            let escaped_closing_tag = escaped_closing_tag.clone();
            async move {
                if cancel.is_cancelled() {
                    return Err(AppError::Aborted);
                }
                if request_count
                    .try_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
                        (count < max_requests).then_some(count + 1)
                    })
                    .is_err()
                {
                    return Err(AppError::Llm(
                        "Conversation history exceeded the compaction request budget".into(),
                    ));
                }
                let safe_text = chunk.text.replace(&closing_tag, &escaped_closing_tag);
                let prompt = if directive.is_empty() {
                    format!("{instructions}\n\n<{tag}>\n{safe_text}\n{closing_tag}")
                } else {
                    format!("{instructions}\n\n{directive}\n\n<{tag}>\n{safe_text}\n{closing_tag}")
                };
                match call_summarizer(provider, model, api_key, prompt, max_tokens, cancel).await {
                    Ok(summary) => Ok(ChunkAttempt::Complete(chunk.order, summary)),
                    Err(AppError::Llm(message))
                        if chunk.text.len() > min_chunk_bytes
                            && is_context_overflow_error(&message) =>
                    {
                        let (left, right) = split_chunk(&chunk.text);
                        if left.is_empty() || right.is_empty() {
                            return Err(AppError::Llm(message));
                        }
                        let mut left_order = chunk.order.clone();
                        left_order.push(0);
                        let mut right_order = chunk.order;
                        right_order.push(1);
                        Ok(ChunkAttempt::Split(
                            SummaryChunk {
                                order: left_order,
                                text: left.to_string(),
                            },
                            SummaryChunk {
                                order: right_order,
                                text: right.to_string(),
                            },
                        ))
                    }
                    Err(error) => Err(error),
                }
            }
        }))
        .buffer_unordered(concurrency.max(1))
        .try_collect::<Vec<_>>()
        .await?;

        for result in results {
            match result {
                ChunkAttempt::Complete(order, summary) => completed.push((order, summary)),
                ChunkAttempt::Split(left, right) => {
                    pending.push(left);
                    pending.push(right);
                }
            }
        }
    }
    Ok(completed)
}

enum ChunkAttempt {
    Complete(Vec<usize>, String),
    Split(SummaryChunk, SummaryChunk),
}

/// Splits an oversized UTF-8 string into two nonempty, adjacent pieces.
fn split_chunk(text: &str) -> (&str, &str) {
    let midpoint = text.len() / 2;
    let mut split = midpoint;
    while !text.is_char_boundary(split) {
        split -= 1;
    }
    if let Some(line_end) = text[..split].rfind('\n') {
        if line_end >= split / 2 {
            split = line_end + 1;
        }
    }
    if split == 0 || split >= text.len() {
        split = text
            .char_indices()
            .nth(1)
            .map(|(idx, _)| idx)
            .unwrap_or(text.len());
    }
    text.split_at(split)
}

async fn call_summarizer(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    prompt_text: String,
    max_tokens: u32,
    cancel: CancellationToken,
) -> AppResult<String> {
    complete_text_internal(
        provider,
        model,
        api_key,
        "You are a precise technical summarizer for a coding agent.",
        prompt_text,
        max_tokens.min(model.max_tokens).max(1),
        true,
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

fn collect_unpaired_leading_tool_call_ids(slice: &[SessionLine]) -> Vec<&str> {
    let mut seen_calls = std::collections::HashSet::new();
    let mut unpaired = Vec::new();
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
                        unpaired.push(tool_call_id.as_str());
                    }
                }
                AgentMessage::User { .. } => {}
            }
        }
    }
    unpaired
}

#[cfg(test)]
fn has_unpaired_leading_tool_result(slice: &[SessionLine]) -> bool {
    !collect_unpaired_leading_tool_call_ids(slice).is_empty()
}

fn has_unpaired_tool_result_from_prefix(entries: &[SessionLine], cut_idx: usize) -> bool {
    let unpaired = collect_unpaired_leading_tool_call_ids(&entries[cut_idx..]);
    if unpaired.is_empty() {
        return false;
    }
    let missing: std::collections::HashSet<&str> = unpaired.into_iter().collect();
    for entry in &entries[..cut_idx] {
        if let SessionPayload::Message {
            message: AgentMessage::Assistant { content, .. },
        }
        | SessionPayload::SubagentMessage {
            message: AgentMessage::Assistant { content, .. },
            ..
        } = &entry.payload
        {
            for p in content {
                if let AssistantContentPart::ToolCall { id, .. } = p {
                    if missing.contains(id.as_str()) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn find_cut_index_in_active(entries: &[SessionLine], keep_recent_tokens: u32) -> usize {
    if entries.len() <= 1 {
        return 0;
    }
    let target_chars = (keep_recent_tokens as usize).saturating_mul(4);
    let total_active_chars: usize = entries.iter().map(estimate_entry_chars).sum();
    // When total active content is smaller than keep_recent_tokens (e.g. manual /compact,
    // or a heavily calibrated budget), keep the newest half by character weight instead of
    // splitting blindly by entry count.
    let effective_target = if total_active_chars > 0 && total_active_chars < target_chars {
        (total_active_chars / 2).max(1)
    } else {
        target_chars
    };
    let hard_cap = effective_target
        .saturating_add(effective_target / 4)
        .max(2_048);

    let mut accumulated = 0usize;
    let mut cut = None;
    let mut last_nonzero_idx = None;

    for i in (0..entries.len()).rev() {
        let chars = estimate_entry_chars(&entries[i]);
        if chars > 0 {
            if accumulated > 0 && accumulated.saturating_add(chars) > hard_cap {
                if let Some(prev) = last_nonzero_idx {
                    if !has_unpaired_tool_result_from_prefix(entries, prev) {
                        cut = Some(prev);
                        break;
                    }
                }
            }
            accumulated = accumulated.saturating_add(chars);
            last_nonzero_idx = Some(i);
            if accumulated >= effective_target {
                cut = Some(i);
                break;
            }
        }
    }

    let mut cut_idx = cut.unwrap_or_else(|| (entries.len() / 2).min(entries.len() - 1));

    // Never leave an orphaned ToolResult whose ToolCall lives before cut_idx.
    while cut_idx > 0
        && cut_idx < entries.len()
        && has_unpaired_tool_result_from_prefix(entries, cut_idx)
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
                        out.push_str(&format!("User: {}\n\n", truncate_head_tail(&txt, 32_000)));
                    }
                    AgentMessage::Assistant { content, .. } => {
                        for p in content {
                            match p {
                                AssistantContentPart::Text { text } => {
                                    out.push_str(&format!(
                                        "Assistant: {}\n",
                                        truncate_head_tail(text, 8_000)
                                    ));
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
                                        truncate_head_tail(&arguments.to_string(), 300)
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
                            truncate_head_tail(&txt, 600)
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
                    truncate_head_tail(output, 600)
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

fn truncate_head_tail(s: &str, max: usize) -> String {
    let mut chars = s.chars();
    let head: String = chars.by_ref().take(max).collect();
    if chars.next().is_none() {
        return head;
    }
    const MARKER: &str = " …[省略]… ";
    let available = max.saturating_sub(MARKER.chars().count());
    let head_count = available * 2 / 3;
    let head: String = s.chars().take(head_count).collect();
    let tail_count = available - head_count;
    let tail: String = s
        .chars()
        .rev()
        .take(tail_count)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    if available == 0 {
        return s.chars().take(max).collect();
    }
    format!("{head}{MARKER}{tail}")
}

#[cfg(test)]
mod summary_pipeline_tests {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use async_trait::async_trait;
    use tokio::sync::mpsc;
    use tokio_util::sync::CancellationToken;

    use super::{summarize_chunks, summarize_transcript, truncate_head_tail, SummaryChunk};
    use crate::config::models::{ApiProtocol, ResolvedModel};
    use crate::error::AppResult;
    use crate::llm::{
        AgentMessage, LlmProvider, LlmRequest, LlmStreamEvent, StopReason, UserContentPart,
    };

    struct DelayedProvider {
        active: AtomicUsize,
        max_active: AtomicUsize,
        calls: AtomicUsize,
        reject_over_bytes: Option<usize>,
    }

    #[async_trait]
    impl LlmProvider for DelayedProvider {
        async fn stream(
            &self,
            request: LlmRequest,
            tx: mpsc::UnboundedSender<LlmStreamEvent>,
            _cancel: CancellationToken,
        ) -> AppResult<()> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let now_active = self.active.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_active.fetch_max(now_active, Ordering::SeqCst);
            let prompt = match &request.messages[0] {
                AgentMessage::User { content, .. } => content
                    .iter()
                    .filter_map(|part| match part {
                        UserContentPart::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<String>(),
                _ => String::new(),
            };
            let marker = prompt
                .split_once("<segment>\n")
                .and_then(|(_, tail)| tail.split_once("\n</segment>"))
                .map(|(chunk, _)| chunk.to_string())
                .unwrap_or_default();
            if self
                .reject_over_bytes
                .is_some_and(|limit| marker.len() > limit)
            {
                self.active.fetch_sub(1, Ordering::SeqCst);
                let _ = tx.send(LlmStreamEvent::Error {
                    message: "request too large for model context".to_string(),
                    retryable: false,
                    retry_after_ms: None,
                });
                return Ok(());
            }
            let delay = marker
                .split_whitespace()
                .last()
                .and_then(|value| value.parse::<u64>().ok())
                .map(|value| 30_u64.saturating_sub(value * 3))
                .unwrap_or(1);
            tokio::time::sleep(Duration::from_millis(delay)).await;
            self.active.fetch_sub(1, Ordering::SeqCst);
            let _ = tx.send(LlmStreamEvent::TextDelta {
                content_index: 0,
                delta: marker,
            });
            let _ = tx.send(LlmStreamEvent::Done {
                stop_reason: StopReason::Stop,
            });
            Ok(())
        }
    }

    fn model() -> ResolvedModel {
        ResolvedModel {
            id: "test-model".into(),
            name: "test-model".into(),
            provider: "test-provider".into(),
            api: ApiProtocol::OpenaiCompletions,
            base_url: String::new(),
            reasoning: false,
            reasoning_levels: Vec::new(),
            supports_image: false,
            context_window: 8192,
            max_tokens: 512,
            compaction_keep_recent_tokens: None,
            headers: HashMap::new(),
            cost: None,
            auth_header: None,
            compat: None,
        }
    }

    #[tokio::test]
    async fn transcript_is_summarized_in_one_request_before_overflow_fallback() {
        let provider = DelayedProvider {
            active: AtomicUsize::new(0),
            max_active: AtomicUsize::new(0),
            calls: AtomicUsize::new(0),
            reject_over_bytes: None,
        };
        let transcript = format!(
            "完整历史包含中文、代码和最终错误信息。
END_OF_HISTORY
{}",
            "large-context-record ".repeat(4_000)
        );
        assert!(transcript.len() > 64 * 1024);
        let mut large_context_model = model();
        large_context_model.context_window = 128_000;
        let summary = summarize_transcript(
            &provider,
            &large_context_model,
            None,
            "instructions",
            "segment",
            &transcript,
            CancellationToken::new(),
        )
        .await
        .unwrap();

        assert_eq!(summary.as_deref(), Some(transcript.trim()));
        assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn truncated_tool_output_preserves_head_and_tail() {
        let output = format!("BEGIN{}TAIL_SENTINEL", "x".repeat(100));
        let compact = truncate_head_tail(&output, 48);

        assert!(compact.starts_with("BEGIN"));
        assert!(compact.contains("省略"));
        assert!(compact.ends_with("TAIL_SENTINEL"));
        assert_eq!(compact.chars().count(), 48);
    }

    #[tokio::test]
    async fn independent_chunks_run_concurrently_and_keep_explicit_order_keys() {
        let provider = DelayedProvider {
            active: AtomicUsize::new(0),
            max_active: AtomicUsize::new(0),
            calls: AtomicUsize::new(0),
            reject_over_bytes: None,
        };
        let request_count = AtomicUsize::new(0);
        let chunks = (0..8)
            .map(|index| SummaryChunk {
                order: vec![index],
                text: format!("chunk {index}"),
            })
            .collect();
        let mut summaries = summarize_chunks(
            &provider,
            &model(),
            None,
            "instructions",
            "segment",
            "",
            chunks,
            64,
            1024,
            128,
            4,
            &request_count,
            CancellationToken::new(),
        )
        .await
        .unwrap();

        assert!(provider.max_active.load(Ordering::SeqCst) > 1);
        assert!(provider.max_active.load(Ordering::SeqCst) <= 4);
        assert_eq!(request_count.load(Ordering::SeqCst), 8);
        summaries.sort_by(|left, right| left.0.cmp(&right.0));
        assert_eq!(
            summaries
                .iter()
                .map(|(_, text)| text.clone())
                .collect::<Vec<_>>(),
            (0..8)
                .map(|index| format!("chunk {index}"))
                .collect::<Vec<_>>(),
        );
    }

    #[tokio::test]
    async fn oversized_chunk_is_split_and_retried_without_losing_text() {
        let provider = DelayedProvider {
            active: AtomicUsize::new(0),
            max_active: AtomicUsize::new(0),
            calls: AtomicUsize::new(0),
            reject_over_bytes: Some(1200),
        };
        let request_count = AtomicUsize::new(0);
        let source = "界🙂abc
"
        .repeat(500);
        let summaries = summarize_chunks(
            &provider,
            &model(),
            None,
            "instructions",
            "segment",
            "",
            vec![SummaryChunk {
                order: vec![0],
                text: source.clone(),
            }],
            64,
            1024,
            128,
            4,
            &request_count,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        let reconstructed = summaries
            .into_iter()
            .map(|(_, summary)| summary)
            .collect::<String>();

        assert!(request_count.load(Ordering::SeqCst) > 1);
        assert_eq!(reconstructed, source);
        assert!(provider.max_active.load(Ordering::SeqCst) <= 4);
    }

    #[tokio::test]
    async fn request_budget_is_enforced_before_excess_summarization() {
        let provider = DelayedProvider {
            active: AtomicUsize::new(0),
            max_active: AtomicUsize::new(0),
            calls: AtomicUsize::new(0),
            reject_over_bytes: None,
        };
        let request_count = AtomicUsize::new(0);
        let chunks = (0..5)
            .map(|index| SummaryChunk {
                order: vec![index],
                text: format!("chunk {index}"),
            })
            .collect();
        let result = summarize_chunks(
            &provider,
            &model(),
            None,
            "instructions",
            "segment",
            "",
            chunks,
            64,
            1024,
            4,
            2,
            &request_count,
            CancellationToken::new(),
        )
        .await;

        assert!(result.is_err());
        assert!(request_count.load(Ordering::SeqCst) <= 4);
        assert!(provider.max_active.load(Ordering::SeqCst) <= 2);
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

    #[test]
    fn calibrated_keep_recent_leaves_headroom_for_small_windows_and_dense_usage() {
        // 64k window at 90% trigger (57.6k) with 14k system+tools and 2.5k summary -> 41.1k runway.
        // At 1.6x empirical token density, keeping 16.44k real tokens maps to ~10.28k equiv tokens.
        let keep_64k =
            compute_calibrated_keep_recent_tokens(64_000, 90, 20_000, 14_000, 2_500, 1.6);
        assert!(
            (9_500..=10_500).contains(&keep_64k),
            "unexpected calibrated keep for 64k dense window: {keep_64k}"
        );

        // 128k window with 30k overhead and 2.0x density caps real kept at 20k -> 10k equiv tokens.
        let keep_128k =
            compute_calibrated_keep_recent_tokens(128_000, 90, 20_000, 30_000, 2_500, 2.0);
        assert_eq!(keep_128k, 10_000);

        // 32k window shrinks kept budget proportionally instead of keeping 20k blindly.
        let keep_32k = compute_calibrated_keep_recent_tokens(32_000, 90, 20_000, 8_000, 2_500, 1.0);
        assert!(keep_32k <= 7_500, "32k window kept too much: {keep_32k}");
    }

    #[test]
    fn estimate_text_equiv_chars_accounts_for_cjk_without_breaking_ascii() {
        assert_eq!(estimate_text_equiv_chars("hello world"), 11);
        // 4 CJK chars -> 20 equiv chars (5 tokens at /4) instead of 12 bytes (3 tokens).
        assert_eq!(estimate_text_equiv_chars("中文测试"), 20);
    }

    #[test]
    fn find_cut_index_stops_before_oversized_group_and_uses_weight_fallback() {
        let mk_user = |id: &str, text: String| SessionLine {
            id: id.to_string(),
            parent_id: None,
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            payload: SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text { text }],
                    timestamp: 1,
                },
            },
            raw_payload: None,
        };
        let mk_asst_call = |id: &str, tc_id: &str| SessionLine {
            id: id.to_string(),
            parent_id: None,
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            payload: SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![AssistantContentPart::ToolCall {
                        id: tc_id.to_string(),
                        name: "read".to_string(),
                        arguments: serde_json::json!({"path": "big.rs"}),
                    }],
                    api: crate::config::models::ApiProtocol::OpenaiCompletions,
                    provider: "p".into(),
                    model: "m".into(),
                    usage: None,
                    stop_reason: None,
                    error_message: None,
                    timestamp: 2,
                },
            },
            raw_payload: None,
        };
        let mk_result = |id: &str, tc_id: &str, text: String| SessionLine {
            id: id.to_string(),
            parent_id: None,
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            payload: SessionPayload::Message {
                message: AgentMessage::ToolResult {
                    tool_call_id: tc_id.to_string(),
                    tool_name: "read".to_string(),
                    content: vec![ToolResultContentPart::Text { text }],
                    is_error: false,
                    details: None,
                    timestamp: 3,
                },
            },
            raw_payload: None,
        };

        // 1) Oversized 50k tool result right before a 30k kept tail (target = 10k tok = 40k chars):
        // must stop BEFORE the 50k tool result instead of pulling 80k into kept.
        let entries = vec![
            mk_user("u1", "start".repeat(20)),
            mk_asst_call("a1", "tc1"),
            mk_result("tr1", "tc1", "x".repeat(50_000)),
            mk_user("u2", "y".repeat(30_000)),
        ];
        let cut = find_cut_index_in_active(&entries, 10_000);
        assert_eq!(cut, 3, "should stop at u2 instead of swallowing 50k tr1");

        // 2) Total active < target_chars: weight-based fallback compacts heavy front entries instead
        // of cutting blindly at entries.len() / 2.
        let small_total = vec![
            mk_user("u0", "a".repeat(20_000)),
            mk_user("u1", "b".repeat(20_000)),
            mk_user("u2", "c".repeat(2_000)),
            mk_user("u3", "d".repeat(2_000)),
            mk_user("u4", "e".repeat(2_000)),
            mk_user("u5", "f".repeat(2_000)),
        ];
        // total = 48k, target = 100k (25k * 4) -> weight half = 24k -> stops at u1 (keeping u1..=u5 = 28k)
        // whereas len/2 would have kept u3..=u5 = 6k or vice versa when weights are inverted.
        let cut_weight = find_cut_index_in_active(&small_total, 25_000);
        assert!(
            cut_weight <= 1,
            "weight fallback should cut inside heavy prefix, got {cut_weight}"
        );

        // 3) Pre-existing orphan ToolResult must not drag cut_idx down to 0.
        let with_orphan = vec![
            mk_user("u0", "x".repeat(12_000)),
            mk_user("u1", "y".repeat(12_000)),
            mk_result("orphan", "missing_tc", "z".repeat(4_000)),
            mk_user("u2", "w".repeat(12_000)),
        ];
        let cut_orphan = find_cut_index_in_active(&with_orphan, 3_500);
        assert!(
            cut_orphan >= 2,
            "orphan ToolResult without prefix ToolCall must not force cut to 0: {cut_orphan}"
        );
    }
}

#[cfg(test)]
mod speed_and_reliability_tests {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use async_trait::async_trait;
    use tokio::sync::mpsc;
    use tokio_util::sync::CancellationToken;

    use super::*;
    use crate::config::models::{ApiProtocol, ResolvedModel};
    use crate::llm::{LlmProvider, LlmRequest, LlmStreamEvent, StopReason};

    struct CountingSummaryProvider {
        calls: AtomicUsize,
        max_prompt_bytes: AtomicUsize,
        stop_reason: StopReason,
        reply: String,
    }

    #[async_trait]
    impl LlmProvider for CountingSummaryProvider {
        async fn stream(
            &self,
            request: LlmRequest,
            tx: mpsc::UnboundedSender<LlmStreamEvent>,
            _cancel: CancellationToken,
        ) -> AppResult<()> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if let Some(AgentMessage::User { content, .. }) = request.messages.first() {
                let len: usize = content
                    .iter()
                    .map(|p| match p {
                        UserContentPart::Text { text } => text.len(),
                        _ => 0,
                    })
                    .sum();
                self.max_prompt_bytes.fetch_max(len, Ordering::SeqCst);
            }
            let _ = tx.send(LlmStreamEvent::TextDelta {
                content_index: 0,
                delta: self.reply.clone(),
            });
            let _ = tx.send(LlmStreamEvent::Done {
                stop_reason: self.stop_reason.clone(),
            });
            Ok(())
        }
    }

    fn test_model(context_window: u32) -> ResolvedModel {
        ResolvedModel {
            id: "test".into(),
            name: "test".into(),
            provider: "p".into(),
            api: ApiProtocol::OpenaiCompletions,
            base_url: String::new(),
            reasoning: false,
            reasoning_levels: Vec::new(),
            supports_image: false,
            context_window,
            max_tokens: 4096,
            compaction_keep_recent_tokens: None,
            headers: HashMap::new(),
            cost: None,
            auth_header: None,
            compat: None,
        }
    }

    #[tokio::test]
    async fn split_turn_with_prev_summary_uses_single_unified_request() {
        let provider = CountingSummaryProvider {
            calls: AtomicUsize::new(0),
            max_prompt_bytes: AtomicUsize::new(0),
            stop_reason: StopReason::Stop,
            reply: "## Primary Request and Intent\nUnified summary".to_string(),
        };
        let job = PreparedCompactionJob {
            plan: CompactionPlan {
                prev_summary: Some("Earlier checkpoint".to_string()),
                prev_details: CompactionDetails::default(),
                history_entries: Vec::new(),
                turn_prefix_entries: vec![SessionLine {
                    id: "u1".into(),
                    parent_id: None,
                    timestamp: "t".into(),
                    payload: SessionPayload::Message {
                        message: AgentMessage::User {
                            content: vec![UserContentPart::Text {
                                text: "Continue task".into(),
                            }],
                            timestamp: 1,
                        },
                    },
                    raw_payload: None,
                }],
                first_kept_entry_id: "a2".into(),
                is_split_turn: true,
            },
            history_transcript: "[Previous Summary]\nEarlier checkpoint".into(),
            prefix_transcript: "User: Continue task".into(),
            details: CompactionDetails::default(),
            tokens_before: 500,
            prepared_leaf_id: Some("a2".into()),
        };

        let out = execute_compaction_job(
            job,
            &provider,
            &test_model(128_000),
            None,
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();

        assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
        assert!(out.summary.contains("Unified summary"));
    }

    #[tokio::test]
    async fn proactive_pre_split_keeps_each_chunk_within_model_safe_budget() {
        let provider = CountingSummaryProvider {
            calls: AtomicUsize::new(0),
            max_prompt_bytes: AtomicUsize::new(0),
            stop_reason: StopReason::Stop,
            reply: "Concise chunk checkpoint".to_string(),
        };
        let small_model = test_model(8_192);
        let safe_bytes = safe_transcript_bytes_for_model(&small_model);
        let line = "User: inspecting src/session/compaction.rs and verifying output.\n";
        let transcript = line.repeat((safe_bytes * 2) / line.len() + 20);

        let summary = summarize_transcript(
            &provider,
            &small_model,
            None,
            "instructions",
            "conversation",
            &transcript,
            CancellationToken::new(),
        )
        .await
        .unwrap()
        .unwrap();

        assert!(!summary.is_empty());
        // Proactive splitting avoids an initial overflowing call and merges chunks cleanly.
        assert!(provider.calls.load(Ordering::SeqCst) >= 3);
        assert!(
            provider.max_prompt_bytes.load(Ordering::SeqCst) <= safe_bytes + 4096,
            "prompt exceeded safe proactive chunk limit"
        );
    }

    #[tokio::test]
    async fn length_truncated_compaction_summary_preserves_complete_lines() {
        let provider = CountingSummaryProvider {
            calls: AtomicUsize::new(0),
            max_prompt_bytes: AtomicUsize::new(0),
            stop_reason: StopReason::Length,
            reply: "## Primary Request and Intent\n- Fixed context compaction budgeting in src/session/compaction.rs\n- Partial trailing line cut off mid-wo".to_string(),
        };

        let summary = call_summarizer(
            &provider,
            &test_model(64_000),
            None,
            "Summarize".to_string(),
            2048,
            CancellationToken::new(),
        )
        .await
        .unwrap();

        assert!(summary.contains("Fixed context compaction budgeting"));
        assert!(!summary.contains("mid-wo"));
    }
}
