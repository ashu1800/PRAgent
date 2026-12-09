use tauri::{AppHandle, Emitter, Manager};

use crate::notifications::{
    self, DesktopNotification, DesktopNotificationState, NOTIFICATION_OPEN_EVENT,
    NOTIFICATION_WINDOW_LABEL,
};

// Notification commands must stay `async` so their body runs on the async runtime instead
// of the Windows IPC callback on the main thread. `layout_and_show` may lazily build the
// notification webview, and Tauri documents that `WebviewWindowBuilder::build` deadlocks on
// Windows when it is called from a synchronous command or event handler. Making these
// commands async keeps window creation off the main thread's IPC callback.

#[tauri::command]
pub async fn desktop_notification_push(
    app: AppHandle,
    state: tauri::State<'_, DesktopNotificationState>,
    notification: DesktopNotification,
) -> Result<(), String> {
    // A freshly created webview has not called `desktop_notification_ready` yet.
    if app.get_webview_window(NOTIFICATION_WINDOW_LABEL).is_none() {
        state.reset_ready();
    }
    let queue = state.push(notification);
    let ready = state.is_ready();
    notifications::layout_and_show(&app, queue.len(), ready);
    if ready {
        notifications::sync(&app, &queue);
    }
    Ok(())
}

#[tauri::command]
pub async fn desktop_notification_ready(
    app: AppHandle,
    state: tauri::State<'_, DesktopNotificationState>,
) -> Result<Vec<DesktopNotification>, String> {
    let queue = state.mark_ready_and_take();
    if !queue.is_empty() {
        notifications::layout_and_show(&app, queue.len(), true);
    }
    Ok(queue)
}

#[tauri::command]
pub async fn desktop_notification_dismiss(
    app: AppHandle,
    state: tauri::State<'_, DesktopNotificationState>,
    id: u64,
) -> Result<(), String> {
    let queue = state.dismiss(id);
    notifications::layout_and_show(&app, queue.len(), !queue.is_empty());
    notifications::sync(&app, &queue);
    Ok(())
}

#[tauri::command]
pub async fn desktop_notification_open(
    app: AppHandle,
    state: tauri::State<'_, DesktopNotificationState>,
    session_path: String,
) -> Result<(), String> {
    state.clear();
    if let Some(window) = app.get_webview_window(NOTIFICATION_WINDOW_LABEL) {
        let _ = window.hide();
    }
    notifications::sync(&app, &[]);
    crate::tray::show_main_window(&app);
    let _ = app.emit_to("main", NOTIFICATION_OPEN_EVENT, session_path);
    Ok(())
}
