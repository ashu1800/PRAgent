use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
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
    commit_compaction_summary_with_validation, execute_compaction_job_with_progress,
    keep_recent_tokens, prepare_compaction_job_for_manual, run_branch_summary, CompactionOutput,
    CompactionProgressInfo, CompactionValidation,
};
use crate::session::manager::{SessionLoadedState, SessionManager};
use crate::session::path::{list_sessions, SessionSummary};
use crate::session::schema::{SessionPayload, SessionTreeNode};

pub(super) fn load_effective_settings_for_cwd(cwd: &std::path::Path) -> AppResult<PiSettings> {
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
    session_ids: Option<HashSet<String>>,
) -> AppResult<Vec<SessionSummary>> {
    let cwd_pb = cwd.filter(|s| !s.trim().is_empty()).map(PathBuf::from);
    let limit = limit.unwrap_or(100);
    let Some(ids) = session_ids else {
        return list_sessions(cwd_pb.as_deref(), limit);
    };
    // 归档可能早于侧栏最近的会话，按 ID 选出摘要后再截取条数。
    let mut sessions = list_sessions(cwd_pb.as_deref(), usize::MAX)?;
    sessions.retain(|session| ids.contains(&session.session_id));
    sessions.truncate(limit);
    Ok(sessions)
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
    let in_plan_mode = manager
        .active_path_entries()
        .iter()
        .rev()
        .find_map(|entry| match entry.payload {
            SessionPayload::PlanModeChange { plan_mode } => Some(plan_mode),
            _ => None,
        })
        .unwrap_or(false);
    if in_plan_mode {
        return Err(AppError::Session(
            "File undo is unavailable in Plan mode".into(),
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
        let mut existing = existing_arc.lock().await;
        if existing.persist && !existing.file_path.as_os_str().is_empty() {
            if let Ok(existing_path) = std::fs::canonicalize(&existing.file_path) {
                if existing_path == canon_path {
                    let cwd_path = PathBuf::from(&existing.header.cwd);
                    let settings = load_effective_settings_for_cwd(&cwd_path)?;
                    // Pick up entries appended by the CLI or another process since this manager
                    // loaded. A transient read failure must not block opening the session; keep
                    // the cached tree and surface the problem as a warning.
                    if let Err(err) = existing.refresh_from_disk() {
                        tracing::warn!(session = %existing.header.id, "Could not refresh the session from disk: {err}");
                    }
                    if let Err(err) = existing.reload_input_queue() {
                        tracing::warn!(session = %existing.header.id, "Could not refresh the input queue from disk: {err}");
                    }
                    let mut loaded = build_loaded_with_queue(&state, &existing, &settings);
                    loaded.slim_for_display();
                    return Ok(loaded);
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
pub async fn session_get_tool_image(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    entry_id: String,
    content_index: usize,
) -> AppResult<String> {
    let session = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;
    let mgr = session.lock().await;
    mgr.tool_image(&entry_id, content_index)
}

/// 按需取回历史显示负载中被省略为末尾预览的工具结果全文。
#[tauri::command]
pub async fn session_get_tool_text(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
    entry_id: String,
    content_index: usize,
) -> AppResult<String> {
    let session = state
        .sessions
        .get(&session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;
    let mgr = session.lock().await;
    mgr.tool_text(&entry_id, content_index)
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
                        let api_key = auth.resolve_model_key(&model, &models_cfg);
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
    if let (Some(old_leaf), Some((summary, details, usage))) = (prev_leaf, summary_res) {
        let summary_line = mgr.append_payload_under(
            Some(target_entry_id),
            SessionPayload::BranchSummary {
                from_id: old_leaf,
                summary,
                details: Some(details),
            },
        )?;
        if let Some(usage) = usage {
            if let Err(err) = mgr
                .append_payload_under(Some(summary_line.id), SessionPayload::AuxiliaryUsage(usage))
            {
                branch_warnings.push(format!("Could not save branch summary usage: {err}"));
            }
        }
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
    if mgr.has_visible_pending_inputs() {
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

/// `CompactionStart` is emitted before the commit runs, so a failed commit must still close
/// the stream with an empty `CompactionEnd`; otherwise the UI keeps showing the compaction
/// indicator until another run finishes. Split out so the event contract is testable.
fn close_manual_compaction(
    result: AppResult<CompactionOutput>,
    mut send: impl FnMut(AgentStreamEvent),
) -> AppResult<CompactionOutput> {
    match result {
        Ok(out) => Ok(out),
        Err(err) => {
            send(AgentStreamEvent::CompactionEnd {
                entry_id: String::new(),
                summary: String::new(),
                tokens_before: 0,
                first_kept_entry_id: String::new(),
                context_stats: None,
                error: Some(err.to_string()),
            });
            Err(err)
        }
    }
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

    let (lease, job, session_model, model, api_key, context_window, settings) = {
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
        let api_key = auth.resolve_model_key(&model, &models_cfg);
        let keep_recent = keep_recent_tokens(&session_model, &settings);
        let context_window = session_model.context_window;
        let job = prepare_compaction_job_for_manual(&mgr, keep_recent)?;
        (
            lease,
            job,
            session_model,
            model,
            api_key,
            context_window,
            settings,
        )
    };
    let initial_progress = CompactionProgressInfo {
        phase: "preparing".to_string(),
        reason: "manual".to_string(),
        model: Some(model.id.clone()),
        tokens_before: Some(job.tokens_before),
        round: 1,
        completed_chunks: 0,
        total_chunks: 0,
        received_chars: 0,
        request_count: 0,
        split_count: 0,
    };
    let _ = on_event.send(AgentStreamEvent::CompactionStart {
        reason: "manual".to_string(),
    });
    let _ = on_event.send(AgentStreamEvent::CompactionProgress {
        progress: initial_progress.clone(),
    });

    let last_progress = Arc::new(std::sync::Mutex::new(initial_progress));
    let progress_channel = on_event.clone();
    let progress_slot = Arc::clone(&last_progress);
    let on_progress = Arc::new(move |progress: CompactionProgressInfo| {
        *progress_slot.lock().unwrap_or_else(|e| e.into_inner()) = progress.clone();
        let _ = progress_channel.send(AgentStreamEvent::CompactionProgress { progress });
    });

    let reg = ProviderRegistry::new();
    let prov = reg.get(model.api);
    let computed = match execute_compaction_job_with_progress(
        job,
        prov.as_ref(),
        &model,
        api_key,
        custom_instructions.as_deref(),
        CancellationToken::new(),
        "manual",
        Some(on_progress),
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
                context_stats: None,
                error: Some(e.to_string()),
            });
            return Err(e);
        }
    };

    let mut committing = last_progress
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    committing.phase = "committing".to_string();
    committing.completed_chunks = committing.total_chunks;
    let _ = on_event.send(AgentStreamEvent::CompactionProgress {
        progress: committing,
    });

    let (out, context_stats) = {
        if state.is_running(&session_id) {
            let _ = on_event.send(AgentStreamEvent::CompactionEnd {
                entry_id: String::new(),
                summary: String::new(),
                tokens_before: 0,
                first_kept_entry_id: String::new(),
                context_stats: None,
                error: Some("Cannot commit compaction while agent is running".to_string()),
            });
            return Err(AppError::Session(
                "Cannot commit compaction while agent is running".to_string(),
            ));
        }
        let mut mgr = session_arc.lock().await;
        let validation = CompactionValidation {
            settings: &settings,
            context_window,
            max_output_tokens: session_model.max_tokens,
            system_prompt: None,
            tools: None,
            model: Some(&session_model),
            todo_enabled: mgr.header.origin.as_deref() != Some("subagent"),
            smart_context: None,
            skills: &[],
            drop_trailing_error_assistant: false,
            transient_reminders: &[],
            plugin_request_reminder: None,
            agent_dir_override: None,
        };
        let out = commit_compaction_summary_with_validation(&mut mgr, computed, &validation);
        let context_stats = out
            .as_ref()
            .ok()
            .map(|_| mgr.context_stats(&settings, context_window));
        (out, context_stats)
    };
    // `CompactionStart` was already emitted above, so every commit failure must still
    // close the stream with `CompactionEnd` or the UI keeps the compaction indicator.
    let out = close_manual_compaction(out, |event| {
        let _ = on_event.send(event);
    })?;
    drop(lease);

    let _ = on_event.send(AgentStreamEvent::CompactionEnd {
        entry_id: out.entry_id,
        summary: out.summary,
        tokens_before: out.tokens_before,
        first_kept_entry_id: out.first_kept_entry_id,
        context_stats,
        error: None,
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
pub async fn session_export_pragent(
    state: State<'_, Arc<AppRuntimeState>>,
    app: AppHandle,
    session_id: String,
) -> AppResult<bool> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|entry| Arc::clone(entry.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))?;
    let file_path = session_arc.lock().await.file_path.clone();
    let picked = tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_file_name("pragent-session.pragent")
            .add_filter("PRAgent 会话", &["pragent"])
            .blocking_save_file()
    })
    .await
    .map_err(|e| AppError::Tool(format!("session export picker failed: {e}")))?;
    let Some(destination) = picked else {
        return Ok(false);
    };
    let destination = PathBuf::from(destination.to_string());
    tokio::task::spawn_blocking(move || {
        crate::session::pragent::export_to_file(&file_path, &destination)
    })
    .await
    .map_err(|e| AppError::Session(format!("PRAgent export failed: {e}")))??;
    Ok(true)
}

#[tauri::command]
pub async fn session_import_pragent(app: AppHandle) -> AppResult<Option<String>> {
    let picked = tokio::task::spawn_blocking(move || {
        let file = app
            .dialog()
            .file()
            .add_filter("PRAgent 会话", &["pragent"])
            .blocking_pick_file()?;
        let cwd = app.dialog().file().blocking_pick_folder();
        cwd.map(|cwd| (file.to_string(), cwd.to_string()))
    })
    .await
    .map_err(|e| AppError::Tool(format!("session import picker failed: {e}")))?;
    let Some((source, cwd)) = picked else {
        return Ok(None);
    };
    tokio::task::spawn_blocking(move || {
        crate::session::pragent::import_from_file(Path::new(&source), Path::new(&cwd))
    })
    .await
    .map_err(|e| AppError::Session(format!("PRAgent import failed: {e}")))
    .and_then(|result| result.map(Some))
}

/// Validates that a session transcript and its sibling input queue both live under `sessions_dir`
/// and returns the canonical transcript (when it still exists) plus the queue path to remove.
/// The transcript may already be gone (a partially deleted session), but its canonical parent
/// still has to be inside the sessions tree so deleting a missing path can never remove a
/// `.queue.json` outside it.
fn resolve_deletable_session_paths(
    sessions_dir: &Path,
    session_path: &Path,
) -> AppResult<(Option<PathBuf>, PathBuf)> {
    let canon_sessions = std::fs::canonicalize(sessions_dir)
        .map_err(|_| AppError::NotFound("Sessions directory not found".to_string()))?;
    let parent = session_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let canon_parent = std::fs::canonicalize(parent).map_err(|_| {
        AppError::NotFound(format!(
            "Session directory not found: {}",
            session_path.display()
        ))
    })?;
    if !canon_parent.starts_with(&canon_sessions) {
        return Err(AppError::InvalidArg(
            "Access denied: session path is outside sessions directory".to_string(),
        ));
    }

    // The queue file is a sibling of the transcript. Validate its parent as well instead of
    // trusting `with_extension`, so a path trick cannot redirect the queue removal.
    let queue = crate::session::queue_path(session_path);
    let queue_parent = queue
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let canon_queue_parent = std::fs::canonicalize(queue_parent).map_err(|_| {
        AppError::NotFound(format!(
            "Session directory not found: {}",
            session_path.display()
        ))
    })?;
    if !canon_queue_parent.starts_with(&canon_sessions) {
        return Err(AppError::InvalidArg(
            "Access denied: session path is outside sessions directory".to_string(),
        ));
    }

    if !session_path.exists() {
        return Ok((None, queue));
    }
    let canon_target = std::fs::canonicalize(session_path).map_err(|_| {
        AppError::NotFound(format!(
            "Session file not found: {}",
            session_path.display()
        ))
    })?;
    if !canon_target.starts_with(&canon_sessions) || !canon_target.is_file() {
        return Err(AppError::InvalidArg(
            "Access denied: session path is outside sessions directory".to_string(),
        ));
    }
    // Prefer the queue next to the canonical transcript: `SessionManager` writes it there
    // even when the caller opened the session through a differently-spelled path.
    let queue = crate::session::queue_path(&canon_target);
    Ok((Some(canon_target), queue))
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
    // Validate the transcript's canonical parent (and the queue candidate's parent) even
    // when the `.jsonl` is already gone, so a missing path cannot delete a sibling
    // `.queue.json` outside the sessions directory.
    let (canon_p, queue_to_remove) = resolve_deletable_session_paths(&sessions_dir, &p)?;

    let loaded_sessions: Vec<(String, Arc<tokio::sync::Mutex<SessionManager>>)> = state
        .sessions
        .iter()
        .map(|e| (e.key().clone(), Arc::clone(e.value())))
        .collect();
    // `file_path` holds the canonical (possibly verbatim `\\?\`) path written by
    // `session_load`; compare canonical forms like the other by-path commands do.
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
        if let Err(err) = std::fs::remove_file(&queue_to_remove) {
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
    // The transcript is already deleted. A busy or damaged secondary index
    // must not make the UI report that the original session still exists.
    if !keys.is_empty() {
        let root = paths.agent_dir;
        if let Err(err) = tokio::task::spawn_blocking(move || {
            for id in keys {
                if let Err(err) = crate::context::store::Store::remove_session(&root, &id) {
                    tracing::warn!("Could not remove saved tool results: {err}");
                }
            }
        })
        .await
        {
            tracing::warn!("Result cleanup interrupted: {err}");
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn session_clear(
    state: State<'_, Arc<AppRuntimeState>>,
    session_id: String,
) -> AppResult<SessionLoadedState> {
    let session_arc = state
        .sessions
        .get(&session_id)
        .map(|entry| Arc::clone(entry.value()))
        .ok_or_else(|| AppError::NotFound("Session is not loaded".to_string()))?;
    if state.is_running(&session_id) {
        return Err(AppError::Session(
            "Cannot clear a running session. Stop the run first.".to_string(),
        ));
    }
    if !state.try_begin_branch_switch(&session_id) {
        return Err(AppError::Session(
            "Another operation is changing this session".to_string(),
        ));
    }
    let _operation = BranchSwitchGuard::new(&state, session_id.clone());
    let mut mgr = session_arc.lock().await;
    if state.is_running(&session_id) {
        return Err(AppError::Session(
            "Cannot clear a running session. Stop the run first.".to_string(),
        ));
    }
    let _lease = mgr.try_acquire_run_lease()?;
    mgr.refresh_from_disk()?;
    let paths = PiPaths::resolve();
    let settings = load_effective_settings_for_cwd(Path::new(&mgr.header.cwd))?;
    let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
    let providers = build_resolved_providers(&models_cfg);
    let prev = mgr.build_llm_context(&settings);
    let resolved = resolve_session_model(&providers, &prev.active_provider, &prev.active_model_id);
    let thinking_level = resolved
        .as_ref()
        .map(|model| model.clamp_thinking_level(prev.thinking_level))
        .unwrap_or(prev.thinking_level);
    let queue_to_remove = if mgr.persist && !mgr.file_path.as_os_str().is_empty() {
        let canon = std::fs::canonicalize(&mgr.file_path).unwrap_or_else(|_| mgr.file_path.clone());
        Some(crate::session::queue_path(&canon))
    } else {
        None
    };
    let keys = vec![session_id.clone()];
    state.jobs.remove_sessions(&keys, || {
        mgr.reset_to_fresh(&prev.active_provider, &prev.active_model_id, thinking_level)?;
        if let Some(queue_path) = queue_to_remove.as_ref() {
            if let Err(err) = std::fs::remove_file(queue_path) {
                if err.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!("Could not remove local input queue: {err}");
                }
            }
        }
        Ok(())
    })?;
    state.run_reports.remove(&session_id);
    if let Err(err) = crate::tools::jobs::remove_receipts(&paths.job_receipts_dir(), &session_id) {
        tracing::warn!("Could not remove local job receipts: {err}");
    }
    if let Err(err) = crate::tools::jobs::remove_journal(&paths.job_receipts_dir(), &session_id) {
        tracing::warn!("Could not remove local job journal: {err}");
    }
    if let Err(err) =
        crate::session::file_rewind::remove_session_records(&paths.file_rewind_dir(), &session_id)
    {
        tracing::warn!("Could not remove local file-undo records: {err}");
    }
    let root = paths.agent_dir;
    let sid_cleanup = session_id.clone();
    if let Err(err) = tokio::task::spawn_blocking(move || {
        if let Err(err) = crate::context::store::Store::remove_session(&root, &sid_cleanup) {
            tracing::warn!("Could not remove saved tool results: {err}");
        }
    })
    .await
    {
        tracing::warn!("Result cleanup interrupted: {err}");
    }
    Ok(build_loaded_with_queue(&state, &mgr, &settings))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        root: PathBuf,
        sessions: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("pragent-session-cmd-{}", uuid::Uuid::new_v4()));
            let sessions = root.join("sessions");
            std::fs::create_dir_all(sessions.join("--project--")).unwrap();
            Self { root, sessions }
        }

        fn project_dir(&self) -> PathBuf {
            self.sessions.join("--project--")
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn existing_transcript_inside_sessions_is_accepted_with_its_queue_sibling() {
        let fixture = Fixture::new();
        let transcript = fixture.project_dir().join("session.jsonl");
        std::fs::write(&transcript, "{}\n").unwrap();

        let (target, queue) =
            resolve_deletable_session_paths(&fixture.sessions, &transcript).unwrap();

        let canon_transcript = std::fs::canonicalize(&transcript).unwrap();
        assert_eq!(target, Some(canon_transcript.clone()));
        assert_eq!(queue, crate::session::queue_path(&canon_transcript));
        assert!(queue
            .parent()
            .unwrap()
            .canonicalize()
            .unwrap()
            .starts_with(std::fs::canonicalize(&fixture.sessions).unwrap()));
    }

    #[test]
    fn missing_transcript_inside_sessions_is_still_deletable_for_its_queue() {
        let fixture = Fixture::new();
        let transcript = fixture.project_dir().join("removed.jsonl");
        let queue = transcript.with_extension("queue.json");
        std::fs::write(&queue, "{}").unwrap();

        let (target, queue_to_remove) =
            resolve_deletable_session_paths(&fixture.sessions, &transcript).unwrap();

        assert!(target.is_none(), "the transcript is already gone");
        assert_eq!(queue_to_remove, queue);
        assert!(queue.exists(), "resolving paths must not delete anything");
    }

    #[test]
    fn missing_transcript_outside_sessions_is_rejected_and_queue_is_untouched() {
        let fixture = Fixture::new();
        let outside = fixture.root.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let transcript = outside.join("removed.jsonl");
        let queue = transcript.with_extension("queue.json");
        std::fs::write(&queue, "{}").unwrap();

        let err = resolve_deletable_session_paths(&fixture.sessions, &transcript).unwrap_err();

        assert!(matches!(err, AppError::InvalidArg(_)), "{err:?}");
        assert!(
            queue.exists(),
            "a .queue.json outside sessions_dir must never be a deletion candidate"
        );
    }

    #[test]
    fn existing_transcript_outside_sessions_is_rejected() {
        let fixture = Fixture::new();
        let outside = fixture.root.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let transcript = outside.join("session.jsonl");
        std::fs::write(&transcript, "{}\n").unwrap();

        let err = resolve_deletable_session_paths(&fixture.sessions, &transcript).unwrap_err();

        assert!(matches!(err, AppError::InvalidArg(_)), "{err:?}");
        assert!(transcript.exists());
    }

    #[test]
    fn parent_traversal_outside_sessions_is_rejected() {
        let fixture = Fixture::new();
        let outside = fixture.root.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let transcript = fixture
            .project_dir()
            .join("..")
            .join("..")
            .join("outside")
            .join("session.jsonl");
        let queue = transcript.with_extension("queue.json");
        std::fs::write(&queue, "{}").unwrap();

        let err = resolve_deletable_session_paths(&fixture.sessions, &transcript).unwrap_err();

        assert!(matches!(err, AppError::InvalidArg(_)), "{err:?}");
        assert!(queue.exists());
    }

    #[test]
    fn directory_named_like_a_transcript_is_rejected() {
        let fixture = Fixture::new();
        let transcript = fixture.project_dir().join("not-a-file.jsonl");
        std::fs::create_dir(&transcript).unwrap();

        let err = resolve_deletable_session_paths(&fixture.sessions, &transcript).unwrap_err();

        assert!(matches!(err, AppError::InvalidArg(_)), "{err:?}");
        assert!(transcript.is_dir(), "only files may be deleted");
    }

    #[test]
    fn failed_manual_compaction_commit_still_emits_compaction_end() {
        let mut events = Vec::new();

        let err =
            match close_manual_compaction(Err(AppError::Session("commit failed".into())), |event| {
                events.push(event)
            }) {
                Ok(_) => panic!("expected the commit error to be returned"),
                Err(err) => err,
            };

        assert!(matches!(err, AppError::Session(_)));
        assert_eq!(events.len(), 1, "start already emitted; end must follow");
        match &events[0] {
            AgentStreamEvent::CompactionEnd {
                entry_id,
                summary,
                tokens_before,
                first_kept_entry_id,
                context_stats,
                error,
            } => {
                assert!(entry_id.is_empty());
                assert!(summary.is_empty());
                assert_eq!(*tokens_before, 0);
                assert!(first_kept_entry_id.is_empty());
                assert!(context_stats.is_none());
                assert!(error.is_some());
            }
            _ => panic!("expected CompactionEnd"),
        }
    }

    #[test]
    fn successful_manual_compaction_commit_does_not_emit_a_second_end() {
        let mut events = Vec::new();

        let out = close_manual_compaction(
            Ok(CompactionOutput {
                entry_id: "e1".into(),
                summary: "summary".into(),
                first_kept_entry_id: "k1".into(),
                tokens_before: 42,
            }),
            |event| events.push(event),
        )
        .unwrap();

        assert_eq!(out.entry_id, "e1");
        assert!(events.is_empty());
    }
}
