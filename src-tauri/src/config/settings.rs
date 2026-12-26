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
    /// Share of the model context window that triggers automatic compaction.
    /// Auto-compaction itself is always enabled.
    pub threshold_percent: Option<u32>,
    pub keep_recent_tokens: Option<u32>,
    /// Optional dedicated model for manual, automatic, and overflow compaction.
    pub model_provider: Option<String>,
    pub model_id: Option<String>,
}

/// 仅选择桌面引擎偏好，不授予探测、采集或输入权限。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ComputerUseMode {
    #[default]
    Auto,
    Standard,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ComputerUseScreenshots {
    #[default]
    OnDemand,
    Never,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ComputerUseObservation {
    #[default]
    Ask,
    Never,
}

/// Windows 输入策略：默认智能模式（后台优先，无效或需全局键鼠时自动切前台 SendInput）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ComputerUseInputMode {
    #[default]
    Auto,
    Foreground,
    Background,
}

/// 桌面操作授权策略：默认按任务确认一次，减少逐步弹窗干扰。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ComputerUseApprovalPolicy {
    #[default]
    AskOnce,
    AlwaysAsk,
    AllowAll,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ComputerUseSettings {
    /// Computer Use 总开关；缺省为 true 以兼容已有配置。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<ComputerUseMode>,
    /// 可选的 Windows 桌面规划专用模型。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    /// 截图与图片输入偏好；缺省沿用按需截图。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshots: Option<ComputerUseScreenshots>,
    /// 持续观察偏好；缺省每次询问，询问不等于授权。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub continuous_observation: Option<ComputerUseObservation>,
    /// 输入执行模式：auto（后台优先 + 前台 SendInput 兜底）/ foreground / background。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_mode: Option<ComputerUseInputMode>,
    /// 授权策略：askOnce（每任务确认一次）/ alwaysAsk（每次确认）/ allowAll（允许所有应用）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_policy: Option<ComputerUseApprovalPolicy>,
    /// Codex 式应用白名单（进程名或 "*"）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_apps: Option<Vec<String>>,
    /// 前台接管全局急停热键（默认 "ctrl+alt+esc"）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub emergency_hotkey: Option<String>,
}

impl ComputerUseSettings {
    pub fn is_enabled(&self) -> bool {
        self.enabled.unwrap_or(true)
    }

    pub fn trimmed_route(&self) -> (&str, &str) {
        (
            self.model_provider.as_deref().unwrap_or_default().trim(),
            self.model_id.as_deref().unwrap_or_default().trim(),
        )
    }

    pub fn effective_input_mode(&self) -> ComputerUseInputMode {
        self.input_mode.unwrap_or_default()
    }

    pub fn effective_approval_policy(&self) -> ComputerUseApprovalPolicy {
        self.approval_policy.unwrap_or_default()
    }

    pub fn allows_app(&self, process_or_title: &str) -> bool {
        let Some(list) = self.allow_apps.as_deref() else {
            return false;
        };
        let target = process_or_title.trim().to_ascii_lowercase();
        list.iter().any(|entry| {
            let entry = entry.trim().to_ascii_lowercase();
            entry == "*" || (!target.is_empty() && target.contains(&entry))
        })
    }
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

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, Hash, Default)]
#[serde(rename_all = "lowercase")]
pub enum WebSearchEngine {
    #[default]
    Auto,
    Juejin,
    Csdn,
    Mwmbl,
    Github,
    #[serde(rename = "github_issues")]
    GithubIssues,
    Stackoverflow,
    Crates,
    Npm,
    Pypi,
    Tavily,
    Bocha,
    Brave,
    Serper,
    Exa,
    Searxng,
}

impl<'de> Deserialize<'de> for WebSearchEngine {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        // Removed keyless engines (and unknown future values) migrate to Auto so existing
        // settings files keep loading instead of failing the whole config.
        Ok(Self::parse_name(&raw).unwrap_or(Self::Auto))
    }
}

impl WebSearchEngine {
    /// Strict parser for user/tool input; unlike settings deserialization, unknown names fail.
    pub fn parse_name(raw: &str) -> Option<Self> {
        Some(match raw.trim().to_ascii_lowercase().as_str() {
            "auto" => Self::Auto,
            "juejin" => Self::Juejin,
            "csdn" => Self::Csdn,
            "mwmbl" => Self::Mwmbl,
            "github" => Self::Github,
            "github_issues" => Self::GithubIssues,
            "stackoverflow" => Self::Stackoverflow,
            "crates" => Self::Crates,
            "npm" => Self::Npm,
            "pypi" => Self::Pypi,
            "tavily" => Self::Tavily,
            "bocha" => Self::Bocha,
            "brave" => Self::Brave,
            "serper" => Self::Serper,
            "exa" => Self::Exa,
            "searxng" => Self::Searxng,
            _ => return None,
        })
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Juejin => "juejin",
            Self::Csdn => "csdn",
            Self::Mwmbl => "mwmbl",
            Self::Github => "github",
            Self::GithubIssues => "github_issues",
            Self::Stackoverflow => "stackoverflow",
            Self::Crates => "crates",
            Self::Npm => "npm",
            Self::Pypi => "pypi",
            Self::Tavily => "tavily",
            Self::Bocha => "bocha",
            Self::Brave => "brave",
            Self::Serper => "serper",
            Self::Exa => "exa",
            Self::Searxng => "searxng",
        }
    }

    pub const CONFIGURED: &[Self] = &[
        Self::Tavily,
        Self::Bocha,
        Self::Brave,
        Self::Serper,
        Self::Exa,
        Self::Searxng,
    ];
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct WebSearchSettings {
    /// Whether built-in `web_search` and `web_fetch` tools are enabled (default: true).
    pub enabled: Option<bool>,
    /// Preferred search engine (`auto` prioritizes configured services, then routes to keyless sources).
    pub engine: Option<WebSearchEngine>,
    /// Optional custom SearXNG instance URL (e.g. `https://search.example.com`).
    pub searxng_url: Option<String>,
    /// Whether to automatically fall back to other available engines on failure (default: true).
    pub fallback_enabled: Option<bool>,
    /// Total search budget or fetch request timeout in seconds (default: 15, clamped 3..=60).
    pub timeout_secs: Option<u64>,
    /// Optional proxy URL override (e.g. `http://127.0.0.1:7890`); omit to use system proxy.
    pub proxy_url: Option<String>,
    /// Sources the user explicitly disabled; skipped in automatic and fallback dispatch.
    pub disabled_engines: Option<Vec<WebSearchEngine>>,
    /// Preferred source order placed ahead of the default fallback order.
    pub priority_engines: Option<Vec<WebSearchEngine>>,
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

    pub fn disabled_engine_list(&self) -> Vec<WebSearchEngine> {
        let mut result = Vec::new();
        for engine in self.disabled_engines.as_deref().unwrap_or_default() {
            if *engine != WebSearchEngine::Auto && !result.contains(engine) {
                result.push(*engine);
            }
        }
        result
    }

    pub fn priority_engine_list(&self) -> Vec<WebSearchEngine> {
        let mut result = Vec::new();
        for engine in self.priority_engines.as_deref().unwrap_or_default() {
            if *engine != WebSearchEngine::Auto && !result.contains(engine) {
                result.push(*engine);
            }
        }
        result
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SmartContextMode {
    #[default]
    Auto,
    Economy,
    Full,
    Off,
}

/// A user policy for local result storage. Project settings cannot opt in or change it.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SmartContextSettings {
    pub mode: SmartContextMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bash: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grep: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_fetch: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_cache_mb: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retention_days: Option<u32>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EditMode {
    #[default]
    Auto,
    Exact,
    Snapshot,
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
    pub smart_context: Option<SmartContextSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edit_mode: Option<EditMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostics_after_edit: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_structure: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_structure_index: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_refactor: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_loop: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coding_mcp_hints: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_advisor: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_graph: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_debug: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub team_coordination: Option<bool>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub model_edit_modes: HashMap<String, EditMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub computer_use: Option<ComputerUseSettings>,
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
    /// Maximum combined byte size (in bytes) of discovered AGENTS.md instruction files (0 disables discovery).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_doc_max_bytes: Option<usize>,
    /// Additional fallback instruction filenames checked after AGENTS.override.md / AGENTS.md (default: ["CLAUDE.md"]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_doc_fallback_filenames: Option<Vec<String>>,
    /// Whether to also load Codex global instructions from $CODEX_HOME / ~/.codex (default: true).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enable_codex_global_guidance: Option<bool>,
    /// Preserves unknown fields from native Pi (extensions, packages, etc.)
    #[serde(flatten)]
    pub unknown_fields: HashMap<String, serde_json::Value>,
}

impl PiSettings {
    pub(crate) fn computer_input_mode(&self) -> ComputerUseInputMode {
        self.computer_use.as_ref().map_or(
            ComputerUseInputMode::Auto,
            ComputerUseSettings::effective_input_mode,
        )
    }

    pub(crate) fn computer_approval_policy(&self) -> ComputerUseApprovalPolicy {
        self.computer_use.as_ref().map_or(
            ComputerUseApprovalPolicy::AskOnce,
            ComputerUseSettings::effective_approval_policy,
        )
    }

    pub(crate) fn computer_allows_all_apps(&self) -> bool {
        self.computer_approval_policy() == ComputerUseApprovalPolicy::AllowAll
            || self
                .computer_use
                .as_ref()
                .is_some_and(|s| s.allows_app("*"))
    }

    pub(crate) fn computer_emergency_hotkey(&self) -> Option<String> {
        self.computer_use
            .as_ref()
            .and_then(|s| s.emergency_hotkey.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    }

    pub(crate) fn allows_computer_screenshots(&self) -> bool {
        self.computer_use.as_ref().and_then(|s| s.screenshots)
            != Some(ComputerUseScreenshots::Never)
    }

    /// 只检查设置是否允许询问和继续采样，不能代替本次窗口的两项授权。
    pub(crate) fn allows_computer_sampling(&self) -> bool {
        self.allows_computer_screenshots()
            && self
                .computer_use
                .as_ref()
                .and_then(|s| s.continuous_observation)
                != Some(ComputerUseObservation::Never)
            && self.default_tools.as_ref().is_none_or(|tools| {
                tools
                    .iter()
                    .any(|name| name.trim().eq_ignore_ascii_case("computer_observe"))
            })
    }

    pub(crate) fn snapshot_edits(&self, provider: &str, model: &str) -> bool {
        match self.edit_mode.unwrap_or_default() {
            EditMode::Exact => false,
            EditMode::Snapshot => true,
            // 仅显式配置的模型使用快照；没有真实对照数据时保留原有编辑协议。
            EditMode::Auto => {
                self.model_edit_modes.get(&format!("{provider}/{model}"))
                    == Some(&EditMode::Snapshot)
            }
        }
    }
    pub fn effective_bash_auto_background_secs(&self) -> u64 {
        self.bash_auto_background_secs.unwrap_or(60).min(600)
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
    let content = read_settings_text(path)?;
    let mut settings: PiSettings = serde_json::from_str(settings_json(&content))?;
    settings.unknown_fields.remove("usageBudget");
    Ok(settings)
}

fn read_settings_text(path: &Path) -> AppResult<String> {
    match std::fs::read_to_string(path) {
        Ok(content) => Ok(content),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(error.into()),
    }
}

fn settings_json(content: &str) -> &str {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    if content.trim().is_empty() {
        "{}"
    } else {
        content
    }
}

/// 在跨进程锁内合并全局设置。锁文件独立于会被原子替换的设置文件。
pub(crate) fn update_global_settings(
    path: &Path,
    make_patch: impl FnOnce(&PiSettings) -> serde_json::Value,
) -> AppResult<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent)?;
    let lock_file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(parent.join(".settings.lock"))?;
    lock_file.lock()?;

    let content = read_settings_text(path)?;
    let json = settings_json(&content);
    let mut current: PiSettings = serde_json::from_str(json)?;
    current.unknown_fields.remove("usageBudget");
    let mut document: serde_json::Value = serde_json::from_str(json)?;
    if !document.is_object() {
        return Err(crate::error::AppError::Config(
            "Global settings must be a JSON object".into(),
        ));
    }

    let patch = make_patch(&current);
    let fields = patch.as_object().ok_or_else(|| {
        crate::error::AppError::InvalidArg("Settings patch must be a JSON object".into())
    })?;
    if fields.is_empty() {
        return Ok(());
    }
    merge_settings_patch(&mut document, patch);
    document.as_object_mut().unwrap().remove("usageBudget");
    // 校验结果，同时保留其他客户端或更新版本写入的未知字段。
    PiSettings::deserialize(&document)?;
    let json = serde_json::to_vec_pretty(&document)?;
    crate::config::write_file_atomic(path, &json)
}

fn merge_settings_patch(target: &mut serde_json::Value, patch: serde_json::Value) {
    use serde_json::Value;
    let Value::Object(fields) = patch else {
        *target = patch;
        return;
    };
    if !target.is_object() {
        *target = Value::Object(Default::default());
    }
    let target = target
        .as_object_mut()
        .expect("target was initialized as an object");
    for (key, value) in fields {
        if value.is_null() {
            target.remove(&key);
        } else {
            merge_settings_patch(target.entry(key).or_insert(Value::Null), value);
        }
    }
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
    // `default_tools`, `shell_path`, `subagent` delegation limits,
    // `edit_mode`, `model_edit_modes`, `diagnostics_after_edit`, `code_structure`, `code_structure_index`, `code_refactor`, `computer_use`, `smart_context`,
    // 验证、MCP 提示、独立审查、关系图、调试、团队协调也只接受全局设置。
    // `default_max_goal_rounds`, `project_doc_max_bytes`, `project_doc_fallback_filenames`, `enable_codex_global_guidance`.
    // Those policies remain governed by global user settings and explicit CLI/runtime flags.
    // `schema`, `timeline`, and `unknown_fields` are likewise taken from global only: `timeline`
    // is a user-level feature toggle and native-Pi extension fields are not merged per project.
    // (See `commands::config_cmd::config_save_settings`, which strips these before a project write.)
    if proj.hide_thinking_block.is_some() {
        merged.hide_thinking_block = proj.hide_thinking_block;
    }
    if let Some(ref c) = proj.compaction {
        let mut base = merged.compaction.unwrap_or_default();
        if c.threshold_percent.is_some() {
            base.threshold_percent = c.threshold_percent;
        }
        if c.keep_recent_tokens.is_some() {
            base.keep_recent_tokens = c.keep_recent_tokens;
        }
        if c.model_provider.is_some() || c.model_id.is_some() {
            base.model_provider = c.model_provider.clone();
            base.model_id = c.model_id.clone();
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

#[cfg(test)]
mod patch_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn legacy_usage_budget_is_removed_on_load_and_next_global_save() {
        let dir = std::env::temp_dir().join(format!("pragent-settings-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        std::fs::write(
            &path,
            r#"{"usageBudget":{"dailyCostUsd":12},"futureSetting":{"enabled":true}}"#,
        )
        .unwrap();

        let loaded = load_settings(&path).unwrap();
        assert!(!loaded.unknown_fields.contains_key("usageBudget"));
        assert!(loaded.unknown_fields.contains_key("futureSetting"));

        update_global_settings(&path, |_| json!({})).unwrap();
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("usageBudget"));
        update_global_settings(&path, |current| {
            assert!(!current.unknown_fields.contains_key("usageBudget"));
            json!({"shellPath": "example-shell"})
        })
        .unwrap();
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(saved.get("usageBudget").is_none());
        assert_eq!(saved["futureSetting"]["enabled"], true);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn global_patches_preserve_unrelated_settings_and_bom_files() {
        let dir = std::env::temp_dir().join(format!("pragent-settings-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        let initial = json!({
            "permissionMode": "readOnly",
            "shellPath": "example-shell",
            "timeline": {"enabled": true, "progressDecimals": 2, "futureFlag": true},
            "extensions": ["example"],
            "customRules": {"selectedWorkspaceFiles": {"other": ["rules.md"]}}
        });
        std::fs::write(&path, format!("\u{feff}{initial}")).unwrap();
        assert!(load_settings(&path)
            .unwrap()
            .unknown_fields
            .contains_key("permissionMode"));

        std::thread::scope(|scope| {
            scope.spawn(|| {
                update_global_settings(&path, |_| {
                    json!({
                        "customRules": {"selectedWorkspaceFiles": {"this": ["AGENTS.md"]}}
                    })
                })
                .unwrap();
            });
            scope.spawn(|| {
                update_global_settings(&path, |_| {
                    json!({
                        "timeline": {"progressDecimals": 3}, "shellPath": null
                    })
                })
                .unwrap();
            });
        });
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            saved,
            json!({
                "permissionMode": "readOnly",
                "timeline": {"enabled": true, "progressDecimals": 3, "futureFlag": true},
                "extensions": ["example"],
                "customRules": {"selectedWorkspaceFiles": {"other": ["rules.md"], "this": ["AGENTS.md"]}}
            })
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn project_compaction_model_overrides_global_route_as_a_pair() {
        let global = PiSettings {
            compaction: Some(CompactionSettings {
                model_provider: Some("global-provider".into()),
                model_id: Some("global-model".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let project = PiSettings {
            compaction: Some(CompactionSettings {
                model_provider: Some("project-provider".into()),
                ..Default::default()
            }),
            ..Default::default()
        };

        let merged = merge_settings(&global, Some(&project));
        let compaction = merged.compaction.unwrap();
        assert_eq!(
            compaction.model_provider.as_deref(),
            Some("project-provider")
        );
        assert_eq!(compaction.model_id, None);
    }

    #[test]
    fn snapshot_edits_require_user_opt_in_and_respect_global_override() {
        let mut global = PiSettings::default();
        let project: PiSettings = serde_json::from_value(json!({
            "editMode":"snapshot", "modelEditModes":{"local/a":"snapshot"}, "diagnosticsAfterEdit":true,
            "codeStructure":true, "codeStructureIndex":true, "codeRefactor":true,
            "verificationLoop":true, "codingMcpHints":true, "codeAdvisor":true,
            "codeGraph":true, "codeDebug":true, "teamCoordination":true
        }))
        .unwrap();
        let merged = merge_settings(&global, Some(&project));
        assert!(!merged.snapshot_edits("local", "a"));
        assert_eq!(merged.diagnostics_after_edit, None);
        assert_eq!(merged.code_structure, None);
        assert_eq!(merged.code_structure_index, None);
        assert_eq!(merged.code_refactor, None);
        assert_eq!(merged.verification_loop, None);
        assert_eq!(merged.coding_mcp_hints, None);
        assert_eq!(merged.code_advisor, None);
        assert_eq!(merged.code_graph, None);
        assert_eq!(merged.code_debug, None);
        assert_eq!(merged.team_coordination, None);
        global.model_edit_modes = project.model_edit_modes.clone();
        assert!(global.snapshot_edits("local", "a"));
        assert!(!global.snapshot_edits("another", "a"));
        global.edit_mode = Some(EditMode::Exact);
        assert!(!merge_settings(&global, Some(&project)).snapshot_edits("local", "a"));
        global.edit_mode = Some(EditMode::Snapshot);
        assert!(global.snapshot_edits("local", "b"));
        assert_eq!(
            serde_json::to_value(global).unwrap()["editMode"],
            "snapshot"
        );
    }

    #[test]
    fn computer_use_round_trips_and_project_cannot_override_it() {
        let global: PiSettings = serde_json::from_value(json!({
            "computerUse": {"modelProvider": "local", "modelId": "vision"}
        }))
        .unwrap();
        assert_eq!(
            global.computer_use.as_ref().unwrap().trimmed_route(),
            ("local", "vision")
        );
        let serialized = serde_json::to_value(&global).unwrap();
        assert_eq!(
            serialized["computerUse"],
            json!({"modelProvider": "local", "modelId": "vision"})
        );
        let standard: PiSettings = serde_json::from_value(json!({
            "computerUse": {"mode": "standard"}
        }))
        .unwrap();
        let project: PiSettings = serde_json::from_value(json!({
            "computerUse": {"mode": "auto", "modelProvider": "other", "modelId": "other-model"}
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(merge_settings(&standard, Some(&project))).unwrap()["computerUse"],
            json!({"mode": "standard"})
        );
        let merged = merge_settings(&global, Some(&project));
        assert_eq!(
            merged.computer_use.unwrap().trimmed_route(),
            ("local", "vision")
        );
        let inherited = merge_settings(&PiSettings::default(), Some(&project));
        assert!(inherited.computer_use.is_none());
    }

    #[test]
    fn computer_use_reset_keeps_the_standard_mode_preference() {
        let dir = std::env::temp_dir().join(format!("pragent-settings-{}", uuid::Uuid::new_v4()));
        let path = dir.join("settings.json");
        let patch =
            |value| update_global_settings(&path, |_| json!({"computerUse": value})).unwrap();
        patch(json!({"modelProvider": "local", "modelId": "vision"}));
        patch(json!({"mode": "standard"}));
        let saved = load_settings(&path).unwrap().computer_use.unwrap();
        assert_eq!(saved.trimmed_route(), ("local", "vision"));
        patch(json!({"modelProvider": null, "modelId": null}));
        let saved = load_settings(&path).unwrap().computer_use.unwrap();
        assert_eq!(saved.trimmed_route(), ("", ""));
        assert_eq!(saved.mode, Some(ComputerUseMode::Standard));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn computer_use_preferences_round_trip_and_project_cannot_override_them() {
        assert_eq!(
            ComputerUseScreenshots::default(),
            ComputerUseScreenshots::OnDemand
        );
        assert_eq!(
            ComputerUseObservation::default(),
            ComputerUseObservation::Ask
        );
        let legacy: PiSettings = serde_json::from_value(json!({
            "computerUse": {"modelProvider": "local", "modelId": "vision"}
        }))
        .unwrap();
        let legacy_settings = legacy.computer_use.as_ref().unwrap();
        assert_eq!(legacy_settings.enabled, None);
        assert!(legacy_settings.is_enabled());
        let disabled: PiSettings = serde_json::from_value(json!({
            "computerUse": { "enabled": false }
        }))
        .unwrap();
        assert!(!disabled.computer_use.as_ref().unwrap().is_enabled());
        assert_eq!(legacy_settings.screenshots, None);
        assert_eq!(legacy_settings.continuous_observation, None);
        assert_eq!(
            serde_json::to_value(&legacy).unwrap()["computerUse"],
            json!({"modelProvider": "local", "modelId": "vision"})
        );
        let global: PiSettings = serde_json::from_value(json!({
            "computerUse": {
                "mode": "standard",
                "screenshots": "never",
                "continuousObservation": "never"
            }
        }))
        .unwrap();
        let saved = global.computer_use.as_ref().unwrap();
        assert_eq!(saved.screenshots, Some(ComputerUseScreenshots::Never));
        assert_eq!(
            saved.continuous_observation,
            Some(ComputerUseObservation::Never)
        );
        assert_eq!(
            serde_json::to_value(&global).unwrap()["computerUse"],
            json!({"mode": "standard", "screenshots": "never", "continuousObservation": "never"})
        );
        let project: PiSettings = serde_json::from_value(json!({
            "computerUse": {"screenshots": "onDemand", "continuousObservation": "ask"}
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(merge_settings(&global, Some(&project))).unwrap()["computerUse"],
            json!({"mode": "standard", "screenshots": "never", "continuousObservation": "never"})
        );
        assert!(merge_settings(&PiSettings::default(), Some(&project))
            .computer_use
            .is_none());
    }

    #[test]
    fn computer_use_reset_model_keeps_other_preferences() {
        let dir = std::env::temp_dir().join(format!("pragent-settings-{}", uuid::Uuid::new_v4()));
        let path = dir.join("settings.json");
        let patch =
            |value| update_global_settings(&path, |_| json!({"computerUse": value})).unwrap();
        patch(json!({
            "mode": "standard",
            "modelProvider": "local",
            "modelId": "vision",
            "screenshots": "onDemand",
            "continuousObservation": "never"
        }));
        patch(json!({"modelProvider": null, "modelId": null}));
        let saved = load_settings(&path).unwrap().computer_use.unwrap();
        assert_eq!(saved.trimmed_route(), ("", ""));
        assert_eq!(saved.mode, Some(ComputerUseMode::Standard));
        assert_eq!(saved.screenshots, Some(ComputerUseScreenshots::OnDemand));
        assert_eq!(
            saved.continuous_observation,
            Some(ComputerUseObservation::Never)
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn removed_web_search_engines_deserialize_as_auto() {
        for legacy in [
            "bing",
            "duckduckgo",
            "yahoo",
            "baidu",
            "sogou",
            "mojeek",
            "startpage",
        ] {
            let settings: PiSettings =
                serde_json::from_value(json!({"webSearch": {"engine": legacy}})).unwrap();
            assert_eq!(
                settings.web_search.unwrap().effective_engine(),
                WebSearchEngine::Auto,
                "{legacy} should migrate to auto"
            );
        }
        let settings: PiSettings =
            serde_json::from_value(json!({"webSearch": {"engine": "mwmbl"}})).unwrap();
        assert_eq!(
            settings.web_search.unwrap().effective_engine(),
            WebSearchEngine::Mwmbl
        );
    }

    #[test]
    fn global_patch_leaves_unreadable_settings_unchanged() {
        let dir = std::env::temp_dir().join(format!("pragent-settings-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        let malformed = br#"{"permissionMode":"readOnly","timeline": "#;
        std::fs::write(&path, malformed).unwrap();
        assert!(update_global_settings(&path, |_| json!({"customRules": {}})).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), malformed);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
