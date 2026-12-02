use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::config::paths::PiPaths;
use crate::config::project_trust::ProjectTrust;
use crate::config::settings::{
    load_settings, save_settings, CustomRulesSettings, WorkspaceRulePolicy,
};
use crate::error::AppResult;
use crate::resources::rules::{
    delete_ruleset, discover_workspace_rule_candidates, list_rulesets, normalize_workspace_key,
    save_ruleset, RuleSetEntry, WorkspaceRuleCandidate,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RulesOverview {
    pub rules_dir: String,
    pub enabled: bool,
    pub active_rule_id: Option<String>,
    pub workspace_policy: WorkspaceRulePolicy,
    pub capability_protocol: bool,
    pub workspace_key: Option<String>,
    pub selected_workspace_rel_paths: Vec<String>,
    pub rule_sets: Vec<RuleSetEntry>,
    pub workspace_candidates: Vec<WorkspaceRuleCandidate>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RulesSettingsPatch {
    pub enabled: Option<bool>,
    /// Set to `""` to clear active rule set, or non-empty ID to activate one.
    pub active_rule_id: Option<String>,
    pub workspace_policy: Option<WorkspaceRulePolicy>,
    pub capability_protocol: Option<bool>,
    pub selected_workspace_rel_paths: Option<Vec<String>>,
}

fn build_overview(paths: &PiPaths, cwd: Option<&str>) -> AppResult<RulesOverview> {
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

    Ok(RulesOverview {
        rules_dir: paths.rules_dir().to_string_lossy().to_string(),
        enabled: cfg.is_enabled(),
        active_rule_id: cfg.active_rule_id.clone(),
        workspace_policy: cfg.effective_workspace_policy(),
        capability_protocol: cfg.capability_protocol.unwrap_or(true),
        workspace_key,
        selected_workspace_rel_paths,
        rule_sets,
        workspace_candidates,
    })
}

#[tauri::command]
pub async fn rules_get_state(cwd: Option<String>) -> AppResult<RulesOverview> {
    let paths = PiPaths::resolve();
    build_overview(&paths, cwd.as_deref())
}

#[tauri::command]
pub async fn rules_update_settings(
    patch: RulesSettingsPatch,
    cwd: Option<String>,
) -> AppResult<RulesOverview> {
    let paths = PiPaths::resolve();
    let mut settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
    let mut cfg: CustomRulesSettings = settings.custom_rules.take().unwrap_or_default();

    if let Some(enabled) = patch.enabled {
        cfg.enabled = Some(enabled);
    }
    if let Some(rule_id) = patch.active_rule_id {
        let trimmed = rule_id.trim();
        cfg.active_rule_id = if trimmed.is_empty() {
            None
        } else {
            Some(crate::resources::rules::validate_rule_id(trimmed)?)
        };
    }
    if let Some(policy) = patch.workspace_policy {
        cfg.workspace_policy = Some(policy);
    }
    if let Some(cap) = patch.capability_protocol {
        cfg.capability_protocol = Some(cap);
    }
    if let Some(selected_paths) = patch.selected_workspace_rel_paths {
        if let Some(dir) = cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
        {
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
        }
    }

    settings.custom_rules = Some(cfg);
    save_settings(&paths.global_settings_path(), &settings)?;
    build_overview(&paths, cwd.as_deref())
}

#[tauri::command]
pub async fn rules_save_ruleset(
    id: String,
    name: String,
    description: String,
    content: String,
    cwd: Option<String>,
) -> AppResult<RulesOverview> {
    let paths = PiPaths::resolve();
    save_ruleset(&paths, &id, &name, &description, &content)?;
    build_overview(&paths, cwd.as_deref())
}

#[tauri::command]
pub async fn rules_delete_ruleset(id: String, cwd: Option<String>) -> AppResult<RulesOverview> {
    let paths = PiPaths::resolve();
    let valid = crate::resources::rules::validate_rule_id(&id)?;
    delete_ruleset(&paths, &valid)?;

    let mut settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
    if let Some(cfg) = settings.custom_rules.as_mut() {
        if cfg.active_rule_id.as_deref() == Some(valid.as_str()) {
            cfg.active_rule_id = None;
            save_settings(&paths.global_settings_path(), &settings)?;
        }
    }
    build_overview(&paths, cwd.as_deref())
}
