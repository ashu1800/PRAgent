// Windows desktop backend adapted from selected Rust modules of Freefall
// (https://github.com/walidboulanouar/freefall, commit
// 8fc22dd0255aebf05d1aa777dd2920ebdcdd472a, MIT License). See
// `src-tauri/third-party/freefall-LICENSE` and Freefall-NOTICE.md.
//
// Native, in-process variant of Freefall's Windows capabilities: no Python
// Brain, no MCP server, no network protocol and no global input injection.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

use crate::llm::ToolResultContentPart;
use crate::tools::ToolExecutionOutput;

mod capture;
pub(crate) mod continuous;
mod input;
mod uia;
mod window;

/// At most this many window tokens are kept per process. Re-enumeration drops
/// tokens for closed windows and windows outside the newest listed set.
const MAX_WINDOW_TOKENS: usize = 256;
pub(super) const STALE_FRAME: &str = "Missing or changed screenshot; call computer_observe again before clicking, dragging or scrolling";
#[cfg(test)]
const FIXTURE_INTENT: Uuid = Uuid::from_u128(1);

/// Pure window identity data. No HWND-derived OS object or COM pointer is kept
/// across calls; the raw handles are revalidated on every action.
#[derive(Clone, Debug)]
pub(super) struct Target {
    pub(super) hwnd: isize,
    /// UIA root / input thread root: the window itself, or a Store app's CoreWindow.
    pub(super) root_hwnd: isize,
    /// WebView2 的子窗口、独立进程及启动时间，和外层窗口一起校验。
    webview: Option<(isize, u32, u64)>,
    pub(super) pid: u32,
    pub(super) start_time: u64,
    pub(super) class: String,
    pub(super) title: String,
    pub(super) process: String,
    /// `[left, top, width, height]` physical screen pixels at last enumeration.
    pub(super) bounds: [i32; 4],
}

impl Target {
    // 截图、标题和授权保留宿主身份。UIA 和输入仅定位到绑定的网页子树。
    fn content(&self) -> std::borrow::Cow<'_, Self> {
        match self.webview {
            Some((hwnd, pid, start_time)) => std::borrow::Cow::Owned(Self {
                hwnd,
                root_hwnd: hwnd,
                pid,
                start_time,
                webview: None,
                class: "Chrome_WidgetWin_1".into(),
                ..self.clone()
            }),
            None => std::borrow::Cow::Borrowed(self),
        }
    }
}

/// Geometry of the latest screenshot used as the coordinate space for
/// `computer_click`, `computer_scroll` and `computer_drag`.
#[derive(Debug)]
pub(super) struct Observation {
    id: String,
    intent: Uuid,
    tiles: capture::PixelTiles,
    controls: Vec<window::Control>,
    pub(super) width: u32,
    pub(super) height: u32,
    /// `[left, top, width, height]` of the window when the screenshot was taken.
    pub(super) bounds: [i32; 4],
}

struct Entry {
    target: Target,
    observation: Option<Arc<Observation>>,
    /// 点击或拖动留下的后台输入目标只属于本次桌面意图，不随窗口令牌共享。
    focus_hint: Option<(Uuid, isize)>,
    /// 保留最近选择者，即使其任务已结束也不能让另一意图借用残留焦点。
    focus_owner: Option<Uuid>,
}

impl Entry {
    fn input_hint(&self, intent: Option<Uuid>) -> Result<Option<isize>, String> {
        if self.focus_owner.is_some() && self.focus_owner != intent {
            return Err(
                "Another desktop task selected this control; select the input target again".into(),
            );
        }
        match self.focus_hint {
            Some((owner, hwnd)) if Some(owner) == intent => Ok(Some(hwnd)),
            Some(_) => Err(
                "Another desktop task selected this control; select the input target again".into(),
            ),
            None => Ok(None),
        }
    }
}

fn registry() -> &'static Mutex<HashMap<String, Entry>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, Entry>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_registry() -> MutexGuard<'static, HashMap<String, Entry>> {
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn same_window(a: &Target, b: &Target) -> bool {
    a.hwnd == b.hwnd
        && a.root_hwnd == b.root_hwnd
        && a.webview == b.webview
        && a.pid == b.pid
        && a.start_time == b.start_time
        && a.class == b.class
}

fn get_entry(window: &str) -> Result<Entry, String> {
    let reg = lock_registry();
    let entry = reg
        .get(window)
        .ok_or("unknown or expired window token; call computer_windows again")?;
    Ok(Entry {
        target: entry.target.clone(),
        observation: entry.observation.clone(),
        focus_hint: entry.focus_hint,
        focus_owner: entry.focus_owner,
    })
}

#[cfg(test)]
fn observation_id(window: &str) -> Option<String> {
    Some(
        lock_registry()
            .get(window)?
            .observation
            .as_ref()?
            .id
            .clone(),
    )
}

pub(super) fn frame_is_current(
    token: &str,
    expected: &str,
    intent: Option<Uuid>,
    size: [u32; 2],
) -> bool {
    lock_registry()
        .get(token)
        .and_then(|entry| entry.observation.as_ref())
        .is_some_and(|obs| {
            obs.id == expected && Some(obs.intent) == intent && [obs.width, obs.height] == size
        })
}

pub(super) fn forget_observation(intent: Uuid) {
    clear_scope(&mut lock_registry(), intent);
}

pub(super) fn forget_intent(intent: Uuid) {
    let mut registry = lock_registry();
    clear_scope(&mut registry, intent);
    for entry in registry.values_mut() {
        if entry.focus_hint.is_some_and(|(owner, _)| owner == intent) {
            entry.focus_hint = None;
        }
    }
}

fn clear_scope(registry: &mut HashMap<String, Entry>, intent: Uuid) {
    for entry in registry.values_mut() {
        if entry
            .observation
            .as_ref()
            .is_some_and(|obs| obs.intent == intent)
        {
            entry.observation = None;
        }
    }
}

/// 审批和提交共用规范像素落点，不重新解释模型制式。拖动的两端都必须在原控件上。
struct Landing {
    token: String,
    observation: Arc<Observation>,
    points: Vec<(u32, u32)>,
}

impl Landing {
    fn new(args: &Value, expected: &str, intent: Option<Uuid>) -> Result<Self, String> {
        let token = require_window(args)?;
        let observation = get_entry(&token)?
            .observation
            .filter(|obs| obs.id == expected && Some(obs.intent) == intent)
            .ok_or(STALE_FRAME)?;
        let mut points = vec![(require_coord(args, "x")?, require_coord(args, "y")?)];
        if args.get("toX").is_some() {
            points.push((require_coord(args, "toX")?, require_coord(args, "toY")?));
        }
        Ok(Self {
            token,
            observation,
            points,
        })
    }

    fn validate(&self) -> Result<Target, String> {
        let entry = get_entry(&self.token)?;
        let obs = &self.observation;
        if !entry
            .observation
            .is_some_and(|current| Arc::ptr_eq(&current, obs))
            || window::validate_target(&entry.target)?.bounds != obs.bounds
        {
            return Err(STALE_FRAME.into());
        }
        let controls = window::control_layout(&entry.target.content());
        for &(x, y) in &self.points {
            let point = input::map_point(obs, x, y)?;
            let previous = obs.controls.iter().filter(|c| c.contains(point));
            if !previous.eq(controls.iter().filter(|c| c.contains(point))) {
                return Err("Target control changed; call computer_observe again".into());
            }
        }
        Ok(entry.target)
    }
}

pub(super) fn validate_approval_frame(
    args: &Value,
    expected: &str,
    intent: Option<Uuid>,
) -> Result<(), String> {
    window::with_thread_dpi(|| Landing::new(args, expected, intent)?.validate().map(|_| ()))
}

/// Trusted display label for the approval card: sanitised title and process
/// name looked up by token, never a caller-supplied label.
pub(super) fn window_label(window: &str) -> Option<String> {
    let token = window.trim();
    if token.is_empty() {
        return None;
    }
    let reg = lock_registry();
    let entry = reg.get(token)?;
    let title = sanitize_label(&entry.target.title, 120);
    let title = if title.is_empty() {
        sanitize_label(&entry.target.class, 80)
    } else {
        title
    };
    let title = if title.is_empty() {
        "(untitled)".to_string()
    } else {
        title
    };
    let process = sanitize_label(&entry.target.process, 80);
    Some(format!("{title} — {process} (PID {})", entry.target.pid))
}

fn sanitize_label(value: &str, max_chars: usize) -> String {
    let cleaned: String = value
        .chars()
        .map(|c| match c {
            '\u{061c}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}' => ' ',
            _ if c.is_control() => ' ',
            _ => c,
        })
        .collect();
    let single = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if single.chars().count() <= max_chars {
        return single;
    }
    let mut out: String = single.chars().take(max_chars).collect();
    out.push('…');
    out
}

struct ComGuard(bool);

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: paired with this thread's successful CoInitializeEx.
            unsafe { CoUninitialize() };
        }
    }
}

// WGC 释放帧后仍可能异步收尾。不能在单次截图返回时就拆掉线程的 COM 环境。
fn with_com<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    thread_local! {
        static COM: ComGuard = ComGuard(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok());
    }
    COM.with(|_| f())
}

fn require_window(args: &Value) -> Result<String, String> {
    args.get("window")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "missing required window token".to_string())
}

fn require_coord(args: &Value, name: &str) -> Result<u32, String> {
    let value = args
        .get(name)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("computer tool needs a non-negative integer {name}"))?;
    u32::try_from(value).map_err(|_| format!("{name} is too large"))
}

fn list_windows() -> Result<ToolExecutionOutput, String> {
    register_windows(window::enumerate()?)
}

fn register_windows(listed: Vec<Target>) -> Result<ToolExecutionOutput, String> {
    let mut reg = lock_registry();
    let old = std::mem::take(&mut *reg);
    let mut next: HashMap<String, Entry> = HashMap::new();
    let mut windows = Vec::new();
    let total = listed.len();
    let mut truncated = false;
    for target in listed {
        if next.len() >= MAX_WINDOW_TOKENS {
            truncated = true;
            continue;
        }
        let existing = old
            .iter()
            .find(|(_, entry)| same_window(&entry.target, &target))
            .map(|(token, entry)| {
                (
                    token.clone(),
                    entry.observation.clone(),
                    entry.focus_hint,
                    entry.focus_owner,
                )
            });
        let (token, entry) = if let Some((token, observation, focus_hint, focus_owner)) = existing {
            (
                token,
                Entry {
                    target,
                    observation,
                    focus_hint,
                    focus_owner,
                },
            )
        } else {
            let token = Uuid::new_v4().to_string();
            let entry = Entry {
                target,
                observation: None,
                focus_hint: None,
                focus_owner: None,
            };
            (token, entry)
        };
        let bounds = &entry.target.bounds;
        windows.push(json!({
            "window": token,
            "title": entry.target.title,
            "process": entry.target.process,
            "pid": entry.target.pid,
            "bounds": {
                "x": bounds[0], "y": bounds[1], "width": bounds[2], "height": bounds[3]
            }
        }));
        next.insert(token, entry);
    }
    let omitted = total.saturating_sub(windows.len());
    *reg = next;
    let payload = json!({
        "windows": windows,
        "truncated": truncated,
        "omittedWindows": omitted,
        "note": "window is an opaque token bound to this window and process instance; re-list if the window closes or reopens. Computer coordinates refer to pixels of the latest computer_observe screenshot. Shell/tooltip windows, hidden/minimized windows and Windows Terminal are excluded."
    });
    Ok(ToolExecutionOutput::text(payload.to_string()))
}

fn observe(
    token: &str,
    cancel: &CancellationToken,
    intent: Option<Uuid>,
) -> Result<ToolExecutionOutput, String> {
    let intent = intent.ok_or("Missing desktop task for this screenshot")?;
    let entry = get_entry(token)?;
    with_com(|| {
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        let before = window::validate_target(&entry.target)?;
        let controls = window::control_layout(&entry.target.content());
        let shot = capture::capture_window(&entry.target, cancel)?;
        let after = window::validate_target(&entry.target)?;
        if after.bounds != before.bounds {
            return Err(
                "window moved or resized during capture; call computer_observe again".into(),
            );
        }
        publish_observation(
            token,
            intent,
            &entry,
            before.bounds,
            controls,
            ObserveFrame {
                width: shot.width,
                height: shot.height,
                jpeg: shot.jpeg,
                frame_settled: shot.frame_settled,
                tiles: shot.tiles,
            },
            cancel,
        )
    })
}

struct ObserveFrame {
    width: u32,
    height: u32,
    jpeg: Vec<u8>,
    frame_settled: bool,
    tiles: capture::PixelTiles,
}

/// 单张观察和按轮发布共用同一套宿主绑定和像素摘要。
fn publish_observation(
    token: &str,
    intent: Uuid,
    entry: &Entry,
    bounds: [i32; 4],
    controls: Vec<window::Control>,
    shot: ObserveFrame,
    cancel: &CancellationToken,
) -> Result<ToolExecutionOutput, String> {
    // 相同窗口、相同尺寸的两次截图也不能共用审批。标识只进入会话元数据。
    let id = Uuid::new_v4().to_string();
    {
        let mut reg = lock_registry();
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        clear_scope(&mut reg, intent);
        let current = reg
            .get_mut(token)
            .filter(|current| same_window(&current.target, &entry.target))
            .ok_or("window token expired; call computer_windows again")?;
        current.observation = Some(Arc::new(Observation {
            id: id.clone(),
            intent,
            tiles: shot.tiles,
            controls,
            width: shot.width,
            height: shot.height,
            bounds,
        }));
    }
    let meta = json!({
        "window": token,
        "width": shot.width,
        "height": shot.height,
        "bounds": {
            "x": bounds[0], "y": bounds[1], "width": bounds[2], "height": bounds[3]
        },
        "coordinateSpace": "screenshot",
        "frameSettled": shot.frame_settled,
        "note": "computer_click, computer_drag and computer_scroll coordinates are pixels in this screenshot, top-left (0, 0). Re-observe after the window moves, resizes or changes."
    });
    Ok(ToolExecutionOutput {
        content: vec![
            ToolResultContentPart::Text {
                text: meta.to_string(),
            },
            ToolResultContentPart::Image {
                data: BASE64.encode(&shot.jpeg),
                mime_type: "image/jpeg".into(),
            },
        ],
        is_error: false,
        details: Some(json!({
            "observationId": id,
            "frameSettled": shot.frame_settled
        })),
    })
}

fn inspect(token: &str, intent: Option<Uuid>) -> Result<ToolExecutionOutput, String> {
    let entry = get_entry(token)?;
    let state = window::validate_target(&entry.target)?;
    let (space, dims, note) = match entry.observation.filter(|obs| Some(obs.intent) == intent) {
        Some(obs) if obs.bounds == state.bounds => ("screenshot", [obs.width, obs.height], None),
        Some(_) => (
            "window",
            [state.bounds[2] as u32, state.bounds[3] as u32],
            Some("the window moved or resized since the last observation; inspect bounds are in current window pixels. Call computer_observe again before clicking."),
        ),
        None => (
            "window",
            [state.bounds[2] as u32, state.bounds[3] as u32],
            Some("call computer_observe before clicking; inspect bounds are in current window pixels."),
        ),
    };
    let tree = with_com(|| uia::inspect(&entry.target.content(), state.bounds, dims))?;
    let bounds = state.bounds;
    let mut payload = json!({
        "window": token,
        "coordinateSpace": space,
        "width": dims[0],
        "height": dims[1],
        "bounds": {
            "x": bounds[0], "y": bounds[1], "width": bounds[2], "height": bounds[3]
        },
        "nodes": tree["nodes"],
        "controls": tree["controls"],
        "truncated": tree["truncated"],
    });
    if let Some(note) = note {
        payload["note"] = json!(note);
    }
    Ok(ToolExecutionOutput::text(payload.to_string()))
}

/// 只在桌面队列的阻塞线程内使用。读数、定位和安全校验不构成提交。
pub(super) struct InputDispatch {
    cancel: CancellationToken,
    submitted: Option<Arc<AtomicBool>>,
    intent: Option<Uuid>,
    landing: Option<(Landing, Option<std::path::PathBuf>)>,
    observer: Option<Arc<continuous::WindowObserver>>,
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
            landing: None,
            observer: None,
        }
    }

    pub(super) fn bind_observer(&mut self, observer: Arc<continuous::WindowObserver>) {
        self.observer = Some(observer);
    }

    pub(super) fn bind_landing(
        &mut self,
        args: &Value,
        expected: &str,
        path: Option<std::path::PathBuf>,
    ) -> Result<(), String> {
        self.landing = Some((Landing::new(args, expected, self.intent)?, path));
        Ok(())
    }

    fn is_cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }

    fn commit(&self) -> Result<(), String> {
        if let Some((landing, settings_path)) = &self.landing {
            let target = landing.validate()?;
            super::check_screenshot_permission(settings_path.as_deref())?;
            capture::check_landing(
                target,
                landing.observation.clone(),
                landing.points.clone(),
                self.cancel.clone(),
            )?;
            landing.validate()?;
            super::check_screenshot_permission(settings_path.as_deref())?;
        }
        // 核对落点可能等待 WGC，提交前仍须确认本次观察没有失效或撤权。
        if let Some(observer) = &self.observer {
            observer.check_live()?;
        }
        if self.is_cancelled() {
            return Err("cancelled".into());
        }
        if let Some(flag) = &self.submitted {
            flag.store(true, Ordering::Release);
        }
        Ok(())
    }
}

fn click(
    token: &str,
    args: &Value,
    dispatch: &InputDispatch,
) -> Result<ToolExecutionOutput, String> {
    let x = require_coord(args, "x")?;
    let y = require_coord(args, "y")?;
    let entry = get_entry(token)?;
    let obs = entry.observation.ok_or(
        "call computer_observe before computer_click; coordinates refer to that screenshot",
    )?;
    if x >= obs.width || y >= obs.height {
        return Err(format!(
            "click ({x}, {y}) is outside the last observed screenshot ({}x{}); call computer_observe again",
            obs.width, obs.height
        ));
    }
    with_com(|| {
        if dispatch.is_cancelled() {
            return Err("cancelled".into());
        }
        let state = window::validate_target(&entry.target)?;
        if state.bounds != obs.bounds {
            return Err("window moved or resized since the last observation; call computer_observe again before clicking".into());
        }
        let result = input::click(&entry.target.content(), &obs, x, y, dispatch)?;
        // UIA 点击不一定有目标句柄；此时也必须清除上个控件的输入提示。
        if let Some(current) = lock_registry().get_mut(token) {
            current.focus_hint = dispatch.intent.zip(result.focus_hint);
            current.focus_owner = dispatch.intent;
        }
        Ok(ToolExecutionOutput::text(
            json!({ "window": token, "x": x, "y": y, "via": result.via }).to_string(),
        ))
    })
}

fn scroll(
    token: &str,
    args: &Value,
    dispatch: &InputDispatch,
) -> Result<ToolExecutionOutput, String> {
    let x = require_coord(args, "x")?;
    let y = require_coord(args, "y")?;
    let delta = args
        .get("delta")
        .and_then(Value::as_i64)
        .ok_or_else(|| "computer_scroll needs an integer delta".to_string())?;
    if delta == 0 || delta.unsigned_abs() > 20 {
        return Err("delta must be a non-zero wheel notch count between -20 and 20".into());
    }
    let entry = get_entry(token)?;
    let obs = entry.observation.ok_or(
        "call computer_observe before computer_scroll; coordinates refer to that screenshot",
    )?;
    if x >= obs.width || y >= obs.height {
        return Err(format!(
            "scroll point ({x}, {y}) is outside the last observed screenshot ({}x{}); call computer_observe again",
            obs.width, obs.height
        ));
    }
    if dispatch.is_cancelled() {
        return Err("cancelled".into());
    }
    let state = window::validate_target(&entry.target)?;
    if state.bounds != obs.bounds {
        return Err("window moved or resized since the last observation; call computer_observe again before scrolling".into());
    }
    let via =
        with_com(|| input::scroll(&entry.target.content(), &obs, x, y, delta as i32, dispatch))?;
    Ok(ToolExecutionOutput::text(
        json!({ "window": token, "x": x, "y": y, "delta": delta, "via": via }).to_string(),
    ))
}

fn drag(
    token: &str,
    args: &Value,
    dispatch: &InputDispatch,
) -> Result<ToolExecutionOutput, String> {
    let x = require_coord(args, "x")?;
    let y = require_coord(args, "y")?;
    let to_x = require_coord(args, "toX")?;
    let to_y = require_coord(args, "toY")?;
    let entry = get_entry(token)?;
    let obs = entry.observation.ok_or(
        "call computer_observe before computer_drag; coordinates refer to that screenshot",
    )?;
    if x >= obs.width || y >= obs.height {
        return Err(format!(
            "drag start point ({x}, {y}) is outside the last observed screenshot ({}x{}); call computer_observe again",
            obs.width, obs.height
        ));
    }
    if to_x >= obs.width || to_y >= obs.height {
        return Err(format!(
            "drag end point ({to_x}, {to_y}) is outside the last observed screenshot ({}x{}); call computer_observe again",
            obs.width, obs.height
        ));
    }
    if x == to_x && y == to_y {
        return Err(
            "drag start and end points must differ; use computer_click for a single click".into(),
        );
    }
    with_com(|| {
        if dispatch.is_cancelled() {
            return Err("cancelled".into());
        }
        let state = window::validate_target(&entry.target)?;
        if state.bounds != obs.bounds {
            return Err("window moved or resized since the last observation; call computer_observe again before dragging".into());
        }
        // 与 click 一致：外层窗口负责身份/边界校验，content 目标负责命中和消息投递。
        let result = input::drag(
            &entry.target.content(),
            &entry.target,
            &obs,
            (x, y),
            (to_x, to_y),
            dispatch,
        )?;
        if let Some(current) = lock_registry().get_mut(token) {
            current.focus_hint = dispatch.intent.zip(result.focus_hint);
            current.focus_owner = dispatch.intent;
        }
        Ok(ToolExecutionOutput::text(
            json!({
                "window": token,
                "x": x,
                "y": y,
                "toX": to_x,
                "toY": to_y,
                "via": result.via,
                "moves": result.moves
            })
            .to_string(),
        ))
    })
}

fn type_text(
    token: &str,
    args: &Value,
    dispatch: &InputDispatch,
) -> Result<ToolExecutionOutput, String> {
    let text = args
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| "computer_type needs a string text".to_string())?;
    let entry = get_entry(token)?;
    with_com(|| {
        if dispatch.is_cancelled() {
            return Err("cancelled".into());
        }
        window::validate_target(&entry.target)?;
        input::type_text(
            &entry.target.content(),
            entry.input_hint(dispatch.intent)?,
            text,
            dispatch,
        )?;
        Ok(ToolExecutionOutput::text(
            json!({ "window": token, "typedChars": text.chars().count() }).to_string(),
        ))
    })
}

fn press_key(
    token: &str,
    args: &Value,
    dispatch: &InputDispatch,
) -> Result<ToolExecutionOutput, String> {
    let key = args
        .get("key")
        .and_then(Value::as_str)
        .ok_or_else(|| "computer_key needs a string key".to_string())?;
    let entry = get_entry(token)?;
    with_com(|| {
        if dispatch.is_cancelled() {
            return Err("cancelled".into());
        }
        window::validate_target(&entry.target)?;
        let outcome = input::press_key(
            &entry.target.content(),
            entry.input_hint(dispatch.intent)?,
            key,
            dispatch,
        )?;
        let mut payload = json!({ "window": token, "key": outcome.name });
        if let Some(via) = outcome.via {
            payload["via"] = json!(via);
        }
        let verified = outcome.selected_chars.map(|selected| {
            payload["selectedChars"] = json!(selected);
            json!({"selectionVerified": true})
        });
        Ok(ToolExecutionOutput::json(&payload, verified))
    })
}

#[cfg(test)]
pub(super) fn execute(
    name: &str,
    args: &Value,
    cancel: &CancellationToken,
) -> Result<ToolExecutionOutput, String> {
    dispatch(
        name,
        args,
        &InputDispatch::new(cancel.clone(), None, Some(FIXTURE_INTENT)),
    )
}

/// Entry point called by `ComputerTool` on a blocking worker thread.
pub(super) fn dispatch(
    name: &str,
    args: &Value,
    dispatch: &InputDispatch,
) -> Result<ToolExecutionOutput, String> {
    if dispatch.is_cancelled() {
        return Err("cancelled".into());
    }
    window::with_thread_dpi(|| match name {
        "computer_windows" => list_windows(),
        "computer_observe" => observe(&require_window(args)?, &dispatch.cancel, dispatch.intent),
        "computer_inspect" => inspect(&require_window(args)?, dispatch.intent),
        "computer_click" => click(&require_window(args)?, args, dispatch),
        "computer_drag" => drag(&require_window(args)?, args, dispatch),
        "computer_scroll" => scroll(&require_window(args)?, args, dispatch),
        "computer_type" => type_text(&require_window(args)?, args, dispatch),
        "computer_key" => press_key(&require_window(args)?, args, dispatch),
        other => Err(format!("unknown desktop tool: {other}")),
    })
}

#[cfg(test)]
mod fixture_tests;

#[cfg(test)]
mod computer_use_tests;

#[cfg(test)]
mod web_tests;

#[cfg(test)]
mod fast_tests;

#[cfg(test)]
mod uwp_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        thread,
        time::{Duration, Instant},
    };

    pub(super) fn wait_for(mut predicate: impl FnMut() -> bool, seconds: u64) -> bool {
        let until = Instant::now() + Duration::from_secs(seconds);
        while !predicate() {
            if Instant::now() >= until {
                return false;
            }
            thread::sleep(Duration::from_millis(80));
        }
        true
    }

    pub(super) fn call(name: &str, args: Value) -> Result<ToolExecutionOutput, String> {
        execute(name, &args, &CancellationToken::new())
    }

    pub(super) fn text(out: &ToolExecutionOutput) -> Value {
        let ToolResultContentPart::Text { text } = &out.content[0] else {
            panic!("expected metadata")
        };
        serde_json::from_str(text).unwrap()
    }

    pub(super) fn observe(token: &str) -> image::RgbImage {
        let captured = call("computer_observe", json!({"window":token})).unwrap();
        let ToolResultContentPart::Image { data, .. } = &captured.content[1] else {
            panic!("no screenshot")
        };
        let bytes = BASE64.decode(data).unwrap();
        let img = image::load_from_memory(&bytes).unwrap().to_rgb8();
        let meta = text(&captured);
        assert_eq!(meta["width"], img.width());
        assert_eq!(meta["height"], img.height());
        img
    }

    #[test]
    fn labels_are_single_line_and_unknown_tokens_have_no_label() {
        assert_eq!(sanitize_label("  a\n\tb  c ", 40), "a b c");
        assert_eq!(sanitize_label("abcdef", 3), "abc…");
        assert_eq!(sanitize_label("title\u{202e}exe", 40), "title exe");
        assert_eq!(window_label("not-a-registered-token"), None);
        assert_eq!(window_label(""), None);
    }

    #[test]
    fn missing_arguments_are_rejected() {
        assert!(require_window(&json!({})).is_err());
        assert!(require_window(&json!({ "window": "  " })).is_err());
        assert_eq!(
            require_window(&json!({ "window": " abc " })).unwrap(),
            "abc"
        );
        assert!(require_coord(&json!({ "x": -1 }), "x").is_err());
        assert!(require_coord(&json!({ "x": 0.5 }), "x").is_err());
        assert_eq!(require_coord(&json!({ "x": 7 }), "x").unwrap(), 7);
        assert_eq!(require_coord(&json!({ "toX": 9 }), "toX").unwrap(), 9);
        assert!(require_coord(&json!({ "toY": -1 }), "toY").is_err());
    }

    #[test]
    fn drag_validation_rejects_missing_coordinates_and_unknown_window() {
        let cancel = CancellationToken::new();
        let missing = execute(
            "computer_drag",
            &json!({ "window": "missing-token", "x": 0, "y": 0 }),
            &cancel,
        );
        assert!(missing.is_err());
        assert!(execute(
            "computer_drag",
            &json!({ "window": "missing-token", "x": 0, "y": 0, "toX": 1, "toY": 1 }),
            &cancel
        )
        .is_err());
    }

    #[test]
    fn unknown_tool_is_rejected() {
        let cancel = CancellationToken::new();
        assert!(execute("computer_nope", &json!({}), &cancel).is_err());
    }
}
