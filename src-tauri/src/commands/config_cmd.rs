use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use tauri_plugin_dialog::DialogExt;
use tokio_util::sync::CancellationToken;

use crate::agent::state::AppRuntimeState;
use crate::config::auth::AuthStore;
use crate::config::models::{
    build_resolved_providers, computer_use_candidate, load_models_config,
    resolve_computer_use_model, resolve_session_model, save_models_config, ApiProtocol,
    ComputerUseFallback, ModelDefinition, ModelsConfig, ResolvedModel,
};
use crate::config::paths::PiPaths;
use crate::config::project_trust::ProjectTrust;
use crate::config::settings::{load_settings, save_settings, update_global_settings, PiSettings};
use crate::config::ui_prefs::{save_ui_prefs, UiPreferences};
use crate::config::{load_config_bundle, ConfigBundle};
use crate::error::{AppError, AppResult};
use crate::llm::desktop_probe::{ProbeOutcome, ProbeTarget};
use crate::resources::{load_resources, ResourcesBundle};
use crate::tools::bash::{detect_available_shells, detect_shell, ShellOption};

#[tauri::command]
pub async fn config_get_state(cwd: Option<String>) -> AppResult<ConfigBundle> {
    let cwd_pb = cwd.filter(|s| !s.trim().is_empty()).map(PathBuf::from);
    load_config_bundle(cwd_pb.as_deref())
}

#[tauri::command]
pub async fn config_get_startup_options(
    state: tauri::State<'_, Arc<AppRuntimeState>>,
) -> AppResult<Option<crate::agent::state::CliStartupOptions>> {
    Ok(state.take_startup_options())
}

#[tauri::command]
pub async fn smart_context_clear() -> AppResult<usize> {
    let root = PiPaths::resolve().agent_dir;
    tokio::task::spawn_blocking(move || crate::context::store::Store::clear(&root))
        .await
        .map_err(|err| AppError::Internal(err.to_string()))?
        .map_err(|err| AppError::Session(err.to_string()))
}

#[tauri::command]
pub async fn config_save_settings(
    mut settings: serde_json::Map<String, serde_json::Value>,
    scope: String,
    cwd: Option<String>,
) -> AppResult<()> {
    let paths = PiPaths::resolve();
    settings.remove("permissionMode");
    settings.remove("usageBudget");
    if scope == "global" {
        return update_global_settings(&paths.global_settings_path(), |_| {
            serde_json::Value::Object(settings)
        });
    }
    if scope != "project" {
        return Err(AppError::InvalidArg("Unknown settings scope".into()));
    }
    let cwd = cwd
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| AppError::InvalidArg("cwd required for project scope".to_string()))?;
    let trust = ProjectTrust::inspect(&paths, &cwd)?;
    let root = trust.trusted_root().ok_or_else(|| {
        AppError::Config("Trust this workspace before saving project settings".into())
    })?;
    let target = crate::workspace::ensure_write_path_within_workspace(
        root,
        &paths.project_settings_path(&cwd),
    )?;
    let mut settings: PiSettings = serde_json::from_value(serde_json::Value::Object(settings))?;
    // 与 merge_settings 保持一致：项目配置不能写入这些全局字段。
    settings.shell_path = None;
    settings.bash_auto_background_secs = None;
    settings.default_tools = None;
    settings.subagent = None;
    settings.computer_use = None;
    settings.smart_context = None;
    settings.diagnostics_after_edit = None;
    settings.code_structure = None;
    settings.code_structure_index = None;
    settings.code_refactor = None;
    settings.verification_loop = None;
    settings.coding_mcp_hints = None;
    settings.code_advisor = None;
    settings.code_graph = None;
    settings.code_debug = None;
    settings.team_coordination = None;
    settings.web_search = None;
    settings.default_max_goal_rounds = None;
    settings.project_doc_max_bytes = None;
    settings.project_doc_fallback_filenames = None;
    settings.enable_codex_global_guidance = None;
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
        for profile in &mut provider.api_keys {
            profile.has_api_key = false;
        }
        provider.has_api_key = false;
    }
    save_models_config(&paths.models_path(), &models)
}

#[tauri::command]
pub async fn config_save_auth_key(
    provider: String,
    api_key: Option<String>,
    key_id: Option<String>,
) -> AppResult<()> {
    tokio::task::spawn_blocking(move || {
        AuthStore::set_api_key_profile(&PiPaths::resolve().auth_path(), provider, key_id, api_key)
            .map(|_| ())
    })
    .await
    .map_err(|error| AppError::Internal(error.to_string()))?
}

#[tauri::command]
pub async fn config_save_ui_prefs(app: tauri::AppHandle, prefs: UiPreferences) -> AppResult<()> {
    let paths = PiPaths::resolve();
    save_ui_prefs(&paths.ui_prefs_path(), &prefs)?;
    crate::tray::notify_tray_prefs(&app, &prefs);
    Ok(())
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseProbeRoute {
    provider: String,
    model_id: String,
    base_url: String,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ComputerUseProbeResult {
    Standard { reason: ComputerUseFallback },
    Candidate { route: ComputerUseProbeRoute },
    Tested { outcome: ProbeOutcome },
}

// 只把需确认的接收方送到设置页。请求始终使用重新解析的本机配置，而非 IPC 参数。
fn probe_route(
    model: &ResolvedModel,
    confirmed: Option<&ComputerUseProbeRoute>,
) -> AppResult<ComputerUseProbeRoute> {
    let route = ComputerUseProbeRoute {
        provider: model.provider.clone(),
        model_id: model.id.clone(),
        base_url: validate_provider_base_url(&model.base_url)?.to_string(),
    };
    if confirmed.is_some_and(|previous| previous != &route) {
        return Err(AppError::Config(
            "Computer Use 模型或端点已变更，请重新确认。".into(),
        ));
    }
    Ok(route)
}

#[tauri::command]
pub fn config_cancel_computer_use_probe(
    state: tauri::State<'_, Arc<AppRuntimeState>>,
    request_id: String,
) {
    if let Some(token) = state.settings_probes.get(&request_id) {
        token.cancel();
    }
}

#[tauri::command]
pub async fn config_probe_computer_use(
    state: tauri::State<'_, Arc<AppRuntimeState>>,
    session_id: Option<String>,
    confirmed: Option<ComputerUseProbeRoute>,
    request_id: String,
    recheck: bool,
) -> AppResult<ComputerUseProbeResult> {
    let cancel = CancellationToken::new();
    state
        .settings_probes
        .insert(request_id.clone(), cancel.clone());
    let result = probe_computer_use(
        &state,
        &PiPaths::resolve(),
        session_id,
        confirmed,
        recheck,
        cancel,
    )
    .await;
    state.settings_probes.remove(&request_id);
    result
}

async fn probe_computer_use(
    state: &AppRuntimeState,
    paths: &PiPaths,
    session_id: Option<String>,
    confirmed: Option<ComputerUseProbeRoute>,
    recheck: bool,
    cancel: CancellationToken,
) -> AppResult<ComputerUseProbeResult> {
    let (settings, provider, model_id) = if let Some(id) = session_id {
        let session = state
            .sessions
            .get(&id)
            .map(|entry| entry.value().clone())
            .ok_or_else(|| AppError::NotFound("Computer Use 会话已关闭。".into()))?;
        let mgr = session.lock().await;
        let settings = super::session_cmd::load_effective_settings_for_cwd(std::path::Path::new(
            &mgr.header.cwd,
        ))?;
        // 仅取活动分支的路由，不为预检复制聊天记录与历史图片。
        let active = mgr.build_task_context(
            &settings,
            crate::llm::AgentMessage::User {
                content: Vec::new(),
                timestamp: 0,
            },
        );
        (settings, active.active_provider, active.active_model_id)
    } else {
        let settings = load_settings(&paths.global_settings_path())?;
        let provider = settings.default_provider.clone().unwrap_or_default();
        let model = settings.default_model.clone().unwrap_or_default();
        (settings, provider, model)
    };
    let config = load_models_config(&paths.models_path())?;
    let providers = build_resolved_providers(&config);
    let standard = resolve_computer_use_model(&providers, &settings)?
        .or_else(|| resolve_session_model(&providers, &provider, &model_id))
        .ok_or_else(|| AppError::Config("请先选择对话或 Computer Use 模型。".into()))?;
    let candidate = match computer_use_candidate(&providers, &settings, &standard) {
        Ok(model) => model,
        Err(reason) => return Ok(ComputerUseProbeResult::Standard { reason }),
    };
    let route = probe_route(candidate, confirmed.as_ref())?;
    if confirmed.is_none() {
        return Ok(ComputerUseProbeResult::Candidate { route });
    }

    let key = AuthStore::load(&paths.auth_path())?.resolve_model_key(candidate, &config);
    let target = ProbeTarget::configured(candidate, key)?;
    let outcome = if recheck {
        state
            .desktop_probe
            .recheck(&state.providers, &target, cancel)
            .await
    } else {
        state
            .desktop_probe
            .verify(&state.providers, &target, cancel)
            .await
    };
    Ok(ComputerUseProbeResult::Tested { outcome })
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
        if crate::config::settings::WebSearchEngine::CONFIGURED.contains(&target_engine) {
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

fn stored_probe_key(
    config: &ModelsConfig,
    auth: &AuthStore,
    provider_id: &str,
    key_id: Option<&str>,
    base_url: &str,
    api: ApiProtocol,
) -> AppResult<Option<String>> {
    let mismatch = || AppError::Config("catalog route changed".into());
    let provider = config.providers.get(provider_id).ok_or_else(mismatch)?;
    let key_id = key_id
        .or_else(|| provider.default_key_id())
        .unwrap_or("default");
    // 仅允许使用已保存的密钥及其原有地址、协议；不向新填入的端点发送凭据。
    if (!provider.api_keys.is_empty() || key_id != "default")
        && !provider.api_keys.iter().any(|key| key.id == key_id)
        || provider.key_protocol(Some(key_id)) != api
        || !same_base_url(&provider.base_url, base_url)
    {
        return Err(mismatch());
    }
    let key = auth
        .resolve_api_key_for_model(provider_id, Some(key_id), config)
        .map(|(key, _)| key);
    if key_id != "default" && key.is_none() {
        return Err(AppError::Config("catalog key unavailable".into()));
    }
    Ok(key)
}

#[tauri::command]
pub async fn config_fetch_models(
    base_url: String,
    api: ApiProtocol,
    api_key: Option<String>,
    provider_id: Option<String>,
    key_id: Option<String>,
) -> AppResult<Vec<ModelDefinition>> {
    let resolved_key = if let Some(key) = api_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty())
    {
        Some(key.to_owned())
    } else if let Some(pid) = provider_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        let paths = PiPaths::resolve();
        stored_probe_key(
            &load_models_config(&paths.models_path())?,
            &AuthStore::load(&paths.auth_path())?,
            pid,
            key_id.as_deref(),
            &base_url,
            api,
        )?
    } else {
        None
    };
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
    // Anthropic 的模型目录按档位分别声明 supported。
    if let Some(effort) = item.pointer("/capabilities/effort") {
        let levels: Vec<_> = VALID
            .iter()
            .copied()
            .filter(|&level| effort[level]["supported"] == true)
            .map(ReasoningLevelOption::from)
            .collect();
        if !levels.is_empty() {
            return Some(levels);
        }
    }
    let raw = item
        .get("reasoning_levels")
        .or_else(|| item.get("reasoningLevels"))
        .or_else(|| item.get("supported_reasoning_levels"))
        .or_else(|| item.get("supported_reasoning_efforts"))
        .or_else(|| item.get("reasoning_efforts"))
        .or_else(|| {
            item.get("reasoning_options")?
                .as_array()?
                .iter()
                .find(|option| option["type"] == "effort")?
                .get("values")
        })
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

// 服务商声明只覆盖对应字段；仅返回 ID 时使用与手动新增相同的能力表。
fn fetched_model(id: &str, item: &serde_json::Value) -> ModelDefinition {
    use crate::config::models::{infer_model_capabilities, ReasoningLevelOption};
    let inferred = infer_model_capabilities(id);
    let flag = |paths: &[&str]| paths.iter().find_map(|path| item.pointer(path)?.as_bool());
    let image = flag(&[
        "/supports_image",
        "/supportsImage",
        "/supports_vision",
        "/supportsVision",
        "/vision",
        "/capabilities/vision",
        "/capabilities/image_input/supported",
    ])
    .or_else(|| {
        [
            "/architecture/input_modalities",
            "/input_modalities",
            "/inputModalities",
            "/modalities/input",
            "/input",
        ]
        .iter()
        .find_map(|path| item.pointer(path)?.as_array().filter(|a| !a.is_empty()))
        .map(|modalities| {
            modalities
                .iter()
                .any(|v| v.as_str().is_some_and(|s| s.eq_ignore_ascii_case("image")))
        })
    })
    .unwrap_or(inferred.image);
    let mut input = vec!["text".to_string()];
    if image {
        input.push("image".to_string());
    }

    let explicit = flag(&[
        "/reasoning",
        "/thinking",
        "/supports_reasoning",
        "/supportsReasoning",
        "/capabilities/reasoning",
        "/capabilities/thinking/supported",
    ]);
    let mut levels = parse_explicit_reasoning_levels(item).unwrap_or_default();
    let supported_param = item
        .get("supported_parameters")
        .and_then(|v| v.as_array())
        .map(|params| {
            params.iter().any(|v| {
                matches!(
                    v.as_str(),
                    Some("reasoning" | "include_reasoning" | "reasoning_effort")
                )
            })
        });
    let reasoning = explicit.unwrap_or(
        !levels.is_empty() || supported_param.unwrap_or(!inferred.reasoning_levels.is_empty()),
    );
    if !reasoning {
        levels.clear();
    } else if levels.is_empty() {
        levels = inferred.reasoning_levels;
        if levels.is_empty() {
            levels = ["low", "medium", "high"]
                .into_iter()
                .map(ReasoningLevelOption::from)
                .collect();
        }
    }
    ModelDefinition {
        id: id.to_string(),
        input: Some(input),
        reasoning,
        reasoning_levels: levels,
        ..Default::default()
    }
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
            out.push(ModelDefinition {
                name: display,
                context_window: cw,
                max_tokens: mt,
                ..fetched_model(id, item)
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
            out.push(ModelDefinition {
                name: display,
                context_window: cw,
                max_tokens: mt,
                ..fetched_model(id, item)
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
        git_version,
        ripgrep_available,
        cwd_exists,
        issues,
    }
}

#[tauri::command]
pub async fn resources_list(cwd: String) -> AppResult<ResourcesBundle> {
    tokio::task::spawn_blocking(move || load_resources(&PathBuf::from(cwd)))
        .await
        .map_err(|error| AppError::Internal(error.to_string()))
}

#[tauri::command]
pub async fn auth_logout(provider: String) -> AppResult<()> {
    let trimmed = provider.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidArg("Provider ID is required.".to_string()));
    }
    config_save_auth_key(trimmed.to_owned(), None, None).await
}

#[tauri::command]
pub async fn web_search_health() -> AppResult<Vec<crate::tools::web::SearchEngineHealth>> {
    tokio::task::spawn_blocking(crate::tools::web::web_search_health_snapshot)
        .await
        .map_err(|error| AppError::Internal(format!("web search health worker failed: {error}")))
}

#[tauri::command]
pub async fn reset_web_search_health() -> AppResult<()> {
    tokio::task::spawn_blocking(crate::tools::web::reset_web_search_health)
        .await
        .map_err(|error| AppError::Internal(format!("web search health reset failed: {error}")))?
}

#[cfg(test)]
mod model_catalog_tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn key_profiles_catalog_uses_only_selected_saved_route() {
        let base = "https://example.invalid/v1";
        let config: ModelsConfig = serde_json::from_value(serde_json::json!({"providers": {"acme": {
            "baseUrl":base, "apiKeys":[{"id":"default"}, {"id":"b", "api":"anthropic-messages"}, {"id":"empty"}]
        }}})).unwrap();
        let auth: AuthStore = serde_json::from_value(serde_json::json!({
            "acme":{"type":"api_key", "key":"primary"},
            "acme::key:b":{"type":"api_key", "key":"secondary"}
        }))
        .unwrap();
        let probe = |id, url, api| stored_probe_key(&config, &auth, "acme", Some(id), url, api);
        let chat = ApiProtocol::OpenaiCompletions;
        let messages = ApiProtocol::AnthropicMessages;
        assert_eq!(
            probe("b", base, messages).unwrap().as_deref(),
            Some("secondary")
        );
        assert_eq!(
            probe("default", base, chat).unwrap().as_deref(),
            Some("primary")
        );
        assert!(probe("b", base, chat).is_err());
        assert!(probe("b", "https://another.invalid", messages).is_err());
        assert!(probe("empty", base, chat).is_err());
        assert!(probe("unknown", base, chat).is_err());
    }

    #[test]
    fn computer_use_probe_only_accepts_the_confirmed_recipient() {
        let config: ModelsConfig = serde_json::from_value(serde_json::json!({"providers": {
            "work": {"baseUrl":"https://work.invalid/v1", "models":[{"id":"test-model"}]}
        }}))
        .unwrap();
        let mut model = build_resolved_providers(&config)[0].models[0].clone();
        let route = probe_route(&model, None).unwrap();
        assert_eq!(
            serde_json::to_value(&route).unwrap(),
            serde_json::json!({
                "provider":"work", "modelId":"test-model", "baseUrl":"https://work.invalid/v1"
            })
        );
        assert!(probe_route(&model, Some(&route)).is_ok());
        model.base_url = "https://work.invalid/v2".into();
        assert!(probe_route(&model, Some(&route)).is_err());
        model.base_url = "https://work.invalid/v1?private=1".into();
        assert!(probe_route(&model, None).is_err());
    }

    #[tokio::test]
    async fn computer_use_probe_requires_confirmation_and_reuses_the_result() {
        use crate::llm::desktop_probe::ProbeStatus;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use ComputerUseProbeResult::*;

        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let paths = PiPaths::resolve_with_dir(Some(&root));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let config: ModelsConfig = serde_json::from_value(serde_json::json!({"providers": {
            "local-test": {"baseUrl":url, "api":"openai-responses", "authHeader":false, "models":[
                {"id":"chat"}, {"id":"gpt-6.1-terra","input":["image"],"desktopProfile":"pixels"}
            ]}
        }}))
        .unwrap();
        save_models_config(&paths.models_path(), &config).unwrap();
        let state = AppRuntimeState::new();
        let run = |route| {
            probe_computer_use(&state, &paths, None, route, false, CancellationToken::new())
        };
        let Candidate { route } = run(None).await.unwrap() else {
            panic!("no candidate")
        };
        // 未手选时与运行器一样使用首个可用模型；显式选中同一接收方仍须确认。
        assert_eq!(route.provider, "local-test");
        assert_eq!(route.model_id, "gpt-6.1-terra");
        update_global_settings(
            &paths.global_settings_path(),
            |_| serde_json::json!({"defaultProvider":"local-test", "defaultModel":"chat"}),
        )
        .unwrap();
        let serve_one = async {
            let (mut client, _) = listener.accept().await.unwrap();
            let mut bytes = [0; 8192];
            let n = client.read(&mut bytes).await.unwrap();
            assert!(bytes[..n].starts_with(b"POST /v1/responses "));
            client
                .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::join!(run(Some(route)), serve_one)
        })
        .await
        .expect("probe did not reach the local provider");
        let Tested { outcome } = result.unwrap() else {
            panic!("probe not sent")
        };
        assert_eq!(outcome.status, ProbeStatus::Unauthorized);
        assert_eq!(outcome.requests, 1);
        drop(listener);
        let Candidate { route } = run(None).await.unwrap() else {
            panic!("no candidate")
        };
        let Tested { outcome } = run(Some(route)).await.unwrap() else {
            panic!("not cached")
        };
        assert_eq!(outcome.status, ProbeStatus::Unauthorized);
        assert!(outcome.cached);
        assert_eq!(outcome.requests, 0);
        std::fs::remove_dir_all(root).unwrap();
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

    #[test]
    fn catalog_declarations_override_presets_independently() {
        let disabled = fetched_model(
            "glm-5.3-flash",
            &serde_json::json!({
                "reasoning": false, "architecture": { "input_modalities": ["text"] }
            }),
        );
        assert_eq!(disabled.input.unwrap(), ["text"]);
        assert!(!disabled.reasoning);
        assert!(disabled.reasoning_levels.is_empty());

        let custom = fetched_model(
            "custom",
            &serde_json::json!({
                "input_modalities": ["text", "image"],
                "reasoning_levels": [{"level":"high", "apiValue":"deep"}]
            }),
        );
        assert_eq!(custom.input.unwrap(), ["text", "image"]);
        assert_eq!(custom.reasoning_levels[0].api_value, "deep");

        let claude = fetched_model(
            "claude-opus-4-6",
            &serde_json::json!({
                "capabilities": {
                    "image_input": { "supported": false },
                    "effort": { "high": {"supported": true}, "max": {"supported": false} }
                }
            }),
        );
        assert_eq!(claude.input.unwrap(), ["text"]);
        assert_eq!(claude.reasoning_levels.len(), 1);
        assert_eq!(claude.reasoning_levels[0].level, "high");

        let google = parse_models_response(ApiProtocol::GoogleGenerativeAi, &serde_json::json!({
            "models": [{"name":"models/gemini-2.5-flash", "thinking":false}, {"name":"models/gemini-embedding-001"}]
        })).unwrap();
        assert_eq!(google[0].input.as_ref().unwrap(), &["text", "image"]);
        assert!(!google[0].reasoning);
        assert_eq!(google[1].input.as_ref().unwrap(), &["text"]);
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
        assert_eq!(glm.input.as_ref().unwrap(), &["text", "image"]);
        assert!(glm.reasoning);
        assert_eq!(
            glm.reasoning_levels
                .iter()
                .map(|l| l.level.as_str())
                .collect::<Vec<_>>(),
            vec!["low", "high", "max"]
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
