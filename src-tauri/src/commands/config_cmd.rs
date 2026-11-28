use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use tauri_plugin_dialog::DialogExt;

use crate::config::auth::{AuthCredential, AuthStore};
use crate::config::models::{
    build_resolved_providers, load_models_config, save_models_config, ApiProtocol, ModelDefinition,
    ModelsConfig,
};
use crate::config::paths::PiPaths;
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
        paths.project_settings_path(&PathBuf::from(dir))
    } else {
        paths.global_settings_path()
    };
    let mut settings = settings;
    if scope == "project" {
        // Keep the on-disk project file honest with `merge_settings`, which ignores these
        // privileged fields for untrusted projects; storing them would only mislead readers.
        settings.permission_mode = None;
        settings.shell_path = None;
        settings.default_tools = None;
        settings.subagent = None;
        settings.default_max_goal_rounds = None;
        settings.project_doc_max_bytes = None;
        settings.project_doc_fallback_filenames = None;
        settings.enable_codex_global_guidance = None;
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
pub async fn config_save_ui_prefs(prefs: UiPreferences) -> AppResult<()> {
    let paths = PiPaths::resolve();
    save_ui_prefs(&paths.ui_prefs_path(), &prefs)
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
    let parsed_base = reqwest::Url::parse(base)
        .map_err(|e| AppError::InvalidArg(format!("Invalid Base URL: {e}")))?;
    if !matches!(parsed_base.scheme(), "http" | "https") {
        return Err(AppError::InvalidArg(
            "Base URL must use http:// or https://".to_string(),
        ));
    }

    let client = reqwest::Client::builder()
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
    let status = resp.status();
    let body_text = resp.text().await.unwrap_or_default();
    Ok((status, body_text, latency_ms))
}

fn normalize_base_url(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_ascii_lowercase()
}

fn resolve_key_for_probe(
    api_key: Option<String>,
    provider_id: Option<&str>,
    requested_base_url: Option<&str>,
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
                    .map(|p| normalize_base_url(&p.base_url) == normalize_base_url(requested))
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
    let (resolved_key, _) = resolve_key_for_probe(api_key, provider_id.as_deref(), Some(&base_url));
    let (status, body_text, _) =
        probe_models_endpoint(&base_url, api, resolved_key.as_deref()).await?;

    if !status.is_success() {
        let snippet = crate::llm::sanitize_error_body(&body_text)
            .chars()
            .take(240)
            .collect::<String>();
        return Err(AppError::Config(format!("HTTP {status}: {snippet}")));
    }

    let json: serde_json::Value = serde_json::from_str(&body_text)?;
    parse_models_response(api, &json)
}

fn parse_models_response(
    api: ApiProtocol,
    json: &serde_json::Value,
) -> AppResult<Vec<ModelDefinition>> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    if api == ApiProtocol::GoogleGenerativeAi {
        if let Some(arr) = json.get("models").and_then(|v| v.as_array()) {
            for item in arr {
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
                out.push(ModelDefinition {
                    id: id.to_string(),
                    name: display,
                    api: None,
                    reasoning: id.contains("thinking") || id.contains("2.5"),
                    reasoning_levels: Vec::new(),
                    input: Some(vec!["text".to_string(), "image".to_string()]),
                    context_window: cw,
                    max_tokens: mt,
                    cost: None,
                    headers: None,
                    compat: None,
                    extra: HashMap::new(),
                });
            }
        }
    } else if let Some(arr) = json.get("data").and_then(|v| v.as_array()) {
        for item in arr {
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
            let lower = id.to_ascii_lowercase();
            let reasoning = lower.contains("reasoner")
                || lower.contains("-r1")
                || lower.contains("thinking")
                || lower.starts_with("o1")
                || lower.starts_with("o3")
                || lower.starts_with("o4");
            out.push(ModelDefinition {
                id: id.to_string(),
                name: display,
                api: None,
                reasoning,
                reasoning_levels: Vec::new(),
                input: Some(vec!["text".to_string()]),
                context_window: cw,
                max_tokens: mt,
                cost: None,
                headers: None,
                compat: None,
                extra: HashMap::new(),
            });
        }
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
    pub status_code: Option<u16>,
    pub latency_ms: u64,
    pub model_count: Option<usize>,
    pub auth_source: String,
    pub message: String,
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

    let (resolved_key, auth_source) =
        resolve_key_for_probe(api_key, Some(&provider_id), Some(&effective_url));
    match probe_models_endpoint(&effective_url, effective_api, resolved_key.as_deref()).await {
        Ok((status, body_text, latency_ms)) => {
            if !status.is_success() {
                let snippet = crate::llm::sanitize_error_body(&body_text)
                    .chars()
                    .take(200)
                    .collect::<String>();
                return Ok(ProviderTestReport {
                    provider: provider_id,
                    base_url: effective_url,
                    api: effective_api,
                    ok: false,
                    status_code: Some(status.as_u16()),
                    latency_ms,
                    model_count: None,
                    auth_source,
                    message: format!("HTTP {status}: {snippet}"),
                });
            }
            let model_count = serde_json::from_str::<serde_json::Value>(&body_text)
                .ok()
                .and_then(|v| parse_models_response(effective_api, &v).ok())
                .map(|list| list.len());
            Ok(ProviderTestReport {
                provider: provider_id,
                base_url: effective_url,
                api: effective_api,
                ok: true,
                status_code: Some(status.as_u16()),
                latency_ms,
                model_count,
                auth_source,
                message: match model_count {
                    Some(n) => format!("HTTP {} OK ({n} models, {latency_ms}ms)", status.as_u16()),
                    None => format!("HTTP {} OK ({latency_ms}ms)", status.as_u16()),
                },
            })
        }
        Err(e) => Ok(ProviderTestReport {
            provider: provider_id,
            base_url: effective_url,
            api: effective_api,
            ok: false,
            status_code: None,
            latency_ms: 0,
            model_count: None,
            auth_source,
            message: e.to_string(),
        }),
    }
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
    #[cfg(windows)]
    let picked = app
        .dialog()
        .file()
        .add_filter("Shell Executable", &["exe"])
        .blocking_pick_file();
    #[cfg(not(windows))]
    let picked = app.dialog().file().blocking_pick_file();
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
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| PathBuf::from(s).is_dir())
        .unwrap_or(true);
    if !cwd_exists {
        issues.push("Current workspace directory does not exist.".to_string());
    }

    Ok(DoctorReport {
        agent_dir: paths.agent_dir.to_string_lossy().to_string(),
        settings_ok,
        models_ok,
        auth_ok,
        provider_count,
        model_count,
        shell_name: shell.display_name,
        shell_program: shell.program,
        git_version,
        ripgrep_available,
        cwd_exists,
        issues,
    })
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
