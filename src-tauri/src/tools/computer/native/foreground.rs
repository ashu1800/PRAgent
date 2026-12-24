//! Windows 前台兼容输入引擎（`SendInput`）：在后台 UIA / `PostMessageW` 无效、
//! 需要真实键鼠（如 Electron、Chromium、WeGame、QQ 登录器、游戏客户端、跨控件拖放、
//! 组合快捷键或换行文本）时启用。内置多显示器虚拟桌面坐标换算、修饰键 RAII 释放守卫、
//! 全局急停热键（`Ctrl+Alt+Esc`）以及不抢焦点的顶部迷你提示条。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use tokio_util::sync::CancellationToken;
use windows::Win32::Foundation::POINT;
#[cfg(not(test))]
use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    MapVirtualKeyW, SendInput, VkKeyScanW, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MAPVK_VK_TO_VSC,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN,
    MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY,
    VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END, VK_ESCAPE, VK_F1, VK_F10, VK_F11, VK_F12,
    VK_F2, VK_F3, VK_F4, VK_F5, VK_F6, VK_F7, VK_F8, VK_F9, VK_HOME, VK_INSERT, VK_LEFT, VK_LWIN,
    VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE, VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

use super::{window, Target};

const WHEEL_DELTA: i32 = 120;
const DRAG_STEPS: usize = 12;
const PASTE_THRESHOLD_CHARS: usize = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::tools::computer) enum MouseButton {
    Left,
    Right,
    Middle,
}

impl MouseButton {
    pub(super) fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.unwrap_or("left").trim().to_ascii_lowercase().as_str() {
            "" | "left" => Ok(Self::Left),
            "right" => Ok(Self::Right),
            "middle" => Ok(Self::Middle),
            other => Err(format!(
                "unsupported mouse button '{other}'; use left, right or middle"
            )),
        }
    }

    fn down_up(self) -> (u32, u32) {
        match self {
            Self::Left => (MOUSEEVENTF_LEFTDOWN.0, MOUSEEVENTF_LEFTUP.0),
            Self::Right => (MOUSEEVENTF_RIGHTDOWN.0, MOUSEEVENTF_RIGHTUP.0),
            Self::Middle => (MOUSEEVENTF_MIDDLEDOWN.0, MOUSEEVENTF_MIDDLEUP.0),
        }
    }
}

/// 虚拟桌面屏幕像素范围 `[x, y, width, height]`（覆盖所有显示器）。
pub(super) fn virtual_screen_bounds() -> [i32; 4] {
    // SAFETY: pure system metrics queries.
    unsafe {
        let x = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let w = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
        let h = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
        [x, y, w, h]
    }
}

fn to_normalized_virtual(screen: POINT) -> (i32, i32) {
    let [vx, vy, vw, vh] = virtual_screen_bounds();
    let nx = ((screen.x as i64 - vx as i64) * 65535 / (vw as i64 - 1).max(1)).clamp(0, 65535);
    let ny = ((screen.y as i64 - vy as i64) * 65535 / (vh as i64 - 1).max(1)).clamp(0, 65535);
    (nx as i32, ny as i32)
}

fn mouse_input(dx: i32, dy: i32, mouse_data: u32, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: mouse_data,
                dwFlags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS(flags),
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn key_input(vk: u16, scan: u16, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: scan,
                dwFlags: windows::Win32::UI::Input::KeyboardAndMouse::KEYBD_EVENT_FLAGS(flags),
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn send_inputs(inputs: &[INPUT]) -> Result<(), String> {
    if inputs.is_empty() {
        return Ok(());
    }
    // SAFETY: slice points to initialized Win32 INPUT structs.
    let sent = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err(format!(
            "SendInput injected {sent}/{} events (target may be elevated/UIPI-protected)",
            inputs.len()
        ));
    }
    Ok(())
}

fn extended_vk(vk: u16) -> bool {
    matches!(
        vk,
        0x21..=0x28 | 0x2D | 0x2E | 0x5B | 0x5C | 0x5D | 0xA3 | 0xA5
    )
}

/// 将键名解析为 Win32 虚拟键码。支持功能键、方向键、字母数字、常用标点与修饰键。
pub(super) fn parse_key(raw: &str) -> Result<(u16, bool), String> {
    let key = raw.trim().to_ascii_lowercase();
    let vk = match key.as_str() {
        "enter" | "return" => VK_RETURN.0,
        "tab" => VK_TAB.0,
        "escape" | "esc" => VK_ESCAPE.0,
        "backspace" | "bksp" => VK_BACK.0,
        "delete" | "del" => VK_DELETE.0,
        "insert" | "ins" => VK_INSERT.0,
        "space" | " " => VK_SPACE.0,
        "up" | "arrowup" => VK_UP.0,
        "down" | "arrowdown" => VK_DOWN.0,
        "left" | "arrowleft" => VK_LEFT.0,
        "right" | "arrowright" => VK_RIGHT.0,
        "home" => VK_HOME.0,
        "end" => VK_END.0,
        "pageup" | "pgup" | "prior" => VK_PRIOR.0,
        "pagedown" | "pgdn" | "next" => VK_NEXT.0,
        "ctrl" | "control" | "lctrl" => VK_CONTROL.0,
        "alt" | "menu" | "option" | "lalt" => VK_MENU.0,
        "shift" | "lshift" => VK_SHIFT.0,
        "win" | "meta" | "super" | "cmd" | "lwin" => VK_LWIN.0,
        "f1" => VK_F1.0,
        "f2" => VK_F2.0,
        "f3" => VK_F3.0,
        "f4" => VK_F4.0,
        "f5" => VK_F5.0,
        "f6" => VK_F6.0,
        "f7" => VK_F7.0,
        "f8" => VK_F8.0,
        "f9" => VK_F9.0,
        "f10" => VK_F10.0,
        "f11" => VK_F11.0,
        "f12" => VK_F12.0,
        s if s.len() == 1 => {
            let ch = s.as_bytes()[0];
            if ch.is_ascii_lowercase() {
                ch.to_ascii_uppercase() as u16
            } else if ch.is_ascii_digit() {
                ch as u16
            } else {
                // SAFETY: maps single ASCII punctuation using current keyboard layout.
                let mapped = unsafe { VkKeyScanW(ch as u16) };
                if mapped == -1 {
                    return Err(format!("unsupported key '{raw}'"));
                }
                (mapped & 0xFF) as u16
            }
        }
        other => return Err(format!("unsupported key '{other}'")),
    };
    Ok((vk, extended_vk(vk)))
}

/// 将 `"ctrl+shift+esc"` 拆分规范化为键名列表。
pub(super) fn parse_hotkey_string(raw: &str) -> Result<Vec<String>, String> {
    let parts: Vec<String> = raw
        .split('+')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    if parts.is_empty() {
        return Err("hotkey must not be empty".into());
    }
    Ok(parts)
}

fn format_key_display(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "ctrl" | "control" | "lctrl" => "Ctrl".into(),
        "alt" | "menu" | "option" | "lalt" => "Alt".into(),
        "shift" | "lshift" => "Shift".into(),
        "win" | "meta" | "super" | "cmd" | "lwin" => "Win".into(),
        "esc" | "escape" => "Esc".into(),
        other if other.starts_with('f') && other[1..].chars().all(|c| c.is_ascii_digit()) => {
            other.to_ascii_uppercase()
        }
        other if other.len() == 1 => other.to_ascii_uppercase(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
                None => String::new(),
            }
        }
    }
}

/// 解析自定义急停热键（至少 2 个不同有效按键）；为空或无效时安全回退 `Ctrl+Alt+Esc`。
pub(super) fn parse_emergency_hotkey(spec: Option<&str>) -> (Vec<u16>, String) {
    let default_pair = || {
        (
            vec![VK_CONTROL.0, VK_MENU.0, VK_ESCAPE.0],
            "Ctrl+Alt+Esc".to_string(),
        )
    };
    let Some(raw) = spec.map(str::trim).filter(|s| !s.is_empty()) else {
        return default_pair();
    };
    let Ok(parts) = parse_hotkey_string(raw) else {
        return default_pair();
    };
    let mut vks = Vec::new();
    let mut labels = Vec::new();
    for part in parts {
        let Ok((vk, _)) = parse_key(&part) else {
            return default_pair();
        };
        if !vks.contains(&vk) {
            vks.push(vk);
            labels.push(format_key_display(&part));
        }
    }
    if vks.len() < 2 {
        return default_pair();
    }
    (vks, labels.join("+"))
}

/// RAII 修饰键/按键释放守卫：即使中途出错、取消或 panic，也保证不会卡键。
struct KeyReleaseGuard(Vec<(u16, bool)>);

impl KeyReleaseGuard {
    fn new() -> Self {
        Self(Vec::new())
    }

    fn press(&mut self, vk: u16, extended: bool) -> Result<(), String> {
        // SAFETY: pure scancode lookup.
        let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) } as u16;
        let flags = if extended { KEYEVENTF_EXTENDEDKEY.0 } else { 0 };
        send_inputs(&[key_input(vk, scan, flags)])?;
        self.0.push((vk, extended));
        Ok(())
    }

    fn release_all(&mut self) {
        while let Some((vk, extended)) = self.0.pop() {
            let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) } as u16;
            let mut flags = KEYEVENTF_KEYUP.0;
            if extended {
                flags |= KEYEVENTF_EXTENDEDKEY.0;
            }
            let _ = send_inputs(&[key_input(vk, scan, flags)]);
        }
    }
}

impl Drop for KeyReleaseGuard {
    fn drop(&mut self) {
        self.release_all();
    }
}

/// 确保目标窗口在前台；切不过去则返回错误，避免误点其他应用。
pub(super) fn ensure_foreground(target: &Target) -> Result<(), String> {
    window::activate_window(target)?;
    Ok(())
}

pub(super) fn move_mouse(screen: POINT) -> Result<(), String> {
    let (nx, ny) = to_normalized_virtual(screen);
    send_inputs(&[mouse_input(
        nx,
        ny,
        0,
        MOUSEEVENTF_MOVE.0 | MOUSEEVENTF_ABSOLUTE.0 | MOUSEEVENTF_VIRTUALDESK.0,
    )])
}

pub(super) fn click_at(screen: POINT, button: MouseButton, count: u32) -> Result<(), String> {
    let count = count.clamp(1, 3);
    move_mouse(screen)?;
    thread::sleep(Duration::from_millis(12));
    let (down, up) = button.down_up();
    let (nx, ny) = to_normalized_virtual(screen);
    let abs = MOUSEEVENTF_ABSOLUTE.0 | MOUSEEVENTF_VIRTUALDESK.0;
    let mut inputs = Vec::with_capacity(count as usize * 2);
    for _ in 0..count {
        inputs.push(mouse_input(nx, ny, 0, down | abs));
        inputs.push(mouse_input(nx, ny, 0, up | abs));
    }
    send_inputs(&inputs)
}

pub(super) fn drag_between(
    from: POINT,
    to: POINT,
    button: MouseButton,
    cancel: &CancellationToken,
) -> Result<(), String> {
    let (down, up) = button.down_up();
    let abs = MOUSEEVENTF_ABSOLUTE.0 | MOUSEEVENTF_VIRTUALDESK.0;
    let (sx, sy) = to_normalized_virtual(from);
    move_mouse(from)?;
    thread::sleep(Duration::from_millis(15));
    send_inputs(&[mouse_input(sx, sy, 0, down | abs)])?;
    let mut released = false;
    let result = (|| {
        for step in 1..=DRAG_STEPS {
            if cancel.is_cancelled() {
                return Err("cancelled".into());
            }
            let x = from.x as i64 + (to.x as i64 - from.x as i64) * step as i64 / DRAG_STEPS as i64;
            let y = from.y as i64 + (to.y as i64 - from.y as i64) * step as i64 / DRAG_STEPS as i64;
            let (nx, ny) = to_normalized_virtual(POINT {
                x: x as i32,
                y: y as i32,
            });
            send_inputs(&[mouse_input(nx, ny, 0, MOUSEEVENTF_MOVE.0 | abs)])?;
            thread::sleep(Duration::from_millis(12));
        }
        let (ex, ey) = to_normalized_virtual(to);
        send_inputs(&[mouse_input(ex, ey, 0, up | abs)])?;
        released = true;
        Ok(())
    })();
    if !released {
        let _ = send_inputs(&[mouse_input(sx, sy, 0, up | abs)]);
    }
    result
}

pub(super) fn scroll_at(screen: POINT, delta_y: i32, delta_x: i32) -> Result<(), String> {
    move_mouse(screen)?;
    let mut inputs = Vec::new();
    if delta_y != 0 {
        let notches = delta_y.clamp(-20, 20) * WHEEL_DELTA;
        inputs.push(mouse_input(0, 0, notches as u32, MOUSEEVENTF_WHEEL.0));
    }
    if delta_x != 0 {
        let notches = delta_x.clamp(-20, 20) * WHEEL_DELTA;
        inputs.push(mouse_input(0, 0, notches as u32, MOUSEEVENTF_HWHEEL.0));
    }
    send_inputs(&inputs)
}

pub(super) fn press_hotkey(keys: &[String]) -> Result<(), String> {
    if keys.is_empty() {
        return Err("hotkey requires at least one key".into());
    }
    let parsed: Vec<(u16, bool)> = keys
        .iter()
        .map(|k| parse_key(k))
        .collect::<Result<_, _>>()?;
    let mut guard = KeyReleaseGuard::new();
    for (vk, ext) in parsed {
        guard.press(vk, ext)?;
        thread::sleep(Duration::from_millis(8));
    }
    thread::sleep(Duration::from_millis(18));
    guard.release_all();
    Ok(())
}

pub(super) fn press_key(key: &str) -> Result<(), String> {
    let parts = parse_hotkey_string(key)?;
    press_hotkey(&parts)
}

fn type_unicode_text(text: &str, cancel: &CancellationToken) -> Result<(), String> {
    let mut batch: Vec<INPUT> = Vec::with_capacity(64);
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                if !batch.is_empty() {
                    send_inputs(&batch)?;
                    batch.clear();
                }
                press_key("enter")?;
            }
            '\n' => {
                if !batch.is_empty() {
                    send_inputs(&batch)?;
                    batch.clear();
                }
                press_key("enter")?;
            }
            '\t' => {
                if !batch.is_empty() {
                    send_inputs(&batch)?;
                    batch.clear();
                }
                press_key("tab")?;
            }
            other => {
                let mut units = [0u16; 2];
                for unit in other.encode_utf16(&mut units) {
                    batch.push(key_input(0, *unit, KEYEVENTF_UNICODE.0));
                    batch.push(key_input(0, *unit, KEYEVENTF_UNICODE.0 | KEYEVENTF_KEYUP.0));
                }
                if batch.len() >= 64 {
                    send_inputs(&batch)?;
                    batch.clear();
                    thread::sleep(Duration::from_millis(4));
                }
            }
        }
    }
    send_inputs(&batch)
}

fn paste_text_with_clipboard_restore(text: &str) -> Result<(), String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| format!("clipboard unavailable: {e}"))?;
    let previous = cb.get_text().ok();
    cb.set_text(text.to_string())
        .map_err(|e| format!("clipboard set failed: {e}"))?;
    thread::sleep(Duration::from_millis(20));
    let paste_res = press_hotkey(&["ctrl".into(), "v".into()]);
    // 给目标进程读取剪贴板留一点时间，再恢复原文本。
    thread::sleep(Duration::from_millis(120));
    if let Some(prev) = previous {
        let _ = cb.set_text(prev);
    }
    paste_res
}

/// 文本输入：支持中文/Unicode/换行/制表符。超长文本或显式 paste 模式走安全剪贴板粘贴并恢复原内容。
pub(super) fn type_text(
    text: &str,
    method: &str,
    cancel: &CancellationToken,
) -> Result<&'static str, String> {
    if text.is_empty() {
        return Err("text must not be empty".into());
    }
    let use_paste = match method.trim().to_ascii_lowercase().as_str() {
        "paste" => true,
        "unicode" => false,
        _ => text.chars().count() > PASTE_THRESHOLD_CHARS,
    };
    if use_paste && paste_text_with_clipboard_restore(text).is_ok() {
        return Ok("foreground-paste");
    }
    type_unicode_text(text, cancel)?;
    Ok("foreground-unicode")
}

use std::cell::Cell;

thread_local! {
    /// 标记当前线程（例如 `cua_repl` 单轮执行）已持有常驻急停监听与提示条，避免子操作反复启停闪烁。
    static FOREGROUND_GUARDS_HELD: Cell<bool> = const { Cell::new(false) };
}

pub(super) fn guards_already_held() -> bool {
    FOREGROUND_GUARDS_HELD.with(Cell::get)
}

pub(super) fn set_guards_held(held: bool) {
    FOREGROUND_GUARDS_HELD.with(|flag| flag.set(held));
}

/// 活跃前台任务期间监听自定义急停热键（默认 `Ctrl+Alt+Esc`，无全局钩子、任务结束即刻退出）。
pub(super) struct EmergencyStopGuard {
    done: Arc<AtomicBool>,
    join: Option<thread::JoinHandle<()>>,
}

impl EmergencyStopGuard {
    pub(super) fn start(cancel: CancellationToken, hotkey: Option<&str>) -> Self {
        let done = Arc::new(AtomicBool::new(false));
        #[cfg(test)]
        {
            let _ = (cancel, hotkey);
            Self { done, join: None }
        }
        #[cfg(not(test))]
        {
            let (vks, _label) = parse_emergency_hotkey(hotkey);
            let done_ref = done.clone();
            let join = thread::Builder::new()
                .name("pragent-cua-estop".into())
                .spawn(move || {
                    while !done_ref.load(Ordering::Relaxed) && !cancel.is_cancelled() {
                        // SAFETY: read-only async key state poll; active only during foreground CUA.
                        let all_down = vks
                            .iter()
                            .all(|&vk| unsafe { GetAsyncKeyState(vk as i32) } < 0);
                        if all_down {
                            cancel.cancel();
                            break;
                        }
                        thread::sleep(Duration::from_millis(25));
                    }
                })
                .ok();
            Self { done, join }
        }
    }
}

impl Drop for EmergencyStopGuard {
    fn drop(&mut self) {
        self.done.store(true, Ordering::Release);
        if let Some(handle) = self.join.take() {
            let _ = handle.join();
        }
    }
}

/// 纯 Win32 不抢焦点（`WS_EX_NOACTIVATE`）顶部迷你指示条，退出 `Drop` 时强制销毁，绝不残留。
pub(super) struct IndicatorGuard {
    #[cfg(not(test))]
    done: Arc<AtomicBool>,
    #[cfg(not(test))]
    join: Option<thread::JoinHandle<()>>,
}

impl IndicatorGuard {
    pub(super) fn show(label: &str, hotkey: Option<&str>) -> Self {
        #[cfg(test)]
        {
            let _ = (label, hotkey);
            Self {}
        }
        #[cfg(not(test))]
        {
            use std::sync::{Mutex, OnceLock};
            use windows::core::w;
            use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
            use windows::Win32::Graphics::Gdi::{
                BeginPaint, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint, FillRect,
                SetBkMode, SetTextColor, DT_CENTER, DT_SINGLELINE, DT_VCENTER, PAINTSTRUCT,
                TRANSPARENT,
            };
            use windows::Win32::System::LibraryLoader::GetModuleHandleW;
            use windows::Win32::UI::WindowsAndMessaging::{
                CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetSystemMetrics,
                PeekMessageW, RegisterClassW, ShowWindow, TranslateMessage, MSG, PM_REMOVE,
                SM_CXSCREEN, SW_SHOWNOACTIVATE, WM_PAINT, WNDCLASSW, WS_EX_LAYERED,
                WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
            };
            use windows::Win32::UI::WindowsAndMessaging::{SetLayeredWindowAttributes, LWA_ALPHA};

            fn indicator_text() -> &'static Mutex<String> {
                static TEXT: OnceLock<Mutex<String>> = OnceLock::new();
                TEXT.get_or_init(|| {
                    Mutex::new("PRAgent 正在操作桌面 · 按 Ctrl+Alt+Esc 急停".to_string())
                })
            }

            unsafe extern "system" fn wnd_proc(
                hwnd: HWND,
                msg: u32,
                wparam: WPARAM,
                lparam: LPARAM,
            ) -> LRESULT {
                if msg == WM_PAINT {
                    let mut ps = PAINTSTRUCT::default();
                    let hdc = BeginPaint(hwnd, &mut ps);
                    let brush = CreateSolidBrush(COLORREF(0x002B2018));
                    let _ = FillRect(hdc, &ps.rcPaint, brush);
                    let _ = DeleteObject(brush.into());
                    SetBkMode(hdc, TRANSPARENT);
                    SetTextColor(hdc, COLORREF(0x00F8F4F0));
                    let banner = indicator_text()
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .clone();
                    let mut text: Vec<u16> = banner.encode_utf16().collect();
                    let mut rc = ps.rcPaint;
                    let _ = DrawTextW(
                        hdc,
                        &mut text,
                        &mut rc,
                        DT_CENTER | DT_VCENTER | DT_SINGLELINE,
                    );
                    let _ = EndPaint(hwnd, &ps);
                    return LRESULT(0);
                }
                DefWindowProcW(hwnd, msg, wparam, lparam)
            }

            let (_vks, hotkey_label) = parse_emergency_hotkey(hotkey);
            *indicator_text().lock().unwrap_or_else(|p| p.into_inner()) =
                format!("PRAgent 正在操作桌面 · 按 {hotkey_label} 急停");
            let done = Arc::new(AtomicBool::new(false));
            let done_ref = done.clone();
            let _ = label;
            let join = thread::Builder::new()
                .name("pragent-cua-indicator".into())
                .spawn(move || unsafe {
                    let class_name = w!("PRAgentCuaIndicator");
                    let hmod = GetModuleHandleW(None).unwrap_or_default();
                    let wc = WNDCLASSW {
                        lpfnWndProc: Some(wnd_proc),
                        hInstance: HINSTANCE(hmod.0),
                        lpszClassName: class_name,
                        ..Default::default()
                    };
                    let _ = RegisterClassW(&wc);
                    let width = 340;
                    let height = 30;
                    let x = (GetSystemMetrics(SM_CXSCREEN) - width) / 2;
                    let Ok(hwnd) = CreateWindowExW(
                        WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED,
                        class_name,
                        w!("PRAgent Computer Use"),
                        WS_POPUP,
                        x.max(0),
                        10,
                        width,
                        height,
                        None,
                        None,
                        Some(HINSTANCE(hmod.0)),
                        None,
                    ) else {
                        return;
                    };
                    let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 232, LWA_ALPHA);
                    let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                    let mut msg = MSG::default();
                    while !done_ref.load(Ordering::Relaxed) {
                        while PeekMessageW(&mut msg, Some(hwnd), 0, 0, PM_REMOVE).as_bool() {
                            let _ = TranslateMessage(&msg);
                            DispatchMessageW(&msg);
                        }
                        thread::sleep(Duration::from_millis(30));
                    }
                    let _ = DestroyWindow(hwnd);
                })
                .ok();
            Self { done, join }
        }
    }
}

impl Drop for IndicatorGuard {
    fn drop(&mut self) {
        #[cfg(not(test))]
        {
            self.done.store(true, Ordering::Release);
            if let Some(handle) = self.join.take() {
                let _ = handle.join();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_common_keys_and_hotkeys() {
        assert_eq!(parse_key("enter").unwrap().0, VK_RETURN.0);
        assert_eq!(parse_key("ESC").unwrap().0, VK_ESCAPE.0);
        assert_eq!(parse_key("ctrl").unwrap().0, VK_CONTROL.0);
        assert_eq!(parse_key("cmd").unwrap().0, VK_LWIN.0);
        assert_eq!(parse_key("f12").unwrap().0, VK_F12.0);
        assert_eq!(parse_key("a").unwrap().0, b'A' as u16);
        assert_eq!(
            parse_hotkey_string("ctrl + shift + esc").unwrap(),
            vec!["ctrl", "shift", "esc"]
        );
        assert!(parse_key("nonexistent_key").is_err());
    }

    #[test]
    fn mouse_button_validation() {
        assert_eq!(MouseButton::parse(None).unwrap(), MouseButton::Left);
        assert_eq!(
            MouseButton::parse(Some("right")).unwrap(),
            MouseButton::Right
        );
        assert_eq!(
            MouseButton::parse(Some("MIDDLE")).unwrap(),
            MouseButton::Middle
        );
        assert!(MouseButton::parse(Some("extra")).is_err());
    }

    #[test]
    fn virtual_screen_bounds_are_positive() {
        let [_, _, w, h] = virtual_screen_bounds();
        assert!(w > 0 && h > 0);
    }

    #[test]
    fn emergency_hotkey_parses_custom_combos_and_rejects_single_key() {
        let (vks, label) = parse_emergency_hotkey(Some("ctrl + shift + f12"));
        assert_eq!(vks, vec![VK_CONTROL.0, VK_SHIFT.0, VK_F12.0]);
        assert_eq!(label, "Ctrl+Shift+F12");

        let (vks, label) = parse_emergency_hotkey(Some("alt+f9"));
        assert_eq!(vks, vec![VK_MENU.0, VK_F9.0]);
        assert_eq!(label, "Alt+F9");

        // 单键、重复键、空值与非法键名均安全回退默认热键。
        for bad in [
            None,
            Some(""),
            Some("esc"),
            Some("ctrl+ctrl"),
            Some("ctrl+bogus"),
        ] {
            let (vks, label) = parse_emergency_hotkey(bad);
            assert_eq!(vks, vec![VK_CONTROL.0, VK_MENU.0, VK_ESCAPE.0], "{bad:?}");
            assert_eq!(label, "Ctrl+Alt+Esc", "{bad:?}");
        }
    }
}
