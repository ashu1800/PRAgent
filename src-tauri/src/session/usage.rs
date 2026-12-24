use std::collections::HashMap;
use std::path::Path;

use chrono::{DateTime, Local, TimeZone};
use serde::{Deserialize, Serialize};

use crate::config::models::{load_models_config, ModelCost};
use crate::config::paths::PiPaths;
use crate::config::pricing::lookup_builtin_model_cost;
use crate::error::AppResult;

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageModelDailyPoint {
    pub date: String,
    pub model_key: String,
    pub model_id: String,
    pub model_name: String,
    pub total_tokens: u64,
    pub cost_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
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

/// 生成用于跨供应商聚合的规范化模型 ID：去除首尾空白、统一小写，
/// 若模型 ID 前缀与记录自身的供应商 ID 重复（例如 `openai` + `openai/gpt-5`），则剥离该前缀。
pub(super) fn normalize_usage_model_id(provider: &str, model: &str) -> String {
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

pub(super) fn parse_local_date(ts_str: &str, epoch_ms: i64) -> String {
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

pub(super) fn distribute_proportional(total: u64, weights: &[u64]) -> Vec<u64> {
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
    let cache_path = super::usage_index::default_cache_path(&paths.agent_dir);
    super::usage_index::collect_cached(
        &paths.sessions_dir(),
        &cache_path,
        &model_names,
        &model_costs,
    )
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

pub(super) fn configured_turn_cost(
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
    super::usage_index::collect_fresh(sessions_root, model_names, model_costs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::{AgentMessage, AssistantContentPart, TokenUsage};
    use crate::session::schema::SessionPayload;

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
