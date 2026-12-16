//! 插件相关的 Tauri 命令。所有文件操作都在 Rust 侧完成，前端只传来源路径/ID。

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Value;
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::plugins::{PluginInfo, PluginInvokeResult, PluginManager};

async fn with_plugin_manager<T: Send + 'static>(
    manager: State<'_, Arc<PluginManager>>,
    operation: impl FnOnce(&PluginManager) -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    let manager = Arc::clone(manager.inner());
    tokio::task::spawn_blocking(move || operation(&manager))
        .await
        .map_err(|error| AppError::Internal(error.to_string()))?
}

/// 读取并校验一个本地插件目录，返回 manifest 扁平字段与安装确认用摘要。
#[tauri::command]
pub(crate) async fn plugin_inspect(
    manager: State<'_, Arc<PluginManager>>,
    source: String,
) -> AppResult<PluginInfo> {
    with_plugin_manager(manager, move |manager| manager.inspect(&source)).await
}

/// 安装插件。`expectedDigest` 必须来自 `plugin_inspect`，绑定同一份文件字节。
#[tauri::command]
pub(crate) async fn plugin_install(
    manager: State<'_, Arc<PluginManager>>,
    source: String,
    expected_digest: String,
) -> AppResult<PluginInfo> {
    with_plugin_manager(manager, move |manager| {
        manager.install(&source, &expected_digest)
    })
    .await
}

#[tauri::command]
pub(crate) async fn plugin_list(
    manager: State<'_, Arc<PluginManager>>,
) -> AppResult<Vec<PluginInfo>> {
    with_plugin_manager(manager, PluginManager::list).await
}

#[tauri::command]
pub(crate) async fn plugin_set_enabled(
    manager: State<'_, Arc<PluginManager>>,
    id: String,
    enabled: bool,
) -> AppResult<PluginInfo> {
    with_plugin_manager(manager, move |manager| manager.set_enabled(&id, enabled)).await
}

#[tauri::command]
pub(crate) async fn plugin_uninstall(
    manager: State<'_, Arc<PluginManager>>,
    id: String,
) -> AppResult<()> {
    with_plugin_manager(manager, move |manager| manager.uninstall(&id)).await
}

#[tauri::command]
pub(crate) async fn plugin_link_development(
    manager: State<'_, Arc<PluginManager>>,
    source: String,
    expected_digest: String,
) -> AppResult<PluginInfo> {
    with_plugin_manager(manager, move |manager| {
        manager.link_development(&source, &expected_digest)
    })
    .await
}

#[tauri::command]
pub(crate) async fn plugin_list_development(
    manager: State<'_, Arc<PluginManager>>,
) -> AppResult<Vec<PluginInfo>> {
    with_plugin_manager(manager, PluginManager::list_development).await
}

#[tauri::command]
pub(crate) async fn plugin_refresh_development(
    manager: State<'_, Arc<PluginManager>>,
    id: String,
) -> AppResult<PluginInfo> {
    with_plugin_manager(manager, move |manager| manager.refresh_development(&id)).await
}

/// 调用插件命令。参数 `args` 是原始文本，`inputs` 只允许字符串键值。
#[tauri::command]
pub(crate) async fn plugin_invoke(
    manager: State<'_, Arc<PluginManager>>,
    id: String,
    command: String,
    args: String,
    inputs: HashMap<String, String>,
    session_id: Option<String>,
) -> AppResult<PluginInvokeResult> {
    manager
        .invoke(&id, &command, &args, inputs, session_id)
        .await
}

#[tauri::command]
pub(crate) async fn plugin_ui_state(
    manager: State<'_, Arc<PluginManager>>,
    plugin_id: String,
    panel_id: String,
    session_id: Option<String>,
) -> AppResult<Option<Value>> {
    Ok(manager.ui_state(&plugin_id, &panel_id, session_id.as_deref().unwrap_or("")))
}

#[tauri::command]
pub(crate) async fn plugin_ui_call(
    manager: State<'_, Arc<PluginManager>>,
    plugin_id: String,
    session_id: String,
    method: String,
    params: Option<Value>,
) -> AppResult<Value> {
    manager
        .ui_call(
            &plugin_id,
            &session_id,
            &method,
            params.unwrap_or(Value::Null),
        )
        .await
}
