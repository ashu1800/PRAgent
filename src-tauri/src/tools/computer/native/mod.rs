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

pub(super) mod apps;
mod capture;
pub(crate) mod continuous;
pub(super) mod foreground;
mod input;
pub(crate) mod repl;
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
    pub(super) minimized: bool,
    pub(super) foreground: bool,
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

pub(super) fn window_process(window: &str) -> Option<String> {
    let entry = get_entry(window.trim()).ok()?;
    window::validate_identity(&entry.target).ok()?;
    Some(entry.target.process)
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

/// 枚举窗口（可选包含最小化窗口和查询过滤），供 `cua_repl` 与 `computer_windows` 共用。
pub(super) fn list_windows_data(
    include_minimized: bool,
    query: Option<&str>,
) -> Result<Value, String> {
    let mut listed = window::enumerate_all(include_minimized)?;
    if let Some(q) = query
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
    {
        listed.retain(|t| {
            t.title.to_lowercase().contains(&q) || t.process.to_lowercase().contains(&q)
        });
        let rows = register_matched_windows(listed);
        return Ok(json!({ "windows": rows }));
    }
    let out = register_windows(listed)?;
    let text = match out.content.first() {
        Some(ToolResultContentPart::Text { text }) => text.as_str(),
        _ => "{}",
    };
    serde_json::from_str(text).map_err(|e| e.to_string())
}

/// 为应用启动返回的新窗口/匹配窗口注册不透明令牌并返回元数据数组。
pub(super) fn register_matched_windows(listed: Vec<Target>) -> Vec<Value> {
    let mut reg = lock_registry();
    let mut out = Vec::new();
    for target in listed {
        let existing = reg
            .iter()
            .find(|(_, entry)| same_window(&entry.target, &target))
            .map(|(token, _)| token.clone());
        let token = if let Some(token) = existing {
            if let Some(entry) = reg.get_mut(&token) {
                entry.target = target.clone();
            }
            token
        } else {
            if reg.len() >= MAX_WINDOW_TOKENS {
                break;
            }
            let token = Uuid::new_v4().to_string();
            reg.insert(
                token.clone(),
                Entry {
                    target: target.clone(),
                    observation: None,
                    focus_hint: None,
                    focus_owner: None,
                },
            );
            token
        };
        let b = &target.bounds;
        out.push(json!({
            "window": token,
            "title": target.title,
            "process": target.process,
            "pid": target.pid,
            "minimized": target.minimized,
            "foreground": target.foreground,
            "bounds": { "x": b[0], "y": b[1], "width": b[2], "height": b[3] }
        }));
    }
    out
}

pub(super) fn resolve_window_token(identifier: &Value) -> Result<(String, Target), String> {
    let windows = window::enumerate_all(true)?;
    let all = register_matched_windows(windows);
    let find_by_token = |tok: &str| -> Result<(String, Target), String> {
        let entry = get_entry(tok)?;
        Ok((tok.to_string(), entry.target))
    };
    if let Some(raw) = identifier.as_str() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("getApp identifier must not be empty".into());
        }
        if let Ok(found) = find_by_token(trimmed) {
            return Ok(found);
        }
        let q = trimmed.to_lowercase();
        let q_stem = q.strip_suffix(".exe").unwrap_or(&q);
        let exact: Vec<&Value> = all
            .iter()
            .filter(|w| {
                let title = w["title"].as_str().unwrap_or_default().to_lowercase();
                let proc = w["process"].as_str().unwrap_or_default().to_lowercase();
                let proc_stem = proc.strip_suffix(".exe").unwrap_or(&proc);
                title == q || proc == q || proc_stem == q_stem
            })
            .collect();
        let hits = if !exact.is_empty() {
            exact
        } else {
            all.iter()
                .filter(|w| {
                    let title = w["title"].as_str().unwrap_or_default().to_lowercase();
                    let proc = w["process"].as_str().unwrap_or_default().to_lowercase();
                    title.contains(&q) || proc.contains(q_stem)
                })
                .collect()
        };
        if hits.is_empty() {
            return Err(format!(
                "No running window matches '{trimmed}'. Call cua.listWindows() or cua.launchApp('{trimmed}')."
            ));
        }
        if hits.len() > 1 {
            // 若唯一精确命中单个标题则直接使用，否则返回候选列表供消歧。
            let unique_title: Vec<&&Value> = hits
                .iter()
                .filter(|w| w["title"].as_str().unwrap_or_default().to_lowercase() == q)
                .collect();
            if unique_title.len() == 1 {
                if let Some(token) = unique_title[0]["window"].as_str() {
                    return find_by_token(token);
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
        if let Some(token) = hits[0]["window"].as_str() {
            return find_by_token(token);
        }
    } else if let Some(obj) = identifier.as_object() {
        if let Some(tok) = obj.get("window").and_then(Value::as_str) {
            return find_by_token(tok.trim());
        }
        let want_pid = obj.get("pid").and_then(Value::as_u64).map(|v| v as u32);
        let want_title = obj
            .get("title")
            .and_then(Value::as_str)
            .map(|s| s.to_lowercase());
        let want_proc = obj
            .get("process")
            .and_then(Value::as_str)
            .map(|s| s.to_lowercase());
        let hit = all.iter().find(|w| {
            let ok_pid = want_pid.is_none_or(|p| w["pid"].as_u64() == Some(p as u64));
            let ok_title = want_title.as_deref().is_none_or(|t| {
                w["title"]
                    .as_str()
                    .unwrap_or_default()
                    .to_lowercase()
                    .contains(t)
            });
            let ok_proc = want_proc.as_deref().is_none_or(|p| {
                w["process"]
                    .as_str()
                    .unwrap_or_default()
                    .to_lowercase()
                    .contains(p)
            });
            ok_pid && ok_title && ok_proc
        });
        if let Some(token) = hit.and_then(|w| w["window"].as_str()) {
            return find_by_token(token);
        }
    }
    Err("No matching running window found. Pass a window token, title, process name, or { pid, title, process }.".into())
}

pub(super) fn launch_app_tool(args: &Value) -> Result<ToolExecutionOutput, String> {
    let target = args
        .get("app")
        .or_else(|| args.get("target"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("launch_app requires a non-empty 'app' string (name, shortcut, executable path, or URL)")?;
    let launch_args = args.get("args").and_then(Value::as_str);
    let wait_ms = args.get("waitMs").and_then(Value::as_u64).unwrap_or(1500);
    let activate = args
        .get("activate")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let (resolved, matched) = apps::launch_app(target, launch_args, wait_ms, activate)?;
    let windows = register_matched_windows(matched);
    Ok(ToolExecutionOutput::text(
        json!({
            "launched": true,
            "target": target,
            "resolvedPath": resolved,
            "windows": windows,
        })
        .to_string(),
    ))
}

pub(super) fn activate_window_tool(args: &Value) -> Result<ToolExecutionOutput, String> {
    let token = require_window(args)?;
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("activate");
    let rect = if matches!(action, "move" | "resize") {
        Some([
            args.get("x").and_then(Value::as_i64).unwrap_or(0) as i32,
            args.get("y").and_then(Value::as_i64).unwrap_or(0) as i32,
            args.get("width").and_then(Value::as_i64).unwrap_or(0) as i32,
            args.get("height").and_then(Value::as_i64).unwrap_or(0) as i32,
        ])
    } else {
        None
    };
    let entry = get_entry(&token)?;
    let state = window::window_action(&entry.target, action, rect)?;
    let mut payload = json!({
        "window": token,
        "action": action,
        "title": entry.target.title,
        "process": entry.target.process,
        "pid": entry.target.pid,
    });
    if let Some(state) = state {
        payload["bounds"] = json!({
            "x": state.bounds[0],
            "y": state.bounds[1],
            "width": state.bounds[2],
            "height": state.bounds[3],
        });
    }
    Ok(ToolExecutionOutput::text(payload.to_string()))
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
            "minimized": entry.target.minimized,
            "foreground": entry.target.foreground,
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
        let (shot, engine) = capture::capture_window_resilient(&entry.target, cancel)?;
        let after = window::validate_target(&entry.target)?;
        if after.bounds != before.bounds {
            return Err(
                "window moved or resized during capture; call computer_observe again".into(),
            );
        }
        let mut out = publish_observation(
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
        )?;
        if let Some(details) = out.details.as_mut() {
            details["captureEngine"] = json!(engine);
        }
        Ok(out)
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
    pub(super) input_mode: crate::config::settings::ComputerUseInputMode,
    pub(super) relax_landing: bool,
    pub(super) emergency_hotkey: Option<String>,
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
            input_mode: crate::config::settings::ComputerUseInputMode::Auto,
            relax_landing: false,
            emergency_hotkey: None,
        }
    }

    pub(super) fn with_mode(
        mut self,
        mode: crate::config::settings::ComputerUseInputMode,
        relax_landing: bool,
    ) -> Self {
        self.input_mode = mode;
        self.relax_landing = relax_landing;
        self
    }

    pub(super) fn with_emergency_hotkey(mut self, hotkey: Option<String>) -> Self {
        self.emergency_hotkey = hotkey;
        self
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
            if self.relax_landing {
                let entry = get_entry(&landing.token)?;
                window::validate_target(&entry.target)?;
                super::check_screenshot_permission(settings_path.as_deref())?;
            } else {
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

/// 映射窗口内坐标到物理屏幕点：若有匹配当前尺寸的截图观察则按截图比例映射，否则按窗口物理尺寸直接映射。
pub(super) fn resolve_window_point(
    token: &str,
    target: &Target,
    x: i32,
    y: i32,
) -> Result<windows::Win32::Foundation::POINT, String> {
    let state = window::validate_target(target)?;
    if let Some(obs) = get_entry(token)?
        .observation
        .filter(|o| o.bounds == state.bounds)
    {
        if x >= 0 && y >= 0 && (x as u32) < obs.width && (y as u32) < obs.height {
            return input::map_point(&obs, x as u32, y as u32);
        }
    }
    let px = (state.bounds[0] + x).clamp(state.bounds[0], state.bounds[0] + state.bounds[2] - 1);
    let py = (state.bounds[1] + y).clamp(state.bounds[1], state.bounds[1] + state.bounds[3] - 1);
    Ok(windows::Win32::Foundation::POINT { x: px, y: py })
}

/// 捕获虚拟桌面屏幕截图并编码为 JPEG，供 `cua.getScreenScreenshot()` 使用。
pub(super) fn capture_screen_snapshot() -> Result<(Vec<u8>, u32, u32, [i32; 4]), String> {
    with_com(|| {
        let bounds = foreground::virtual_screen_bounds();
        let shot = capture::capture_screen_region(bounds)?;
        Ok((shot.jpeg, shot.width, shot.height, bounds))
    })
}

/// 捕获指定窗口截图（不强制要求 `Observation` 审批注册，供 `cua_repl` 内部使用，同时同步刷新窗口观察）。
pub(super) fn observe_window_bytes(
    token: &str,
    intent: Uuid,
    cancel: &CancellationToken,
) -> Result<(Vec<u8>, Value), String> {
    let entry = get_entry(token)?;
    with_com(|| {
        let state = window::validate_target(&entry.target)?;
        let controls = window::control_layout(&entry.target.content());
        let (shot, engine) = capture::capture_window_resilient(&entry.target, cancel)?;
        let id = Uuid::new_v4().to_string();
        let meta = json!({
            "window": token,
            "width": shot.width,
            "height": shot.height,
            "bounds": {
                "x": state.bounds[0],
                "y": state.bounds[1],
                "width": state.bounds[2],
                "height": state.bounds[3],
            },
            "coordinateSpace": "screenshot",
            "frameSettled": shot.frame_settled,
            "captureEngine": engine,
        });
        let mut reg = lock_registry();
        if let Some(current) = reg.get_mut(token) {
            current.observation = Some(Arc::new(Observation {
                id,
                intent,
                tiles: shot.tiles,
                controls,
                width: shot.width,
                height: shot.height,
                bounds: state.bounds,
            }));
        }
        Ok((shot.jpeg, meta))
    })
}

/// 读取窗口 UIA 树（同时返回与最新截图一致的坐标系）。
pub(super) fn inspect_window_value(token: &str, intent: Option<Uuid>) -> Result<Value, String> {
    let out = inspect(token, intent)?;
    let text = match out.content.first() {
        Some(ToolResultContentPart::Text { text }) => text.as_str(),
        _ => "{}",
    };
    serde_json::from_str(text).map_err(|e| e.to_string())
}

/// 混合输入的模式与急停热键参数。
#[derive(Clone, Copy)]
pub(super) struct HybridOpts<'a> {
    pub(super) mode: crate::config::settings::ComputerUseInputMode,
    pub(super) hotkey: Option<&'a str>,
}

/// 混合点击：优先 UIA / 后台消息（后台模式时），`auto` 下不可达或 `foreground` 时切到前台 `SendInput`。
pub(super) fn hybrid_click(
    token: &str,
    x: i32,
    y: i32,
    button: foreground::MouseButton,
    count: u32,
    opts: HybridOpts<'_>,
    cancel: &CancellationToken,
) -> Result<&'static str, String> {
    use crate::config::settings::ComputerUseInputMode;
    let (mode, hotkey) = (opts.mode, opts.hotkey);
    let entry = get_entry(token)?;
    let point = resolve_window_point(token, &entry.target, x, y)?;
    let use_fg_only = mode == ComputerUseInputMode::Foreground
        || button != foreground::MouseButton::Left
        || count > 1;
    if !use_fg_only {
        if let Some(obs) = entry.observation.clone() {
            let state = window::validate_target(&entry.target)?;
            if state.bounds == obs.bounds
                && x >= 0
                && y >= 0
                && (x as u32) < obs.width
                && (y as u32) < obs.height
            {
                let bg = with_com(|| {
                    let dispatch = InputDispatch::new(cancel.clone(), None, None);
                    input::click(&entry.target.content(), &obs, x as u32, y as u32, &dispatch)
                });
                if let Ok(res) = bg {
                    // 如果是纯窗口消息且目标为 Electron/Chromium，auto 模式下优先信任前台真实点击更稳妥。
                    let is_chromium = entry.target.class == "Chrome_WidgetWin_1"
                        || entry.target.webview.is_some();
                    if !(mode == ComputerUseInputMode::Auto
                        && res.via == "window-message"
                        && is_chromium)
                    {
                        if let Some(current) = lock_registry().get_mut(token) {
                            current.focus_hint = res.focus_hint.map(|h| (Uuid::nil(), h));
                            current.focus_owner = res.focus_hint.map(|_| Uuid::nil());
                        }
                        return Ok(res.via);
                    }
                } else if mode == ComputerUseInputMode::Background {
                    return bg.map(|r| r.via);
                }
            } else if mode == ComputerUseInputMode::Background {
                return Err("coordinate is outside the last observed screenshot".into());
            }
        } else if mode == ComputerUseInputMode::Background {
            return Err("call getScreenshot() before clicking in background mode".into());
        }
    }
    if mode == ComputerUseInputMode::Background {
        return Err(
            "double-click, right-click and middle-click require foreground or auto input mode"
                .into(),
        );
    }
    let (_estop, _pill) = if foreground::guards_already_held() {
        (None, None)
    } else {
        (
            Some(foreground::EmergencyStopGuard::start(
                cancel.clone(),
                hotkey,
            )),
            Some(foreground::IndicatorGuard::show(
                &entry.target.process,
                hotkey,
            )),
        )
    };
    foreground::ensure_foreground(&entry.target)?;
    foreground::click_at(point, button, count)?;
    Ok("foreground-sendinput")
}

/// 混合文本输入：支持 Unicode/中文/换行/制表符。
pub(super) fn hybrid_type(
    token: &str,
    text: &str,
    method: &str,
    mode: crate::config::settings::ComputerUseInputMode,
    hotkey: Option<&str>,
    cancel: &CancellationToken,
) -> Result<&'static str, String> {
    use crate::config::settings::ComputerUseInputMode;
    let entry = get_entry(token)?;
    let needs_fg = mode == ComputerUseInputMode::Foreground
        || method.eq_ignore_ascii_case("paste")
        || text.chars().any(char::is_control)
        || entry.target.class == "Chrome_WidgetWin_1"
        || entry.target.webview.is_some();
    if !needs_fg {
        let bg = with_com(|| {
            let dispatch = InputDispatch::new(cancel.clone(), None, None);
            input::type_text(&entry.target.content(), None, text, &dispatch)
        });
        if bg.is_ok() {
            return Ok("background-message");
        }
        if mode == ComputerUseInputMode::Background {
            return bg.map(|_| "background-message");
        }
    }
    if mode == ComputerUseInputMode::Background {
        return Err("control characters, paste, or non-native controls require foreground or auto input mode".into());
    }
    let (_estop, _pill) = if foreground::guards_already_held() {
        (None, None)
    } else {
        (
            Some(foreground::EmergencyStopGuard::start(
                cancel.clone(),
                hotkey,
            )),
            Some(foreground::IndicatorGuard::show(
                &entry.target.process,
                hotkey,
            )),
        )
    };
    foreground::ensure_foreground(&entry.target)?;
    foreground::type_text(text, method, cancel)
}

/// 混合按键/组合键：在后台模式只发安全单键；`auto`/`foreground` 支持所有键和组合键。
pub(super) fn hybrid_hotkey(
    token: &str,
    keys: &[String],
    mode: crate::config::settings::ComputerUseInputMode,
    hotkey: Option<&str>,
    cancel: &CancellationToken,
) -> Result<&'static str, String> {
    use crate::config::settings::ComputerUseInputMode;
    let entry = get_entry(token)?;
    if mode == ComputerUseInputMode::Background {
        let joined = keys.join("+");
        let dispatch = InputDispatch::new(cancel.clone(), None, None);
        with_com(|| input::press_key(&entry.target.content(), None, &joined, &dispatch))?;
        return Ok("background-key");
    }
    let (_estop, _pill) = if foreground::guards_already_held() {
        (None, None)
    } else {
        (
            Some(foreground::EmergencyStopGuard::start(
                cancel.clone(),
                hotkey,
            )),
            Some(foreground::IndicatorGuard::show(
                &entry.target.process,
                hotkey,
            )),
        )
    };
    foreground::ensure_foreground(&entry.target)?;
    foreground::press_hotkey(keys)?;
    Ok("foreground-sendinput")
}

/// 混合滚轮：支持纵向和横向滚动。
pub(super) fn hybrid_scroll(
    token: &str,
    x: i32,
    y: i32,
    delta_y: i32,
    delta_x: i32,
    opts: HybridOpts<'_>,
    cancel: &CancellationToken,
) -> Result<&'static str, String> {
    use crate::config::settings::ComputerUseInputMode;
    let (mode, hotkey) = (opts.mode, opts.hotkey);
    let entry = get_entry(token)?;
    let point = resolve_window_point(token, &entry.target, x, y)?;
    if mode != ComputerUseInputMode::Foreground && delta_x == 0 {
        if let Some(obs) = entry.observation.clone() {
            if x >= 0 && y >= 0 && (x as u32) < obs.width && (y as u32) < obs.height {
                let bg = with_com(|| {
                    let dispatch = InputDispatch::new(cancel.clone(), None, None);
                    input::scroll(
                        &entry.target.content(),
                        &obs,
                        x as u32,
                        y as u32,
                        delta_y,
                        &dispatch,
                    )
                });
                if let Ok(via) = bg {
                    return Ok(via);
                }
                if mode == ComputerUseInputMode::Background {
                    return bg;
                }
            }
        }
    }
    if mode == ComputerUseInputMode::Background {
        return Err("scroll failed in background mode".into());
    }
    let (_estop, _pill) = if foreground::guards_already_held() {
        (None, None)
    } else {
        (
            Some(foreground::EmergencyStopGuard::start(
                cancel.clone(),
                hotkey,
            )),
            Some(foreground::IndicatorGuard::show(
                &entry.target.process,
                hotkey,
            )),
        )
    };
    foreground::ensure_foreground(&entry.target)?;
    foreground::scroll_at(point, delta_y, delta_x)?;
    Ok("foreground-sendinput")
}

/// 混合拖拽：跨控件/跨窗口拖拽自动走前台 `SendInput`。
pub(super) fn hybrid_drag(
    token: &str,
    from: (i32, i32),
    to: (i32, i32),
    button: foreground::MouseButton,
    mode: crate::config::settings::ComputerUseInputMode,
    hotkey: Option<&str>,
    cancel: &CancellationToken,
) -> Result<&'static str, String> {
    use crate::config::settings::ComputerUseInputMode;
    let entry = get_entry(token)?;
    let p_from = resolve_window_point(token, &entry.target, from.0, from.1)?;
    let p_to = resolve_window_point(token, &entry.target, to.0, to.1)?;
    if mode == ComputerUseInputMode::Background {
        let obs = entry
            .observation
            .ok_or("call getScreenshot() before dragging in background mode")?;
        let dispatch = InputDispatch::new(cancel.clone(), None, None);
        with_com(|| {
            input::drag(
                &entry.target.content(),
                &entry.target,
                &obs,
                (from.0.max(0) as u32, from.1.max(0) as u32),
                (to.0.max(0) as u32, to.1.max(0) as u32),
                &dispatch,
            )
        })?;
        return Ok("window-message");
    }
    let (_estop, _pill) = if foreground::guards_already_held() {
        (None, None)
    } else {
        (
            Some(foreground::EmergencyStopGuard::start(
                cancel.clone(),
                hotkey,
            )),
            Some(foreground::IndicatorGuard::show(
                &entry.target.process,
                hotkey,
            )),
        )
    };
    foreground::ensure_foreground(&entry.target)?;
    foreground::drag_between(p_from, p_to, button, cancel)?;
    Ok("foreground-sendinput")
}

/// 语义设值：优先 UIA `ValuePattern::SetValue`，失败时在前台/自动模式下回退点击 + 全选 + 输入。
pub(super) fn hybrid_set_value(
    token: &str,
    x: i32,
    y: i32,
    value: &str,
    mode: crate::config::settings::ComputerUseInputMode,
    hotkey: Option<&str>,
    cancel: &CancellationToken,
) -> Result<&'static str, String> {
    let entry = get_entry(token)?;
    let point = resolve_window_point(token, &entry.target, x, y)?;
    if with_com(|| uia::set_value_at(&entry.target.content(), point, value)).unwrap_or(false) {
        return Ok("uia-set-value");
    }
    let _ = hybrid_click(
        token,
        x,
        y,
        foreground::MouseButton::Left,
        1,
        HybridOpts { mode, hotkey },
        cancel,
    )?;
    let _ = hybrid_hotkey(token, &["ctrl".into(), "a".into()], mode, hotkey, cancel);
    hybrid_type(token, value, "auto", mode, hotkey, cancel)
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
        "computer_launch_app" => launch_app_tool(args),
        "computer_activate_window" => activate_window_tool(args),
        "computer_observe" => observe(&require_window(args)?, &dispatch.cancel, dispatch.intent),
        "computer_inspect" => inspect(&require_window(args)?, dispatch.intent),
        "computer_click" => {
            let token = require_window(args)?;
            let is_chromium = get_entry(&token).is_ok_and(|e| {
                e.target.class == "Chrome_WidgetWin_1" || e.target.webview.is_some()
            });
            if dispatch.input_mode == crate::config::settings::ComputerUseInputMode::Foreground
                || (dispatch.input_mode == crate::config::settings::ComputerUseInputMode::Auto
                    && is_chromium)
            {
                let x = require_coord(args, "x")? as i32;
                let y = require_coord(args, "y")? as i32;
                dispatch.commit()?;
                let via = hybrid_click(
                    &token,
                    x,
                    y,
                    foreground::MouseButton::Left,
                    1,
                    HybridOpts {
                        mode: dispatch.input_mode,
                        hotkey: dispatch.emergency_hotkey.as_deref(),
                    },
                    &dispatch.cancel,
                )?;
                return Ok(ToolExecutionOutput::text(
                    json!({ "window": token, "x": x, "y": y, "via": via }).to_string(),
                ));
            }
            click(&token, args, dispatch).or_else(|err| {
                if dispatch.input_mode == crate::config::settings::ComputerUseInputMode::Auto
                    && !err.contains("secure text")
                    && !err.contains("cancelled")
                {
                    let token = require_window(args)?;
                    let x = require_coord(args, "x")? as i32;
                    let y = require_coord(args, "y")? as i32;
                    dispatch.commit()?;
                    let via = hybrid_click(
                        &token,
                        x,
                        y,
                        foreground::MouseButton::Left,
                        1,
                        HybridOpts {
                            mode: crate::config::settings::ComputerUseInputMode::Foreground,
                            hotkey: dispatch.emergency_hotkey.as_deref(),
                        },
                        &dispatch.cancel,
                    )?;
                    Ok(ToolExecutionOutput::text(
                        json!({ "window": token, "x": x, "y": y, "via": via }).to_string(),
                    ))
                } else {
                    Err(err)
                }
            })
        }
        "computer_drag" => drag(&require_window(args)?, args, dispatch).or_else(|err| {
            if dispatch.input_mode != crate::config::settings::ComputerUseInputMode::Background
                && !err.contains("secure text")
                && !err.contains("cancelled")
            {
                let token = require_window(args)?;
                let x = require_coord(args, "x")? as i32;
                let y = require_coord(args, "y")? as i32;
                let to_x = require_coord(args, "toX")? as i32;
                let to_y = require_coord(args, "toY")? as i32;
                dispatch.commit()?;
                let via = hybrid_drag(
                    &token,
                    (x, y),
                    (to_x, to_y),
                    foreground::MouseButton::Left,
                    crate::config::settings::ComputerUseInputMode::Foreground,
                    dispatch.emergency_hotkey.as_deref(),
                    &dispatch.cancel,
                )?;
                Ok(ToolExecutionOutput::text(
                    json!({ "window": token, "x": x, "y": y, "toX": to_x, "toY": to_y, "via": via })
                        .to_string(),
                ))
            } else {
                Err(err)
            }
        }),
        "computer_scroll" => scroll(&require_window(args)?, args, dispatch).or_else(|err| {
            if dispatch.input_mode != crate::config::settings::ComputerUseInputMode::Background
                && !err.contains("secure text")
                && !err.contains("cancelled")
            {
                let token = require_window(args)?;
                let x = require_coord(args, "x")? as i32;
                let y = require_coord(args, "y")? as i32;
                let delta = args.get("delta").and_then(Value::as_i64).unwrap_or(0) as i32;
                dispatch.commit()?;
                let via = hybrid_scroll(
                    &token,
                    x,
                    y,
                    delta,
                    0,
                    HybridOpts {
                        mode: crate::config::settings::ComputerUseInputMode::Foreground,
                        hotkey: dispatch.emergency_hotkey.as_deref(),
                    },
                    &dispatch.cancel,
                )?;
                Ok(ToolExecutionOutput::text(
                    json!({ "window": token, "x": x, "y": y, "delta": delta, "via": via })
                        .to_string(),
                ))
            } else {
                Err(err)
            }
        }),
        "computer_type" => {
            let token = require_window(args)?;
            let is_chromium = get_entry(&token).is_ok_and(|e| {
                e.target.class == "Chrome_WidgetWin_1" || e.target.webview.is_some()
            });
            let text = args.get("text").and_then(Value::as_str).unwrap_or_default();
            if dispatch.input_mode == crate::config::settings::ComputerUseInputMode::Foreground
                || (dispatch.input_mode == crate::config::settings::ComputerUseInputMode::Auto
                    && (is_chromium || text.chars().any(char::is_control)))
            {
                dispatch.commit()?;
                let via = hybrid_type(
                    &token,
                    text,
                    "auto",
                    dispatch.input_mode,
                    dispatch.emergency_hotkey.as_deref(),
                    &dispatch.cancel,
                )?;
                return Ok(ToolExecutionOutput::text(
                    json!({ "window": token, "typedChars": text.chars().count(), "via": via })
                        .to_string(),
                ));
            }
            type_text(&token, args, dispatch).or_else(|err| {
                if dispatch.input_mode != crate::config::settings::ComputerUseInputMode::Background
                    && !err.contains("secure text")
                    && !err.contains("cancelled")
                {
                    let token = require_window(args)?;
                    let text = args.get("text").and_then(Value::as_str).unwrap_or_default();
                    dispatch.commit()?;
                    let via = hybrid_type(
                        &token,
                        text,
                        "auto",
                        crate::config::settings::ComputerUseInputMode::Foreground,
                        dispatch.emergency_hotkey.as_deref(),
                        &dispatch.cancel,
                    )?;
                    Ok(ToolExecutionOutput::text(
                        json!({ "window": token, "typedChars": text.chars().count(), "via": via })
                            .to_string(),
                    ))
                } else {
                    Err(err)
                }
            })
        }
        "computer_key" => press_key(&require_window(args)?, args, dispatch).or_else(|err| {
            if dispatch.input_mode != crate::config::settings::ComputerUseInputMode::Background
                && !err.contains("secure text")
                && !err.contains("cancelled")
            {
                let token = require_window(args)?;
                let key = args.get("key").and_then(Value::as_str).unwrap_or_default();
                let keys = foreground::parse_hotkey_string(key)?;
                dispatch.commit()?;
                let via = hybrid_hotkey(
                    &token,
                    &keys,
                    crate::config::settings::ComputerUseInputMode::Foreground,
                    dispatch.emergency_hotkey.as_deref(),
                    &dispatch.cancel,
                )?;
                Ok(ToolExecutionOutput::text(
                    json!({ "window": token, "key": key, "via": via }).to_string(),
                ))
            } else {
                Err(err)
            }
        }),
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
