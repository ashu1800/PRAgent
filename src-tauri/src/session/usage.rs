use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::BufRead;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Local, TimeZone};
use serde::Serialize;

use crate::config::models::{load_models_config, ModelCost};
use crate::config::paths::PiPaths;
use crate::config::pricing::{calculate_cost_usd, lookup_builtin_model_cost};
use crate::error::AppResult;
use crate::llm::{AgentMessage, AssistantContentPart, ToolResultContentPart, UserContentPart};
use crate::session::schema::{SessionHeader, SessionLine, SessionPayload};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageDailyPoint {
    pub date: String,
    pub total_tokens: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cost_usd: f64,
    /// Tokens for models without a known price; these are excluded from cost budgets.
    pub unpriced_tokens: u64,
    pub sessions: u32,
    pub turns: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageModelDailyPoint {
    pub date: String,
    pub model_key: String,
    pub model_id: String,
    pub model_name: String,
    pub total_tokens: u64,
    pub cost_usd: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageModelSummary {
    pub model_key: String,
    pub model_id: String,
    pub model_name: String,
    pub total_tokens: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub cost_usd: f64,
    pub turns: u32,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageTokenBreakdown {
    pub system_prompt: u64,
    pub tool_definitions: u64,
    pub user_messages: u64,
    pub injected_content: u64,
    pub skill_injections: u64,
    pub tool_calls: u64,
    pub model_thinking: u64,
    pub model_reply: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageStatsReport {
    pub today: String,
    pub total_tokens: u64,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub total_cache_read_tokens: u64,
    pub total_cache_write_tokens: u64,
    pub total_cost_usd: f64,
    pub unpriced_tokens: u64,
    pub unpriced_models: Vec<String>,
    pub total_sessions: u32,
    pub total_turns: u32,
    pub active_days: u32,
    pub daily: Vec<UsageDailyPoint>,
    pub model_daily: Vec<UsageModelDailyPoint>,
    pub models: Vec<UsageModelSummary>,
    pub breakdown: UsageTokenBreakdown,
}

#[derive(Default)]
struct DailyAcc {
    total_tokens: u64,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cost_usd: f64,
    unpriced_tokens: u64,
    turns: u32,
    sessions: HashSet<String>,
}

#[derive(Default)]
struct ModelAcc {
    model_id: String,
    model_name: String,
    has_configured_name: bool,
    total_tokens: u64,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
    cost_usd: f64,
    turns: u32,
}

/// 生成用于跨供应商聚合的规范化模型 ID：去除首尾空白、统一小写，
/// 若模型 ID 前缀与记录自身的供应商 ID 重复（例如 `openai` + `openai/gpt-5`），则剥离该前缀。
fn normalize_usage_model_id(provider: &str, model: &str) -> String {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return "unknown".to_string();
    }
    let lower = trimmed.to_ascii_lowercase();
    let p = provider.trim().to_ascii_lowercase();
    if !p.is_empty() {
        let prefix = format!("{p}/");
        if let Some(rest) = lower.strip_prefix(&prefix) {
            let rest_trimmed = rest.trim();
            if !rest_trimmed.is_empty() {
                return rest_trimmed.to_string();
            }
        }
    }
    lower
}

fn update_model_meta(acc: &mut ModelAcc, display_id: &str, configured_name: Option<&str>) {
    if acc.model_id.is_empty() {
        acc.model_id = display_id.to_string();
    }
    if let Some(name) = configured_name.filter(|n| !n.trim().is_empty()) {
        if !acc.has_configured_name {
            acc.model_name = name.trim().to_string();
            acc.has_configured_name = true;
        }
    } else if acc.model_name.is_empty() {
        acc.model_name = acc.model_id.clone();
    }
}

fn collect_jsonl_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_jsonl_files(&p, out);
        } else if p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            out.push(p);
        }
    }
}

// Fork 的 parentSession 是原文件路径；原文件已删除时，同源 fork 仍应归为一组。
// 只索引首行，不在内存中缓存整个历史，并按祖先优先归属用量。
fn usage_sessions_in_lineage_order(files: Vec<PathBuf>) -> Vec<(PathBuf, String, String, bool)> {
    let mut headers = HashMap::new();
    for path in files {
        let Ok(file) = std::fs::File::open(&path) else {
            continue;
        };
        let mut first = String::new();
        if std::io::BufReader::new(file).read_line(&mut first).is_err() {
            continue;
        }
        let Ok(header) =
            serde_json::from_str::<SessionHeader>(first.trim_start_matches('\u{FEFF}'))
        else {
            continue;
        };
        if header.record_type != "session" {
            continue;
        }
        let key = path.canonicalize().unwrap_or_else(|_| path.clone());
        let is_subagent = header.origin.as_deref() == Some("subagent");
        let parent = if is_subagent {
            None
        } else {
            header
                .parent_session
                .as_deref()
                .map(PathBuf::from)
                .filter(|p| p.extension().and_then(|ext| ext.to_str()) == Some("jsonl"))
                .map(|p| p.canonicalize().unwrap_or(p))
        };
        headers.insert(key, (path, header.id, parent, is_subagent));
    }
    let mut sessions = Vec::with_capacity(headers.len());
    for (key, (path, id, _, is_subagent)) in &headers {
        let mut root = key.clone();
        let mut depth = 0usize;
        let mut visited = HashSet::new();
        while visited.insert(root.clone()) {
            let Some((_, _, Some(parent), _)) = headers.get(&root) else {
                break;
            };
            root = parent.clone();
            depth += 1;
        }
        sessions.push((
            depth,
            path.clone(),
            id.clone(),
            root.to_string_lossy().into_owned(),
            *is_subagent,
        ));
    }
    sessions.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    sessions
        .into_iter()
        .map(|(_, path, id, root, is_subagent)| (path, id, root, is_subagent))
        .collect()
}

fn parse_local_date(ts_str: &str, epoch_ms: i64) -> String {
    if let Ok(dt) = DateTime::parse_from_rfc3339(ts_str.trim()) {
        return dt.with_timezone(&Local).format("%Y-%m-%d").to_string();
    }
    if epoch_ms > 0 {
        if let Some(dt) = Local.timestamp_millis_opt(epoch_ms).single() {
            return dt.format("%Y-%m-%d").to_string();
        }
    }
    match ts_str.get(..10) {
        Some(prefix) if prefix.as_bytes()[4] == b'-' && prefix.as_bytes()[7] == b'-' => {
            prefix.to_string()
        }
        _ => Local::now().format("%Y-%m-%d").to_string(),
    }
}

fn classify_user_text_weights(text: &str) -> (u64, u64, u64) {
    // Splits plain user prompt text from injected skill blocks or @file/context tags
    let total = text.chars().count() as u64;
    if total == 0 {
        return (0, 0, 0);
    }
    let mut skill_w = 0u64;
    let mut injected_w = 0u64;
    let mut rest = text;

    while let Some(start) = rest.find("<skill") {
        if let Some(end_rel) = rest[start..].find("</skill>") {
            let block_len = rest[start..start + end_rel + 8].chars().count() as u64;
            skill_w += block_len;
            rest = &rest[start + end_rel + 8..];
        } else {
            break;
        }
    }

    if text.contains("<injected_") || text.contains("<file ") || text.contains("AGENTS.md") {
        let est_injected = (total / 3).max(120).min(total.saturating_sub(skill_w));
        injected_w += est_injected;
    }

    let user_w = total.saturating_sub(skill_w + injected_w);
    (user_w, injected_w, skill_w)
}

fn distribute_proportional(total: u64, weights: &[u64]) -> Vec<u64> {
    let n = weights.len();
    let mut out = vec![0u64; n];
    if total == 0 || n == 0 {
        return out;
    }
    let sum: u64 = weights.iter().sum();
    if sum == 0 {
        out[n - 1] = total;
        return out;
    }
    let mut assigned = 0u64;
    let mut max_idx = 0usize;
    for i in 0..n {
        if weights[i] >= weights[max_idx] {
            max_idx = i;
        }
        let share = ((total as u128) * (weights[i] as u128) / (sum as u128)) as u64;
        out[i] = share;
        assigned += share;
    }
    out[max_idx] += total.saturating_sub(assigned);
    out
}

pub fn collect_usage_stats() -> AppResult<UsageStatsReport> {
    let paths = PiPaths::resolve();
    let mut model_names: HashMap<String, String> = HashMap::new();
    let mut model_costs: HashMap<String, ModelCost> = HashMap::new();
    if let Ok(cfg) = load_models_config(&paths.models_path()) {
        // Read raw model definitions so an explicitly configured zero price (a known free
        // model) is preserved instead of being replaced by the built-in price table.
        for (provider_id, provider) in &cfg.providers {
            for m in &provider.models {
                let key = format!(
                    "{}/{}",
                    provider_id.to_ascii_lowercase(),
                    m.id.to_ascii_lowercase()
                );
                model_names.insert(key.clone(), m.name.clone().unwrap_or_else(|| m.id.clone()));
                if let Some(cost) = m.cost.clone() {
                    model_costs.insert(key, cost);
                }
            }
        }
    }
    collect_usage_stats_from_dir_with_costs(&paths.sessions_dir(), &model_names, &model_costs)
}

fn configured_model_cost<'a>(
    model_costs: &'a HashMap<String, ModelCost>,
    key: &str,
) -> Option<&'a ModelCost> {
    model_costs.get(key).filter(|cost| {
        [cost.input, cost.output, cost.cache_read, cost.cache_write]
            .into_iter()
            .any(|value| value.is_some())
    })
}

fn configured_turn_cost(
    model_costs: &HashMap<String, ModelCost>,
    key: &str,
    model: &str,
) -> Option<ModelCost> {
    configured_model_cost(model_costs, key)
        .cloned()
        .or_else(|| lookup_builtin_model_cost(model))
}

pub fn collect_usage_stats_from_dir(
    sessions_root: &Path,
    model_names: &HashMap<String, String>,
) -> AppResult<UsageStatsReport> {
    collect_usage_stats_from_dir_with_costs(sessions_root, model_names, &HashMap::new())
}

pub fn collect_usage_stats_from_dir_with_costs(
    sessions_root: &Path,
    model_names: &HashMap<String, String>,
    model_costs: &HashMap<String, ModelCost>,
) -> AppResult<UsageStatsReport> {
    let today = Local::now().format("%Y-%m-%d").to_string();
    let mut files = Vec::new();
    if sessions_root.exists() {
        collect_jsonl_files(sessions_root, &mut files);
    }

    let mut model_display_ids: HashMap<String, String> = HashMap::new();
    let mut model_names_by_id: HashMap<String, String> = HashMap::new();
    let mut sorted_name_entries: Vec<(&String, &String)> = model_names.iter().collect();
    sorted_name_entries.sort_by(|a, b| a.0.cmp(b.0));
    for (k, v) in sorted_name_entries {
        let lower_k = k.trim().to_ascii_lowercase();
        if let Some((prov, mid)) = lower_k.split_once('/') {
            let norm_id = normalize_usage_model_id(prov, mid);
            if !v.trim().is_empty() {
                model_names_by_id
                    .entry(norm_id.clone())
                    .or_insert_with(|| v.trim().to_string());
            }
            model_display_ids.entry(norm_id.clone()).or_insert(norm_id);
        } else if !lower_k.is_empty() {
            if !v.trim().is_empty() {
                model_names_by_id
                    .entry(lower_k.clone())
                    .or_insert_with(|| v.trim().to_string());
            }
            model_display_ids
                .entry(lower_k.clone())
                .or_insert_with(|| k.trim().to_string());
        }
    }

    let mut daily_map: BTreeMap<String, DailyAcc> = BTreeMap::new();
    let mut model_daily_map: BTreeMap<(String, String), ModelAcc> = BTreeMap::new();
    let mut model_map: HashMap<String, ModelAcc> = HashMap::new();
    let mut counted_sessions: HashSet<String> = HashSet::new();
    // 先处理祖先，再处理 fork：继承的请求归于原会话，且只在同一派生谱系内去重。
    let mut counted_usage_entries: HashSet<(String, String, String)> = HashSet::new();
    let mut breakdown = UsageTokenBreakdown::default();
    let mut total_tokens = 0u64;
    let mut total_input_tokens = 0u64;
    let mut total_output_tokens = 0u64;
    let mut total_cache_read_tokens = 0u64;
    let mut total_cache_write_tokens = 0u64;
    let mut total_cost_usd = 0.0f64;
    let mut total_unpriced_tokens = 0u64;
    let mut unpriced_models: HashSet<String> = HashSet::new();
    let mut total_turns = 0u32;

    let sessions = usage_sessions_in_lineage_order(files);
    for (path, session_id, lineage, is_subagent) in sessions {
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        let mut lines = content.lines();
        lines.next(); // 首行已在索引阶段验证为 session header。

        let parsed_entries: Vec<SessionLine> = lines
            .filter(|line| !line.trim().is_empty())
            .filter_map(|line| SessionLine::from_jsonl(line).ok())
            .collect();
        // Fork 子代理会复制父会话前 inherited_entry_count 条条目且拥有独立 lineage；
        // 跳过这段继承前缀，避免将父会话的 token 和花费重复计费。
        let skip_inherited = if is_subagent {
            parsed_entries
                .iter()
                .find_map(|entry| match entry.payload {
                    SessionPayload::SubagentDescriptor {
                        inherited_entry_count,
                        ..
                    } => Some(inherited_entry_count),
                    _ => None,
                })
                .unwrap_or(0)
        } else {
            0
        };

        // Track cumulative context byte weights within this session
        let mut ctx_user_w = 0u64;
        let mut ctx_injected_w = 0u64;
        let mut ctx_skill_w = 0u64;
        let mut ctx_tool_w = 0u64;

        for parsed in parsed_entries.into_iter().skip(skip_inherited) {
            match parsed.payload {
                SessionPayload::Compaction { summary, .. } => {
                    ctx_user_w = 0;
                    ctx_skill_w = 0;
                    ctx_tool_w = 0;
                    ctx_injected_w = summary.chars().count() as u64;
                }
                SessionPayload::BranchSummary { summary, .. } => {
                    ctx_injected_w += summary.chars().count() as u64;
                }
                SessionPayload::AuxiliaryUsage(crate::session::schema::AuxiliaryUsage {
                    provider,
                    model,
                    usage: u,
                    request_count,
                    ..
                }) => {
                    if !counted_usage_entries.insert((
                        lineage.clone(),
                        parsed.id.clone(),
                        parsed.timestamp.clone(),
                    )) {
                        continue;
                    }
                    let turn_total = u.effective_total();
                    if turn_total == 0 {
                        continue;
                    }
                    let date = parse_local_date(&parsed.timestamp, 0);
                    let prompt_in = u
                        .input
                        .saturating_add(u.cache_read)
                        .saturating_add(u.cache_write);
                    let out_tokens = turn_total.saturating_sub(prompt_in).max(u.output);
                    let prompt_tokens = turn_total.saturating_sub(out_tokens);
                    // 按模型 ID 聚合用量，但费用仍优先按原始 provider/model 查询单价以保证花费精确。
                    let model_key = normalize_usage_model_id(&provider, &model);
                    let display_id = model_display_ids
                        .get(&model_key)
                        .cloned()
                        .unwrap_or_else(|| model_key.clone());
                    let lookup_key = format!(
                        "{}/{}",
                        provider.trim().to_ascii_lowercase(),
                        model.trim().to_ascii_lowercase()
                    );
                    let configured_name = model_names
                        .get(&lookup_key)
                        .or_else(|| model_names_by_id.get(&model_key))
                        .map(|s| s.as_str());
                    let turn_cost = configured_turn_cost(model_costs, &lookup_key, &model);
                    // An explicitly configured zero price is a known free model, not unknown.
                    let turn_priced = turn_cost.is_some();
                    let turn_cost_usd = turn_cost
                        .map(|cost| {
                            calculate_cost_usd(
                                u.input,
                                u.output,
                                u.cache_read,
                                u.cache_write,
                                &cost,
                            )
                        })
                        .unwrap_or(0.0);
                    let request_count = request_count.max(1);

                    total_tokens = total_tokens.saturating_add(turn_total);
                    total_input_tokens = total_input_tokens.saturating_add(prompt_tokens);
                    total_output_tokens = total_output_tokens.saturating_add(out_tokens);
                    total_cache_read_tokens = total_cache_read_tokens.saturating_add(u.cache_read);
                    total_cache_write_tokens =
                        total_cache_write_tokens.saturating_add(u.cache_write);
                    total_cost_usd += turn_cost_usd;
                    if !turn_priced {
                        total_unpriced_tokens = total_unpriced_tokens.saturating_add(turn_total);
                        unpriced_models.insert(model_key.clone());
                    }
                    total_turns = total_turns.saturating_add(request_count);
                    counted_sessions.insert(session_id.clone());
                    breakdown.injected_content =
                        breakdown.injected_content.saturating_add(prompt_tokens);
                    breakdown.model_reply = breakdown.model_reply.saturating_add(out_tokens);

                    let d_acc = daily_map.entry(date.clone()).or_default();
                    d_acc.total_tokens = d_acc.total_tokens.saturating_add(turn_total);
                    d_acc.input_tokens = d_acc.input_tokens.saturating_add(prompt_tokens);
                    d_acc.output_tokens = d_acc.output_tokens.saturating_add(out_tokens);
                    d_acc.cache_read_tokens = d_acc.cache_read_tokens.saturating_add(u.cache_read);
                    d_acc.cost_usd += turn_cost_usd;
                    if !turn_priced {
                        d_acc.unpriced_tokens = d_acc.unpriced_tokens.saturating_add(turn_total);
                    }
                    d_acc.turns = d_acc.turns.saturating_add(request_count);
                    d_acc.sessions.insert(session_id.clone());

                    let md_acc = model_daily_map
                        .entry((date.clone(), model_key.clone()))
                        .or_default();
                    update_model_meta(md_acc, &display_id, configured_name);
                    md_acc.total_tokens = md_acc.total_tokens.saturating_add(turn_total);
                    md_acc.cost_usd += turn_cost_usd;

                    let m_acc = model_map.entry(model_key).or_default();
                    update_model_meta(m_acc, &display_id, configured_name);
                    m_acc.total_tokens = m_acc.total_tokens.saturating_add(turn_total);
                    m_acc.input_tokens = m_acc.input_tokens.saturating_add(prompt_tokens);
                    m_acc.output_tokens = m_acc.output_tokens.saturating_add(out_tokens);
                    m_acc.cache_read_tokens = m_acc.cache_read_tokens.saturating_add(u.cache_read);
                    m_acc.cache_write_tokens =
                        m_acc.cache_write_tokens.saturating_add(u.cache_write);
                    m_acc.cost_usd += turn_cost_usd;
                    m_acc.turns = m_acc.turns.saturating_add(request_count);
                }
                SessionPayload::BashExecution {
                    command,
                    output,
                    exclude_from_context,
                    ..
                } => {
                    if !exclude_from_context {
                        ctx_tool_w += (command.chars().count() + output.chars().count()) as u64;
                    }
                }
                SessionPayload::Message { message }
                | SessionPayload::SubagentMessage { message, .. } => {
                    match message {
                        AgentMessage::User { content, .. } => {
                            for part in content {
                                match part {
                                    UserContentPart::Text { text } => {
                                        let (u, inj, sk) = classify_user_text_weights(&text);
                                        ctx_user_w += u;
                                        ctx_injected_w += inj;
                                        ctx_skill_w += sk;
                                    }
                                    UserContentPart::Image { .. } => {
                                        ctx_user_w += 1024;
                                    }
                                }
                            }
                        }
                        AgentMessage::ToolResult {
                            tool_name, content, ..
                        } => {
                            let mut chars = 0u64;
                            let mut looks_like_skill = false;
                            for part in content {
                                if let ToolResultContentPart::Text { text } = part {
                                    let len = text.chars().count() as u64;
                                    chars += len;
                                    if tool_name == "read" && text.contains("SKILL.md") {
                                        looks_like_skill = true;
                                    }
                                }
                            }
                            if looks_like_skill {
                                ctx_skill_w += chars;
                            } else {
                                ctx_tool_w += chars;
                            }
                        }
                        AgentMessage::Assistant {
                            content,
                            provider,
                            model,
                            usage: Some(u),
                            timestamp,
                            ..
                        } => {
                            if !counted_usage_entries.insert((
                                lineage.clone(),
                                parsed.id.clone(),
                                parsed.timestamp.clone(),
                            )) {
                                continue;
                            }
                            let turn_total = u.effective_total();
                            if turn_total == 0 {
                                continue;
                            }

                            let date = parse_local_date(&parsed.timestamp, timestamp);
                            let prompt_in = u
                                .input
                                .saturating_add(u.cache_read)
                                .saturating_add(u.cache_write);
                            let out_tokens = turn_total.saturating_sub(prompt_in).max(u.output);
                            let prompt_tokens = turn_total.saturating_sub(out_tokens);

                            let mut thinking_w = 0u64;
                            let mut tool_call_w = 0u64;
                            let mut reply_w = 0u64;
                            for part in &content {
                                match part {
                                    AssistantContentPart::Thinking { thinking, .. } => {
                                        thinking_w += thinking.chars().count() as u64;
                                    }
                                    AssistantContentPart::ToolCall {
                                        name, arguments, ..
                                    } => {
                                        tool_call_w += (name.chars().count()
                                            + arguments.to_string().chars().count())
                                            as u64;
                                    }
                                    AssistantContentPart::Text { text } => {
                                        reply_w += text.chars().count() as u64;
                                    }
                                }
                            }

                            // Distribute prompt tokens across system prompt, tool defs, skills, injected, user, and tool I/O
                            let in_parts = distribute_proportional(
                                prompt_tokens,
                                &[
                                    3200,           // System prompt base weight
                                    11000,          // Tool definitions JSON weight
                                    ctx_user_w,     // User messages
                                    ctx_injected_w, // Injected content (AGENTS.md / compaction / subagent)
                                    ctx_skill_w,    // Skill injections
                                    ctx_tool_w,     // Historical tool results & calls
                                ],
                            );
                            breakdown.system_prompt =
                                breakdown.system_prompt.saturating_add(in_parts[0]);
                            breakdown.tool_definitions =
                                breakdown.tool_definitions.saturating_add(in_parts[1]);
                            breakdown.user_messages =
                                breakdown.user_messages.saturating_add(in_parts[2]);
                            breakdown.injected_content =
                                breakdown.injected_content.saturating_add(in_parts[3]);
                            breakdown.skill_injections =
                                breakdown.skill_injections.saturating_add(in_parts[4]);
                            breakdown.tool_calls = breakdown.tool_calls.saturating_add(in_parts[5]);

                            // Distribute output tokens across thinking, tool calls, and assistant reply
                            let out_parts = distribute_proportional(
                                out_tokens,
                                &[thinking_w, tool_call_w, reply_w.max(1)],
                            );
                            breakdown.model_thinking =
                                breakdown.model_thinking.saturating_add(out_parts[0]);
                            breakdown.tool_calls =
                                breakdown.tool_calls.saturating_add(out_parts[1]);
                            breakdown.model_reply =
                                breakdown.model_reply.saturating_add(out_parts[2]);

                            // Add assistant's generated tool calls/reply to subsequent turn history weight
                            ctx_tool_w += tool_call_w;

                            // 按模型 ID 聚合用量，但费用仍优先按原始 provider/model 查询单价以保证花费精确。
                            let model_key = normalize_usage_model_id(&provider, &model);
                            let display_id = model_display_ids
                                .get(&model_key)
                                .cloned()
                                .unwrap_or_else(|| model_key.clone());
                            let lookup_key = format!(
                                "{}/{}",
                                provider.trim().to_ascii_lowercase(),
                                model.trim().to_ascii_lowercase()
                            );
                            let configured_name = model_names
                                .get(&lookup_key)
                                .or_else(|| model_names_by_id.get(&model_key))
                                .map(|s| s.as_str());
                            let turn_cost = configured_turn_cost(model_costs, &lookup_key, &model);
                            let turn_priced = turn_cost.is_some();
                            let turn_cost_usd = turn_cost
                                .map(|cost| {
                                    calculate_cost_usd(
                                        u.input,
                                        u.output,
                                        u.cache_read,
                                        u.cache_write,
                                        &cost,
                                    )
                                })
                                .unwrap_or(0.0);

                            total_tokens = total_tokens.saturating_add(turn_total);
                            total_input_tokens = total_input_tokens.saturating_add(prompt_tokens);
                            total_output_tokens = total_output_tokens.saturating_add(out_tokens);
                            total_cache_read_tokens =
                                total_cache_read_tokens.saturating_add(u.cache_read);
                            total_cache_write_tokens =
                                total_cache_write_tokens.saturating_add(u.cache_write);
                            total_cost_usd += turn_cost_usd;
                            if !turn_priced {
                                total_unpriced_tokens =
                                    total_unpriced_tokens.saturating_add(turn_total);
                                unpriced_models.insert(model_key.clone());
                            }
                            total_turns = total_turns.saturating_add(1);
                            counted_sessions.insert(session_id.clone());

                            let d_acc = daily_map.entry(date.clone()).or_default();
                            d_acc.total_tokens = d_acc.total_tokens.saturating_add(turn_total);
                            d_acc.input_tokens = d_acc.input_tokens.saturating_add(prompt_tokens);
                            d_acc.output_tokens = d_acc.output_tokens.saturating_add(out_tokens);
                            d_acc.cache_read_tokens =
                                d_acc.cache_read_tokens.saturating_add(u.cache_read);
                            d_acc.cost_usd += turn_cost_usd;
                            if !turn_priced {
                                d_acc.unpriced_tokens =
                                    d_acc.unpriced_tokens.saturating_add(turn_total);
                            }
                            d_acc.turns = d_acc.turns.saturating_add(1);
                            d_acc.sessions.insert(session_id.clone());

                            let md_acc = model_daily_map
                                .entry((date.clone(), model_key.clone()))
                                .or_default();
                            update_model_meta(md_acc, &display_id, configured_name);
                            md_acc.total_tokens = md_acc.total_tokens.saturating_add(turn_total);
                            md_acc.cost_usd += turn_cost_usd;

                            let m_acc = model_map.entry(model_key.clone()).or_default();
                            update_model_meta(m_acc, &display_id, configured_name);
                            m_acc.total_tokens = m_acc.total_tokens.saturating_add(turn_total);
                            m_acc.input_tokens = m_acc.input_tokens.saturating_add(prompt_tokens);
                            m_acc.output_tokens = m_acc.output_tokens.saturating_add(out_tokens);
                            m_acc.cache_read_tokens =
                                m_acc.cache_read_tokens.saturating_add(u.cache_read);
                            m_acc.cache_write_tokens =
                                m_acc.cache_write_tokens.saturating_add(u.cache_write);
                            m_acc.cost_usd += turn_cost_usd;
                            m_acc.turns = m_acc.turns.saturating_add(1);
                        }
                        AgentMessage::Assistant { usage: None, .. } => {}
                    }
                }
                _ => {}
            }
        }
    }

    let daily: Vec<UsageDailyPoint> = daily_map
        .into_iter()
        .map(|(date, acc)| UsageDailyPoint {
            date,
            total_tokens: acc.total_tokens,
            input_tokens: acc.input_tokens,
            output_tokens: acc.output_tokens,
            cache_read_tokens: acc.cache_read_tokens,
            cost_usd: acc.cost_usd,
            unpriced_tokens: acc.unpriced_tokens,
            sessions: acc.sessions.len() as u32,
            turns: acc.turns,
        })
        .collect();

    let model_daily: Vec<UsageModelDailyPoint> = model_daily_map
        .into_iter()
        .map(|((date, model_key), acc)| UsageModelDailyPoint {
            date,
            model_key,
            model_id: acc.model_id,
            model_name: acc.model_name,
            total_tokens: acc.total_tokens,
            cost_usd: acc.cost_usd,
        })
        .collect();

    let mut models: Vec<UsageModelSummary> = model_map
        .into_iter()
        .map(|(model_key, acc)| UsageModelSummary {
            model_key,
            model_id: acc.model_id,
            model_name: acc.model_name,
            total_tokens: acc.total_tokens,
            input_tokens: acc.input_tokens,
            output_tokens: acc.output_tokens,
            cache_read_tokens: acc.cache_read_tokens,
            cache_write_tokens: acc.cache_write_tokens,
            cost_usd: acc.cost_usd,
            turns: acc.turns,
        })
        .collect();
    models.sort_by_key(|a| std::cmp::Reverse(a.total_tokens));

    let active_days = daily.len() as u32;
    let mut unpriced_models: Vec<String> = unpriced_models.into_iter().collect();
    unpriced_models.sort();

    Ok(UsageStatsReport {
        today,
        total_tokens,
        total_input_tokens,
        total_output_tokens,
        total_cache_read_tokens,
        total_cache_write_tokens,
        total_cost_usd,
        unpriced_tokens: total_unpriced_tokens,
        unpriced_models,
        total_sessions: counted_sessions.len() as u32,
        total_turns,
        active_days,
        daily,
        model_daily,
        models,
        breakdown,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduplicates_forked_usage_entries_and_counts_auxiliary_requests() {
        let dir = std::env::temp_dir().join(format!("pragent-usage-fork-{}", uuid::Uuid::new_v4()));
        let workspace = dir.join("--repo--");
        std::fs::create_dir_all(&workspace).unwrap();
        let inherited_assistant = serde_json::json!({
            "id": "assistant-inherited",
            "parentId": null,
            "timestamp": "2026-12-13T10:00:01Z",
            "type": "message",
            "message": {
                "role": "assistant",
                "content": [{"type":"text", "text":"answer"}],
                "api": "openai-completions",
                "provider": "provider",
                "model": "model",
                "usage": {"input":10, "output":5, "cacheRead":0, "cacheWrite":0, "totalTokens":15},
                "timestamp": 1
            }
        });
        let inherited_auxiliary = serde_json::json!({
            "id": "aux-inherited",
            "parentId": "assistant-inherited",
            "timestamp": "2026-12-13T10:00:02Z",
            "type": "auxiliary_usage",
            "kind": "compaction",
            "provider": "provider",
            "model": "model",
            "usage": {"input":20, "output":5, "cacheRead":0, "cacheWrite":0, "totalTokens":25},
            "requestCount": 2
        });
        let parent = workspace.join("2026-12-13T10-00-00-000Z_parent.jsonl");
        let fork = workspace.join("2026-12-13T10-01-00-000Z_fork.jsonl");
        let parent_lines = [
            serde_json::json!({
                "type":"session", "version":3, "id":"parent-session",
                "timestamp":"2026-12-13T10:00:00Z", "cwd":"E:/PRAgent"
            }),
            inherited_assistant.clone(),
            inherited_auxiliary.clone(),
        ];
        std::fs::write(
            &parent,
            parent_lines
                .iter()
                .map(serde_json::Value::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();
        let fork_lines = [
            serde_json::json!({
                "type":"session", "version":3, "id":"fork-session",
                "timestamp":"2026-12-13T10:01:00Z", "cwd":"E:/PRAgent",
                "parentSession": parent.to_string_lossy()
            }),
            inherited_assistant,
            inherited_auxiliary,
            serde_json::json!({
                "id":"assistant-fork", "parentId":"aux-inherited",
                "timestamp":"2026-12-13T10:01:01Z", "type":"message",
                "message": {
                    "role":"assistant", "content":[{"type":"text", "text":"fork answer"}],
                    "api":"openai-completions", "provider":"provider", "model":"model",
                    "usage":{"input":30, "output":5, "cacheRead":0, "cacheWrite":0, "totalTokens":35},
                    "timestamp":2
                }
            }),
            serde_json::json!({
                "id":"aux-fork", "parentId":"assistant-fork",
                "timestamp":"2026-12-13T10:01:02Z", "type":"auxiliary_usage",
                "kind":"auto_title", "provider":"provider", "model":"model",
                "usage":{"input":5, "output":3, "cacheRead":1, "cacheWrite":1},
                "requestCount":1
            }),
        ];
        std::fs::write(
            &fork,
            fork_lines
                .iter()
                .map(serde_json::Value::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();

        let report = collect_usage_stats_from_dir(&dir, &HashMap::new()).unwrap();
        assert_eq!(report.total_tokens, 85);
        assert_eq!(report.total_turns, 5);
        assert_eq!(report.total_sessions, 2);
        assert_eq!(report.models.len(), 1);
        assert_eq!(report.models[0].turns, 5);
        assert_eq!(report.models[0].total_tokens, 85);
        let breakdown_total = report.breakdown.system_prompt
            + report.breakdown.tool_definitions
            + report.breakdown.user_messages
            + report.breakdown.injected_content
            + report.breakdown.skill_injections
            + report.breakdown.tool_calls
            + report.breakdown.model_thinking
            + report.breakdown.model_reply;
        assert_eq!(breakdown_total, report.total_tokens);

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn independent_sessions_with_identical_entry_ids_are_not_deduplicated() {
        let dir =
            std::env::temp_dir().join(format!("pragent-usage-collision-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        for id in ["one", "two"] {
            let header = serde_json::json!({"type":"session", "version":3, "id":id,
                "timestamp":"2026-12-13T10:00:00Z", "cwd":"repo"});
            let usage = serde_json::json!({"id":"identical", "parentId":null,
                "timestamp":"2026-12-13T10:00:01Z", "type":"auxiliary_usage",
                "kind":"auto_title", "provider":"p", "model":"m",
                "usage":{"input":10,"output":2,"totalTokens":12}});
            std::fs::write(
                dir.join(format!("{id}.jsonl")),
                format!("{header}\n{usage}\n"),
            )
            .unwrap();
        }
        let report = collect_usage_stats_from_dir(&dir, &HashMap::new()).unwrap();
        assert_eq!(report.total_tokens, 24);
        assert_eq!(report.total_turns, 2);
        assert_eq!(report.total_sessions, 2);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn collects_usage_with_conservation_and_multi_model_rollup() {
        let dir = std::env::temp_dir().join(format!("pragent-usage-{}", uuid::Uuid::new_v4()));
        let ws_dir = dir.join("--repo--");
        std::fs::create_dir_all(&ws_dir).unwrap();
        let file = ws_dir.join("2026-11-27T10-00-00-000Z_sess1.jsonl");
        let lines = [
            serde_json::json!({
                "type": "session",
                "version": 3,
                "id": "sess-1",
                "timestamp": "2026-11-27T10:00:00Z",
                "cwd": "E:/PRAgent"
            })
            .to_string(),
            serde_json::json!({
                "id": "u1",
                "parentId": null,
                "timestamp": "2026-11-27T10:00:01Z",
                "type": "message",
                "message": {
                    "role": "user",
                    "content": [{ "type": "text", "text": "Inspect repo" }],
                    "timestamp": 1764237601000i64
                }
            })
            .to_string(),
            serde_json::json!({
                "id": "a1",
                "parentId": "u1",
                "timestamp": "2026-11-27T10:00:05Z",
                "type": "message",
                "message": {
                    "role": "assistant",
                    "content": [
                        { "type": "thinking", "thinking": "Checking files now..." },
                        { "type": "toolCall", "id": "tc1", "name": "read", "arguments": { "path": "Cargo.toml" } },
                        { "type": "text", "text": "Done reading." }
                    ],
                    "api": "openai-completions",
                    "provider": "magpie",
                    "model": "glm-5.3-flash",
                    "usage": {
                        "input": 1000,
                        "output": 400,
                        "cacheRead": 500,
                        "cacheWrite": 0,
                        "totalTokens": 1900
                    },
                    "timestamp": 1764237605000i64
                }
            })
            .to_string(),
        ];
        std::fs::write(&file, lines.join("\n")).unwrap();

        let mut names = HashMap::new();
        names.insert(
            "magpie/glm-5.3-flash".to_string(),
            "GLM-5.3-Flash".to_string(),
        );

        let report = collect_usage_stats_from_dir(&dir, &names).unwrap();
        assert_eq!(report.total_tokens, 1900);
        assert_eq!(report.total_sessions, 1);
        assert_eq!(report.total_turns, 1);
        assert_eq!(report.models.len(), 1);
        assert_eq!(report.models[0].model_name, "GLM-5.3-Flash");
        assert!((report.total_cost_usd - 0.000365).abs() < 1e-9);
        assert!((report.models[0].cost_usd - 0.000365).abs() < 1e-9);

        let sum = report.breakdown.system_prompt
            + report.breakdown.tool_definitions
            + report.breakdown.user_messages
            + report.breakdown.injected_content
            + report.breakdown.skill_injections
            + report.breakdown.tool_calls
            + report.breakdown.model_thinking
            + report.breakdown.model_reply;
        assert_eq!(sum, report.total_tokens);
        assert!(report.breakdown.model_thinking > 0);
        assert!(report.breakdown.tool_calls > 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn aggregates_same_model_id_across_providers_and_preserves_provider_pricing() {
        let dir =
            std::env::temp_dir().join(format!("pragent-usage-merge-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("2026-12-10T10-00-00-000Z_merge.jsonl");
        let lines = [
            serde_json::json!({
                "type": "session",
                "version": 3,
                "id": "sess-merge",
                "timestamp": "2026-12-10T10:00:00Z",
                "cwd": "E:/PRAgent"
            }),
            // 供应商 relay-a 使用大写模型 ID 且无名称配置，单价 $2/1M 输入
            serde_json::json!({
                "id": "a1",
                "parentId": null,
                "timestamp": "2026-12-10T10:01:00Z",
                "type": "message",
                "message": {
                    "role": "assistant",
                    "content": [{ "type": "text", "text": "one" }],
                    "api": "openai-completions",
                    "provider": "relay-a",
                    "model": "GPT-6.2-Sol",
                    "usage": { "input": 1_000_000, "output": 0, "cacheRead": 500_000, "cacheWrite": 0, "totalTokens": 1_500_000 },
                    "timestamp": 1765360860000i64
                }
            }),
            // 供应商 relay-b 使用小写模型 ID，单价 $5/1M 输入
            serde_json::json!({
                "id": "a2",
                "parentId": "a1",
                "timestamp": "2026-12-10T10:02:00Z",
                "type": "message",
                "message": {
                    "role": "assistant",
                    "content": [{ "type": "text", "text": "two" }],
                    "api": "openai-completions",
                    "provider": "relay-b",
                    "model": "gpt-6.2-sol",
                    "usage": { "input": 1_000_000, "output": 100_000, "cacheRead": 0, "cacheWrite": 200_000, "totalTokens": 1_300_000 },
                    "timestamp": 1765360920000i64
                }
            }),
            // 自身供应商前缀 `openai/gpt-6.2-sol` 也应合并至同一模型 ID
            serde_json::json!({
                "id": "aux1",
                "parentId": "a2",
                "timestamp": "2026-12-10T10:03:00Z",
                "type": "auxiliary_usage",
                "kind": "auto_title",
                "provider": "openai",
                "model": "openai/gpt-6.2-sol",
                "usage": { "input": 100_000, "output": 50_000, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 150_000 },
                "requestCount": 2
            }),
        ];
        std::fs::write(
            &file,
            lines
                .iter()
                .map(serde_json::Value::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();

        let mut names = HashMap::new();
        names.insert("relay-b/gpt-6.2-sol".to_string(), "GPT-6.2-Sol".to_string());
        let mut costs = HashMap::new();
        costs.insert(
            "relay-a/gpt-6.2-sol".to_string(),
            ModelCost {
                input: Some(2.0),
                output: Some(10.0),
                cache_read: Some(0.2),
                cache_write: Some(0.0),
            },
        );
        costs.insert(
            "relay-b/gpt-6.2-sol".to_string(),
            ModelCost {
                input: Some(5.0),
                output: Some(10.0),
                cache_read: Some(0.0),
                cache_write: Some(1.0),
            },
        );

        let report = collect_usage_stats_from_dir_with_costs(&dir, &names, &costs).unwrap();
        assert_eq!(report.models.len(), 1);
        assert_eq!(report.model_daily.len(), 1);
        assert_eq!(report.models[0].model_key, "gpt-6.2-sol");
        assert_eq!(report.models[0].model_id, "gpt-6.2-sol");
        assert_eq!(report.models[0].model_name, "GPT-6.2-Sol");
        assert_eq!(report.models[0].total_tokens, 2_950_000);
        assert_eq!(report.models[0].input_tokens, 2_800_000);
        assert_eq!(report.models[0].output_tokens, 150_000);
        assert_eq!(report.models[0].cache_read_tokens, 500_000);
        assert_eq!(report.models[0].cache_write_tokens, 200_000);
        assert_eq!(report.models[0].turns, 4);
        assert_eq!(report.total_input_tokens, 2_800_000);
        assert_eq!(report.total_output_tokens, 150_000);
        assert_eq!(report.total_cache_read_tokens, 500_000);
        assert_eq!(report.total_cache_write_tokens, 200_000);
        // relay-a: 2.0 + 0.1 = 2.1; relay-b: 5.0 + 1.0 + 0.2 = 6.2; openai builtin (2.0/10.0): 0.2 + 0.5 = 0.7 -> 9.0
        assert!((report.total_cost_usd - 9.0).abs() < 1e-9);
        assert!((report.models[0].cost_usd - 9.0).abs() < 1e-9);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn forked_subagent_skips_inherited_parent_usage_entries() {
        use crate::config::models::ApiProtocol;
        use crate::llm::TokenUsage;
        let dir = std::env::temp_dir().join(format!("pragent-usage-fork-{}", uuid::Uuid::new_v4()));
        let cwd = dir.join("ws");
        std::fs::create_dir_all(&cwd).unwrap();

        let mut parent = crate::session::manager::SessionManager::create_with_options(
            &cwd,
            Some(&dir),
            true,
            "openai",
            "gpt-5",
            crate::config::settings::ThinkingLevel::Off,
            None,
        )
        .unwrap();
        let inherited = parent
            .append_payload(SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![AssistantContentPart::Text { text: "p".into() }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "openai".into(),
                    model: "gpt-5".into(),
                    usage: Some(TokenUsage {
                        input: 1000,
                        output: 200,
                        total_tokens: 1200,
                        ..Default::default()
                    }),
                    stop_reason: None,
                    error_message: None,
                    timestamp: 1,
                },
            })
            .unwrap();

        let descriptor = SessionPayload::SubagentDescriptor {
            mode: "fork".into(),
            label: "helper".into(),
            agent_provider: "openai".into(),
            agent_model: "gpt-5".into(),
            thinking_level: crate::config::settings::ThinkingLevel::Off,
            inherited_entry_count: 1,
            permission_mode: None,
        };
        let mut child = crate::session::manager::SessionManager::create_subagent_child(
            &cwd,
            true,
            Some(&dir),
            &parent.header.id,
            1,
            "openai",
            "gpt-5",
            crate::config::settings::ThinkingLevel::Off,
            std::slice::from_ref(&inherited),
            descriptor,
            None,
        )
        .unwrap();
        child
            .append_payload(SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![AssistantContentPart::Text { text: "c".into() }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "openai".into(),
                    model: "gpt-5".into(),
                    usage: Some(TokenUsage {
                        input: 300,
                        output: 100,
                        total_tokens: 400,
                        ..Default::default()
                    }),
                    stop_reason: None,
                    error_message: None,
                    timestamp: 3,
                },
            })
            .unwrap();

        let report = collect_usage_stats_from_dir(&dir, &HashMap::new()).unwrap();
        assert_eq!(report.total_tokens, 1600);
        assert_eq!(report.total_turns, 2);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn explicit_zero_model_cost_wins_over_builtin_price() {
        let mut costs = HashMap::new();
        costs.insert(
            "relay/gpt-6.2-sol".to_string(),
            ModelCost {
                input: Some(0.0),
                output: Some(0.0),
                cache_read: Some(0.0),
                cache_write: Some(0.0),
            },
        );
        let explicit = configured_turn_cost(&costs, "relay/gpt-6.2-sol", "gpt-6.2-sol").unwrap();
        assert_eq!(explicit.input, Some(0.0));
        assert_eq!(explicit.output, Some(0.0));

        let builtin =
            configured_turn_cost(&HashMap::new(), "openai/gpt-6.2-sol", "gpt-6.2-sol").unwrap();
        assert!(builtin.input.unwrap() > 0.0);

        let mut empty = HashMap::new();
        empty.insert("relay/gpt-6.2-sol".to_string(), ModelCost::default());
        assert!(configured_turn_cost(&empty, "relay/gpt-6.2-sol", "gpt-6.2-sol").is_some());
        assert!(
            configured_turn_cost(&HashMap::new(), "local/unpriced-model", "unpriced-model")
                .is_none()
        );
    }
}
