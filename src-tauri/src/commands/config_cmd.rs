use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use tauri_plugin_dialog::DialogExt;

use crate::config::auth::{AuthCredential, AuthStore};
use crate::config::model_presets::{ModelPreset, ModelPresetSlot, ModelPresets, ModelRoute};
use crate::config::models::{
    build_resolved_providers, load_models_config, save_models_config, ApiProtocol, ModelDefinition,
    ModelsConfig,
};
use crate::config::paths::PiPaths;
use crate::config::project_trust::{set_project_trust, ProjectTrust, ProjectTrustStatus};
use crate::config::settings::{load_settings, save_settings, PiSettings};
use crate::config::ui_prefs::{save_ui_prefs, UiPreferences};
use crate::config::{load_config_bundle, ConfigBundle};
use crate::error::{AppError, AppResult};
use crate::resources::{load_resources, ResourcesBundle};
use crate::tools::bash::{detect_available_shells, detect_shell, ShellOption};

#[tauri::command]
pub async fn config_get_state(cwd: Option<String>) -> AppResult<ConfigBundle> {
    let cwd_pb = cwd.filter(|s| !s.trim().is_empty()).map(PathBuf::from);
    load_config_bundle(cwd_pb.as_deref())
}

#[tauri::command]
pub async fn config_get_model_presets(
    project_cwd: String,
) -> AppResult<BTreeMap<ModelPresetSlot, ModelPreset>> {
    let presets = ModelPresets::for_project(&PiPaths::resolve(), &PathBuf::from(project_cwd))?;
    let mut configured = BTreeMap::new();
    for slot in ModelPresetSlot::ALL {
        if let Some(preset) = presets.load(slot)? {
            configured.insert(slot, preset);
        }
    }
    Ok(configured)
}

#[tauri::command]
pub async fn config_save_model_preset(
    project_cwd: String,
    slot: ModelPresetSlot,
    preset: Option<ModelPreset>,
) -> AppResult<()> {
    let paths = PiPaths::resolve();
    let project = PathBuf::from(project_cwd);
    let presets = ModelPresets::for_project(&paths, &project)?;
    if let Some(preset) = &preset {
        preset.validate_model(&paths)?;
    }
    presets.save(slot, preset.as_ref())
}

#[tauri::command]
pub async fn config_get_model_fallback(project_cwd: String) -> AppResult<Option<ModelRoute>> {
    ModelPresets::for_project(&PiPaths::resolve(), &PathBuf::from(project_cwd))?.load_fallback()
}

#[tauri::command]
pub async fn config_save_model_fallback(
    project_cwd: String,
    route: Option<ModelRoute>,
) -> AppResult<()> {
    let paths = PiPaths::resolve();
    let project = PathBuf::from(project_cwd);
    let presets = ModelPresets::for_project(&paths, &project)?;
    if let Some(route) = &route {
        let providers = build_resolved_providers(&load_models_config(&paths.models_path())?);
        if route.resolve(&providers).is_none() {
            return Err(AppError::Config(
                "The fallback model is no longer configured".into(),
            ));
        }
    }
    presets.save_fallback(route.as_ref())
}

#[tauri::command]
pub async fn config_get_project_trust(cwd: String) -> AppResult<ProjectTrustStatus> {
    Ok(ProjectTrust::inspect(&PiPaths::resolve(), &PathBuf::from(cwd))?.status())
}

#[tauri::command]
pub async fn config_set_project_trust(
    cwd: String,
    expected_revision: String,
    trusted: bool,
) -> AppResult<ProjectTrustStatus> {
    set_project_trust(
        &PiPaths::resolve(),
        &PathBuf::from(cwd),
        &expected_revision,
        trusted,
    )
}

#[tauri::command]
pub async fn config_get_startup_options(
    state: tauri::State<'_, std::sync::Arc<crate::agent::state::AppRuntimeState>>,
) -> AppResult<Option<crate::agent::state::CliStartupOptions>> {
    Ok(state.take_startup_options())
}

#[tauri::command]
pub async fn config_save_settings(
    settings: PiSettings,
    scope: String,
    cwd: Option<String>,
) -> AppResult<()> {
    let paths = PiPaths::resolve();
    let target = if scope == "project" {
        let dir = cwd
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| AppError::InvalidArg("cwd required for project scope".to_string()))?;
        let cwd = PathBuf::from(dir);
        let trust = ProjectTrust::inspect(&paths, &cwd)?;
        let root = trust.trusted_root().ok_or_else(|| {
            AppError::Config("Trust this workspace before saving project settings".into())
        })?;
        crate::workspace::ensure_write_path_within_workspace(
            root,
            &paths.project_settings_path(&cwd),
        )?
    } else {
        paths.global_settings_path()
    };
    let mut settings = settings;
    if scope == "project" {
        // Keep the on-disk project file honest with `merge_settings`, which ignores these
        // privileged fields for all projects; storing them would only mislead readers.
        settings.permission_mode = None;
        settings.shell_path = None;
        settings.bash_auto_background_secs = None;
        settings.shell_isolation = None;
        settings.default_tools = None;
        settings.subagent = None;
        settings.web_search = None;
        settings.default_max_goal_rounds = None;
        settings.project_doc_max_bytes = None;
        settings.project_doc_fallback_filenames = None;
        settings.enable_codex_global_guidance = None;
        settings.custom_rules = None;
        settings.progress_rules = None;
    }
    save_settings(&target, &settings)
}

#[tauri::command]
pub async fn config_save_models(models: ModelsConfig) -> AppResult<()> {
    let paths = PiPaths::resolve();
    // `config_get_state` strips apiKey and sends `hasApiKey` instead. Re-merge the stored key
    // by provider id so a webview round-trip never silently deletes a hand-edited models.json key.
    let disk = load_models_config(&paths.models_path()).unwrap_or_default();
    let mut models = models;
    for (id, provider) in models.providers.iter_mut() {
        if provider.api_key.is_none() && provider.has_api_key {
            provider.api_key = disk.providers.get(id).and_then(|p| p.api_key.clone());
        }
        provider.has_api_key = false;
    }
    save_models_config(&paths.models_path(), &models)
}

#[tauri::command]
pub async fn config_save_auth_key(provider: String, api_key: Option<String>) -> AppResult<()> {
    let paths = PiPaths::resolve();
    let mut store = AuthStore::load(&paths.auth_path())?;
    match api_key {
        Some(k) if !k.trim().is_empty() => {
            store.entries.insert(
                provider,
                AuthCredential::ApiKey {
                    key: k.trim().to_string(),
                },
            );
        }
        _ => {
            store.entries.remove(&provider);
        }
    }
    store.save(&paths.auth_path())
}

#[tauri::command]
pub async fn config_save_ui_prefs(app: tauri::AppHandle, prefs: UiPreferences) -> AppResult<()> {
    let paths = PiPaths::resolve();
    save_ui_prefs(&paths.ui_prefs_path(), &prefs)?;
    crate::tray::notify_ui_prefs_updated(&app, &prefs);
    Ok(())
}

#[tauri::command]
pub async fn config_test_web_search(
    engine: Option<crate::config::settings::WebSearchEngine>,
    searxng_url: Option<String>,
    api_key: Option<String>,
    fallback_enabled: Option<bool>,
    timeout_secs: Option<u64>,
    proxy_url: Option<String>,
    query: Option<String>,
) -> AppResult<crate::tools::web::WebSearchTestReport> {
    let paths = PiPaths::resolve();
    let global_settings = load_settings(&paths.global_settings_path())?;
    let auth_store = AuthStore::load(&paths.auth_path())?;
    let mut merged_ws = global_settings.web_search.unwrap_or_default();
    if let Some(e) = engine {
        merged_ws.engine = Some(e);
    }
    if let Some(u) = searxng_url {
        let trimmed = u.trim().to_string();
        merged_ws.searxng_url = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        };
    }
    if let Some(fb) = fallback_enabled {
        merged_ws.fallback_enabled = Some(fb);
    }
    if let Some(t) = timeout_secs {
        merged_ws.timeout_secs = Some(t);
    }
    if let Some(p) = proxy_url {
        let trimmed = p.trim().to_string();
        merged_ws.proxy_url = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        };
    }
    let mut runtime = crate::tools::web::WebSearchRuntimeConfig::from_settings_and_auth(
        Some(&merged_ws),
        Some(&auth_store),
    );
    if let Some(draft_key) = api_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let target_engine = merged_ws.effective_engine();
        if !matches!(
            target_engine,
            crate::config::settings::WebSearchEngine::Auto
                | crate::config::settings::WebSearchEngine::Bing
                | crate::config::settings::WebSearchEngine::DuckDuckGo
        ) {
            runtime
                .keys
                .insert(target_engine.as_str().to_string(), draft_key.to_string());
        }
    }
    Ok(crate::tools::web::test_web_search(
        &runtime,
        query.as_deref(),
        tokio_util::sync::CancellationToken::new(),
    )
    .await)
}

async fn probe_models_endpoint(
    base_url: &str,
    api: ApiProtocol,
    resolved_key: Option<&str>,
) -> AppResult<(reqwest::StatusCode, String, u64)> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err(AppError::InvalidArg("Base URL is required".to_string()));
    }
    validate_provider_base_url(base)?;

    let client = reqwest::Client::builder()
        .user_agent(crate::llm::PRAGENT_USER_AGENT)
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let started = Instant::now();

    let resp = match api {
        ApiProtocol::AnthropicMessages => {
            let endpoint = if base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            };
            let mut req = client
                .get(&endpoint)
                .header("anthropic-version", "2023-06-01");
            if let Some(key) = resolved_key {
                req = req.header("x-api-key", key);
            }
            req.send()
                .await
                .map_err(|e| AppError::Http(e.without_url()))?
        }
        ApiProtocol::GoogleGenerativeAi => {
            let endpoint = format!("{base}/models");
            let mut req = client.get(&endpoint);
            if let Some(key) = resolved_key {
                req = req.header("x-goog-api-key", key);
            }
            req.send()
                .await
                .map_err(|e| AppError::Http(e.without_url()))?
        }
        ApiProtocol::OpenaiCompletions | ApiProtocol::OpenaiResponses => {
            let endpoint = format!("{base}/models");
            let mut req = client.get(&endpoint);
            if let Some(key) = resolved_key {
                req = req.header("authorization", format!("Bearer {key}"));
            }
            req.send()
                .await
                .map_err(|e| AppError::Http(e.without_url()))?
        }
    };

    let latency_ms = started.elapsed().as_millis() as u64;
    let mut resp = resp;
    let status = resp.status();
    let mut body = Vec::new();
    const MAX_MODELS_BYTES: usize = 4 * 1024 * 1024;
    if status.is_success() {
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) if chunk.len() <= MAX_MODELS_BYTES.saturating_sub(body.len()) => {
                    body.extend_from_slice(&chunk)
                }
                Ok(None) => break,
                _ => {
                    body.clear();
                    break;
                }
            }
        }
    }
    Ok((
        status,
        String::from_utf8_lossy(&body).into_owned(),
        latency_ms,
    ))
}

fn validate_provider_base_url(raw: &str) -> AppResult<reqwest::Url> {
    reqwest::Url::parse(raw.trim().trim_end_matches('/'))
        .ok()
        .filter(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.host().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
        })
        .ok_or_else(|| {
            AppError::InvalidArg(
                "Use an HTTP(S) base URL without credentials, query, or fragment".into(),
            )
        })
}

fn same_base_url(saved: &str, requested: &str) -> bool {
    validate_provider_base_url(saved)
        .ok()
        .zip(validate_provider_base_url(requested).ok())
        .is_some_and(|(saved, requested)| saved == requested)
}

fn resolve_key_for_probe(
    api_key: Option<String>,
    provider_id: Option<&str>,
    requested_base_url: Option<&str>,
    requested_api: ApiProtocol,
) -> (Option<String>, String) {
    if let Some(k) = api_key
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
    {
        return (Some(k), "input".to_string());
    }
    if let Some(pid) = provider_id.map(str::trim).filter(|s| !s.is_empty()) {
        let paths = PiPaths::resolve();
        let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
        let providers = build_resolved_providers(&models_cfg);
        // Never send a stored credential to a URL the user just typed. Stored keys are only
        // eligible when the requested URL matches the provider's configured base URL.
        let same_provider_url = requested_base_url
            .and_then(|requested| {
                providers
                    .iter()
                    .find(|p| p.id == pid)
                    .map(|p| p.api == requested_api && same_base_url(&p.base_url, requested))
            })
            .unwrap_or(false);
        if same_provider_url {
            let auth = AuthStore::load(&paths.auth_path()).unwrap_or_default();
            if let Some((k, src)) = auth.resolve_api_key(pid, &models_cfg) {
                return (Some(k), src.to_string());
            }
        }
    }
    (None, "none".to_string())
}

#[tauri::command]
pub async fn config_fetch_models(
    base_url: String,
    api: ApiProtocol,
    api_key: Option<String>,
    provider_id: Option<String>,
) -> AppResult<Vec<ModelDefinition>> {
    let (resolved_key, _) =
        resolve_key_for_probe(api_key, provider_id.as_deref(), Some(&base_url), api);
    let (status, body_text, _) =
        probe_models_endpoint(&base_url, api, resolved_key.as_deref()).await?;

    if !status.is_success() {
        return Err(AppError::Config(format!("HTTP {status}")));
    }

    let json: serde_json::Value = serde_json::from_str(&body_text)?;
    parse_models_response(api, &json)
}

fn parse_explicit_reasoning_levels(
    item: &serde_json::Value,
) -> Option<Vec<crate::config::models::ReasoningLevelOption>> {
    use crate::config::models::ReasoningLevelOption;
    const VALID: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max"];
    let raw = item
        .get("reasoning_levels")
        .or_else(|| item.get("reasoningLevels"))
        .or_else(|| item.get("supported_reasoning_levels"))
        .or_else(|| item.get("supported_reasoning_efforts"))
        .and_then(serde_json::Value::as_array)?;
    let mut seen = HashSet::new();
    let mut parsed = Vec::new();
    for entry in raw {
        let (lvl_raw, api_raw) = if let Some(s) = entry.as_str() {
            (s.trim(), s.trim())
        } else if let Some(obj) = entry.as_object() {
            let l = obj
                .get("level")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let a = obj
                .get("apiValue")
                .or_else(|| obj.get("api_value"))
                .and_then(|v| v.as_str())
                .unwrap_or(l)
                .trim();
            (l, a)
        } else {
            continue;
        };
        let lower = lvl_raw.to_ascii_lowercase();
        if VALID.contains(&lower.as_str()) && seen.insert(lower.clone()) {
            parsed.push(ReasoningLevelOption {
                level: lower.clone(),
                api_value: if api_raw.is_empty() {
                    lower
                } else {
                    api_raw.to_string()
                },
            });
        }
    }
    Some(parsed)
}

fn resolve_fetched_model_reasoning(
    id: &str,
    item: &serde_json::Value,
) -> (bool, Vec<crate::config::models::ReasoningLevelOption>) {
    use crate::config::models::{infer_model_reasoning_profile, ReasoningLevelOption};
    let (inferred_reasoning, inferred_levels) = infer_model_reasoning_profile(id);

    if let Some(explicit_levels) = parse_explicit_reasoning_levels(item) {
        if !explicit_levels.is_empty() {
            return (true, explicit_levels);
        }
    }

    if let Some(explicit_bool) = item
        .get("reasoning")
        .or_else(|| item.get("thinking"))
        .and_then(serde_json::Value::as_bool)
    {
        if !explicit_bool {
            return (false, Vec::new());
        }
        let levels = if inferred_levels.is_empty() {
            ["low", "medium", "high"]
                .iter()
                .map(|&l| ReasoningLevelOption {
                    level: l.to_string(),
                    api_value: l.to_string(),
                })
                .collect()
        } else {
            inferred_levels
        };
        return (true, levels);
    }

    if let Some(params) = item
        .get("supported_parameters")
        .and_then(serde_json::Value::as_array)
    {
        let has_reasoning_param = params.iter().any(|v| {
            v.as_str()
                .is_some_and(|s| s == "reasoning" || s == "include_reasoning")
        });
        if has_reasoning_param {
            let levels = if inferred_levels.is_empty() {
                ["low", "medium", "high"]
                    .iter()
                    .map(|&l| ReasoningLevelOption {
                        level: l.to_string(),
                        api_value: l.to_string(),
                    })
                    .collect()
            } else {
                inferred_levels
            };
            return (true, levels);
        }
        return (false, Vec::new());
    }

    (inferred_reasoning, inferred_levels)
}

fn parse_models_response(
    api: ApiProtocol,
    json: &serde_json::Value,
) -> AppResult<Vec<ModelDefinition>> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let catalog_key = if api == ApiProtocol::GoogleGenerativeAi {
        "models"
    } else {
        "data"
    };
    let items = json
        .get(catalog_key)
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| AppError::Config("Unexpected model catalog response".into()))?;

    if api == ApiProtocol::GoogleGenerativeAi {
        for item in items {
            let raw_name = item.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let id = raw_name.strip_prefix("models/").unwrap_or(raw_name).trim();
            if id.is_empty() || !seen.insert(id.to_string()) {
                continue;
            }
            let display = item
                .get("displayName")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let cw = item
                .get("inputTokenLimit")
                .and_then(|v| v.as_u64())
                .map(|n| n as u32);
            let mt = item
                .get("outputTokenLimit")
                .and_then(|v| v.as_u64())
                .map(|n| n as u32);
            let (reasoning, reasoning_levels) = resolve_fetched_model_reasoning(id, item);
            out.push(ModelDefinition {
                id: id.to_string(),
                name: display,
                api: None,
                reasoning,
                reasoning_levels,
                input: Some(vec!["text".to_string(), "image".to_string()]),
                context_window: cw,
                max_tokens: mt,
                compaction_keep_recent_tokens: None,
                cost: None,
                headers: None,
                compat: None,
                extra: HashMap::new(),
            });
        }
    } else {
        for item in items {
            let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
            if id.is_empty() || !seen.insert(id.to_string()) {
                continue;
            }
            let display = item
                .get("display_name")
                .or_else(|| item.get("name"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let cw = item
                .get("context_window")
                .or_else(|| item.get("context_length"))
                .or_else(|| item.get("max_input_tokens"))
                .and_then(|v| v.as_u64())
                .map(|n| n as u32);
            let mt = item
                .get("max_tokens")
                .or_else(|| item.get("max_output_tokens"))
                .and_then(|v| v.as_u64())
                .map(|n| n as u32);
            let (reasoning, reasoning_levels) = resolve_fetched_model_reasoning(id, item);
            out.push(ModelDefinition {
                id: id.to_string(),
                name: display,
                api: None,
                reasoning,
                reasoning_levels,
                input: Some(vec!["text".to_string()]),
                context_window: cw,
                max_tokens: mt,
                compaction_keep_recent_tokens: None,
                cost: None,
                headers: None,
                compat: None,
                extra: HashMap::new(),
            });
        }
    }

    if !items.is_empty() && out.is_empty() {
        return Err(AppError::Config(
            "Model catalog did not contain valid model IDs".into(),
        ));
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTestReport {
    pub provider: String,
    pub base_url: String,
    pub api: ApiProtocol,
    pub ok: bool,
    pub outcome: ProviderTestOutcome,
    pub status_code: Option<u16>,
    pub latency_ms: u64,
    pub model_count: Option<usize>,
    pub auth_source: String,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProviderTestOutcome {
    CatalogAvailable,
    AuthRejected,
    InvalidCatalog,
    HttpError,
    Unreachable,
}

fn provider_test_outcome(
    api: ApiProtocol,
    status: reqwest::StatusCode,
    body: &str,
) -> (ProviderTestOutcome, Option<usize>) {
    use ProviderTestOutcome::*;
    match status.as_u16() {
        401 | 403 => (AuthRejected, None),
        _ if !status.is_success() => (HttpError, None),
        _ => match serde_json::from_str(body)
            .ok()
            .and_then(|json| parse_models_response(api, &json).ok())
        {
            Some(models) => (CatalogAvailable, Some(models.len())),
            None => (InvalidCatalog, None),
        },
    }
}

#[tauri::command]
pub async fn config_test_provider(
    provider_id: String,
    base_url: Option<String>,
    api: Option<ApiProtocol>,
    api_key: Option<String>,
) -> AppResult<ProviderTestReport> {
    let paths = PiPaths::resolve();
    let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
    let providers = build_resolved_providers(&models_cfg);
    let existing = providers.iter().find(|p| p.id == provider_id);

    let effective_url = base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or_else(|| existing.map(|p| p.base_url.clone()))
        .ok_or_else(|| AppError::Config(format!("Provider not found: {provider_id}")))?;
    let effective_api = api
        .or_else(|| existing.map(|p| p.api))
        .unwrap_or(ApiProtocol::OpenaiCompletions);
    validate_provider_base_url(&effective_url)?;

    let (resolved_key, auth_source) = resolve_key_for_probe(
        api_key,
        Some(&provider_id),
        Some(&effective_url),
        effective_api,
    );
    match probe_models_endpoint(&effective_url, effective_api, resolved_key.as_deref()).await {
        Ok((status, body_text, latency_ms)) => {
            let (outcome, model_count) = provider_test_outcome(effective_api, status, &body_text);
            Ok(ProviderTestReport {
                provider: provider_id,
                base_url: effective_url,
                api: effective_api,
                ok: outcome == ProviderTestOutcome::CatalogAvailable,
                outcome,
                status_code: Some(status.as_u16()),
                latency_ms,
                model_count,
                auth_source,
                message: match model_count {
                    Some(n) => format!("HTTP {} OK ({n} models, {latency_ms}ms)", status.as_u16()),
                    None => format!("HTTP {} ({latency_ms}ms)", status.as_u16()),
                },
            })
        }
        Err(_) => Ok(ProviderTestReport {
            provider: provider_id,
            base_url: effective_url,
            api: effective_api,
            ok: false,
            outcome: ProviderTestOutcome::Unreachable,
            status_code: None,
            latency_ms: 0,
            model_count: None,
            auth_source,
            message: "Did not receive a model catalog response".into(),
        }),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum ModelProbeOutcome {
    Passed,
    Timeout,
    NoText,
    RequestFailed,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProbeReport {
    outcome: ModelProbeOutcome,
    latency_ms: u64,
}

async fn probe_generation(
    provider: &dyn crate::llm::LlmProvider,
    request: crate::llm::LlmRequest,
) -> ModelProbeReport {
    use crate::llm::{LlmStreamEvent, StopReason};

    let started = Instant::now();
    let cancel = tokio_util::sync::CancellationToken::new();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let outcome = tokio::time::timeout(Duration::from_secs(15), async {
        let (result, (text, failed)) =
            tokio::join!(provider.stream(request, tx, cancel.clone()), async {
                let (mut text, mut failed) = (false, false);
                while let Some(event) = rx.recv().await {
                    match event {
                        LlmStreamEvent::TextDelta { delta, .. } => text |= !delta.trim().is_empty(),
                        LlmStreamEvent::Error { .. }
                        | LlmStreamEvent::Done {
                            stop_reason: StopReason::Error | StopReason::Aborted,
                        } => failed = true,
                        _ => {}
                    }
                }
                (text, failed)
            },);
        if failed || result.is_err() {
            ModelProbeOutcome::RequestFailed
        } else if text {
            ModelProbeOutcome::Passed
        } else {
            ModelProbeOutcome::NoText
        }
    })
    .await
    .unwrap_or(ModelProbeOutcome::Timeout);
    cancel.cancel();
    ModelProbeReport {
        outcome,
        latency_ms: started.elapsed().as_millis() as u64,
    }
}

async fn run_model_probe(
    mut model: crate::config::models::ResolvedModel,
    api_key: Option<String>,
) -> ModelProbeReport {
    use crate::config::settings::ThinkingLevel;
    use crate::llm::{AgentMessage, LlmRequest, UserContentPart};

    let registry = crate::llm::registry::ProviderRegistry::new();
    let provider = registry.get(model.api);
    if model.api == ApiProtocol::OpenaiResponses {
        model
            .compat
            .get_or_insert_with(Default::default)
            .supports_store = Some(false);
    }
    let max_tokens_override = Some(model.max_tokens.clamp(1, 128));
    probe_generation(
        provider.as_ref(),
        LlmRequest {
            model,
            api_key,
            system_prompt: String::new(),
            messages: vec![AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "Reply with OK.".to_string(),
                }],
                timestamp: chrono::Utc::now().timestamp_millis(),
            }],
            tools: Vec::new(),
            thinking_level: ThinkingLevel::Off,
            thinking_budgets: Default::default(),
            max_tokens_override,
            extra_headers: HashMap::new(),
            session_id: None,
        },
    )
    .await
}

#[tauri::command]
pub async fn config_probe_draft_model(
    base_url: String,
    api: ApiProtocol,
    model_id: String,
    api_key: Option<String>,
) -> AppResult<ModelProbeReport> {
    use crate::config::models::ProviderConfig;

    let base_url = validate_provider_base_url(&base_url)?.to_string();
    let model_id = model_id.trim();
    if model_id.is_empty()
        || model_id.len() > 512
        || model_id.chars().any(char::is_control)
        || (api == ApiProtocol::GoogleGenerativeAi
            && !model_id
                .strip_prefix("models/")
                .unwrap_or(model_id)
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.')))
        || matches!(model_id, "." | ".." | "models/" | "models/." | "models/..")
    {
        return Err(AppError::InvalidArg("Invalid model ID".into()));
    }
    let config = ModelsConfig {
        providers: HashMap::from([(
            "draft".into(),
            ProviderConfig {
                base_url,
                api: Some(api),
                models: vec![ModelDefinition {
                    id: model_id.into(),
                    ..Default::default()
                }],
                ..Default::default()
            },
        )]),
        ..Default::default()
    };
    let model = crate::config::models::find_resolved_model(
        &build_resolved_providers(&config),
        "draft",
        model_id,
    )
    .ok_or_else(|| AppError::Config("Could not resolve draft model".into()))?;
    Ok(run_model_probe(
        model,
        api_key
            .map(|key| key.trim().to_owned())
            .filter(|key| !key.is_empty()),
    )
    .await)
}

#[tauri::command]
pub async fn config_probe_model(
    provider_id: String,
    model_id: String,
) -> AppResult<ModelProbeReport> {
    let paths = PiPaths::resolve();
    let models_cfg = load_models_config(&paths.models_path())?;
    let model = build_resolved_providers(&models_cfg)
        .into_iter()
        .find(|provider| provider.id == provider_id)
        .and_then(|provider| {
            provider
                .models
                .into_iter()
                .find(|model| model.id == model_id)
        })
        .ok_or_else(|| AppError::InvalidArg("Model probe requires a saved model".to_string()))?;
    validate_provider_base_url(&model.base_url)?;
    let api_key = AuthStore::load(&paths.auth_path())?
        .resolve_api_key(&provider_id, &models_cfg)
        .map(|(key, _)| key);
    Ok(run_model_probe(model, api_key).await)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub agent_dir: String,
    pub settings_ok: bool,
    pub models_ok: bool,
    pub auth_ok: bool,
    pub provider_count: usize,
    pub model_count: usize,
    pub shell_name: String,
    pub shell_program: String,
    pub shell_isolation_status: String,
    pub git_version: Option<String>,
    pub ripgrep_available: bool,
    pub cwd_exists: bool,
    pub issues: Vec<String>,
}

#[tauri::command]
pub async fn system_list_shells() -> AppResult<Vec<ShellOption>> {
    Ok(detect_available_shells())
}

#[tauri::command]
pub async fn system_pick_shell(app: tauri::AppHandle) -> AppResult<Option<String>> {
    let picked = tokio::task::spawn_blocking(move || {
        #[cfg(windows)]
        {
            app.dialog()
                .file()
                .add_filter("Shell Executable", &["exe"])
                .blocking_pick_file()
        }
        #[cfg(not(windows))]
        {
            app.dialog().file().blocking_pick_file()
        }
    })
    .await
    .map_err(|e| AppError::Tool(format!("shell picker failed: {e}")))?;
    Ok(picked.map(|fp| fp.to_string()))
}

#[tauri::command]
pub async fn system_get_usage_stats() -> AppResult<crate::session::usage::UsageStatsReport> {
    tokio::task::spawn_blocking(crate::session::usage::collect_usage_stats)
        .await
        .map_err(|e| AppError::Session(format!("usage task failed: {e}")))?
}

#[tauri::command]
pub async fn system_doctor(cwd: Option<String>) -> AppResult<DoctorReport> {
    Ok(collect_doctor_report(cwd.as_deref()))
}

pub(crate) fn collect_doctor_report(cwd: Option<&str>) -> DoctorReport {
    let paths = PiPaths::resolve();
    let mut issues = Vec::new();

    let settings_res = load_settings(&paths.global_settings_path());
    let settings_ok = settings_res.is_ok();
    if let Err(ref e) = settings_res {
        issues.push(format!("settings.json error: {e}"));
    }
    let settings = settings_res.unwrap_or_default();

    let models_res = load_models_config(&paths.models_path());
    let models_ok = models_res.is_ok();
    if let Err(ref e) = models_res {
        issues.push(format!("models.json error: {e}"));
    }
    let models_cfg = models_res.unwrap_or_default();
    let providers = build_resolved_providers(&models_cfg);
    let provider_count = providers.len();
    let model_count: usize = providers.iter().map(|p| p.models.len()).sum();

    let auth_res = AuthStore::load(&paths.auth_path());
    let auth_ok = auth_res.is_ok();
    if let Err(ref e) = auth_res {
        issues.push(format!("auth.json error: {e}"));
    }
    let auth_store = auth_res.unwrap_or_default();
    if provider_count == 0 {
        issues.push("No providers configured yet.".to_string());
    }
    for st in auth_store.list_statuses(&providers, &models_cfg) {
        if !st.configured {
            issues.push(format!(
                "Provider '{}' has no API key configured.",
                st.provider
            ));
        }
    }

    let shell = detect_shell(settings.shell_path.as_deref());
    let shell_isolation_status = if settings_ok {
        settings.shell_isolation.unwrap_or_default().status()
    } else {
        "invalid"
    }
    .to_owned();
    let mut git_cmd = std::process::Command::new("git");
    git_cmd.arg("--version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        git_cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let git_version = git_cmd
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    if git_version.is_none() {
        issues.push("git CLI not found in PATH.".to_string());
    }
    let mut rg_cmd = std::process::Command::new("rg");
    rg_cmd.arg("--version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        rg_cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let ripgrep_available = rg_cmd.output().map(|o| o.status.success()).unwrap_or(false);

    let cwd_exists = cwd
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| PathBuf::from(s).is_dir())
        .unwrap_or(true);
    if !cwd_exists {
        issues.push("Current workspace directory does not exist.".to_string());
    }

    DoctorReport {
        agent_dir: paths.agent_dir.to_string_lossy().to_string(),
        settings_ok,
        models_ok,
        auth_ok,
        provider_count,
        model_count,
        shell_name: shell.display_name,
        shell_program: shell.program,
        shell_isolation_status,
        git_version,
        ripgrep_available,
        cwd_exists,
        issues,
    }
}

#[tauri::command]
pub async fn resources_list(cwd: String) -> AppResult<ResourcesBundle> {
    Ok(load_resources(&PathBuf::from(cwd)))
}

#[tauri::command]
pub async fn auth_oauth_login(
    app: tauri::AppHandle,
    params: crate::config::oauth::OAuthLoginParams,
) -> AppResult<crate::config::oauth::OAuthLoginResult> {
    use tauri_plugin_opener::OpenerExt;
    let paths = PiPaths::resolve();
    crate::config::oauth::run_oauth_pkce_login(&paths.auth_path(), &params, |auth_url| {
        let _ = app.opener().open_url(auth_url, None::<&str>);
    })
    .await
}

#[tauri::command]
pub async fn auth_logout(provider: String) -> AppResult<()> {
    let trimmed = provider.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidArg("Provider ID is required.".to_string()));
    }
    let paths = PiPaths::resolve();
    let mut store = AuthStore::load(&paths.auth_path())?;
    store.entries.remove(trimmed);
    store.save(&paths.auth_path())
}

#[cfg(test)]
mod probe_tests {
    use super::*;
    use crate::config::models::find_resolved_model;
    use crate::llm::{LlmProvider, LlmRequest, LlmStreamEvent};
    use reqwest::StatusCode;

    struct MockModel(bool);

    #[async_trait::async_trait]
    impl LlmProvider for MockModel {
        async fn stream(
            &self,
            request: LlmRequest,
            tx: tokio::sync::mpsc::UnboundedSender<LlmStreamEvent>,
            _cancel: tokio_util::sync::CancellationToken,
        ) -> AppResult<()> {
            assert!(request.tools.is_empty());
            tx.send(LlmStreamEvent::TextDelta {
                content_index: 0,
                delta: "private model response".into(),
            })
            .unwrap();
            if self.0 {
                tx.send(LlmStreamEvent::Error {
                    message: "private gateway error".into(),
                    retryable: false,
                    retry_after_ms: None,
                })
                .unwrap();
            }
            Ok(())
        }
    }

    #[tokio::test]
    async fn model_probe_reports_outcome_without_payloads() {
        let models = serde_json::from_value(serde_json::json!({
            "providers": {"test": {"baseUrl": "http://localhost"}}
        }))
        .unwrap();
        let request = LlmRequest {
            model: find_resolved_model(&build_resolved_providers(&models), "test", "test").unwrap(),
            api_key: None,
            system_prompt: String::new(),
            messages: Vec::new(),
            tools: Vec::new(),
            thinking_level: crate::config::settings::ThinkingLevel::Off,
            thinking_budgets: Default::default(),
            max_tokens_override: Some(64),
            extra_headers: HashMap::new(),
            session_id: None,
        };
        for (failed, expected) in [(false, "passed"), (true, "requestFailed")] {
            let report = probe_generation(&MockModel(failed), request.clone()).await;
            let output = serde_json::to_value(report).unwrap();
            assert_eq!(output["outcome"], expected);
            assert_eq!(output.as_object().unwrap().len(), 2);
        }
    }

    #[test]
    fn catalog_distinguishes_denial_and_bad_payload_from_a_valid_listing() {
        use ProviderTestOutcome::*;
        let api = ApiProtocol::OpenaiResponses;
        for (status, body, expected) in [
            (
                StatusCode::OK,
                r#"{"data":[{"id":"known"}]}"#,
                (CatalogAvailable, Some(1)),
            ),
            (
                StatusCode::OK,
                r#"{"data":[]}"#,
                (CatalogAvailable, Some(0)),
            ),
            (
                StatusCode::OK,
                r#"{"data":[{"name":"not an id"}]}"#,
                (InvalidCatalog, None),
            ),
            (StatusCode::OK, "<html>login</html>", (InvalidCatalog, None)),
            (StatusCode::UNAUTHORIZED, "", (AuthRejected, None)),
            (StatusCode::FORBIDDEN, "", (AuthRejected, None)),
            (StatusCode::NOT_FOUND, "", (HttpError, None)),
        ] {
            assert_eq!(provider_test_outcome(api, status, body), expected);
        }
        assert_eq!(
            provider_test_outcome(
                ApiProtocol::GoogleGenerativeAi,
                StatusCode::OK,
                r#"{"models":[{"name":"models/gemini"}]}"#
            ),
            (CatalogAvailable, Some(1))
        );
    }

    #[test]
    fn credential_lookup_keeps_path_case_and_rejects_ambiguous_urls() {
        assert!(same_base_url(
            "https://API.EXAMPLE/v1/",
            "https://api.example:443/v1"
        ));
        assert!(!same_base_url(
            "https://api.example/Tenant/v1",
            "https://api.example/tenant/v1"
        ));
        assert!(!same_base_url(
            "https://api.example/v1",
            "https://other.example/v1"
        ));
        for url in [
            "https://user:secret@api.example/v1",
            "https://api.example/v1?token=secret",
            "https://api.example/v1#secret",
            "file:///tmp/provider",
        ] {
            assert!(validate_provider_base_url(url).is_err());
        }
    }

    #[tokio::test]
    async fn draft_generation_does_not_infer_success_from_a_working_catalog() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buffer = [0; 2048];
                loop {
                    let size = socket.read(&mut buffer).await.unwrap();
                    assert_ne!(size, 0);
                    request.extend_from_slice(&buffer[..size]);
                    if let Some(header_end) =
                        request.windows(4).position(|window| window == b"\r\n\r\n")
                    {
                        let headers =
                            String::from_utf8_lossy(&request[..header_end]).to_ascii_lowercase();
                        let content_length = headers
                            .lines()
                            .find_map(|line| {
                                line.strip_prefix("content-length:")?
                                    .trim()
                                    .parse::<usize>()
                                    .ok()
                            })
                            .unwrap_or(0);
                        if request.len() >= header_end + 4 + content_length {
                            break;
                        }
                    }
                }
                let request = String::from_utf8(request).unwrap();
                assert!(!request.to_ascii_lowercase().contains("authorization:"));
                let (status, mime, body) = if request.starts_with("GET /v1/models ") {
                    ("200 OK", "application/json", r#"{"data":[{"id":"known"}]}"#)
                } else {
                    assert!(request.starts_with("POST /v1/chat/completions "));
                    assert!(request.contains("Reply with OK."));
                    if request.contains("\"model\":\"known\"") {
                        ("200 OK", "text/event-stream", "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
                    } else {
                        assert!(request.contains("\"model\":\"denied\""));
                        (
                            "403 Forbidden",
                            "application/json",
                            r#"{"error":{"message":"private upstream message"}}"#,
                        )
                    }
                };
                let reply = format!("HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        let api = ApiProtocol::OpenaiCompletions;
        let catalog = config_test_provider(String::new(), Some(base.clone()), Some(api), None)
            .await
            .unwrap();
        assert!(catalog.ok);
        let denied = config_probe_draft_model(base.clone(), api, "denied".into(), None)
            .await
            .unwrap();
        assert_eq!(denied.outcome, ModelProbeOutcome::RequestFailed);
        assert!(!serde_json::to_string(&denied).unwrap().contains("private"));
        let known = config_probe_draft_model(base, api, "known".into(), None)
            .await
            .unwrap();
        assert_eq!(known.outcome, ModelProbeOutcome::Passed);
        server.await.unwrap();
    }

    #[test]
    fn parse_models_response_populates_reasoning_levels_from_metadata_and_id() {
        let payload = serde_json::json!({
            "data": [
                { "id": "glm-5.3-flash" },
                { "id": "gpt-4o-mini" },
                { "id": "custom/openrouter-model", "supported_parameters": ["tools", "reasoning"] },
                { "id": "custom/explicit", "supported_reasoning_levels": ["minimal", "high", "xhigh"] }
            ]
        });
        let models = parse_models_response(ApiProtocol::OpenaiCompletions, &payload).unwrap();
        let by_id: HashMap<&str, &ModelDefinition> =
            models.iter().map(|m| (m.id.as_str(), m)).collect();

        let glm = by_id["glm-5.3-flash"];
        assert!(glm.reasoning);
        assert_eq!(
            glm.reasoning_levels
                .iter()
                .map(|l| l.level.as_str())
                .collect::<Vec<_>>(),
            vec!["low", "medium", "high"]
        );

        let gpt4o = by_id["gpt-4o-mini"];
        assert!(!gpt4o.reasoning);
        assert!(gpt4o.reasoning_levels.is_empty());

        let or_model = by_id["custom/openrouter-model"];
        assert!(or_model.reasoning);
        assert_eq!(or_model.reasoning_levels.len(), 3);

        let explicit = by_id["custom/explicit"];
        assert!(explicit.reasoning);
        assert_eq!(
            explicit
                .reasoning_levels
                .iter()
                .map(|l| l.level.as_str())
                .collect::<Vec<_>>(),
            vec!["minimal", "high", "xhigh"]
        );
    }
}
