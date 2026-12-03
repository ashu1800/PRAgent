use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::AppResult;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum ThinkingLevel {
    Off,
    Minimal,
    Low,
    #[default]
    Medium,
    High,
    Xhigh,
    Max,
}

impl ThinkingLevel {
    pub fn as_str(&self) -> &'static str {
        match self {
            ThinkingLevel::Off => "off",
            ThinkingLevel::Minimal => "minimal",
            ThinkingLevel::Low => "low",
            ThinkingLevel::Medium => "medium",
            ThinkingLevel::High => "high",
            ThinkingLevel::Xhigh => "xhigh",
            ThinkingLevel::Max => "max",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ThinkingBudgets {
    pub minimal: Option<u32>,
    pub low: Option<u32>,
    pub medium: Option<u32>,
    pub high: Option<u32>,
}

impl ThinkingBudgets {
    pub fn budget_for(&self, level: ThinkingLevel) -> Option<u32> {
        match level {
            ThinkingLevel::Off => None,
            ThinkingLevel::Minimal => Some(self.minimal.unwrap_or(1024)),
            ThinkingLevel::Low => Some(self.low.unwrap_or(4096)),
            ThinkingLevel::Medium => Some(self.medium.unwrap_or(10240)),
            ThinkingLevel::High | ThinkingLevel::Xhigh | ThinkingLevel::Max => {
                Some(self.high.unwrap_or(32768))
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CompactionSettings {
    pub enabled: Option<bool>,
    pub reserve_tokens: Option<u32>,
    pub keep_recent_tokens: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RetrySettings {
    pub enabled: Option<bool>,
    pub max_retries: Option<u32>,
    pub base_delay_ms: Option<u64>,
    pub max_delay_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SubagentSettings {
    pub enabled: Option<bool>,
    pub team_enabled: Option<bool>,
    pub max_depth: Option<u32>,
    pub max_active_subagents: Option<u32>,
    pub model_selection: Option<bool>,
    pub default_provider: Option<String>,
    pub default_model: Option<String>,
    pub default_thinking_level: Option<ThinkingLevel>,
}

impl SubagentSettings {
    pub fn is_enabled(&self) -> bool {
        self.enabled.unwrap_or(true)
    }

    pub fn is_team_enabled(&self) -> bool {
        self.team_enabled.unwrap_or(true)
    }

    pub fn effective_max_depth(&self) -> u32 {
        self.max_depth.unwrap_or(1)
    }

    pub fn effective_max_active(&self) -> usize {
        self.max_active_subagents.unwrap_or(8).clamp(1, 32) as usize
    }

    pub fn allows_model_selection(&self) -> bool {
        self.model_selection.unwrap_or(true)
    }

    pub fn configured_model(&self) -> Option<(&str, &str)> {
        let provider = self
            .default_provider
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        let model = self
            .default_model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        Some((provider, model))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TimelineSettings {
    pub enabled: Option<bool>,
    pub reports_enabled: Option<bool>,
    pub interval_ms: Option<u64>,
    pub rollup_factors: Option<Vec<f64>>,
    pub language: Option<String>,
    pub progress_decimals: Option<u8>,
    pub segmented_progress: Option<bool>,
    pub auto_open_sidebar: Option<bool>,
    pub reminder_iterations: Option<u32>,
    pub task_prompt: Option<String>,
    pub summary_prompt: Option<String>,
    pub level_prompts: Option<Vec<String>>,
    pub report_max_tokens: Option<u32>,
}

impl TimelineSettings {
    pub fn is_enabled(&self) -> bool {
        self.enabled.unwrap_or(true)
    }

    pub fn is_reports_enabled(&self) -> bool {
        self.reports_enabled.unwrap_or(true)
    }

    pub fn effective_interval_ms(&self) -> u64 {
        self.interval_ms
            .unwrap_or(crate::session::timeline::DEFAULT_INTERVAL_MS)
            .clamp(60_000, 86_400_000)
    }

    pub fn effective_rollup_factors(&self) -> Vec<f64> {
        match &self.rollup_factors {
            Some(v) if !v.is_empty() => v.iter().copied().take(4).collect(),
            _ => crate::session::timeline::DEFAULT_ROLLUP_FACTORS.to_vec(),
        }
    }

    pub fn effective_reminder_iterations(&self) -> u32 {
        self.reminder_iterations
            .unwrap_or(crate::session::timeline::DEFAULT_REMINDER_ITERATIONS)
            .max(1)
    }

    pub fn effective_task_prompt(&self) -> &str {
        self.task_prompt
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(crate::session::timeline::DEFAULT_TASK_PROMPT)
    }

    pub fn effective_summary_prompt(&self) -> &str {
        self.summary_prompt
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(crate::session::timeline::DEFAULT_SUMMARY_PROMPT)
    }

    pub fn effective_report_max_tokens(&self) -> u32 {
        self.report_max_tokens.unwrap_or(4096).clamp(256, 32768)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum WebSearchEngine {
    #[default]
    Auto,
    Bing,
    #[serde(rename = "duckduckgo")]
    DuckDuckGo,
    Tavily,
    Bocha,
    Brave,
    Serper,
    Exa,
    Searxng,
}

impl WebSearchEngine {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Bing => "bing",
            Self::DuckDuckGo => "duckduckgo",
            Self::Tavily => "tavily",
            Self::Bocha => "bocha",
            Self::Brave => "brave",
            Self::Serper => "serper",
            Self::Exa => "exa",
            Self::Searxng => "searxng",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct WebSearchSettings {
    /// Whether built-in `web_search` and `web_fetch` tools are enabled (default: true).
    pub enabled: Option<bool>,
    /// Preferred search engine (`auto` prioritizes configured API keys, then keyless Bing/DuckDuckGo).
    pub engine: Option<WebSearchEngine>,
    /// Optional custom SearXNG instance URL (e.g. `https://search.example.com`).
    pub searxng_url: Option<String>,
    /// Whether to automatically fall back to other available engines on failure (default: true).
    pub fallback_enabled: Option<bool>,
    /// Timeout in seconds for search/fetch HTTP calls (default: 15, clamped 3..=60).
    pub timeout_secs: Option<u64>,
    /// Optional proxy URL override (e.g. `http://127.0.0.1:7890`); omit to use system proxy.
    pub proxy_url: Option<String>,
}

impl WebSearchSettings {
    pub fn is_enabled(&self) -> bool {
        self.enabled.unwrap_or(true)
    }

    pub fn effective_engine(&self) -> WebSearchEngine {
        self.engine.unwrap_or(WebSearchEngine::Auto)
    }

    pub fn is_fallback_enabled(&self) -> bool {
        self.fallback_enabled.unwrap_or(true)
    }

    pub fn effective_timeout_secs(&self) -> u64 {
        self.timeout_secs.unwrap_or(15).clamp(3, 60)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceRulePolicy {
    #[default]
    Fallback,
    Strict,
    Always,
}

impl WorkspaceRulePolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fallback => "fallback",
            Self::Strict => "strict",
            Self::Always => "always",
        }
    }
}

/// Which rules surface a session exposes: a short list of ready-made packs, or the full editor.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum RuleEditorMode {
    /// Beginner mode: only the built-in rule packs, one click to switch on.
    #[default]
    Normal,
    /// Full mode: custom rule sets, workspace policy, capability protocol, workspace files.
    Advanced,
}

/// Custom-rules state for one session, persisted as a `rules_change` entry on its branch.
///
/// Rules are deliberately per-session: switching them on in one conversation must not
/// change every other session's prompt. Every field defaults to "off", so a brand-new
/// session starts in normal mode with no custom rules.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionRulesState {
    pub enabled: bool,
    pub mode: RuleEditorMode,
    /// Active rule-set ID stored under `~/.pragent/rules/<id>.md`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_rule_id: Option<String>,
    /// Merge strategy for workspace instructions (`fallback` | `strict` | `always`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_policy: Option<WorkspaceRulePolicy>,
    /// Inject capability selection protocol (read `<available_skills>` & MCP catalog first).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capability_protocol: Option<bool>,
}

impl SessionRulesState {
    pub fn effective_workspace_policy(&self) -> WorkspaceRulePolicy {
        self.workspace_policy
            .unwrap_or(WorkspaceRulePolicy::Fallback)
    }

    pub fn is_capability_protocol_enabled(&self) -> bool {
        self.enabled && self.capability_protocol.unwrap_or(true)
    }
}

/// Project-scoped rule configuration that is NOT per session: the checked workspace
/// instruction files belong to the workspace, not to a single conversation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CustomRulesSettings {
    /// Checked workspace rule files per canonical project path (relative paths).
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub selected_workspace_files: HashMap<String, Vec<String>>,
}

pub const DEFAULT_PROJECT_DOC_MAX_BYTES: usize = 32 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PiSettings {
    #[serde(rename = "$schema", skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_thinking_level: Option<ThinkingLevel>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub model_thinking_levels: HashMap<String, ThinkingLevel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_budgets: Option<ThinkingBudgets>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled_models: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub disabled_skills: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hide_thinking_block: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shell_path: Option<String>,
    /// Threshold (in seconds) after which foreground `bash` commands are automatically moved
    /// to a background job that wakes the agent upon completion (`0` disables auto-promotion).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bash_auto_background_secs: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compaction: Option<CompactionSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry: Option<RetrySettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent: Option<SubagentSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeline: Option<TimelineSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_search: Option<WebSearchSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_max_goal_rounds: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>, // "full" | "confirm" | "readOnly"
    #[serde(
        default,
        deserialize_with = "crate::tools::isolation::deserialize_setting",
        skip_serializing_if = "Option::is_none"
    )]
    pub shell_isolation: Option<crate::tools::isolation::ShellIsolation>,
    /// Maximum combined byte size (in bytes) of discovered AGENTS.md instruction files (0 disables discovery).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_doc_max_bytes: Option<usize>,
    /// Additional fallback instruction filenames checked after AGENTS.override.md / AGENTS.md (default: ["CLAUDE.md"]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_doc_fallback_filenames: Option<Vec<String>>,
    /// Whether to also load Codex global instructions from $CODEX_HOME / ~/.codex (default: true).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enable_codex_global_guidance: Option<bool>,
    /// Hot-toggleable custom ruleset and capability routing preferences.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_rules: Option<CustomRulesSettings>,
    /// Preserves unknown fields from native Pi (extensions, packages, etc.)
    #[serde(flatten)]
    pub unknown_fields: HashMap<String, serde_json::Value>,
}

impl PiSettings {
    pub fn effective_bash_auto_background_secs(&self) -> u64 {
        self.bash_auto_background_secs.unwrap_or(15).min(300)
    }

    pub fn effective_project_doc_max_bytes(&self) -> usize {
        self.project_doc_max_bytes
            .unwrap_or(DEFAULT_PROJECT_DOC_MAX_BYTES)
    }

    pub fn effective_project_doc_fallback_filenames(&self) -> Vec<String> {
        match &self.project_doc_fallback_filenames {
            Some(list) => {
                let mut seen = std::collections::HashSet::new();
                let mut out = Vec::new();
                for item in list {
                    let trimmed = item.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if trimmed == "AGENTS.md" || trimmed == "AGENTS.override.md" {
                        continue;
                    }
                    if seen.insert(trimmed.to_string()) {
                        out.push(trimmed.to_string());
                    }
                }
                out
            }
            None => vec!["CLAUDE.md".to_string()],
        }
    }

    pub fn effective_enable_codex_global_guidance(&self) -> bool {
        self.enable_codex_global_guidance.unwrap_or(true)
    }
}

pub fn load_settings(path: &Path) -> AppResult<PiSettings> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(PiSettings::default());
        }
        Err(error) => return Err(error.into()),
    };
    if content.trim().is_empty() {
        return Ok(PiSettings::default());
    }
    Ok(serde_json::from_str(&content)?)
}

pub fn load_project_settings(
    paths: &super::paths::PiPaths,
    cwd: &Path,
) -> AppResult<Option<PiSettings>> {
    let trust = super::project_trust::ProjectTrust::inspect(paths, cwd).ok();
    load_project_settings_for_trust(paths, cwd, trust.as_ref())
}

pub(crate) fn load_project_settings_for_trust(
    paths: &super::paths::PiPaths,
    cwd: &Path,
    trust: Option<&super::project_trust::ProjectTrust>,
) -> AppResult<Option<PiSettings>> {
    let path = trust
        .and_then(super::project_trust::ProjectTrust::trusted_root)
        .and_then(|root| {
            super::project_trust::contained_path(root, &paths.project_settings_path(cwd))
        })
        .filter(|path| path.is_file());
    path.as_deref().map(load_settings).transpose()
}

pub fn save_settings(path: &Path, settings: &PiSettings) -> AppResult<()> {
    let json = serde_json::to_string_pretty(settings)?;
    crate::config::write_file_atomic(path, json.as_bytes())
}

pub fn merge_settings(global: &PiSettings, project: Option<&PiSettings>) -> PiSettings {
    let Some(proj) = project else {
        return global.clone();
    };
    let mut merged = global.clone();
    if proj.default_provider.is_some() {
        merged.default_provider = proj.default_provider.clone();
    }
    if proj.default_model.is_some() {
        merged.default_model = proj.default_model.clone();
    }
    if proj.default_thinking_level.is_some() {
        merged.default_thinking_level = proj.default_thinking_level;
    }
    for (k, v) in &proj.model_thinking_levels {
        merged.model_thinking_levels.insert(k.clone(), *v);
    }
    if let Some(ref b) = proj.thinking_budgets {
        let mut base = merged.thinking_budgets.unwrap_or_default();
        if b.minimal.is_some() {
            base.minimal = b.minimal;
        }
        if b.low.is_some() {
            base.low = b.low;
        }
        if b.medium.is_some() {
            base.medium = b.medium;
        }
        if b.high.is_some() {
            base.high = b.high;
        }
        merged.thinking_budgets = Some(base);
    }
    if proj.enabled_models.is_some() {
        merged.enabled_models = proj.enabled_models.clone();
    }
    if !proj.disabled_skills.is_empty() {
        let mut seen: std::collections::HashSet<String> =
            merged.disabled_skills.iter().cloned().collect();
        for name in &proj.disabled_skills {
            if seen.insert(name.clone()) {
                merged.disabled_skills.push(name.clone());
            }
        }
    }
    // Security invariant: even trusted project settings must NOT override
    // `default_tools`, `permission_mode`, `shell_path`, `subagent` delegation limits,
    // the goal round cap (`default_max_goal_rounds`), or custom instruction discovery caps
    // (`project_doc_max_bytes`, `project_doc_fallback_filenames`, `enable_codex_global_guidance`).
    // Those policies remain governed by global user settings and explicit CLI/runtime flags.
    // `schema`, `timeline`, and `unknown_fields` are likewise taken from global only: `timeline`
    // is a user-level feature toggle and native-Pi extension fields are not merged per project.
    // (See `commands::config_cmd::config_save_settings`, which strips these before a project write.)
    if proj.hide_thinking_block.is_some() {
        merged.hide_thinking_block = proj.hide_thinking_block;
    }
    if let Some(ref c) = proj.compaction {
        let mut base = merged.compaction.unwrap_or_default();
        if c.enabled.is_some() {
            base.enabled = c.enabled;
        }
        if c.reserve_tokens.is_some() {
            base.reserve_tokens = c.reserve_tokens;
        }
        if c.keep_recent_tokens.is_some() {
            base.keep_recent_tokens = c.keep_recent_tokens;
        }
        merged.compaction = Some(base);
    }
    if let Some(ref r) = proj.retry {
        let mut base = merged.retry.unwrap_or_default();
        if r.enabled.is_some() {
            base.enabled = r.enabled;
        }
        if r.max_retries.is_some() {
            base.max_retries = r.max_retries;
        }
        if r.base_delay_ms.is_some() {
            base.base_delay_ms = r.base_delay_ms;
        }
        if r.max_delay_ms.is_some() {
            base.max_delay_ms = r.max_delay_ms;
        }
        merged.retry = Some(base);
    }
    merged
}
