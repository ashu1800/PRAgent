use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

pub const NOTIFICATION_WINDOW_LABEL: &str = "notification";
pub const NOTIFICATION_SYNC_EVENT: &str = "desktop-notification://sync";
pub const NOTIFICATION_OPEN_EVENT: &str = "desktop-notification://open-session";

const WINDOW_WIDTH: f64 = 380.0;
const STACK_PADDING: f64 = 12.0;
const CARD_HEIGHT: f64 = 116.0;
const CARD_GAP: f64 = 10.0;
const EDGE_MARGIN: f64 = 18.0;
const MAX_VISIBLE: usize = 3;

/// One themed notification rendered by the dedicated notification webview.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopNotification {
    #[serde(default)]
    pub id: u64,
    pub kind: String,
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub session_path: String,
    pub theme: String,
    pub palette: String,
    pub locale: String,
}

#[derive(Default)]
pub struct DesktopNotificationState {
    queue: Mutex<Vec<DesktopNotification>>,
    ready: AtomicBool,
    next_id: AtomicU64,
}

impl DesktopNotificationState {
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<DesktopNotification>> {
        self.queue
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn stack_size(count: usize) -> (f64, f64) {
    let visible = count.clamp(1, MAX_VISIBLE);
    let height = STACK_PADDING * 2.0
        + visible as f64 * CARD_HEIGHT
        + (visible.saturating_sub(1)) as f64 * CARD_GAP;
    (WINDOW_WIDTH, height)
}

/// Bottom-right placement inside the monitor work area (taskbar/dock excluded).
fn bottom_right_position(
    work_position: (i32, i32),
    work_size: (u32, u32),
    scale_factor: f64,
    logical_size: (f64, f64),
) -> (i32, i32) {
    let scale = scale_factor.max(0.5);
    let width = (logical_size.0 * scale).round().max(1.0) as i32;
    let height = (logical_size.1 * scale).round().max(1.0) as i32;
    let margin = (EDGE_MARGIN * scale).round() as i32;
    let right = work_position.0 + work_size.0 as i32;
    let bottom = work_position.1 + work_size.1 as i32;
    (
        (right - width - margin).max(work_position.0),
        (bottom - height - margin).max(work_position.1),
    )
}

fn ensure_window(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(window) = app.get_webview_window(NOTIFICATION_WINDOW_LABEL) {
        return Some(window);
    }
    WebviewWindowBuilder::new(
        app,
        NOTIFICATION_WINDOW_LABEL,
        WebviewUrl::App("index.html?view=notification".into()),
    )
    .title("PRAgent Notification")
    .inner_size(WINDOW_WIDTH, CARD_HEIGHT + STACK_PADDING * 2.0)
    .visible(false)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(false)
    .skip_taskbar(true)
    .always_on_top(true)
    .focused(false)
    .visible_on_all_workspaces(true)
    .build()
    .ok()
}

fn reposition(app: &AppHandle, window: &WebviewWindow, count: usize) {
    let (width, height) = stack_size(count);
    let _ = window.set_size(LogicalSize::new(width, height));

    let monitor = app
        .get_webview_window("main")
        .and_then(|main| main.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let work = monitor.work_area();
    let (x, y) = bottom_right_position(
        (work.position.x, work.position.y),
        (work.size.width, work.size.height),
        monitor.scale_factor(),
        (width, height),
    );
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

impl DesktopNotificationState {
    pub(crate) fn is_ready(&self) -> bool {
        self.ready.load(Ordering::SeqCst)
    }

    pub(crate) fn reset_ready(&self) {
        self.ready.store(false, Ordering::SeqCst);
    }

    pub(crate) fn push(&self, mut notification: DesktopNotification) -> Vec<DesktopNotification> {
        if notification.id == 0 {
            notification.id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        }
        let mut queue = self.lock();
        if queue.len() >= MAX_VISIBLE {
            queue.remove(0);
        }
        queue.push(notification);
        queue.clone()
    }

    pub(crate) fn mark_ready_and_take(&self) -> Vec<DesktopNotification> {
        self.ready.store(true, Ordering::SeqCst);
        self.lock().clone()
    }

    pub(crate) fn dismiss(&self, id: u64) -> Vec<DesktopNotification> {
        let mut queue = self.lock();
        queue.retain(|item| item.id != id);
        queue.clone()
    }

    pub(crate) fn clear(&self) {
        self.lock().clear();
    }
}

pub(crate) fn layout_and_show(app: &AppHandle, count: usize, show: bool) {
    if count == 0 {
        if let Some(window) = app.get_webview_window(NOTIFICATION_WINDOW_LABEL) {
            let _ = window.hide();
        }
        return;
    }
    if let Some(window) = ensure_window(app) {
        reposition(app, &window, count);
        if show {
            let _ = window.show();
        }
    }
}

pub(crate) fn sync(app: &AppHandle, queue: &[DesktopNotification]) {
    let _ = app.emit_to(
        NOTIFICATION_WINDOW_LABEL,
        NOTIFICATION_SYNC_EVENT,
        queue.to_vec(),
    );
}

/// Clears pending cards when the OS closes/reloads the notification webview.
pub fn clear_pending(app: &AppHandle) {
    if let Some(state) = app.try_state::<DesktopNotificationState>() {
        state.clear();
        state.reset_ready();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stack_height_follows_visible_card_count() {
        assert_eq!(stack_size(0), (WINDOW_WIDTH, 140.0));
        assert_eq!(stack_size(1), (WINDOW_WIDTH, 140.0));
        assert_eq!(stack_size(2), (WINDOW_WIDTH, 266.0));
        assert_eq!(stack_size(3), (WINDOW_WIDTH, 392.0));
        assert_eq!(stack_size(9), (WINDOW_WIDTH, 392.0));
    }

    #[test]
    fn bottom_right_respects_work_area_and_scale() {
        let pos = bottom_right_position((0, 0), (1920, 1040), 1.0, (380.0, 140.0));
        assert_eq!(pos, (1920 - 380 - 18, 1040 - 140 - 18));

        let scaled = bottom_right_position((100, 50), (2560, 1400), 2.0, (380.0, 140.0));
        assert_eq!(scaled, (100 + 2560 - 760 - 36, 50 + 1400 - 280 - 36));
    }

    #[test]
    fn oversized_stack_clamps_inside_the_work_area() {
        let pos = bottom_right_position((0, 0), (320, 260), 1.0, (380.0, 392.0));
        assert_eq!(pos, (0, 0));
    }

    fn sample_notification() -> DesktopNotification {
        DesktopNotification {
            id: 0,
            kind: "completed".into(),
            title: "PRAgent".into(),
            body: "done".into(),
            session_path: "/tmp/session".into(),
            theme: "dark".into(),
            palette: "claude".into(),
            locale: "zh-CN".into(),
        }
    }

    #[test]
    fn queue_keeps_the_newest_three_and_dismisses_by_id() {
        let state = DesktopNotificationState::default();
        for _ in 0..4 {
            state.push(sample_notification());
        }
        let queued = state.mark_ready_and_take();
        assert_eq!(queued.len(), 3);
        assert_eq!(
            queued.iter().map(|item| item.id).collect::<Vec<_>>(),
            vec![2, 3, 4]
        );

        let remaining = state.dismiss(3);
        assert_eq!(
            remaining.iter().map(|item| item.id).collect::<Vec<_>>(),
            vec![2, 4]
        );
    }
}
