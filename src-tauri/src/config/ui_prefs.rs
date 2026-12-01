use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::AppResult;

fn default_locale() -> String {
    "zh-CN".to_string()
}

fn default_true() -> bool {
    true
}

fn default_sidebar_width() -> u32 {
    288
}

fn default_motion_mode() -> String {
    "system".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UiPreferences {
    #[serde(default = "default_locale")]
    pub locale: String, // "zh-CN" | "en"
    pub theme: String, // "system" | "light" | "dark"
    pub font_size: u8, // 12..17
    pub sidebar_collapsed: bool,
    #[serde(default = "default_sidebar_width")]
    pub sidebar_width: u32,
    pub workbench_open: bool,
    pub workbench_width: u32,
    pub active_workbench_tab: String, // "files" | "changes" | "terminal" | "context"
    #[serde(default = "default_true")]
    pub session_status_open: bool,
    #[serde(default = "default_true")]
    pub prefer_local_anthropic_fonts: bool,
    #[serde(default)]
    pub font_family_sans: String,
    #[serde(default)]
    pub font_family_mono: String,
    #[serde(default = "default_motion_mode")]
    pub motion_mode: String, // "system" | "reduced"
    #[serde(default = "default_true")]
    pub group_tool_calls: bool,
    pub last_cwd: Option<String>,
    pub recent_cwds: Vec<String>,
    #[serde(default)]
    pub hotkeys: HashMap<String, String>,
    #[serde(default)]
    pub pinned_session_ids: Vec<String>,
    #[serde(default)]
    pub archived_session_ids: Vec<String>,
    #[serde(default)]
    pub workspace_aliases: HashMap<String, String>,
    #[serde(default)]
    pub workspace_order: Vec<String>,
    #[serde(default)]
    pub hidden_workspaces: Vec<String>,
    #[serde(default)]
    pub last_provider: Option<String>,
    #[serde(default)]
    pub last_model_id: Option<String>,
    #[serde(default)]
    pub last_thinking_level: Option<String>,
    #[serde(default = "default_true")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub enable_context_menu: bool,
    #[serde(default = "default_true")]
    pub system_notifications: bool,
}

impl Default for UiPreferences {
    fn default() -> Self {
        Self {
            locale: default_locale(),
            theme: "system".to_string(),
            font_size: 14,
            sidebar_collapsed: false,
            sidebar_width: default_sidebar_width(),
            workbench_open: false,
            workbench_width: 420,
            active_workbench_tab: "files".to_string(),
            session_status_open: true,
            prefer_local_anthropic_fonts: true,
            font_family_sans: String::new(),
            font_family_mono: String::new(),
            motion_mode: default_motion_mode(),
            group_tool_calls: true,
            last_cwd: None,
            recent_cwds: Vec::new(),
            hotkeys: HashMap::new(),
            pinned_session_ids: Vec::new(),
            archived_session_ids: Vec::new(),
            workspace_aliases: HashMap::new(),
            workspace_order: Vec::new(),
            hidden_workspaces: Vec::new(),
            last_provider: None,
            last_model_id: None,
            last_thinking_level: None,
            auto_check_updates: true,
            enable_context_menu: false,
            system_notifications: true,
        }
    }
}

pub fn load_ui_prefs(path: &Path) -> AppResult<UiPreferences> {
    if !path.exists() {
        return Ok(UiPreferences::default());
    }
    let content = std::fs::read_to_string(path)?;
    if content.trim().is_empty() {
        return Ok(UiPreferences::default());
    }
    Ok(serde_json::from_str(&content)?)
}

pub fn save_ui_prefs(path: &Path, prefs: &UiPreferences) -> AppResult<()> {
    let json = serde_json::to_string_pretty(prefs)?;
    crate::config::write_file_atomic(path, json.as_bytes())
}
