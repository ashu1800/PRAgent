use serde_json::Value;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

pub const WINDOW_LABEL: &str = "computer-use-status";
const EVENT_NAME: &str = "computer-use://status";
const WINDOW_WIDTH: u32 = 820;
const WINDOW_HEIGHT: u32 = 58;

fn ensure_window(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        return Some(window);
    }
    WebviewWindowBuilder::new(
        app,
        WINDOW_LABEL,
        WebviewUrl::App("index.html?view=computer-use-status".into()),
    )
    .title("Computer Use")
    .inner_size(WINDOW_WIDTH as f64, WINDOW_HEIGHT as f64)
    .visible(false)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(false)
    .skip_taskbar(true)
    .always_on_top(true)
    .focused(false)
    .build()
    .ok()
}

fn place_window(window: &WebviewWindow) {
    let Ok(Some(monitor)) = window.current_monitor() else {
        return;
    };
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let width = (WINDOW_WIDTH as f64 * scale) as i32;
    let height = (WINDOW_HEIGHT as f64 * scale) as i32;
    let x = area.position.x + ((area.size.width as i32 - width) / 2).max(8);
    let y = area.position.y + 8;
    let _ = window.set_position(PhysicalPosition::new(x, y));
    let _ = window.set_size(PhysicalSize::new(width as u32, height as u32));
}

#[tauri::command]
pub async fn computer_use_overlay_update(app: AppHandle, payload: Value) {
    let ended = payload.get("phase").and_then(Value::as_str) == Some("ended");
    let Some(window) = ensure_window(&app) else {
        return;
    };
    let _ = window.emit(EVENT_NAME, payload);
    if ended {
        let _ = window.hide();
        return;
    }
    place_window(&window);
    let _ = window.show();
}

#[tauri::command]
pub async fn computer_use_overlay_hide(app: AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.hide();
    }
}
