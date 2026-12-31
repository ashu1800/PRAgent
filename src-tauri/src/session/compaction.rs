use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures::stream::{self, StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::config::models::ResolvedModel;
use crate::config::settings::{PiSettings, ThinkingBudgets, ThinkingLevel};
use crate::error::{AppError, AppResult};
use crate::llm::{
    is_context_overflow_error, is_transport_failure_message, AgentMessage, AssistantContentPart,
    LlmProvider, LlmRequest, LlmStreamEvent, StopReason, TokenUsage, ToolDefinition,
    ToolResultContentPart, UserContentPart,
};
use crate::session::manager::{
    bash_execution_to_user_message, estimate_msg_chars, estimate_text_equiv_chars, SessionManager,
};
use crate::session::schema::{
    user_prompt_body, AuxiliaryUsage, CompactionDetails, MessageSource, SessionHeader, SessionLine,
    SessionPayload,
};

#[derive(Default)]
struct AggregatedUsage {
    usage: TokenUsage,
    request_count: u32,
}

type SharedUsageAccumulator = Arc<Mutex<AggregatedUsage>>;

/// 实时压缩进度快照；供自动/手动压缩流式上报，不含摘要正文或凭据。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompactionProgressInfo {
    /// "preparing" | "summarizing" | "splitting" | "merging" | "committing"
    pub phase: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_before: Option<u32>,
    pub round: u32,
    pub completed_chunks: u32,
    pub total_chunks: u32,
    #[serde(default)]
    pub received_chars: usize,
    #[serde(default)]
    pub request_count: u32,
    #[serde(default)]
    pub split_count: u32,
}

pub type CompactionProgressCallback = Arc<dyn Fn(CompactionProgressInfo) + Send + Sync>;

struct CompactionTracker {
    reason: String,
    model: Option<String>,
    tokens_before: Option<u32>,
    round: AtomicU32,
    completed_chunks: AtomicU32,
    total_chunks: AtomicU32,
    received_chars: AtomicUsize,
    request_count: AtomicU32,
    split_count: AtomicU32,
    phase: Mutex<String>,
    last_delta_emit: Mutex<Option<Instant>>,
    callback: CompactionProgressCallback,
}

impl CompactionTracker {
    fn new(
        reason: &str,
        model: Option<String>,
        tokens_before: Option<u32>,
        callback: CompactionProgressCallback,
    ) -> Arc<Self> {
        Arc::new(Self {
            reason: reason.to_string(),
            model,
            tokens_before,
            round: AtomicU32::new(1),
            completed_chunks: AtomicU32::new(0),
            total_chunks: AtomicU32::new(0),
            received_chars: AtomicUsize::new(0),
            request_count: AtomicU32::new(0),
            split_count: AtomicU32::new(0),
            phase: Mutex::new("summarizing".to_string()),
            last_delta_emit: Mutex::new(None),
            callback,
        })
    }

    fn emit(&self, phase: &str) {
        {
            let mut cur = self.phase.lock().unwrap_or_else(|e| e.into_inner());
            *cur = phase.to_string();
        }
        self.emit_current();
    }

    fn emit_current(&self) {
        let phase = self.phase.lock().unwrap_or_else(|e| e.into_inner()).clone();
        (self.callback)(CompactionProgressInfo {
            phase,
            reason: self.reason.clone(),
            model: self.model.clone(),
            tokens_before: self.tokens_before,
            round: self.round.load(Ordering::Relaxed),
            completed_chunks: self.completed_chunks.load(Ordering::Relaxed),
            total_chunks: self.total_chunks.load(Ordering::Relaxed),
            received_chars: self.received_chars.load(Ordering::Relaxed),
            request_count: self.request_count.load(Ordering::Relaxed),
            split_count: self.split_count.load(Ordering::Relaxed),
        });
    }

    fn set_round(&self, round: u32, total_chunks: usize, phase: &str) {
        self.round.store(round, Ordering::Relaxed);
        self.completed_chunks.store(0, Ordering::Relaxed);
        self.total_chunks.store(
            u32::try_from(total_chunks).unwrap_or(u32::MAX),
            Ordering::Relaxed,
        );
        self.emit(phase);
    }

    fn on_request_started(&self) {
        self.request_count.fetch_add(1, Ordering::Relaxed);
    }

    fn on_delta_chars(&self, delta_chars: usize) {
        if delta_chars == 0 {
            return;
        }
        self.received_chars
            .fetch_add(delta_chars, Ordering::Relaxed);
        let should_emit = {
            let mut last = self
                .last_delta_emit
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            match *last {
                None => {
                    *last = Some(Instant::now());
                    true
                }
                Some(prev) if prev.elapsed() >= Duration::from_millis(450) => {
                    *last = Some(Instant::now());
                    true
                }
                Some(_) => false,
            }
        };
        if should_emit {
            self.emit_current();
        }
    }

    fn on_chunk_complete(&self) {
        self.completed_chunks.fetch_add(1, Ordering::Relaxed);
        let phase = if self.round.load(Ordering::Relaxed) > 1 {
            "merging"
        } else {
            "summarizing"
        };
        self.emit(phase);
    }

    fn on_chunk_split(&self) {
        self.total_chunks.fetch_add(1, Ordering::Relaxed);
        self.split_count.fetch_add(1, Ordering::Relaxed);
        self.emit("splitting");
    }
}

fn record_usage(accumulator: &SharedUsageAccumulator, usage: Option<TokenUsage>) {
    let Some(mut usage) = usage else {
        return;
    };
    // 各服务商的 totalTokens 可能为 0，必须逐请求补齐后再累加。
    usage.total_tokens = usage.effective_total();
    if usage.total_tokens == 0 {
        return;
    }
    let mut aggregate = accumulator
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if aggregate.request_count == 0 {
        aggregate.usage = usage;
    } else {
        aggregate.usage.input = aggregate.usage.input.saturating_add(usage.input);
        aggregate.usage.output = aggregate.usage.output.saturating_add(usage.output);
        aggregate.usage.cache_read = aggregate.usage.cache_read.saturating_add(usage.cache_read);
        aggregate.usage.cache_write = aggregate
            .usage
            .cache_write
            .saturating_add(usage.cache_write);
        aggregate.usage.total_tokens = aggregate
            .usage
            .total_tokens
            .saturating_add(usage.total_tokens);
        // Aggregate durations/TTFTs are not meaningful for concurrent summary requests.
        aggregate.usage.duration_ms = None;
        aggregate.usage.ttft_ms = None;
    }
    aggregate.request_count = aggregate.request_count.saturating_add(1);
}

fn take_usage(accumulator: &SharedUsageAccumulator) -> Option<(TokenUsage, u32)> {
    let aggregate = accumulator
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let usage = &aggregate.usage;
    let has_tokens = usage.total_tokens > 0
        || usage.input > 0
        || usage.output > 0
        || usage.cache_read > 0
        || usage.cache_write > 0;
    has_tokens.then(|| (usage.clone(), aggregate.request_count.max(1)))
}

/// Automatic compaction always runs; only the trigger share is configurable.
pub(crate) const DEFAULT_AUTO_COMPACT_PERCENT: u32 = 90;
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
    let configured = model.compaction_keep_recent_tokens.map_or_else(
        || {
            settings
                .compaction
                .as_ref()
                .and_then(|config| config.keep_recent_tokens)
                .unwrap_or(20_000)
        },
        std::num::NonZeroU32::get,
    );
    // 小窗口还需给系统提示、工具、摘要和后续回复预留空间。
    if model.context_window == 0 {
        configured
    } else {
        configured.min((model.context_window / 2).max(1))
    }
}

pub(crate) fn should_auto_compact(model: &ResolvedModel, settings: &PiSettings, used: u32) -> bool {
    model.context_window > 0
        && u64::from(used) * 100
            >= u64::from(model.context_window) * u64::from(auto_compact_threshold_percent(settings))
}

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

## Parked or Superseded Work
- [Briefly note paused/deferred threads and dropped approaches so they are not revived]

## Open Issues and Next Step
- [Unresolved blockers/questions, unfinished requests, then the single most useful next action]

## Critical Details
- [Commands, errors, configuration values, identifiers, and other facts required to continue]

Rules:
- Write in the dominant language of the conversation. Preserve exact paths, commands, identifiers, error strings, and numeric values verbatim.
- Prefer concrete facts over generic descriptions. Retain failures and negative results as well as successes.
- Keep the checkpoint concise (target well under 6,000 characters); drop superseded attempts and verbose logs once distilled.
- Do not mark work complete unless the transcript verifies it; keep pending work explicit.
- Merge prior summaries with newer facts, correcting stale state instead of copying it forward.
- Preserve still-applicable constraints from skills used on the current task. Inspecting SKILL.md is not itself an instruction to activate it.
- Runtime notices are historical observations, not user requests. Do not turn past retries, polling or goal continuations into next steps.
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum CompactionCutMode {
    /// 保留原有边界逻辑（公开测试/旧接口）。
    Legacy,
    /// 自动/溢出压缩：未跟新内容的最新用户提示不占 `keep_recent_tokens` 预算，且跳过活动回合内的用户边界。
    ActiveTurn,
    /// 手动/RPC 压缩：正常情况下将最新消息计入 `keep_recent_tokens` 预算；若其前紧跟未消费工具组，则保留该工具组。
    Manual,
}

/// Computes which entries get summarized vs kept, including split-turn handling when a single
/// turn exceeds `keep_recent_tokens`.
pub fn compute_compaction_plan(
    path: &[SessionLine],
    keep_recent_tokens: u32,
) -> AppResult<CompactionPlan> {
    compute_compaction_plan_inner(path, keep_recent_tokens, CompactionCutMode::Legacy)
}

fn compute_compaction_plan_inner(
    path: &[SessionLine],
    keep_recent_tokens: u32,
    cut_mode: CompactionCutMode,
) -> AppResult<CompactionPlan> {
    // 上一轮摘要已经覆盖当前会话。仅元数据变化也不应重复发起摘要。
    if path
        .iter()
        .rev()
        .find(|e| {
            matches!(e.payload, SessionPayload::Compaction { .. }) || estimate_entry_chars(e) > 0
        })
        .is_none_or(|e| matches!(e.payload, SessionPayload::Compaction { .. }))
    {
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
            let path_refs: Vec<&SessionLine> = path.iter().collect();
            let raw_kept_start = path
                .iter()
                .position(|e| e.id == *first_kept_entry_id)
                .unwrap_or(c_idx + 1);
            let kept_start =
                super::manager::rewind_boundary_for_tool_pair(&path_refs, c_idx, raw_kept_start);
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

    let cut_idx = match cut_mode {
        CompactionCutMode::Legacy => find_cut_index_in_active(&active_entries, keep_recent_tokens),
        CompactionCutMode::ActiveTurn => {
            find_compaction_cut_index_with_mode(&active_entries, keep_recent_tokens, true)
        }
        CompactionCutMode::Manual => {
            find_compaction_cut_index_with_mode(&active_entries, keep_recent_tokens, false)
        }
    };
    if !active_entries[..cut_idx]
        .iter()
        .any(|e| estimate_entry_chars(e) > 0)
    {
        return Err(AppError::Session(
            "Conversation is too short to compact".to_string(),
        ));
    }

    let first_kept_entry_id = active_entries[cut_idx].id.clone();

    let is_turn_start = is_real_user_prompt_entry(&active_entries[cut_idx])
        || matches!(
            active_entries[cut_idx].payload,
            SessionPayload::BashExecution { .. }
        );

    let mut is_split_turn = false;
    let (history_entries, turn_prefix_entries) = if !is_turn_start {
        if let Some(turn_start) = find_active_turn_start(&active_entries[..cut_idx]) {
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
    pub prepared_leaf_id: Option<String>,
}

pub struct ComputedCompactionSummary {
    pub summary: String,
    pub first_kept_entry_id: String,
    pub tokens_before: u32,
    pub details: CompactionDetails,
    pub prepared_leaf_id: Option<String>,
    pub usage: Option<AuxiliaryUsage>,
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

fn is_real_user_prompt_entry(entry: &SessionLine) -> bool {
    match &entry.payload {
        SessionPayload::Message {
            message: AgentMessage::User { content, .. },
        }
        | SessionPayload::SubagentMessage {
            message: AgentMessage::User { content, .. },
            ..
        } => user_prompt_body(content).is_some_and(|text| !text.trim().is_empty()),
        _ => false,
    }
}

fn find_active_turn_start(entries: &[SessionLine]) -> Option<usize> {
    let start = entries
        .iter()
        .rposition(|entry| entry.payload.is_final_reply())
        .map_or(0, |idx| idx + 1);
    entries[start..]
        .iter()
        .position(is_real_user_prompt_entry)
        .map(|idx| start + idx)
}

fn find_task_start_id(path: &[SessionLine], header: &SessionHeader) -> Option<String> {
    let start = path
        .iter()
        .rposition(|entry| {
            entry.payload.is_final_reply()
                || matches!(entry.payload, SessionPayload::SubagentDescriptor { .. })
        })
        .map_or(0, |idx| idx + 1);
    path[start..].iter().find_map(|entry| {
        let is_current_prompt = match &entry.payload {
            SessionPayload::Message {
                message: AgentMessage::User { content, .. },
            } if header.origin.as_deref() != Some("subagent") => {
                user_prompt_body(content).is_some_and(|text| !text.trim().is_empty())
            }
            SessionPayload::SubagentMessage {
                message: AgentMessage::User { content, .. },
                source:
                    MessageSource::AgentMessage {
                        sender_session_id, ..
                    },
            } if header.origin.as_deref() == Some("subagent")
                && header.parent_session.as_ref() == Some(sender_session_id) =>
            {
                user_prompt_body(content).is_some_and(|text| !text.trim().is_empty())
            }
            _ => false,
        };
        is_current_prompt.then(|| entry.id.clone())
    })
}

pub fn prepare_compaction_job(
    mgr: &SessionManager,
    keep_recent_tokens: u32,
) -> AppResult<PreparedCompactionJob> {
    prepare_compaction_job_inner(mgr, keep_recent_tokens, CompactionCutMode::Legacy)
}

pub(crate) fn prepare_compaction_job_for_active_turn(
    mgr: &SessionManager,
    keep_recent_tokens: u32,
) -> AppResult<PreparedCompactionJob> {
    prepare_compaction_job_inner(mgr, keep_recent_tokens, CompactionCutMode::ActiveTurn)
}

pub(crate) fn prepare_compaction_job_for_manual(
    mgr: &SessionManager,
    keep_recent_tokens: u32,
) -> AppResult<PreparedCompactionJob> {
    prepare_compaction_job_inner(mgr, keep_recent_tokens, CompactionCutMode::Manual)
}

fn prepare_compaction_job_inner(
    mgr: &SessionManager,
    keep_recent_tokens: u32,
    cut_mode: CompactionCutMode,
) -> AppResult<PreparedCompactionJob> {
    let path: Vec<SessionLine> = mgr.active_path_entries().into_iter().cloned().collect();
    let plan = compute_compaction_plan_inner(&path, keep_recent_tokens, cut_mode)?;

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
        // 每次都从当前活动分支重新锚定。旧摘要里的 ID 只在兼容读取时作为
        // fallback，不能在新任务已经结束后无条件继承并再次注入旧任务。
        task_start_id: find_task_start_id(&path, &mgr.header),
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
    execute_compaction_job_with_progress(
        job,
        provider,
        model,
        api_key,
        custom_instructions,
        cancel,
        "manual",
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn execute_compaction_job_with_progress(
    job: PreparedCompactionJob,
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    custom_instructions: Option<&str>,
    cancel: CancellationToken,
    reason: &str,
    on_progress: Option<CompactionProgressCallback>,
) -> AppResult<ComputedCompactionSummary> {
    let mut history_prompt = COMPACTION_PROMPT.to_owned();
    if let Some(extra) = custom_instructions.filter(|extra| !extra.trim().is_empty()) {
        history_prompt.push_str("\n\nAdditional focus instructions: ");
        history_prompt.push_str(extra);
    }

    // 同一次请求合并旧摘要、历史和当前轮前缀，避免分别总结时重复计费或丢失进度。
    let mut transcript = job.history_transcript;
    if !job.prefix_transcript.trim().is_empty() {
        history_prompt.push_str(
            "\nInclude the ongoing turn's goal, steps already tried and open state before the retained messages.",
        );
        transcript.push_str("\n\n[Current Ongoing Turn (Earlier Steps)]\n");
        transcript.push_str(&job.prefix_transcript);
    }
    let usage_accumulator = Arc::new(Mutex::new(AggregatedUsage::default()));
    let tracker = on_progress.map(|cb| {
        CompactionTracker::new(reason, Some(model.id.clone()), Some(job.tokens_before), cb)
    });
    let summary = summarize_transcript_with_progress(
        provider,
        model,
        api_key,
        &history_prompt,
        "conversation",
        &transcript,
        cancel,
        Some(Arc::clone(&usage_accumulator)),
        tracker,
    )
    .await?;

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
        usage: take_usage(&usage_accumulator).map(|(usage, request_count)| AuxiliaryUsage {
            kind: "compaction".to_string(),
            provider: model.provider.clone(),
            model: model.id.clone(),
            usage,
            request_count,
        }),
    })
}

/// 候选压缩提交校验所复用的真实请求投影参数。
pub(crate) struct CompactionValidation<'a> {
    pub settings: &'a PiSettings,
    pub context_window: u32,
    /// 当前对话模型的最大输出预算（未知时传 0）。
    pub max_output_tokens: u32,
    /// 真实发送的 system prompt；为空时按当前会话工作区构造基础提示词。
    pub system_prompt: Option<&'a str>,
    /// 真实发送的工具定义；为空时按设置构造默认工具集。
    pub tools: Option<&'a [ToolDefinition]>,
    /// 当前对话模型，用于执行与发送端一致的推理内容过滤。
    pub model: Option<&'a ResolvedModel>,
    /// 是否恢复压缩前的 todo 快照及缺失提醒。
    pub todo_enabled: bool,
    /// 当前请求的 smart-context 投影（只读复用，无副作用）。
    pub smart_context: Option<&'a crate::context::SmartContext>,
    pub skills: &'a [crate::resources::skills::SkillInfo],
    /// 是否与 turn_index == 1 重试一样剔除末尾失败的助手残片。
    pub drop_trailing_error_assistant: bool,
    /// 追加到请求副本的临时提醒（timeline / plugin 提醒）。
    pub transient_reminders: &'a [String],
    /// 请求级插件提醒。
    pub plugin_request_reminder: Option<&'a str>,
    /// 显式 `agent_dir` 覆盖，确保 shadow 可用性检查与真实运行目录一致。
    pub agent_dir_override: Option<&'a std::path::Path>,
}

impl<'a> CompactionValidation<'a> {
    pub(crate) fn basic(settings: &'a PiSettings, context_window: u32) -> Self {
        Self {
            settings,
            context_window,
            max_output_tokens: 0,
            system_prompt: None,
            tools: None,
            model: None,
            todo_enabled: false,
            smart_context: None,
            skills: &[],
            drop_trailing_error_assistant: false,
            transient_reminders: &[],
            plugin_request_reminder: None,
            agent_dir_override: None,
        }
    }
}

pub fn commit_compaction_summary(
    mgr: &mut SessionManager,
    computed: ComputedCompactionSummary,
) -> AppResult<CompactionOutput> {
    commit_compaction_summary_inner(mgr, computed, None)
}

pub fn commit_compaction_summary_checked(
    mgr: &mut SessionManager,
    computed: ComputedCompactionSummary,
    settings: &PiSettings,
    context_window: u32,
) -> AppResult<CompactionOutput> {
    let validation = CompactionValidation::basic(settings, context_window);
    commit_compaction_summary_inner(mgr, computed, Some(&validation))
}

pub(crate) fn commit_compaction_summary_with_validation(
    mgr: &mut SessionManager,
    computed: ComputedCompactionSummary,
    validation: &CompactionValidation<'_>,
) -> AppResult<CompactionOutput> {
    commit_compaction_summary_inner(mgr, computed, Some(validation))
}

fn commit_compaction_summary_inner(
    mgr: &mut SessionManager,
    computed: ComputedCompactionSummary,
    validation: Option<&CompactionValidation<'_>>,
) -> AppResult<CompactionOutput> {
    // 允许摘要生成期间的标注或改名，但不能覆盖已切换的历史或另一份摘要。
    let path = mgr.active_path_entries();
    let valid = path
        .iter()
        .position(|line| Some(&line.id) == computed.prepared_leaf_id.as_ref())
        .is_some_and(|leaf| {
            path[..=leaf]
                .iter()
                .any(|line| line.id == computed.first_kept_entry_id)
                && path[leaf + 1..].iter().all(|line| {
                    !matches!(
                        line.payload,
                        SessionPayload::Message { .. }
                            | SessionPayload::SubagentMessage { .. }
                            | SessionPayload::BashExecution { .. }
                            | SessionPayload::Compaction { .. }
                            | SessionPayload::BranchSummary { .. }
                    )
                })
        });
    if !valid {
        return Err(AppError::Session(
            "active history changed during compaction; retry".to_string(),
        ));
    }
    // 同批写入用量和摘要，保持摘要条目为活动叶，防止只写入其中一项。
    let mut payloads = Vec::with_capacity(2);
    if let Some(usage) = computed.usage.clone() {
        payloads.push(SessionPayload::AuxiliaryUsage(usage));
    }
    payloads.push(SessionPayload::Compaction {
        summary: computed.summary.clone(),
        first_kept_entry_id: computed.first_kept_entry_id.clone(),
        tokens_before: computed.tokens_before,
        details: Some(computed.details.clone()),
    });
    if let Some(validation) = validation {
        validate_compaction_candidate(mgr, &payloads, validation)?;
    }
    let appended = mgr
        .append_payloads_batch(payloads)?
        .pop()
        .expect("compaction payload is always present");

    Ok(CompactionOutput {
        entry_id: appended.id,
        summary: computed.summary,
        first_kept_entry_id: computed.first_kept_entry_id,
        tokens_before: computed.tokens_before,
    })
}

/// 估算在预留输出预算和安全余量后，真实请求允许占用的最大输入 token 数。
/// 当 `context_window == 0`（未配置窗口）时返回 `None`，仅要求压缩后确实变小。
fn effective_input_budget(context_window: u32, max_output_tokens: u32) -> Option<u32> {
    if context_window == 0 {
        return None;
    }
    let output_reserve = max_output_tokens.min(context_window / 2);
    let safety_margin = (context_window / 20).min(2_048);
    Some(
        context_window
            .saturating_sub(output_reserve)
            .saturating_sub(safety_margin)
            .max(1),
    )
}

fn validate_compaction_candidate(
    mgr: &SessionManager,
    payloads: &[SessionPayload],
    validation: &CompactionValidation<'_>,
) -> AppResult<()> {
    let before = estimated_request_tokens(mgr, validation);
    let mut candidate = mgr.clone();
    candidate.persist = false;
    candidate.file_path = std::path::PathBuf::new();
    candidate.append_payloads_batch(payloads.to_vec())?;
    let after = estimated_request_tokens(&candidate, validation);
    let input_budget =
        effective_input_budget(validation.context_window, validation.max_output_tokens);
    tracing::debug!(
        before,
        after,
        context_window = validation.context_window,
        max_output_tokens = validation.max_output_tokens,
        ?input_budget,
        "Validated compaction candidate"
    );
    if after >= before {
        return Err(AppError::Session(format!(
            "Compaction did not reduce the request (before {before}, after {after} tokens)"
        )));
    }
    if let Some(budget) = input_budget {
        if after > budget {
            return Err(AppError::Session(format!(
                "Compacted request still exceeds the safe input budget ({after}/{budget} tokens for window {})",
                validation.context_window
            )));
        }
    }
    Ok(())
}

/// 按与真实发送端等价的纯计算投影估算完整请求 token（含全部消息正文，忽略旧 usage）。
fn estimated_request_tokens(mgr: &SessionManager, validation: &CompactionValidation<'_>) -> u32 {
    let mut built =
        mgr.build_llm_context_for_preview(validation.settings, validation.agent_dir_override);
    if validation.todo_enabled {
        built.restore_compacted_todos();
    }
    if let Some(smart) = validation.smart_context {
        if smart.has_results() {
            smart.project(&mut built);
        }
    }
    // 手动压缩没有运行器的缓存。目录与恢复提示必须使用同一份受信任、已启用的技能列表。
    let manual_skills;
    let manual_prompt;
    let (system_prompt, skills) = match validation.system_prompt {
        Some(prompt) => (prompt, validation.skills),
        None => {
            let paths =
                crate::config::paths::PiPaths::resolve_with_dir(validation.agent_dir_override);
            let cwd = std::path::Path::new(&mgr.header.cwd);
            manual_skills = crate::resources::skills::discover_skills_with_paths(&paths, cwd);
            manual_prompt = crate::agent::system_prompt::build_system_prompt_with_skills(
                &paths,
                cwd,
                crate::agent::system_prompt::SystemPromptOptions {
                    shell_override: validation.settings.shell_path.as_deref(),
                    interactive_desktop: true,
                    ..Default::default()
                },
                &manual_skills,
                "",
            );
            (manual_prompt.as_str(), manual_skills.as_slice())
        }
    };
    built.project_skills(skills);
    let compacted_refs = validation
        .smart_context
        .and_then(|smart| smart.compacted_refs_reminder(&built));
    let mut req_messages = built.llm_messages;
    if validation.drop_trailing_error_assistant {
        while matches!(
            req_messages.last(),
            Some(AgentMessage::Assistant {
                stop_reason: Some(StopReason::Error),
                ..
            })
        ) {
            req_messages.pop();
        }
    }
    if let Some(model) = validation.model {
        crate::agent::runner::strip_foreign_reasoning(&mut req_messages, model);
    }
    let combined_reminder = {
        let mut parts = Vec::new();
        for reminder in validation.transient_reminders {
            let trimmed = reminder.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed.to_string());
            }
        }
        if validation.todo_enabled && built.todo_result_missing {
            parts.push(format!(
                "Saved todoList (tool result missing): {}",
                serde_json::json!({ "todos": &built.todo_list })
            ));
        }
        if let Some(refs) = compacted_refs {
            parts.push(refs);
        }
        (!parts.is_empty()).then(|| parts.join("\n\n"))
    };
    if let Some(reminder) = crate::agent::system_prompt::build_transient_mode_reminder_with_timeline(
        built.plan_mode,
        built.goal_state.as_ref(),
        combined_reminder.as_deref(),
    ) {
        crate::agent::runner::append_transient_user_reminder(&mut req_messages, reminder);
    }
    if let Some(plugin_req) = validation
        .plugin_request_reminder
        .filter(|text| !text.is_empty())
    {
        crate::agent::runner::append_transient_user_reminder(
            &mut req_messages,
            plugin_req.to_string(),
        );
    }
    let owned_tools;
    let tools = match validation.tools {
        Some(tools) => tools,
        None => {
            owned_tools = crate::tools::tool_definitions_for_selection(
                validation.settings.default_tools.as_deref(),
                true,
            );
            &owned_tools
        }
    };
    let (system_tokens, tools_tokens) =
        super::manager::estimate_prompt_and_tools(system_prompt, tools);
    system_tokens
        .saturating_add(tools_tokens)
        .saturating_add(super::manager::estimate_content_tokens(&req_messages))
}

#[allow(clippy::too_many_arguments)]
pub async fn run_compaction(
    mgr: &mut SessionManager,
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    keep_recent_tokens: u32,
    custom_instructions: Option<&str>,
    cancel: CancellationToken,
    settings: &PiSettings,
    context_window: u32,
    max_output_tokens: u32,
    session_model: Option<&ResolvedModel>,
    agent_dir_override: Option<&std::path::Path>,
) -> AppResult<CompactionOutput> {
    let job = prepare_compaction_job_for_manual(mgr, keep_recent_tokens)?;
    let computed =
        execute_compaction_job(job, provider, model, api_key, custom_instructions, cancel).await?;
    let validation = CompactionValidation {
        settings,
        context_window,
        max_output_tokens,
        system_prompt: None,
        tools: None,
        model: session_model,
        todo_enabled: mgr.header.origin.as_deref() != Some("subagent"),
        smart_context: None,
        skills: &[],
        drop_trailing_error_assistant: false,
        transient_reminders: &[],
        plugin_request_reminder: None,
        agent_dir_override,
    };
    commit_compaction_summary_with_validation(mgr, computed, &validation)
}

pub async fn run_branch_summary(
    abandoned_entries: &[SessionLine],
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    cancel: CancellationToken,
) -> AppResult<(String, CompactionDetails, Option<AuxiliaryUsage>)> {
    let (transcript, details, _) = serialize_segment_for_summary(abandoned_entries);
    if transcript.trim().is_empty() {
        return Ok((
            "No significant context in abandoned branch.".to_string(),
            details,
            None,
        ));
    }
    let safe_branch = transcript.replace("</abandoned_branch>", "</_abandoned_branch>");
    let prompt_text = format!(
        "Summarize what was explored, decided, and changed in this abandoned conversation branch so the active branch stays informed:\n\n{COMPACTION_PROMPT}\n\n<abandoned_branch>\n{safe_branch}\n</abandoned_branch>"
    );
    let usage_accumulator = Arc::new(Mutex::new(AggregatedUsage::default()));
    let summary = call_summarizer_with_usage(
        provider,
        model,
        api_key,
        prompt_text,
        4096,
        cancel,
        Some(Arc::clone(&usage_accumulator)),
    )
    .await?;
    Ok((
        summary,
        details,
        take_usage(&usage_accumulator).map(|(usage, request_count)| AuxiliaryUsage {
            kind: "branch_summary".to_string(),
            provider: model.provider.clone(),
            model: model.id.clone(),
            usage,
            request_count,
        }),
    ))
}

pub async fn complete_text_once(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    system_prompt: &str,
    prompt_text: String,
    max_tokens: u32,
    cancel: CancellationToken,
) -> AppResult<(String, Option<TokenUsage>)> {
    complete_text_attempt(
        provider,
        model,
        api_key,
        system_prompt,
        prompt_text,
        max_tokens,
        cancel,
    )
    .await
    .map_err(|failure| failure.error)?
    .into_text(false)
}

// 单次请求保留供应商的重试提示，是否重发由调用方决定。
#[derive(Debug)]
pub(crate) struct TextRequestError {
    pub error: AppError,
    pub status: Option<u16>,
    pub retryable: bool,
    pub retry_after_ms: Option<u64>,
}

impl From<AppError> for TextRequestError {
    fn from(error: AppError) -> Self {
        let retryable = match &error {
            AppError::Http(e) => e.is_timeout() || e.is_connect() || e.is_request() || e.is_body(),
            AppError::Llm(message) => is_transport_failure_message(message),
            _ => false,
        };
        Self {
            error,
            status: None,
            retryable,
            retry_after_ms: None,
        }
    }
}

// 保留正常结束和达到输出上限时的原文，由调用方按用途判断内容是否可用。
pub(crate) struct TextResponse {
    pub text: String,
    pub truncated: bool,
    pub(crate) requested_tool: bool,
    pub(crate) usage: Option<TokenUsage>,
}

pub(crate) async fn complete_text_attempt(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    system_prompt: &str,
    prompt_text: String,
    max_tokens: u32,
    cancel: CancellationToken,
) -> Result<TextResponse, TextRequestError> {
    complete_text_attempt_with_progress(
        provider,
        model,
        api_key,
        system_prompt,
        prompt_text,
        max_tokens,
        cancel,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn complete_text_attempt_with_progress(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    system_prompt: &str,
    prompt_text: String,
    max_tokens: u32,
    cancel: CancellationToken,
    on_delta_chars: Option<&(dyn Fn(usize) + Send + Sync)>,
) -> Result<TextResponse, TextRequestError> {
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
        desktop_task: false,
        max_tokens_override: Some(max_tokens),
        extra_headers: HashMap::new(),
        session_id: None,
    };

    provider.stream(req, tx, cancel).await?;

    let mut output = String::new();
    let mut usage = None;
    let mut requested_tool = false;
    while let Some(ev) = rx.recv().await {
        match ev {
            LlmStreamEvent::ToolCallStart { .. } => requested_tool = true,
            LlmStreamEvent::TextDelta { delta, .. } => {
                if let Some(cb) = on_delta_chars {
                    cb(delta.chars().count());
                }
                output.push_str(&delta);
            }
            LlmStreamEvent::Error {
                message,
                retryable,
                retry_after_ms,
            } => {
                return Err(TextRequestError {
                    status: None,
                    retryable: retryable || is_transport_failure_message(&message),
                    error: AppError::Llm(message),
                    retry_after_ms,
                });
            }
            LlmStreamEvent::HttpError {
                message,
                retryable,
                retry_after_ms,
                status,
            } => {
                return Err(TextRequestError {
                    error: AppError::Llm(message),
                    status: Some(status),
                    retryable,
                    retry_after_ms,
                });
            }
            LlmStreamEvent::Usage(current_usage) => usage = Some(current_usage),
            LlmStreamEvent::Done { stop_reason } => match stop_reason {
                StopReason::Aborted => return Err(AppError::Aborted.into()),
                StopReason::Error => {
                    return Err(AppError::Llm(
                        "Summarizer ended without a successful completion".to_string(),
                    )
                    .into());
                }
                StopReason::Stop | StopReason::ToolUse | StopReason::Length => {
                    return Ok(TextResponse {
                        text: output,
                        truncated: stop_reason == StopReason::Length,
                        requested_tool: requested_tool || stop_reason == StopReason::ToolUse,
                        usage,
                    });
                }
            },
            _ => {}
        }
    }
    Err(AppError::Llm("Summarizer stream ended before completion".to_string()).into())
}

impl TextResponse {
    fn into_text(self, allow_length_truncation: bool) -> AppResult<(String, Option<TokenUsage>)> {
        if self.requested_tool {
            return Err(AppError::Llm(
                "Summarizer requested a tool instead of returning text".to_string(),
            ));
        }
        let output = self.text;
        if self.truncated {
            if !allow_length_truncation || output.trim().chars().count() < 80 {
                return Err(AppError::Llm(
                    "Summarizer output was truncated at the token limit".to_string(),
                ));
            }
            // Keep complete lines generated before the token limit when possible.
            if let Some((prefix, _)) = output.rsplit_once('\n') {
                let prefix = prefix.trim_end();
                if prefix.chars().count() >= 80 {
                    return Ok((prefix.to_string(), self.usage));
                }
            }
            return Err(AppError::Llm(
                "Summarizer output was truncated before a complete line".to_string(),
            ));
        }
        if output.trim().is_empty() {
            return Err(AppError::Llm("Summarizer returned empty text".to_string()));
        }
        Ok((output, self.usage))
    }
}

// 给统一摘要留出余量，输入预分块与请求使用同一输出预算。
fn summary_output_limit(model: &ResolvedModel) -> u32 {
    8_192
        .min(model.max_tokens)
        .min(model.context_window.max(4_096) / 2)
        .max(1)
}

fn transcript_token_budget(model: &ResolvedModel) -> usize {
    let cw = model.context_window.max(4_096);
    let reserved = 1_500_u32.saturating_add(summary_output_limit(model));
    cw.saturating_sub(reserved) as usize
}

fn pre_split_transcript(transcript: &str, token_budget: usize) -> Vec<(Vec<usize>, String)> {
    // 英文和代码可能超过保守分片字节数，估算能放下时仍先尝试一次完整请求。
    // 上游实际报超限时，summarize_chunks 会按原顺序拆分重试。
    let max_bytes = token_budget.saturating_mul(2);
    if transcript.len() <= max_bytes
        || estimate_text_equiv_chars(transcript).div_ceil(4) <= token_budget
    {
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

#[cfg(test)]
async fn summarize_transcript(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    instructions: &str,
    tag: &str,
    transcript: &str,
    cancel: CancellationToken,
) -> AppResult<Option<String>> {
    summarize_transcript_with_progress(
        provider,
        model,
        api_key,
        instructions,
        tag,
        transcript,
        cancel,
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn summarize_transcript_with_progress(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    instructions: &str,
    tag: &str,
    transcript: &str,
    cancel: CancellationToken,
    usage_accumulator: Option<SharedUsageAccumulator>,
    tracker: Option<Arc<CompactionTracker>>,
) -> AppResult<Option<String>> {
    const MIN_CHUNK_BYTES: usize = 1024;
    const MAX_REQUESTS: usize = 128;
    const MAX_CONCURRENT_REQUESTS: usize = 6;

    let transcript = transcript.trim();
    if transcript.is_empty() {
        return Ok(None);
    }
    let final_output_limit = summary_output_limit(model);
    let input_budget = transcript_token_budget(model);
    // 中间摘要的输出预算必须严格小于输入预算的一半，避免小窗口模型在 reduce 阶段发散。
    let intermediate_output_limit = 1536u32.min((input_budget as u32 / 3).max(256));
    let mut summaries = pre_split_transcript(transcript, input_budget);
    let request_count = AtomicUsize::new(0);
    let mut directive = String::new();
    let mut round = 1u32;
    let mut output_limit = if summaries.len() == 1 {
        final_output_limit
    } else {
        intermediate_output_limit
    };

    loop {
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        let prev_len = summaries.len();
        if let Some(t) = &tracker {
            let phase = if round == 1 { "summarizing" } else { "merging" };
            t.set_round(round, prev_len, phase);
        }
        let work = summaries
            .into_iter()
            .map(|(order, text)| SummaryChunk { order, text })
            .collect();
        summaries = summarize_chunks_with_usage(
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
            usage_accumulator.clone(),
            tracker.clone(),
        )
        .await?;
        summaries.sort_by(|left, right| left.0.cmp(&right.0));
        if summaries.len() == 1 {
            return Ok(summaries.pop().map(|(_, summary)| summary));
        }
        // 仅在 reduce 合并轮次检查是否收敛；首次 map 轮次正常输出 1:1 分块摘要。
        if !directive.is_empty()
            && prev_len > 1
            && summaries.len() >= prev_len
            && output_limit == intermediate_output_limit
        {
            return Err(AppError::Llm(
                "Compaction summaries could not be reduced within the model context window".into(),
            ));
        }

        // 按输入 token 预算贪心分组（每组 2..=4 项），避免固定 chunks(4) 在小摘要模型上溢出死循环。
        let mut grouped: Vec<(Vec<usize>, String)> = Vec::new();
        let mut idx_in_all = 0usize;
        let mut cursor = 0usize;
        while cursor < summaries.len() {
            let group_idx = grouped.len();
            let mut group_parts = Vec::new();
            let mut group_tokens = 0usize;
            while cursor < summaries.len() && group_parts.len() < 4 {
                let text = &summaries[cursor].1;
                let est = estimate_text_equiv_chars(text).div_ceil(4) + 16;
                if group_parts.len() >= 2 && group_tokens + est > input_budget {
                    break;
                }
                idx_in_all += 1;
                group_parts.push(format!("[Chronological checkpoint {idx_in_all}]\n{text}"));
                group_tokens += est;
                cursor += 1;
            }
            grouped.push((vec![group_idx], group_parts.join("\n\n")));
        }
        summaries = grouped;
        round = round.saturating_add(1);
        directive = "Merge these chronological checkpoints into one concise, internally consistent handoff. Newer facts override stale ones; preserve unresolved tasks, exact technical details, and verified versus unverified status.".to_string();
        output_limit = if summaries.len() == 1 {
            final_output_limit
        } else {
            intermediate_output_limit
        };
    }
}

#[derive(Clone)]
struct SummaryChunk {
    /// Lexicographic position keeps split chunks and parallel results in source order.
    order: Vec<usize>,
    text: String,
}

#[cfg(test)]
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
    summarize_chunks_with_usage(
        provider,
        model,
        api_key,
        instructions,
        tag,
        directive,
        chunks,
        max_tokens,
        min_chunk_bytes,
        max_requests,
        concurrency,
        request_count,
        cancel,
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn summarize_chunks_with_usage(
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
    usage_accumulator: Option<SharedUsageAccumulator>,
    tracker: Option<Arc<CompactionTracker>>,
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
            let usage_accumulator = usage_accumulator.clone();
            let tracker = tracker.clone();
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
                if let Some(t) = &tracker {
                    t.on_request_started();
                }
                let safe_text = chunk.text.replace(&closing_tag, &escaped_closing_tag);
                let prompt = if directive.is_empty() {
                    format!("{instructions}\n\n<{tag}>\n{safe_text}\n{closing_tag}")
                } else {
                    format!("{instructions}\n\n{directive}\n\n<{tag}>\n{safe_text}\n{closing_tag}")
                };
                let delta_cb = tracker.as_ref().map(|t| {
                    let t = Arc::clone(t);
                    move |chars: usize| t.on_delta_chars(chars)
                });
                let delta_ref = delta_cb
                    .as_ref()
                    .map(|f| f as &(dyn Fn(usize) + Send + Sync));
                match call_summarizer_with_delta(
                    provider,
                    model,
                    api_key,
                    prompt,
                    max_tokens,
                    cancel,
                    usage_accumulator,
                    delta_ref,
                )
                .await
                {
                    Ok(summary) => {
                        if let Some(t) = &tracker {
                            t.on_chunk_complete();
                        }
                        Ok(ChunkAttempt::Complete(chunk.order, summary))
                    }
                    Err(AppError::Llm(message))
                        if chunk.text.len() > min_chunk_bytes
                            && is_context_overflow_error(&message) =>
                    {
                        let (left, right) = split_chunk(&chunk.text);
                        if left.is_empty() || right.is_empty() {
                            return Err(AppError::Llm(message));
                        }
                        if let Some(t) = &tracker {
                            t.on_chunk_split();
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

#[cfg(test)]
async fn call_summarizer(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    prompt_text: String,
    max_tokens: u32,
    cancel: CancellationToken,
) -> AppResult<String> {
    call_summarizer_with_usage(
        provider,
        model,
        api_key,
        prompt_text,
        max_tokens,
        cancel,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn call_summarizer_with_usage(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    prompt_text: String,
    max_tokens: u32,
    cancel: CancellationToken,
    usage_accumulator: Option<SharedUsageAccumulator>,
) -> AppResult<String> {
    call_summarizer_with_delta(
        provider,
        model,
        api_key,
        prompt_text,
        max_tokens,
        cancel,
        usage_accumulator,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn call_summarizer_with_delta(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    prompt_text: String,
    max_tokens: u32,
    cancel: CancellationToken,
    usage_accumulator: Option<SharedUsageAccumulator>,
    on_delta_chars: Option<&(dyn Fn(usize) + Send + Sync)>,
) -> AppResult<String> {
    let (summary, usage) = complete_text_attempt_with_progress(
        provider,
        model,
        api_key,
        "You are a precise technical summarizer for a coding agent.",
        prompt_text,
        max_tokens.min(model.max_tokens).max(1),
        cancel,
        on_delta_chars,
    )
    .await
    .map_err(|failure| failure.error)?
    .into_text(true)?;
    if let Some(accumulator) = usage_accumulator {
        record_usage(&accumulator, usage);
    }
    Ok(summary)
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
        SessionPayload::BranchSummary { summary, .. } => estimate_text_equiv_chars(summary),
        _ => 0,
    }
}

#[cfg(test)]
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

#[cfg(test)]
fn find_compaction_cut_index(entries: &[SessionLine], keep_recent_tokens: u32) -> usize {
    find_compaction_cut_index_with_mode(entries, keep_recent_tokens, true)
}

fn is_host_notice_user_entry(entry: &SessionLine) -> bool {
    match &entry.payload {
        SessionPayload::Message {
            message: AgentMessage::User { content, .. },
        }
        | SessionPayload::SubagentMessage {
            message: AgentMessage::User { content, .. },
            ..
        } => user_prompt_body(content).is_none(),
        _ => false,
    }
}

fn find_compaction_cut_index_with_mode(
    entries: &[SessionLine],
    keep_recent_tokens: u32,
    exclude_last_prompt: bool,
) -> usize {
    let Some(turn_start) = find_active_turn_start(entries) else {
        // 正常终答后或回合内再次压缩时，可能没有活动用户提示，仍须按预算切分历史。
        // 不能把末尾宿主通知当作可保留边界而裁掉未消费的工具组。
        let search_end = entries
            .iter()
            .rposition(|entry| !is_host_notice_user_entry(entry) && estimate_entry_chars(entry) > 0)
            .map_or(entries.len(), |idx| idx + 1);
        return find_cut_index_in_active(&entries[..search_end], keep_recent_tokens);
    };
    let last_prompt = (turn_start + 1..entries.len())
        .rfind(|&idx| is_real_user_prompt_entry(&entries[idx]))
        .unwrap_or(turn_start);
    // 没有真实内容跟在最新用户消息后面时，工具组属于更早的历史；宿主通知不算内容，不能把边界推到通知之后。
    let has_post_prompt_content = entries[last_prompt + 1..].iter().any(|entry| {
        if matches!(
            entry.payload,
            SessionPayload::Message {
                message: AgentMessage::User { .. }
            } | SessionPayload::SubagentMessage {
                message: AgentMessage::User { .. },
                ..
            }
        ) {
            is_real_user_prompt_entry(entry)
        } else {
            estimate_entry_chars(entry) > 0
        }
    });
    if !has_post_prompt_content {
        // 手动/RPC 压缩在末尾没有新提交提示时，正常把末尾消息计入 `keep_recent_tokens`；
        // 但若最新用户消息前面紧跟未消费的工具结果，仍将其视为活动回合内的纠正并保护该工具组。
        let preceding_is_unread_tool_result = entries[..last_prompt]
            .iter()
            .rev()
            .find(|entry| {
                if matches!(
                    entry.payload,
                    SessionPayload::Message {
                        message: AgentMessage::User { .. }
                    } | SessionPayload::SubagentMessage {
                        message: AgentMessage::User { .. },
                        ..
                    }
                ) {
                    is_real_user_prompt_entry(entry)
                } else {
                    estimate_entry_chars(entry) > 0
                }
            })
            .is_some_and(|entry| {
                matches!(
                    entry.payload,
                    SessionPayload::Message {
                        message: AgentMessage::ToolResult { .. }
                    } | SessionPayload::SubagentMessage {
                        message: AgentMessage::ToolResult { .. },
                        ..
                    }
                )
            });
        if !exclude_last_prompt && !preceding_is_unread_tool_result {
            return find_cut_index_in_active(entries, keep_recent_tokens);
        }
        let cut = find_cut_index_in_active(&entries[..last_prompt], keep_recent_tokens);
        if keep_recent_tokens == 0 && !entries[..cut].iter().any(|e| estimate_entry_chars(e) > 0) {
            return last_prompt;
        }
        return cut;
    }

    // 当前活动回合的用户指令必须留在 turn prefix，但其后的工具调用/结果仍可
    // 被压缩。跳过用户消息作为边界候选，避免纠正本身把边界推到未消费工具组之后。
    let cut = turn_start
        + find_cut_index_in_active_filtered(&entries[turn_start..], keep_recent_tokens, true);
    // 零保留预算下，若仅有一条历史消息或一个不可拆分的工具调用组，
    // 整段历史都可摘要，以当前提示作为重试起点。
    if keep_recent_tokens == 0 && !entries[..cut].iter().any(|e| estimate_entry_chars(e) > 0) {
        return turn_start;
    }
    cut
}

fn find_cut_index_in_active(entries: &[SessionLine], keep_recent_tokens: u32) -> usize {
    find_cut_index_in_active_filtered(entries, keep_recent_tokens, false)
}

fn find_cut_index_in_active_filtered(
    entries: &[SessionLine],
    keep_recent_tokens: u32,
    skip_real_user_boundaries: bool,
) -> usize {
    // 预计算各 ToolCall 首次出现的下标，倒序扫描时以 O(N) 维护尚未配对的 ToolResult。
    let mut call_index: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for (idx, entry) in entries.iter().enumerate() {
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
                    call_index.entry(id.as_str()).or_insert(idx);
                }
            }
        }
    }
    // 从最近消息往前累计。预算能容纳全部历史时不强制裁掉一半。
    let mut accumulated = 0usize;
    let mut earliest_required_call: Option<usize> = None;
    let mut next_cut: Option<(usize, bool)> = None;
    for (idx, entry) in entries.iter().enumerate().rev() {
        if let SessionPayload::Message {
            message: AgentMessage::ToolResult { tool_call_id, .. },
        }
        | SessionPayload::SubagentMessage {
            message: AgentMessage::ToolResult { tool_call_id, .. },
            ..
        } = &entry.payload
        {
            if let Some(&owner_idx) = call_index.get(tool_call_id.as_str()) {
                if owner_idx < idx {
                    earliest_required_call =
                        Some(earliest_required_call.map_or(owner_idx, |cur| cur.min(owner_idx)));
                }
            }
        }
        let chars = estimate_entry_chars(entry);
        if chars == 0 {
            continue;
        }
        accumulated = accumulated.saturating_add(chars.div_ceil(4));
        // 工具结果不能单独作为起点。优先取其后最近的可用边界，
        // 若结果位于会话末尾，则继续回溯至对应调用。
        if !matches!(
            &entry.payload,
            SessionPayload::Message {
                message: AgentMessage::ToolResult { .. }
            } | SessionPayload::SubagentMessage {
                message: AgentMessage::ToolResult { .. },
                ..
            }
        ) && !(skip_real_user_boundaries && is_real_user_prompt_entry(entry))
        {
            // 在记录候选边界的瞬间冻结其右侧是否存在跨边界的 ToolResult，
            // 防止随后扫到的更左侧 ToolResult 误伤该候选边界。
            let crosses_pair = earliest_required_call.is_some_and(|owner| owner < idx);
            next_cut = Some((idx, crosses_pair));
        }
        if accumulated >= keep_recent_tokens as usize {
            if let Some((cut, crosses_pair)) = next_cut.take() {
                if !crosses_pair {
                    return cut;
                }
            }
        }
    }
    0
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
                        let source = if is_host_notice_user_entry(e) {
                            // 旧续跑指令及版本号已失效。后台任务通知仍有结果需要交接。
                            if txt.trim_start().starts_with("<goal_continue ") {
                                continue;
                            }
                            "Runtime notice"
                        } else {
                            "User"
                        };
                        out.push_str(&format!(
                            "{source}: {}\n\n",
                            truncate_head_tail(&txt, 32_000)
                        ));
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
                                    if let Some(path) = arguments
                                        .get("file_path")
                                        .or_else(|| arguments.get("path"))
                                        .and_then(|v| v.as_str())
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
                        details,
                        ..
                    } => {
                        if !*is_error {
                            if tool_name == "code_refactor" {
                                if let Some(files) = details
                                    .as_ref()
                                    .and_then(|d| super::file_rewind::edit_details(tool_name, d))
                                {
                                    modified_files.extend(
                                        files
                                            .iter()
                                            .filter_map(|f| f["path"].as_str().map(str::to_owned)),
                                    );
                                }
                            }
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
        task_start_id: None,
    };

    (out, details, (total_chars / 4) as u32)
}

/// 摘要可能漏写当前任务。只补尚未结束的一轮中已越过保留边界的指令，
/// 不移动边界，也不把上次为请求临时补的文字再次送入摘要。
pub(super) fn compacted_task(
    path: &[&SessionLine],
    kept_start: usize,
    header: &super::schema::SessionHeader,
    task_start_id: Option<&str>,
) -> Option<String> {
    use super::schema::{user_prompt_body, MessageSource};

    // 找不到保留条目时不能猜测已摘要的范围。子代理也不能把继承的历史当成自己的任务。
    if kept_start >= path.len() {
        return None;
    }
    let start = task_start_id
        .and_then(|id| path.iter().position(|entry| entry.id == id))
        .filter(|&idx| {
            idx < kept_start
                && !path[idx + 1..kept_start].iter().any(|entry| {
                    entry.payload.is_final_reply()
                        || matches!(entry.payload, SessionPayload::SubagentDescriptor { .. })
                })
        })
        .or_else(|| {
            path.iter()
                .rposition(|entry| {
                    entry.payload.is_final_reply()
                        || matches!(entry.payload, SessionPayload::SubagentDescriptor { .. })
                })
                .map(|idx| idx + 1)
        })
        .unwrap_or(0);
    if start >= kept_start {
        return None;
    }

    let child = header.origin.as_deref() == Some("subagent");
    let mut prompts = Vec::new();
    for entry in &path[start..kept_start] {
        let content = match &entry.payload {
            SessionPayload::Message {
                message: AgentMessage::User { content, .. },
            } if !child => content,
            SessionPayload::SubagentMessage {
                message: AgentMessage::User { content, .. },
                source:
                    MessageSource::AgentMessage {
                        sender_session_id, ..
                    },
            } if child && header.parent_session.as_ref() == Some(sender_session_id) => content,
            _ => continue,
        };
        if let Some(text) = user_prompt_body(content).filter(|s| !s.trim().is_empty()) {
            prompts.push(text);
        }
    }
    let source = if child { "parent agent" } else { "user" };
    let instructions = task_instructions(&prompts)?;
    Some(format!(
        "Instructions from the {source} for the task in progress at compaction (oldest first):\n\
         <task-at-compaction>\n{instructions}\n</task-at-compaction>\n\
         This is context, not a new request. Continue only unfinished work from the retained steps. Later corrections and stop instructions take precedence."
    ))
}

/// 长任务和最新纠正各自保留首尾，短消息用不完的空间让给其他指令。
fn task_instructions(prompts: &[String]) -> Option<String> {
    const LIMIT: usize = 2048;
    let (first, rest) = prompts.split_first()?;
    let Some((last, middle)) = rest.split_last() else {
        return Some(truncate_head_tail(first, LIMIT));
    };
    let first_len = first.chars().take(LIMIT).count();
    let last_len = last.chars().take(LIMIT).count();
    let mut available = LIMIT - 2;
    let mut parts = Vec::new();
    if !middle.is_empty() {
        available -= 2;
        let reserve = first_len.min(LIMIT / 3) + last_len.min(LIMIT / 3);
        let updates = truncate_head_tail(&middle.join("\n\n"), available - reserve);
        available -= updates.chars().count();
        parts.push(updates);
    }
    let first_budget = first_len.min(available - last_len.min(available / 2));
    parts.insert(0, truncate_head_tail(first, first_budget));
    parts.push(truncate_head_tail(last, available - first_budget));
    Some(parts.join("\n\n"))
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
            desktop_profile: Default::default(),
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
    fn exact_model_override_precedes_effective_settings_without_rescaling() {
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
        assert_eq!(keep_recent_tokens(&tiny, &effective), 32);
        assert_eq!(keep_recent_tokens(&no_override, &settings_with_keep(0)), 0);

        let mut small_context = no_override.clone();
        small_context.context_window = 16_000;
        assert_eq!(keep_recent_tokens(&small_context, &defaults), 8_000);
        assert_eq!(keep_recent_tokens(&small_context, &global), 6000);
        let mut uncapped = no_override.clone();
        uncapped.context_window = 0;
        assert_eq!(keep_recent_tokens(&uncapped, &defaults), 20_000);
    }

    #[test]
    fn compaction_commit_allows_new_metadata_when_boundary_remains_active() {
        let cwd = std::env::temp_dir().join(format!("pragent-compaction-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&cwd).unwrap();
        let mut mgr =
            SessionManager::create_in_memory(&cwd, "provider", "model", ThinkingLevel::Off, None)
                .unwrap();
        let kept = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "keep this recent request".to_string(),
                    }],
                    timestamp: 1,
                },
            })
            .unwrap();
        mgr.append_payload(SessionPayload::SessionInfo {
            name: Some("renamed during compaction".to_string()),
        })
        .unwrap();

        let committed = commit_compaction_summary(
            &mut mgr,
            ComputedCompactionSummary {
                summary: "checkpoint".to_string(),
                first_kept_entry_id: kept.id.clone(),
                prepared_leaf_id: Some(kept.id.clone()),
                tokens_before: 500,
                details: CompactionDetails::default(),
                usage: Some(AuxiliaryUsage {
                    kind: "compaction".to_string(),
                    provider: "provider".to_string(),
                    model: "model".to_string(),
                    usage: TokenUsage {
                        input: 120,
                        output: 80,
                        total_tokens: 200,
                        ..Default::default()
                    },
                    request_count: 2,
                }),
            },
        );
        assert!(committed.is_ok());
        assert!(mgr.active_path_entries().iter().any(|entry| matches!(
            entry.payload,
            SessionPayload::AuxiliaryUsage(AuxiliaryUsage {
                request_count: 2,
                ..
            })
        )));

        mgr.active_leaf_id = None;
        let stale = commit_compaction_summary(
            &mut mgr,
            ComputedCompactionSummary {
                summary: "stale checkpoint".to_string(),
                prepared_leaf_id: Some(kept.id.clone()),
                first_kept_entry_id: kept.id,
                tokens_before: 500,
                details: CompactionDetails::default(),
                usage: None,
            },
        );
        assert!(stale.is_err());
        drop(mgr);
        std::fs::remove_dir_all(cwd).unwrap();
    }

    #[test]
    fn compaction_rejects_new_messages_or_another_compaction() {
        let cwd =
            std::env::temp_dir().join(format!("pragent-compact-race-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&cwd).unwrap();
        for add_compaction in [false, true] {
            let mut mgr = SessionManager::create_in_memory(
                &cwd,
                "provider",
                "model",
                ThinkingLevel::Off,
                None,
            )
            .unwrap();
            let kept = mgr
                .append_payload(SessionPayload::Message {
                    message: AgentMessage::User {
                        content: vec![UserContentPart::Text {
                            text: "retained".into(),
                        }],
                        timestamp: 1,
                    },
                })
                .unwrap();
            let computed = ComputedCompactionSummary {
                summary: "stale".into(),
                first_kept_entry_id: kept.id.clone(),
                prepared_leaf_id: Some(kept.id.clone()),
                tokens_before: 100,
                details: CompactionDetails::default(),
                usage: None,
            };
            if add_compaction {
                mgr.append_payload(SessionPayload::Compaction {
                    summary: "newer".into(),
                    first_kept_entry_id: kept.id,
                    tokens_before: 100,
                    details: None,
                })
                .unwrap();
            } else {
                mgr.append_payload(SessionPayload::Message {
                    message: AgentMessage::User {
                        content: vec![UserContentPart::Text {
                            text: "new message".into(),
                        }],
                        timestamp: 2,
                    },
                })
                .unwrap();
            }
            let leaf = mgr.active_leaf_id.clone();
            assert!(commit_compaction_summary(&mut mgr, computed).is_err());
            assert_eq!(mgr.active_leaf_id, leaf);
        }
        std::fs::remove_dir_all(cwd).unwrap();
    }

    #[test]
    fn aggregate_usage_fills_missing_totals_before_summing() {
        let aggregate = Arc::new(Mutex::new(AggregatedUsage::default()));
        record_usage(
            &aggregate,
            Some(TokenUsage {
                input: 10,
                output: 5,
                total_tokens: 15,
                ..Default::default()
            }),
        );
        record_usage(
            &aggregate,
            Some(TokenUsage {
                input: 20,
                output: 5,
                total_tokens: 0,
                ..Default::default()
            }),
        );
        let (usage, count) = take_usage(&aggregate).unwrap();
        assert_eq!((usage.total_tokens, count), (40, 2));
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
    fn threshold_uses_selected_chat_model_even_when_summary_model_is_smaller() {
        use crate::config::models::{resolve_compaction_model, resolve_session_model};
        let catalog: ModelsConfig = serde_json::from_value(json!({"providers": {
            "local": {"models": [{"id":"org/chat", "contextWindow":500000,
                "compactionKeepRecentTokens":42000}]},
            "summary": {"models": [{"id":"small", "contextWindow":32000}]}
        }}))
        .unwrap();
        let providers = build_resolved_providers(&catalog);
        let chat = resolve_session_model(&providers, "local", "org/chat").unwrap();
        let mut settings: PiSettings = serde_json::from_value(json!({"compaction": {
            "modelProvider":"summary", "modelId":"small", "keepRecentTokens":20000
        }}))
        .unwrap();
        let summary = resolve_compaction_model(&providers, &settings, &chat).unwrap();
        assert_eq!(summary.context_window, 32_000);
        assert_eq!(keep_recent_tokens(&chat, &settings), 42_000);
        assert!(!should_auto_compact(&chat, &settings, 449_999));
        assert!(should_auto_compact(&chat, &settings, 450_000));
        settings.compaction.as_mut().unwrap().threshold_percent = Some(81);
        assert!(!should_auto_compact(&chat, &settings, 404_999));
        assert!(should_auto_compact(&chat, &settings, 405_000));
    }

    #[test]
    fn estimate_text_equiv_chars_accounts_for_cjk_without_breaking_ascii() {
        assert_eq!(estimate_text_equiv_chars("hello world"), 11);
        // 4 CJK chars -> 20 equiv chars (5 tokens at /4) instead of 12 bytes (3 tokens).
        assert_eq!(estimate_text_equiv_chars("中文测试"), 20);
    }

    #[test]
    fn cut_respects_recent_budget_and_keeps_tool_results_paired() {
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

        let mut active = entries.clone();
        active.push(SessionLine {
            id: "meta".into(),
            payload: SessionPayload::PlanModeChange { plan_mode: true },
            ..entries[3].clone()
        });
        assert_eq!(find_compaction_cut_index(&active, 0), 1);
        assert_eq!(find_compaction_cut_index(&active[1..], 0), 2);
        assert_eq!(find_compaction_cut_index(&active[1..], 1), 0);

        // 预算内的短历史、刚压缩过的历史都不应再发摘要请求。
        let small_total = vec![
            mk_user("u0", "a".repeat(20_000)),
            mk_user("u1", "b".repeat(20_000)),
            mk_user("u2", "c".repeat(2_000)),
            mk_user("u3", "d".repeat(2_000)),
            mk_user("u4", "e".repeat(2_000)),
            mk_user("u5", "f".repeat(2_000)),
        ];
        assert_eq!(find_cut_index_in_active(&small_total, 25_000), 0);
        assert!(compute_compaction_plan(&small_total, 25_000).is_err());
        assert_eq!(find_cut_index_in_active(&entries[..3], 1), 1);
        let mut compacted = small_total.clone();
        compacted.push(SessionLine {
            id: "checkpoint".into(),
            payload: SessionPayload::Compaction {
                first_kept_entry_id: "u1".into(),
                summary: "summary".into(),
                tokens_before: 12_000,
                details: None,
            },
            ..small_total[0].clone()
        });
        assert!(compute_compaction_plan(&compacted, 1).is_err());
        compacted.push(mk_user("next", "continue".into()));
        assert!(compute_compaction_plan(&compacted, 25_000).is_err());
        assert_eq!(
            compute_compaction_plan(&compacted, 1)
                .unwrap()
                .first_kept_entry_id,
            "next"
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
            let _ = tx.send(LlmStreamEvent::Usage(TokenUsage {
                input: 10,
                output: 3,
                total_tokens: 13,
                ..Default::default()
            }));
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
            desktop_profile: Default::default(),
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
        let usage = out.usage.expect("summarizer usage should be retained");
        assert_eq!(usage.request_count, 1);
        assert_eq!(usage.usage.total_tokens, 13);
    }

    #[test]
    fn summary_budget_reserves_room_for_instructions_and_output() {
        let mut model = test_model(8_192);
        model.max_tokens = 128_000;
        assert_eq!(summary_output_limit(&model), 4_096);
        assert_eq!(transcript_token_budget(&model), 8_192 - 4_096 - 1_500);
        model.context_window = 500_000;
        assert_eq!(summary_output_limit(&model), 8_192);
        assert_eq!(transcript_token_budget(&model), 500_000 - 8_192 - 1_500);
        model.max_tokens = 512;
        assert_eq!(summary_output_limit(&model), 512);
    }

    #[tokio::test]
    async fn large_ascii_history_fitting_summary_window_uses_one_request() {
        let mut model = test_model(500_000);
        model.max_tokens = 128_000;
        let provider = CountingSummaryProvider {
            calls: AtomicUsize::new(0),
            max_prompt_bytes: AtomicUsize::new(0),
            stop_reason: StopReason::Stop,
            reply: "Unified checkpoint".into(),
        };
        let transcript = "User: investigate the previous change.\n".repeat(26_000);
        assert!(transcript.len() > transcript_token_budget(&model) * 2);
        summarize_transcript(
            &provider,
            &model,
            None,
            "instructions",
            "conversation",
            &transcript,
            CancellationToken::new(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
        assert!(provider.max_prompt_bytes.load(Ordering::SeqCst) >= transcript.trim().len());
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
        let safe_bytes = transcript_token_budget(&small_model) * 2;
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
    async fn empty_or_unusable_compaction_output_cannot_replace_history() {
        for (stop_reason, reply) in [
            (StopReason::Stop, "  "),
            (StopReason::Length, ""),
            (StopReason::Length, "partial"),
            (StopReason::ToolUse, "Not a checkpoint"),
            (StopReason::Length, "This is a long line with more than eighty characters but no complete line before truncation"),
        ] {
            let provider = CountingSummaryProvider {
                calls: AtomicUsize::new(0),
                max_prompt_bytes: AtomicUsize::new(0),
                stop_reason,
                reply: reply.into(),
            };
            let result = call_summarizer(
                &provider,
                &test_model(64_000),
                None,
                "Summarize".into(),
                2048,
                CancellationToken::new(),
            )
            .await;
            assert!(result.is_err());
            assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
        }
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

    #[tokio::test]
    async fn compaction_job_reports_progress_with_received_chars_and_chunks() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&events);
        let provider = CountingSummaryProvider {
            calls: AtomicUsize::new(0),
            max_prompt_bytes: AtomicUsize::new(0),
            stop_reason: StopReason::Stop,
            reply: "Compacted summary content".to_string(),
        };
        let job = PreparedCompactionJob {
            plan: CompactionPlan {
                prev_summary: None,
                prev_details: CompactionDetails::default(),
                history_entries: vec![],
                turn_prefix_entries: vec![],
                first_kept_entry_id: "e-keep".to_string(),
                is_split_turn: false,
            },
            history_transcript: "Older conversation transcript".repeat(4),
            prefix_transcript: String::new(),
            tokens_before: 120_000,
            details: CompactionDetails::default(),
            prepared_leaf_id: Some("e-leaf".to_string()),
        };

        let _ = execute_compaction_job_with_progress(
            job,
            &provider,
            &test_model(64_000),
            None,
            None,
            CancellationToken::new(),
            "auto",
            Some(Arc::new(move |info| {
                captured.lock().unwrap().push(info);
            })),
        )
        .await
        .unwrap();

        let recorded = events.lock().unwrap();
        assert!(!recorded.is_empty());
        assert_eq!(recorded[0].phase, "summarizing");
        assert_eq!(recorded[0].reason, "auto");
        assert_eq!(recorded[0].tokens_before, Some(120_000));
        assert!(recorded.iter().any(|ev| ev.received_chars > 0));
        let last = recorded.last().unwrap();
        assert_eq!(last.completed_chunks, last.total_chunks);
    }

    #[test]
    fn candidate_estimation_counts_message_bodies_and_ignores_stale_usage() {
        let cwd =
            std::env::temp_dir().join(format!("pragent-compact-est-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&cwd).unwrap();
        let mut mgr =
            SessionManager::create_in_memory(&cwd, "oai", "m", ThinkingLevel::Off, None).unwrap();
        let settings = PiSettings::default();
        let model = test_model(64_000);
        let empty_validation = CompactionValidation {
            settings: &settings,
            context_window: model.context_window,
            max_output_tokens: model.max_tokens,
            system_prompt: Some("sys"),
            tools: Some(&[]),
            model: Some(&model),
            todo_enabled: true,
            smart_context: None,
            skills: &[],
            drop_trailing_error_assistant: false,
            transient_reminders: &[],
            plugin_request_reminder: None,
            agent_dir_override: Some(&cwd),
        };
        let baseline = estimated_request_tokens(&mgr, &empty_validation);
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "a".repeat(800),
                }],
                timestamp: 1,
            },
        })
        .unwrap();
        // 附带极大历史 usage，验证候选估算只按真实消息正文计数而不复用旧用量。
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::Assistant {
                content: vec![AssistantContentPart::Text {
                    text: "b".repeat(400),
                }],
                api: ApiProtocol::OpenaiCompletions,
                provider: "oai".into(),
                model: "m".into(),
                usage: Some(TokenUsage {
                    input: 50_000,
                    output: 100,
                    total_tokens: 50_100,
                    ..Default::default()
                }),
                stop_reason: Some(StopReason::Stop),
                error_message: None,
                timestamp: 2,
            },
        })
        .unwrap();
        let with_messages = estimated_request_tokens(&mgr, &empty_validation);
        assert!(
            with_messages >= baseline + 250 && with_messages < baseline + 600,
            "baseline={baseline}, with_messages={with_messages}"
        );

        let reminder_vec = vec!["runtime reminder ".repeat(40)];
        let plugin_reminder = "plugin reminder body ".repeat(20);
        let with_reminders = CompactionValidation {
            transient_reminders: &reminder_vec,
            plugin_request_reminder: Some(plugin_reminder.as_str()),
            ..CompactionValidation {
                settings: &settings,
                context_window: model.context_window,
                max_output_tokens: model.max_tokens,
                system_prompt: Some("sys"),
                tools: Some(&[]),
                model: Some(&model),
                todo_enabled: true,
                smart_context: None,
                skills: &[],
                drop_trailing_error_assistant: false,
                transient_reminders: &[],
                plugin_request_reminder: None,
                agent_dir_override: Some(&cwd),
            }
        };
        let with_reminder_tokens = estimated_request_tokens(&mgr, &with_reminders);
        assert!(with_reminder_tokens > with_messages + 100);
        // 来自其他模型的思考块会在发送前被剥离，候选估算应与其一致。
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::Assistant {
                content: vec![
                    AssistantContentPart::Thinking {
                        thinking: "foreign-thought-".repeat(200),
                        thinking_signature: None,
                    },
                    AssistantContentPart::Text {
                        text: "answer".into(),
                    },
                ],
                api: ApiProtocol::AnthropicMessages,
                provider: "other".into(),
                model: "other-m".into(),
                usage: None,
                stop_reason: Some(StopReason::Stop),
                error_message: None,
                timestamp: 3,
            },
        })
        .unwrap();
        let after_foreign_thinking = estimated_request_tokens(&mgr, &empty_validation);
        assert!(
            after_foreign_thinking < with_messages + 50,
            "foreign thinking should be stripped: before={with_messages}, after={after_foreign_thinking}"
        );
        drop(mgr);
        let _ = std::fs::remove_dir_all(cwd);
    }

    #[test]
    fn effective_input_budget_handles_zero_window_output_reserve_and_margin() {
        assert_eq!(effective_input_budget(0, 4_096), None);
        assert_eq!(effective_input_budget(12_000, 4_096), Some(7_304));
        assert_eq!(effective_input_budget(128_000, 4_096), Some(121_856));
        assert_eq!(effective_input_budget(272_000, 128_000), Some(141_952));
        // 极端配置下 max_output_tokens >= context_window 时钳制在窗口一半，避免预算恒为 0。
        assert_eq!(effective_input_budget(8_000, 16_000), Some(3_600));
    }

    #[test]
    fn rejected_candidate_preserves_history_leaf_tool_pairs_and_single_task() {
        let cwd =
            std::env::temp_dir().join(format!("pragent-compact-reject-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&cwd).unwrap();
        let mut mgr =
            SessionManager::create_in_memory(&cwd, "oai", "m", ThinkingLevel::Off, None).unwrap();
        let settings = PiSettings::default();
        const TASK: &str = "只读核对两份文件，不要修改。";
        let task_id = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text { text: TASK.into() }],
                    timestamp: 1,
                },
            })
            .unwrap()
            .id;
        let call_id = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![AssistantContentPart::ToolCall {
                        id: "c1".into(),
                        name: "read".into(),
                        arguments: serde_json::json!({"file_path": "alpha"}),
                    }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "oai".into(),
                    model: "m".into(),
                    usage: None,
                    stop_reason: Some(StopReason::ToolUse),
                    error_message: None,
                    timestamp: 2,
                },
            })
            .unwrap()
            .id;
        let result_id = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::ToolResult {
                    tool_call_id: "c1".into(),
                    tool_name: "read".into(),
                    content: vec![ToolResultContentPart::Text {
                        text: "evidence ".repeat(400),
                    }],
                    is_error: false,
                    details: None,
                    timestamp: 3,
                },
            })
            .unwrap()
            .id;
        let entries_before = mgr.entries.clone();
        let leaf_before = mgr.active_leaf_id.clone();

        // 1) 未缩小时拒绝
        let validation = CompactionValidation {
            settings: &settings,
            context_window: 128_000,
            max_output_tokens: 4_096,
            system_prompt: Some("sys"),
            tools: Some(&[]),
            model: None,
            todo_enabled: false,
            smart_context: None,
            skills: &[],
            drop_trailing_error_assistant: false,
            transient_reminders: &[],
            plugin_request_reminder: None,
            agent_dir_override: Some(&cwd),
        };
        let err = commit_compaction_summary_with_validation(
            &mut mgr,
            ComputedCompactionSummary {
                summary: "short checkpoint".into(),
                first_kept_entry_id: call_id.clone(),
                tokens_before: 1000,
                details: CompactionDetails {
                    task_start_id: Some(task_id.clone()),
                    ..Default::default()
                },
                prepared_leaf_id: Some(result_id.clone()),
                usage: None,
            },
            &validation,
        );
        assert!(err.is_err());
        assert_eq!(mgr.entries.len(), entries_before.len());
        assert_eq!(mgr.active_leaf_id, leaf_before);
        let built = mgr.build_llm_context_for_preview(&settings, Some(&cwd));
        assert!(matches!(
            built.llm_messages.as_slice(),
            [
                AgentMessage::User { .. },
                AgentMessage::Assistant { .. },
                AgentMessage::ToolResult { .. }
            ]
        ));
        assert_eq!(
            serde_json::to_string(&built.llm_messages)
                .unwrap()
                .matches(TASK)
                .count(),
            1
        );

        // 2) 未配置窗口（context_window == 0）时，只要确实变小就允许提交；
        //    超出安全输入预算时必须拒绝且不改写历史。
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::Assistant {
                content: vec![AssistantContentPart::Text {
                    text: "x".repeat(4_000),
                }],
                api: ApiProtocol::OpenaiCompletions,
                provider: "oai".into(),
                model: "m".into(),
                usage: None,
                stop_reason: Some(StopReason::Stop),
                error_message: None,
                timestamp: 4,
            },
        })
        .unwrap();
        let kept_final = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "新任务".into(),
                    }],
                    timestamp: 5,
                },
            })
            .unwrap()
            .id;
        let pre_budget_len = mgr.entries.len();
        let pre_budget_leaf = mgr.active_leaf_id.clone();
        let tight_validation = CompactionValidation {
            context_window: 500,
            max_output_tokens: 200,
            ..CompactionValidation {
                settings: &settings,
                context_window: 500,
                max_output_tokens: 200,
                system_prompt: Some("sys"),
                tools: Some(&[]),
                model: None,
                todo_enabled: false,
                smart_context: None,
                skills: &[],
                drop_trailing_error_assistant: false,
                transient_reminders: &[],
                plugin_request_reminder: None,
                agent_dir_override: Some(&cwd),
            }
        };
        let over_budget = commit_compaction_summary_with_validation(
            &mut mgr,
            ComputedCompactionSummary {
                summary: "s".repeat(2_000),
                first_kept_entry_id: kept_final.clone(),
                tokens_before: 5000,
                details: CompactionDetails::default(),
                prepared_leaf_id: Some(kept_final.clone()),
                usage: None,
            },
            &tight_validation,
        );
        assert!(over_budget.is_err());
        assert_eq!(mgr.entries.len(), pre_budget_len);
        assert_eq!(mgr.active_leaf_id, pre_budget_leaf);

        let zero_window = CompactionValidation {
            context_window: 0,
            max_output_tokens: 4_096,
            ..CompactionValidation {
                settings: &settings,
                context_window: 0,
                max_output_tokens: 4_096,
                system_prompt: Some("sys"),
                tools: Some(&[]),
                model: None,
                todo_enabled: false,
                smart_context: None,
                skills: &[],
                drop_trailing_error_assistant: false,
                transient_reminders: &[],
                plugin_request_reminder: None,
                agent_dir_override: Some(&cwd),
            }
        };
        let allowed = commit_compaction_summary_with_validation(
            &mut mgr,
            ComputedCompactionSummary {
                summary: "compact checkpoint".into(),
                first_kept_entry_id: kept_final.clone(),
                tokens_before: 5000,
                details: CompactionDetails::default(),
                prepared_leaf_id: Some(kept_final),
                usage: None,
            },
            &zero_window,
        );
        if let Err(err) = allowed {
            panic!("expected zero-window shrinking compaction to succeed, got: {err}");
        }
        drop(mgr);
        let _ = std::fs::remove_dir_all(cwd);
    }

    #[test]
    fn manual_compaction_respects_budget_and_keeps_unread_tool_group_before_steer() {
        let cwd =
            std::env::temp_dir().join(format!("pragent-compact-manual-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&cwd).unwrap();
        let mut mgr =
            SessionManager::create_in_memory(&cwd, "oai", "m", ThinkingLevel::Off, None).unwrap();
        let mut last = String::new();
        for marker in ["oldest", "older", "recent"] {
            last = mgr
                .append_payload(SessionPayload::Message {
                    message: AgentMessage::User {
                        content: vec![UserContentPart::Text {
                            text: format!("{marker} {}", "x".repeat(400)),
                        }],
                        timestamp: 1,
                    },
                })
                .unwrap()
                .id;
            if marker != "recent" {
                mgr.append_payload(SessionPayload::Message {
                    message: AgentMessage::Assistant {
                        content: vec![AssistantContentPart::Text { text: "ack".into() }],
                        api: ApiProtocol::OpenaiCompletions,
                        provider: "oai".into(),
                        model: "m".into(),
                        usage: None,
                        stop_reason: Some(StopReason::Stop),
                        error_message: None,
                        timestamp: 2,
                    },
                })
                .unwrap();
            }
        }
        let job = prepare_compaction_job_for_manual(&mgr, 18).unwrap();
        assert_eq!(job.plan.first_kept_entry_id, last);

        // 若末尾用户消息前面紧跟未消费工具结果，手动压缩仍必须把工具组和纠正留在同一侧。
        let call_id = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![AssistantContentPart::ToolCall {
                        id: "u1".into(),
                        name: "read".into(),
                        arguments: serde_json::json!({"file_path": "alpha"}),
                    }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "oai".into(),
                    model: "m".into(),
                    usage: None,
                    stop_reason: Some(StopReason::ToolUse),
                    error_message: None,
                    timestamp: 3,
                },
            })
            .unwrap()
            .id;
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::ToolResult {
                tool_call_id: "u1".into(),
                tool_name: "read".into(),
                content: vec![ToolResultContentPart::Text {
                    text: "evidence".into(),
                }],
                is_error: false,
                details: None,
                timestamp: 4,
            },
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "steer: check missing".into(),
                }],
                timestamp: 5,
            },
        })
        .unwrap();
        let steer_job = prepare_compaction_job_for_manual(&mgr, 0).unwrap();
        assert_eq!(steer_job.plan.first_kept_entry_id, call_id);
        drop(mgr);
        let _ = std::fs::remove_dir_all(cwd);
    }

    #[test]
    fn consecutive_mid_turn_compaction_without_active_user_entry_still_cuts_prior_tool_group() {
        let cwd =
            std::env::temp_dir().join(format!("pragent-compact-midturn-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&cwd).unwrap();
        let mut mgr =
            SessionManager::create_in_memory(&cwd, "oai", "m", ThinkingLevel::Off, None).unwrap();
        let task_id = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "继续核对样本差异".into(),
                    }],
                    timestamp: 1,
                },
            })
            .unwrap()
            .id;
        let beta_call = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![AssistantContentPart::ToolCall {
                        id: "b1".into(),
                        name: "read".into(),
                        arguments: serde_json::json!({"file_path": "beta"}),
                    }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "oai".into(),
                    model: "m".into(),
                    usage: None,
                    stop_reason: Some(StopReason::ToolUse),
                    error_message: None,
                    timestamp: 2,
                },
            })
            .unwrap()
            .id;
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::ToolResult {
                tool_call_id: "b1".into(),
                tool_name: "read".into(),
                content: vec![ToolResultContentPart::Text {
                    text: "beta-evidence".repeat(300),
                }],
                is_error: false,
                details: None,
                timestamp: 3,
            },
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Compaction {
            summary: "first checkpoint".into(),
            first_kept_entry_id: beta_call,
            tokens_before: 4000,
            details: Some(CompactionDetails {
                task_start_id: Some(task_id.clone()),
                ..Default::default()
            }),
        })
        .unwrap();
        let gamma_call = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![AssistantContentPart::ToolCall {
                        id: "g1".into(),
                        name: "read".into(),
                        arguments: serde_json::json!({"file_path": "gamma"}),
                    }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "oai".into(),
                    model: "m".into(),
                    usage: None,
                    stop_reason: Some(StopReason::ToolUse),
                    error_message: None,
                    timestamp: 4,
                },
            })
            .unwrap()
            .id;
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::ToolResult {
                tool_call_id: "g1".into(),
                tool_name: "read".into(),
                content: vec![ToolResultContentPart::Text {
                    text: "gamma-evidence".repeat(300),
                }],
                is_error: false,
                details: None,
                timestamp: 5,
            },
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "<system-reminder>host notice</system-reminder>".into(),
                }],
                timestamp: 6,
            },
        })
        .unwrap();

        let job = prepare_compaction_job_for_active_turn(&mgr, 0).unwrap();
        assert_eq!(job.plan.first_kept_entry_id, gamma_call);
        assert_eq!(job.details.task_start_id.as_deref(), Some(task_id.as_str()));
        drop(mgr);
        let _ = std::fs::remove_dir_all(cwd);
    }
}
