// Windows desktop backend adapted from selected Rust modules of Freefall
// (https://github.com/walidboulanouar/freefall, commit
// 8fc22dd0255aebf05d1aa777dd2920ebdcdd472a, MIT License). See
// `src-tauri/third-party/freefall-LICENSE` and Freefall-NOTICE.md.
//
// Native, in-process variant of Freefall's Windows capabilities: no Python
// Brain, no MCP server, no network protocol and no global input injection.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

use crate::llm::ToolResultContentPart;
use crate::tools::ToolExecutionOutput;

mod capture;
mod input;
mod uia;
mod window;

/// At most this many window tokens are kept per process. Re-enumeration drops
/// tokens for closed windows and windows outside the newest listed set.
const MAX_WINDOW_TOKENS: usize = 256;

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
#[derive(Clone, Debug)]
pub(super) struct Observation {
    id: String,
    pub(super) width: u32,
    pub(super) height: u32,
    /// `[left, top, width, height]` of the window when the screenshot was taken.
    pub(super) bounds: [i32; 4],
}

struct Entry {
    target: Target,
    observation: Option<Observation>,
    /// Last control that received a coordinate click, used as the next
    /// background text/key target when it is still in the selected window tree.
    focus_hint: Option<isize>,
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
    })
}

pub(super) fn observation_id(window: &str) -> Option<String> {
    let reg = lock_registry();
    Some(reg.get(window.trim())?.observation.as_ref()?.id.clone())
}

/// 使用与实际输入相同的进程身份和物理像素边界，不重新截图。
pub(super) fn validate_approval_frame(token: &str, expected: &str) -> Result<(), String> {
    let entry = get_entry(token)?;
    let obs = entry
        .observation
        .filter(|obs| obs.id == expected)
        .ok_or("截图已失效，请重新调用 computer_observe")?;
    let state = window::with_thread_dpi(|| window::validate_target(&entry.target))?;
    if state.bounds != obs.bounds {
        return Err("窗口已移动或改变大小，请重新调用 computer_observe".into());
    }
    Ok(())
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
    let listed = window::enumerate()?;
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
                    entry.target.clone(),
                    entry.observation.clone(),
                    entry.focus_hint,
                )
            });
        let (token, entry) = if let Some((token, _, observation, focus_hint)) = existing {
            (
                token,
                Entry {
                    target,
                    observation,
                    focus_hint,
                },
            )
        } else {
            let token = Uuid::new_v4().to_string();
            let entry = Entry {
                target,
                observation: None,
                focus_hint: None,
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

fn observe(token: &str, cancel: &CancellationToken) -> Result<ToolExecutionOutput, String> {
    let entry = get_entry(token)?;
    with_com(|| {
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        let before = window::validate_target(&entry.target)?;
        let shot = capture::capture_window(&entry.target, cancel)?;
        let after = window::validate_target(&entry.target)?;
        if after.bounds != before.bounds {
            return Err(
                "window moved or resized during capture; call computer_observe again".into(),
            );
        }
        // 相同窗口、相同尺寸的两次截图也不能共用审批。标识只进入会话元数据。
        let id = Uuid::new_v4().to_string();
        {
            let mut reg = lock_registry();
            let current = reg
                .get_mut(token)
                .ok_or("window token expired; call computer_windows again")?;
            current.observation = Some(Observation {
                id: id.clone(),
                width: shot.width,
                height: shot.height,
                bounds: before.bounds,
            });
        }
        let bounds = before.bounds;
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
    })
}

fn inspect(token: &str) -> Result<ToolExecutionOutput, String> {
    let entry = get_entry(token)?;
    let state = window::validate_target(&entry.target)?;
    let (space, dims, note) = match &entry.observation {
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

fn click(
    token: &str,
    args: &Value,
    cancel: &CancellationToken,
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
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        let state = window::validate_target(&entry.target)?;
        if state.bounds != obs.bounds {
            return Err("window moved or resized since the last observation; call computer_observe again before clicking".into());
        }
        let result = input::click(&entry.target.content(), &obs, x, y, cancel)?;
        if let Some(hint) = result.focus_hint {
            let mut reg = lock_registry();
            if let Some(current) = reg.get_mut(token) {
                current.focus_hint = Some(hint);
            }
        }
        Ok(ToolExecutionOutput::text(
            json!({ "window": token, "x": x, "y": y, "via": result.via }).to_string(),
        ))
    })
}

fn scroll(
    token: &str,
    args: &Value,
    cancel: &CancellationToken,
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
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    let state = window::validate_target(&entry.target)?;
    if state.bounds != obs.bounds {
        return Err("window moved or resized since the last observation; call computer_observe again before scrolling".into());
    }
    let via =
        with_com(|| input::scroll(&entry.target.content(), &obs, x, y, delta as i32, cancel))?;
    Ok(ToolExecutionOutput::text(
        json!({ "window": token, "x": x, "y": y, "delta": delta, "via": via }).to_string(),
    ))
}

fn drag(
    token: &str,
    args: &Value,
    cancel: &CancellationToken,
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
        if cancel.is_cancelled() {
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
            cancel,
        )?;
        if let Some(hint) = result.focus_hint {
            let mut reg = lock_registry();
            if let Some(current) = reg.get_mut(token) {
                current.focus_hint = Some(hint);
            }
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
    cancel: &CancellationToken,
) -> Result<ToolExecutionOutput, String> {
    let text = args
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| "computer_type needs a string text".to_string())?;
    let entry = get_entry(token)?;
    with_com(|| {
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        window::validate_target(&entry.target)?;
        input::type_text(&entry.target.content(), entry.focus_hint, text, cancel)?;
        Ok(ToolExecutionOutput::text(
            json!({ "window": token, "typedChars": text.chars().count() }).to_string(),
        ))
    })
}

fn press_key(
    token: &str,
    args: &Value,
    cancel: &CancellationToken,
) -> Result<ToolExecutionOutput, String> {
    let key = args
        .get("key")
        .and_then(Value::as_str)
        .ok_or_else(|| "computer_key needs a string key".to_string())?;
    let entry = get_entry(token)?;
    with_com(|| {
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        window::validate_target(&entry.target)?;
        let outcome = input::press_key(&entry.target.content(), entry.focus_hint, key, cancel)?;
        let mut payload = json!({ "window": token, "key": outcome.name });
        if let Some(via) = outcome.via {
            payload["via"] = json!(via);
        }
        if let Some(selected) = outcome.selected_chars {
            payload["selectedChars"] = json!(selected);
        }
        Ok(ToolExecutionOutput::text(payload.to_string()))
    })
}

/// Entry point called by `ComputerTool` on a blocking worker thread.
pub(super) fn execute(
    name: &str,
    args: &Value,
    cancel: &CancellationToken,
) -> Result<ToolExecutionOutput, String> {
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    window::with_thread_dpi(|| match name {
        "computer_windows" => list_windows(),
        "computer_observe" => observe(&require_window(args)?, cancel),
        "computer_inspect" => inspect(&require_window(args)?),
        "computer_click" => click(&require_window(args)?, args, cancel),
        "computer_drag" => drag(&require_window(args)?, args, cancel),
        "computer_scroll" => scroll(&require_window(args)?, args, cancel),
        "computer_type" => type_text(&require_window(args)?, args, cancel),
        "computer_key" => press_key(&require_window(args)?, args, cancel),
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
