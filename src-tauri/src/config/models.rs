use std::collections::HashMap;
use std::num::NonZeroU32;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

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

impl From<&str> for ReasoningLevelOption {
    fn from(level: &str) -> Self {
        Self {
            level: level.to_string(),
            api_value: level.to_string(),
        }
    }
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_ttl: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_cache_retention: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelDefinition {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key_id: Option<String>,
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
    pub compaction_keep_recent_tokens: Option<NonZeroU32>,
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
pub struct ApiKeyConfig {
    pub id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api: Option<ApiProtocol>,
    /// IPC-only hint populated from auth.json; never persisted in models.json.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_api_key: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub base_url: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub disabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api: Option<ApiProtocol>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub api_keys: Vec<ApiKeyConfig>,
    /// IPC-only hint: `config_get_state` strips `api_key` before sending `models.json` to the
    /// webview and reports whether a key is stored instead. Never written to disk.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_api_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_policy: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub retry_status_codes: Vec<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_status_max_retries: Option<u32>,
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

impl ProviderConfig {
    // 未绑定的旧模型使用默认密钥；默认密钥已移除时与编辑器一样使用第一项。
    pub(crate) fn default_key_id(&self) -> Option<&str> {
        self.api_keys
            .iter()
            .find(|key| key.id == "default")
            .or_else(|| self.api_keys.first())
            .map(|key| key.id.as_str())
    }

    pub(crate) fn key_protocol(&self, key_id: Option<&str>) -> ApiProtocol {
        key_id
            .or_else(|| self.default_key_id())
            .and_then(|id| self.api_keys.iter().find(|key| key.id == id))
            .and_then(|key| key.api)
            .or(self.api)
            .unwrap_or_default()
    }
}

impl ModelsConfig {
    pub(crate) fn model_key_id(&self, model: &ResolvedModel) -> Option<&str> {
        let provider = self.providers.get(&model.provider)?;
        provider
            .models
            .iter()
            .find(|entry| entry.id == model.id)
            .and_then(|entry| entry.api_key_id.as_deref())
            .or_else(|| provider.default_key_id())
    }
}

/// 全局模型配置中的桌面协议。模型名和供应商不能授予输入能力。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopProfile {
    #[default]
    ReadOnly,
    Pixels,
    Relative1000,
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
    #[serde(default)]
    pub desktop_profile: DesktopProfile,
    pub context_window: u32,
    pub max_tokens: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compaction_keep_recent_tokens: Option<NonZeroU32>,
    pub headers: HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<ModelCost>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_header: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compat: Option<OpenAiCompat>,
}

impl ResolvedModel {
    fn configured_reasoning_level(
        &self,
        level: crate::config::settings::ThinkingLevel,
    ) -> Option<&ReasoningLevelOption> {
        use crate::config::settings::ThinkingLevel;
        let find = |name: &str| {
            self.reasoning_levels
                .iter()
                .find(|option| option.level.eq_ignore_ascii_case(name))
        };
        find(level.as_str()).or_else(|| match level {
            ThinkingLevel::Xhigh => find("max"),
            ThinkingLevel::Max => find("xhigh"),
            _ => None,
        })
    }

    pub fn supports_thinking_level(&self, level: crate::config::settings::ThinkingLevel) -> bool {
        use crate::config::settings::ThinkingLevel;
        level == ThinkingLevel::Off
            || (self.reasoning
                && (self.reasoning_levels.is_empty()
                    || self.configured_reasoning_level(level).is_some()))
    }

    /// Nearest supported level for a stored session level the model no longer advertises.
    ///
    /// Sessions keep the tier they were started with, so a catalog change or an app update
    /// that narrows a model's tiers can leave the stored level unsupported. Returning it
    /// unchanged made the UI fall back to the first slider option ("off"), which reads as
    /// reasoning being disabled. Clamp to the closest advertised tier instead (ties prefer
    /// the stronger one) so display and requests stay meaningful.
    pub fn clamp_thinking_level(
        &self,
        level: crate::config::settings::ThinkingLevel,
    ) -> crate::config::settings::ThinkingLevel {
        use crate::config::settings::ThinkingLevel;
        if self.supports_thinking_level(level) {
            return level;
        }
        const ORDER: [ThinkingLevel; 7] = [
            ThinkingLevel::Off,
            ThinkingLevel::Minimal,
            ThinkingLevel::Low,
            ThinkingLevel::Medium,
            ThinkingLevel::High,
            ThinkingLevel::Xhigh,
            ThinkingLevel::Max,
        ];
        let wanted = ORDER
            .iter()
            .position(|candidate| *candidate == level)
            .unwrap_or(3);
        let mut best = ThinkingLevel::Off;
        let mut best_distance = usize::MAX;
        for (idx, candidate) in ORDER.iter().enumerate() {
            if !self.supports_thinking_level(*candidate) {
                continue;
            }
            let distance = idx.abs_diff(wanted);
            // Ascending walk plus `<=` lets a tie prefer the stronger tier.
            if distance <= best_distance {
                best = *candidate;
                best_distance = distance;
            }
        }
        best
    }

    pub fn resolve_reasoning_effort(
        &self,
        level: crate::config::settings::ThinkingLevel,
    ) -> Option<String> {
        use crate::config::settings::ThinkingLevel;
        if !self.reasoning || level == ThinkingLevel::Off {
            return None;
        }
        if let Some(option) = self.configured_reasoning_level(level) {
            let value = option.api_value.trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
        let fallback = match level {
            ThinkingLevel::Minimal => {
                let lower = self.id.to_ascii_lowercase();
                if lower.starts_with("gpt-5") {
                    "minimal"
                } else {
                    "low"
                }
            }
            ThinkingLevel::Low => "low",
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

pub fn build_resolved_providers(custom: &ModelsConfig) -> Vec<ResolvedProvider> {
    resolve_providers(custom, false)
}

pub(crate) fn build_configured_providers(custom: &ModelsConfig) -> Vec<ResolvedProvider> {
    resolve_providers(custom, true)
}

fn resolve_providers(custom: &ModelsConfig, include_disabled: bool) -> Vec<ResolvedProvider> {
    let mut list: Vec<ResolvedProvider> = custom
        .providers
        .iter()
        .filter(|(_, cfg)| include_disabled || !cfg.disabled)
        .map(|(provider_id, cfg)| {
            let api = cfg.key_protocol(None);
            let resolved_models = cfg
                .models
                .iter()
                .map(|m| {
                    to_resolved_model(
                        provider_id,
                        &cfg.base_url,
                        cfg.key_protocol(m.api_key_id.as_deref()),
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
                .unwrap_or(provider_id.as_str())
                .to_string();
            ResolvedProvider {
                id: provider_id.clone(),
                name,
                base_url: cfg.base_url.trim().to_string(),
                api,
                retry_policy: cfg.retry_policy.clone(),
                auth_header: cfg.auth_header,
                headers: cfg.headers.clone(),
                compat: cfg.compat.clone(),
                is_builtin: false,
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
    // 视觉模型默认开放 relative1000（适配所有主流视觉模型）；显式 readOnly 或无图像能力时才降级。
    let desktop_profile = match def
        .extra
        .get("desktopProfile")
        .and_then(serde_json::Value::as_str)
    {
        Some("pixels") if supports_image => DesktopProfile::Pixels,
        Some("relative1000") if supports_image => DesktopProfile::Relative1000,
        Some("readOnly") => DesktopProfile::ReadOnly,
        _ if supports_image => DesktopProfile::Relative1000,
        _ => DesktopProfile::ReadOnly,
    };
    ResolvedModel {
        id: def.id.clone(),
        name: def.name.clone().unwrap_or_else(|| def.id.clone()),
        provider: provider_id.to_string(),
        api: def.api.unwrap_or(api),
        base_url: base_url.trim_end_matches('/').to_string(),
        reasoning: def.reasoning,
        reasoning_levels: def.reasoning_levels.clone(),
        supports_image,
        desktop_profile,
        context_window: def.context_window.unwrap_or(128_000),
        max_tokens: def.max_tokens.unwrap_or(8_192),
        compaction_keep_recent_tokens: def.compaction_keep_recent_tokens,
        headers,
        cost: def
            .cost
            .clone()
            .filter(crate::config::pricing::has_positive_model_cost)
            .or_else(|| crate::config::pricing::lookup_builtin_model_cost(&def.id))
            .or_else(|| {
                def.name
                    .as_deref()
                    .and_then(crate::config::pricing::lookup_builtin_model_cost)
            }),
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
            desktop_profile: Default::default(),
            context_window: 128_000,
            max_tokens: 8_192,
            compaction_keep_recent_tokens: None,
            headers: p.headers.clone(),
            cost: crate::config::pricing::lookup_builtin_model_cost(model_id),
            auth_header: p.auth_header,
            compat: p.compat.clone(),
        });
    }
    None
}

pub fn provider_status_retry_limit(
    provider: Option<&ProviderConfig>,
    status: u16,
    retry_enabled: bool,
) -> Option<u32> {
    if !retry_enabled || !provider.is_some_and(|p| p.retry_status_codes.contains(&status)) {
        return None;
    }
    provider.and_then(|p| p.retry_status_max_retries)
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

/// Resolve a session selection without switching away from an explicitly selected model.
pub fn resolve_session_model(
    providers: &[ResolvedProvider],
    provider_id: &str,
    model_id: &str,
) -> Option<ResolvedModel> {
    if provider_id.trim().is_empty() && model_id.trim().is_empty() {
        return providers.iter().find_map(|p| p.models.first().cloned());
    }
    find_resolved_model(providers, provider_id, model_id)
}

/// Resolves the optional dedicated compaction model, falling back to the session model when unset.
pub fn resolve_compaction_model(
    providers: &[ResolvedProvider],
    settings: &crate::config::settings::PiSettings,
    session_model: &ResolvedModel,
) -> AppResult<ResolvedModel> {
    let compaction = settings.compaction.as_ref();
    let provider = compaction
        .and_then(|config| config.model_provider.as_deref())
        .unwrap_or_default()
        .trim();
    let model_id = compaction
        .and_then(|config| config.model_id.as_deref())
        .unwrap_or_default()
        .trim();

    if provider.is_empty() && model_id.is_empty() {
        return Ok(session_model.clone());
    }
    if provider.is_empty() || model_id.is_empty() {
        return Err(AppError::InvalidArg(
            "Both compaction model provider and model id must be configured.".into(),
        ));
    }

    find_resolved_model(providers, provider, model_id).ok_or_else(|| {
        AppError::Config(format!(
            "Configured compaction model is unavailable: {provider}/{model_id}"
        ))
    })
}

/// 解析可选的 Computer Use 专用模型。
/// `Ok(None)` 表示沿用会话模型；显式选择必须命中已启用且未被子模型范围排除的 provider 模型，
/// 不接受未列出的任意模型 ID。
pub fn resolve_computer_use_model(
    providers: &[ResolvedProvider],
    settings: &crate::config::settings::PiSettings,
) -> AppResult<Option<ResolvedModel>> {
    let Some(config) = settings.computer_use.as_ref() else {
        return Ok(None);
    };
    let (provider, model_id) = config.trimmed_route();
    if provider.is_empty() && model_id.is_empty() {
        return Ok(None);
    }
    if provider.is_empty() || model_id.is_empty() {
        return Err(AppError::Config(
            "Computer Use 模型配置不完整，请前往「设置 → Agent → Computer Use 模型」同时选择供应商和模型，或改为「沿用当前对话模型」。".into(),
        ));
    }
    let model = providers
        .iter()
        .find(|p| p.id == provider)
        .and_then(|p| p.models.iter().find(|m| m.id == model_id))
        .filter(|_| is_model_enabled(settings.enabled_models.as_deref(), provider, model_id))
        .cloned()
        .ok_or_else(|| {
            AppError::Config(format!(
                "Computer Use 模型不可用：{provider}/{model_id}。请前往「设置 → Agent → Computer Use 模型」选择已启用的供应商和已添加的模型，或改为「沿用当前对话模型」。"
            ))
        })?;
    Ok(Some(model))
}

/// 仅用于说明为何不尝试高速模式；不含模型参数或供应商的错误原文。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ComputerUseFallback {
    StandardOnly,
    DedicatedModel,
    NotListed,
    Disabled,
    NoImage,
    ReadOnly,
    UnsupportedApi,
    Unverified,
    Unsupported,
    Unauthorized,
    Unavailable,
    NotEnabled,
}

/// 解析桌面规划候选模型：
/// 1. 显式配置了专用模型时直接尊重用户选择（不限模型名或 API 协议）；
/// 2. 未配置时优先复用当前会话模型（若其具备视觉且非显式 ReadOnly）；
/// 3. 若当前会话模型是纯文本模型，则在同供应商同端点下回退到已启用的视觉模型（优先 `gpt-6.1-terra`）。
pub fn computer_use_candidate<'a>(
    providers: &'a [ResolvedProvider],
    settings: &crate::config::settings::PiSettings,
    standard: &ResolvedModel,
) -> Result<&'a ResolvedModel, ComputerUseFallback> {
    use crate::config::settings::ComputerUseMode;
    use ComputerUseFallback::*;

    if let Some(config) = &settings.computer_use {
        if config.mode == Some(ComputerUseMode::Standard) {
            return Err(StandardOnly);
        }
        let (provider, model) = config.trimmed_route();
        if !provider.is_empty() || !model.is_empty() {
            if provider.is_empty() || model.is_empty() {
                return Err(DedicatedModel);
            }
            let candidate = providers
                .iter()
                .find(|p| p.id == provider)
                .and_then(|p| p.models.iter().find(|m| m.id == model))
                .ok_or(NotListed)?;
            if !is_model_enabled(settings.enabled_models.as_deref(), provider, model) {
                return Err(Disabled);
            }
            if !candidate.supports_image {
                return Err(NoImage);
            }
            if candidate.desktop_profile == DesktopProfile::ReadOnly {
                return Err(ReadOnly);
            }
            return Ok(candidate);
        }
    }
    let same_provider = providers
        .iter()
        .find(|p| p.id == standard.provider)
        .ok_or(NotListed)?;
    if let Some(direct) = same_provider
        .models
        .iter()
        .find(|m| m.id == standard.id && m.base_url == standard.base_url)
    {
        if !is_model_enabled(
            settings.enabled_models.as_deref(),
            &direct.provider,
            &direct.id,
        ) {
            return Err(Disabled);
        }
        if direct.supports_image && direct.desktop_profile != DesktopProfile::ReadOnly {
            return Ok(direct);
        }
        // 纯文本主模型时，仅在同供应商同端点下回退到可用的视觉伴随模型。
        let matching = || {
            same_provider.models.iter().filter(|m| {
                m.base_url == standard.base_url
                    && m.supports_image
                    && m.desktop_profile != DesktopProfile::ReadOnly
            })
        };
        let enabled = || {
            matching().filter(|m| {
                is_model_enabled(settings.enabled_models.as_deref(), &m.provider, &m.id)
            })
        };
        if let Some(companion) = enabled()
            .find(|m| m.id == "gpt-6.1-terra")
            .or_else(|| enabled().next())
        {
            return Ok(companion);
        }
        if matching().next().is_some() {
            return Err(Disabled);
        }
        if !direct.supports_image {
            return Err(NoImage);
        }
        return Err(ReadOnly);
    }
    Err(NotListed)
}

/// 与设置页共用离线目录。只在导入时推断，不修改已保存的 ModelDefinition。
#[derive(Default)]
pub(crate) struct ModelCapabilities {
    pub image: bool,
    pub reasoning_levels: Vec<ReasoningLevelOption>,
}

pub(crate) fn infer_model_capabilities(model_id: &str) -> ModelCapabilities {
    use regex::Regex;
    use std::sync::LazyLock;

    #[derive(Deserialize)]
    struct Group {
        ids: Vec<String>,
        image: bool,
        levels: Vec<String>,
    }
    static CATALOG: LazyLock<HashMap<&str, &Group>> = LazyLock::new(|| {
        static GROUPS: LazyLock<Vec<Group>> = LazyLock::new(|| {
            serde_json::from_str(include_str!("../../../src/lib/modelCapabilities.json")).unwrap()
        });
        GROUPS
            .iter()
            .flat_map(|group| group.ids.iter().map(move |id| (id.as_str(), group)))
            .collect()
    });
    fn capabilities(image: bool, levels: &[String]) -> ModelCapabilities {
        ModelCapabilities {
            image,
            reasoning_levels: levels.iter().map(|level| level.as_str().into()).collect(),
        }
    }

    let name = model_id
        .trim()
        .rsplit('/')
        .next()
        .unwrap()
        .to_ascii_lowercase();
    let id = super::pricing::model_id_without_provider(&name);
    if let Some(group) = CATALOG
        .get(name.as_str())
        .or_else(|| CATALOG.get(id.as_str()))
    {
        return capabilities(group.image, &group.levels);
    }

    #[derive(Deserialize)]
    struct Rule {
        pattern: String,
        levels: Vec<String>,
    }
    #[derive(Deserialize)]
    struct Families {
        exclude: String,
        image: Vec<String>,
        reasoning: Vec<Rule>,
    }
    struct Rules {
        exclude: Regex,
        image: Regex,
        reasoning: Vec<(Regex, Vec<String>)>,
    }
    static RULES: LazyLock<Rules> = LazyLock::new(|| {
        let families: Families =
            serde_json::from_str(include_str!("../../../src/lib/modelFamilies.json")).unwrap();
        Rules {
            exclude: Regex::new(&families.exclude).unwrap(),
            image: Regex::new(&families.image.join("|")).unwrap(),
            reasoning: families
                .reasoning
                .into_iter()
                .map(|rule| (Regex::new(&rule.pattern).unwrap(), rule.levels))
                .collect(),
        }
    });
    if RULES.exclude.is_match(&id) || RULES.exclude.is_match(&name) {
        return ModelCapabilities::default();
    }
    let levels = RULES
        .reasoning
        .iter()
        .find(|(pattern, _)| pattern.is_match(&id))
        .map(|(_, levels)| levels.as_slice())
        .unwrap_or_default();
    capabilities(RULES.image.is_match(&id), levels)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_profiles_resolve_protocol_and_model_binding() {
        let config: ModelsConfig = serde_json::from_value(serde_json::json!({
            "providers": { "acme": {
                "api": "openai-responses",
                "apiKeys": [
                    {"id":"default", "api":"anthropic-messages"},
                    {"id":"other", "api":"google-generative-ai"},
                    {"id":"legacy"}
                ],
                "models": [
                    {"id":"a"}, {"id":"b", "apiKeyId":"other"},
                    {"id":"c", "apiKeyId":"legacy"},
                    {"id":"d", "apiKeyId":"other", "api":"openai-completions"}
                ]
            }}
        }))
        .unwrap();
        let providers = build_resolved_providers(&config);
        let models = &providers[0].models;
        let custom = find_resolved_model(&providers, "acme", "custom").unwrap();
        assert_eq!(custom.api, ApiProtocol::AnthropicMessages);
        assert_eq!(config.model_key_id(&custom), Some("default"));
        assert_eq!(config.model_key_id(&models[0]), Some("default"));
        assert_eq!(models[0].api, ApiProtocol::AnthropicMessages);
        assert_eq!(config.model_key_id(&models[1]), Some("other"));
        assert_eq!(models[1].api, ApiProtocol::GoogleGenerativeAi);
        assert_eq!(models[2].api, ApiProtocol::OpenaiResponses);
        assert_eq!(models[3].api, ApiProtocol::OpenaiCompletions);
    }
    use crate::config::settings::ThinkingLevel;

    #[test]
    fn desktop_profile_is_explicit_and_scoped_to_the_selected_model() {
        use DesktopProfile::*;
        let config: ModelsConfig = serde_json::from_value(serde_json::json!({"providers": {
            "a": {"models": [
                {"id":"shared", "input":["image"], "desktopProfile":"pixels"},
                {"id":"qwen/qwen3-vl-4b", "input":["image"]},
                {"id":"unknown", "input":["image"], "desktopProfile":"future"},
                {"id":"explicit-ro", "input":["image"], "desktopProfile":"readOnly"},
                {"id":"text", "input":["text"], "desktopProfile":"relative1000"}
            ]},
            "b": {"models": [{"id":"shared", "input":["text","image"], "desktopProfile":"relative1000"}]}
        }})).unwrap();
        let providers = build_resolved_providers(&config);
        let profile = |p, m| {
            find_resolved_model(&providers, p, m)
                .unwrap()
                .desktop_profile
        };
        assert_eq!(profile("a", "shared"), Pixels);
        assert_eq!(profile("b", "shared"), Relative1000);
        // 视觉模型未指定或未知值默认开放 relative1000（不再默认锁死 ReadOnly）。
        for id in ["unknown", "qwen/qwen3-vl-4b"] {
            assert_eq!(profile("a", id), Relative1000);
        }
        // 未列出模型、无视觉能力或显式 readOnly 保持 ReadOnly。
        for id in ["unlisted", "text", "explicit-ro"] {
            assert_eq!(profile("a", id), ReadOnly);
        }
        assert_eq!(
            serde_json::to_value(config).unwrap()["providers"]["a"]["models"][2]["desktopProfile"],
            "future"
        );
    }

    #[test]
    fn provider_status_retry_limit_requires_enabled_policy_and_matching_status() {
        let provider: ProviderConfig = serde_json::from_value(serde_json::json!({
            "baseUrl": "https://gateway.invalid",
            "retryStatusCodes": [400, 429, 503],
            "retryStatusMaxRetries": 2
        }))
        .unwrap();

        assert_eq!(
            provider_status_retry_limit(Some(&provider), 429, true),
            Some(2)
        );
        assert_eq!(
            provider_status_retry_limit(Some(&provider), 400, true),
            Some(2)
        );
        assert_eq!(
            provider_status_retry_limit(Some(&provider), 500, true),
            None
        );
        assert_eq!(
            provider_status_retry_limit(Some(&provider), 429, false),
            None
        );

        let zero_retries: ProviderConfig = serde_json::from_value(serde_json::json!({
            "baseUrl": "https://gateway.invalid",
            "retryStatusCodes": [400],
            "retryStatusMaxRetries": 0
        }))
        .unwrap();
        assert_eq!(
            provider_status_retry_limit(Some(&zero_retries), 400, true),
            Some(0)
        );

        let legacy: ProviderConfig = serde_json::from_value(serde_json::json!({
            "baseUrl": "https://legacy.invalid"
        }))
        .unwrap();
        assert_eq!(legacy.retry_status_codes, Vec::<u16>::new());
        assert_eq!(legacy.retry_status_max_retries, None);
    }

    #[test]
    fn disabled_provider_is_persisted_and_cannot_resolve_session_models() {
        let mut config: ModelsConfig = serde_json::from_value(serde_json::json!({
            "providers": {
                "existing": { "baseUrl": "https://existing.invalid", "models": [{ "id": "model" }] },
                "paused": { "baseUrl": "https://paused.invalid", "disabled": true, "models": [{ "id": "model" }] }
            }
        })).unwrap();
        let dir = std::env::temp_dir().join(format!("pragent-provider-{}", uuid::Uuid::new_v4()));
        let path = dir.join("models.json");
        save_models_config(&path, &config).unwrap();
        config = load_models_config(&path).unwrap();

        assert!(!config.providers["existing"].disabled);
        assert!(config.providers["paused"].disabled);
        assert_eq!(build_configured_providers(&config).len(), 2);
        let available = build_resolved_providers(&config);
        assert_eq!(available.len(), 1);
        assert_eq!(
            resolve_session_model(&available, "", "").unwrap().provider,
            "existing"
        );
        assert!(resolve_session_model(&available, "paused", "model").is_none());
        assert!(resolve_session_model(&available, "paused", "unlisted").is_none());

        config.providers.get_mut("paused").unwrap().disabled = false;
        save_models_config(&path, &config).unwrap();
        let available = build_resolved_providers(&load_models_config(&path).unwrap());
        assert!(resolve_session_model(&available, "paused", "model").is_some());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn compaction_model_defaults_to_session_model_and_honors_explicit_route() {
        let catalog: ModelsConfig = serde_json::from_value(serde_json::json!({
            "providers": {
                "chat": { "baseUrl": "https://chat.invalid", "models": [{ "id": "chat-model" }] },
                "summary": { "baseUrl": "https://summary.invalid", "models": [{ "id": "summary-model" }] }
            }
        }))
        .unwrap();
        let providers = build_resolved_providers(&catalog);
        let session_model = resolve_session_model(&providers, "chat", "chat-model").unwrap();

        let inherited = crate::config::settings::PiSettings::default();
        let resolved = resolve_compaction_model(&providers, &inherited, &session_model).unwrap();
        assert_eq!(resolved.provider, "chat");
        assert_eq!(resolved.id, "chat-model");

        let specified = crate::config::settings::PiSettings {
            compaction: Some(crate::config::settings::CompactionSettings {
                model_provider: Some("summary".into()),
                model_id: Some("summary-model".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let resolved = resolve_compaction_model(&providers, &specified, &session_model).unwrap();
        assert_eq!(resolved.provider, "summary");
        assert_eq!(resolved.id, "summary-model");

        let incomplete = crate::config::settings::PiSettings {
            compaction: Some(crate::config::settings::CompactionSettings {
                model_provider: Some("summary".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(resolve_compaction_model(&providers, &incomplete, &session_model).is_err());

        let mut custom = specified.clone();
        custom.compaction.as_mut().unwrap().model_id = Some("unlisted-summary-model".into());
        let resolved = resolve_compaction_model(&providers, &custom, &session_model).unwrap();
        assert_eq!(resolved.provider, "summary");
        assert_eq!(resolved.id, "unlisted-summary-model");

        custom.compaction.as_mut().unwrap().model_provider = Some("removed".into());
        assert!(resolve_compaction_model(&providers, &custom, &session_model).is_err());
    }

    #[test]
    fn computer_use_model_inherits_unset_and_strictly_matches_listed_enabled_models() {
        let catalog: ModelsConfig = serde_json::from_value(serde_json::json!({
            "providers": {
                "chat": { "baseUrl": "https://chat.invalid", "models": [{ "id": "chat-model" }] },
                "desktop": { "baseUrl": "https://desktop.invalid", "models": [{ "id": "vision" }] },
                "paused": { "baseUrl": "https://paused.invalid", "disabled": true, "models": [{ "id": "vision" }] }
            }
        }))
        .unwrap();
        let providers = build_resolved_providers(&catalog);
        let route =
            |provider: Option<&str>, model: Option<&str>| crate::config::settings::PiSettings {
                computer_use: Some(crate::config::settings::ComputerUseSettings {
                    model_provider: provider.map(str::to_string),
                    model_id: model.map(str::to_string),
                    ..Default::default()
                }),
                ..Default::default()
            };

        assert!(resolve_computer_use_model(&providers, &route(None, None))
            .unwrap()
            .is_none());
        assert!(
            resolve_computer_use_model(&providers, &route(Some(" "), Some("")))
                .unwrap()
                .is_none()
        );
        assert!(resolve_computer_use_model(&providers, &route(Some("desktop"), None)).is_err());
        assert!(resolve_computer_use_model(&providers, &route(None, Some("vision"))).is_err());

        let resolved =
            resolve_computer_use_model(&providers, &route(Some("desktop"), Some("vision")))
                .unwrap()
                .unwrap();
        assert_eq!(
            (resolved.provider.as_str(), resolved.id.as_str()),
            ("desktop", "vision")
        );
        assert!(
            resolve_computer_use_model(&providers, &route(Some("desktop"), Some("unlisted")))
                .is_err()
        );
        assert!(
            resolve_computer_use_model(&providers, &route(Some("paused"), Some("vision"))).is_err()
        );
        assert!(
            resolve_computer_use_model(&providers, &route(Some("removed"), Some("vision")))
                .is_err()
        );
        let mut scoped = route(Some("desktop"), Some("vision"));
        scoped.enabled_models = Some(vec!["chat/*".into()]);
        assert!(resolve_computer_use_model(&providers, &scoped).is_err());
    }

    #[test]
    fn computer_use_candidate_respects_manual_choice_and_original_endpoint() {
        use crate::config::settings::PiSettings;
        use ComputerUseFallback::*;
        let catalog: ModelsConfig = serde_json::from_value(serde_json::json!({"providers": {
            "other": {"baseUrl":"https://other.invalid", "models":[{"id":"gpt-6.1-terra"}]},
            "work": {"baseUrl":"https://work.invalid", "models":[
                {"id":"chat", "name":"gpt-6.1-terra"},
                {"id":"gpt-6.1-terra", "input":["image"], "desktopProfile":"pixels", "api":"openai-responses"}
            ]}
        }})).unwrap();
        let providers = build_resolved_providers(&catalog);
        let chat = resolve_session_model(&providers, "work", "chat").unwrap();
        let select = |config| {
            let settings: PiSettings = serde_json::from_value(config).unwrap();
            let standard = resolve_computer_use_model(&providers, &settings)
                .unwrap()
                .unwrap_or_else(|| chat.clone());
            computer_use_candidate(&providers, &settings, &standard).map(|m| m.provider.as_str())
        };
        use serde_json::json;
        assert_eq!(select(json!({})), Ok("work"));
        assert_eq!(
            select(
                json!({"computerUse":{"mode":"auto","modelProvider":"work","modelId":"gpt-6.1-terra"}})
            ),
            Ok("work")
        );
        assert_eq!(
            select(json!({"computerUse":{"mode":"standard"}})),
            Err(StandardOnly)
        );
        assert_eq!(
            select(json!({"enabledModels":["work/chat"]})),
            Err(Disabled)
        );
        assert_eq!(
            select(json!({"computerUse":{"modelProvider":"work","modelId":"chat"}})),
            Err(NoImage)
        );
        assert_eq!(
            select(json!({"computerUse":{"modelProvider":"other","modelId":"gpt-6.1-terra"}})),
            Err(NoImage)
        );
        assert_eq!(chat.id, "chat");

        let mut changed = providers.clone();
        let models = &mut changed.iter_mut().find(|p| p.id == "work").unwrap().models;
        models[1].base_url = "https://new.invalid".into();
        assert_eq!(
            computer_use_candidate(&changed, &PiSettings::default(), &chat).unwrap_err(),
            NoImage
        );
        // 同名模型只在另一家供应商可用时，不得切换接收方。
        changed
            .iter_mut()
            .find(|p| p.id == "work")
            .unwrap()
            .models
            .pop();
        assert_eq!(
            computer_use_candidate(&changed, &PiSettings::default(), &chat).unwrap_err(),
            NoImage
        );
    }

    #[test]
    fn computer_use_candidate_requires_declared_desktop_capabilities() {
        use ComputerUseFallback::*;
        // 支持任何启用视觉模型与协议（不再硬编码 gpt-6.1-terra 或 OpenAI Responses）。
        for (id, profile, api) in [
            ("terra", "pixels", "openai-responses"),
            ("deepseek-v4.1-flash-max", "unknown", "openai-completions"),
        ] {
            let catalog: ModelsConfig = serde_json::from_value(serde_json::json!({"providers": {
                "work": {"baseUrl":"https://work.invalid", "models":[
                    {"id":id, "name":id, "input":["image"], "desktopProfile":profile, "api":api}
                ]}
            }}))
            .unwrap();
            let providers = build_resolved_providers(&catalog);
            assert!(computer_use_candidate(
                &providers,
                &Default::default(),
                &providers[0].models[0]
            )
            .is_ok());
        }
        // 显式 readOnly 仍会被拒绝。
        let catalog: ModelsConfig = serde_json::from_value(serde_json::json!({"providers": {
            "work": {"baseUrl":"https://work.invalid", "models":[
                {"id":"locked", "input":["image"], "desktopProfile":"readOnly", "api":"openai-responses"}
            ]}
        }})).unwrap();
        let providers = build_resolved_providers(&catalog);
        assert_eq!(
            computer_use_candidate(&providers, &Default::default(), &providers[0].models[0])
                .unwrap_err(),
            ReadOnly
        );
    }

    fn reasoning_model(levels: &[(&str, &str)]) -> ResolvedModel {
        let def = ModelDefinition {
            id: "reasoning-test".into(),
            reasoning: true,
            reasoning_levels: levels
                .iter()
                .map(|&(level, api_value)| ReasoningLevelOption {
                    level: level.into(),
                    api_value: api_value.into(),
                })
                .collect(),
            ..Default::default()
        };
        to_resolved_model(
            "test",
            "https://example.invalid",
            ApiProtocol::OpenaiResponses,
            &HashMap::new(),
            None,
            None,
            &def,
        )
    }

    #[test]
    fn clamp_thinking_level_keeps_supported_tiers_and_nearest_otherwise() {
        let model = reasoning_model(&[("low", "low"), ("high", "high"), ("max", "max")]);
        // Supported levels stay untouched.
        for level in [ThinkingLevel::Low, ThinkingLevel::High, ThinkingLevel::Max] {
            assert_eq!(model.clamp_thinking_level(level), level);
        }
        // "off" is always offered, and the aliases stay intact.
        assert_eq!(
            model.clamp_thinking_level(ThinkingLevel::Off),
            ThinkingLevel::Off
        );
        // `xhigh` is an alias of `max` and stays that way (the request maps it to the
        // configured `max` effort); it only clamps when no `max` tier is advertised.
        assert_eq!(
            model.clamp_thinking_level(ThinkingLevel::Xhigh),
            ThinkingLevel::Xhigh
        );
        assert_eq!(
            model.clamp_thinking_level(ThinkingLevel::Medium),
            ThinkingLevel::High
        );
        assert_eq!(
            model.clamp_thinking_level(ThinkingLevel::Minimal),
            ThinkingLevel::Low
        );
        let no_max = reasoning_model(&[("low", "low"), ("high", "high")]);
        assert_eq!(
            no_max.clamp_thinking_level(ThinkingLevel::Xhigh),
            ThinkingLevel::High
        );
        assert_eq!(
            no_max.clamp_thinking_level(ThinkingLevel::Max),
            ThinkingLevel::High
        );

        // A non-reasoning model never advertises effort, so everything collapses to "off".
        let plain = ResolvedModel {
            reasoning: false,
            ..reasoning_model(&[("low", "low")])
        };
        assert_eq!(
            plain.clamp_thinking_level(ThinkingLevel::High),
            ThinkingLevel::Off
        );
    }

    #[test]
    fn reasoning_effort_prefers_exact_level_in_either_order() {
        let xhigh = ("Xhigh", " custom-xhigh ");
        let max = ("max", "custom-max");
        for levels in [[xhigh, max], [max, xhigh]] {
            let model = reasoning_model(&levels);
            assert_eq!(
                model
                    .resolve_reasoning_effort(ThinkingLevel::Xhigh)
                    .as_deref(),
                Some("custom-xhigh")
            );
            assert_eq!(
                model
                    .resolve_reasoning_effort(ThinkingLevel::Max)
                    .as_deref(),
                Some("custom-max")
            );
        }
    }

    #[test]
    fn reasoning_effort_keeps_single_level_aliases() {
        for (configured, requested) in
            [("xhigh", ThinkingLevel::Max), ("max", ThinkingLevel::Xhigh)]
        {
            let model = reasoning_model(&[(configured, "custom")]);
            assert!(model.supports_thinking_level(requested));
            assert_eq!(
                model.resolve_reasoning_effort(requested).as_deref(),
                Some("custom")
            );
        }
    }

    #[test]
    fn reasoning_effort_keeps_fallback_for_empty_or_missing_mapping() {
        let blank_xhigh = reasoning_model(&[("xhigh", "  "), ("max", "custom")]);
        let no_levels = reasoning_model(&[]);
        for model in [blank_xhigh, no_levels] {
            assert_eq!(
                model
                    .resolve_reasoning_effort(ThinkingLevel::Xhigh)
                    .as_deref(),
                Some("high")
            );
            assert_eq!(model.resolve_reasoning_effort(ThinkingLevel::Off), None);
        }
    }

    #[test]
    fn infers_input_and_reasoning_for_model_families() {
        for (id, image, expected) in [
            (
                "magpie/GLM-5.3-Flash:free",
                true,
                vec!["low", "high", "max"],
            ),
            ("glm-5.3", false, vec!["low", "high", "max"]),
            (
                "openai/gpt-5.2-codex",
                true,
                vec!["low", "medium", "high", "xhigh"],
            ),
            (
                "us.anthropic.claude-opus-4-6-v1:0",
                true,
                vec!["low", "medium", "high", "max"],
            ),
            ("gemini-3-pro-preview", true, vec!["low", "high"]),
            (
                "claude-sonnet-4-5-20250929",
                true,
                vec!["low", "medium", "high"],
            ),
            (
                "gpt-5.1-codex-max",
                true,
                vec!["low", "medium", "high", "xhigh"],
            ),
            ("gpt-oss-120b", false, vec!["low", "medium", "high"]),
            (
                "gemini-3-flash-preview",
                true,
                vec!["minimal", "low", "medium", "high"],
            ),
            ("grok-4.1-fast-reasoning", true, vec!["low", "high"]),
            ("grok-code-fast-1", false, vec!["low", "high"]),
            ("deepseek-v4.1-flash", true, vec!["low", "high", "max"]),
            ("deepseek-v3.2-exp", false, vec!["low", "medium", "high"]),
            ("kimi-k2.5", true, vec!["low", "medium", "high"]),
            ("minimax-m2.1", false, vec!["low", "medium", "high"]),
            ("glm-4.6", false, vec!["low", "medium", "high"]),
            ("qwen3-max-thinking", false, vec!["low", "medium", "high"]),
            ("gpt-4o-mini", true, vec![]),
            ("llama3.2-vision:11b", true, vec![]),
            ("gemini-2.5-flash-preview-tts", false, vec![]),
            ("unknown-custom", false, vec![]),
        ] {
            let profile = infer_model_capabilities(id);
            assert_eq!(profile.image, image, "{id}");
            let levels: Vec<_> = profile
                .reasoning_levels
                .iter()
                .map(|o| o.level.as_str())
                .collect();
            assert_eq!(levels, expected, "{id}");
        }
    }
}
