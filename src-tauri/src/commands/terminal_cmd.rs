use std::path::PathBuf;
use std::sync::Arc;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::State;

use crate::config::paths::PiPaths;
use crate::config::settings::load_settings;
use crate::error::AppResult;
use crate::terminal::pty::{TerminalEvent, TerminalManager};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSpawned {
    pub terminal_id: String,
    pub shell_name: String,
}

#[tauri::command]
pub async fn terminal_spawn(
    term_mgr: State<'_, Arc<TerminalManager>>,
    cwd: String,
    cols: u16,
    rows: u16,
    on_data: Channel<TerminalEvent>,
) -> AppResult<TerminalSpawned> {
    let paths = PiPaths::resolve();
    let settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
    let (terminal_id, shell_name) = term_mgr.spawn(
        &PathBuf::from(cwd),
        cols,
        rows,
        settings.shell_path.as_deref(),
        on_data,
    )?;
    Ok(TerminalSpawned {
        terminal_id,
        shell_name,
    })
}

#[tauri::command]
pub async fn terminal_write(
    term_mgr: State<'_, Arc<TerminalManager>>,
    terminal_id: String,
    data: String,
) -> AppResult<()> {
    term_mgr.write(&terminal_id, &data)
}

#[tauri::command]
pub async fn terminal_resize(
    term_mgr: State<'_, Arc<TerminalManager>>,
    terminal_id: String,
    cols: u16,
    rows: u16,
) -> AppResult<()> {
    term_mgr.resize(&terminal_id, cols, rows)
}

#[tauri::command]
pub async fn terminal_kill(
    term_mgr: State<'_, Arc<TerminalManager>>,
    terminal_id: String,
) -> AppResult<()> {
    term_mgr.kill(&terminal_id)
}
