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
    pub max_depth: Option<u32>,
    pub max_active_subagents: Option<u32>,
    pub model_selection: Option<bool>,
}

impl SubagentSettings {
    pub fn is_enabled(&self) -> bool {
        self.enabled.unwrap_or(true)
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
}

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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compaction: Option<CompactionSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry: Option<RetrySettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent: Option<SubagentSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_max_goal_rounds: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>, // "full" | "confirm" | "readOnly"
    /// Preserves unknown fields from native Pi (extensions, packages, etc.)
    #[serde(flatten)]
    pub unknown_fields: HashMap<String, serde_json::Value>,
}

pub fn load_settings(path: &Path) -> AppResult<PiSettings> {
    if !path.exists() {
        return Ok(PiSettings::default());
    }
    let content = std::fs::read_to_string(path)?;
    if content.trim().is_empty() {
        return Ok(PiSettings::default());
    }
    Ok(serde_json::from_str(&content)?)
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
    // Security invariant: untrusted project `.pragent/settings.json` must NOT override
    // `default_tools`, `permission_mode`, `shell_path`, or `subagent` delegation limits.
    // Those policies remain governed by global user settings and explicit CLI/runtime flags.
    if proj.default_max_goal_rounds.is_some() {
        merged.default_max_goal_rounds = proj.default_max_goal_rounds;
    }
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
