use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::AppResult;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
pub enum ApiProtocol {
    #[serde(rename = "anthropic-messages")]
    AnthropicMessages,
    #[default]
    #[serde(rename = "openai-completions")]
    OpenaiCompletions,
    #[serde(rename = "openai-responses")]
    OpenaiResponses,
    #[serde(rename = "google-generative-ai")]
    GoogleGenerativeAi,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningLevelOption {
    pub level: String,
    pub api_value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelCost {
    pub input: Option<f64>,
    pub output: Option<f64>,
    pub cache_read: Option<f64>,
    pub cache_write: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct OpenAiCompat {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_store: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_developer_role: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_reasoning_effort: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_usage_in_streaming: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens_field: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requires_tool_result_name: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelDefinition {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api: Option<ApiProtocol>,
    #[serde(default)]
    pub reasoning: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reasoning_levels: Vec<ReasoningLevelOption>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<ModelCost>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compat: Option<OpenAiCompat>,
    #[serde(flatten)]
    pub extra: HashMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub base_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api: Option<ApiProtocol>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_policy: Option<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub headers: HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_header: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compat: Option<OpenAiCompat>,
    #[serde(default)]
    pub models: Vec<ModelDefinition>,
    #[serde(flatten)]
    pub extra: HashMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ModelsConfig {
    #[serde(rename = "$schema", skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    #[serde(default)]
    pub providers: HashMap<String, ProviderConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedModel {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub api: ApiProtocol,
    pub base_url: String,
    pub reasoning: bool,
    #[serde(default)]
    pub reasoning_levels: Vec<ReasoningLevelOption>,
    pub supports_image: bool,
    pub context_window: u32,
    pub max_tokens: u32,
    pub headers: HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<ModelCost>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_header: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compat: Option<OpenAiCompat>,
}

impl ResolvedModel {
    pub fn resolve_reasoning_effort(
        &self,
        level: crate::config::settings::ThinkingLevel,
    ) -> Option<String> {
        use crate::config::settings::ThinkingLevel;
        if !self.reasoning || level == ThinkingLevel::Off {
            return None;
        }
        let target = match level {
            ThinkingLevel::Minimal => "minimal",
            ThinkingLevel::Low => "low",
            ThinkingLevel::Medium => "medium",
            ThinkingLevel::High => "high",
            ThinkingLevel::Xhigh | ThinkingLevel::Max => "max",
            ThinkingLevel::Off => return None,
        };
        if !self.reasoning_levels.is_empty() {
            if let Some(found) = self.reasoning_levels.iter().find(|opt| {
                let norm = opt.level.to_ascii_lowercase();
                norm == target || (target == "max" && norm == "xhigh")
            }) {
                let val = found.api_value.trim();
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
        let fallback = match level {
            ThinkingLevel::Minimal | ThinkingLevel::Low => "low",
            ThinkingLevel::Medium => "medium",
            ThinkingLevel::High | ThinkingLevel::Xhigh | ThinkingLevel::Max => "high",
            ThinkingLevel::Off => return None,
        };
        Some(fallback.to_string())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedProvider {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub api: ApiProtocol,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_policy: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_header: Option<bool>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub headers: HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compat: Option<OpenAiCompat>,
    pub is_builtin: bool,
    pub models: Vec<ResolvedModel>,
}

pub fn load_models_config(path: &Path) -> AppResult<ModelsConfig> {
    if !path.exists() {
        return Ok(ModelsConfig::default());
    }
    let content = std::fs::read_to_string(path)?;
    if content.trim().is_empty() {
        return Ok(ModelsConfig::default());
    }
    Ok(serde_json::from_str(&content)?)
}

pub fn save_models_config(path: &Path, config: &ModelsConfig) -> AppResult<()> {
    let json = serde_json::to_string_pretty(config)?;
    crate::config::write_file_atomic(path, json.as_bytes())
}

fn builtin_model(
    id: &str,
    name: &str,
    api: Option<ApiProtocol>,
    reasoning: bool,
    supports_image: bool,
    context_window: u32,
    max_tokens: u32,
) -> ModelDefinition {
    ModelDefinition {
        id: id.to_string(),
        name: Some(name.to_string()),
        api,
        reasoning,
        reasoning_levels: Vec::new(),
        input: Some(if supports_image {
            vec!["text".to_string(), "image".to_string()]
        } else {
            vec!["text".to_string()]
        }),
        context_window: Some(context_window),
        max_tokens: Some(max_tokens),
        cost: None,
        headers: None,
        compat: None,
        extra: HashMap::new(),
    }
}

fn builtin_provider(
    name: &str,
    base_url: &str,
    api: ApiProtocol,
    auth_header: Option<bool>,
    models: Vec<ModelDefinition>,
) -> ProviderConfig {
    ProviderConfig {
        name: Some(name.to_string()),
        base_url: base_url.to_string(),
        api: Some(api),
        auth_header,
        models,
        ..Default::default()
    }
}

/// Default provider/model presets documented in `docs/01-BACKEND-CORE-AND-PROVIDERS.md`.
/// `models.json` may override any field of these providers.
pub fn builtin_providers() -> Vec<(String, ProviderConfig)> {
    vec![
        (
            "anthropic".to_string(),
            builtin_provider(
                "Anthropic",
                "https://api.anthropic.com",
                ApiProtocol::AnthropicMessages,
                None,
                vec![
                    builtin_model(
                        "claude-sonnet-4-5",
                        "Claude Sonnet 4.5",
                        None,
                        true,
                        true,
                        200_000,
                        64_000,
                    ),
                    builtin_model(
                        "claude-opus-4-1",
                        "Claude Opus 4.1",
                        None,
                        true,
                        true,
                        200_000,
                        32_000,
                    ),
                    builtin_model(
                        "claude-3-7-sonnet-latest",
                        "Claude 3.7 Sonnet",
                        None,
                        true,
                        true,
                        200_000,
                        64_000,
                    ),
                    builtin_model(
                        "claude-3-5-sonnet-latest",
                        "Claude 3.5 Sonnet",
                        None,
                        false,
                        true,
                        200_000,
                        8_192,
                    ),
                    builtin_model(
                        "claude-3-5-haiku-latest",
                        "Claude 3.5 Haiku",
                        None,
                        false,
                        true,
                        200_000,
                        8_192,
                    ),
                ],
            ),
        ),
        (
            "openai".to_string(),
            builtin_provider(
                "OpenAI",
                "https://api.openai.com/v1",
                ApiProtocol::OpenaiResponses,
                None,
                vec![
                    builtin_model("gpt-5", "GPT-5", None, true, true, 400_000, 128_000),
                    builtin_model(
                        "gpt-5-mini",
                        "GPT-5 mini",
                        None,
                        true,
                        true,
                        400_000,
                        128_000,
                    ),
                    builtin_model("o3", "o3", None, true, true, 200_000, 100_000),
                    builtin_model("o4-mini", "o4-mini", None, true, true, 200_000, 100_000),
                    builtin_model(
                        "gpt-4.1",
                        "GPT-4.1",
                        Some(ApiProtocol::OpenaiCompletions),
                        false,
                        true,
                        1_047_576,
                        32_768,
                    ),
                    builtin_model(
                        "gpt-4o",
                        "GPT-4o",
                        Some(ApiProtocol::OpenaiCompletions),
                        false,
                        true,
                        128_000,
                        16_384,
                    ),
                ],
            ),
        ),
        (
            "google".to_string(),
            builtin_provider(
                "Google Gemini",
                "https://generativelanguage.googleapis.com/v1beta",
                ApiProtocol::GoogleGenerativeAi,
                None,
                vec![
                    builtin_model(
                        "gemini-2.5-pro",
                        "Gemini 2.5 Pro",
                        None,
                        true,
                        true,
                        1_048_576,
                        65_536,
                    ),
                    builtin_model(
                        "gemini-2.5-flash",
                        "Gemini 2.5 Flash",
                        None,
                        true,
                        true,
                        1_048_576,
                        65_536,
                    ),
                ],
            ),
        ),
        (
            "deepseek".to_string(),
            builtin_provider(
                "DeepSeek",
                "https://api.deepseek.com/v1",
                ApiProtocol::OpenaiCompletions,
                None,
                vec![
                    builtin_model(
                        "deepseek-chat",
                        "DeepSeek Chat",
                        None,
                        false,
                        false,
                        128_000,
                        8_192,
                    ),
                    builtin_model(
                        "deepseek-reasoner",
                        "DeepSeek Reasoner",
                        None,
                        true,
                        false,
                        128_000,
                        65_536,
                    ),
                ],
            ),
        ),
        (
            "openrouter".to_string(),
            builtin_provider(
                "OpenRouter",
                "https://openrouter.ai/api/v1",
                ApiProtocol::OpenaiCompletions,
                None,
                vec![
                    builtin_model(
                        "openai/gpt-4o",
                        "OpenAI GPT-4o",
                        None,
                        false,
                        true,
                        128_000,
                        16_384,
                    ),
                    builtin_model(
                        "anthropic/claude-sonnet-4",
                        "Claude Sonnet 4",
                        None,
                        true,
                        true,
                        200_000,
                        64_000,
                    ),
                    builtin_model(
                        "google/gemini-2.5-pro",
                        "Gemini 2.5 Pro",
                        None,
                        true,
                        true,
                        1_048_576,
                        65_536,
                    ),
                    builtin_model(
                        "deepseek/deepseek-chat",
                        "DeepSeek Chat",
                        None,
                        false,
                        false,
                        128_000,
                        8_192,
                    ),
                ],
            ),
        ),
        (
            "ollama".to_string(),
            builtin_provider(
                "Ollama",
                "http://localhost:11434/v1",
                ApiProtocol::OpenaiCompletions,
                Some(false),
                vec![
                    builtin_model("llama3.1", "Llama 3.1", None, false, false, 131_072, 8_192),
                    builtin_model(
                        "qwen2.5-coder",
                        "Qwen 2.5 Coder",
                        None,
                        false,
                        false,
                        32_768,
                        8_192,
                    ),
                    builtin_model(
                        "deepseek-r1",
                        "DeepSeek R1",
                        None,
                        true,
                        false,
                        131_072,
                        8_192,
                    ),
                ],
            ),
        ),
    ]
}

pub fn build_resolved_providers(custom: &ModelsConfig) -> Vec<ResolvedProvider> {
    let mut merged: Vec<(String, ProviderConfig, bool)> = builtin_providers()
        .into_iter()
        .map(|(id, cfg)| (id, cfg, true))
        .collect();

    for (provider_id, cfg) in &custom.providers {
        if let Some((_, base, _)) = merged.iter_mut().find(|(id, _, _)| id == provider_id) {
            if !cfg.base_url.trim().is_empty() {
                base.base_url = cfg.base_url.clone();
            }
            if cfg.name.is_some() {
                base.name = cfg.name.clone();
            }
            if cfg.api.is_some() {
                base.api = cfg.api;
            }
            if cfg.api_key.is_some() {
                base.api_key = cfg.api_key.clone();
            }
            if cfg.retry_policy.is_some() {
                base.retry_policy = cfg.retry_policy.clone();
            }
            base.headers.extend(cfg.headers.clone());
            if cfg.auth_header.is_some() {
                base.auth_header = cfg.auth_header;
            }
            if cfg.compat.is_some() {
                base.compat = cfg.compat.clone();
            }
            if !cfg.models.is_empty() {
                base.models = cfg.models.clone();
            }
            base.extra.extend(cfg.extra.clone());
        } else {
            merged.push((provider_id.clone(), cfg.clone(), false));
        }
    }

    let mut list: Vec<ResolvedProvider> = merged
        .into_iter()
        .map(|(provider_id, cfg, is_builtin)| {
            let api = cfg.api.unwrap_or(ApiProtocol::OpenaiCompletions);
            let resolved_models = cfg
                .models
                .iter()
                .map(|m| {
                    to_resolved_model(
                        &provider_id,
                        &cfg.base_url,
                        m.api.unwrap_or(api),
                        &cfg.headers,
                        cfg.auth_header,
                        cfg.compat.as_ref(),
                        m,
                    )
                })
                .collect();
            let name = cfg
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&provider_id)
                .to_string();
            ResolvedProvider {
                id: provider_id,
                name,
                base_url: cfg.base_url.trim().to_string(),
                api,
                retry_policy: cfg.retry_policy.clone(),
                auth_header: cfg.auth_header,
                headers: cfg.headers.clone(),
                compat: cfg.compat.clone(),
                is_builtin,
                models: resolved_models,
            }
        })
        .collect();

    list.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
    list
}

fn to_resolved_model(
    provider_id: &str,
    base_url: &str,
    api: ApiProtocol,
    provider_headers: &HashMap<String, String>,
    auth_header: Option<bool>,
    provider_compat: Option<&OpenAiCompat>,
    def: &ModelDefinition,
) -> ResolvedModel {
    let mut headers = provider_headers.clone();
    if let Some(ref mh) = def.headers {
        for (k, v) in mh {
            headers.insert(k.clone(), v.clone());
        }
    }
    let compat = def.compat.clone().or_else(|| provider_compat.cloned());
    let supports_image = def
        .input
        .as_ref()
        .map(|v| v.iter().any(|x| x == "image"))
        .unwrap_or(false);
    ResolvedModel {
        id: def.id.clone(),
        name: def.name.clone().unwrap_or_else(|| def.id.clone()),
        provider: provider_id.to_string(),
        api: def.api.unwrap_or(api),
        base_url: base_url.trim_end_matches('/').to_string(),
        reasoning: def.reasoning,
        reasoning_levels: def.reasoning_levels.clone(),
        supports_image,
        context_window: def.context_window.unwrap_or(128_000),
        max_tokens: def.max_tokens.unwrap_or(8_192),
        headers,
        cost: def.cost.clone(),
        auth_header,
        compat,
    }
}

pub fn find_resolved_model(
    providers: &[ResolvedProvider],
    provider_id: &str,
    model_id: &str,
) -> Option<ResolvedModel> {
    if provider_id.trim().is_empty() || model_id.trim().is_empty() {
        return None;
    }
    if let Some(p) = providers.iter().find(|p| p.id == provider_id) {
        if let Some(m) = p.models.iter().find(|m| m.id == model_id) {
            return Some(m.clone());
        }
        // Fallback: allow arbitrary model_id on a configured provider
        return Some(ResolvedModel {
            id: model_id.to_string(),
            name: model_id.to_string(),
            provider: p.id.clone(),
            api: p.api,
            base_url: p.base_url.trim_end_matches('/').to_string(),
            reasoning: false,
            reasoning_levels: Vec::new(),
            supports_image: false,
            context_window: 128_000,
            max_tokens: 8_192,
            headers: p.headers.clone(),
            cost: None,
            auth_header: p.auth_header,
            compat: p.compat.clone(),
        });
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectiveRetryPolicy {
    pub enabled: bool,
    pub max_retries: u32,
    pub base_delay_ms: u64,
    pub max_delay_ms: u64,
}

/// Resolves effective retry parameters from provider override (`retryPolicy`) and global settings.
pub fn resolve_provider_retry(
    providers: &[ResolvedProvider],
    provider_id: &str,
    global_retry: Option<&crate::config::settings::RetrySettings>,
) -> EffectiveRetryPolicy {
    let base_enabled = global_retry.and_then(|r| r.enabled).unwrap_or(true);
    let base_retries = global_retry.and_then(|r| r.max_retries).unwrap_or(3);
    let base_delay = global_retry.and_then(|r| r.base_delay_ms).unwrap_or(1500);
    let max_delay = global_retry.and_then(|r| r.max_delay_ms).unwrap_or(15000);

    let policy = providers
        .iter()
        .find(|p| p.id == provider_id)
        .and_then(|p| p.retry_policy.as_deref())
        .map(str::trim);

    match policy {
        Some("none") | Some("off") => EffectiveRetryPolicy {
            enabled: false,
            max_retries: 0,
            base_delay_ms: base_delay,
            max_delay_ms: max_delay,
        },
        Some("aggressive") => EffectiveRetryPolicy {
            enabled: true,
            max_retries: base_retries.max(6),
            base_delay_ms: base_delay.min(1000),
            max_delay_ms: max_delay.max(30_000),
        },
        _ => EffectiveRetryPolicy {
            enabled: base_enabled,
            max_retries: base_retries,
            base_delay_ms: base_delay,
            max_delay_ms: max_delay,
        },
    }
}

/// Checks whether a model passes the configured `enabledModels` scope filter.
/// Empty or unset scope lists allow all configured models.
pub fn is_model_enabled(enabled_models: Option<&[String]>, provider: &str, model_id: &str) -> bool {
    let Some(patterns) = enabled_models else {
        return true;
    };
    if patterns.is_empty() {
        return true;
    }
    let full = format!("{provider}/{model_id}").to_ascii_lowercase();
    let mid = model_id.to_ascii_lowercase();
    patterns.iter().any(|pat| {
        let p = pat.trim().to_ascii_lowercase();
        if p.is_empty() {
            return false;
        }
        if let Some(prefix) = p.strip_suffix("/*") {
            return provider.eq_ignore_ascii_case(prefix);
        }
        if p.contains('/') {
            full == p
        } else {
            mid == p
        }
    })
}
