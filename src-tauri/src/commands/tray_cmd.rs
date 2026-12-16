use tauri::AppHandle;

use crate::config::ui_prefs::UiPreferences;
use crate::error::AppResult;
use crate::tray::TrayUiState;

#[tauri::command]
pub async fn tray_get_state() -> TrayUiState {
    crate::tray::get_tray_ui_state()
}

#[tauri::command]
pub async fn tray_show_main(app: AppHandle) {
    crate::tray::show_main_window(&app);
}

#[tauri::command]
pub async fn tray_new_session(app: AppHandle) {
    crate::tray::new_session_from_tray(&app);
}

#[tauri::command]
pub async fn tray_toggle_theme(app: AppHandle) -> AppResult<UiPreferences> {
    crate::tray::toggle_theme_from_tray(&app)
}

#[tauri::command]
pub async fn tray_hide_menu(app: AppHandle) {
    crate::tray::hide_tray_menu(&app, false);
}

#[tauri::command]
pub async fn tray_quit_app(app: AppHandle) {
    crate::tray::request_app_quit(&app);
}
