use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, Position, Size, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};

use crate::agent::state::AppRuntimeState;
use crate::config::paths::PiPaths;
use crate::config::ui_prefs::{load_ui_prefs, save_ui_prefs, UiPreferences};
use crate::error::{AppError, AppResult};
use crate::tools::jobs::JobSummary;

const TRAY_ID: &str = "pragent-tray";
pub const TRAY_MENU_LABEL: &str = "tray-menu";

// 与 .pragent-tray-root 对齐，包含四周 10px 的透明阴影区。
const TRAY_MENU_WIDTH: f64 = 216.0;
const TRAY_MENU_HEIGHT: f64 = 188.0;
const TRAY_MENU_ACTIVITY_BASE: f64 = 32.0;
const TRAY_MENU_SESSION_ROW: f64 = 28.0;
const TRAY_MENU_ACTIVE_SESSIONS: usize = 2;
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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayRunSession {
    pub session_id: String,
    pub title: String,
    pub cwd: String,
    pub session_path: String,
    pub updated_at: String,
    pub running: bool,
    pub waiting_approval: bool,
    pub waiting_question: bool,
    pub job_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayRunStatus {
    pub running_sessions: usize,
    pub waiting_approval: usize,
    pub waiting_question: usize,
    pub running_jobs: usize,
    pub recent_sessions: Vec<TrayRunSession>,
    pub active_jobs: Vec<JobSummary>,
}

impl TrayRunStatus {
    pub fn needs_attention(&self) -> bool {
        self.running_sessions + self.waiting_approval + self.waiting_question + self.running_jobs
            > 0
    }

    fn attention_sessions(&self) -> Vec<&TrayRunSession> {
        self.recent_sessions
            .iter()
            .filter(|session| {
                session.running || session.waiting_approval || session.waiting_question
            })
            .take(TRAY_MENU_ACTIVE_SESSIONS)
            .collect()
    }
}

pub fn build_tray_run_status(runtime: &AppRuntimeState) -> AppResult<TrayRunStatus> {
    let mut pending = HashMap::new();
    for entry in runtime.active_runs.iter() {
        let handle = entry.value();
        let waiting_approval = handle
            .pending_tool_approval
            .lock()
            .map(|slot| slot.is_some())
            .unwrap_or(false)
            || handle
                .pending_plan_review
                .lock()
                .map(|slot| slot.is_some())
                .unwrap_or(false);
        let waiting_question = handle
            .pending_user_question
            .lock()
            .map(|slot| slot.is_some())
            .unwrap_or(false);
        // Subagent runs hold their own entries in `active_runs`; attribute their activity to
        // the root session so the tray and title bar show one clickable session per tree.
        let key = runtime
            .subagents
            .live_entry(entry.key())
            .map(|live| live.root_id.clone())
            .unwrap_or_else(|| entry.key().clone());
        let slot = pending.entry(key).or_insert((false, false));
        slot.0 |= waiting_approval;
        slot.1 |= waiting_question;
    }
    let active_jobs = runtime.jobs.list_active();
    let mut job_counts = HashMap::<String, usize>::new();
    for job in &active_jobs {
        *job_counts
            .entry(job.root_session_id().to_string())
            .or_default() += 1;
    }
    let mut seen = HashSet::new();
    let mut recent_sessions = Vec::new();
    if !pending.is_empty() || !active_jobs.is_empty() {
        let sessions = crate::session::path::list_sessions(None, 200)?;
        for summary in sessions {
            let active = pending.get(&summary.session_id);
            if recent_sessions.len() >= 10 && active.is_none() {
                continue;
            }
            if !seen.insert(summary.session_id.clone()) {
                continue;
            }
            let (waiting_approval, waiting_question) = active.copied().unwrap_or((false, false));
            let title = summary
                .name
                .clone()
                .filter(|name| !name.trim().is_empty())
                .unwrap_or_else(|| summary.preview_text.clone());
            recent_sessions.push(TrayRunSession {
                job_count: job_counts.get(&summary.session_id).copied().unwrap_or(0),
                session_id: summary.session_id,
                title,
                cwd: summary.cwd,
                session_path: summary.session_path,
                updated_at: summary.updated_at,
                running: active.is_some(),
                waiting_approval,
                waiting_question,
            });
        }
    }
    let running_sessions = pending.len();
    let waiting_approval = pending.values().filter(|(approval, _)| *approval).count();
    let waiting_question = pending.values().filter(|(_, question)| *question).count();
    let running_jobs = active_jobs.len();
    Ok(TrayRunStatus {
        running_sessions,
        waiting_approval,
        waiting_question,
        running_jobs,
        recent_sessions,
        active_jobs,
    })
}

pub fn get_tray_run_status(app: &AppHandle) -> AppResult<TrayRunStatus> {
    let runtime = app
        .try_state::<Arc<AppRuntimeState>>()
        .ok_or_else(|| AppError::Session("Runtime state is unavailable".into()))?;
    build_tray_run_status(&runtime)
}

pub fn open_session_from_tray(app: &AppHandle, session_path: &str) {
    if session_path.trim().is_empty() {
        return;
    }
    show_main_window(app);
    let _ = app.emit_to("main", "tray://open-session", session_path);
}

fn tray_menu_height_for(status: Option<&TrayRunStatus>) -> f64 {
    let Some(status) = status.filter(|status| status.needs_attention()) else {
        return TRAY_MENU_HEIGHT;
    };
    TRAY_MENU_HEIGHT
        + TRAY_MENU_ACTIVITY_BASE
        + TRAY_MENU_SESSION_ROW * status.attention_sessions().len() as f64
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
    compute_tray_menu_position_for_height(anchor, work_area, scale_factor, TRAY_MENU_HEIGHT)
}

fn compute_tray_menu_position_for_height(
    anchor: PhysicalPosition<f64>,
    work_area: (i32, i32, i32, i32),
    scale_factor: f64,
    height: f64,
) -> PhysicalPosition<i32> {
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let menu_w = (TRAY_MENU_WIDTH * scale).round() as i32;
    let menu_h = (height * scale).round() as i32;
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
    let run_status = get_tray_run_status(app).ok();
    let menu_height = tray_menu_height_for(run_status.as_ref());
    let target = compute_tray_menu_position_for_height(point, work_area, scale, menu_height);
    let _ = win.set_size(Size::Logical(LogicalSize::new(
        TRAY_MENU_WIDTH,
        menu_height,
    )));
    let _ = win.set_position(Position::Physical(target));
    let state = get_tray_ui_state();
    let _ = app.emit_to(TRAY_MENU_LABEL, "tray-menu://opened", &state);
    if let Some(status) = run_status {
        let _ = app.emit_to(TRAY_MENU_LABEL, "tray-menu://run-status", &status);
    }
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
