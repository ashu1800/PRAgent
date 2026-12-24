use std::collections::BTreeMap;
use std::sync::Arc;

use tauri::State;

use crate::agent::state::AppRuntimeState;
use crate::config::paths::PiPaths;
use crate::error::{AppError, AppResult};
use crate::mcp::project::{self, ProjectMcpStatus};
use crate::mcp::{
    McpNotification, McpPromptGet, McpPromptPage, McpResourcePage, McpResourceRead,
    McpServerConfig, McpState, McpToolExposure,
};

#[tauri::command]
pub(crate) async fn mcp_project_status(cwd: String) -> AppResult<ProjectMcpStatus> {
    project::status(&PiPaths::resolve(), std::path::Path::new(&cwd))
}

#[tauri::command]
pub(crate) async fn mcp_set_project_approval(
    cwd: String,
    expected_revision: Option<String>,
    approved: bool,
) -> AppResult<ProjectMcpStatus> {
    project::set_approval(
        &PiPaths::resolve(),
        std::path::Path::new(&cwd),
        expected_revision.as_deref(),
        approved,
    )
}

#[tauri::command]
pub async fn mcp_get_state(state: State<'_, Arc<AppRuntimeState>>) -> AppResult<McpState> {
    state.mcp.snapshot().await
}

#[tauri::command]
pub async fn mcp_list_resources(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
    templates: bool,
    cursor: Option<String>,
) -> AppResult<McpResourcePage> {
    state
        .mcp
        .list_resources(&id, templates, cursor.as_deref())
        .await
        .map_err(AppError::Tool)
}

#[tauri::command]
pub async fn mcp_read_resource(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
    uri: String,
) -> AppResult<McpResourceRead> {
    state
        .mcp
        .read_resource(&id, &uri)
        .await
        .map_err(AppError::Tool)
}

#[tauri::command]
pub async fn mcp_list_prompts(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
    cursor: Option<String>,
) -> AppResult<McpPromptPage> {
    state
        .mcp
        .list_prompts(&id, cursor.as_deref())
        .await
        .map_err(AppError::Tool)
}

#[tauri::command]
pub async fn mcp_get_prompt(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
    name: String,
    arguments: Option<BTreeMap<String, String>>,
) -> AppResult<McpPromptGet> {
    state
        .mcp
        .get_prompt(&id, &name, arguments.unwrap_or_default())
        .await
        .map_err(AppError::Tool)
}

#[tauri::command]
pub async fn mcp_subscribe_resource(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
    uri: String,
) -> AppResult<()> {
    state
        .mcp
        .subscribe_resource(&id, &uri)
        .await
        .map_err(AppError::Tool)
}

#[tauri::command]
pub async fn mcp_unsubscribe_resource(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
    uri: String,
) -> AppResult<()> {
    state
        .mcp
        .unsubscribe_resource(&id, &uri)
        .await
        .map_err(AppError::Tool)
}

#[tauri::command]
pub async fn mcp_subscribed_resources(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
) -> AppResult<Vec<String>> {
    state
        .mcp
        .subscribed_resources(&id)
        .await
        .map_err(AppError::Tool)
}

#[tauri::command]
pub fn mcp_drain_notifications(
    state: State<'_, Arc<AppRuntimeState>>,
    id: Option<String>,
) -> Vec<McpNotification> {
    state.mcp.drain_notifications(id.as_deref())
}

#[tauri::command]
pub async fn mcp_read_app_preview(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
    tool_name: String,
    uri: String,
) -> AppResult<String> {
    state
        .mcp
        .read_app_preview(&id, &tool_name, &uri)
        .await
        .map_err(AppError::Tool)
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
pub async fn mcp_set_tool_exposure(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
    tool_name: String,
    exposure: Option<McpToolExposure>,
) -> AppResult<McpState> {
    state
        .mcp
        .set_tool_exposure(&id, &tool_name, exposure)
        .await?;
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

#[tauri::command]
pub async fn mcp_oauth_login(
    app: tauri::AppHandle,
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
) -> AppResult<McpState> {
    use tauri_plugin_opener::OpenerExt;
    state
        .mcp
        .oauth_login(&id, |url| {
            app.opener()
                .open_url(url.as_str(), None::<&str>)
                .map_err(|_| {
                    AppError::Config("Could not open the MCP OAuth authorization page".into())
                })
        })
        .await?;
    state.mcp.snapshot().await
}

#[tauri::command]
pub async fn mcp_oauth_logout(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
) -> AppResult<McpState> {
    state.mcp.oauth_logout(&id).await?;
    state.mcp.snapshot().await
}

#[tauri::command]
pub async fn mcp_set_oauth_client_secret(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
    expected_revision: String,
    secret: Option<String>,
) -> AppResult<McpState> {
    state
        .mcp
        .set_oauth_client_secret(&id, &expected_revision, secret)
        .await?;
    state.mcp.snapshot().await
}
