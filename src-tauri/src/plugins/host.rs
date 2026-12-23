//! 服务插件可调用的宿主 RPC。插件以当前用户权限运行，这里的边界主要提供
//! 语义化能力、会话状态一致性和大小限制，而不是安全沙箱。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::Emitter;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::{config, service::ServiceWorker, ui_state_key, PluginHostShared};
use crate::agent::state::{AppRuntimeState, QueuedInput};
use crate::config::auth::AuthStore;
use crate::config::models::{build_resolved_providers, load_models_config, resolve_session_model};
use crate::config::paths::PiPaths;
use crate::config::settings::{
    load_project_settings, load_settings, merge_settings, PiSettings, ThinkingBudgets,
    ThinkingLevel,
};
use crate::llm::{AgentMessage, LlmRequest, LlmStreamEvent};
use crate::session::manager::SessionManager;
use crate::session::schema::{AuxiliaryUsage, SessionPayload};

const MAX_MESSAGES_JSON_BYTES: usize = 12 * 1024 * 1024;
const MAX_PLUGIN_APPEND_ENTRIES: usize = 64;
const MAX_PLUGIN_DATA_BYTES: usize = 1024 * 1024;
const MAX_PLUGIN_APPEND_TOTAL_BYTES: usize = 4 * 1024 * 1024;
const MAX_UI_PAYLOAD_BYTES: usize = 4 * 1024 * 1024;
const MAX_SETTINGS_BYTES: usize = 1024 * 1024;

pub(crate) async fn handle_host_call(
    shared: &Arc<PluginHostShared>,
    worker: &ServiceWorker,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let plugin_id = &worker.plugin_id;
    match method {
        "session/info" => session_info(shared, &params).await,
        "session/messages" => session_messages(shared, &params).await,
        "session/entries" => session_entries(shared, &params).await,
        "session/plugin-log" => session_plugin_log(shared, plugin_id, &params).await,
        "session/plugin-append" => session_plugin_append(shared, plugin_id, &params).await,
        "session/enqueue" => session_enqueue(shared, &params).await,
        "sessions/loaded" => sessions_loaded(shared).await,
        "llm/complete" => llm_complete(shared, plugin_id, &params).await,
        "ui/publish" => ui_publish(shared, plugin_id, &params),
        "settings/get" | "settings/set" if params["scope"] == "config" => {
            let change = (method == "settings/set").then_some(&params);
            let (values, changed) =
                config::access(shared, plugin_id, &worker.configuration, change)?;
            if changed {
                worker.notify_config(&values).await;
            }
            Ok(json!({"config":values}))
        }
        "settings/get" => plugin_settings_get(shared, plugin_id),
        "settings/set" => plugin_settings_set(shared, plugin_id, &params),
        "workspace/read-text" => workspace_read_text(shared, &params).await,
        "instructions/get-overview" => instructions_get_overview(shared, &params),
        "instructions/save-global-file" => instructions_save_global_file(shared, &params),
        "instructions/delete-global-file" => instructions_delete_global_file(shared, &params),
        other => Err(format!("unknown host method `{other}`")),
    }
}

fn host_state(shared: &PluginHostShared) -> Result<Arc<AppRuntimeState>, String> {
    shared
        .host_state
        .get()
        .and_then(|weak| weak.upgrade())
        .ok_or_else(|| "host runtime is unavailable".to_string())
}

fn session_arc(
    state: &AppRuntimeState,
    session_id: &str,
) -> Result<Arc<tokio::sync::Mutex<SessionManager>>, String> {
    state
        .sessions
        .get(session_id)
        .map(|entry| Arc::clone(entry.value()))
        .ok_or_else(|| format!("Session not loaded: {session_id}"))
}

fn required_str<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("missing string parameter `{key}`"))
}

fn effective_settings(cwd: &Path) -> PiSettings {
    let paths = PiPaths::resolve();
    let global = load_settings(&paths.global_settings_path()).unwrap_or_default();
    let project = load_project_settings(&paths, cwd).ok().flatten();
    merge_settings(&global, project.as_ref())
}

fn timestamp_ms(timestamp: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(timestamp)
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(0)
}

async fn session_info(shared: &PluginHostShared, params: &Value) -> Result<Value, String> {
    let state = host_state(shared)?;
    let session_id = required_str(params, "sessionId")?;
    let session_arc = session_arc(&state, session_id)?;
    let mgr = session_arc.lock().await;
    let settings = effective_settings(Path::new(&mgr.header.cwd));
    let mut active_provider = settings.default_provider.clone().unwrap_or_default();
    let mut active_model_id = settings.default_model.clone().unwrap_or_default();
    let mut thinking_level = settings.default_thinking_level.unwrap_or_default();
    let mut plan_mode = false;
    for entry in mgr.active_path_entries() {
        match &entry.payload {
            SessionPayload::ModelChange {
                provider,
                model_id,
                thinking_level: level,
            } => {
                active_provider = provider.clone();
                active_model_id = model_id.clone();
                if let Some(level) = level {
                    thinking_level = *level;
                }
            }
            SessionPayload::ThinkingLevelChange {
                thinking_level: level,
            } => thinking_level = *level,
            SessionPayload::PlanModeChange { plan_mode: value } => plan_mode = *value,
            _ => {}
        }
    }
    Ok(json!({
        "sessionId": mgr.header.id,
        "cwd": mgr.header.cwd,
        "createdAt": mgr.header.timestamp,
        "createdAtMs": timestamp_ms(&mgr.header.timestamp),
        "name": mgr.session_name(),
        "activeProvider": active_provider,
        "activeModelId": active_model_id,
        "thinkingLevel": thinking_level,
        "planMode": plan_mode,
        "isRunning": state.is_running(session_id),
    }))
}

async fn session_messages(shared: &PluginHostShared, params: &Value) -> Result<Value, String> {
    let state = host_state(shared)?;
    let session_id = required_str(params, "sessionId")?;
    let session_arc = session_arc(&state, session_id)?;
    let mgr = session_arc.lock().await;
    let settings = effective_settings(Path::new(&mgr.header.cwd));
    let built = mgr.build_llm_context(&settings);
    let messages = serde_json::to_value(&built.llm_messages)
        .map_err(|error| format!("failed to serialize session messages: {error}"))?;
    let messages_bytes = serde_json::to_string(&messages)
        .map(|text| text.len())
        .unwrap_or(0);
    if messages_bytes > MAX_MESSAGES_JSON_BYTES {
        return Err(format!(
            "session messages exceed {MAX_MESSAGES_JSON_BYTES} bytes"
        ));
    }
    Ok(json!({
        "sessionId": mgr.header.id,
        "cwd": mgr.header.cwd,
        "createdAtMs": timestamp_ms(&mgr.header.timestamp),
        "messages": messages,
        "activeProvider": built.active_provider,
        "activeModelId": built.active_model_id,
        "thinkingLevel": built.thinking_level,
        "planMode": built.plan_mode,
        "estimatedTokens": built.estimated_tokens,
    }))
}

async fn session_entries(shared: &PluginHostShared, params: &Value) -> Result<Value, String> {
    let state = host_state(shared)?;
    let session_id = required_str(params, "sessionId")?;
    let session_arc = session_arc(&state, session_id)?;
    let mgr = session_arc.lock().await;
    let mut entries = Vec::new();
    for entry in mgr.active_path_entries() {
        entries.push(json!({
            "entryId": entry.id,
            "timestamp": entry.timestamp,
            "timestampMs": timestamp_ms(&entry.timestamp),
            "payload": serde_json::to_value(&entry.payload)
                .map_err(|error| format!("failed to serialize session entry: {error}"))?,
        }));
    }
    Ok(json!({ "entries": entries }))
}

async fn session_plugin_log(
    shared: &PluginHostShared,
    plugin_id: &str,
    params: &Value,
) -> Result<Value, String> {
    let state = host_state(shared)?;
    let session_id = required_str(params, "sessionId")?;
    let key_filter = params
        .get("key")
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty());
    let session_arc = session_arc(&state, session_id)?;
    let mgr = session_arc.lock().await;
    let mut entries = Vec::new();
    for entry in mgr.active_path_entries() {
        if let SessionPayload::PluginData {
            plugin_id: entry_plugin,
            key,
            data,
        } = &entry.payload
        {
            if entry_plugin == plugin_id && key_filter.is_none_or(|want| want == key) {
                entries.push(json!({
                    "entryId": entry.id,
                    "timestamp": entry.timestamp,
                    "timestampMs": timestamp_ms(&entry.timestamp),
                    "key": key,
                    "data": data,
                }));
            }
        }
    }
    Ok(json!({ "entries": entries }))
}

async fn session_plugin_append(
    shared: &PluginHostShared,
    plugin_id: &str,
    params: &Value,
) -> Result<Value, String> {
    let state = host_state(shared)?;
    let session_id = required_str(params, "sessionId")?;
    let raw_entries = params
        .get("entries")
        .and_then(Value::as_array)
        .ok_or_else(|| "`entries` must be an array".to_string())?;
    if raw_entries.is_empty() || raw_entries.len() > MAX_PLUGIN_APPEND_ENTRIES {
        return Err(format!(
            "`entries` must contain 1..={MAX_PLUGIN_APPEND_ENTRIES} items"
        ));
    }
    if state.is_branch_switching(session_id) {
        return Err("a branch switch is in progress for this session".to_string());
    }
    let session_arc = session_arc(&state, session_id)?;
    let mut payloads = Vec::with_capacity(raw_entries.len());
    let mut echo = Vec::with_capacity(raw_entries.len());
    let mut total_bytes = 0usize;
    for entry in raw_entries {
        let object = entry
            .as_object()
            .ok_or_else(|| "each plugin data entry must be an object".to_string())?;
        let key = object
            .get("key")
            .and_then(Value::as_str)
            .ok_or_else(|| "plugin data entry is missing `key`".to_string())?;
        if key.is_empty() || key.chars().count() > 128 || key.chars().any(char::is_control) {
            return Err("plugin data key must be 1–128 characters without controls".to_string());
        }
        let data = object.get("data").cloned().unwrap_or(Value::Null);
        let bytes = serde_json::to_string(&data)
            .map(|text| text.len())
            .map_err(|error| format!("plugin data is not serializable: {error}"))?;
        if bytes > MAX_PLUGIN_DATA_BYTES {
            return Err(format!(
                "plugin data entry `{key}` exceeds {MAX_PLUGIN_DATA_BYTES} bytes"
            ));
        }
        total_bytes += bytes;
        if total_bytes > MAX_PLUGIN_APPEND_TOTAL_BYTES {
            return Err(format!(
                "plugin data append exceeds {MAX_PLUGIN_APPEND_TOTAL_BYTES} bytes"
            ));
        }
        echo.push((key.to_string(), data.clone()));
        payloads.push(SessionPayload::PluginData {
            plugin_id: plugin_id.to_string(),
            key: key.to_string(),
            data,
        });
    }
    let mut mgr = session_arc.lock().await;
    let lines = mgr
        .append_payloads_batch(payloads)
        .map_err(|error| error.to_string())?;
    let entries: Vec<Value> = lines
        .into_iter()
        .zip(echo)
        .map(|(line, (key, data))| {
            json!({
                "entryId": line.id,
                "timestamp": line.timestamp,
                "timestampMs": timestamp_ms(&line.timestamp),
                "key": key,
                "data": data,
            })
        })
        .collect();
    Ok(json!({ "entries": entries }))
}

async fn session_enqueue(shared: &PluginHostShared, params: &Value) -> Result<Value, String> {
    let state = host_state(shared)?;
    let session_id = required_str(params, "sessionId")?;
    let text = required_str(params, "text")?;
    if text.len() > 64 * 1024 {
        return Err("queued text exceeds 65536 bytes".to_string());
    }
    let mode = params
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("steer");
    if !matches!(mode, "steer" | "followUp") {
        return Err("mode must be `steer` or `followUp`".to_string());
    }
    let session_arc = session_arc(&state, session_id)?;
    let mut mgr = session_arc.lock().await;
    let Some(active) = state.active_runs.get(session_id) else {
        return Ok(json!({ "accepted": false }));
    };
    active
        .enqueue_input(
            &mut mgr,
            QueuedInput::new(text.to_string(), Vec::new(), mode),
        )
        .map_err(|error| error.to_string())?;
    Ok(json!({ "accepted": true }))
}

async fn sessions_loaded(shared: &PluginHostShared) -> Result<Value, String> {
    let state = host_state(shared)?;
    let sessions: Vec<Value> = state
        .sessions
        .iter()
        .map(|entry| {
            json!({
                "sessionId": entry.key(),
                "isRunning": state.is_running(entry.key()),
            })
        })
        .collect();
    Ok(json!({ "sessions": sessions }))
}

async fn llm_complete(
    shared: &PluginHostShared,
    plugin_id: &str,
    params: &Value,
) -> Result<Value, String> {
    let state = host_state(shared)?;
    let session_id = required_str(params, "sessionId")?;
    let system_prompt = params
        .get("systemPrompt")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing string parameter `systemPrompt`".to_string())?;
    if system_prompt.len() > 256 * 1024 {
        return Err("systemPrompt exceeds 262144 bytes".to_string());
    }
    let messages_value = params
        .get("messages")
        .cloned()
        .ok_or_else(|| "missing `messages` parameter".to_string())?;
    let messages: Vec<AgentMessage> = serde_json::from_value(messages_value)
        .map_err(|error| format!("invalid `messages`: {error}"))?;
    if messages.is_empty() {
        return Err("`messages` must not be empty".to_string());
    }
    let max_tokens = params
        .get("maxTokens")
        .and_then(Value::as_u64)
        .map(|value| value.clamp(1, 65_536) as u32);
    let thinking_level = params
        .get("thinkingLevel")
        .and_then(|value| serde_json::from_value::<ThinkingLevel>(value.clone()).ok())
        .unwrap_or(ThinkingLevel::Off);
    let purpose: String = params
        .get("purpose")
        .and_then(Value::as_str)
        .unwrap_or("llm")
        .chars()
        .filter(|ch| !ch.is_control())
        .take(64)
        .collect();

    let session_arc = session_arc(&state, session_id)?;
    let (cwd, provider_id, model_id) = {
        let mgr = session_arc.lock().await;
        let contract_settings = effective_settings(Path::new(&mgr.header.cwd));
        let mut provider_id = contract_settings
            .default_provider
            .clone()
            .unwrap_or_default();
        let mut model_id = contract_settings.default_model.clone().unwrap_or_default();
        for entry in mgr.active_path_entries() {
            if let SessionPayload::ModelChange {
                provider,
                model_id: entry_model,
                ..
            } = &entry.payload
            {
                provider_id = provider.clone();
                model_id = entry_model.clone();
            }
        }
        (PathBuf::from(&mgr.header.cwd), provider_id, model_id)
    };

    let paths = PiPaths::resolve();
    let models_cfg = load_models_config(&paths.models_path()).map_err(|error| error.to_string())?;
    let providers = build_resolved_providers(&models_cfg);
    let model = resolve_session_model(&providers, &provider_id, &model_id).ok_or_else(|| {
        format!("Selected model is unavailable: {provider_id}/{model_id}. Choose another model.")
    })?;
    let auth = AuthStore::load(&paths.auth_path()).map_err(|error| error.to_string())?;
    let api_key = auth
        .resolve_api_key(&model.provider, &models_cfg)
        .map(|(key, _)| key);
    let provider = state.providers.get(model.api);

    let (tx, mut rx) = mpsc::unbounded_channel();
    let request = LlmRequest {
        model: model.clone(),
        api_key,
        system_prompt: system_prompt.to_string(),
        messages,
        tools: Vec::new(),
        thinking_level,
        thinking_budgets: ThinkingBudgets::default(),
        desktop_task: false,
        max_tokens_override: max_tokens,
        extra_headers: HashMap::new(),
        session_id: Some(session_id.to_string()),
    };
    let cancel = CancellationToken::new();
    let stream_cancel = cancel.clone();
    let provider_task = Arc::clone(&provider);
    let stream_task =
        tokio::spawn(async move { provider_task.stream(request, tx, stream_cancel).await });

    let mut output = String::new();
    let mut usage = None;
    let collect = async {
        while let Some(event) = rx.recv().await {
            match event {
                LlmStreamEvent::TextDelta { delta, .. } => output.push_str(&delta),
                LlmStreamEvent::Usage(current) => usage = Some(current),
                LlmStreamEvent::Error { message, .. }
                | LlmStreamEvent::HttpError { message, .. } => {
                    return Err(message);
                }
                LlmStreamEvent::Done { .. } => break,
                _ => {}
            }
        }
        Ok::<(), String>(())
    };
    let outcome = tokio::time::timeout(Duration::from_secs(90), collect).await;
    cancel.cancel();
    let _ = stream_task.await;
    match outcome {
        Ok(Ok(())) => {}
        Ok(Err(error)) => return Err(error),
        Err(_) => return Err("plugin LLM call timed out after 90 seconds".to_string()),
    }

    if let Some(current_usage) = usage.clone() {
        let total = current_usage.input
            + current_usage.output
            + current_usage.cache_read
            + current_usage.cache_write
            + current_usage.total_tokens;
        if total > 0 {
            let mut mgr = session_arc.lock().await;
            let _ = mgr.append_payload(SessionPayload::AuxiliaryUsage(AuxiliaryUsage {
                kind: format!("plugin:{plugin_id}:{purpose}"),
                provider: model.provider.clone(),
                model: model.id.clone(),
                usage: current_usage.clone(),
                request_count: 1,
            }));
        }
    }

    let _ = cwd;
    Ok(json!({
        "text": output,
        "usage": usage,
        "provider": model.provider,
        "modelId": model.id,
    }))
}

fn ui_publish(shared: &PluginHostShared, plugin_id: &str, params: &Value) -> Result<Value, String> {
    let panel_id = required_str(params, "panelId")?;
    if panel_id.chars().count() > 64 || panel_id.chars().any(char::is_control) {
        return Err("panelId must be 1–64 characters without controls".to_string());
    }
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let payload = params.get("payload").cloned().unwrap_or(Value::Null);
    let bytes = serde_json::to_string(&payload)
        .map(|text| text.len())
        .map_err(|error| format!("UI payload is not serializable: {error}"))?;
    if bytes > MAX_UI_PAYLOAD_BYTES {
        return Err(format!("UI payload exceeds {MAX_UI_PAYLOAD_BYTES} bytes"));
    }
    let key = ui_state_key(plugin_id, panel_id, session_id);
    shared
        .ui_states
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .insert(key, payload.clone());
    if let Some(app_handle) = shared.app_handle.get() {
        let _ = app_handle.emit(
            "plugin://ui-state",
            json!({
                "pluginId": plugin_id,
                "panelId": panel_id,
                "sessionId": session_id,
                "payload": payload,
            }),
        );
    }
    Ok(json!({ "ok": true }))
}

fn plugin_data_path(shared: &PluginHostShared, plugin_id: &str) -> Result<PathBuf, String> {
    let dir = shared.root.join(".data");
    match std::fs::symlink_metadata(&dir) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err("plugin data directory is not a plain directory".to_string());
            }
        }
        Err(_) => {
            std::fs::create_dir_all(&dir)
                .map_err(|error| format!("failed to create plugin data directory: {error}"))?;
        }
    }
    Ok(dir.join(format!("{plugin_id}.json")))
}

fn plugin_settings_get(shared: &PluginHostShared, plugin_id: &str) -> Result<Value, String> {
    let path = plugin_data_path(shared, plugin_id)?;
    let raw = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(json!({ "settings": {} }))
        }
        Err(error) => return Err(format!("failed to read plugin settings: {error}")),
    };
    if raw.len() > MAX_SETTINGS_BYTES {
        return Err("plugin settings exceed 1 MiB".to_string());
    }
    let text = std::str::from_utf8(&raw)
        .map_err(|error| format!("plugin settings are not UTF-8: {error}"))?
        .strip_prefix('\u{feff}')
        .unwrap_or_else(|| std::str::from_utf8(&raw).unwrap_or(""));
    let settings: Value = if text.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(text)
            .map_err(|error| format!("plugin settings are not valid JSON: {error}"))?
    };
    Ok(json!({ "settings": settings }))
}

fn plugin_settings_set(
    shared: &PluginHostShared,
    plugin_id: &str,
    params: &Value,
) -> Result<Value, String> {
    let settings = params
        .get("settings")
        .cloned()
        .ok_or_else(|| "missing `settings` parameter".to_string())?;
    if !settings.is_object() {
        return Err("plugin settings must be a JSON object".to_string());
    }
    let bytes = serde_json::to_vec_pretty(&settings)
        .map_err(|error| format!("failed to serialize plugin settings: {error}"))?;
    if bytes.len() > MAX_SETTINGS_BYTES {
        return Err("plugin settings exceed 1 MiB".to_string());
    }
    let path = plugin_data_path(shared, plugin_id)?;
    crate::config::write_file_atomic(&path, &bytes).map_err(|error| error.to_string())?;
    Ok(json!({ "settings": settings }))
}

fn plugin_paths(shared: &PluginHostShared) -> PiPaths {
    shared
        .root
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .map(|dir| PiPaths::resolve_with_dir(Some(dir)))
        .unwrap_or_else(PiPaths::resolve)
}

fn instructions_get_overview(shared: &PluginHostShared, params: &Value) -> Result<Value, String> {
    let paths = plugin_paths(shared);
    let settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
    let cwd = params
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let max_bytes = match params.get("maxBytes") {
        Some(value) => value
            .as_u64()
            .ok_or_else(|| "`maxBytes` must be a non-negative integer".to_string())?
            .min(1_048_576) as usize,
        None => settings.effective_project_doc_max_bytes(),
    };
    let fallback_filenames = match params.get("fallbackFilenames") {
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .map(str::to_string)
                    .ok_or_else(|| "`fallbackFilenames` must contain strings".to_string())
            })
            .collect::<Result<Vec<_>, _>>()?,
        Some(_) => return Err("`fallbackFilenames` must be an array of strings".to_string()),
        None => settings.effective_project_doc_fallback_filenames(),
    };
    let fallback_filenames =
        crate::resources::agents_md::normalize_fallback_filenames(&fallback_filenames);
    let codex_global_enabled = match params.get("codexGlobalEnabled") {
        Some(value) => value
            .as_bool()
            .ok_or_else(|| "`codexGlobalEnabled` must be a boolean".to_string())?,
        None => settings.effective_enable_codex_global_guidance(),
    };
    let overview = crate::resources::agents_md::collect_instructions_overview_with_paths(
        &paths,
        cwd.as_deref(),
        max_bytes,
        fallback_filenames,
        codex_global_enabled,
    )
    .map_err(|error| error.to_string())?;
    serde_json::to_value(overview).map_err(|error| error.to_string())
}

fn instructions_save_global_file(
    shared: &PluginHostShared,
    params: &Value,
) -> Result<Value, String> {
    let target = required_str(params, "target")?;
    let kind = required_str(params, "kind")?;
    let content = params
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing string parameter `content`".to_string())?;
    let path = crate::resources::agents_md::save_global_instruction_file(
        &plugin_paths(shared),
        target,
        kind,
        content,
    )
    .map_err(|error| error.to_string())?;
    Ok(json!({ "path": path }))
}

fn instructions_delete_global_file(
    shared: &PluginHostShared,
    params: &Value,
) -> Result<Value, String> {
    let target = required_str(params, "target")?;
    let kind = required_str(params, "kind")?;
    crate::resources::agents_md::delete_global_instruction_file(
        &plugin_paths(shared),
        target,
        kind,
    )
    .map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true }))
}

async fn workspace_read_text(shared: &PluginHostShared, params: &Value) -> Result<Value, String> {
    let state = host_state(shared)?;
    let session_id = required_str(params, "sessionId")?;
    let path = required_str(params, "path")?;
    let max_bytes = params
        .get("maxBytes")
        .and_then(Value::as_u64)
        .unwrap_or(2 * 1024 * 1024)
        .clamp(1, 4 * 1024 * 1024) as usize;
    let session_arc = session_arc(&state, session_id)?;
    let cwd = {
        let mgr = session_arc.lock().await;
        mgr.header
            .ensure_workspace_available()
            .map_err(|error| error.to_string())?;
        PathBuf::from(&mgr.header.cwd)
    };
    let resolved = crate::tools::resolve_workspace_read_path(
        &crate::tools::ToolContext {
            cwd,
            ..Default::default()
        },
        path,
    )
    .map_err(|error| error.to_string())?;
    let resolved_for_read = resolved.clone();
    let text = tokio::task::spawn_blocking(move || -> Result<String, String> {
        use std::io::Read;
        let file = std::fs::File::open(&resolved_for_read).map_err(|error| {
            format!("failed to open `{}`: {error}", resolved_for_read.display())
        })?;
        let metadata = file.metadata().map_err(|error| {
            format!(
                "failed to inspect `{}`: {error}",
                resolved_for_read.display()
            )
        })?;
        if !metadata.is_file() {
            return Err(format!(
                "path is not a regular file: `{}`",
                resolved_for_read.display()
            ));
        }
        if metadata.len() > max_bytes as u64 {
            return Err(format!("file exceeds {max_bytes} bytes"));
        }
        let mut buf = Vec::new();
        file.take((max_bytes as u64).saturating_add(1))
            .read_to_end(&mut buf)
            .map_err(|error| {
                format!("failed to read `{}`: {error}", resolved_for_read.display())
            })?;
        if buf.len() > max_bytes {
            return Err(format!("file exceeds {max_bytes} bytes"));
        }
        String::from_utf8(buf).map_err(|error| {
            format!(
                "file `{}` is not valid UTF-8: {error}",
                resolved_for_read.display()
            )
        })
    })
    .await
    .map_err(|error| format!("workspace read worker failed: {error}"))??;
    Ok(json!({
        "path": resolved.to_string_lossy(),
        "text": text,
    }))
}
