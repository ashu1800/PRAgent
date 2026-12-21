use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, Position, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

use crate::config::paths::PiPaths;
use crate::config::ui_prefs::{load_ui_prefs, save_ui_prefs, UiPreferences};
use crate::error::AppResult;

const TRAY_ID: &str = "pragent-tray";
pub const TRAY_MENU_LABEL: &str = "tray-menu";

// 与 .pragent-tray-root 对齐，包含四周 10px 的透明阴影区。
const TRAY_MENU_WIDTH: f64 = 216.0;
const TRAY_MENU_HEIGHT: f64 = 188.0;
const TRAY_EDGE_MARGIN_PX: i32 = 2;
const TRAY_BLUR_TOGGLE_DEBOUNCE_MS: u64 = 200;

static LAST_MENU_BLUR_HIDE_MS: AtomicU64 = AtomicU64::new(0);

/// Shared flag distinguishing a window-close-to-tray from an explicit Quit or update relaunch.
pub struct TrayExitState(pub Arc<AtomicBool>);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayMenuLabels {
    pub show: &'static str,
    pub new_session: &'static str,
    pub toggle_theme: &'static str,
    pub quit: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayUiState {
    pub locale: String,
    pub theme: String,
    pub labels: TrayMenuLabels,
}

pub fn tray_labels(locale: &str) -> TrayMenuLabels {
    if locale.eq_ignore_ascii_case("en") {
        TrayMenuLabels {
            show: "Show Window",
            new_session: "New Session",
            toggle_theme: "Switch Theme",
            quit: "Quit App",
        }
    } else {
        TrayMenuLabels {
            show: "显示窗口",
            new_session: "新建会话",
            toggle_theme: "切换主题",
            quit: "退出应用",
        }
    }
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn compute_tray_menu_position(
    anchor: PhysicalPosition<f64>,
    work_area: (i32, i32, i32, i32),
    scale_factor: f64,
) -> PhysicalPosition<i32> {
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let menu_w = (TRAY_MENU_WIDTH * scale).round() as i32;
    let menu_h = (TRAY_MENU_HEIGHT * scale).round() as i32;
    let (mx, my, mw, mh) = work_area;
    let gap = (8.0 * scale).round() as i32;
    let margin = (TRAY_EDGE_MARGIN_PX as f64 * scale).round() as i32;

    let x = anchor.x.round() as i32;
    let y = anchor.y.round() as i32;
    let raw_x = x - menu_w / 2;
    let raw_y = if !(mx..mx + mw).contains(&x) && (my..my + mh).contains(&y) {
        // 左右停靠的任务栏按托盘图标纵向居中。
        y - menu_h / 2
    } else if y > my + mh / 2 {
        y - menu_h - gap
    } else {
        y + gap
    };

    let min_x = mx + margin;
    let max_x = (mx + mw - menu_w - margin).max(min_x);
    let min_y = my + margin;
    let max_y = (my + mh - menu_h - margin).max(min_y);

    PhysicalPosition::new(raw_x.clamp(min_x, max_x), raw_y.clamp(min_y, max_y))
}

fn tray_work_area(app: &AppHandle, point: PhysicalPosition<f64>) -> ((i32, i32, i32, i32), f64) {
    // 托盘图标本身位于工作区外，先按完整屏幕选显示器，再扣除任务栏。
    let monitor = app.available_monitors().ok().and_then(|monitors| {
        monitors.into_iter().find(|m| {
            let pos = m.position();
            let size = m.size();
            let x = point.x - pos.x as f64;
            let y = point.y - pos.y as f64;
            (0.0..size.width as f64).contains(&x) && (0.0..size.height as f64).contains(&y)
        })
    });
    let Some(monitor) = monitor.or_else(|| app.primary_monitor().ok().flatten()) else {
        return ((0, 0, 1920, 1080), 1.0);
    };
    let area = monitor.work_area();
    (
        (
            area.position.x,
            area.position.y,
            area.size.width as i32,
            area.size.height as i32,
        ),
        monitor.scale_factor(),
    )
}

pub fn ensure_tray_menu_window(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(win) = app.get_webview_window(TRAY_MENU_LABEL) {
        return Some(win);
    }
    WebviewWindowBuilder::new(
        app,
        TRAY_MENU_LABEL,
        WebviewUrl::App("index.html?view=tray-menu".into()),
    )
    .title("PRAgent Tray")
    .inner_size(TRAY_MENU_WIDTH, TRAY_MENU_HEIGHT)
    .visible(false)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(false)
    .skip_taskbar(true)
    .always_on_top(true)
    .build()
    .ok()
}

pub fn hide_tray_menu(app: &AppHandle, from_blur: bool) {
    if let Some(win) = app.get_webview_window(TRAY_MENU_LABEL) {
        if win.is_visible().unwrap_or(false) {
            if from_blur {
                LAST_MENU_BLUR_HIDE_MS.store(now_millis(), Ordering::SeqCst);
            }
            let _ = win.hide();
        }
    }
}

pub fn toggle_tray_menu(app: &AppHandle, anchor: Option<PhysicalPosition<f64>>) {
    let Some(win) = ensure_tray_menu_window(app) else {
        return;
    };
    if win.is_visible().unwrap_or(false) {
        let _ = win.hide();
        return;
    }
    let last_blur = LAST_MENU_BLUR_HIDE_MS.load(Ordering::SeqCst);
    if now_millis().saturating_sub(last_blur) <= TRAY_BLUR_TOGGLE_DEBOUNCE_MS {
        return;
    }

    let point = anchor
        .or_else(|| app.cursor_position().ok())
        .unwrap_or(PhysicalPosition::new(960.0, 540.0));
    let (work_area, scale) = tray_work_area(app, point);
    let target = compute_tray_menu_position(point, work_area, scale);
    let _ = win.set_position(Position::Physical(target));
    let state = get_tray_ui_state();
    let _ = app.emit_to(TRAY_MENU_LABEL, "tray-menu://opened", &state);
    let _ = win.show();
    let _ = win.set_focus();
}

pub fn get_tray_ui_state() -> TrayUiState {
    let prefs = load_ui_prefs(&PiPaths::resolve().ui_prefs_path()).unwrap_or_default();
    let labels = tray_labels(&prefs.locale);
    TrayUiState {
        locale: prefs.locale,
        theme: prefs.theme,
        labels,
    }
}

pub fn show_main_window(app: &AppHandle) {
    hide_tray_menu(app, false);
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn new_session_from_tray(app: &AppHandle) {
    show_main_window(app);
    let _ = app.emit_to("main", "tray://new-session", ());
}

pub fn toggle_theme_from_tray(app: &AppHandle) -> AppResult<UiPreferences> {
    let paths = PiPaths::resolve();
    let mut prefs = load_ui_prefs(&paths.ui_prefs_path()).unwrap_or_default();
    let next_theme = if prefs.theme == "dark" {
        "light"
    } else {
        "dark"
    };
    prefs.theme = next_theme.to_string();
    save_ui_prefs(&paths.ui_prefs_path(), &prefs)?;
    notify_ui_prefs_updated(app, &prefs);
    Ok(prefs)
}

pub fn notify_ui_prefs_updated(app: &AppHandle, prefs: &UiPreferences) {
    let _ = app.emit("app://ui-prefs-updated", prefs);
    notify_tray_prefs(app, prefs);
}

/// The main window is the writer of its own preferences; echoing a save back into it can
/// replace newer in-memory state (a just-archived session) with the older payload that
/// is still in flight. Only the tray menu needs to observe these saves.
pub fn notify_tray_prefs(app: &AppHandle, prefs: &UiPreferences) {
    let state = TrayUiState {
        locale: prefs.locale.clone(),
        theme: prefs.theme.clone(),
        labels: tray_labels(&prefs.locale),
    };
    let _ = app.emit_to(TRAY_MENU_LABEL, "tray-menu://prefs", &state);
}

pub fn mark_exit_requested(app: &AppHandle) {
    if let Some(state) = app.try_state::<TrayExitState>() {
        state.0.store(true, Ordering::SeqCst);
    }
}

pub fn request_app_quit(app: &AppHandle) {
    hide_tray_menu(app, false);
    mark_exit_requested(app);
    app.exit(0);
}

pub fn refresh_tray_locale(app: &AppHandle, locale: &str) {
    let prefs = load_ui_prefs(&PiPaths::resolve().ui_prefs_path()).unwrap_or_default();
    let state = TrayUiState {
        locale: locale.to_string(),
        theme: prefs.theme,
        labels: tray_labels(locale),
    };
    let _ = app.emit_to(TRAY_MENU_LABEL, "tray-menu://prefs", &state);
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let _ = ensure_tray_menu_window(app);

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("PRAgent")
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Right,
                button_state: MouseButtonState::Up,
                position,
                ..
            } => {
                toggle_tray_menu(tray.app_handle(), Some(position));
            }
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                show_main_window(tray.app_handle());
            }
            _ => {}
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
    fn tray_labels_match_locale_and_four_cjk_chars() {
        let zh = tray_labels("zh-CN");
        assert_eq!(zh.show, "显示窗口");
        assert_eq!(zh.new_session, "新建会话");
        assert_eq!(zh.toggle_theme, "切换主题");
        assert_eq!(zh.quit, "退出应用");
        for title in [zh.show, zh.new_session, zh.toggle_theme, zh.quit] {
            assert_eq!(title.chars().count(), 4, "title `{title}` must be 4 chars");
        }

        let en = tray_labels("en");
        assert_eq!(en.show, "Show Window");
        assert_eq!(en.new_session, "New Session");
        assert_eq!(en.toggle_theme, "Switch Theme");
        assert_eq!(en.quit, "Quit App");
    }

    #[test]
    fn compute_tray_menu_position_stays_above_bottom_taskbar_and_within_screen() {
        let pos = compute_tray_menu_position(
            PhysicalPosition::new(1860.0, 1060.0),
            (0, 0, 1920, 1040),
            1.0,
        );
        assert_eq!(pos.x + TRAY_MENU_WIDTH as i32, 1920 - TRAY_EDGE_MARGIN_PX);
        assert_eq!(pos.y + TRAY_MENU_HEIGHT as i32, 1040 - TRAY_EDGE_MARGIN_PX);
    }

    #[test]
    fn compute_tray_menu_position_drops_below_top_menubar() {
        let pos = compute_tray_menu_position(
            PhysicalPosition::new(1200.0, 18.0),
            (0, 48, 1920, 1032),
            2.0,
        );
        assert_eq!(pos.y, 48 + 2 * TRAY_EDGE_MARGIN_PX);
        assert_eq!(pos.x, 1200 - TRAY_MENU_WIDTH as i32);
    }

    #[test]
    fn tray_menu_aligns_with_side_taskbar_on_scaled_secondary_monitor() {
        let pos = compute_tray_menu_position(
            PhysicalPosition::new(-2528.0, 450.0),
            (-2496, -270, 2496, 1440),
            1.5,
        );
        assert_eq!(pos.x, -2496 + 3);
        assert_eq!(pos.y + (TRAY_MENU_HEIGHT * 1.5) as i32 / 2, 450);
    }
}
