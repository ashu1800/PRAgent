// Adapted from Freefall `clients/windows/src/background.rs`, parts of
// `win/input.rs` and `keys.rs` (https://github.com/walidboulanouar/freefall,
// commit 8fc22dd0255aebf05d1aa777dd2920ebdcdd472a, MIT License; see
// `src-tauri/third-party/freefall-LICENSE` and Freefall-NOTICE.md).
// `keys.rs` itself credits the Windows port in
// aievolutionpl/Voice-control-agent (MIT, Copyright (c) 2026 Freefall
// contributors): https://github.com/aievolutionpl/Voice-control-agent
// Changes: single-step synchronous actions only, target-local hit testing,
// no SendInput, no Drive mode, no global hooks or global modifier shortcuts.
// ctrl+a/ctrl+z are semantic Edit/RichEdit messages, never injected modifiers.

//! Background input for one selected window. Mouse, wheel, character and
//! non-modifier key messages are posted only to windows inside the selected
//! window tree; the pointer is never moved and global input is never injected.
//! ctrl+a/ctrl+z use synchronous Edit/RichEdit control messages without the
//! clipboard or global modifier key state.

use std::time::Duration;

use super::InputDispatch;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{MapVirtualKeyW, MAPVK_VK_TO_VSC};
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowLongPtrW, PostMessageW, SendMessageTimeoutW, WindowFromPoint, ES_PASSWORD, GWL_STYLE,
    SMTO_ABORTIFHUNG, SMTO_BLOCK,
};

use super::{uia, window, Observation, Target};

const WM_KEYDOWN: u32 = 0x0100;
const WM_KEYUP: u32 = 0x0101;
const WM_CHAR: u32 = 0x0102;
const WM_GETTEXTLENGTH: u32 = 0x000E;
const WM_MOUSEMOVE: u32 = 0x0200;
const WM_LBUTTONDOWN: u32 = 0x0201;
const WM_LBUTTONUP: u32 = 0x0202;
const WM_MOUSEWHEEL: u32 = 0x020A;
const MK_LBUTTON: usize = 0x0001;
const WHEEL_DELTA: i32 = 120;
const MAX_TEXT_CHARS: usize = 2000;
const MAX_SCROLL_NOTCHES: i32 = 20;
/// 拖放插值步数上限：固定少量移动消息，避免按距离放大消息量。
/// 测试会核对固定上限与真实起终点。
pub(super) const DRAG_MOVE_STEPS: u32 = 8;
/// 每条移动消息之间的短暂间隔，让目标处理消息并让取消能中途生效。
const DRAG_STEP_DELAY_MS: u64 = 12;
const EDIT_MESSAGE_TIMEOUT_MS: u32 = 1500;

const VK_TAB: u16 = 0x09;
const VK_RETURN: u16 = 0x0D;

const EM_GETSEL: u32 = 0x00B0;
const EM_SETSEL: u32 = 0x00B1;
const EM_REPLACESEL: u32 = 0x00C2;
const EM_CANUNDO: u32 = 0x00C6;
const EM_UNDO: u32 = 0x00C7;
const EM_GETPASSWORDCHAR: u32 = 0x00D2;

#[derive(Debug)]
pub(super) struct KeyOutcome {
    pub(super) name: &'static str,
    pub(super) via: Option<&'static str>,
    pub(super) selected_chars: Option<usize>,
}

pub(super) struct DragResult {
    pub(super) via: &'static str,
    pub(super) focus_hint: Option<isize>,
    pub(super) moves: usize,
}

pub(super) struct ClickResult {
    pub(super) via: &'static str,
    pub(super) focus_hint: Option<isize>,
}

fn post(
    h: windows::Win32::Foundation::HWND,
    msg: u32,
    wparam: usize,
    lparam: isize,
) -> Result<(), String> {
    // SAFETY: PostMessageW copies the values; h was checked to belong to the target tree.
    unsafe { PostMessageW(Some(h), msg, WPARAM(wparam), LPARAM(lparam)) }
        .map_err(|e| format!("input: PostMessageW failed: {e}"))
}

/// lParam of WM_KEYDOWN or WM_KEYUP: repeat count 1, scan code, extended and
/// key-up transition bits (same layout as Freefall's background input).
fn key_lparam(msg: u32, scan: u32, extended: bool) -> isize {
    let mut l = 1u32 | ((scan & 0xFF) << 16);
    if extended {
        l |= 1 << 24;
    }
    if msg == WM_KEYUP {
        l |= (1 << 30) | (1 << 31);
    }
    l as i32 as isize
}

/// lParam with a point: x in the low word, y in the high word, both signed.
fn point_lparam(x: i32, y: i32) -> isize {
    (((y as u16 as u32) << 16) | (x as u16 as u32)) as i32 as isize
}

/// Screenshot pixel to a physical screen point. Coordinates are pixel centers.
pub(super) fn map_point(obs: &Observation, x: u32, y: u32) -> Result<POINT, String> {
    if obs.width == 0
        || obs.height == 0
        || obs.bounds[2] <= 0
        || obs.bounds[3] <= 0
        || x >= obs.width
        || y >= obs.height
    {
        return Err(
            "coordinate is outside the last observed screenshot; call computer_observe again"
                .into(),
        );
    }
    let left = obs.bounds[0] as f64;
    let top = obs.bounds[1] as f64;
    let px = (left + (x as f64 + 0.5) * obs.bounds[2] as f64 / obs.width as f64).floor() as i64;
    let py = (top + (y as f64 + 0.5) * obs.bounds[3] as f64 / obs.height as f64).floor() as i64;
    let right = obs.bounds[0] as i64 + obs.bounds[2] as i64 - 1;
    let bottom = obs.bounds[1] as i64 + obs.bounds[3] as i64 - 1;
    Ok(POINT {
        x: px.clamp(obs.bounds[0] as i64, right) as i32,
        y: py.clamp(obs.bounds[1] as i64, bottom) as i32,
    })
}

fn post_key(h: windows::Win32::Foundation::HWND, vk: u16, extended: bool) -> Result<(), String> {
    // SAFETY: pure mapping call.
    let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) };
    post(
        h,
        WM_KEYDOWN,
        vk as usize,
        key_lparam(WM_KEYDOWN, scan, extended),
    )?;
    post(
        h,
        WM_KEYUP,
        vk as usize,
        key_lparam(WM_KEYUP, scan, extended),
    )?;
    Ok(())
}

/// Single non-modifier key, no combinations or held state.
fn key_spec(key: &str) -> Result<(&'static str, u16, bool), String> {
    match key.trim().to_ascii_lowercase().as_str() {
        "enter" => Ok(("enter", VK_RETURN, false)),
        "tab" => Ok(("tab", VK_TAB, false)),
        "escape" => Ok(("escape", 0x1B, false)),
        "backspace" => Ok(("backspace", 0x08, false)),
        "delete" => Ok(("delete", 0x2E, true)),
        "up" => Ok(("up", 0x26, true)),
        "down" => Ok(("down", 0x28, true)),
        "left" => Ok(("left", 0x25, true)),
        "right" => Ok(("right", 0x27, true)),
        _ => Err("unsupported key; supported keys: enter, tab, escape, backspace, delete, up, down, left, right, ctrl+a, ctrl+z (ctrl+a/ctrl+z only in native Edit/RichEdit fields)".into()),
    }
}

fn normalized_combo(key: &str) -> Option<&'static str> {
    match key.trim().to_ascii_lowercase().as_str() {
        "ctrl+a" => Some("ctrl+a"),
        "ctrl+z" => Some("ctrl+z"),
        _ => None,
    }
}

fn is_rich_edit_class(class: &str) -> bool {
    ["RICHEDIT", "RichEdit20A", "RichEdit20W", "RICHEDIT50W"]
        .iter()
        .any(|known| class.eq_ignore_ascii_case(known))
}

fn is_native_edit_class(class: &str) -> bool {
    class.eq_ignore_ascii_case("Edit") || is_rich_edit_class(class)
}

/// 同步 Edit/RichEdit 消息；返回 0（超时、访问失败等）一律视为失败，不当作非密码或成功。
fn send_sync(h: HWND, msg: u32, wparam: usize, lparam: isize, what: &str) -> Result<usize, String> {
    let mut result = 0usize;
    // SAFETY: SendMessageTimeoutW only copies scalar arguments; h was validated as a local edit.
    let ret = unsafe {
        SendMessageTimeoutW(
            h,
            msg,
            WPARAM(wparam),
            LPARAM(lparam),
            SMTO_BLOCK | SMTO_ABORTIFHUNG,
            EDIT_MESSAGE_TIMEOUT_MS,
            Some(&mut result),
        )
    };
    if ret.0 == 0 {
        return Err(format!("edit control did not respond to {what}"));
    }
    Ok(result)
}

/// 复用 UIA 密码检查，并对原生 Edit/RichEdit 额外核对 ES_PASSWORD 与密码字符。
/// 查询失败按受保护处理，避免把无法确认状态的原生输入框当作普通输入框。
pub(super) fn secure_control(h: HWND) -> bool {
    if uia::window_is_password(h) {
        return true;
    }
    let class = window::class_name(h);
    if !is_native_edit_class(&class) {
        return false;
    }
    // SAFETY: plain style query on the validated local control.
    if ((unsafe { GetWindowLongPtrW(h, GWL_STYLE) } as u32) & ES_PASSWORD as u32) != 0 {
        return true;
    }
    match send_sync(h, EM_GETPASSWORDCHAR, 0, 0, "password query") {
        Ok(ch) => ch != 0,
        Err(_) => true,
    }
}

pub(super) fn password_denied() -> String {
    "secure text fields cannot be operated by the desktop tools".into()
}

/// ctrl+a / ctrl+z：仅对聚焦的原生普通 Edit/RichEdit 用语义消息，不注入修饰键、不碰剪贴板。
fn edit_combo(
    target: &Target,
    focus_hint: Option<isize>,
    key: &'static str,
    dispatch: &InputDispatch,
) -> Result<KeyOutcome, String> {
    if dispatch.is_cancelled() {
        return Err("cancelled".into());
    }
    let focus = window::focus_window(target, focus_hint)?;
    if !window::owned_by(target, focus) {
        return Err("edit target is no longer part of the selected window".into());
    }
    let class = window::class_name(focus);
    if !is_native_edit_class(&class) {
        return Err("ctrl+a and ctrl+z are only supported in native Edit or RichEdit input fields; this control is not a native Edit or RichEdit field".into());
    }
    if uia::focused_is_password(target) || secure_control(focus) {
        return Err(password_denied());
    }
    match key {
        "ctrl+a" => {
            let len = send_sync(focus, WM_GETTEXTLENGTH, 0, 0, "ctrl+a")?;
            if len == 0 {
                return Err("the edit field is empty; ctrl+a has nothing to select".into());
            }
            let is_rich_edit = is_rich_edit_class(&class);
            let expected_end = len + usize::from(is_rich_edit);
            if expected_end > 0xFFFF {
                return Err("the edit field is too long to confirm select-all".into());
            }
            dispatch.commit()?;
            send_sync(focus, EM_SETSEL, 0, -1, "ctrl+a")?;
            // EM_GETSEL 在 wParam/lParam 为空时以低/高 16 位返回选区起止位置。
            // RichEdit 全选范围还含末尾段落标记，终点比可见文本长度多 1。
            let selection = send_sync(focus, EM_GETSEL, 0, 0, "ctrl+a")?;
            let start = selection & 0xFFFF;
            let end = (selection >> 16) & 0xFFFF;
            if start != 0 || end != expected_end {
                return Err(format!(
                    "could not confirm select-all in this edit field (selection {start}..{end}, length {len})"
                ));
            }
            Ok(KeyOutcome {
                name: "ctrl+a",
                via: Some("edit-select-all"),
                selected_chars: Some(len),
            })
        }
        "ctrl+z" => {
            if send_sync(focus, EM_CANUNDO, 0, 0, "ctrl+z")? == 0 {
                return Err("nothing to undo in this edit field".into());
            }
            dispatch.commit()?;
            if send_sync(focus, EM_UNDO, 0, 0, "ctrl+z")? == 0 {
                return Err("the edit control refused to undo the last change".into());
            }
            Ok(KeyOutcome {
                name: "ctrl+z",
                via: Some("edit-undo"),
                selected_chars: None,
            })
        }
        _ => unreachable!("only ctrl+a and ctrl+z reach edit_combo"),
    }
}

/// Click one screenshot pixel. Prefer a UIA action pattern on the element at
/// that point when the target is topmost there; otherwise post left-button
/// messages to the target-local child under the point (also works when covered).
pub(super) fn click(
    target: &Target,
    obs: &Observation,
    x: u32,
    y: u32,
    dispatch: &InputDispatch,
) -> Result<ClickResult, String> {
    if dispatch.is_cancelled() {
        return Err("cancelled".into());
    }
    let point = map_point(obs, x, y)?;
    // SAFETY: plain desktop hit-test query.
    let topmost = unsafe { WindowFromPoint(point) };
    let topmost_is_target = window::point_owned_by(target, topmost);
    if topmost_is_target || target.root_hwnd != target.hwnd || target.class == "Chrome_WidgetWin_1"
    {
        match uia::press_at(target, point, topmost_is_target, dispatch)? {
            uia::PressOutcome::Pressed(via) => {
                return Ok(ClickResult {
                    via,
                    focus_hint: None,
                });
            }
            uia::PressOutcome::NotActionable => {}
        }
    }
    if dispatch.is_cancelled() {
        return Err("cancelled".into());
    }
    let hit = window::hit_test_child(target, point)?;
    if secure_control(hit) {
        return Err(password_denied());
    }
    let client = window::to_client(hit, point)?;
    let lparam = point_lparam(client.x, client.y);
    dispatch.commit()?;
    post(hit, WM_LBUTTONDOWN, MK_LBUTTON, lparam)?;
    post(hit, WM_LBUTTONUP, 0, lparam)?;
    Ok(ClickResult {
        via: "window-message",
        focus_hint: Some(hit.0 as isize),
    })
}

/// 拖放释放守卫：按下后若取消或中途出错，Drop 会先核对句柄仍属于原目标且类名未变，
/// 再向最后成功发送的位置补发 WM_LBUTTONUP，避免向已重用的 HWND 投递。
struct DragRelease {
    content: Target,
    class: String,
    hwnd: HWND,
    last: POINT,
    pressed: bool,
}

impl DragRelease {
    fn new(content: &Target, hwnd: HWND, start: POINT) -> Self {
        Self {
            content: content.clone(),
            class: window::class_name(hwnd),
            hwnd,
            last: start,
            pressed: false,
        }
    }

    fn release(&mut self) {
        if self.pressed {
            self.pressed = false;
            if window::owned_by(&self.content, self.hwnd)
                && window::class_name(self.hwnd) == self.class
                && window::start_time(self.content.pid) == Some(self.content.start_time)
            {
                let _ = post(
                    self.hwnd,
                    WM_LBUTTONUP,
                    0,
                    point_lparam(self.last.x, self.last.y),
                );
            }
        }
    }
}

impl Drop for DragRelease {
    fn drop(&mut self) {
        self.release();
    }
}

/// 起点到终点的客户端坐标线性插值，步数有界，最后一项严格等于终点。
fn interpolate_drag(from: POINT, to: POINT, steps: u32) -> Vec<POINT> {
    let steps = steps.clamp(1, DRAG_MOVE_STEPS);
    (1..=steps)
        .map(|step| {
            if step == steps {
                to
            } else {
                let x = from.x as i64 + (to.x as i64 - from.x as i64) * step as i64 / steps as i64;
                let y = from.y as i64 + (to.y as i64 - from.y as i64) * step as i64 / steps as i64;
                POINT {
                    x: x as i32,
                    y: y as i32,
                }
            }
        })
        .collect()
}

fn ensure_drag_target(outer: &Target, obs: &Observation) -> Result<(), String> {
    let state = window::validate_target(outer)?;
    if state.bounds != obs.bounds {
        return Err("window moved or resized since the last observation; call computer_observe again before dragging".into());
    }
    Ok(())
}

/// 同窗口同一本地子控件内拖放：只向命中的控件投递真实起点/终点和有界插值的鼠标消息。
/// 不移动全局指针，不支持跨控件、跨窗口或文件拖放；取消或中途失败由守卫补发按键释放。
pub(super) fn drag(
    content: &Target,
    outer: &Target,
    obs: &Observation,
    start: (u32, u32),
    end: (u32, u32),
    dispatch: &InputDispatch,
) -> Result<DragResult, String> {
    if dispatch.is_cancelled() {
        return Err("cancelled".into());
    }
    let start_screen = map_point(obs, start.0, start.1)?;
    let end_screen = map_point(obs, end.0, end.1)?;
    let hit = window::hit_test_child(content, start_screen)?;
    let end_hit = window::hit_test_child(content, end_screen)?;
    if hit != end_hit {
        return Err("computer_drag must start and end on the same control inside one window; cross-control, cross-window and file drags are not supported".into());
    }
    if secure_control(hit) {
        return Err(password_denied());
    }
    // 浏览器内容窗口没有经典子控件；复用 UIA 树核对起终点不是密码字段（与 click 一致）。
    if content.class == "Chrome_WidgetWin_1" {
        // SAFETY: plain desktop hit-test queries.
        let topmost_start = unsafe { WindowFromPoint(start_screen) };
        uia::ensure_point_not_password(
            content,
            start_screen,
            window::point_owned_by(content, topmost_start),
        )?;
        let topmost_end = unsafe { WindowFromPoint(end_screen) };
        uia::ensure_point_not_password(
            content,
            end_screen,
            window::point_owned_by(content, topmost_end),
        )?;
    }
    ensure_drag_target(outer, obs)?;
    if !window::owned_by(content, hit) {
        return Err(
            "drag target is no longer part of the selected window; drag was released".into(),
        );
    }
    // 发消息前再次确认起终点仍解析到同一个本地子控件。
    if window::hit_test_child(content, start_screen)? != hit
        || window::hit_test_child(content, end_screen)? != hit
    {
        return Err("computer_drag must start and end on the same control inside one window; cross-control, cross-window and file drags are not supported".into());
    }
    let start_client = window::to_client(hit, start_screen)?;
    let end_client = window::to_client(hit, end_screen)?;
    if start_client == end_client {
        return Err("drag start and end points map to the same screen position; choose farther apart points".into());
    }
    let steps = interpolate_drag(start_client, end_client, DRAG_MOVE_STEPS);
    let mut release = DragRelease::new(content, hit, start_client);
    dispatch.commit()?;
    post(
        hit,
        WM_LBUTTONDOWN,
        MK_LBUTTON,
        point_lparam(start_client.x, start_client.y),
    )?;
    release.pressed = true;
    for point in &steps {
        if dispatch.is_cancelled() {
            return Err("cancelled".into());
        }
        ensure_drag_target(outer, obs)?;
        if !window::owned_by(content, hit) {
            return Err(
                "drag target is no longer part of the selected window; drag was released".into(),
            );
        }
        post(
            hit,
            WM_MOUSEMOVE,
            MK_LBUTTON,
            point_lparam(point.x, point.y),
        )?;
        release.last = *point;
        std::thread::sleep(Duration::from_millis(DRAG_STEP_DELAY_MS));
    }
    if dispatch.is_cancelled() {
        return Err("cancelled".into());
    }
    ensure_drag_target(outer, obs)?;
    if !window::owned_by(content, hit) {
        return Err(
            "drag target is no longer part of the selected window; drag was released".into(),
        );
    }
    let up = post(
        hit,
        WM_LBUTTONUP,
        0,
        point_lparam(end_client.x, end_client.y),
    );
    if up.is_ok() {
        release.pressed = false;
    }
    up?;
    Ok(DragResult {
        via: "window-message",
        focus_hint: Some(hit.0 as isize),
        moves: steps.len(),
    })
}

/// Scroll by wheel notches at a screenshot pixel; positive scrolls up.
pub(super) fn scroll(
    target: &Target,
    obs: &Observation,
    x: u32,
    y: u32,
    delta: i32,
    dispatch: &InputDispatch,
) -> Result<&'static str, String> {
    if dispatch.is_cancelled() {
        return Err("cancelled".into());
    }
    if delta == 0 || delta.abs() > MAX_SCROLL_NOTCHES {
        return Err(format!(
            "delta must be a non-zero wheel notch count between -{MAX_SCROLL_NOTCHES} and {MAX_SCROLL_NOTCHES}"
        ));
    }
    let point = map_point(obs, x, y)?;
    let hit = window::hit_test_child(target, point)?;
    if secure_control(hit) {
        return Err(password_denied());
    }
    if target.class == "Chrome_WidgetWin_1" {
        // SAFETY: plain desktop hit-test query.
        let topmost = unsafe { WindowFromPoint(point) };
        uia::ensure_point_not_password(target, point, window::point_owned_by(target, topmost))?;
        if uia::scroll_at(target, point, delta, dispatch)? {
            return Ok("uia-scroll");
        }
    }
    let wheel = (delta * WHEEL_DELTA) as i16;
    let wparam = (wheel as u16 as usize) << 16;
    // Wheel messages carry screen coordinates in lParam, as Windows expects.
    dispatch.commit()?;
    post(hit, WM_MOUSEWHEEL, wparam, point_lparam(point.x, point.y))?;
    Ok("window-message")
}

fn validate_text(text: &str) -> Result<(), String> {
    if text.is_empty() {
        return Err("text must not be empty".into());
    }
    if text.chars().any(char::is_control) {
        return Err("text must not contain control characters (including newline, tab or carriage return); use computer_key for single keys".into());
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err(format!(
            "text is too long (max {MAX_TEXT_CHARS} characters); split it into smaller calls"
        ));
    }
    Ok(())
}

/// 普通原生 Edit/RichEdit 用 EM_REPLACESEL 保留撤销记录；其他控件按 WM_CHAR 投递 UTF-16 单元。
/// 控制字符（含换行和 Tab）拒绝；单键需调用 computer_key。
pub(super) fn type_text(
    target: &Target,
    focus_hint: Option<isize>,
    text: &str,
    dispatch: &InputDispatch,
) -> Result<(), String> {
    if dispatch.is_cancelled() {
        return Err("cancelled".into());
    }
    validate_text(text)?;
    let focus = window::focus_window(target, focus_hint)?;
    if uia::focused_is_password(target) || secure_control(focus) {
        return Err(password_denied());
    }
    if is_native_edit_class(&window::class_name(focus)) {
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        wide.push(0);
        dispatch.commit()?;
        let result = unsafe {
            SendMessageTimeoutW(
                focus,
                EM_REPLACESEL,
                WPARAM(1),
                LPARAM(wide.as_ptr() as isize),
                SMTO_BLOCK | SMTO_ABORTIFHUNG,
                EDIT_MESSAGE_TIMEOUT_MS,
                None,
            )
        };
        if result.0 == 0 {
            return Err("edit control did not respond to text input".into());
        }
        return Ok(());
    }
    dispatch.commit()?;
    for ch in text.chars() {
        if dispatch.is_cancelled() {
            return Err("cancelled".into());
        }
        let mut buf = [0u16; 2];
        for unit in ch.encode_utf16(&mut buf) {
            post(focus, WM_CHAR, *unit as usize, 1)?;
        }
    }
    Ok(())
}

/// Send one supported key to the target's focused control. ctrl+a/ctrl+z use
/// semantic Edit/RichEdit messages; other keys are single non-modifier keys.
pub(super) fn press_key(
    target: &Target,
    focus_hint: Option<isize>,
    key: &str,
    dispatch: &InputDispatch,
) -> Result<KeyOutcome, String> {
    if dispatch.is_cancelled() {
        return Err("cancelled".into());
    }
    if let Some(combo) = normalized_combo(key) {
        return edit_combo(target, focus_hint, combo, dispatch);
    }
    let (name, vk, extended) = key_spec(key)?;
    let focus = window::focus_window(target, focus_hint)?;
    if uia::focused_is_password(target) || secure_control(focus) {
        return Err(password_denied());
    }
    dispatch.commit()?;
    post_key(focus, vk, extended)?;
    Ok(KeyOutcome {
        name,
        via: None,
        selected_chars: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lparams_pack_like_win32() {
        assert_eq!(point_lparam(10, 20), 0x0014_000A);
        assert_eq!(point_lparam(-1, 0), 0x0000_FFFF);
        assert_eq!(key_lparam(WM_KEYDOWN, 0x1C, false), 0x001C_0001);
        assert_eq!(key_lparam(WM_KEYUP, 0x1C, false) as u32, 0xC01C_0001);
        assert_eq!(key_lparam(WM_KEYDOWN, 0x4B, true) as u32, 0x014B_0001);
    }

    #[test]
    fn only_single_non_modifier_keys_are_accepted() {
        assert_eq!(key_spec("enter").unwrap().0, "enter");
        assert_eq!(key_spec("DELETE").unwrap(), ("delete", 0x2E, true));
        assert!(key_spec("ctrl").is_err());
        assert!(key_spec("ctrl+s").is_err());
        assert!(key_spec("a").is_err());
        assert!(key_spec("ctrl+a").is_err());
    }

    #[test]
    fn combo_keys_are_normalized_and_limited_to_ctrl_a_and_ctrl_z() {
        assert_eq!(normalized_combo(" Ctrl+A "), Some("ctrl+a"));
        assert_eq!(normalized_combo("CTRL+Z"), Some("ctrl+z"));
        assert_eq!(normalized_combo("ctrl+s"), None);
        assert_eq!(normalized_combo("ctrl+shift+a"), None);
    }

    #[test]
    fn combo_keys_require_native_edit_or_richedit_classes() {
        assert!(is_native_edit_class("Edit"));
        assert!(is_native_edit_class("edit"));
        assert!(is_native_edit_class("RichEdit"));
        assert!(is_native_edit_class("RichEdit20A"));
        assert!(is_native_edit_class("RichEdit20W"));
        assert!(is_native_edit_class("RICHEDIT50W"));
        for unsupported in [
            "Button",
            "ListBox",
            "Chrome_WidgetWin_1",
            "ComboBox",
            "RichEditCustom",
            "EditChild",
            "",
        ] {
            assert!(
                !is_native_edit_class(unsupported),
                "{unsupported} must not be treated as a native edit field"
            );
        }
    }

    #[test]
    fn drag_interpolation_is_bounded_and_keeps_real_endpoints() {
        let from = POINT { x: 10, y: 20 };
        let to = POINT { x: 106, y: 84 };
        let points = interpolate_drag(from, to, DRAG_MOVE_STEPS);
        assert_eq!(points.len(), DRAG_MOVE_STEPS as usize);
        assert_eq!(*points.last().unwrap(), to);
        assert_ne!(points[0], from);
        for pair in points.windows(2) {
            assert!(pair[1].x >= pair[0].x && pair[1].y >= pair[0].y);
        }
        for point in &points {
            assert!(point.x >= from.x && point.x <= to.x);
            assert!(point.y >= from.y && point.y <= to.y);
        }
        // 逆向和超出上限的步数也被钳制到固定上限，并保持精确终点。
        let reverse = interpolate_drag(POINT { x: 50, y: 40 }, POINT { x: -30, y: -20 }, 999);
        assert_eq!(reverse.len(), DRAG_MOVE_STEPS as usize);
        assert_eq!(*reverse.last().unwrap(), POINT { x: -30, y: -20 });
        assert!(reverse
            .windows(2)
            .all(|pair| pair[1].x <= pair[0].x && pair[1].y <= pair[0].y));
    }

    #[test]
    fn text_allows_plain_unicode_up_to_the_character_limit_only() {
        assert!(validate_text("PRAgent 123 世界 😀").is_ok());
        assert!(validate_text("").is_err());
        for bad in ["a\nb", "a\rb", "a\tb", "a\0b", "a\u{7}b", "a\u{85}b"] {
            assert!(
                validate_text(bad).is_err(),
                "control text {bad:?} was accepted"
            );
        }
        assert_eq!(MAX_TEXT_CHARS, 2000);
        assert!(validate_text(&"a".repeat(MAX_TEXT_CHARS)).is_ok());
        assert!(validate_text(&"a".repeat(MAX_TEXT_CHARS + 1)).is_err());
    }

    #[test]
    fn screenshot_pixels_map_to_pixel_centers_and_are_validated() {
        let obs = Observation {
            id: "test".into(),
            intent: super::super::FIXTURE_INTENT,
            controls: Vec::new(),
            tiles: Default::default(),
            width: 200,
            height: 100,
            bounds: [100, 200, 400, 200],
        };
        assert_eq!(map_point(&obs, 0, 0).unwrap(), POINT { x: 101, y: 201 });
        assert_eq!(map_point(&obs, 199, 99).unwrap(), POINT { x: 499, y: 399 });
        assert!(map_point(&obs, 200, 0).is_err());
        assert!(map_point(&obs, 0, 100).is_err());
    }
}
