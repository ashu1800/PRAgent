//! 授权窗口只在本机采样。规划请求按需取最新一帧，复用单张截图的宿主绑定。
//! 测试夹具额外限制本进程窗口和回环端点，不参与生产授权。

use std::fmt;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use std::time::{Duration, Instant};

use tokio_util::sync::CancellationToken;
#[cfg(test)]
use url::{Host, Url};
use uuid::Uuid;
#[cfg(test)]
use windows::Win32::System::Threading::GetCurrentProcessId;
#[cfg(test)]
use windows::Win32::UI::WindowsAndMessaging::IsWindow;

use super::{capture, window};
use crate::tools::ToolExecutionOutput;

const OBSERVE_FRAME_WAIT: Duration = Duration::from_secs(5);

#[cfg(test)]
#[derive(Clone)]
pub(crate) struct FixtureWindow {
    hwnd: isize,
    pid: u32,
    start_time: u64,
    class: String,
    base_url: String,
}

#[cfg(test)]
impl fmt::Debug for FixtureWindow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FixtureWindow")
            .field("hwnd", &self.hwnd)
            .field("pid", &self.pid)
            .field("class", &self.class)
            .finish_non_exhaustive()
    }
}

#[cfg(test)]
fn validate_fixture_endpoint(base_url: &str) -> Result<(), String> {
    let url = Url::parse(base_url).map_err(|e| format!("fixture endpoint is invalid: {e}"))?;
    if url.scheme() != "http" {
        return Err("fixture endpoint must use http on a numeric loopback address".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("fixture endpoint must not contain credentials".into());
    }
    match url.host() {
        Some(Host::Ipv4(ip)) if ip.is_loopback() => {}
        Some(Host::Ipv6(ip)) if ip.is_loopback() => {}
        _ => return Err("fixture endpoint must use a numeric loopback address".into()),
    }
    Ok(())
}

#[cfg(test)]
impl FixtureWindow {
    pub(crate) fn list_windows(&self) -> Result<ToolExecutionOutput, String> {
        window::with_thread_dpi(|| super::register_windows(window::fixture_target(self.hwnd)?))
    }

    pub(crate) fn new(hwnd: isize, base_url: &str) -> Result<Self, String> {
        validate_fixture_endpoint(base_url)?;
        if hwnd == 0 {
            return Err("fixture window handle is missing".into());
        }
        let handle = window::hwnd(hwnd);
        // SAFETY: plain queries on a caller-supplied handle; invalid handles answer false/0.
        if !unsafe { IsWindow(Some(handle)) }.as_bool() {
            return Err("fixture window is not available".into());
        }
        // SAFETY: plain query of this process id.
        let pid = unsafe { GetCurrentProcessId() };
        if window::pid_of(handle) != pid {
            return Err("fixture window does not belong to this process".into());
        }
        let start_time = window::start_time(pid)
            .ok_or_else(|| "current process start time is unavailable".to_string())?;
        let class = window::class_name(handle);
        if class.is_empty() {
            return Err("fixture window has no window class".into());
        }
        Ok(Self {
            hwnd,
            pid,
            start_time,
            class,
            base_url: base_url.to_string(),
        })
    }

    pub(crate) fn allows_endpoint(&self, base_url: &str) -> bool {
        self.base_url == base_url
    }

    pub(crate) fn validate_window(&self, token: &str) -> Result<(), String> {
        let entry = super::get_entry(token)?;
        if entry.target.hwnd != self.hwnd
            || entry.target.root_hwnd != self.hwnd
            || entry.target.pid != self.pid
            || entry.target.start_time != self.start_time
            || entry.target.class != self.class
        {
            return Err("window token does not belong to this fixture window".into());
        }
        window::validate_target(&entry.target).map(|_| ())
    }
}

pub struct WindowObserver {
    target: super::Target,
    // 输入返回后只接受采样时间更新的帧，不能用旧图重新编码冒充读回。
    after_input: Mutex<Option<Instant>>,
    last_published: std::sync::atomic::AtomicU64,
    window: String,
    intent: Uuid,
    settings_path: PathBuf,
    cancel: CancellationToken,
    capture: Mutex<Option<capture::WindowCapture>>,
    suppress_intent_cancel: AtomicBool,
}

impl fmt::Debug for WindowObserver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let running = self
            .capture
            .try_lock()
            .map(|guard| guard.is_some())
            .unwrap_or(true);
        f.debug_struct("WindowObserver")
            .field("window", &"<bound>")
            .field("intent", &"<bound>")
            .field("settingsPath", &"<hidden>")
            .field("cancelled", &self.cancel.is_cancelled())
            .field("running", &running)
            .finish_non_exhaustive()
    }
}

impl WindowObserver {
    pub(crate) fn start(
        window: &str,
        intent: Uuid,
        settings_path: PathBuf,
        cancel: CancellationToken,
    ) -> Result<Self, String> {
        let window = window.trim();
        if window.is_empty() {
            return Err("missing required window token".into());
        }
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        capture::continuous_permission(Some(&settings_path))?;
        let entry = super::get_entry(window)?;
        let child = cancel.child_token();
        let capture = capture::WindowCapture::start_sampling_with_settings(
            &entry.target,
            &child,
            settings_path.clone(),
        )?;
        Ok(Self {
            target: entry.target,
            after_input: Mutex::new(None),
            last_published: Default::default(),
            window: window.to_string(),
            intent,
            settings_path,
            cancel: child,
            capture: Mutex::new(Some(capture)),
            suppress_intent_cancel: AtomicBool::new(false),
        })
    }

    pub(crate) fn window(&self) -> &str {
        &self.window
    }

    pub(crate) fn cancel_token(&self) -> &CancellationToken {
        &self.cancel
    }

    pub(crate) fn matches(&self, window: &str, intent: Uuid) -> bool {
        self.window == window.trim() && self.intent == intent && !self.cancel.is_cancelled()
    }

    pub(crate) fn detach(&self) {
        self.suppress_intent_cancel.store(true, Ordering::Release);
        self.stop();
    }

    pub(crate) fn should_cancel_intent(&self) -> bool {
        !self.suppress_intent_cancel.load(Ordering::Acquire)
    }

    pub(crate) fn note_input(&self) {
        *self.after_input.lock().unwrap() = Some(Instant::now());
    }

    fn validate_window(&self) -> Result<(), String> {
        let entry = super::get_entry(&self.window)?;
        if !super::same_window(&self.target, &entry.target) {
            return Err("The observed window changed; select the window again".into());
        }
        window::validate_target(&self.target).map(|_| ())
    }

    pub(crate) fn check_live(&self) -> Result<(), String> {
        if self.cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        if let Err(error) = capture::continuous_permission(Some(&self.settings_path)) {
            self.stop();
            return Err(error);
        }
        if let Err(error) = self.validate_window() {
            self.stop();
            return Err(error);
        }
        let live = self.with_capture(|capture| {
            capture
                .latest_frame()?
                .map(|_| ())
                .ok_or_else(|| "No current window frame; observe again".into())
        });
        if let Err(error) = live {
            self.stop();
            return Err(error);
        }
        Ok(())
    }

    pub(crate) fn stop(&self) {
        self.cancel.cancel();
        let mut guard = self
            .capture
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = guard.take();
    }

    pub(crate) fn observe(
        &self,
        window: &str,
        intent: Uuid,
        cancel: &CancellationToken,
    ) -> Result<ToolExecutionOutput, String> {
        self.read_frame(window, intent, cancel, OBSERVE_FRAME_WAIT)?
            .ok_or_else(|| "No new window frame; inspect the controls or observe again".into())
    }

    pub(crate) fn planning_frame(
        &self,
        intent: Uuid,
        cancel: &CancellationToken,
        has_image: bool,
    ) -> Result<Option<ToolExecutionOutput>, String> {
        self.require_scope(&self.window, intent, cancel)?;
        if has_image {
            self.check_live()?;
            let latest = self.with_capture(|capture| capture.latest_frame())?;
            if latest.is_none_or(|frame| frame.seq <= self.last_published.load(Ordering::Relaxed)) {
                return Ok(None);
            }
        }
        self.read_frame(&self.window, intent, cancel, Duration::from_millis(250))
    }

    fn read_frame(
        &self,
        window: &str,
        intent: Uuid,
        cancel: &CancellationToken,
        wait: Duration,
    ) -> Result<Option<ToolExecutionOutput>, String> {
        let window = self.require_scope(window, intent, cancel)?;
        self.require_permission()?;
        if let Err(error) = self.validate_window() {
            self.stop();
            return Err(error);
        }
        let entry = super::get_entry(window)?;
        window::with_thread_dpi(|| {
            super::with_com(|| {
                if cancel.is_cancelled() || self.cancel.is_cancelled() {
                    return Err("cancelled".into());
                }
                let before = window::validate_target(&entry.target)?;
                let Some(published) = self.wait_published(cancel, wait)? else {
                    return Ok(None);
                };
                self.require_permission()?;
                let after = window::validate_target(&entry.target)?;
                if after.bounds != before.bounds {
                    return Err(
                        "window moved or resized during capture; call computer_observe again"
                            .into(),
                    );
                }
                if let Err(error) = self.validate_window() {
                    self.stop();
                    return Err(error);
                }
                let controls = window::control_layout(&entry.target.content());
                self.last_published
                    .store(published.frame.seq, Ordering::Relaxed);
                let shot = super::ObserveFrame {
                    width: published.frame.width,
                    height: published.frame.height,
                    jpeg: published.jpeg,
                    frame_settled: published.frame.settled,
                    tiles: published.tiles,
                };
                super::publish_observation(
                    window,
                    intent,
                    &entry,
                    before.bounds,
                    controls,
                    shot,
                    &self.cancel,
                )
                .map(Some)
            })
        })
    }

    pub(crate) fn inspect(
        &self,
        window: &str,
        intent: Uuid,
        cancel: &CancellationToken,
    ) -> Result<ToolExecutionOutput, String> {
        let window = self.require_scope(window, intent, cancel)?;
        self.check_live()?;
        if cancel.is_cancelled() || self.cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        let inspect_enabled = crate::config::settings::load_settings(&self.settings_path)
            .is_ok_and(|settings| {
                settings.default_tools.as_ref().is_none_or(|names| {
                    names
                        .iter()
                        .any(|name| name.trim().eq_ignore_ascii_case("computer_inspect"))
                })
            });
        if !inspect_enabled {
            return Err("computer_inspect is no longer enabled in the default tool list.".into());
        }
        if cancel.is_cancelled() || self.cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        // 自动复核统一返回窗口物理像素坐标；输入后旧观察不能继续充当截图坐标。
        super::forget_observation(intent);
        let output = window::with_thread_dpi(|| super::inspect(window, Some(intent)))?;
        if cancel.is_cancelled() || self.cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        Ok(output)
    }

    fn require_scope<'a>(
        &self,
        window: &'a str,
        intent: Uuid,
        cancel: &CancellationToken,
    ) -> Result<&'a str, String> {
        let window = window.trim();
        if window != self.window {
            return Err("window token does not belong to this observer".into());
        }
        if intent != self.intent {
            return Err("desktop task changed; start a new observer".into());
        }
        if cancel.is_cancelled() || self.cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        Ok(window)
    }

    fn require_permission(&self) -> Result<(), String> {
        if let Err(error) = capture::continuous_permission(Some(&self.settings_path)) {
            self.stop();
            return Err(error);
        }
        Ok(())
    }

    fn with_capture<T>(
        &self,
        f: impl FnOnce(&capture::WindowCapture) -> Result<T, String>,
    ) -> Result<T, String> {
        let guard = self
            .capture
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let capture = guard
            .as_ref()
            .ok_or_else(|| "continuous observer is stopped".to_string())?;
        f(capture)
    }

    fn wait_published(
        &self,
        cancel: &CancellationToken,
        wait: Duration,
    ) -> Result<Option<capture::PublishedFrame>, String> {
        let deadline = Instant::now() + wait;
        let after = *self.after_input.lock().unwrap();
        loop {
            if cancel.is_cancelled() || self.cancel.is_cancelled() {
                return Err("cancelled".into());
            }
            self.require_permission()?;
            if let Err(error) = self.validate_window() {
                self.stop();
                return Err(error);
            }
            if let Some(frame) = self.with_capture(|capture| capture.latest_after(after))? {
                // 编码期间若帧被替换，取实际发布帧的时间再核对一次。
                let published =
                    self.with_capture(|capture| capture.publish_frame(Some(frame.seq - 1)))?;
                return Ok(published.filter(|p| after.is_none_or(|at| p.frame.captured_at > at)));
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixture_endpoints_only_accept_http_numeric_loopback() {
        for rejected in [
            "https://127.0.0.1:43123",
            "http://localhost:43123",
            "http://192.168.1.20:43123",
            "http://8.8.8.8:43123",
            "http://0.0.0.0:43123",
            "http://[::2]:43123",
            "http://127.0.0.1.evil.test:43123",
            "http://user:pass@127.0.0.1:43123",
            "http://127.0.0.1:43123@evil.test",
            "ws://127.0.0.1:43123",
            "not a url",
        ] {
            assert!(
                validate_fixture_endpoint(rejected).is_err(),
                "must reject {rejected}"
            );
            assert!(FixtureWindow::new(0, rejected).is_err());
        }
        for accepted in [
            "http://127.0.0.1:43123",
            "http://127.0.0.1",
            "http://127.0.0.1:43123/v1",
            "http://[::1]:43123",
        ] {
            assert!(
                validate_fixture_endpoint(accepted).is_ok(),
                "must accept {accepted}"
            );
        }

        let fixture = FixtureWindow {
            hwnd: 1,
            pid: 2,
            start_time: 3,
            class: "Fixture".into(),
            base_url: "http://127.0.0.1:43123".into(),
        };
        assert!(fixture.allows_endpoint("http://127.0.0.1:43123"));
        assert!(!fixture.allows_endpoint("http://127.0.0.1:43123/"));
        assert!(!fixture.allows_endpoint("http://127.0.0.1:43124"));
        assert!(!fixture.allows_endpoint("https://127.0.0.1:43123"));
    }

    #[test]
    fn continuous_permission_checks_settings_and_enabled_tools() {
        let dir = std::env::temp_dir().join(format!("pragent-continuous-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");

        std::fs::write(
            &path,
            r#"{"computerUse":{"screenshots":"onDemand","continuousObservation":"ask"}}"#,
        )
        .unwrap();
        assert!(capture::continuous_permission(Some(&path)).is_ok());

        std::fs::write(&path, r#"{"computerUse":{"screenshots":"never"}}"#).unwrap();
        assert!(capture::continuous_permission(Some(&path)).is_err());

        std::fs::write(
            &path,
            r#"{"computerUse":{"screenshots":"onDemand","continuousObservation":"never"}}"#,
        )
        .unwrap();
        assert!(capture::continuous_permission(Some(&path)).is_err());

        std::fs::write(&path, r#"{"defaultTools":["computer_inspect"]}"#).unwrap();
        assert!(capture::continuous_permission(Some(&path)).is_err());

        std::fs::write(&path, r#"{"defaultTools":["computer_observe"]}"#).unwrap();
        assert!(capture::continuous_permission(Some(&path)).is_ok());

        std::fs::write(&path, "{").unwrap();
        assert!(capture::continuous_permission(Some(&path)).is_err());

        std::fs::remove_dir_all(dir).unwrap();
    }
}
