use std::path::PathBuf;
use std::sync::Arc;

use tauri::ipc::Channel;
use tauri::State;
use tokio_util::sync::CancellationToken;

use crate::agent::runner::AgentStreamEvent;
use crate::agent::state::{AppRuntimeState, BranchSwitchGuard};
use crate::config::auth::AuthStore;
use crate::config::models::{build_resolved_providers, find_resolved_model, load_models_config};
use crate::config::paths::PiPaths;
use crate::config::settings::{load_settings, merge_settings, PiSettings, ThinkingLevel};
use crate::error::{AppError, AppResult};
use crate::llm::registry::ProviderRegistry;
use crate::session::compaction::{
    commit_compaction_summary, execute_compaction_job, prepare_compaction_job, run_branch_summary,
};
use crate::session::manager::{SessionLoadedState, SessionManager};
use crate::session::path::{list_sessions, SessionSummary};
use crate::session::schema::{SessionPayload, SessionTreeNode};

fn load_effective_settings_for_cwd(cwd: &std::path::Path) -> AppResult<PiSettings> {
    let paths = PiPaths::resolve();
    let global = load_settings(&paths.global_settings_path())?;
    let proj_path = paths.project_settings_path(cwd);
    let proj = if proj_path.exists() {
        Some(load_settings(&proj_path)?)
    } else {
        None
    };
    Ok(merge_settings(&global, proj.as_ref()))
}

fn resolve_context_window(provider: &str, model_id: &str) -> u32 {
    let paths = PiPaths::resolve();
    let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
    let providers = build_resolved_providers(&models_cfg);
    find_resolved_model(&providers, provider, model_id)
        .map(|m| m.context_window)
        .unwrap_or(128_000)
}

pub(crate) fn build_normalized_loaded_state(
    mgr: &mut SessionManager,
    settings: &PiSettings,
) -> SessionLoadedState {
    let paths = PiPaths::resolve();
    let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
    let providers = build_resolved_providers(&models_cfg);
    let built = mgr.build_context(settings);

    let active_valid = !built.active_provider.is_empty()
        && providers.iter().any(|p| {
            p.id == built.active_provider && p.models.iter().any(|m| m.id == built.active_model_id)
        });

    let fallback_model = providers.iter().find_map(|p| {
        p.models
            .first()
            .map(|m| (p.id.clone(), m.id.clone(), m.context_window))
    });

    let cw = if active_valid {
        find_resolved_model(&providers, &built.active_provider, &built.active_model_id)
            .map(|m| m.context_window)
            .unwrap_or(128_000)
    } else {
        fallback_model
            .as_ref()
            .map(|(_, _, cw)| *cw)
            .unwrap_or(128_000)
    };

    let mut loaded = mgr.to_loaded_state(settings, cw);
    if !active_valid {
        if let Some((p, m, _)) = fallback_model {
            // Keep the runtime model and the loaded UI state in sync. Without this,
            // a session saved under a removed provider would display the fallback
            // model while the next run still used the stale model ID.
            let _ = mgr.append_payload(SessionPayload::ModelChange {
                provider: p.clone(),
                model_id: m.clone(),
            });
            loaded.active_provider = p;
            loaded.active_model_id = m;
        } else {
            loaded.active_provider.clear();
            loaded.active_model_id.clear();
        }
    }
    loaded
}

#[tauri::command]
pub async fn session_list(
    cwd: Option<String>,
    limit: Option<usize>,
) -> AppResult<Vec<SessionSummary>> {
    let cwd_pb = cwd.filter(|s| !s.trim().is_empty()).map(PathBuf::from);
    list_sessions(cwd_pb.as_deref(), limit.unwrap_or(100))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn session_create(
    state: State<'_, Arc<AppRuntimeState>>,
    cwd: String,
    provider: Option<String>,
    model_id: Option<String>,
    plan_mode: Option<bool>,
    goal_objective: Option<String>,
    max_goal_rounds: Option<u32>,
    thinking_level: Option<ThinkingLevel>,
) -> AppResult<SessionLoadedState> {
    let cwd_path = PathBuf::from(&cwd);
    if !cwd_path.is_dir() {
        return Err(AppError::InvalidArg(format!(
            "Working directory does not exist: {cwd}"
        )));
    }
    let settings = load_effective_settings_for_cwd(&cwd_path)?;
    let paths = PiPaths::resolve();
    let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
    let providers = build_resolved_providers(&models_cfg);
    let first_configured = providers
        .iter()
        .find_map(|p| p.models.first().map(|m| (p.id.clone(), m.id.clone())));
    let settings_default = settings
        .default_provider
        .as_deref()
        .zip(settings.default_model.as_deref())
        .filter(|(p, m)| find_resolved_model(&providers, p, m).is_some())
        .map(|(p, m)| (p.to_string(), m.to_string()));
    let fallback = settings_default.or(first_configured).unwrap_or_default();

    let (def_provider, def_model) = match (provider, model_id) {
        (Some(p), Some(m)) => (p, m),
        _ => fallback,
    };
    let resolved_opt = find_resolved_model(&providers, &def_provider, &def_model);
    let def_thinking = if resolved_opt.as_ref().is_some_and(|m| !m.reasoning) {
        ThinkingLevel::Off
    } else {
        thinking_level
            .or(settings.default_thinking_level)
            .unwrap_or_default()
    };

    let mut mgr = SessionManager::create(&cwd_path, &def_provider, &def_model, def_thinking, None)?;
    if plan_mode == Some(true) {
        mgr.append_payload(SessionPayload::PlanModeChange { plan_mode: true })?;
    }
    if let Some(obj) = goal_objective
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let cap = max_goal_rounds
            .or(settings.default_max_goal_rounds)
            .unwrap_or(crate::session::goal::DEFAULT_MAX_GOAL_ROUNDS);
        let goal = crate::session::goal::GoalState::new(obj.to_string(), cap);
        mgr.append_payload(SessionPayload::GoalUpdate { goal: Some(goal) })?;
    }
    let cw = resolve_context_window(&def_provider, &def_model);
    let loaded = mgr.to_loaded_state(&settings, cw);
    let sid = loaded.session_id.clone();
    state
        .sessions
        .insert(sid, Arc::new(tokio::sync::Mutex::new(mgr)));
    Ok(loaded)
}

#[tauri::command]
pub async fn session_load(
    state: State<'_, Arc<AppRuntimeState>>,
    session_path: String,
) -> AppResult<SessionLoadedState> {
    let path = PathBuf::from(&session_path);
    if !path.is_file() || path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
        return Err(AppError::InvalidArg(format!(
            "Invalid session file path: {}",
            path.display()
        )));
    }
    let paths = PiPaths::resolve();
    let canon_sessions = std::fs::canonicalize(paths.sessions_dir())
        .map_err(|_| AppError::NotFound("Sessions directory not found".to_string()))?;
    let canon_path = std::fs::canonicalize(&path)
        .map_err(|_| AppError::NotFound(format!("Session file not found: {}", path.display())))?;
    if !canon_path.starts_with(&canon_sessions) {
        return Err(AppError::InvalidArg(
            "Access denied: session path is outside sessions directory".to_string(),
        ));
    }

    // The runtime manager already holds the canonical state after a run; reuse it instead
    // of reparsing the whole JSONL on every runFinished event.
    let loaded_sessions: Vec<_> = state
        .sessions
        .iter()
        .map(|entry| Arc::clone(entry.value()))
        .collect();
    for existing_arc in loaded_sessions {
        let mut existing = existing_arc.lock().await;
        if existing.persist && !existing.file_path.as_os_str().is_empty() {
            if let Ok(existing_path) = std::fs::canonicalize(&existing.file_path) {
                if existing_path == canon_path {
                    let cwd_path = PathBuf::from(&existing.header.cwd);
                    let settings = load_effective_settings_for_cwd(&cwd_path)?;
                    return Ok(build_normalized_loaded_state(&mut existing, &settings));
                }
            }
        }
    }

    let mut mgr = SessionManager::open(&canon_path)?;
    let cwd_path = PathBuf::from(&mgr.header.cwd);
    let settings = load_effective_settings_for_cwd(&cwd_path)?;
    let sid = mgr.header.id.clone();

    // Never replace a session Arc that currently has an active background run
    if state.is_running(&sid) {
        if let Some(existing_arc) = state.sessions.get(&sid).map(|r| Arc::clone(r.value())) {
            let mut existing_mgr = existing_arc.lock().await;
            return Ok(build_normalized_loaded_state(&mut existing_mgr, &settings));
        }
    }

    let loaded = build_normalized_loaded_state(&mut mgr, &settings);
    state
        .sessions
        .insert(sid, Arc::new(tokio::sync::Mutex::new(mgr)));
    Ok(loaded)
}

#[tauri::command]
pub async fn session_get_tree(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
) -> AppResult<Vec<SessionTreeNode>> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;
    let mgr = session_arc.lock().await;
    Ok(mgr.get_tree_nodes())
}

#[tauri::command]
pub async fn session_switch_branch(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    target_entry_id: String,
    summarize_abandoned: Option<bool>,
) -> AppResult<SessionLoadedState> {
    if state.is_running(&session_id) {
        return Err(AppError::Session(
            "Cannot switch branch while agent is running".to_string(),
        ));
    }
    if !state.try_begin_branch_switch(&session_id) {
        return Err(AppError::Session(
            "A branch switch is already in progress".to_string(),
        ));
    }
    let _branch_guard = BranchSwitchGuard::new(state.inner().as_ref(), session_id.clone());
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;

    // Snapshot abandoned branch under brief lock, then drop lock before awaiting LLM summary
    let (prev_leaf, settings, summary_job) = {
        let mgr = session_arc.lock().await;
        if !mgr.index_by_id.contains_key(&target_entry_id) {
            return Err(AppError::NotFound(format!(
                "Target entry not found: {target_entry_id}"
            )));
        }
        let prev_leaf = mgr.active_leaf_id.clone();
        let cwd_path = PathBuf::from(&mgr.header.cwd);
        let settings = load_effective_settings_for_cwd(&cwd_path)?;
        let mut job = None;

        if summarize_abandoned.unwrap_or(false) {
            if let Some(ref old_leaf) = prev_leaf {
                let old_path: Vec<_> = mgr
                    .path_to_entry(Some(old_leaf))
                    .into_iter()
                    .cloned()
                    .collect();
                let target_ids: std::collections::HashSet<String> = mgr
                    .path_to_entry(Some(&target_entry_id))
                    .into_iter()
                    .map(|e| e.id.clone())
                    .collect();
                let abandoned: Vec<_> = old_path
                    .into_iter()
                    .filter(|e| !target_ids.contains(&e.id))
                    .collect();
                if !abandoned.is_empty() {
                    let built = mgr.build_context(&settings);
                    let paths = PiPaths::resolve();
                    let models_cfg = load_models_config(&paths.models_path())?;
                    let providers = build_resolved_providers(&models_cfg);
                    if let Some(model) = find_resolved_model(
                        &providers,
                        &built.active_provider,
                        &built.active_model_id,
                    ) {
                        let auth = AuthStore::load(&paths.auth_path())?;
                        let api_key = auth
                            .resolve_api_key(&model.provider, &models_cfg)
                            .map(|(k, _)| k);
                        job = Some((abandoned, model, api_key));
                    }
                }
            }
        }
        (prev_leaf, settings, job)
    };

    let mut branch_warnings: Vec<String> = Vec::new();
    let summary_res = if let Some((abandoned, model, api_key)) = summary_job {
        let reg = ProviderRegistry::new();
        let prov = reg.get(model.api);
        match run_branch_summary(
            &abandoned,
            prov.as_ref(),
            &model,
            api_key,
            CancellationToken::new(),
        )
        .await
        {
            Ok(res) => Some(res),
            Err(e) => {
                // The user asked for this summary; surface the failure instead of
                // silently switching without one.
                tracing::warn!(session = %session_id, "Branch summary failed: {e}");
                branch_warnings.push(format!("Branch summary failed: {e}"));
                None
            }
        }
    } else {
        None
    };

    if state.is_running(&session_id) {
        return Err(AppError::Session(
            "Cannot switch branch while agent is running".to_string(),
        ));
    }

    let mut mgr = session_arc.lock().await;
    if !mgr.index_by_id.contains_key(&target_entry_id) {
        return Err(AppError::NotFound(format!(
            "Target entry not found: {target_entry_id}"
        )));
    }
    if let (Some(old_leaf), Some((summary, details))) = (prev_leaf, summary_res) {
        mgr.append_payload_under(
            Some(target_entry_id),
            SessionPayload::BranchSummary {
                from_id: old_leaf,
                summary,
                details: Some(details),
            },
        )?;
    } else {
        // Persist the chosen leaf even without an LLM branch summary. A SessionInfo marker
        // keeps the active path recoverable after restart without inventing a summary.
        let name = mgr.session_name();
        mgr.append_payload_under(Some(target_entry_id), SessionPayload::SessionInfo { name })?;
    }
    let mut loaded = build_normalized_loaded_state(&mut mgr, &settings);
    loaded.load_warnings.extend(branch_warnings);
    Ok(loaded)
}

#[tauri::command]
pub async fn session_fork(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    entry_id: String,
) -> AppResult<SessionLoadedState> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;
    let mut forked = {
        let mgr = session_arc.lock().await;
        mgr.fork_from(&entry_id)?
    };
    let cwd_path = PathBuf::from(&forked.header.cwd);
    let settings = load_effective_settings_for_cwd(&cwd_path)?;
    let loaded = build_normalized_loaded_state(&mut forked, &settings);
    let new_id = loaded.session_id.clone();
    state
        .sessions
        .insert(new_id, Arc::new(tokio::sync::Mutex::new(forked)));
    Ok(loaded)
}

#[tauri::command]
pub async fn session_set_label(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    target_id: String,
    label: Option<String>,
) -> AppResult<()> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;
    let mut mgr = session_arc.lock().await;
    mgr.append_payload(SessionPayload::Label { target_id, label })?;
    Ok(())
}

#[tauri::command]
pub async fn session_rename(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    name: String,
) -> AppResult<()> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;
    let mut mgr = session_arc.lock().await;
    mgr.append_payload(SessionPayload::SessionInfo { name: Some(name) })?;
    Ok(())
}

#[tauri::command]
pub async fn session_rename_by_path(
    state: State<'_, Arc<AppRuntimeState>>,
    session_path: String,
    name: String,
) -> AppResult<()> {
    let path = PathBuf::from(&session_path);
    if !path.is_file() || path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
        return Err(AppError::InvalidArg(format!(
            "Invalid session file path: {}",
            path.display()
        )));
    }
    let paths = PiPaths::resolve();
    let canon_sessions = std::fs::canonicalize(paths.sessions_dir())
        .map_err(|_| AppError::NotFound("Sessions directory not found".to_string()))?;
    let canon_path = std::fs::canonicalize(&path)
        .map_err(|_| AppError::NotFound(format!("Session file not found: {}", path.display())))?;
    if !canon_path.starts_with(&canon_sessions) {
        return Err(AppError::InvalidArg(
            "Access denied: session path is outside sessions directory".to_string(),
        ));
    }

    let loaded_sessions: Vec<_> = state
        .sessions
        .iter()
        .map(|entry| Arc::clone(entry.value()))
        .collect();
    for existing_arc in loaded_sessions {
        let mut existing = existing_arc.lock().await;
        if existing.persist && !existing.file_path.as_os_str().is_empty() {
            if let Ok(existing_path) = std::fs::canonicalize(&existing.file_path) {
                if existing_path == canon_path {
                    existing.append_payload(SessionPayload::SessionInfo {
                        name: Some(name.clone()),
                    })?;
                    return Ok(());
                }
            }
        }
    }

    let mut mgr = SessionManager::open(&canon_path)?;
    mgr.append_payload(SessionPayload::SessionInfo { name: Some(name) })?;
    Ok(())
}

#[tauri::command]
pub async fn session_compact(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    custom_instructions: Option<String>,
    on_event: Channel<AgentStreamEvent>,
) -> AppResult<()> {
    if state.is_running(&session_id) {
        return Err(AppError::Session(
            "Cannot compact while agent is running".to_string(),
        ));
    }
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;

    let _ = on_event.send(AgentStreamEvent::CompactionStart {
        reason: "manual".to_string(),
    });

    let (job, model, api_key) = {
        let mgr = session_arc.lock().await;
        let cwd_path = PathBuf::from(&mgr.header.cwd);
        let settings = load_effective_settings_for_cwd(&cwd_path)?;
        let built = mgr.build_context(&settings);
        let paths = PiPaths::resolve();
        let models_cfg = load_models_config(&paths.models_path())?;
        let providers = build_resolved_providers(&models_cfg);
        let model = if !built.active_provider.is_empty() && !built.active_model_id.is_empty() {
            find_resolved_model(&providers, &built.active_provider, &built.active_model_id)
        } else {
            providers.iter().find_map(|p| p.models.first().cloned())
        }
        .ok_or_else(|| {
            AppError::Config(
                "No provider or model configured. Open Settings -> Models & Keys to add one."
                    .to_string(),
            )
        })?;
        let auth = AuthStore::load(&paths.auth_path())?;
        let api_key = auth
            .resolve_api_key(&model.provider, &models_cfg)
            .map(|(k, _)| k);
        let keep_recent = settings
            .compaction
            .as_ref()
            .and_then(|c| c.keep_recent_tokens)
            .unwrap_or(20_000);
        let job = prepare_compaction_job(&mgr, keep_recent)?;
        (job, model, api_key)
    };

    let reg = ProviderRegistry::new();
    let prov = reg.get(model.api);
    let computed = match execute_compaction_job(
        job,
        prov.as_ref(),
        &model,
        api_key,
        custom_instructions.as_deref(),
        CancellationToken::new(),
    )
    .await
    {
        Ok(c) => c,
        Err(e) => {
            let _ = on_event.send(AgentStreamEvent::CompactionEnd {
                entry_id: String::new(),
                summary: String::new(),
                tokens_before: 0,
                first_kept_entry_id: String::new(),
            });
            return Err(e);
        }
    };

    let out = {
        if state.is_running(&session_id) {
            let _ = on_event.send(AgentStreamEvent::CompactionEnd {
                entry_id: String::new(),
                summary: String::new(),
                tokens_before: 0,
                first_kept_entry_id: String::new(),
            });
            return Err(AppError::Session(
                "Cannot commit compaction while agent is running".to_string(),
            ));
        }
        let mut mgr = session_arc.lock().await;
        commit_compaction_summary(&mut mgr, computed)?
    };

    let _ = on_event.send(AgentStreamEvent::CompactionEnd {
        entry_id: out.entry_id,
        summary: out.summary,
        tokens_before: out.tokens_before,
        first_kept_entry_id: out.first_kept_entry_id,
    });
    Ok(())
}

#[tauri::command]
pub async fn session_export_html(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    out_path: String,
) -> AppResult<String> {
    let dest = PathBuf::from(&out_path);
    let ext = dest
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    if !matches!(ext.as_deref(), Some("html" | "htm")) {
        return Err(AppError::InvalidArg(
            "Export destination must end with .html or .htm".to_string(),
        ));
    }
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;
    let mgr = session_arc.lock().await;
    let cwd_path = PathBuf::from(&mgr.header.cwd);
    let settings = load_effective_settings_for_cwd(&cwd_path)?;
    let built = mgr.build_context(&settings);
    let cw = resolve_context_window(&built.active_provider, &built.active_model_id);
    crate::session::export::export_session_to_html_with_settings(&mgr, &dest, &settings, cw)?;
    Ok(out_path)
}

#[tauri::command]
pub async fn session_delete(
    state: State<'_, Arc<AppRuntimeState>>,
    session_path: String,
) -> AppResult<()> {
    let paths = PiPaths::resolve();
    let sessions_dir = paths.sessions_dir();
    let p = PathBuf::from(&session_path);
    if p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
        return Err(AppError::InvalidArg(
            "Only .jsonl session files can be deleted".to_string(),
        ));
    }
    if p.exists() {
        let canon_sessions = std::fs::canonicalize(&sessions_dir)
            .map_err(|_| AppError::NotFound("Sessions directory not found".to_string()))?;
        let canon_target = std::fs::canonicalize(&p)
            .map_err(|_| AppError::NotFound(format!("Session file not found: {}", p.display())))?;
        if !canon_target.starts_with(&canon_sessions) || !canon_target.is_file() {
            return Err(AppError::InvalidArg(
                "Access denied: session path is outside sessions directory".to_string(),
            ));
        }
    }

    let loaded_sessions: Vec<(String, Arc<tokio::sync::Mutex<SessionManager>>)> = state
        .sessions
        .iter()
        .map(|e| (e.key().clone(), Arc::clone(e.value())))
        .collect();
    // `file_path` holds the canonical (possibly verbatim `\\?\`) path written by
    // `session_load`; compare canonical forms like the other by-path commands do.
    let canon_p = p.exists().then(|| std::fs::canonicalize(&p)).transpose()?;
    let mut keys: Vec<String> = Vec::new();
    for (sid, session_arc) in loaded_sessions {
        let matches = {
            let guard = session_arc.lock().await;
            let canon_existing = std::fs::canonicalize(&guard.file_path).ok();
            match canon_p.as_ref() {
                Some(target) => canon_existing.as_ref() == Some(target),
                None => guard.file_path.to_string_lossy() == session_path,
            }
        };
        if matches {
            keys.push(sid);
        }
    }
    for sid in &keys {
        if state.active_runs.contains_key(sid) {
            return Err(AppError::Session(
                "Cannot delete a running session. Stop the run first.".to_string(),
            ));
        }
    }
    for sid in keys {
        state.sessions.remove(&sid);
    }
    if p.exists() {
        std::fs::remove_file(p)?;
    }
    Ok(())
}
