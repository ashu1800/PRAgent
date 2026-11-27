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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UiPreferences {
    #[serde(default = "default_locale")]
    pub locale: String, // "zh-CN" | "en"
    pub theme: String,   // "system" | "light" | "dark"
    pub palette: String, // "claude" | "dsh"; missing in old files -> Default ("claude")
    pub font_size: u8,   // 12..17
    pub sidebar_collapsed: bool,
    pub workbench_open: bool,
    pub workbench_width: u32,
    pub active_workbench_tab: String, // "files" | "changes" | "terminal" | "context"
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
    pub hidden_workspaces: Vec<String>,
}

impl Default for UiPreferences {
    fn default() -> Self {
        Self {
            locale: default_locale(),
            theme: "system".to_string(),
            palette: "claude".to_string(),
            font_size: 14,
            sidebar_collapsed: false,
            workbench_open: false,
            workbench_width: 420,
            active_workbench_tab: "files".to_string(),
            group_tool_calls: true,
            last_cwd: None,
            recent_cwds: Vec::new(),
            hotkeys: HashMap::new(),
            pinned_session_ids: Vec::new(),
            archived_session_ids: Vec::new(),
            workspace_aliases: HashMap::new(),
            hidden_workspaces: Vec::new(),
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
