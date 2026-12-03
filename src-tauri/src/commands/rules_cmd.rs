use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::agent::state::AppRuntimeState;
use crate::config::paths::PiPaths;
use crate::config::project_trust::ProjectTrust;
use crate::config::settings::{
    load_settings, save_settings, CustomRulesSettings, RuleEditorMode, SessionRulesState,
    WorkspaceRulePolicy,
};
use crate::error::{AppError, AppResult};
use crate::resources::rules::{
    delete_ruleset, discover_workspace_rule_candidates, list_rulesets, normalize_workspace_key,
    save_ruleset, RuleSetEntry, WorkspaceRuleCandidate,
};
use crate::session::manager::SessionManager;

/// Library + workspace facts plus the current session's rules state.
///
/// The rule-set library and the checked workspace files are shared (they live on disk /
/// per project), while `rules` is read from one conversation: turning rules on must not
/// affect any other session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RulesOverview {
    pub rules_dir: String,
    pub session_id: Option<String>,
    /// Per-session rules; `None` when no session is open.
    pub rules: Option<SessionRulesState>,
    pub workspace_key: Option<String>,
    pub selected_workspace_rel_paths: Vec<String>,
    pub rule_sets: Vec<RuleSetEntry>,
    pub workspace_candidates: Vec<WorkspaceRuleCandidate>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RulesSettingsPatch {
    pub enabled: Option<bool>,
    pub mode: Option<RuleEditorMode>,
    /// Set to `""` to clear the active rule set, or a non-empty ID to activate one.
    pub active_rule_id: Option<String>,
    pub workspace_policy: Option<WorkspaceRulePolicy>,
    pub capability_protocol: Option<bool>,
    pub selected_workspace_rel_paths: Option<Vec<String>>,
}

impl RulesSettingsPatch {
    fn touches_session(&self) -> bool {
        self.enabled.is_some()
            || self.mode.is_some()
            || self.active_rule_id.is_some()
            || self.workspace_policy.is_some()
            || self.capability_protocol.is_some()
    }
}

fn build_overview(
    paths: &PiPaths,
    cwd: Option<&str>,
    session: Option<(String, SessionRulesState)>,
) -> AppResult<RulesOverview> {
    let settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
    let cfg = settings.custom_rules.unwrap_or_default();
    let rule_sets = list_rulesets(paths)?;

    let clean_cwd = cwd
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir());

    let (workspace_key, selected_workspace_rel_paths, workspace_candidates) = match clean_cwd {
        Some(dir) => {
            let key = normalize_workspace_key(&dir);
            let selected = cfg
                .selected_workspace_files
                .get(&key)
                .cloned()
                .unwrap_or_default();
            let trust = ProjectTrust::inspect(paths, &dir).ok();
            let candidates = discover_workspace_rule_candidates(&dir, trust.as_ref(), &selected);
            (Some(key), selected, candidates)
        }
        None => (None, Vec::new(), Vec::new()),
    };

    let (session_id, rules) = match session {
        Some((id, rules)) => (Some(id), Some(rules)),
        None => (None, None),
    };

    Ok(RulesOverview {
        rules_dir: paths.rules_dir().to_string_lossy().to_string(),
        session_id,
        rules,
        workspace_key,
        selected_workspace_rel_paths,
        rule_sets,
        workspace_candidates,
    })
}

async fn read_session_rules(
    state: &AppRuntimeState,
    session_id: Option<&str>,
) -> Option<(String, SessionRulesState)> {
    let id = session_id.map(str::trim).filter(|s| !s.is_empty())?;
    let arc = state
        .sessions
        .get(id)
        .map(|entry| Arc::clone(entry.value()))?;
    let mgr = arc.lock().await;
    Some((mgr.header.id.clone(), mgr.rules_state()))
}

async fn load_session(
    state: &AppRuntimeState,
    session_id: Option<&str>,
) -> AppResult<Arc<tokio::sync::Mutex<SessionManager>>> {
    let id = session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::InvalidArg("Open a session before changing its rules".to_string())
        })?;
    state
        .sessions
        .get(id)
        .map(|entry| Arc::clone(entry.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {id}")))
}

#[tauri::command]
pub async fn rules_get_state(
    state: tauri::State<'_, Arc<AppRuntimeState>>,
    cwd: Option<String>,
    session_id: Option<String>,
) -> AppResult<RulesOverview> {
    let paths = PiPaths::resolve();
    let session = read_session_rules(&state, session_id.as_deref()).await;
    build_overview(&paths, cwd.as_deref(), session)
}

#[tauri::command]
pub async fn rules_update_settings(
    state: tauri::State<'_, Arc<AppRuntimeState>>,
    patch: RulesSettingsPatch,
    cwd: Option<String>,
    session_id: Option<String>,
) -> AppResult<RulesOverview> {
    let paths = PiPaths::resolve();

    // Workspace instruction files belong to the project, not to one conversation.
    if let Some(selected_paths) = patch.selected_workspace_rel_paths.clone() {
        if let Some(dir) = cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
        {
            let mut settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
            let mut cfg: CustomRulesSettings = settings.custom_rules.take().unwrap_or_default();
            let key = normalize_workspace_key(&dir);
            let mut normalized: Vec<String> = selected_paths
                .into_iter()
                .map(|p| p.trim().replace('\\', "/"))
                .filter(|p| !p.is_empty())
                .collect();
            normalized.sort();
            normalized.dedup();
            if normalized.is_empty() {
                cfg.selected_workspace_files.remove(&key);
            } else {
                cfg.selected_workspace_files.insert(key, normalized);
            }
            settings.custom_rules = Some(cfg);
            save_settings(&paths.global_settings_path(), &settings)?;
        }
    }

    let session = if patch.touches_session() {
        let arc = load_session(&state, session_id.as_deref()).await?;
        let mut mgr = arc.lock().await;
        let mut rules = mgr.rules_state();
        if let Some(enabled) = patch.enabled {
            rules.enabled = enabled;
        }
        if let Some(mode) = patch.mode {
            rules.mode = mode;
        }
        if let Some(rule_id) = patch.active_rule_id.as_deref() {
            let trimmed = rule_id.trim();
            if trimmed.is_empty() {
                rules.active_rule_id = None;
            } else {
                let valid = crate::resources::rules::validate_rule_id(trimmed)?;
                // Fail loudly instead of silently injecting nothing for a typo'd ID.
                crate::resources::rules::read_rule_entry(&paths, &valid)?;
                rules.active_rule_id = Some(valid);
            }
        }
        if let Some(policy) = patch.workspace_policy {
            rules.workspace_policy = Some(policy);
        }
        if let Some(cap) = patch.capability_protocol {
            rules.capability_protocol = Some(cap);
        }
        let applied = mgr.set_rules_state(rules)?;
        Some((mgr.header.id.clone(), applied))
    } else {
        read_session_rules(&state, session_id.as_deref()).await
    };

    build_overview(&paths, cwd.as_deref(), session)
}

#[tauri::command]
pub async fn rules_save_ruleset(
    state: tauri::State<'_, Arc<AppRuntimeState>>,
    id: String,
    name: String,
    description: String,
    content: String,
    cwd: Option<String>,
    session_id: Option<String>,
) -> AppResult<RulesOverview> {
    let paths = PiPaths::resolve();
    save_ruleset(&paths, &id, &name, &description, &content)?;
    let session = read_session_rules(&state, session_id.as_deref()).await;
    build_overview(&paths, cwd.as_deref(), session)
}

#[tauri::command]
pub async fn rules_delete_ruleset(
    state: tauri::State<'_, Arc<AppRuntimeState>>,
    id: String,
    cwd: Option<String>,
    session_id: Option<String>,
) -> AppResult<RulesOverview> {
    let paths = PiPaths::resolve();
    let valid = crate::resources::rules::validate_rule_id(&id)?;
    delete_ruleset(&paths, &valid)?;

    // Every loaded session keeps its own rules; clear this rule only where it was active.
    let sessions: Vec<_> = state
        .sessions
        .iter()
        .map(|entry| Arc::clone(entry.value()))
        .collect();
    for arc in sessions {
        let mut mgr = arc.lock().await;
        let mut rules = mgr.rules_state();
        if rules.active_rule_id.as_deref() == Some(valid.as_str()) {
            rules.active_rule_id = None;
            if let Err(err) = mgr.set_rules_state(rules) {
                tracing::warn!(
                    session = %mgr.header.id,
                    "Failed to clear a deleted rule set from the session: {err}"
                );
            }
        }
    }

    let session = read_session_rules(&state, session_id.as_deref()).await;
    build_overview(&paths, cwd.as_deref(), session)
}
