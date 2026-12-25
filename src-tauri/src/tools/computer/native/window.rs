// Adapted from Freefall `clients/windows/src/win/probe.rs` and `winlist.rs`
// (https://github.com/walidboulanouar/freefall, commit 8fc22dd0255aebf05d1aa777dd2920ebdcdd472a,
// MIT License; see `src-tauri/third-party/freefall-LICENSE` and Freefall-NOTICE.md).
// Changes: selected code only, no executable-name matching, strict one-window tree helpers.

//! Window discovery and identity. A window is pinned by HWND, its owning app's
//! PID plus process creation time, class and UIA root, so a closed/reused handle
//! cannot silently point at another process.

use std::ffi::c_void;

use super::Target;
use windows::core::{BOOL, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, FILETIME, HANDLE, HWND, LPARAM, POINT, RECT, WAIT_TIMEOUT,
};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
};
use windows::Win32::UI::HiDpi::{
    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, BringWindowToTop, ChildWindowFromPointEx, EnumChildWindows,
    EnumWindows, GetClassNameW, GetClientRect, GetForegroundWindow, GetGUIThreadInfo,
    GetWindowLongPtrW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsChild, IsIconic,
    IsWindow, IsWindowVisible, PostMessageW, SetForegroundWindow, SetWindowPos, ShowWindow,
    ASFW_ANY, CWP_SKIPDISABLED, CWP_SKIPINVISIBLE, CWP_SKIPTRANSPARENT, GUITHREADINFO, GWL_EXSTYLE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_MAXIMIZE, SW_MINIMIZE, SW_RESTORE, SW_SHOW, WM_CLOSE,
    WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
};

pub(super) struct WindowState {
    /// `[left, top, width, height]` physical screen pixels (DWM extended frame bounds).
    pub(super) bounds: [i32; 4],
}

/// Set per-monitor-v2 DPI awareness for the calling worker thread only and
/// restore the previous thread context on drop. Never changes the process.
pub(super) fn with_thread_dpi<T>(f: impl FnOnce() -> T) -> T {
    struct Guard(Option<DPI_AWARENESS_CONTEXT>);
    impl Drop for Guard {
        fn drop(&mut self) {
            if let Some(previous) = self.0 {
                // SAFETY: restores the context returned when this thread set awareness.
                unsafe {
                    let _ = SetThreadDpiAwarenessContext(previous);
                }
            }
        }
    }
    // SAFETY: thread-scoped setting; a null return means the call failed and leaves the thread unchanged.
    let previous =
        unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let _guard = Guard((!previous.is_invalid()).then_some(previous));
    f()
}

struct Process(HANDLE);

impl Drop for Process {
    fn drop(&mut self) {
        // SAFETY: the handle came from OpenProcess and is closed once.
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn open_process(pid: u32) -> Option<Process> {
    if pid == 0 {
        return None;
    }
    // SAFETY: query access plus SYNCHRONIZE to tell a live process from an exited one.
    unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            false,
            pid,
        )
    }
    .ok()
    .map(Process)
}

/// Creation time of a running process, None when gone, exited or inaccessible.
pub(super) fn start_time(pid: u32) -> Option<u64> {
    let p = open_process(pid)?;
    // SAFETY: zero-timeout wait on a handle we own; signalled means exited.
    if unsafe { WaitForSingleObject(p.0, 0) } != WAIT_TIMEOUT {
        return None;
    }
    let (mut created, mut exited, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    // SAFETY: four valid out pointers for the duration of the call.
    unsafe { GetProcessTimes(p.0, &mut created, &mut exited, &mut kernel, &mut user) }.ok()?;
    let ticks = ((created.dwHighDateTime as u64) << 32) | created.dwLowDateTime as u64;
    (ticks != 0).then_some(ticks)
}

fn image_path(pid: u32) -> Option<String> {
    let p = open_process(pid)?;
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    // SAFETY: buf holds len u16s; len is updated to the written length.
    unsafe {
        QueryFullProcessImageNameW(p.0, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len)
    }
    .ok()?;
    Some(String::from_utf16_lossy(&buf[..len as usize]))
}

pub(super) fn hwnd(raw: isize) -> HWND {
    HWND(raw as *mut c_void)
}

pub(super) fn pid_of(h: HWND) -> u32 {
    let mut pid = 0u32;
    // SAFETY: valid out pointer; an invalid hwnd yields pid 0.
    unsafe { GetWindowThreadProcessId(h, Some(&mut pid)) };
    pid
}

const FRAME_HOST_CLASS: &str = "ApplicationFrameWindow";
const CORE_WINDOW_CLASS: &str = "Windows.UI.Core.CoreWindow";
const FRAME_HOST_IMAGE: &str = "ApplicationFrameHost.exe";
const TERMINAL_IMAGE: &str = "WindowsTerminal.exe";
const SHELL_CLASSES: [&str; 5] = [
    "Progman",
    "WorkerW",
    "Shell_TrayWnd",
    "Shell_SecondaryTrayWnd",
    "#32769",
];

#[derive(Debug, Clone, Default)]
pub(super) struct RawWindow {
    pub(super) hwnd: isize,
    pub(super) pid: u32,
    pub(super) visible: bool,
    pub(super) cloaked: bool,
    pub(super) iconic: bool,
    pub(super) tool: bool,
    pub(super) bounds: [i32; 4],
    pub(super) class: String,
    pub(super) title: String,
    hosted: Vec<(String, u32, isize)>,
    frame_host: bool,
}

pub(super) fn class_name(h: HWND) -> String {
    let mut buf = [0u16; 256];
    // SAFETY: buf is a valid out buffer; a stale handle yields 0 characters.
    let n = unsafe { GetClassNameW(h, &mut buf) };
    String::from_utf16_lossy(&buf[..n.max(0) as usize])
}

fn title_of(h: HWND) -> String {
    let mut buf = [0u16; 512];
    // SAFETY: buf is a valid out buffer; a stale handle yields 0 characters.
    let n = unsafe { GetWindowTextW(h, &mut buf) };
    String::from_utf16_lossy(&buf[..n.max(0) as usize])
}

unsafe extern "system" fn collect(h: HWND, lparam: LPARAM) -> BOOL {
    // SAFETY: lparam is the &mut Vec<HWND> passed by the callers below.
    let out = unsafe { &mut *(lparam.0 as *mut Vec<HWND>) };
    out.push(h);
    BOOL(1)
}

/// 截图时只记录所选窗的可见原生子控件身份与位置，不读取文本或保留可操作对象。
#[derive(Debug, PartialEq)]
pub(super) struct Control {
    handle: isize,
    class: String,
    bounds: RECT,
    disabled: bool,
}

impl Control {
    pub(super) fn contains(&self, point: POINT) -> bool {
        let rect = self.bounds;
        (rect.left..rect.right).contains(&point.x) && (rect.top..rect.bottom).contains(&point.y)
    }
}

pub(super) fn control_layout(target: &Target) -> Vec<Control> {
    use windows::Win32::UI::WindowsAndMessaging::{GWL_STYLE, WS_DISABLED};
    child_handles(hwnd(target.hwnd))
        .into_iter()
        .filter_map(|h| {
            let mut bounds = RECT::default();
            // SAFETY: 只读当前子窗口属性，失效或不可见的子控件不参与命中。
            unsafe {
                if !IsWindowVisible(h).as_bool() || GetWindowRect(h, &mut bounds).is_err() {
                    return None;
                }
                Some(Control {
                    handle: h.0 as isize,
                    class: class_name(h),
                    bounds,
                    disabled: GetWindowLongPtrW(h, GWL_STYLE) as u32 & WS_DISABLED.0 != 0,
                })
            }
        })
        .collect()
}

fn child_handles(h: HWND) -> Vec<HWND> {
    let mut children: Vec<HWND> = Vec::new();
    // SAFETY: callback only pushes into `children`, which outlives the call.
    let _ = unsafe {
        EnumChildWindows(
            Some(h),
            Some(collect),
            LPARAM(&mut children as *mut Vec<HWND> as isize),
        )
    };
    children
}

fn hosted(h: HWND, class: &str) -> Vec<(String, u32, isize)> {
    if class != FRAME_HOST_CLASS {
        return Vec::new();
    }
    child_handles(h)
        .into_iter()
        .map(|c| (class_name(c), pid_of(c), c.0 as isize))
        .collect()
}

// 只识别由宿主拥有的 WebView2 容器和它直接承载的浏览器窗口。
fn webview_identity(host: HWND, pid: u32) -> Option<(isize, u32, u64)> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::UI::WindowsAndMessaging::FindWindowExW;
    let child = |parent: HWND, class: PCWSTR| unsafe {
        FindWindowExW(Some(parent), None, class, PCWSTR::null()).ok()
    };
    let wrapper = child(host, w!("WRY_WEBVIEW")).unwrap_or(host);
    let container = child(wrapper, w!("Chrome_WidgetWin_0"))?;
    let content = child(container, w!("Chrome_WidgetWin_1"))?;
    let browser_pid = pid_of(content);
    if pid_of(wrapper) != pid
        || pid_of(container) != pid
        || browser_pid == pid
        || !unsafe { IsWindowVisible(content) }.as_bool()
        || !image_path(browser_pid)?
            .to_ascii_lowercase()
            .ends_with("\\msedgewebview2.exe")
    {
        return None;
    }
    Some((content.0 as isize, browser_pid, start_time(browser_pid)?))
}

fn frame_host(pid: u32, class: &str) -> bool {
    class == FRAME_HOST_CLASS
        && image_path(pid).is_some_and(|p| {
            p.rsplit(['\\', '/'])
                .next()
                .is_some_and(|f| f.eq_ignore_ascii_case(FRAME_HOST_IMAGE))
        })
}

/// The app process a top-level window belongs to, and its UIA root. Store
/// frames are attributed to the hosted CoreWindow's process and window.
fn owner_of(w: &RawWindow) -> (u32, isize) {
    if w.class == FRAME_HOST_CLASS && w.frame_host {
        if let Some((_, pid, hwnd)) = w
            .hosted
            .iter()
            .find(|(class, pid, _)| class == CORE_WINDOW_CLASS && *pid != w.pid)
        {
            return (*pid, *hwnd);
        }
    }
    (w.pid, w.hwnd)
}

fn raw_window(h: HWND) -> RawWindow {
    // SAFETY: read-only queries on a window handle; a stale handle fails harmlessly.
    unsafe {
        let mut cloaked = 0u32;
        let cloaked =
            DwmGetWindowAttribute(h, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut c_void, 4)
                .is_ok()
                && cloaked != 0;
        let mut r = RECT::default();
        if DwmGetWindowAttribute(
            h,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut r as *mut RECT as *mut c_void,
            size_of::<RECT>() as u32,
        )
        .is_err()
        {
            let _ = GetWindowRect(h, &mut r);
        }
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE) as u32;
        let class = class_name(h);
        let pid = pid_of(h);
        RawWindow {
            hwnd: h.0 as isize,
            pid,
            hosted: hosted(h, &class),
            frame_host: frame_host(pid, &class),
            class,
            title: title_of(h),
            visible: IsWindowVisible(h).as_bool(),
            cloaked,
            iconic: IsIconic(h).as_bool(),
            tool: ex & WS_EX_TOOLWINDOW.0 != 0 && ex & WS_EX_APPWINDOW.0 == 0,
            bounds: [r.left, r.top, r.right, r.bottom],
        }
    }
}

fn raw_windows() -> Vec<RawWindow> {
    let mut hwnds: Vec<HWND> = Vec::new();
    // SAFETY: callback only pushes into `hwnds`, which outlives the call.
    if unsafe { EnumWindows(Some(collect), LPARAM(&mut hwnds as *mut Vec<HWND> as isize)) }.is_err()
    {
        return Vec::new();
    }
    hwnds.into_iter().map(raw_window).collect()
}

/// Visible, non-minimized, non-shell application windows, topmost first.
/// Windows Terminal and orphaned Store frames are excluded as in Freefall:
/// those windows can host or draw other programs' content.
pub(super) fn enumerate() -> Result<Vec<Target>, String> {
    targets(raw_windows(), false)
}

/// 包含最小化状态的应用窗口枚举（供 `cua_repl` 与启动/激活应用流程使用）。
pub(super) fn enumerate_all(include_minimized: bool) -> Result<Vec<Target>, String> {
    targets(raw_windows(), include_minimized)
}

#[cfg(test)]
pub(super) fn fixture_target(handle: isize) -> Result<Vec<Target>, String> {
    // 先验证句柄归属再读取标题；测试不能枚举用户桌面。
    let handle = hwnd(handle);
    if pid_of(handle) != std::process::id() {
        return Err("fixture window does not belong to this process".into());
    }
    targets(vec![raw_window(handle)], false)
}

fn targets(raws: Vec<RawWindow>, include_minimized: bool) -> Result<Vec<Target>, String> {
    if raws.is_empty() {
        return Err("desktop: could not enumerate windows".into());
    }
    // SAFETY: plain read-only query.
    let fg = unsafe { GetForegroundWindow() }.0 as isize;
    let mut out = Vec::new();
    for w in raws {
        let width = w.bounds[2] - w.bounds[0];
        let height = w.bounds[3] - w.bounds[1];
        if !w.visible || w.cloaked {
            continue;
        }
        if !include_minimized && (w.iconic || width < 32 || height < 32) {
            continue;
        }
        if SHELL_CLASSES.contains(&w.class.as_str()) || (w.tool && w.title.trim().is_empty()) {
            continue;
        }
        let (pid, root) = owner_of(&w);
        let Some(start) = start_time(pid) else {
            continue;
        };
        let Some(path) = image_path(pid) else {
            continue;
        };
        let process = path.rsplit(['\\', '/']).next().unwrap_or(&path).to_string();
        if process.eq_ignore_ascii_case(FRAME_HOST_IMAGE)
            || (!include_minimized && process.eq_ignore_ascii_case(TERMINAL_IMAGE))
        {
            continue;
        }
        out.push(Target {
            hwnd: w.hwnd,
            root_hwnd: root,
            webview: webview_identity(hwnd(w.hwnd), pid),
            pid,
            start_time: start,
            class: w.class,
            title: w.title,
            process,
            bounds: [w.bounds[0], w.bounds[1], width.max(0), height.max(0)],
            minimized: w.iconic,
            foreground: w.hwnd == fg,
        });
    }
    Ok(out)
}

/// 校验窗口身份（允许最小化状态，供激活/还原调用）。
pub(super) fn validate_identity(target: &Target) -> Result<RawWindow, String> {
    let h = hwnd(target.hwnd);
    // SAFETY: plain query on a handle; an invalid HWND answers false.
    if !unsafe { IsWindow(Some(h)) }.as_bool() {
        return Err("window has closed; call computer_windows again".into());
    }
    let w = raw_window(h);
    if w.class != target.class {
        return Err("window identity changed; call computer_windows again".into());
    }
    let (pid, root) = owner_of(&w);
    if pid != target.pid || root != target.root_hwnd || start_time(pid) != Some(target.start_time) {
        return Err("window's process changed or exited; call computer_windows again".into());
    }
    if webview_identity(h, pid) != target.webview {
        return Err("WebView2 content changed; call computer_windows again".into());
    }
    Ok(w)
}

fn is_foreground_for_target(target: &Target, h: HWND) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{GetWindow, GW_OWNER};
    // SAFETY: plain foreground and owner queries.
    unsafe {
        let fg = GetForegroundWindow();
        fg == h || owned_by(target, fg) || GetWindow(fg, GW_OWNER).is_ok_and(|owner| owner == h)
    }
}

fn wait_for_foreground(target: &Target, h: HWND, timeout_ms: u64) -> bool {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    loop {
        if is_foreground_for_target(target, h) {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
}

fn try_set_foreground(h: HWND) {
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    unsafe {
        let _ = AllowSetForegroundWindow(ASFW_ANY);
        let fg = GetForegroundWindow();
        let cur_tid = GetCurrentThreadId();
        let fg_tid = GetWindowThreadProcessId(fg, None);
        let target_tid = GetWindowThreadProcessId(h, None);
        let attached_fg =
            fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(cur_tid, fg_tid, true).as_bool();
        let attached_target = target_tid != 0
            && target_tid != cur_tid
            && target_tid != fg_tid
            && AttachThreadInput(cur_tid, target_tid, true).as_bool();
        let _ = BringWindowToTop(h);
        let _ = SetForegroundWindow(h);
        if attached_target {
            let _ = AttachThreadInput(cur_tid, target_tid, false);
        }
        if attached_fg {
            let _ = AttachThreadInput(cur_tid, fg_tid, false);
        }
    }
}

/// 恢复最小化窗口并可靠置前：已在前台时跳过等待，未成功置前时显式报错以防误输入其他窗口。
pub(super) fn activate_window(target: &Target) -> Result<WindowState, String> {
    let w = validate_identity(target)?;
    let h = hwnd(target.hwnd);
    unsafe {
        if w.iconic {
            let _ = ShowWindow(h, SW_RESTORE);
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(250);
            while IsIconic(h).as_bool() && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
        } else if !w.visible {
            let _ = ShowWindow(h, SW_SHOW);
        }
    }
    if !is_foreground_for_target(target, h) {
        try_set_foreground(h);
        if !wait_for_foreground(target, h, 180) {
            unsafe {
                let _ = ShowWindow(h, SW_SHOW);
            }
            try_set_foreground(h);
            if !wait_for_foreground(target, h, 180) {
                return Err("Failed to bring target window to foreground (blocked by Windows foreground lock or elevated window); refusing to send foreground input to another window.".into());
            }
        }
    }
    validate_target(target)
}

/// 执行窗口级管理动作：activate / restore / minimize / maximize / close / move / resize。
pub(super) fn window_action(
    target: &Target,
    action: &str,
    rect: Option<[i32; 4]>,
) -> Result<Option<WindowState>, String> {
    let _ = validate_identity(target)?;
    let h = hwnd(target.hwnd);
    match action.trim().to_ascii_lowercase().as_str() {
        "activate" | "focus" => activate_window(target).map(Some),
        "restore" => {
            unsafe {
                let _ = ShowWindow(h, SW_RESTORE);
            }
            std::thread::sleep(std::time::Duration::from_millis(60));
            validate_target(target).map(Some)
        }
        "minimize" => {
            unsafe {
                let _ = ShowWindow(h, SW_MINIMIZE);
            }
            Ok(None)
        }
        "maximize" => {
            unsafe {
                let _ = ShowWindow(h, SW_MAXIMIZE);
            }
            std::thread::sleep(std::time::Duration::from_millis(60));
            validate_target(target).map(Some)
        }
        "close" => {
            unsafe {
                let _ = PostMessageW(
                    Some(h),
                    WM_CLOSE,
                    windows::Win32::Foundation::WPARAM(0),
                    windows::Win32::Foundation::LPARAM(0),
                );
            }
            Ok(None)
        }
        "move" => {
            let [x, y, _, _] = rect.ok_or("move requires x and y")?;
            unsafe {
                SetWindowPos(h, None, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER)
                    .map_err(|e| format!("move failed: {e}"))?;
            }
            validate_target(target).map(Some)
        }
        "resize" => {
            let [_, _, width, height] = rect.ok_or("resize requires width and height")?;
            unsafe {
                SetWindowPos(
                    h,
                    None,
                    0,
                    0,
                    width.max(64),
                    height.max(64),
                    SWP_NOMOVE | SWP_NOZORDER,
                )
                .map_err(|e| format!("resize failed: {e}"))?;
            }
            validate_target(target).map(Some)
        }
        other => Err(format!("unsupported window action '{other}'")),
    }
}

/// Re-check that a token's window is still the same visible app instance.
pub(super) fn validate_target(target: &Target) -> Result<WindowState, String> {
    let w = validate_identity(target)?;
    if !w.visible || w.cloaked {
        return Err("target window is hidden; call computer_windows again".into());
    }
    if w.iconic {
        return Err("target window is minimized; restore it first".into());
    }
    let width = w.bounds[2] - w.bounds[0];
    let height = w.bounds[3] - w.bounds[1];
    if width <= 0 || height <= 0 {
        return Err("target window has no visible area".into());
    }
    Ok(WindowState {
        bounds: [w.bounds[0], w.bounds[1], width, height],
    })
}

/// Same window tree (the selected top-level or a descendant) and same app process.
pub(super) fn owned_by(target: &Target, h: HWND) -> bool {
    if h.0.is_null() {
        return false;
    }
    // SAFETY: plain queries; invalid handles return false/0.
    if !unsafe { IsWindow(Some(h)) }.as_bool() || pid_of(h) != target.pid {
        return false;
    }
    is_descendant_or_self(target.hwnd, h)
}

// UWP 的透明输入层由 ApplicationFrameHost 持有，只用于核对命中点。
// 实际 UIA 操作仍须命中已绑定的 CoreWindow 进程。
pub(super) fn point_owned_by(target: &Target, h: HWND) -> bool {
    owned_by(target, h)
        || (target.hwnd != target.root_hwnd
            && target.class == FRAME_HOST_CLASS
            && is_descendant_or_self(target.hwnd, h)
            && pid_of(h) == pid_of(hwnd(target.hwnd))
            && class_name(h) == "ApplicationFrameInputSinkWindow")
}

pub(super) fn is_descendant_or_self(root: isize, h: HWND) -> bool {
    if h.0.is_null() {
        return false;
    }
    let root = hwnd(root);
    h == root || unsafe { IsChild(root, h) }.as_bool()
}

/// The target-local control under a screen point, restricted to the selected
/// window tree and process. Does not require the target to be the topmost
/// desktop window, so background clicks work even when another app covers it.
pub(super) fn hit_test_child(target: &Target, screen: POINT) -> Result<HWND, String> {
    let root = hwnd(target.hwnd);
    let mut current = root;
    for _ in 0..32 {
        let mut pt = screen;
        // SAFETY: valid window handle and point out-parameter.
        if !unsafe { ScreenToClient(current, &mut pt) }.as_bool() {
            return Err("point is outside the target window".into());
        }
        // SAFETY: current is a window in the target tree; flags skip hidden/disabled/transparent children.
        let child = unsafe {
            ChildWindowFromPointEx(
                current,
                pt,
                CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT,
            )
        };
        if child.0.is_null() {
            return Err("point is outside the target window's client content (title bar and non-client areas are not supported)".into());
        }
        // Chromium 的绘图层可能属于 GPU 进程，消息由浏览器窗口接收。
        if class_name(child) == "Chrome_RenderWidgetHostHWND"
            && class_name(current) == "Chrome_WidgetWin_1"
        {
            break;
        }
        if child == current {
            let mut client = RECT::default();
            // SAFETY: valid out pointer; failure yields an empty rect.
            let _ = unsafe { GetClientRect(current, &mut client) };
            if pt.x < client.left
                || pt.y < client.top
                || pt.x >= client.right
                || pt.y >= client.bottom
            {
                return Err("point is outside the target window's client content (title bar and non-client areas are not supported)".into());
            }
            break;
        }
        if !is_descendant_or_self(target.hwnd, child) {
            return Err("point resolves outside the selected window".into());
        }
        current = child;
    }
    if !owned_by(target, current) {
        return Err("point belongs to a window outside the selected process".into());
    }
    Ok(current)
}

/// Convert a screen point to a window's client coordinates, checked.
pub(super) fn to_client(h: HWND, screen: POINT) -> Result<POINT, String> {
    let mut pt = screen;
    // SAFETY: valid window handle and point in/out parameter.
    if unsafe { ScreenToClient(h, &mut pt) }.as_bool() {
        Ok(pt)
    } else {
        Err("could not map point into the target control".into())
    }
}

/// 仅未指定控件时查找窗口内当前焦点。已点击控件失效不能静默换到别处。
pub(super) fn focus_window(target: &Target, hint: Option<isize>) -> Result<HWND, String> {
    if let Some(raw) = hint {
        let h = hwnd(raw);
        // SAFETY: plain query.
        if owned_by(target, h) && unsafe { IsWindowVisible(h) }.as_bool() {
            return Ok(h);
        }
        return Err(
            "Selected control is no longer available; select the input target again".into(),
        );
    }
    let root = hwnd(target.root_hwnd);
    if !owned_by(target, root) {
        return Err("target window is no longer available".into());
    }
    // SAFETY: plain queries on the target's own thread.
    let thread = unsafe { GetWindowThreadProcessId(root, None) };
    if thread != 0 {
        let mut gui = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        // SAFETY: valid out struct.
        let candidates = if unsafe { GetGUIThreadInfo(thread, &mut gui) }.is_ok() {
            [gui.hwndFocus, gui.hwndCaret, gui.hwndActive].map(|h| h.0 as isize)
        } else {
            [0; 3]
        };
        for raw in candidates {
            if raw == 0 {
                continue;
            }
            let h = hwnd(raw);
            if owned_by(target, h) {
                return Ok(h);
            }
        }
    }
    if owned_by(target, root) {
        return Ok(root);
    }
    Err("could not find an input target inside the selected window".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_process_has_stable_start_time_and_exited_process_is_gone() {
        let me = std::process::id();
        let t = start_time(me).expect("own process start time");
        assert_eq!(start_time(me), Some(t));
        let mut child = std::process::Command::new("cmd")
            .args(["/C", "exit 0"])
            .spawn()
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        // The child handle is still held by `child`, so the PID cannot be reused yet.
        assert_eq!(start_time(pid), None);
        assert_eq!(start_time(0), None);
    }

    #[test]
    fn a_stale_target_is_rejected() {
        let target = Target {
            hwnd: 0,
            root_hwnd: 0,
            webview: None,
            pid: 0,
            start_time: 0,
            class: String::new(),
            title: String::new(),
            process: String::new(),
            bounds: [0, 0, 1, 1],
            minimized: false,
            foreground: false,
        };
        assert!(validate_target(&target).is_err());
        assert!(!owned_by(&target, hwnd(0)));
    }
}
