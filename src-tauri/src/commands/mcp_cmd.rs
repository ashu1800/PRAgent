use std::sync::Arc;

use tauri::State;

use crate::agent::state::AppRuntimeState;
use crate::error::AppResult;
use crate::mcp::{McpServerConfig, McpState};

#[tauri::command]
pub async fn mcp_get_state(state: State<'_, Arc<AppRuntimeState>>) -> AppResult<McpState> {
    state.mcp.snapshot().await
}

#[tauri::command]
pub async fn mcp_save_server(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
    server: McpServerConfig,
) -> AppResult<McpState> {
    state.mcp.upsert_server(&id, server).await?;
    state.mcp.snapshot().await
}

#[tauri::command]
pub async fn mcp_delete_server(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
) -> AppResult<McpState> {
    state.mcp.delete_server(&id).await?;
    state.mcp.snapshot().await
}

#[tauri::command]
pub async fn mcp_restart_all(state: State<'_, Arc<AppRuntimeState>>) -> AppResult<McpState> {
    state.mcp.restart_all().await?;
    state.mcp.snapshot().await
}

#[tauri::command]
pub async fn mcp_restart_server(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
) -> AppResult<McpState> {
    state.mcp.restart_server(&id).await?;
    state.mcp.snapshot().await
}
