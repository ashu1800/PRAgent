use std::path::PathBuf;
use std::sync::Arc;

use tauri::ipc::Channel;
use tauri::State;
use tokio_util::sync::CancellationToken;

use crate::agent::runner::AgentStreamEvent;
use crate::agent::state::{AppRuntimeState, BranchSwitchGuard};
use crate::config::auth::AuthStore;
use crate::config::models::{
    build_resolved_providers, find_resolved_model, load_models_config, resolve_compaction_model,
    resolve_session_model,
};
use crate::config::paths::PiPaths;
use crate::config::settings::{
    load_project_settings, load_settings, merge_settings, PiSettings, ThinkingLevel,
};
use crate::error::{AppError, AppResult};
use crate::llm::registry::ProviderRegistry;
use crate::session::compaction::{
    commit_compaction_summary, execute_compaction_job, prepare_compaction_job,
    resolve_manual_compaction_keep_recent, run_branch_summary,
};
use crate::session::manager::{SessionLoadedState, SessionManager};
use crate::session::path::{list_sessions, SessionSummary};
use crate::session::schema::{SessionPayload, SessionTreeNode};

fn load_effective_settings_for_cwd(cwd: &std::path::Path) -> AppResult<PiSettings> {
    let paths = PiPaths::resolve();
    let global = load_settings(&paths.global_settings_path())?;
    let proj = load_project_settings(&paths, cwd)?;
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
    mgr: &SessionManager,
    settings: &PiSettings,
) -> SessionLoadedState {
    let paths = PiPaths::resolve();
    let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
    let providers = build_resolved_providers(&models_cfg);
    mgr.to_loaded_state_with_models(settings, &providers)
}

fn build_loaded_with_queue(
    state: &AppRuntimeState,
    mgr: &SessionManager,
    settings: &PiSettings,
) -> SessionLoadedState {
    let mut loaded = build_normalized_loaded_state(mgr, settings);
    let active = state.active_runs.get(&mgr.header.id);
    loaded.recovered_inputs =
        mgr.recovered_inputs(active.as_ref().map(|handle| handle.run_id.as_str()));
    loaded.has_unknown_tool_outcomes = active.is_none() && mgr.has_unrecorded_tool_results();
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
pub async fn session_search(
    query: String,
    filters: Option<crate::session::search::SessionSearchFilters>,
) -> AppResult<crate::session::search::SessionSearchResult> {
    static SEARCH_SLOT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let permit = SEARCH_SLOT
        .try_acquire()
        .map_err(|_| AppError::InvalidArg("A session search is already running".into()))?;
    let root = PiPaths::resolve().sessions_dir();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        crate::session::search::search_sessions(&root, &query, &filters.unwrap_or_default())
    })
    .await
    .map_err(|err| AppError::Internal(format!("Session search worker failed: {err}")))?
}

#[tauri::command]
pub async fn session_preview_file_rewind(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    turn_id: String,
) -> AppResult<crate::session::file_rewind::RewindPreview> {
    let session = state
        .sessions
        .get(&session_id)
        .map(|entry| Arc::clone(entry.value()))
        .ok_or_else(|| AppError::NotFound("Session is not loaded".into()))?;
    let guard = crate::session::file_rewind::lock_global_rewind().await;
    let manager = session.lock_owned().await;
    if state.is_running(&session_id) || state.is_branch_switching(&session_id) {
        return Err(AppError::Session(
            "Wait for the active run or branch switch to finish".into(),
        ));
    }
    let directory = PiPaths::resolve().file_rewind_dir();
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        crate::session::file_rewind::preview(&manager, &directory, &turn_id)
    })
    .await
    .map_err(|err| AppError::Internal(format!("File rewind preview worker failed: {err}")))?
}

#[tauri::command]
pub async fn session_apply_file_rewind(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    turn_id: String,
    token: String,
) -> AppResult<usize> {
    let session = state
        .sessions
        .get(&session_id)
        .map(|entry| Arc::clone(entry.value()))
        .ok_or_else(|| AppError::NotFound("Session is not loaded".into()))?;
    if !state.try_begin_branch_switch(&session_id) {
        return Err(AppError::Session(
            "Another operation is changing this session".into(),
        ));
    }
    let _operation = BranchSwitchGuard::new(&state, session_id.clone());
    let guard = crate::session::file_rewind::lock_global_rewind().await;
    let mut manager = session.lock_owned().await;
    if state.is_running(&session_id) {
        return Err(AppError::Session(
            "Wait for the active run to finish".into(),
        ));
    }
    let lease = manager.try_acquire_run_lease()?;
    manager.refresh_from_disk()?;
    manager.header.ensure_workspace_available()?;
    let cwd = std::path::Path::new(&manager.header.cwd);
    let settings = load_effective_settings_for_cwd(cwd)?;
    let in_plan_mode = manager
        .active_path_entries()
        .iter()
        .rev()
        .find_map(|entry| match entry.payload {
            SessionPayload::PlanModeChange { plan_mode } => Some(plan_mode),
            _ => None,
        })
        .unwrap_or(false);
    if in_plan_mode
        || crate::commands::agent_cmd::is_read_only_permission(settings.permission_mode.as_deref())
    {
        return Err(AppError::Session(
            "File undo is unavailable in Plan or Read-Only mode".into(),
        ));
    }
    let directory = PiPaths::resolve().file_rewind_dir();
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        let _lease = lease;
        crate::session::file_rewind::apply(&manager, &directory, &turn_id, &token)
    })
    .await
    .map_err(|err| AppError::Internal(format!("File rewind worker failed: {err}")))?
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
    worktree_revision: Option<String>,
) -> AppResult<SessionLoadedState> {
    let cwd_path = PathBuf::from(&cwd);
    if !cwd_path.is_dir() {
        return Err(AppError::InvalidArg(format!(
            "Working directory does not exist: {cwd}"
        )));
    }
    let settings = if worktree_revision.is_some() {
        load_settings(&PiPaths::resolve().global_settings_path())?
    } else {
        load_effective_settings_for_cwd(&cwd_path)?
    };
    let paths = PiPaths::resolve();
    let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
    let providers = build_resolved_providers(&models_cfg);
    let (def_provider, def_model, def_thinking, context_window) = {
        let (provider, model) = match (provider, model_id) {
            (Some(provider), Some(model)) => (provider, model),
            _ => settings
                .default_provider
                .as_deref()
                .zip(settings.default_model.as_deref())
                .filter(|(provider, model)| {
                    find_resolved_model(&providers, provider, model).is_some()
                })
                .map(|(provider, model)| (provider.to_string(), model.to_string()))
                .or_else(|| {
                    providers.iter().find_map(|provider| {
                        provider
                            .models
                            .first()
                            .map(|model| (provider.id.clone(), model.id.clone()))
                    })
                })
                .unwrap_or_default(),
        };
        let resolved = find_resolved_model(&providers, &provider, &model);
        let requested_thinking = thinking_level
            .or(settings.default_thinking_level)
            .unwrap_or_default();
        // The default tier ("medium") is not advertised by every reasoning model, so a brand
        // new session could start on a level the slider cannot show (it fell back to "off").
        let thinking = resolved
            .as_ref()
            .map(|resolved| resolved.clamp_thinking_level(requested_thinking))
            .unwrap_or(requested_thinking);
        let context_window = resolved.map_or(128_000, |model| model.context_window);
        (provider, model, thinking, context_window)
    };

    let mut mgr = if worktree_revision.is_some() {
        SessionManager::create_in_memory(&cwd_path, &def_provider, &def_model, def_thinking, None)?
    } else {
        SessionManager::create(&cwd_path, &def_provider, &def_model, def_thinking, None)?
    };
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
    if let Some(revision) = worktree_revision {
        mgr = tokio::task::spawn_blocking(move || {
            mgr.persist_worktree(&paths, &cwd_path, &cwd_path, &revision)?;
            Ok::<_, AppError>(mgr)
        })
        .await
        .map_err(|err| AppError::Internal(format!("Worktree creation worker failed: {err}")))??;
    }
    let loaded = mgr.to_loaded_state(&settings, context_window);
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
        let existing = existing_arc.lock().await;
        if existing.persist && !existing.file_path.as_os_str().is_empty() {
            if let Ok(existing_path) = std::fs::canonicalize(&existing.file_path) {
                if existing_path == canon_path {
                    let cwd_path = PathBuf::from(&existing.header.cwd);
                    let settings = load_effective_settings_for_cwd(&cwd_path)?;
                    return Ok(build_loaded_with_queue(&state, &existing, &settings));
                }
            }
        }
    }

    let mgr = SessionManager::open(&canon_path)?;
    let cwd_path = PathBuf::from(&mgr.header.cwd);
    let settings = load_effective_settings_for_cwd(&cwd_path)?;
    let sid = mgr.header.id.clone();

    let existing_arc = match state.sessions.entry(sid) {
        dashmap::mapref::entry::Entry::Occupied(entry) => Arc::clone(entry.get()),
        dashmap::mapref::entry::Entry::Vacant(entry) => {
            let mut loaded = build_normalized_loaded_state(&mgr, &settings);
            loaded.recovered_inputs = mgr.recovered_inputs(None);
            loaded.has_unknown_tool_outcomes = mgr.has_unrecorded_tool_results();
            entry.insert(Arc::new(tokio::sync::Mutex::new(mgr)));
            loaded.slim_for_display();
            return Ok(loaded);
        }
    };
    let mut existing = existing_arc.lock().await;
    if std::fs::canonicalize(&existing.file_path).ok().as_ref() != Some(&canon_path) {
        return Err(AppError::Session(
            "A different session file is already loaded with this ID".into(),
        ));
    }
    // Pick up entries appended by the CLI or another process since this manager loaded.
    // A transient read failure must not block opening the session; keep the cached tree.
    if let Err(err) = existing.refresh_from_disk() {
        tracing::warn!(session = %existing.header.id, "Could not refresh the session from disk: {err}");
    }
    if let Err(err) = existing.reload_input_queue() {
        tracing::warn!(session = %existing.header.id, "Could not refresh the input queue from disk: {err}");
    }
    let mut loaded = build_loaded_with_queue(&state, &existing, &settings);
    loaded.slim_for_display();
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
    required_entry_id: Option<String>,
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
    let (_lease, prev_leaf, settings, summary_job) = {
        let mut mgr = session_arc.lock().await;
        let lease = mgr.try_acquire_run_lease()?;
        mgr.refresh_from_disk()?;
        mgr.reload_input_queue()?;
        ensure_branch_inputs_settled(&state, &session_id, &mgr)?;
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
        (lease, prev_leaf, settings, job)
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
    ensure_branch_inputs_settled(&state, &session_id, &mgr)?;
    if !mgr.index_by_id.contains_key(&target_entry_id) {
        return Err(AppError::NotFound(format!(
            "Target entry not found: {target_entry_id}"
        )));
    }
    if required_entry_id.as_deref().is_some_and(|entry_id| {
        !mgr.path_to_entry(Some(&target_entry_id))
            .iter()
            .any(|entry| entry.id == entry_id)
    }) {
        return Err(AppError::NotFound(
            "The search hit is no longer on that branch".into(),
        ));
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
    let mut loaded = build_loaded_with_queue(&state, &mgr, &settings);
    loaded.load_warnings.extend(branch_warnings);
    loaded.slim_for_display();
    Ok(loaded)
}

fn ensure_branch_inputs_settled(
    state: &AppRuntimeState,
    session_id: &str,
    mgr: &SessionManager,
) -> AppResult<()> {
    if state.is_running(session_id) {
        return Err(AppError::Session(
            "Cannot switch branch while agent is running".into(),
        ));
    }
    if mgr.has_pending_inputs() {
        return Err(AppError::Session(
            "Resolve unsent inputs before switching branches".into(),
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn session_fork(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    entry_id: String,
    before_user_message: Option<bool>,
    worktree_revision: Option<String>,
) -> AppResult<SessionLoadedState> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;
    let before = before_user_message.unwrap_or(false);
    let forked = if let Some(revision) = worktree_revision {
        let manager = session_arc.lock_owned().await;
        let paths = PiPaths::resolve();
        tokio::task::spawn_blocking(move || {
            manager.fork_in_worktree(&entry_id, before, &paths, &revision)
        })
        .await
        .map_err(|err| AppError::Internal(format!("Worktree fork worker failed: {err}")))??
    } else {
        let mgr = session_arc.lock().await;
        if before {
            mgr.fork_before_user_message(&entry_id)?
        } else {
            mgr.fork_from(&entry_id)?
        }
    };
    let cwd_path = PathBuf::from(&forked.header.cwd);
    let settings = load_effective_settings_for_cwd(&cwd_path)?;
    let mut loaded = build_loaded_with_queue(&state, &forked, &settings);
    let new_id = loaded.session_id.clone();
    state
        .sessions
        .insert(new_id, Arc::new(tokio::sync::Mutex::new(forked)));
    loaded.slim_for_display();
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

    let (lease, job, model, api_key) = {
        let mut mgr = session_arc.lock().await;
        let lease = mgr.try_acquire_run_lease()?;
        mgr.refresh_from_disk()?;
        let cwd_path = PathBuf::from(&mgr.header.cwd);
        let settings = load_effective_settings_for_cwd(&cwd_path)?;
        let built = mgr.build_context(&settings);
        let paths = PiPaths::resolve();
        let models_cfg = load_models_config(&paths.models_path())?;
        let providers = build_resolved_providers(&models_cfg);
        let session_model =
            resolve_session_model(&providers, &built.active_provider, &built.active_model_id)
                .ok_or_else(|| {
                    AppError::Config(
                "No provider or model configured. Open Settings -> Models & Keys to add one."
                    .to_string(),
            )
                })?;
        let model = resolve_compaction_model(&providers, &settings, &session_model)?;
        let auth = AuthStore::load(&paths.auth_path())?;
        let api_key = auth
            .resolve_api_key(&model.provider, &models_cfg)
            .map(|(k, _)| k);
        let keep_recent =
            resolve_manual_compaction_keep_recent(&mgr, &built, &session_model, &settings);
        let job = prepare_compaction_job(&mgr, keep_recent)?;
        (lease, job, model, api_key)
    };
    let _ = on_event.send(AgentStreamEvent::CompactionStart {
        reason: "manual".to_string(),
    });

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
    drop(lease);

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
    let stored_id = if keys.is_empty() && p.exists() {
        crate::session::path::read_session_header(&p)
            .ok()
            .map(|header| header.id)
    } else {
        None
    };
    keys.extend(stored_id);
    state.jobs.remove_sessions(&keys, || {
        if p.exists() {
            std::fs::remove_file(&p)?;
        }
        if let Err(err) =
            std::fs::remove_file(crate::session::queue_path(canon_p.as_deref().unwrap_or(&p)))
        {
            if err.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("Could not remove local input queue: {err}");
            }
        }
        Ok(())
    })?;
    for sid in &keys {
        state.sessions.remove(sid);
        state.run_reports.remove(sid);
        if let Err(err) = crate::tools::jobs::remove_receipts(&paths.job_receipts_dir(), sid) {
            tracing::warn!("Could not remove local job receipts: {err}");
        }
        if let Err(err) = crate::tools::jobs::remove_journal(&paths.job_receipts_dir(), sid) {
            tracing::warn!("Could not remove local job journal: {err}");
        }
        if let Err(err) =
            crate::session::file_rewind::remove_session_records(&paths.file_rewind_dir(), sid)
        {
            tracing::warn!("Could not remove local file-undo records: {err}");
        }
    }
    Ok(())
}
