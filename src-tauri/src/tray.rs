use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

use crate::config::paths::PiPaths;
use crate::config::ui_prefs::load_ui_prefs;

const TRAY_ID: &str = "pragent-tray";
const MENU_SHOW_ID: &str = "tray-show";
const MENU_QUIT_ID: &str = "tray-quit";

/// Shared flag distinguishing a window-close-to-tray from an explicit Quit or update relaunch.
pub struct TrayExitState(pub Arc<AtomicBool>);

pub fn tray_labels(locale: &str) -> (&'static str, &'static str) {
    if locale.eq_ignore_ascii_case("en") {
        ("Show Window", "Quit PRAgent")
    } else {
        ("显示主窗口", "退出 PRAgent")
    }
}

pub fn build_tray_menu(app: &AppHandle, locale: &str) -> tauri::Result<Menu<tauri::Wry>> {
    let (show_label, quit_label) = tray_labels(locale);
    let show_item = MenuItem::with_id(app, MENU_SHOW_ID, show_label, true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT_ID, quit_label, true, None::<&str>)?;
    Menu::with_items(app, &[&show_item, &separator, &quit_item])
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn mark_exit_requested(app: &AppHandle) {
    if let Some(state) = app.try_state::<TrayExitState>() {
        state.0.store(true, Ordering::SeqCst);
    }
}

pub fn request_app_quit(app: &AppHandle) {
    mark_exit_requested(app);
    app.exit(0);
}

pub fn refresh_tray_locale(app: &AppHandle, locale: &str) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    if let Ok(menu) = build_tray_menu(app, locale) {
        let _ = tray.set_menu(Some(menu));
    }
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let locale = load_ui_prefs(&PiPaths::resolve().ui_prefs_path())
        .map(|p| p.locale)
        .unwrap_or_else(|_| "zh-CN".to_string());
    let menu = build_tray_menu(app, &locale)?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("PRAgent")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            MENU_SHOW_ID => show_main_window(app),
            MENU_QUIT_ID => request_app_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                }
            ) {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_labels_match_locale() {
        assert_eq!(tray_labels("zh-CN"), ("显示主窗口", "退出 PRAgent"));
        assert_eq!(tray_labels("en"), ("Show Window", "Quit PRAgent"));
    }
}
