use std::sync::Arc;

use serde_json::Value;
use tauri::ipc::Channel;
use tauri::State;

use crate::error::AppResult;
use crate::terminal::pty::{TerminalEvent, TerminalManager};
use crate::workspace::remote::{
    RemoteWorkspaceConnection, RemoteWorkspaceManager, SshWorkspace, WorkspaceAgentEvent,
    WorkspaceAgentStatus, WorkspaceQuery, WslWorkspace,
};

#[tauri::command]
pub async fn remote_workspace_connect_wsl(
    manager: State<'_, RemoteWorkspaceManager>,
    target: WslWorkspace,
) -> AppResult<RemoteWorkspaceConnection> {
    manager.connect_wsl(target).await
}

#[tauri::command]
pub async fn remote_workspace_connect_ssh(
    manager: State<'_, RemoteWorkspaceManager>,
    target: SshWorkspace,
) -> AppResult<RemoteWorkspaceConnection> {
    manager.connect_ssh(target).await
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

#[tauri::command]
pub async fn remote_workspace_prompt(
    manager: State<'_, RemoteWorkspaceManager>,
    connection_id: String,
    message: String,
    on_event: Channel<WorkspaceAgentEvent>,
) -> AppResult<WorkspaceAgentStatus> {
    manager
        .prompt(&connection_id, message, |event| {
            on_event
                .send(event)
                .map_err(|_| crate::error::AppError::Aborted)
        })
        .await
}

#[tauri::command]
pub async fn remote_workspace_stop_prompt(
    manager: State<'_, RemoteWorkspaceManager>,
    connection_id: String,
) -> AppResult<()> {
    manager.stop_prompt(&connection_id).await
}

#[tauri::command]
pub async fn remote_workspace_terminal(
    manager: State<'_, RemoteWorkspaceManager>,
    terminals: State<'_, Arc<TerminalManager>>,
    connection_id: String,
    cols: u16,
    rows: u16,
    on_data: Channel<TerminalEvent>,
) -> AppResult<super::terminal_cmd::TerminalSpawned> {
    let (command, shell_name, cancelled, launch_guard) =
        manager.terminal_command(&connection_id).await?;
    let term_mgr = Arc::clone(terminals.inner());
    let exit = tokio_util::sync::CancellationToken::new();
    let observed_exit = exit.clone();
    let channel = Channel::new(move |body: tauri::ipc::InvokeResponseBody| {
        let event = body.deserialize::<TerminalEvent>()?;
        if matches!(event, TerminalEvent::Exit { .. }) {
            observed_exit.cancel();
        }
        on_data.send(event)
    });
    let spawn_mgr = Arc::clone(&term_mgr);
    let (terminal_id, shell_name) = tauri::async_runtime::spawn_blocking(move || {
        spawn_mgr.spawn_command(command, shell_name, cols, rows, channel)
    })
    .await
    .map_err(|error| crate::error::AppError::Terminal(error.to_string()))??;
    let id = terminal_id.clone();
    tauri::async_runtime::spawn(async move {
        let _launch_guard = launch_guard;
        tokio::select! {
            _ = cancelled.cancelled() => {
                let _ = tauri::async_runtime::spawn_blocking(move || term_mgr.kill(&id)).await;
            }
            _ = exit.cancelled() => {}
        }
    });
    Ok(super::terminal_cmd::TerminalSpawned {
        terminal_id,
        shell_name,
    })
}
