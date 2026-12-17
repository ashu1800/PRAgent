// Adapted from Freefall `clients/windows/src/background.rs`, parts of
// `win/input.rs` and `keys.rs` (https://github.com/walidboulanouar/freefall,
// commit 8fc22dd0255aebf05d1aa777dd2920ebdcdd472a, MIT License; see
// `src-tauri/third-party/freefall-LICENSE` and Freefall-NOTICE.md).
// `keys.rs` itself credits the Windows port in
// aievolutionpl/Voice-control-agent (MIT, Copyright (c) 2026 Freefall
// contributors): https://github.com/aievolutionpl/Voice-control-agent
// Changes: single-step synchronous actions only, target-local hit testing,
// no SendInput, no Drive mode, no global hooks or modifier shortcuts.

//! Background input for one selected window. Mouse, wheel, character and
//! non-modifier key messages are posted only to windows inside the selected
//! window tree; the pointer is never moved and global input is never injected.

use tokio_util::sync::CancellationToken;
use windows::Win32::Foundation::{LPARAM, POINT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{MapVirtualKeyW, MAPVK_VK_TO_VSC};
use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, WindowFromPoint};

use super::{uia, window, Observation, Target};

const WM_KEYDOWN: u32 = 0x0100;
const WM_KEYUP: u32 = 0x0101;
const WM_CHAR: u32 = 0x0102;
const WM_LBUTTONDOWN: u32 = 0x0201;
const WM_LBUTTONUP: u32 = 0x0202;
const WM_MOUSEWHEEL: u32 = 0x020A;
const MK_LBUTTON: usize = 0x0001;
const WHEEL_DELTA: i32 = 120;
const MAX_TEXT_CHARS: usize = 2000;
const MAX_SCROLL_NOTCHES: i32 = 20;

const VK_TAB: u16 = 0x09;
const VK_RETURN: u16 = 0x0D;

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
fn map_point(obs: &Observation, x: u32, y: u32) -> Result<POINT, String> {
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
        _ => Err("unsupported key; supported keys: enter, tab, escape, backspace, delete, up, down, left, right".into()),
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
    cancel: &CancellationToken,
) -> Result<ClickResult, String> {
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    let point = map_point(obs, x, y)?;
    // SAFETY: plain desktop hit-test query.
    let topmost = unsafe { WindowFromPoint(point) };
    let topmost_is_target = window::point_owned_by(target, topmost);
    if topmost_is_target || target.root_hwnd != target.hwnd || target.class == "Chrome_WidgetWin_1"
    {
        match uia::press_at(target, point, topmost_is_target)? {
            uia::PressOutcome::Pressed(via) => {
                return Ok(ClickResult {
                    via,
                    focus_hint: None,
                });
            }
            uia::PressOutcome::NotActionable => {}
        }
    }
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    let hit = window::hit_test_child(target, point)?;
    if uia::window_is_password(hit) {
        return Err("secure text fields cannot be operated by the desktop tools".into());
    }
    let client = window::to_client(hit, point)?;
    let lparam = point_lparam(client.x, client.y);
    post(hit, WM_LBUTTONDOWN, MK_LBUTTON, lparam)?;
    post(hit, WM_LBUTTONUP, 0, lparam)?;
    Ok(ClickResult {
        via: "window-message",
        focus_hint: Some(hit.0 as isize),
    })
}

/// Scroll by wheel notches at a screenshot pixel; positive scrolls up.
pub(super) fn scroll(
    target: &Target,
    obs: &Observation,
    x: u32,
    y: u32,
    delta: i32,
    cancel: &CancellationToken,
) -> Result<&'static str, String> {
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    if delta == 0 || delta.abs() > MAX_SCROLL_NOTCHES {
        return Err(format!(
            "delta must be a non-zero wheel notch count between -{MAX_SCROLL_NOTCHES} and {MAX_SCROLL_NOTCHES}"
        ));
    }
    let point = map_point(obs, x, y)?;
    let hit = window::hit_test_child(target, point)?;
    if target.class == "Chrome_WidgetWin_1" && uia::scroll_at(target, point, delta, cancel)? {
        return Ok("uia-scroll");
    }
    let wheel = (delta * WHEEL_DELTA) as i16;
    let wparam = (wheel as u16 as usize) << 16;
    // Wheel messages carry screen coordinates in lParam, as Windows expects.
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

/// Post plain text to the target's focused control as UTF-16 WM_CHAR units.
/// Control characters (including line breaks and tabs) are refused; single
/// keys need a separate `computer_key` approval.
pub(super) fn type_text(
    target: &Target,
    focus_hint: Option<isize>,
    text: &str,
    cancel: &CancellationToken,
) -> Result<(), String> {
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    validate_text(text)?;
    let focus = window::focus_window(target, focus_hint)?;
    if uia::focused_is_password(target) || uia::window_is_password(focus) {
        return Err("secure text fields cannot be operated by the desktop tools".into());
    }
    for ch in text.chars() {
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        let mut buf = [0u16; 2];
        for unit in ch.encode_utf16(&mut buf) {
            post(focus, WM_CHAR, *unit as usize, 1)?;
        }
    }
    Ok(())
}

/// Send one supported non-modifier key to the target's focused control.
pub(super) fn press_key(
    target: &Target,
    focus_hint: Option<isize>,
    key: &str,
    cancel: &CancellationToken,
) -> Result<&'static str, String> {
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    let (name, vk, extended) = key_spec(key)?;
    let focus = window::focus_window(target, focus_hint)?;
    if uia::focused_is_password(target) || uia::window_is_password(focus) {
        return Err("secure text fields cannot be operated by the desktop tools".into());
    }
    post_key(focus, vk, extended)?;
    Ok(name)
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
