use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::{DateTime, Utc};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::agent::runner::{AgentStreamEvent, EventSink};
use crate::config::models::ResolvedModel;
use crate::config::settings::{ThinkingBudgets, ThinkingLevel, TimelineSettings};
use crate::llm::{
    AgentMessage, LlmProvider, LlmRequest, LlmStreamEvent, StopReason, ToolDefinition,
    UserContentPart,
};
use crate::session::manager::SessionManager;
use crate::session::schema::SessionPayload;
use crate::session::timeline::{
    active_ranges, merge_ranges, new_id, parse_summary, report_periods, IntervalReport,
    ReportSource, ReportSummary, TimelineActivity, TimelineState, MINUTE_MS, REPORT_STYLE,
};

#[derive(Clone)]
pub struct ReportSnapshot {
    pub messages: Vec<AgentMessage>,
    pub system_prompt: String,
    pub tools: Vec<ToolDefinition>,
    pub thinking_level: ThinkingLevel,
    pub thinking_budgets: ThinkingBudgets,
    pub tool_count: u64,
    pub seq: u64,
    pub time: i64,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ReportRetryEntry {
    pub retry_at: i64,
    pub consecutive_failures: u32,
}

fn next_retry_entry(now: i64, prev: Option<ReportRetryEntry>) -> ReportRetryEntry {
    let failures = prev.map_or(0, |e| e.consecutive_failures).saturating_add(1);
    let shift = failures.saturating_sub(1).min(4);
    let delay_ms = MINUTE_MS.saturating_mul(1i64 << shift).min(15 * MINUTE_MS);
    ReportRetryEntry {
        retry_at: now + delay_ms,
        consecutive_failures: failures,
    }
}

fn no_activity_text(lang: Option<&str>) -> &'static str {
    match lang {
        Some("zh-CN") => "无活动。",
        Some("ja") => "活動はありません。",
        Some("es") => "Sin actividad.",
        Some("fr") => "Aucune activité.",
        Some("de") => "Keine Aktivität.",
        Some("ru") => "Нет активности.",
        Some("pt") => "Sem atividade.",
        _ => "No activity.",
    }
}

fn language_label(lang: &str) -> Option<&'static str> {
    match lang {
        "en" => Some("English"),
        "zh-CN" => Some("简体中文"),
        "ja" => Some("日本語"),
        "es" => Some("Español"),
        "fr" => Some("Français"),
        "de" => Some("Deutsch"),
        "ru" => Some("Русский"),
        "pt" => Some("Português (Brasil)"),
        _ => None,
    }
}

pub fn resolve_report_language<'a>(
    tl_cfg: &'a TimelineSettings,
    app_locale: Option<&'a str>,
) -> Option<&'a str> {
    match tl_cfg.language.as_deref().unwrap_or("ui") {
        "chat" => None,
        "ui" => match app_locale.unwrap_or("zh-CN") {
            s if s.starts_with("zh") => Some("zh-CN"),
            "ja" => Some("ja"),
            "es" => Some("es"),
            "fr" => Some("fr"),
            "de" => Some("de"),
            "ru" => Some("ru"),
            "pt" => Some("pt"),
            _ => Some("en"),
        },
        other => language_label(other).map(|_| other),
    }
}

fn iso_ms(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339())
        .unwrap_or_else(|| ms.to_string())
}

fn rollup_batch(
    reports: &[IntervalReport],
    level: u8,
    period: i64,
    policy: &str,
    now: i64,
) -> Vec<IntervalReport> {
    let parents: Vec<&IntervalReport> = reports
        .iter()
        .filter(|r| r.level == level && r.policy == policy)
        .collect();
    let used: HashSet<&str> = parents
        .iter()
        .flat_map(|r| r.children.iter().map(String::as_str))
        .collect();
    let mut available: Vec<IntervalReport> = reports
        .iter()
        .filter(|r| {
            r.level == level.saturating_sub(1)
                && r.policy == policy
                && r.created_at.unwrap_or(r.end).max(r.end) <= now
                && !used.contains(r.id.as_str())
        })
        .cloned()
        .collect();
    available.sort_by_key(|r| r.end);

    let start = if parents.is_empty() {
        available.first().map(|r| r.start).unwrap_or(now)
    } else {
        parents
            .iter()
            .map(|r| r.created_at.unwrap_or(r.end).max(r.end))
            .max()
            .unwrap_or(now)
    };
    if now - start >= period {
        available
    } else {
        Vec::new()
    }
}

fn base_start(state: &TimelineState, session_created_ms: i64, now: i64) -> i64 {
    if state.tool_count == 0 && state.last_report_end == session_created_ms {
        state.activity.open.unwrap_or(now)
    } else {
        state.last_report_end
    }
}

fn base_due(state: &TimelineState, session_created_ms: i64, now: i64, period: i64) -> bool {
    let start = base_start(state, session_created_ms, now);
    let last = state
        .view
        .reports
        .iter()
        .filter(|r| r.level == 0)
        .map(|r| r.created_at.unwrap_or(r.end).max(r.end))
        .fold(start, i64::max);
    if now - last < period {
        return false;
    }
    state.tool_count > state.covered
        || state.activity.older_work_ms > 0
        || !active_ranges(&state.activity, start, now).is_empty()
        || state.activity.open == Some(now)
}

fn base_end(state: &TimelineState, snapshot: Option<&ReportSnapshot>, now: i64) -> Option<i64> {
    if state.tool_count == state.covered {
        return Some(now);
    }
    let snap = snapshot?;
    if snap.tool_count <= state.covered {
        return None;
    }
    if snap.tool_count == state.tool_count {
        Some(now)
    } else if snap.time > state.last_report_end && snap.time <= now {
        Some(snap.time)
    } else {
        None
    }
}

fn report_ranges(report: &IntervalReport, activity: &TimelineActivity) -> Option<Vec<[i64; 2]>> {
    if let Some(ref r) = report.ranges {
        return Some(r.clone());
    }
    if report.start >= activity.start {
        Some(active_ranges(activity, report.start, report.end))
    } else {
        None
    }
}

#[derive(Clone)]
struct SummaryCallParams {
    system_prompt: String,
    messages: Vec<AgentMessage>,
    tools: Vec<ToolDefinition>,
    thinking_level: ThinkingLevel,
    thinking_budgets: ThinkingBudgets,
    max_tokens_override: Option<u32>,
    session_id: Option<String>,
}

async fn run_text_only_summary_call(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    params: SummaryCallParams,
    cancel: CancellationToken,
) -> Result<String, String> {
    let req = LlmRequest {
        model: model.clone(),
        api_key,
        system_prompt: params.system_prompt,
        messages: params.messages,
        tools: params.tools,
        thinking_level: params.thinking_level,
        thinking_budgets: params.thinking_budgets,
        desktop_task: false,
        max_tokens_override: params.max_tokens_override,
        extra_headers: HashMap::new(),
        session_id: params.session_id,
    };
    let (tx, mut rx) = mpsc::unbounded_channel();
    let call_cancel = cancel.child_token();
    let stream_fut = provider.stream_report(req, tx, call_cancel.clone());
    let collect_fut = async move {
        let mut out = String::new();
        let mut err: Option<String> = None;
        let mut stop_reason = StopReason::Stop;
        while let Some(ev) = rx.recv().await {
            match ev {
                LlmStreamEvent::TextDelta { delta, .. } => {
                    if out.len() + delta.len() > 65_536 {
                        err = Some("Timeline response exceeded maxResponseBytes".to_string());
                        call_cancel.cancel();
                        break;
                    }
                    out.push_str(&delta);
                }
                LlmStreamEvent::ToolCallStart { .. } | LlmStreamEvent::ToolCallEnd { .. } => {
                    err = Some("Timeline summaries cannot call tools".to_string());
                    call_cancel.cancel();
                    break;
                }
                LlmStreamEvent::Done { stop_reason: sr } => {
                    stop_reason = sr;
                    break;
                }
                LlmStreamEvent::Error { message, .. }
                | LlmStreamEvent::HttpError { message, .. } => {
                    err = Some(message);
                    break;
                }
                _ => {}
            }
        }
        if let Some(e) = err {
            return Err(e);
        }
        if stop_reason != StopReason::Stop {
            return Err("Timeline summary did not finish normally".to_string());
        }
        Ok(out)
    };
    let (stream_res, collected) = tokio::join!(stream_fut, collect_fut);
    let text = collected?;
    stream_res.map_err(|e| e.to_string())?;
    Ok(text)
}

fn build_level0_report_call_params(
    snapshot: &ReportSnapshot,
    question: String,
    max_tokens: u32,
    session_id: &str,
) -> SummaryCallParams {
    let mut messages = snapshot.messages.clone();
    messages.push(AgentMessage::User {
        content: vec![UserContentPart::Text { text: question }],
        timestamp: Utc::now().timestamp_millis(),
    });
    // Preserve tools, thinking settings, system prompt, and session_id from the active
    // run so the provider reuses the main conversation's KV prefix cache instead of
    // paying an uncached full-context prefill on every interval report.
    let max_tokens_override = if snapshot.thinking_level == ThinkingLevel::Off {
        Some(max_tokens)
    } else {
        None
    };
    SummaryCallParams {
        system_prompt: snapshot.system_prompt.clone(),
        messages,
        tools: snapshot.tools.clone(),
        thinking_level: snapshot.thinking_level,
        thinking_budgets: snapshot.thinking_budgets.clone(),
        max_tokens_override,
        session_id: Some(session_id.to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn summarize_report(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    draft: &IntervalReport,
    snapshot: &ReportSnapshot,
    children: &[IntervalReport],
    previous: Option<&ReportSummary>,
    tl_cfg: &TimelineSettings,
    language: Option<&str>,
    session_id: &str,
    cancel: CancellationToken,
) -> Result<ReportSummary, String> {
    let style = match language.and_then(language_label) {
        Some(lbl) => format!(
            "{REPORT_STYLE}\n\nAll titles, descriptions, user-facing texts must be written in {lbl}."
        ),
        None => REPORT_STYLE.to_string(),
    };
    let extra = tl_cfg
        .level_prompts
        .as_ref()
        .and_then(|v| v.get(draft.level as usize))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());

    let mut question = format!(
        "Write a Timeline report for {} to {}.\n",
        iso_ms(draft.start),
        iso_ms(draft.end)
    );
    if children.is_empty() {
        question.push_str("Report changes supported by the available record for this period. Use earlier work as background.\nDo not call any tools. Output ONLY the raw JSON object.\n\n");
    } else {
        question.push_str("Use the completed child reports as evidence for this period.\n\n");
    }
    question.push_str(&format!(
        "Reporting focus:\n{}",
        tl_cfg.effective_summary_prompt()
    ));
    if let Some(ex) = extra {
        question.push_str(&format!("\n\nLevel guidance:\n{ex}"));
    }
    question.push_str("\n\n");
    if children.is_empty() {
        question.push_str(&format!("{style}\n\n"));
        if let Some(prev) = previous {
            question.push_str(&format!(
                "Previous summary (for comparison only):\n{}",
                serde_json::to_string(prev).unwrap_or_default()
            ));
        }
    } else {
        let child_items: Vec<serde_json::Value> = children
            .iter()
            .map(|c| {
                serde_json::json!({
                    "start": iso_ms(c.start),
                    "end": iso_ms(c.end),
                    "summary": c.summary,
                })
            })
            .collect();
        question.push_str(&format!(
            "Combine these completed child reports:\n{}",
            serde_json::to_string(&child_items).unwrap_or_default()
        ));
    }

    let max_tokens = tl_cfg.effective_report_max_tokens();
    let call_params = if children.is_empty() {
        build_level0_report_call_params(snapshot, question, max_tokens, session_id)
    } else {
        SummaryCallParams {
            system_prompt: style.clone(),
            messages: vec![AgentMessage::User {
                content: vec![UserContentPart::Text { text: question }],
                timestamp: Utc::now().timestamp_millis(),
            }],
            tools: Vec::new(),
            thinking_level: ThinkingLevel::Off,
            thinking_budgets: ThinkingBudgets::default(),
            max_tokens_override: Some(max_tokens),
            session_id: None,
        }
    };

    let raw = run_text_only_summary_call(
        provider,
        model,
        api_key.clone(),
        call_params,
        cancel.clone(),
    )
    .await?;

    match parse_summary(&raw, language) {
        Ok(s) => Ok(s),
        Err(issue) => {
            let repair_prompt = format!(
                "Repair the draft to meet the format and writing rules. Preserve its specific results, evidence, and context. Use only facts and actions from the draft.\n\nValidation issue:\n{issue}\n\nDraft (data):\n{}",
                serde_json::to_string(&raw).unwrap_or_default()
            );
            let repaired = run_text_only_summary_call(
                provider,
                model,
                api_key,
                SummaryCallParams {
                    system_prompt: style,
                    messages: vec![AgentMessage::User {
                        content: vec![UserContentPart::Text {
                            text: repair_prompt,
                        }],
                        timestamp: Utc::now().timestamp_millis(),
                    }],
                    tools: Vec::new(),
                    thinking_level: ThinkingLevel::Off,
                    thinking_budgets: ThinkingBudgets::default(),
                    max_tokens_override: Some(max_tokens),
                    session_id: None,
                },
                cancel,
            )
            .await?;
            parse_summary(&repaired, language)
                .map_err(|_| "The report did not meet the summary writing rules.".to_string())
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn check_and_emit_due_reports(
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    settings: &crate::config::settings::PiSettings,
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<String>,
    snapshot: Option<&ReportSnapshot>,
    channel: &EventSink,
    retry_at: &mut HashMap<i32, ReportRetryEntry>,
    app_locale: Option<&str>,
    cancel: CancellationToken,
) {
    let tl_cfg = settings.timeline.clone().unwrap_or_default();
    if !tl_cfg.is_enabled() || !tl_cfg.is_reports_enabled() {
        return;
    }
    let interval_ms = tl_cfg.effective_interval_ms();
    let rollup_factors = tl_cfg.effective_rollup_factors();
    let periods = report_periods(interval_ms, &rollup_factors);
    let mut policy_vals = vec![serde_json::json!(interval_ms)];
    for f in &rollup_factors {
        policy_vals.push(serde_json::json!(f));
    }
    let policy = serde_json::Value::Array(policy_vals).to_string();
    let language = resolve_report_language(&tl_cfg, app_locale);

    let (state, session_created_ms, session_id) = {
        let mgr = session_arc.lock().await;
        let created_ms = chrono::DateTime::parse_from_rfc3339(&mgr.header.timestamp)
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(0);
        let st = mgr.build_context(settings).timeline_state;
        (st, created_ms, mgr.header.id.clone())
    };

    let now = Utc::now().timestamp_millis();
    if now >= retry_at.get(&0).map_or(0, |e| e.retry_at)
        && base_due(&state, session_created_ms, now, periods[0])
    {
        if let Some(end) = base_end(&state, snapshot, now) {
            let count = snapshot.map(|s| s.tool_count).unwrap_or(state.tool_count);
            let start = base_start(&state, session_created_ms, now);
            let ranges = active_ranges(&state.activity, start, end);
            let older = if start == state.last_report_end {
                state.activity.older_work_ms
            } else {
                0
            };
            let work_ms = ranges
                .iter()
                .map(|[from, to]| to - from)
                .fold(older, |acc, d| acc + d);
            let is_model = count > state.covered;
            let report_id = new_id("report", None);
            let mut draft = IntervalReport {
                id: report_id.clone(),
                level: 0,
                start,
                end,
                created_at: None,
                policy: policy.clone(),
                children: Vec::new(),
                source: if is_model {
                    ReportSource::Model
                } else {
                    ReportSource::NoActivity
                },
                tool_count: count.saturating_sub(state.covered),
                covered: count,
                context_seq: snapshot.map(|s| s.seq).unwrap_or(0),
                work_ms: Some(work_ms),
                ranges: Some(ranges),
                summary: ReportSummary {
                    progress: vec![no_activity_text(language).to_string()],
                    uncertainties: Vec::new(),
                    user_actions: Vec::new(),
                },
            };

            let res: Result<(), String> = if is_model {
                match snapshot {
                    Some(snap) => {
                        let prev = state
                            .view
                            .reports
                            .iter()
                            .rev()
                            .find(|r| r.level == 0 && r.end <= start)
                            .map(|r| &r.summary);
                        match summarize_report(
                            provider,
                            model,
                            api_key.clone(),
                            &draft,
                            snap,
                            &[],
                            prev,
                            &tl_cfg,
                            language,
                            &session_id,
                            cancel.clone(),
                        )
                        .await
                        {
                            Ok(s) => {
                                draft.summary = s;
                                Ok(())
                            }
                            Err(e) => Err(e),
                        }
                    }
                    None => Ok(()),
                }
            } else {
                Ok(())
            };

            match res {
                Ok(()) if !cancel.is_cancelled() => {
                    draft.created_at = Some(Utc::now().timestamp_millis());
                    let mut mgr = session_arc.lock().await;
                    if mgr
                        .append_payload(SessionPayload::TimelineReport { report: draft })
                        .is_ok()
                    {
                        let updated = mgr.build_context(settings).timeline_state.view;
                        channel.send(AgentStreamEvent::TimelineUpdated {
                            session_id: session_id.clone(),
                            timeline: updated,
                        });
                        retry_at.remove(&0);
                    }
                }
                Err(msg) if !cancel.is_cancelled() => {
                    let prev = retry_at.get(&0).copied();
                    retry_at.insert(0, next_retry_entry(Utc::now().timestamp_millis(), prev));
                    let mut mgr = session_arc.lock().await;
                    let _ = mgr.append_payload(SessionPayload::TimelineFailure {
                        report_id,
                        message: msg,
                    });
                    let updated = mgr.build_context(settings).timeline_state.view;
                    channel.send(AgentStreamEvent::TimelineUpdated {
                        session_id: session_id.clone(),
                        timeline: updated,
                    });
                    return;
                }
                _ => return,
            }
        }
    }

    // Check rollup levels (1..)
    for (idx, &period) in periods.iter().enumerate().skip(1) {
        let now = Utc::now().timestamp_millis();
        let level = idx as u8;
        if now < retry_at.get(&(level as i32)).map_or(0, |e| e.retry_at) {
            continue;
        }
        let fresh_state = {
            let mgr = session_arc.lock().await;
            mgr.build_context(settings).timeline_state
        };
        let children = rollup_batch(&fresh_state.view.reports, level, period, &policy, now);
        if children.is_empty() {
            continue;
        }
        let has_model_child = children.iter().any(|c| c.source == ReportSource::Model);
        if snapshot.is_none() && has_model_child {
            continue;
        }
        let first = &children[0];
        let last = children.last().unwrap();
        let child_period = periods[idx - 1];
        let combined_ranges: Option<Vec<[i64; 2]>> = children
            .iter()
            .map(|c| report_ranges(c, &fresh_state.activity))
            .collect::<Option<Vec<_>>>()
            .map(|list| merge_ranges(&list.concat()));

        let report_id = new_id("report", None);
        let mut draft = IntervalReport {
            id: report_id.clone(),
            level,
            start: first.start,
            end: last.end,
            created_at: None,
            policy: policy.clone(),
            children: children.iter().map(|c| c.id.clone()).collect(),
            source: if has_model_child {
                ReportSource::Model
            } else {
                ReportSource::NoActivity
            },
            tool_count: children.iter().map(|c| c.tool_count).sum(),
            covered: last.covered,
            context_seq: last.context_seq,
            work_ms: Some(
                children
                    .iter()
                    .map(|c| c.work_ms.unwrap_or(child_period))
                    .sum(),
            ),
            ranges: combined_ranges,
            summary: ReportSummary {
                progress: vec![no_activity_text(language).to_string()],
                uncertainties: Vec::new(),
                user_actions: Vec::new(),
            },
        };

        if has_model_child {
            if let Some(snap) = snapshot {
                match summarize_report(
                    provider,
                    model,
                    api_key.clone(),
                    &draft,
                    snap,
                    &children,
                    None,
                    &tl_cfg,
                    language,
                    &session_id,
                    cancel.clone(),
                )
                .await
                {
                    Ok(s) => draft.summary = s,
                    Err(msg) => {
                        if !cancel.is_cancelled() {
                            let prev = retry_at.get(&(level as i32)).copied();
                            retry_at.insert(
                                level as i32,
                                next_retry_entry(Utc::now().timestamp_millis(), prev),
                            );
                            let mut mgr = session_arc.lock().await;
                            let _ = mgr.append_payload(SessionPayload::TimelineFailure {
                                report_id,
                                message: msg,
                            });
                            let updated = mgr.build_context(settings).timeline_state.view;
                            channel.send(AgentStreamEvent::TimelineUpdated {
                                session_id: session_id.clone(),
                                timeline: updated,
                            });
                        }
                        break;
                    }
                }
            }
        }

        if cancel.is_cancelled() {
            break;
        }
        draft.created_at = Some(Utc::now().timestamp_millis());
        let mut mgr = session_arc.lock().await;
        if mgr
            .append_payload(SessionPayload::TimelineReport { report: draft })
            .is_ok()
        {
            let updated = mgr.build_context(settings).timeline_state.view;
            channel.send(AgentStreamEvent::TimelineUpdated {
                session_id: session_id.clone(),
                timeline: updated,
            });
            retry_at.remove(&(level as i32));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::models::ApiProtocol;
    use crate::llm::{AssistantContentPart, ToolResultContentPart};

    #[test]
    fn level0_report_preserves_prefix_fields_for_kv_cache_reuse() {
        let tools = vec![ToolDefinition {
            name: "read".to_string(),
            description: "Read file".to_string(),
            parameters: serde_json::json!({ "type": "object" }),
        }];
        let budgets = ThinkingBudgets {
            high: Some(16384),
            ..Default::default()
        };
        let snapshot = ReportSnapshot {
            messages: vec![
                AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "Inspect cache".to_string(),
                    }],
                    timestamp: 10,
                },
                AgentMessage::Assistant {
                    content: vec![
                        AssistantContentPart::Thinking {
                            thinking: "ponder".to_string(),
                            thinking_signature: None,
                        },
                        AssistantContentPart::ToolCall {
                            id: "call_1".to_string(),
                            name: "read".to_string(),
                            arguments: serde_json::json!({}),
                        },
                    ],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "magpie".to_string(),
                    model: "glm-5.4".to_string(),
                    usage: None,
                    stop_reason: None,
                    error_message: None,
                    timestamp: 11,
                },
                AgentMessage::ToolResult {
                    tool_call_id: "call_1".to_string(),
                    tool_name: "read".to_string(),
                    content: vec![ToolResultContentPart::Text {
                        text: "ok".to_string(),
                    }],
                    is_error: false,
                    details: None,
                    timestamp: 12,
                },
            ],
            system_prompt: "system prompt".to_string(),
            tools: tools.clone(),
            thinking_level: ThinkingLevel::Max,
            thinking_budgets: budgets.clone(),
            tool_count: 1,
            seq: 1,
            time: 100,
        };

        let params =
            build_level0_report_call_params(&snapshot, "report?".to_string(), 4096, "sess-1");
        assert_eq!(params.system_prompt, "system prompt");
        assert_eq!(params.tools.len(), 1);
        assert_eq!(params.tools[0].name, "read");
        assert_eq!(params.thinking_level, ThinkingLevel::Max);
        assert_eq!(params.thinking_budgets.high, Some(16384));
        assert_eq!(params.max_tokens_override, None);
        assert_eq!(params.session_id.as_deref(), Some("sess-1"));
        assert_eq!(params.messages.len(), 4);

        let mut off_snapshot = snapshot;
        off_snapshot.thinking_level = ThinkingLevel::Off;
        let off_params =
            build_level0_report_call_params(&off_snapshot, "report?".to_string(), 4096, "sess-1");
        assert_eq!(off_params.thinking_level, ThinkingLevel::Off);
        assert_eq!(off_params.max_tokens_override, Some(4096));
    }

    #[test]
    fn retry_backoff_scales_and_caps_at_fifteen_minutes() {
        let now = 1_000_000;
        let e1 = next_retry_entry(now, None);
        assert_eq!(e1.consecutive_failures, 1);
        assert_eq!(e1.retry_at, now + MINUTE_MS);

        let e2 = next_retry_entry(now, Some(e1));
        assert_eq!(e2.consecutive_failures, 2);
        assert_eq!(e2.retry_at, now + 2 * MINUTE_MS);

        let e5 = (0..3).fold(e2, |acc, _| next_retry_entry(now, Some(acc)));
        assert_eq!(e5.consecutive_failures, 5);
        assert_eq!(e5.retry_at, now + 15 * MINUTE_MS);
    }
}
