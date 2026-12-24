//! macOS 原生 Computer Use 后端（对齐 Codex macOS 体验）：
//! - **后台优先**：利用 `AXUIElement` 语义树读取与 `AXPress`/`AXValue` 操作 + `CGEventPostToPid` 投递 +
//!   `screencapture -l <CGWindowID>` 捕获被遮挡窗口，尽量不抢占用户焦点；
//! - **前台兜底**：复杂自绘/Electron/游戏/右键/双击/跨控件拖放/组合键自动回退 `CGEventPost(kCGHIDEventTap)`；
//! - **权限透明**：实时检测 Accessibility (`AXIsProcessTrusted`) 与 Screen Recording (`CGPreflightScreenCaptureAccess`)，
//!   并提供 `openPermissionSettings` 直达「系统设置 → 隐私与安全性」；
//! - **统一 `cua_repl`**：与 Windows 共享同一份 QuickJS `cua` + `AppHandle` API（`repl_prelude.js`）。

mod ffi;

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Command;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use rquickjs::{Context, Function, Promise, Runtime, Value as JsValue};
use serde_json::{json, Map, Value};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::config::settings::ComputerUseInputMode;
use crate::error::{AppError, AppResult};
use crate::llm::ToolResultContentPart;
use crate::tools::{ComputerHandoff, ToolContext, ToolExecutionOutput};

use ffi::*;

pub(super) const STALE_FRAME: &str =
    "Missing or changed screenshot; call computer_observe again before clicking, dragging or scrolling";
const MAX_WINDOW_TOKENS: usize = 256;
const MAX_APPS: usize = 200;
const MAX_NODES: usize = 220;
const MAX_DEPTH: usize = 24;
const MAX_EDGE: u32 = 1920;
const MAX_IMAGES_PER_EVAL: usize = 3;
const REPL_MEMORY_LIMIT: usize = 64 * 1024 * 1024;
const REPL_STACK_LIMIT: usize = 1024 * 1024;
const MAX_OUTPUT_CHARS: usize = 32 * 1024;
const CUA_PRELUDE: &str = include_str!("../repl_prelude.js");

/// macOS 无连续 WGC 采样会话，保留轻量类型以统一 `computer.rs` 公共接口。
pub struct WindowObserver;

#[derive(Clone, Debug)]
struct MacTarget {
    window_id: CGWindowID,
    pid: i32,
    process: String,
    title: String,
    bounds: [i32; 4],
    minimized: bool,
    foreground: bool,
}

#[derive(Clone, Debug)]
struct MacObs {
    id: String,
    intent: Option<Uuid>,
    width: u32,
    height: u32,
    bounds: [i32; 4],
}

#[derive(Clone)]
struct MacEntry {
    target: MacTarget,
    observation: Option<Arc<MacObs>>,
}

fn registry() -> &'static Mutex<HashMap<String, MacEntry>> {
    static REG: OnceLock<Mutex<HashMap<String, MacEntry>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) struct InputDispatch {
    cancel: CancellationToken,
    submitted: Option<Arc<AtomicBool>>,
    intent: Option<Uuid>,
    input_mode: ComputerUseInputMode,
}

impl InputDispatch {
    pub(super) fn new(
        cancel: CancellationToken,
        submitted: Option<Arc<AtomicBool>>,
        intent: Option<Uuid>,
    ) -> Self {
        Self {
            cancel,
            submitted,
            intent,
            input_mode: ComputerUseInputMode::Auto,
        }
    }

    pub(super) fn with_mode(mut self, mode: ComputerUseInputMode, _relax_landing: bool) -> Self {
        self.input_mode = mode;
        self
    }

    pub(super) fn with_emergency_hotkey(self, _hotkey: Option<String>) -> Self {
        self
    }

    pub(super) fn bind_observer(&mut self, _observer: Arc<WindowObserver>) {}

    pub(super) fn bind_landing(
        &mut self,
        _args: &Value,
        _expected: &str,
        _path: Option<PathBuf>,
    ) -> Result<(), String> {
        Ok(())
    }

    fn mark_submitted(&self) {
        if let Some(flag) = &self.submitted {
            flag.store(true, Ordering::Release);
        }
    }
}

pub(super) fn check_permissions() -> Value {
    let accessibility = unsafe { AXIsProcessTrusted() != 0 };
    let screen_recording = unsafe { CGPreflightScreenCaptureAccess() != 0 };
    json!({
        "platform": "macos",
        "accessibility": accessibility,
        "screenRecording": screen_recording,
        "granted": accessibility && screen_recording,
        "hint": if accessibility && screen_recording {
            ""
        } else {
            "Enable PRAgent under System Settings → Privacy & Security → Accessibility & Screen Recording."
        }
    })
}

pub(super) fn open_permission_settings(kind: &str) -> Result<Value, String> {
    let pane = match kind.trim().to_ascii_lowercase().as_str() {
        "screen" | "screenrecording" | "screen_recording" => {
            unsafe {
                let _ = CGRequestScreenCaptureAccess();
            }
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        }
        _ => "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    };
    let status = Command::new("open")
        .arg(pane)
        .status()
        .map_err(|e| format!("failed to open System Settings: {e}"))?;
    if !status.success() {
        return Err(format!("open System Settings exited with {status}"));
    }
    Ok(json!({ "opened": true, "pane": pane }))
}

fn enumerate_windows(include_minimized: bool) -> Vec<MacTarget> {
    let mut out = Vec::new();
    let opts = if include_minimized {
        K_CG_WINDOW_LIST_OPTION_ALL | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS
    } else {
        K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS
    };
    let Some(list) = (unsafe { CfOwned::from_owned(CGWindowListCopyWindowInfo(opts, 0)) }) else {
        return out;
    };
    let count = unsafe { CFArrayGetCount(list.as_ptr()) };
    let mut first_normal_seen = false;
    for i in 0..count {
        let dict = unsafe { CFArrayGetValueAtIndex(list.as_ptr(), i) };
        if dict.is_null() {
            continue;
        }
        let layer = unsafe { dict_get(dict, "kCGWindowLayer") };
        let layer_num = unsafe { read_cf_i64(layer) }.unwrap_or(1);
        if layer_num != 0 {
            continue;
        }
        let wid =
            unsafe { read_cf_i64(dict_get(dict, "kCGWindowNumber")) }.unwrap_or(0) as CGWindowID;
        let pid = unsafe { read_cf_i64(dict_get(dict, "kCGWindowOwnerPID")) }.unwrap_or(0) as i32;
        if wid == 0 || pid <= 0 {
            continue;
        }
        let process =
            unsafe { read_cf_string(dict_get(dict, "kCGWindowOwnerName")) }.unwrap_or_default();
        let title = unsafe { read_cf_string(dict_get(dict, "kCGWindowName")) }.unwrap_or_default();
        let bounds_dict = unsafe { dict_get(dict, "kCGWindowBounds") };
        let mut rect = CGRect::default();
        let has_bounds = !bounds_dict.is_null()
            && unsafe { CGRectMakeWithDictionaryRepresentation(bounds_dict, &mut rect) != 0 };
        if !has_bounds {
            continue;
        }
        let w = rect.size.width.round() as i32;
        let h = rect.size.height.round() as i32;
        let is_onscreen =
            unsafe { read_cf_bool(dict_get(dict, "kCGWindowIsOnscreen")) }.unwrap_or(true);
        if !include_minimized && (!is_onscreen || w < 32 || h < 32) {
            continue;
        }
        let foreground = !first_normal_seen && is_onscreen;
        if is_onscreen {
            first_normal_seen = true;
        }
        out.push(MacTarget {
            window_id: wid,
            pid,
            process,
            title,
            bounds: [
                rect.origin.x.round() as i32,
                rect.origin.y.round() as i32,
                w.max(0),
                h.max(0),
            ],
            minimized: !is_onscreen,
            foreground,
        });
    }
    out
}

fn register_windows(listed: Vec<MacTarget>) -> Vec<Value> {
    let mut reg = registry().lock().unwrap_or_else(|p| p.into_inner());
    let old = std::mem::take(&mut *reg);
    let mut next = HashMap::new();
    let mut rows = Vec::new();
    for target in listed {
        if next.len() >= MAX_WINDOW_TOKENS {
            break;
        }
        let existing = old
            .iter()
            .find(|(_, e)| e.target.window_id == target.window_id && e.target.pid == target.pid)
            .map(|(tok, e)| (tok.clone(), e.observation.clone()));
        let (token, obs) = existing.unwrap_or_else(|| (Uuid::new_v4().to_string(), None));
        let b = &target.bounds;
        rows.push(json!({
            "window": token,
            "title": target.title,
            "process": target.process,
            "pid": target.pid,
            "windowId": target.window_id,
            "minimized": target.minimized,
            "foreground": target.foreground,
            "bounds": { "x": b[0], "y": b[1], "width": b[2], "height": b[3] }
        }));
        next.insert(
            token,
            MacEntry {
                target,
                observation: obs,
            },
        );
    }
    *reg = next;
    rows
}

fn get_entry(token: &str) -> Result<MacEntry, String> {
    let entry = registry()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(token.trim())
        .cloned()
        .ok_or_else(|| {
            "unknown or expired window token; call computer_windows again".to_string()
        })?;
    if !enumerate_windows(true).iter().any(|target| {
        target.window_id == entry.target.window_id
            && target.pid == entry.target.pid
            && target.process == entry.target.process
    }) {
        return Err("Selected window is no longer available; call computer_windows again.".into());
    }
    Ok(entry)
}

fn require_window(args: &Value) -> Result<String, String> {
    args.get("window")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| "missing required window token".to_string())
}

pub(super) fn window_process(token: &str) -> Option<String> {
    get_entry(token).ok().map(|entry| entry.target.process)
}

pub(super) fn window_label(token: &str) -> Option<String> {
    let entry = get_entry(token).ok()?;
    let title = if entry.target.title.trim().is_empty() {
        entry.target.process.as_str()
    } else {
        entry.target.title.as_str()
    };
    Some(format!(
        "{title} — {} (PID {})",
        entry.target.process, entry.target.pid
    ))
}

pub(super) fn frame_is_current(
    window: &str,
    expected: &str,
    intent: Option<Uuid>,
    size: [u32; 2],
) -> bool {
    registry()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(window)
        .and_then(|e| e.observation.as_ref())
        .is_some_and(|obs| {
            obs.id == expected && obs.intent == intent && [obs.width, obs.height] == size
        })
}

pub(super) fn forget_observation(intent: Uuid) {
    for entry in registry()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .values_mut()
    {
        if entry
            .observation
            .as_ref()
            .is_some_and(|o| o.intent == Some(intent))
        {
            entry.observation = None;
        }
    }
}

pub(super) fn forget_intent(intent: Uuid) {
    forget_observation(intent);
}

pub(super) fn validate_approval_frame(
    args: &Value,
    expected: &str,
    intent: Option<Uuid>,
) -> Result<(), String> {
    let token = require_window(args)?;
    let entry = get_entry(&token)?;
    let ok = entry
        .observation
        .is_some_and(|obs| obs.id == expected && obs.intent == intent);
    if ok {
        Ok(())
    } else {
        Err(STALE_FRAME.into())
    }
}

fn discover_apps(query: Option<&str>) -> Value {
    let filter = query.unwrap_or_default().trim().to_lowercase();
    let mut apps = Vec::new();
    for w in enumerate_windows(true) {
        let hay = format!("{} {}", w.title, w.process).to_lowercase();
        if filter.is_empty() || hay.contains(&filter) {
            apps.push(json!({
                "name": if w.title.is_empty() { &w.process } else { &w.title },
                "process": w.process,
                "pid": w.pid,
                "title": w.title,
                "minimized": w.minimized,
                "foreground": w.foreground,
                "running": true,
            }));
        }
    }
    let mut dirs = vec![
        PathBuf::from("/Applications"),
        PathBuf::from("/System/Applications"),
        PathBuf::from("/System/Applications/Utilities"),
    ];
    if let Ok(home) = std::env::var("HOME") {
        dirs.push(PathBuf::from(home).join("Applications"));
    }
    for dir in dirs {
        if apps.len() >= MAX_APPS {
            break;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if apps.len() >= MAX_APPS {
                break;
            }
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("app") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let full = path.to_string_lossy().to_string();
            if filter.is_empty()
                || stem.to_lowercase().contains(&filter)
                || full.to_lowercase().contains(&filter)
            {
                apps.push(json!({
                    "name": stem,
                    "path": full,
                    "kind": "bundle",
                    "source": "applications",
                    "running": false,
                }));
            }
        }
    }
    json!({
        "query": filter,
        "count": apps.len(),
        "apps": apps,
    })
}

fn open_url(url: &str) -> Result<Value, String> {
    let trimmed = url.trim();
    let parsed = url::Url::parse(trimmed).map_err(|e| format!("Invalid URL '{trimmed}': {e}"))?;
    if !matches!(
        parsed.scheme(),
        "http" | "https" | "x-apple.systempreferences"
    ) {
        return Err(format!("Unsupported URL scheme '{}'", parsed.scheme()));
    }
    let status = Command::new("open")
        .arg(parsed.as_str())
        .status()
        .map_err(|e| format!("failed to run open: {e}"))?;
    if !status.success() {
        return Err(format!("open failed with {status}"));
    }
    Ok(json!({ "opened": true, "url": parsed.as_str() }))
}

fn launch_app(
    target: &str,
    args: Option<&str>,
    wait_ms: u64,
    activate: bool,
) -> Result<(String, Vec<MacTarget>), String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err("app target must not be empty".into());
    }
    let mut cmd = Command::new("open");
    if !activate {
        cmd.arg("-g");
    }
    let path = PathBuf::from(trimmed);
    if path.exists() || trimmed.contains("://") {
        cmd.arg(trimmed);
    } else {
        cmd.arg("-a").arg(trimmed);
    }
    if let Some(extra) = args.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.arg("--args").args(extra.split_whitespace());
    }
    let status = cmd
        .status()
        .map_err(|e| format!("failed to launch '{trimmed}': {e}"))?;
    if !status.success() {
        return Err(format!("open -a '{trimmed}' failed with {status}"));
    }
    let q = trimmed.to_lowercase();
    let deadline = Instant::now() + Duration::from_millis(wait_ms.min(15_000));
    let mut matched;
    loop {
        matched = enumerate_windows(true)
            .into_iter()
            .filter(|w| {
                w.process.to_lowercase().contains(&q) || w.title.to_lowercase().contains(&q)
            })
            .collect::<Vec<_>>();
        if !matched.is_empty() || Instant::now() >= deadline {
            break;
        }
        thread::sleep(Duration::from_millis(120));
    }
    Ok((trimmed.to_string(), matched))
}

fn activate_pid(pid: i32) -> Result<(), String> {
    let script = format!(
        "tell application \"System Events\" to set frontmost of (first process whose unix id is {pid}) to true"
    );
    let status = Command::new("osascript")
        .arg("-e")
        .arg(&script)
        .status()
        .map_err(|e| format!("osascript activate failed: {e}"))?;
    if !status.success() {
        return Err(format!("Failed to activate pid {pid} (status {status})"));
    }
    thread::sleep(Duration::from_millis(60));
    Ok(())
}

fn find_ax_window(target: &MacTarget) -> Result<CfOwned, String> {
    if unsafe { AXIsProcessTrusted() == 0 } {
        return Err(
            "Accessibility permission required. Enable PRAgent in System Settings → Privacy & Security → Accessibility."
                .into(),
        );
    }
    let app = unsafe { CfOwned::from_owned(AXUIElementCreateApplication(target.pid)) }
        .ok_or("AXUIElementCreateApplication returned null")?;
    let windows = unsafe { ax_attr(app.as_ptr(), "AXWindows") }
        .ok_or("Target application exposes no accessibility windows")?;
    let count = unsafe { CFArrayGetCount(windows.as_ptr()) };
    let mut matches = Vec::new();
    let mut title_matches = Vec::new();
    for i in 0..count {
        let ptr = unsafe { CFArrayGetValueAtIndex(windows.as_ptr(), i) };
        if ptr.is_null() {
            continue;
        }
        unsafe { CFRetain(ptr) };
        let Some(window) = (unsafe { CfOwned::from_owned(ptr) }) else {
            continue;
        };
        let title = unsafe {
            ax_attr(window.as_ptr(), "AXTitle")
                .and_then(|value| read_cf_string(value.as_ptr()))
                .unwrap_or_default()
        };
        let title_matches_target =
            target.title.trim().is_empty() || title.trim() == target.title.trim();
        let bounds = unsafe {
            let pos = ax_point(window.as_ptr(), "AXPosition");
            let size = ax_size(window.as_ptr(), "AXSize");
            pos.zip(size).map(|(pos, size)| {
                [
                    pos.x.round() as i32,
                    pos.y.round() as i32,
                    size.width.round() as i32,
                    size.height.round() as i32,
                ]
            })
        };
        let bounds_match = bounds.is_some_and(|b| {
            b.iter()
                .zip(target.bounds.iter())
                .all(|(left, right)| (left - right).abs() <= 4)
        });
        if title_matches_target && bounds_match {
            matches.push(window);
        } else if title_matches_target && !target.title.trim().is_empty() {
            title_matches.push(window);
        }
    }
    if matches.len() == 1 {
        return Ok(matches.pop().expect("one match"));
    }
    if matches.is_empty() && title_matches.len() == 1 {
        return Ok(title_matches.pop().expect("one title match"));
    }
    if matches.len() > 1 || title_matches.len() > 1 {
        return Err(
            "Selected window is ambiguous in the target application; refresh computer_windows."
                .into(),
        );
    }
    Err("Selected window is no longer available; refresh computer_windows.".into())
}

fn ax_press_child(window: &CfOwned, attribute: &str) -> Result<(), String> {
    let button = unsafe { ax_attr(window.as_ptr(), attribute) }
        .ok_or_else(|| format!("Selected window does not expose {attribute}"))?;
    unsafe { ax_perform_action(button.as_ptr(), "AXPress") }
}

fn window_action(target: &MacTarget, action: &str) -> Result<Value, String> {
    let act = action.trim().to_ascii_lowercase();
    let window = find_ax_window(target)?;
    match act.as_str() {
        "activate" | "focus" => {
            activate_pid(target.pid)?;
            unsafe { ax_perform_action(window.as_ptr(), "AXRaise") }?;
            Ok(json!({ "ok": true, "action": act }))
        }
        "restore" => {
            unsafe { ax_perform_action(window.as_ptr(), "AXRaise") }?;
            Ok(json!({ "ok": true, "action": act }))
        }
        "minimize" => {
            ax_press_child(&window, "AXMinimizeButton")?;
            Ok(json!({ "ok": true, "action": act }))
        }
        "maximize" => {
            ax_press_child(&window, "AXZoomButton")?;
            Ok(json!({ "ok": true, "action": act }))
        }
        "close" => {
            ax_press_child(&window, "AXCloseButton")?;
            Ok(json!({ "ok": true, "action": act }))
        }
        other => Err(format!("unsupported window action '{other}'")),
    }
}

struct TempFileGuard(PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn encode_resized_jpeg(path: &PathBuf) -> Result<(Vec<u8>, u32, u32), String> {
    let bytes = std::fs::read(path).map_err(|e| format!("failed reading screenshot: {e}"))?;
    let img =
        image::load_from_memory(&bytes).map_err(|e| format!("failed decoding screenshot: {e}"))?;
    let (w, h) = (img.width(), img.height());
    let resized = if w.max(h) > MAX_EDGE {
        let scale = MAX_EDGE as f64 / w.max(h) as f64;
        let nw = (w as f64 * scale).round().max(1.0) as u32;
        let nh = (h as f64 * scale).round().max(1.0) as u32;
        img.resize(nw, nh, image::imageops::FilterType::Triangle)
    } else {
        img
    };
    let (fw, fh) = (resized.width(), resized.height());
    let mut cursor = std::io::Cursor::new(Vec::new());
    resized
        .write_to(&mut cursor, image::ImageFormat::Jpeg)
        .map_err(|e| format!("failed encoding JPEG: {e}"))?;
    Ok((cursor.into_inner(), fw, fh))
}

fn capture_window_bytes(target: &MacTarget) -> Result<(Vec<u8>, u32, u32, &'static str), String> {
    if unsafe { CGPreflightScreenCaptureAccess() == 0 } {
        return Err(
            "Screen Recording permission required. Enable PRAgent in System Settings → Privacy & Security → Screen Recording, or call cua.openPermissionSettings('screen')."
                .into(),
        );
    }
    let tmp =
        TempFileGuard(std::env::temp_dir().join(format!("pragent-mac-{}.jpg", Uuid::new_v4())));
    let by_id = Command::new("/usr/sbin/screencapture")
        .args(["-x", "-o", "-t", "jpg", "-l", &target.window_id.to_string()])
        .arg(&tmp.0)
        .status()
        .map_err(|e| format!("screencapture failed: {e}"))?;
    if !by_id.success() || !tmp.0.is_file() {
        return Err("screencapture failed for the selected window; refusing to capture a screen region instead.".into());
    }
    let (jpeg, w, h) = encode_resized_jpeg(&tmp.0)?;
    Ok((jpeg, w, h, "screencapture-window"))
}

fn capture_screen_bytes() -> Result<(Vec<u8>, u32, u32, [i32; 4]), String> {
    if unsafe { CGPreflightScreenCaptureAccess() == 0 } {
        return Err(
            "Screen Recording permission required. Call cua.openPermissionSettings('screen')."
                .into(),
        );
    }
    let bounds = unsafe { CGDisplayBounds(CGMainDisplayID()) };
    let rect = [
        bounds.origin.x.round() as i32,
        bounds.origin.y.round() as i32,
        bounds.size.width.round().max(1.0) as i32,
        bounds.size.height.round().max(1.0) as i32,
    ];
    let tmp =
        TempFileGuard(std::env::temp_dir().join(format!("pragent-mac-scr-{}.jpg", Uuid::new_v4())));
    let status = Command::new("/usr/sbin/screencapture")
        .args(["-x", "-t", "jpg"])
        .arg(&tmp.0)
        .status()
        .map_err(|e| format!("screencapture failed: {e}"))?;
    if !status.success() {
        return Err("screencapture failed for main display".into());
    }
    let (jpeg, w, h) = encode_resized_jpeg(&tmp.0)?;
    Ok((jpeg, w, h, rect))
}

fn inspect_ax(target: &MacTarget, dims: [u32; 2]) -> Result<Value, String> {
    if unsafe { AXIsProcessTrusted() == 0 } {
        return Err(
            "Accessibility permission required. Enable PRAgent in System Settings → Privacy & Security → Accessibility, or call cua.openPermissionSettings('accessibility')."
                .into(),
        );
    }
    let app = unsafe { CfOwned::from_owned(AXUIElementCreateApplication(target.pid)) }
        .ok_or("AXUIElementCreateApplication returned null")?;
    let mut controls = Vec::new();
    let mut truncated = false;
    let [bx, by, bw, bh] = target.bounds;
    let sx = if bw > 0 {
        dims[0] as f64 / bw as f64
    } else {
        1.0
    };
    let sy = if bh > 0 {
        dims[1] as f64 / bh as f64
    } else {
        1.0
    };

    unsafe {
        if let Some(windows) = ax_attr(app.as_ptr(), "AXWindows") {
            let count = CFArrayGetCount(windows.as_ptr()).min(4);
            for i in 0..count {
                let win = CFArrayGetValueAtIndex(windows.as_ptr(), i);
                if win.is_null() {
                    continue;
                }
                walk_ax(
                    win,
                    0,
                    [bx as f64, by as f64, sx, sy],
                    &mut controls,
                    &mut truncated,
                );
            }
        }
    }
    Ok(json!({
        "controls": controls,
        "truncated": truncated,
    }))
}

unsafe fn walk_ax(
    el: AXUIElementRef,
    depth: usize,
    xf: [f64; 4],
    out: &mut Vec<Value>,
    truncated: &mut bool,
) {
    if depth > MAX_DEPTH || out.len() >= MAX_NODES {
        *truncated = true;
        return;
    }
    let role_raw = ax_attr(el, "AXRole")
        .and_then(|v| read_cf_string(v.as_ptr()))
        .unwrap_or_default();
    let subrole = ax_attr(el, "AXSubrole")
        .and_then(|v| read_cf_string(v.as_ptr()))
        .unwrap_or_default();
    let secure = role_raw == "AXSecureTextField" || subrole == "AXSecureTextField";
    let role = match role_raw.as_str() {
        "AXButton" => "button",
        "AXTextField" | "AXTextArea" | "AXSecureTextField" => "field",
        "AXStaticText" => "text",
        "AXLink" => "link",
        "AXCheckBox" => "checkbox",
        "AXRadioButton" => "radio",
        "AXPopUpButton" | "AXComboBox" => "combobox",
        "AXMenuItem" => "menuitem",
        "AXTab" => "tab",
        "AXImage" => "image",
        "AXWindow" => "window",
        _ => "group",
    };
    let name = ax_attr(el, "AXTitle")
        .or_else(|| ax_attr(el, "AXDescription"))
        .and_then(|v| read_cf_string(v.as_ptr()))
        .unwrap_or_default();
    let enabled = ax_attr(el, "AXEnabled")
        .and_then(|v| read_cf_bool(v.as_ptr()))
        .unwrap_or(true);
    let mut item = Map::new();
    let include = !matches!(role, "group") || !name.trim().is_empty() || secure;
    if include {
        item.insert("index".into(), json!(out.len()));
        item.insert("role".into(), json!(role));
        item.insert("enabled".into(), json!(enabled));
        if !name.trim().is_empty() {
            item.insert(
                "name".into(),
                json!(name.chars().take(200).collect::<String>()),
            );
        }
        if secure {
            item.insert("secure".into(), json!(true));
        } else if role == "field" {
            if let Some(val) = ax_attr(el, "AXValue").and_then(|v| read_cf_string(v.as_ptr())) {
                item.insert(
                    "value".into(),
                    json!(val.chars().take(200).collect::<String>()),
                );
            }
        }
        if let (Some(pos), Some(sz)) = (ax_point(el, "AXPosition"), ax_size(el, "AXSize")) {
            let x = ((pos.x - xf[0]) * xf[2]).round() as i64;
            let y = ((pos.y - xf[1]) * xf[3]).round() as i64;
            let w = (sz.width * xf[2]).round() as i64;
            let h = (sz.height * xf[3]).round() as i64;
            if w > 0 && h > 0 {
                item.insert(
                    "bounds".into(),
                    json!({ "x": x, "y": y, "width": w, "height": h }),
                );
                item.insert("center".into(), json!({ "x": x + w / 2, "y": y + h / 2 }));
            }
        }
        out.push(Value::Object(item));
    }
    if secure {
        return;
    }
    if let Some(children) = ax_attr(el, "AXChildren") {
        let count = CFArrayGetCount(children.as_ptr()).min(64);
        for i in 0..count {
            if out.len() >= MAX_NODES {
                *truncated = true;
                break;
            }
            let child = CFArrayGetValueAtIndex(children.as_ptr(), i);
            if !child.is_null() {
                walk_ax(child, depth + 1, xf, out, truncated);
            }
        }
    }
}

fn query_controls(
    controls: &[Value],
    role: Option<&str>,
    name: Option<&str>,
    id: Option<&str>,
    text: Option<&str>,
    limit: usize,
) -> Vec<Value> {
    let role_q = role
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let name_q = name
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let id_q = id
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let text_q = text
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    controls
        .iter()
        .filter(|c| {
            let cr = c["role"].as_str().unwrap_or_default().to_ascii_lowercase();
            let cn = c["name"].as_str().unwrap_or_default().to_lowercase();
            let cid = c["id"].as_str().unwrap_or_default().to_lowercase();
            let cv = c["value"].as_str().unwrap_or_default().to_lowercase();
            role_q.as_deref().is_none_or(|q| cr == q)
                && name_q.as_deref().is_none_or(|q| cn.contains(q))
                && id_q.as_deref().is_none_or(|q| cid.contains(q))
                && text_q
                    .as_deref()
                    .is_none_or(|q| cn.contains(q) || cv.contains(q) || cid.contains(q))
        })
        .take(limit.clamp(1, 100))
        .cloned()
        .collect()
}

fn keycode_for(raw: &str) -> Result<(CGKeyCode, CGEventFlags), String> {
    let k = raw.trim().to_ascii_lowercase();
    let code = match k.as_str() {
        "cmd" | "command" | "meta" | "super" => return Ok((55, K_CG_EVENT_FLAG_MASK_COMMAND)),
        "ctrl" | "control" => return Ok((59, K_CG_EVENT_FLAG_MASK_CONTROL)),
        "alt" | "option" => return Ok((58, K_CG_EVENT_FLAG_MASK_ALTERNATE)),
        "shift" => return Ok((56, K_CG_EVENT_FLAG_MASK_SHIFT)),
        "enter" | "return" => 36,
        "tab" => 48,
        "space" | " " => 49,
        "backspace" | "delete" => 51,
        "forwarddelete" | "del" => 117,
        "escape" | "esc" => 53,
        "left" | "arrowleft" => 123,
        "right" | "arrowright" => 124,
        "down" | "arrowdown" => 125,
        "up" | "arrowup" => 126,
        "home" => 115,
        "end" => 119,
        "pageup" | "pgup" => 116,
        "pagedown" | "pgdn" => 121,
        "f1" => 122,
        "f2" => 120,
        "f3" => 99,
        "f4" => 118,
        "f5" => 96,
        "f6" => 97,
        "f7" => 98,
        "f8" => 100,
        "f9" => 101,
        "f10" => 109,
        "f11" => 103,
        "f12" => 111,
        "a" => 0,
        "s" => 1,
        "d" => 2,
        "f" => 3,
        "h" => 4,
        "g" => 5,
        "z" => 6,
        "x" => 7,
        "c" => 8,
        "v" => 9,
        "b" => 11,
        "q" => 12,
        "w" => 13,
        "e" => 14,
        "r" => 15,
        "y" => 16,
        "t" => 17,
        "1" => 18,
        "2" => 19,
        "3" => 20,
        "4" => 21,
        "6" => 22,
        "5" => 23,
        "=" => 24,
        "9" => 25,
        "7" => 26,
        "-" => 27,
        "8" => 28,
        "0" => 29,
        "]" => 30,
        "o" => 31,
        "u" => 32,
        "[" => 33,
        "i" => 34,
        "p" => 35,
        "l" => 37,
        "j" => 38,
        "'" => 39,
        "k" => 40,
        ";" => 41,
        "\\" => 42,
        "," => 43,
        "/" => 44,
        "n" => 45,
        "m" => 46,
        "." => 47,
        "`" => 50,
        other => return Err(format!("unsupported macOS key '{other}'")),
    };
    Ok((code, 0))
}

fn post_event(event: CGEventRef, pid: Option<i32>) {
    if event.is_null() {
        return;
    }
    unsafe {
        match pid {
            Some(target_pid) => CGEventPostToPid(target_pid, event),
            None => CGEventPost(K_CG_HID_EVENT_TAP, event),
        }
        CFRelease(event as CFTypeRef);
    }
}

fn resolve_point(entry: &MacEntry, x: i32, y: i32) -> CGPoint {
    let [bx, by, bw, bh] = entry.target.bounds;
    if let Some(obs) = &entry.observation {
        if obs.width > 0 && obs.height > 0 && obs.bounds == entry.target.bounds {
            return CGPoint {
                x: bx as f64 + (x as f64 + 0.5) * bw as f64 / obs.width as f64,
                y: by as f64 + (y as f64 + 0.5) * bh as f64 / obs.height as f64,
            };
        }
    }
    CGPoint {
        x: (bx + x) as f64,
        y: (by + y) as f64,
    }
}

fn cg_click(pt: CGPoint, button: &str, count: u32, pid: Option<i32>) {
    let (down_t, up_t, btn) = match button.trim().to_ascii_lowercase().as_str() {
        "right" => (
            K_CG_EVENT_RIGHT_MOUSE_DOWN,
            K_CG_EVENT_RIGHT_MOUSE_UP,
            K_CG_MOUSE_BUTTON_RIGHT,
        ),
        "middle" => (
            K_CG_EVENT_OTHER_MOUSE_DOWN,
            K_CG_EVENT_OTHER_MOUSE_UP,
            K_CG_MOUSE_BUTTON_CENTER,
        ),
        _ => (
            K_CG_EVENT_LEFT_MOUSE_DOWN,
            K_CG_EVENT_LEFT_MOUSE_UP,
            K_CG_MOUSE_BUTTON_LEFT,
        ),
    };
    for i in 1..=count.clamp(1, 3) {
        unsafe {
            let down = CGEventCreateMouseEvent(std::ptr::null(), down_t, pt, btn);
            if !down.is_null() {
                CGEventSetIntegerValueField(down, K_CG_MOUSE_EVENT_CLICK_STATE, i as i64);
                post_event(down, pid);
            }
            let up = CGEventCreateMouseEvent(std::ptr::null(), up_t, pt, btn);
            if !up.is_null() {
                CGEventSetIntegerValueField(up, K_CG_MOUSE_EVENT_CLICK_STATE, i as i64);
                post_event(up, pid);
            }
        }
    }
}

fn cg_hotkey(keys: &[String], pid: Option<i32>) -> Result<(), String> {
    if keys.is_empty() {
        return Err("hotkey requires at least one key".into());
    }
    let mut flags: CGEventFlags = 0;
    let mut main_key = None;
    for k in keys {
        let (code, mask) = keycode_for(k)?;
        if mask != 0 {
            flags |= mask;
        } else {
            main_key = Some(code);
        }
    }
    let Some(code) = main_key else {
        return Ok(());
    };
    unsafe {
        let down = CGEventCreateKeyboardEvent(std::ptr::null(), code, 1);
        if !down.is_null() {
            CGEventSetFlags(down, flags);
            post_event(down, pid);
        }
        let up = CGEventCreateKeyboardEvent(std::ptr::null(), code, 0);
        if !up.is_null() {
            CGEventSetFlags(up, flags);
            post_event(up, pid);
        }
    }
    Ok(())
}

fn cg_type(text: &str, method: &str, pid: Option<i32>) -> Result<&'static str, String> {
    if text.is_empty() {
        return Err("text must not be empty".into());
    }
    let use_paste = method.eq_ignore_ascii_case("paste") || text.chars().count() > 120;
    if use_paste && pid.is_none() {
        if let Ok(mut cb) = arboard::Clipboard::new() {
            let prev = cb.get_text().ok();
            if cb.set_text(text.to_string()).is_ok() {
                thread::sleep(Duration::from_millis(20));
                let _ = cg_hotkey(&["cmd".into(), "v".into()], None);
                thread::sleep(Duration::from_millis(120));
                if let Some(p) = prev {
                    let _ = cb.set_text(p);
                }
                return Ok("cg-paste");
            }
        }
    }
    let utf16: Vec<UniChar> = text.encode_utf16().collect();
    for chunk in utf16.chunks(20) {
        unsafe {
            let down = CGEventCreateKeyboardEvent(std::ptr::null(), 0, 1);
            if !down.is_null() {
                CGEventKeyboardSetUnicodeString(down, chunk.len(), chunk.as_ptr());
                post_event(down, pid);
            }
            let up = CGEventCreateKeyboardEvent(std::ptr::null(), 0, 0);
            if !up.is_null() {
                CGEventKeyboardSetUnicodeString(up, chunk.len(), chunk.as_ptr());
                post_event(up, pid);
            }
        }
    }
    Ok(if pid.is_some() {
        "cgevent-pid-unicode"
    } else {
        "cgevent-unicode"
    })
}

fn cg_scroll(pt: CGPoint, dy: i32, dx: i32, pid: Option<i32>) {
    unsafe {
        if pid.is_none() {
            let mv = CGEventCreateMouseEvent(
                std::ptr::null(),
                K_CG_EVENT_MOUSE_MOVED,
                pt,
                K_CG_MOUSE_BUTTON_LEFT,
            );
            post_event(mv, None);
        }
        let ev = CGEventCreateScrollWheelEvent(
            std::ptr::null(),
            K_CG_SCROLL_EVENT_UNIT_LINE,
            2,
            dy.clamp(-20, 20),
            dx.clamp(-20, 20),
        );
        post_event(ev, pid);
    }
}

fn cg_drag(from: CGPoint, to: CGPoint, button: &str) {
    let (down_t, drag_t, up_t, btn) = match button.trim().to_ascii_lowercase().as_str() {
        "right" => (
            K_CG_EVENT_RIGHT_MOUSE_DOWN,
            K_CG_EVENT_RIGHT_MOUSE_DRAGGED,
            K_CG_EVENT_RIGHT_MOUSE_UP,
            K_CG_MOUSE_BUTTON_RIGHT,
        ),
        "middle" => (
            K_CG_EVENT_OTHER_MOUSE_DOWN,
            K_CG_EVENT_OTHER_MOUSE_DRAGGED,
            K_CG_EVENT_OTHER_MOUSE_UP,
            K_CG_MOUSE_BUTTON_CENTER,
        ),
        _ => (
            K_CG_EVENT_LEFT_MOUSE_DOWN,
            K_CG_EVENT_LEFT_MOUSE_DRAGGED,
            K_CG_EVENT_LEFT_MOUSE_UP,
            K_CG_MOUSE_BUTTON_LEFT,
        ),
    };
    unsafe {
        post_event(
            CGEventCreateMouseEvent(std::ptr::null(), down_t, from, btn),
            None,
        );
        for step in 1..=10 {
            let t = step as f64 / 10.0;
            let p = CGPoint {
                x: from.x + (to.x - from.x) * t,
                y: from.y + (to.y - from.y) * t,
            };
            post_event(
                CGEventCreateMouseEvent(std::ptr::null(), drag_t, p, btn),
                None,
            );
            thread::sleep(Duration::from_millis(12));
        }
        post_event(
            CGEventCreateMouseEvent(std::ptr::null(), up_t, to, btn),
            None,
        );
    }
}

unsafe fn find_ax_at(el: AXUIElementRef, pt: CGPoint, depth: usize) -> Option<CfOwned> {
    if depth > MAX_DEPTH {
        return None;
    }
    let pos = ax_point(el, "AXPosition");
    let sz = ax_size(el, "AXSize");
    if let (Some(p), Some(s)) = (pos, sz) {
        if pt.x < p.x || pt.y < p.y || pt.x > p.x + s.width || pt.y > p.y + s.height {
            return None;
        }
    }
    if let Some(children) = ax_attr(el, "AXChildren") {
        let count = CFArrayGetCount(children.as_ptr()).min(64);
        for i in (0..count).rev() {
            let child = CFArrayGetValueAtIndex(children.as_ptr(), i);
            if !child.is_null() {
                if let Some(hit) = find_ax_at(child, pt, depth + 1) {
                    return Some(hit);
                }
            }
        }
    }
    let role = ax_attr(el, "AXRole")
        .and_then(|v| read_cf_string(v.as_ptr()))
        .unwrap_or_default();
    if role == "AXSecureTextField" {
        return None;
    }
    if pos.is_some() && sz.is_some() {
        CFRetain(el);
        CfOwned::from_owned(el)
    } else {
        None
    }
}

fn ax_press_at(target: &MacTarget, pt: CGPoint) -> bool {
    let Ok(window) = find_ax_window(target) else {
        return false;
    };
    unsafe {
        if let Some(hit) = find_ax_at(window.as_ptr(), pt, 0) {
            return ax_perform_action(hit.as_ptr(), "AXPress").is_ok();
        }
    }
    false
}

fn ax_set_value_at(target: &MacTarget, pt: CGPoint, value: &str) -> bool {
    let Ok(window) = find_ax_window(target) else {
        return false;
    };
    unsafe {
        if let Some(hit) = find_ax_at(window.as_ptr(), pt, 0) {
            let role = ax_attr(hit.as_ptr(), "AXRole")
                .and_then(|v| read_cf_string(v.as_ptr()))
                .unwrap_or_default();
            let subrole = ax_attr(hit.as_ptr(), "AXSubrole")
                .and_then(|v| read_cf_string(v.as_ptr()))
                .unwrap_or_default();
            if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
                return false;
            }
            return ax_set_string(hit.as_ptr(), "AXValue", value).is_ok();
        }
    }
    false
}

fn resolve_window_token(identifier: &Value) -> Result<(String, MacTarget), String> {
    let all = register_windows(enumerate_windows(true));
    let get = |tok: &str| get_entry(tok).map(|e| (tok.to_string(), e.target));
    if let Some(raw) = identifier.as_str() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("getApp identifier must not be empty".into());
        }
        if let Ok(found) = get(trimmed) {
            return Ok(found);
        }
        let q = trimmed.to_lowercase();
        let exact: Vec<&Value> = all
            .iter()
            .filter(|w| {
                w["process"].as_str().unwrap_or_default().to_lowercase() == q
                    || w["title"].as_str().unwrap_or_default().to_lowercase() == q
            })
            .collect();
        let hits = if !exact.is_empty() {
            exact
        } else {
            all.iter()
                .filter(|w| {
                    w["process"]
                        .as_str()
                        .unwrap_or_default()
                        .to_lowercase()
                        .contains(&q)
                        || w["title"]
                            .as_str()
                            .unwrap_or_default()
                            .to_lowercase()
                            .contains(&q)
                })
                .collect()
        };
        if hits.is_empty() {
            return Err(format!(
                "No running macOS window matches '{trimmed}'. Call cua.listWindows() or cua.launchApp('{trimmed}')."
            ));
        }
        if hits.len() > 1 {
            let unique_title: Vec<&&Value> = hits
                .iter()
                .filter(|w| w["title"].as_str().unwrap_or_default().to_lowercase() == q)
                .collect();
            if unique_title.len() == 1 {
                if let Some(tok) = unique_title[0]["window"].as_str() {
                    return get(tok);
                }
            }
            let candidates: Vec<Value> = hits
                .iter()
                .take(8)
                .map(|w| {
                    json!({
                        "window": w["window"],
                        "title": w["title"],
                        "process": w["process"],
                        "pid": w["pid"],
                        "foreground": w["foreground"],
                    })
                })
                .collect();
            return Err(format!(
                "Ambiguous window query '{trimmed}' matched {} windows. Pass an exact opaque token or {{ pid }}. Candidates: {}",
                hits.len(),
                Value::Array(candidates)
            ));
        }
        if let Some(tok) = hits[0]["window"].as_str() {
            return get(tok);
        }
    }
    if let Some(obj) = identifier.as_object() {
        if let Some(tok) = obj.get("window").and_then(Value::as_str) {
            return get(tok);
        }
        let pid = obj.get("pid").and_then(Value::as_i64);
        let hit = all
            .iter()
            .find(|w| pid.is_none_or(|p| w["pid"].as_i64() == Some(p)));
        if let Some(tok) = hit.and_then(|w| w["window"].as_str()) {
            return get(tok);
        }
    }
    Err("Invalid identifier for cua.getApp()".into())
}

pub(super) fn dispatch(
    name: &str,
    args: &Value,
    dispatch: &InputDispatch,
) -> Result<ToolExecutionOutput, String> {
    if dispatch.cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    match name {
        "computer_windows" => {
            let windows = register_windows(enumerate_windows(false));
            Ok(ToolExecutionOutput::text(
                json!({ "windows": windows, "platform": "macos" }).to_string(),
            ))
        }
        "computer_launch_app" => {
            let app = args["app"].as_str().unwrap_or_default();
            let (resolved, matched) = launch_app(
                app,
                args.get("args").and_then(Value::as_str),
                args.get("waitMs").and_then(Value::as_u64).unwrap_or(1500),
                args.get("activate")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
            )?;
            let windows = register_windows(matched);
            Ok(ToolExecutionOutput::text(
                json!({ "launched": true, "target": app, "resolvedPath": resolved, "windows": windows })
                    .to_string(),
            ))
        }
        "computer_activate_window" => {
            let token = require_window(args)?;
            let entry = get_entry(&token)?;
            let action = args
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("activate");
            let res = window_action(&entry.target, action)?;
            Ok(ToolExecutionOutput::text(res.to_string()))
        }
        "computer_observe" => {
            let token = require_window(args)?;
            let entry = get_entry(&token)?;
            let (jpeg, w, h, engine) = capture_window_bytes(&entry.target)?;
            let id = Uuid::new_v4().to_string();
            if let Some(cur) = registry()
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get_mut(&token)
            {
                cur.observation = Some(Arc::new(MacObs {
                    id: id.clone(),
                    intent: dispatch.intent,
                    width: w,
                    height: h,
                    bounds: entry.target.bounds,
                }));
            }
            let b = &entry.target.bounds;
            let meta = json!({
                "window": token,
                "width": w,
                "height": h,
                "bounds": { "x": b[0], "y": b[1], "width": b[2], "height": b[3] },
                "coordinateSpace": "screenshot",
                "frameSettled": true,
                "captureEngine": engine,
            });
            Ok(ToolExecutionOutput {
                content: vec![
                    ToolResultContentPart::Text {
                        text: meta.to_string(),
                    },
                    ToolResultContentPart::Image {
                        data: BASE64.encode(&jpeg),
                        mime_type: "image/jpeg".into(),
                    },
                ],
                is_error: false,
                details: Some(json!({ "observationId": id, "frameSettled": true })),
            })
        }
        "computer_inspect" => {
            let token = require_window(args)?;
            let entry = get_entry(&token)?;
            let b = &entry.target.bounds;
            let dims = entry
                .observation
                .as_ref()
                .map_or([b[2].max(1) as u32, b[3].max(1) as u32], |o| {
                    [o.width, o.height]
                });
            let mut ax = inspect_ax(&entry.target, dims)?;
            ax["window"] = json!(token);
            ax["width"] = json!(dims[0]);
            ax["height"] = json!(dims[1]);
            Ok(ToolExecutionOutput::text(ax.to_string()))
        }
        "computer_click" => {
            let token = require_window(args)?;
            let entry = get_entry(&token)?;
            let x = args["x"].as_i64().unwrap_or(0) as i32;
            let y = args["y"].as_i64().unwrap_or(0) as i32;
            let pt = resolve_point(&entry, x, y);
            let pid = if dispatch.input_mode == ComputerUseInputMode::Foreground {
                activate_pid(entry.target.pid)?;
                None
            } else {
                Some(entry.target.pid)
            };
            dispatch.mark_submitted();
            cg_click(pt, "left", 1, pid);
            Ok(ToolExecutionOutput::text(
                json!({ "window": token, "x": x, "y": y, "via": if pid.is_some() { "cgevent-pid" } else { "cgevent-fg" } }).to_string(),
            ))
        }
        "computer_type" => {
            let token = require_window(args)?;
            let entry = get_entry(&token)?;
            let text = args["text"].as_str().unwrap_or_default();
            let pid = if dispatch.input_mode == ComputerUseInputMode::Foreground {
                activate_pid(entry.target.pid)?;
                None
            } else {
                Some(entry.target.pid)
            };
            dispatch.mark_submitted();
            let via = cg_type(text, "auto", pid)?;
            Ok(ToolExecutionOutput::text(
                json!({ "window": token, "typedChars": text.chars().count(), "via": via })
                    .to_string(),
            ))
        }
        "computer_key" => {
            let token = require_window(args)?;
            let entry = get_entry(&token)?;
            let raw = args["key"].as_str().unwrap_or_default();
            let keys: Vec<String> = raw.split('+').map(|s| s.trim().to_string()).collect();
            let pid = if dispatch.input_mode == ComputerUseInputMode::Foreground {
                activate_pid(entry.target.pid)?;
                None
            } else {
                Some(entry.target.pid)
            };
            dispatch.mark_submitted();
            cg_hotkey(&keys, pid)?;
            Ok(ToolExecutionOutput::text(
                json!({ "window": token, "key": raw }).to_string(),
            ))
        }
        "computer_scroll" => {
            let token = require_window(args)?;
            let entry = get_entry(&token)?;
            let x = args["x"].as_i64().unwrap_or(0) as i32;
            let y = args["y"].as_i64().unwrap_or(0) as i32;
            let delta = args["delta"].as_i64().unwrap_or(0) as i32;
            let pt = resolve_point(&entry, x, y);
            let pid = (dispatch.input_mode != ComputerUseInputMode::Foreground)
                .then_some(entry.target.pid);
            dispatch.mark_submitted();
            cg_scroll(pt, delta, 0, pid);
            Ok(ToolExecutionOutput::text(
                json!({ "window": token, "x": x, "y": y, "delta": delta }).to_string(),
            ))
        }
        "computer_drag" => {
            let token = require_window(args)?;
            let entry = get_entry(&token)?;
            let from = resolve_point(
                &entry,
                args["x"].as_i64().unwrap_or(0) as i32,
                args["y"].as_i64().unwrap_or(0) as i32,
            );
            let to = resolve_point(
                &entry,
                args["toX"].as_i64().unwrap_or(0) as i32,
                args["toY"].as_i64().unwrap_or(0) as i32,
            );
            activate_pid(entry.target.pid)?;
            dispatch.mark_submitted();
            cg_drag(from, to, "left");
            Ok(ToolExecutionOutput::text(
                json!({ "window": token, "via": "cgevent-drag" }).to_string(),
            ))
        }
        other => Err(format!("unknown desktop tool: {other}")),
    }
}

pub(crate) mod repl {
    use super::*;

    type ActiveInterrupt = Arc<Mutex<Option<(Arc<AtomicBool>, Instant)>>>;

    struct CallEnv {
        intent: Uuid,
        input_mode: ComputerUseInputMode,
        allow_screenshots: bool,
        supports_image: bool,
        cancel: CancellationToken,
        handoff: Option<Arc<dyn ComputerHandoff>>,
        rt_handle: Option<tokio::runtime::Handle>,
        images: Vec<(String, String)>,
        last_screen: Option<crate::tools::computer::ScreenObs>,
    }

    impl CallEnv {
        fn resolve_screen_xy(&self, params: &Value, x_key: &str, y_key: &str) -> (f64, f64) {
            let x = params[x_key].as_f64().unwrap_or(0.0).round() as i32;
            let y = params[y_key].as_f64().unwrap_or(0.0).round() as i32;
            let space = params["coordSpace"].as_str().unwrap_or("auto");
            let (sx, sy) =
                crate::tools::computer::scale_screen_point(self.last_screen, x, y, space);
            (sx as f64, sy as f64)
        }

        fn push_image(&mut self, label: String, jpeg: &[u8]) -> usize {
            if self.images.len() >= MAX_IMAGES_PER_EVAL {
                self.images.remove(0);
            }
            self.images.push((label, BASE64.encode(jpeg)));
            self.images.len() - 1
        }

        fn require_screenshot(&self) -> Result<(), String> {
            if !self.supports_image {
                return Err("Current model does not support image input; use app.getAXState() or switch to a vision-capable model.".into());
            }
            if !self.allow_screenshots {
                return Err("Window screenshot permission is disabled in settings.".into());
            }
            Ok(())
        }

        fn effective_pid(&self, requested: Option<&str>, target_pid: i32) -> Option<i32> {
            match requested
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase()
                .as_str()
            {
                "foreground" | "fg" => None,
                "background" | "bg" => Some(target_pid),
                _ => match self.input_mode {
                    ComputerUseInputMode::Foreground => None,
                    ComputerUseInputMode::Background | ComputerUseInputMode::Auto => {
                        Some(target_pid)
                    }
                },
            }
        }
    }

    struct EvalRequest {
        code: String,
        timeout_ms: u64,
        env: CallEnv,
        interrupt: Arc<AtomicBool>,
        reply: Sender<EvalResponse>,
    }

    struct EvalResponse {
        output: Result<String, String>,
        images: Vec<(String, String)>,
    }

    struct ReplWorker {
        tx: Sender<EvalRequest>,
        _active_interrupt: ActiveInterrupt,
    }

    static SESSIONS: OnceLock<Mutex<HashMap<String, ReplWorker>>> = OnceLock::new();

    fn dispatch_rpc(env: &mut CallEnv, method: &str, params: &Value) -> Result<Value, String> {
        if env.cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        match method {
            "check_permissions" => Ok(check_permissions()),
            "open_permission_settings" => {
                open_permission_settings(params["kind"].as_str().unwrap_or("accessibility"))
            }
            "sleep" => {
                let ms = params["ms"].as_u64().unwrap_or(0).min(30_000);
                let deadline = Instant::now() + Duration::from_millis(ms);
                while Instant::now() < deadline {
                    if env.cancel.is_cancelled() {
                        return Err("cancelled".into());
                    }
                    thread::sleep(
                        deadline
                            .saturating_duration_since(Instant::now())
                            .min(Duration::from_millis(50)),
                    );
                }
                Ok(json!(true))
            }
            "list_apps" => Ok(discover_apps(params["query"].as_str())),
            "launch_app" => {
                let app = params["app"].as_str().unwrap_or_default();
                let (resolved, matched) = launch_app(
                    app,
                    params["args"].as_str(),
                    params["waitMs"].as_u64().unwrap_or(1500),
                    params["activate"].as_bool().unwrap_or(true),
                )?;
                Ok(
                    json!({ "launched": true, "target": app, "resolvedPath": resolved, "windows": register_windows(matched) }),
                )
            }
            "open_url" => open_url(params["url"].as_str().unwrap_or_default()),
            "list_windows" => {
                let q = params["query"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .to_lowercase();
                let inc = params["includeMinimized"].as_bool().unwrap_or(true);
                let mut rows = register_windows(enumerate_windows(inc));
                if !q.is_empty() {
                    rows.retain(|w| {
                        w["title"]
                            .as_str()
                            .unwrap_or_default()
                            .to_lowercase()
                            .contains(&q)
                            || w["process"]
                                .as_str()
                                .unwrap_or_default()
                                .to_lowercase()
                                .contains(&q)
                    });
                }
                Ok(json!({ "windows": rows }))
            }
            "get_app" => {
                let (tok, t) = resolve_window_token(&params["identifier"])?;
                let b = &t.bounds;
                Ok(
                    json!({ "window": tok, "title": t.title, "process": t.process, "pid": t.pid, "minimized": t.minimized, "foreground": t.foreground, "bounds": { "x": b[0], "y": b[1], "width": b[2], "height": b[3] } }),
                )
            }
            "window_info" => {
                let tok = require_window(params)?;
                let e = get_entry(&tok)?;
                let b = &e.target.bounds;
                Ok(
                    json!({ "window": tok, "title": e.target.title, "process": e.target.process, "pid": e.target.pid, "minimized": e.target.minimized, "foreground": e.target.foreground, "bounds": { "x": b[0], "y": b[1], "width": b[2], "height": b[3] } }),
                )
            }
            "window_action" => {
                let tok = require_window(params)?;
                let e = get_entry(&tok)?;
                window_action(&e.target, params["action"].as_str().unwrap_or("activate"))
            }
            "get_state" => {
                let b = unsafe { CGDisplayBounds(CGMainDisplayID()) };
                let windows = register_windows(enumerate_windows(true));
                let fg = windows.iter().find(|w| w["foreground"] == true).cloned();
                Ok(json!({
                    "platform": "macos",
                    "permissions": check_permissions(),
                    "screen": { "x": b.origin.x as i32, "y": b.origin.y as i32, "width": b.size.width as i32, "height": b.size.height as i32 },
                    "activeWindow": fg,
                    "windows": windows,
                }))
            }
            "inspect" => {
                let tok = require_window(params)?;
                let e = get_entry(&tok)?;
                let b = &e.target.bounds;
                let dims = e
                    .observation
                    .as_ref()
                    .map_or([b[2].max(1) as u32, b[3].max(1) as u32], |o| {
                        [o.width, o.height]
                    });
                let mut ax = inspect_ax(&e.target, dims)?;
                ax["window"] = json!(tok);
                Ok(ax)
            }
            "query" => {
                let tok = require_window(params)?;
                let e = get_entry(&tok)?;
                let b = &e.target.bounds;
                let dims = e
                    .observation
                    .as_ref()
                    .map_or([b[2].max(1) as u32, b[3].max(1) as u32], |o| {
                        [o.width, o.height]
                    });
                let ax = inspect_ax(&e.target, dims)?;
                let controls = ax["controls"].as_array().cloned().unwrap_or_default();
                Ok(json!(query_controls(
                    &controls,
                    params["role"].as_str(),
                    params["name"].as_str(),
                    params["id"].as_str(),
                    params["text"].as_str(),
                    params["limit"].as_u64().unwrap_or(20) as usize,
                )))
            }
            "screenshot" => {
                env.require_screenshot()?;
                let tok = require_window(params)?;
                let e = get_entry(&tok)?;
                let (jpeg, w, h, engine) = capture_window_bytes(&e.target)?;
                if let Some(cur) = registry()
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .get_mut(&tok)
                {
                    cur.observation = Some(Arc::new(MacObs {
                        id: Uuid::new_v4().to_string(),
                        intent: Some(env.intent),
                        width: w,
                        height: h,
                        bounds: e.target.bounds,
                    }));
                }
                let idx = env.push_image(format!("window:{tok}"), &jpeg);
                Ok(
                    json!({ "window": tok, "width": w, "height": h, "coordinateSpace": "screenshot", "captureEngine": engine, "imageIndex": idx }),
                )
            }
            "screen_screenshot" => {
                env.require_screenshot()?;
                let (jpeg, w, h, b) = capture_screen_bytes()?;
                env.last_screen = Some(crate::tools::computer::ScreenObs {
                    width: w,
                    height: h,
                    bounds: b,
                });
                let idx = env.push_image("screen".into(), &jpeg);
                let scale_x = if w > 0 { b[2] as f64 / w as f64 } else { 1.0 };
                let scale_y = if h > 0 { b[3] as f64 / h as f64 } else { 1.0 };
                Ok(json!({
                    "width": w,
                    "height": h,
                    "bounds": { "x": b[0], "y": b[1], "width": b[2], "height": b[3] },
                    "scaleX": scale_x,
                    "scaleY": scale_y,
                    "coordinateSpace": "screenshot",
                    "imageIndex": idx,
                }))
            }
            "browser_tabs" | "browser_open_tab" | "browser_activate_tab" | "browser_close_tab" => {
                crate::tools::computer::browser::cdp_dispatch(
                    method,
                    params,
                    env.rt_handle.as_ref(),
                )
            }
            "click" => {
                let tok = require_window(params)?;
                let e = get_entry(&tok)?;
                let x = params["x"].as_i64().unwrap_or(0) as i32;
                let y = params["y"].as_i64().unwrap_or(0) as i32;
                let pt = resolve_point(&e, x, y);
                let button = params["button"].as_str().unwrap_or("left");
                let count = params["count"].as_u64().unwrap_or(1) as u32;
                let pid = env.effective_pid(params["mode"].as_str(), e.target.pid);
                if pid.is_some()
                    && button.eq_ignore_ascii_case("left")
                    && count == 1
                    && ax_press_at(&e.target, pt)
                {
                    return Ok(json!({ "ok": true, "x": x, "y": y, "via": "ax-press" }));
                }
                if pid.is_none() {
                    activate_pid(e.target.pid)?;
                }
                cg_click(pt, button, count, pid);
                Ok(
                    json!({ "ok": true, "x": x, "y": y, "via": if pid.is_some() { "cgevent-pid" } else { "cgevent-fg" } }),
                )
            }
            "move_mouse" => {
                let tok = require_window(params)?;
                let e = get_entry(&tok)?;
                let pt = resolve_point(
                    &e,
                    params["x"].as_i64().unwrap_or(0) as i32,
                    params["y"].as_i64().unwrap_or(0) as i32,
                );
                unsafe {
                    post_event(
                        CGEventCreateMouseEvent(
                            std::ptr::null(),
                            K_CG_EVENT_MOUSE_MOVED,
                            pt,
                            K_CG_MOUSE_BUTTON_LEFT,
                        ),
                        None,
                    );
                }
                Ok(json!({ "ok": true }))
            }
            "drag" => {
                let tok = require_window(params)?;
                let e = get_entry(&tok)?;
                let from = resolve_point(
                    &e,
                    params["x"].as_i64().unwrap_or(0) as i32,
                    params["y"].as_i64().unwrap_or(0) as i32,
                );
                let to = resolve_point(
                    &e,
                    params["toX"].as_i64().unwrap_or(0) as i32,
                    params["toY"].as_i64().unwrap_or(0) as i32,
                );
                activate_pid(e.target.pid)?;
                cg_drag(from, to, params["button"].as_str().unwrap_or("left"));
                Ok(json!({ "ok": true, "via": "cgevent-drag" }))
            }
            "scroll" => {
                let tok = require_window(params)?;
                let e = get_entry(&tok)?;
                let pt = resolve_point(
                    &e,
                    params["x"].as_i64().unwrap_or(0) as i32,
                    params["y"].as_i64().unwrap_or(0) as i32,
                );
                let pid = env.effective_pid(params["mode"].as_str(), e.target.pid);
                cg_scroll(
                    pt,
                    params["deltaY"].as_i64().unwrap_or(0) as i32,
                    params["deltaX"].as_i64().unwrap_or(0) as i32,
                    pid,
                );
                Ok(json!({ "ok": true }))
            }
            "type_text" => {
                let tok = require_window(params)?;
                let e = get_entry(&tok)?;
                let text = params["text"].as_str().unwrap_or_default();
                let pid = env.effective_pid(params["mode"].as_str(), e.target.pid);
                if pid.is_none() {
                    activate_pid(e.target.pid)?;
                }
                let via = cg_type(text, params["method"].as_str().unwrap_or("auto"), pid)?;
                Ok(json!({ "ok": true, "typedChars": text.chars().count(), "via": via }))
            }
            "set_value" => {
                let tok = require_window(params)?;
                let e = get_entry(&tok)?;
                let val = params["value"].as_str().unwrap_or_default();
                let pt = resolve_point(
                    &e,
                    params["x"].as_i64().unwrap_or(0) as i32,
                    params["y"].as_i64().unwrap_or(0) as i32,
                );
                if ax_set_value_at(&e.target, pt, val) {
                    return Ok(json!({ "ok": true, "via": "ax-set-value" }));
                }
                let pid = env.effective_pid(params["mode"].as_str(), e.target.pid);
                cg_click(pt, "left", 1, pid);
                let _ = cg_hotkey(&["cmd".into(), "a".into()], pid);
                let via = cg_type(val, "auto", pid)?;
                Ok(json!({ "ok": true, "via": via }))
            }
            "hotkey" => {
                let tok = require_window(params)?;
                let e = get_entry(&tok)?;
                let keys: Vec<String> = params["keys"]
                    .as_array()
                    .ok_or("hotkey needs keys array")?
                    .iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect();
                let pid = env.effective_pid(params["mode"].as_str(), e.target.pid);
                if pid.is_none() {
                    activate_pid(e.target.pid)?;
                }
                cg_hotkey(&keys, pid)?;
                Ok(json!({ "ok": true, "keys": keys }))
            }
            "screen_click" => {
                let (x, y) = env.resolve_screen_xy(params, "x", "y");
                cg_click(
                    CGPoint { x, y },
                    params["button"].as_str().unwrap_or("left"),
                    params["count"].as_u64().unwrap_or(1) as u32,
                    None,
                );
                Ok(json!({ "ok": true, "x": x, "y": y }))
            }
            "screen_move_mouse" => {
                let (x, y) = env.resolve_screen_xy(params, "x", "y");
                let pt = CGPoint { x, y };
                unsafe {
                    post_event(
                        CGEventCreateMouseEvent(
                            std::ptr::null(),
                            K_CG_EVENT_MOUSE_MOVED,
                            pt,
                            K_CG_MOUSE_BUTTON_LEFT,
                        ),
                        None,
                    );
                }
                Ok(json!({ "ok": true, "x": x, "y": y }))
            }
            "screen_drag" => {
                let (x, y) = env.resolve_screen_xy(params, "x", "y");
                let (tx, ty) = env.resolve_screen_xy(params, "toX", "toY");
                cg_drag(
                    CGPoint { x, y },
                    CGPoint { x: tx, y: ty },
                    params["button"].as_str().unwrap_or("left"),
                );
                Ok(json!({ "ok": true, "x": x, "y": y, "toX": tx, "toY": ty }))
            }
            "screen_scroll" => {
                let (x, y) = env.resolve_screen_xy(params, "x", "y");
                cg_scroll(
                    CGPoint { x, y },
                    params["deltaY"].as_i64().unwrap_or(0) as i32,
                    params["deltaX"].as_i64().unwrap_or(0) as i32,
                    None,
                );
                Ok(json!({ "ok": true, "x": x, "y": y }))
            }
            "screen_type" => {
                let via = cg_type(
                    params["text"].as_str().unwrap_or_default(),
                    params["method"].as_str().unwrap_or("auto"),
                    None,
                )?;
                Ok(json!({ "ok": true, "via": via }))
            }
            "screen_hotkey" => {
                let keys: Vec<String> = params["keys"]
                    .as_array()
                    .ok_or("screen_hotkey needs keys array")?
                    .iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect();
                cg_hotkey(&keys, None)?;
                Ok(json!({ "ok": true, "keys": keys }))
            }
            "clipboard_read" => {
                let mut cb =
                    arboard::Clipboard::new().map_err(|e| format!("clipboard error: {e}"))?;
                Ok(json!({ "text": cb.get_text().unwrap_or_default() }))
            }
            "clipboard_write" => {
                let text = params["text"].as_str().unwrap_or_default();
                let mut cb =
                    arboard::Clipboard::new().map_err(|e| format!("clipboard error: {e}"))?;
                cb.set_text(text.to_string())
                    .map_err(|e| format!("clipboard error: {e}"))?;
                Ok(json!({ "ok": true }))
            }
            "wait_for_user" => {
                let message = params["message"]
                    .as_str()
                    .unwrap_or("请完成登录/授权后点击继续");
                let handoff = env
                    .handoff
                    .clone()
                    .ok_or("Interactive user handoff unavailable")?;
                let rt = env.rt_handle.clone().ok_or("Async runtime unavailable")?;
                let reply = rt
                    .block_on(handoff.wait_for_user(message, &env.cancel))
                    .map_err(|e| e.to_string())?;
                Ok(json!({ "resumed": true, "reply": reply }))
            }
            other => Err(format!("unknown cua method: {other}")),
        }
    }

    fn spawn_worker() -> Result<ReplWorker, String> {
        let (tx, rx): (Sender<EvalRequest>, Receiver<EvalRequest>) = mpsc::channel();
        let active_interrupt: ActiveInterrupt = Arc::new(Mutex::new(None));
        let interrupt_ref = active_interrupt.clone();
        let thread_interrupt = active_interrupt.clone();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        thread::Builder::new()
            .name("pragent-cua-repl-mac".into())
            .spawn(move || {
                let Ok(rt) = Runtime::new() else {
                    let _ = ready_tx.send(Err("Failed to initialize QuickJS".into()));
                    return;
                };
                rt.set_memory_limit(REPL_MEMORY_LIMIT);
                rt.set_max_stack_size(REPL_STACK_LIMIT);
                rt.set_interrupt_handler(Some(Box::new(move || {
                    interrupt_ref
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .as_ref()
                        .is_some_and(|(flag, deadline)| {
                            flag.load(Ordering::Acquire) || Instant::now() >= *deadline
                        })
                })));
                let Ok(ctx) = Context::full(&rt) else {
                    let _ = ready_tx.send(Err("Failed to create QuickJS context".into()));
                    return;
                };
                let shared_env: Rc<RefCell<Option<CallEnv>>> = Rc::new(RefCell::new(None));
                let env_for_rpc = shared_env.clone();
                let init = ctx.with(|c| -> Result<(), String> {
                    let f = Function::new(
                        c.clone(),
                        move |method: String, params_json: String| -> String {
                            let mut slot = env_for_rpc.borrow_mut();
                            let Some(env) = slot.as_mut() else {
                                return json!({ "ok": false, "error": "cua_repl env missing" })
                                    .to_string();
                            };
                            let params: Value =
                                serde_json::from_str(&params_json).unwrap_or(Value::Null);
                            match dispatch_rpc(env, &method, &params) {
                                Ok(data) => json!({ "ok": true, "data": data }).to_string(),
                                Err(error) => json!({ "ok": false, "error": error }).to_string(),
                            }
                        },
                    )
                    .map_err(|e| e.to_string())?;
                    c.globals().set("__cua_rpc", f).map_err(|e| e.to_string())?;
                    let _: JsValue = c.eval(CUA_PRELUDE).map_err(|e| e.to_string())?;
                    Ok(())
                });
                if let Err(e) = init {
                    let _ = ready_tx.send(Err(e));
                    return;
                }
                let _ = ready_tx.send(Ok(()));

                while let Ok(req) = rx.recv() {
                    let deadline = Instant::now() + Duration::from_millis(req.timeout_ms);
                    *thread_interrupt.lock().unwrap_or_else(|p| p.into_inner()) =
                        Some((req.interrupt.clone(), deadline));
                    *shared_env.borrow_mut() = Some(req.env);
                    let eval_out = ctx.with(|c| -> Result<String, String> {
                        let _: JsValue = c
                            .eval("globalThis.__cua_logs = [];")
                            .map_err(|e| e.to_string())?;
                        let prepared = crate::tools::computer::prepare_repl_code(&req.code);
                        let map_err = |e: rquickjs::Error| -> String {
                            if req.interrupt.load(Ordering::Acquire) || Instant::now() >= deadline {
                                format!(
                                    "cua_repl execution interrupted or timed out after {}ms",
                                    req.timeout_ms
                                )
                            } else {
                                e.to_string()
                            }
                        };
                        let promise: Promise = c.eval_promise(prepared).map_err(map_err)?;
                        let val = promise.finish::<JsValue>().map_err(map_err)?;
                        let ser: Function = c
                            .globals()
                            .get("__cua_serialize")
                            .map_err(|e| e.to_string())?;
                        let rendered: String = ser.call((val,)).map_err(|e| e.to_string())?;
                        let logs_json: String = c
                            .eval("JSON.stringify(globalThis.__cua_logs || [])")
                            .unwrap_or_else(|_| "[]".into());
                        let logs: Vec<String> =
                            serde_json::from_str(&logs_json).unwrap_or_default();
                        let mut sections = Vec::new();
                        if !logs.is_empty() {
                            sections.push(format!("Console:\n{}", logs.join("\n")));
                        }
                        if rendered != "undefined" || sections.is_empty() {
                            sections.push(format!("Result:\n{rendered}"));
                        }
                        let mut combined = sections.join("\n\n");
                        if combined.chars().count() > MAX_OUTPUT_CHARS {
                            combined = combined.chars().take(MAX_OUTPUT_CHARS).collect::<String>()
                                + "\n… (output truncated)";
                        }
                        Ok(combined)
                    });
                    let images = shared_env
                        .borrow_mut()
                        .take()
                        .map(|e| e.images)
                        .unwrap_or_default();
                    *thread_interrupt.lock().unwrap_or_else(|p| p.into_inner()) = None;
                    let _ = req.reply.send(EvalResponse {
                        output: eval_out,
                        images,
                    });
                }
            })
            .map_err(|e| format!("Failed to spawn macOS cua_repl thread: {e}"))?;
        ready_rx
            .recv()
            .map_err(|_| "macOS cua_repl worker exited".to_string())??;
        Ok(ReplWorker {
            tx,
            _active_interrupt: active_interrupt,
        })
    }

    pub(crate) async fn execute_repl(
        code: &str,
        reset: bool,
        timeout_ms: u64,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        if code.trim().is_empty() {
            return Ok(ToolExecutionOutput::error(
                "cua_repl requires non-empty JavaScript code.",
            ));
        }
        let sid = ctx.session_id.clone().unwrap_or_else(|| "default".into());
        let env = CallEnv {
            intent: ctx.computer_intent.unwrap_or_else(Uuid::new_v4),
            input_mode: ctx.computer_input_mode,
            allow_screenshots: ctx.computer_allow_screenshots,
            supports_image: ctx.supports_image,
            cancel: cancel.clone(),
            handoff: ctx.computer_handoff.clone(),
            rt_handle: tokio::runtime::Handle::try_current().ok(),
            images: Vec::new(),
            last_screen: None,
        };
        let interrupt = Arc::new(AtomicBool::new(false));
        let (reply_tx, reply_rx) = mpsc::channel();
        let tx = {
            let mut map = SESSIONS
                .get_or_init(|| Mutex::new(HashMap::new()))
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if reset {
                map.remove(&sid);
            }
            if !map.contains_key(&sid) {
                map.insert(sid.clone(), spawn_worker().map_err(AppError::Tool)?);
            }
            map.get(&sid).unwrap().tx.clone()
        };
        if tx
            .send(EvalRequest {
                code: code.to_string(),
                timeout_ms,
                env,
                interrupt: interrupt.clone(),
                reply: reply_tx,
            })
            .is_err()
        {
            return Err(AppError::Tool(
                "cua_repl worker failed to accept request".into(),
            ));
        }
        let resp = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                interrupt.store(true, Ordering::Release);
                return Err(AppError::Aborted);
            }
            res = tokio::task::spawn_blocking(move || reply_rx.recv()) => res
                .map_err(|e| AppError::Tool(format!("cua_repl join error: {e}")))?
                .map_err(|_| AppError::Tool("cua_repl worker stopped".into()))?,
        };
        let mut parts = Vec::new();
        match resp.output {
            Ok(mut body) => {
                if !resp.images.is_empty() {
                    let labels: Vec<String> = resp
                        .images
                        .iter()
                        .enumerate()
                        .map(|(i, (l, _))| format!("#{i} ({l})"))
                        .collect();
                    body.push_str(&format!("\n\nAttached screenshots: {}", labels.join(", ")));
                }
                parts.push(ToolResultContentPart::Text { text: body });
                for (_, data) in resp.images {
                    parts.push(ToolResultContentPart::Image {
                        data,
                        mime_type: "image/jpeg".into(),
                    });
                }
                Ok(ToolExecutionOutput {
                    content: parts,
                    is_error: false,
                    details: None,
                })
            }
            Err(err) => {
                if cancel.is_cancelled() {
                    return Err(AppError::Aborted);
                }
                parts.push(ToolResultContentPart::Text { text: err });
                for (_, data) in resp.images {
                    parts.push(ToolResultContentPart::Image {
                        data,
                        mime_type: "image/jpeg".into(),
                    });
                }
                Ok(ToolExecutionOutput {
                    content: parts,
                    is_error: true,
                    details: None,
                })
            }
        }
    }
}
