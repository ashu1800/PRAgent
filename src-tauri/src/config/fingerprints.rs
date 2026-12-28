use std::collections::BTreeMap;
use std::sync::LazyLock;

use lmfpd::AnalysisResult;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::auth::AuthStore;
use super::models::{ModelsConfig, ResolvedModel, ResolvedProvider};
use super::paths::PiPaths;
use super::pricing::normalize_model_key;
use crate::error::AppResult;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Grade {
    Full,
    Partial,
    Degraded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MatchKind {
    Exact,
    Snapshot,
    Alias,
    DifferentSnapshot,
    SameFamily,
    CrossFamily,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelFingerprint {
    pub provider: String,
    pub model_id: String,
    pub grade: Option<Grade>,
    #[serde(default)]
    pub match_kind: Option<MatchKind>,
    #[serde(default)]
    pub badge_version: Option<String>,
    pub closest: String,
    pub confidence: Option<f64>,
    pub target_rank: Option<usize>,
    pub tested_at: i64,
    #[serde(default)]
    pub reference_version: Option<String>,
}

// 只拆末尾的有效日期，保留型号代际、规格和快照年份。MMDD 不猜年份。
fn reference_key(id: &str) -> (String, Option<String>) {
    static DATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"-(?:[0-9]{4}|[0-9]{6}|20[0-9]{6}|20[0-9]{2}-[0-9]{2}-[0-9]{2})$").unwrap()
    });
    let mut key = normalize_model_key(id);
    let Some(start) = DATE.find(&key).map(|m| m.start()) else {
        return (key, None);
    };
    let digits = key[start + 1..].replace('-', "");
    let date = match digits.len() {
        4 => format!("2000{digits}"),
        6 => format!("20{digits}"),
        _ => digits.clone(),
    };
    if chrono::NaiveDate::parse_from_str(&date, "%Y%m%d").is_err() {
        return (key, None);
    }
    key.truncate(start);
    (key, Some(if digits.len() == 4 { digits } else { date }))
}

fn is_v41_flash(id: &str) -> bool {
    matches!(id, "deepseek-flash" | "deepseek-v4.1-flash")
}

fn same_model(declared: &str, reference: &str) -> bool {
    if declared == reference || (is_v41_flash(declared) && is_v41_flash(reference)) {
        return true;
    }
    // 仅已知的滚动别名允许省略代际；DeepSeek Flash 固定到 V4.1，不含 V4。
    static VERSION: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"-?[vk]?[0-9]+(?:[.-][0-9]+)*").unwrap());
    matches!(
        declared,
        "claude-sonnet"
            | "claude-opus"
            | "claude-haiku"
            | "claude-fable"
            | "gemini-flash"
            | "gemini-flash-lite"
            | "gemini-pro"
            | "qwen-max"
            | "qwen-flash"
            | "glm-fast"
            | "glm-flash"
            | "kimi-pro"
            | "kimi-fast"
            | "deepseek-pro"
            | "gpt-mini"
    ) && VERSION.replace(reference, "") == declared
}

/// Dubias 给出库内排名；三档徽章描述的是与声明型号的匹配程度，不是能力分。
pub fn summarize(
    model: &ResolvedModel,
    ranked: &[AnalysisResult],
    version: String,
) -> ModelFingerprint {
    let first = &ranked[0];
    let (declared, pinned) = reference_key(&model.id);
    // 按排名找第一个合格项，不能让靠后的同名基础型号遮住排名更高的快照。
    let target = ranked.iter().position(|r| {
        let (base, snapshot) = reference_key(&r.model);
        same_model(&declared, &base) && (pinned.is_none() || pinned == snapshot)
    });
    let (closest, snapshot) = reference_key(&first.model);
    let match_kind = target.map(|i| match i {
        0 if declared != closest => MatchKind::Alias,
        0 if pinned.is_none() && snapshot.is_some() => MatchKind::Snapshot,
        0 => MatchKind::Exact,
        _ if ranked[i].family != first.family => MatchKind::CrossFamily,
        _ if same_model(&declared, &closest) => MatchKind::DifferentSnapshot,
        _ => MatchKind::SameFamily,
    });
    let confident = first.probability.is_some_and(|p| p >= 0.8);
    let grade = match target {
        Some(0) if confident => Some(Grade::Full),
        Some(i) if i < 3 || ranked[i].family == first.family => Some(Grade::Partial),
        Some(_) if confident => Some(Grade::Degraded),
        _ => None,
    };
    let badge_version = (grade == Some(Grade::Full) && pinned.is_none() && is_v41_flash(&declared))
        .then(|| {
            snapshot.map_or_else(
                || "V4.1".to_owned(),
                |date| date[date.len() - 4..].to_owned(),
            )
        });
    ModelFingerprint {
        provider: model.provider.clone(),
        model_id: model.id.clone(),
        grade,
        match_kind,
        badge_version,
        closest: first.display_name.clone(),
        confidence: first.probability,
        target_rank: target.map(|i| i + 1),
        tested_at: chrono::Utc::now().timestamp_millis(),
        reference_version: Some(version),
    }
}

const FILE: &str = "model-fingerprints.json";

#[derive(Serialize, Deserialize)]
struct Entry {
    route: String,
    result: ModelFingerprint,
}

// 只在本地比对连接配置，不把凭据、请求头或它们的摘要发送给 WebView。
pub(crate) fn route(model: &ResolvedModel, key: Option<&str>) -> String {
    let headers: BTreeMap<_, _> = model.headers.iter().collect();
    let data =
        serde_json::to_vec(&(&model.base_url, model.api, model.auth_header, headers, key)).unwrap();
    format!("{:x}", Sha256::digest(data))
}

fn read(paths: &PiPaths) -> Vec<Entry> {
    // 可重建的测试记录损坏时不影响加载聊天配置。
    std::fs::read(paths.agent_dir.join(FILE))
        .ok()
        .and_then(|data| serde_json::from_slice(&data).ok())
        .unwrap_or_default()
}

pub fn list(
    paths: &PiPaths,
    providers: &[ResolvedProvider],
    config: &ModelsConfig,
    auth: &AuthStore,
) -> Vec<ModelFingerprint> {
    read(paths)
        .into_iter()
        .filter_map(|entry| {
            let result = entry.result;
            let provider = providers.iter().find(|p| p.id == result.provider)?;
            let model = provider.models.iter().find(|m| m.id == result.model_id)?;
            let key = auth.resolve_model_key(model, config);
            (entry.route == route(model, key.as_deref())).then_some(result)
        })
        .collect()
}

pub fn save(
    paths: &PiPaths,
    model: &ResolvedModel,
    key: Option<&str>,
    result: &ModelFingerprint,
) -> AppResult<()> {
    let mut entries = read(paths);
    entries.retain(|e| e.result.provider != model.provider || e.result.model_id != model.id);
    entries.push(Entry {
        route: route(model, key),
        result: result.clone(),
    });
    super::write_file_atomic_private(&paths.agent_dir.join(FILE), &serde_json::to_vec(&entries)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::models::build_resolved_providers;

    fn candidate(id: &str, family: &str) -> AnalysisResult {
        AnalysisResult {
            model: id.into(),
            display_name: id.into(),
            family: family.into(),
            family_name: family.into(),
            score: 0.0,
            probability: None,
        }
    }

    fn test_model(id: &str) -> ResolvedModel {
        let config = serde_json::from_value(serde_json::json!({"providers": {
            "test": {"models": [{"id": id}]}
        }}))
        .unwrap();
        build_resolved_providers(&config).remove(0).models.remove(0)
    }

    #[test]
    fn rolling_ids_use_the_best_matching_snapshot_rank() {
        let mut ranked = [
            candidate("deepseek-v4.1-flash-1214", "deepseek"),
            candidate("gpt-5.4", "gpt"),
            candidate("qwen3.8-max-0902", "qwen"),
            candidate("deepseek-v4.1-flash", "deepseek"),
            candidate("deepseek-v4.1-flash-1017", "deepseek"),
        ];
        ranked[0].probability = Some(0.96);
        let evaluate =
            |id: &str, ranked: &[AnalysisResult]| summarize(&test_model(id), ranked, "v1".into());
        for (id, kind, badge) in [
            ("deepseek-v4.1-flash", MatchKind::Snapshot, Some("1214")),
            ("deepseek-flash", MatchKind::Alias, Some("1214")),
            ("deepseek-v4.1-flash-1214", MatchKind::Exact, None),
        ] {
            let result = evaluate(id, &ranked);
            assert_eq!(
                (result.grade, result.target_rank),
                (Some(Grade::Full), Some(1)),
                "{id}"
            );
            assert_eq!(result.match_kind, Some(kind));
            assert_eq!(result.badge_version.as_deref(), badge);
        }
        let pinned = evaluate("deepseek-v4.1-flash-1017", &ranked);
        assert_eq!(pinned.grade, Some(Grade::Partial));
        assert_eq!(pinned.match_kind, Some(MatchKind::DifferentSnapshot));
        assert_eq!(evaluate("deepseek-v4.1-flash-1230", &ranked).grade, None);
        ranked.swap(0, 1);
        ranked[0].probability = Some(0.97);
        let result = evaluate("deepseek-v4.1-flash", &ranked);
        assert_eq!(
            (result.grade, result.target_rank),
            (Some(Grade::Partial), Some(2))
        );
        assert_eq!(result.badge_version, None);
        assert_eq!(evaluate("qwen3.8-max", &ranked).target_rank, Some(3));
        ranked[1] = candidate("gemini-3.8-flash", "gemini");
        let result = evaluate("deepseek-flash", &ranked);
        assert_eq!(result.grade, Some(Grade::Degraded));
        assert_eq!(result.badge_version, None);
    }

    #[test]
    fn flash_badge_uses_only_a_confident_v41_match() {
        let model = test_model("deepseek/deepseek-flash");
        for (id, confidence, badge) in [
            ("deepseek-v4.1-flash-1017", 0.8, Some("1017")),
            ("deepseek-v4.1-flash-2027-01-09", 0.94, Some("0109")),
            ("deepseek-v4.1-flash", 0.95, Some("V4.1")),
            ("deepseek-v4.1-flash-1214", 0.79, None),
            ("deepseek-v4-flash-0731", 0.95, None),
            ("deepseek-v4.1-fast", 0.95, None),
            ("deepseek-v4-pro", 0.95, None),
        ] {
            let mut ranked = [
                candidate(id, "deepseek"),
                candidate("deepseek-v4.1-flash-1214", "deepseek"),
            ];
            ranked[0].probability = Some(confidence);
            let result = summarize(&model, &ranked, "v1".into());
            let expected = if badge.is_some() {
                Grade::Full
            } else {
                Grade::Partial
            };
            assert_eq!(result.grade, Some(expected), "{id}");
            assert_eq!(result.badge_version.as_deref(), badge, "{id}");
        }
    }

    #[test]
    fn snapshots_and_aliases_preserve_product_tiers_and_explicit_dates() {
        for (id, reference, grade) in [
            ("qwen-max", "qwen3.8-max-0902", Some(Grade::Full)),
            ("gemini-flash-latest", "gemini-3.8-flash", Some(Grade::Full)),
            ("gemini-flash-latest", "gemini-3.5-flash-lite", None),
            (
                "anthropic/claude-sonnet-4-6-20261001",
                "claude-sonnet-4.6-261001",
                Some(Grade::Full),
            ),
            ("claude-sonnet-4-6-20261001", "claude-sonnet-4.6", None),
            (
                "claude-sonnet-4-6-20261001",
                "claude-sonnet-4.6-2027-10-01",
                None,
            ),
            ("gpt-5.4-mini", "gpt-5.4-mini-20261214", Some(Grade::Full)),
            ("gpt-5.4", "gpt-5.4-mini-20261214", None),
            ("gpt-5.4", "gpt-5.4-4096", None),
        ] {
            let mut first = candidate(reference, "test");
            first.probability = Some(0.95);
            let result = summarize(&test_model(id), &[first], "v1".into());
            assert_eq!(result.grade, grade, "{id} vs {reference}");
            assert_eq!(result.badge_version, None);
        }
    }

    #[test]
    fn grades_follow_reference_rank_family_and_confidence() {
        let mut model = test_model("anthropic/claude-sonnet-4-6");
        let mut ranked = [
            candidate("claude-sonnet-4.6", "claude"),
            candidate("gpt-5.4", "gpt"),
            candidate("gemini-2.5-pro", "gemini"),
            candidate("claude-opus-4.6", "claude"),
        ];
        let evaluate = |model: &ResolvedModel, ranked: &[AnalysisResult]| {
            summarize(model, ranked, "v1".into())
        };
        ranked[0].probability = Some(0.8);
        assert_eq!(evaluate(&model, &ranked).grade, Some(Grade::Full));
        ranked[0].probability = Some(0.799);
        assert_eq!(evaluate(&model, &ranked).grade, Some(Grade::Partial));
        ranked[0].probability = Some(0.95);
        model.id = "claude-opus-4-6".into();
        assert_eq!(evaluate(&model, &ranked).grade, Some(Grade::Partial));
        model.id = "gemini-2.5-pro".into();
        assert_eq!(evaluate(&model, &ranked).grade, Some(Grade::Partial));
        ranked.swap(2, 3);
        assert_eq!(evaluate(&model, &ranked).grade, Some(Grade::Degraded));
        ranked[0].probability = Some(0.79);
        assert_eq!(evaluate(&model, &ranked).grade, None);
        ranked[0].probability = Some(0.98);
        model.id = "gpt-5.4-mini".into();
        let missing = evaluate(&model, &ranked);
        assert_eq!(missing.grade, None);
        assert_eq!(missing.target_rank, None);
        assert_eq!(missing.closest, "claude-sonnet-4.6");
    }

    #[test]
    fn fingerprint_cache_tracks_the_bound_profile_not_the_primary_key() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let paths = PiPaths::resolve_with_dir(Some(&dir));
        let mut config: ModelsConfig = serde_json::from_value(serde_json::json!({"providers": {
            "gw": {"apiKeys":[{"id":"default"}, {"id":"b"}], "models":[{"id":"target", "apiKeyId":"b"}]}
        }})).unwrap();
        let mut auth: AuthStore = serde_json::from_value(serde_json::json!({
            "gw":{"type":"api_key","key":"first"}, "gw::key:b":{"type":"api_key","key":"second"}
        }))
        .unwrap();
        let providers = build_resolved_providers(&config);
        let model = &providers[0].models[0];
        let result = summarize(model, &[candidate("target", "test")], "v1".into());
        save(&paths, model, Some("second"), &result).unwrap();
        auth.entries.remove("gw");
        assert_eq!(list(&paths, &providers, &config, &auth).len(), 1);
        config.providers.get_mut("gw").unwrap().models[0].api_key_id = None;
        assert!(list(&paths, &build_resolved_providers(&config), &config, &auth).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn saved_results_are_specific_to_provider_model_and_connection() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let paths = PiPaths::resolve_with_dir(Some(&dir));
        let mut config: ModelsConfig = serde_json::from_value(serde_json::json!({"providers": {
            "first": {"apiKey": "mock-credential", "headers": {"X-Test":"mock-header"}, "models": [{"id":"gpt-5.4"}]},
            "second": {"models": [{"id":"gpt-5.4"}]}
        }})).unwrap();
        let auth = AuthStore::default();
        let mut providers = build_resolved_providers(&config);
        let model = &providers[0].models[0];
        let result = summarize(model, &[candidate("gpt-5.4", "gpt")], "v1".into());
        save(&paths, model, Some("mock-credential"), &result).unwrap();
        let data = std::fs::read_to_string(dir.join(FILE)).unwrap();
        assert!(!data.contains("mock-credential") && !data.contains("mock-header"));
        let saved = list(&paths, &providers, &config, &auth);
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].provider, "first");
        assert_eq!(saved[0].reference_version.as_deref(), Some("v1"));
        providers[0].models[0].base_url.push_str("/v2");
        assert!(list(&paths, &providers, &config, &auth).is_empty());
        config.providers.get_mut("first").unwrap().api_key = Some("changed".into());
        assert!(list(&paths, &build_resolved_providers(&config), &config, &auth).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
