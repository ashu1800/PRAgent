use serde_json::Value;
use tauri::State;

use crate::error::AppResult;
use crate::workspace::remote::{
    RemoteWorkspaceConnection, RemoteWorkspaceManager, WorkspaceQuery, WslWorkspace,
};

#[tauri::command]
pub async fn remote_workspace_connect_wsl(
    manager: State<'_, RemoteWorkspaceManager>,
    target: WslWorkspace,
) -> AppResult<RemoteWorkspaceConnection> {
    manager.connect_wsl(target).await
}

#[tauri::command]
pub async fn remote_workspace_query(
    manager: State<'_, RemoteWorkspaceManager>,
    connection_id: String,
    query: WorkspaceQuery,
) -> AppResult<Value> {
    manager.query(&connection_id, query).await
}

#[tauri::command]
pub async fn remote_workspace_disconnect(
    manager: State<'_, RemoteWorkspaceManager>,
    connection_id: String,
) -> AppResult<()> {
    manager.disconnect(&connection_id).await;
    Ok(())
}
