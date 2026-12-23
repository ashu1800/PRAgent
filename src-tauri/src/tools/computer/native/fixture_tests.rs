use std::ffi::c_void;
use std::sync::atomic::{AtomicIsize, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex, MutexGuard, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{ClientToScreen, COLOR_WINDOW, HBRUSH};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, LoadLibraryW};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetClientRect, GetMessageW, GetWindowRect,
    PostMessageW, PostQuitMessage, RegisterClassExW, SendMessageW, SetWindowPos, SetWindowTextW,
    TranslateMessage, BS_PUSHBUTTON, ES_AUTOHSCROLL, ES_PASSWORD, HWND_TOPMOST, LBS_NOTIFY,
    LB_ADDSTRING, LB_GETTOPINDEX, MSG, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, WINDOW_EX_STYLE,
    WINDOW_STYLE, WM_CLOSE, WM_COMMAND, WM_DESTROY, WM_GETTEXT, WM_GETTEXTLENGTH, WM_LBUTTONDOWN,
    WM_LBUTTONUP, WM_MOUSEMOVE, WNDCLASSEXW, WS_BORDER, WS_CHILD, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    WS_VSCROLL,
};

use super::{observation_id, window, window_label};
use crate::llm::ToolResultContentPart;
use crate::tools::{AgentTool, ToolContext, ToolExecutionOutput};

pub(super) const FIXTURE_TITLE: &str = "PRAgent Native Fixture";
const BUTTON_ID: usize = 102;
static CLICKS: AtomicUsize = AtomicUsize::new(0);
/// 仅延迟态基线使用；0 保持原同步回调语义。
static BUTTON_DELAY_MS: AtomicU64 = AtomicU64::new(0);
static STATUS_HWND: AtomicIsize = AtomicIsize::new(0);
// 同一进程内的测试窗口共用标题与进程；串行持有，避免选窗命中另一个测试的 fixture。
static FIXTURE_LOCK: Mutex<()> = Mutex::new(());
static FIXTURE_CLASS: OnceLock<u16> = OnceLock::new();
static DRAG_CLASS: OnceLock<u16> = OnceLock::new();
const MK_LBUTTON_MASK: usize = 0x0001;

/// 自定义拖放子控件的真实消息记录：只统计带 MK_LBUTTON 的按下/移动/抬起。
#[derive(Clone, Debug, Default)]
struct DragLog {
    down: usize,
    moves: usize,
    up: usize,
    bad_moves: usize,
    held: bool,
    down_at: Option<(i32, i32)>,
    last_move: Option<(i32, i32)>,
    up_at: Option<(i32, i32)>,
}

static DRAG_LOG: Mutex<DragLog> = Mutex::new(DragLog {
    down: 0,
    moves: 0,
    up: 0,
    bad_moves: 0,
    held: false,
    down_at: None,
    last_move: None,
    up_at: None,
});
/// 中断测试用：目标收到 WM_LBUTTONDOWN 时触发取消令牌。
static DRAG_CANCEL: Mutex<Option<CancellationToken>> = Mutex::new(None);

fn drag_log() -> MutexGuard<'static, DragLog> {
    DRAG_LOG.lock().unwrap_or_else(|e| e.into_inner())
}

fn reset_drag_log() {
    *drag_log() = DragLog::default();
}

fn drag_snapshot() -> DragLog {
    drag_log().clone()
}

fn lparam_point(lparam: LPARAM) -> (i32, i32) {
    let raw = lparam.0 as u32;
    (
        (raw & 0xFFFF) as i16 as i32,
        ((raw >> 16) & 0xFFFF) as i16 as i32,
    )
}

unsafe extern "system" fn drag_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_LBUTTONDOWN => {
            let mut log = drag_log();
            log.down += 1;
            log.held = true;
            log.down_at = Some(lparam_point(lparam));
            drop(log);
            let cancel = DRAG_CANCEL
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            if let Some(token) = cancel {
                token.cancel();
            }
            LRESULT(0)
        }
        WM_MOUSEMOVE => {
            let mut log = drag_log();
            if log.held && wparam.0 & MK_LBUTTON_MASK != 0 {
                log.moves += 1;
                log.last_move = Some(lparam_point(lparam));
            } else {
                log.bad_moves += 1;
            }
            LRESULT(0)
        }
        WM_LBUTTONUP => {
            let mut log = drag_log();
            log.up += 1;
            log.held = false;
            log.up_at = Some(lparam_point(lparam));
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn as_hwnd(raw: isize) -> HWND {
    HWND(raw as *mut c_void)
}

unsafe extern "system" fn fixture_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_COMMAND => {
            let id = wparam.0 & 0xFFFF;
            let code = (wparam.0 >> 16) & 0xFFFF;
            if id == BUTTON_ID && code == 0 {
                // BN_CLICKED：默认同步更新状态；基线可显式模拟控件延迟回写。
                let delay = BUTTON_DELAY_MS.load(Ordering::SeqCst);
                let count = CLICKS.fetch_add(1, Ordering::SeqCst) + 1;
                let status = STATUS_HWND.load(Ordering::SeqCst);
                if status != 0 {
                    let write_status = move || {
                        let text = to_wide(&format!("clicked {count}"));
                        // SAFETY: status 是本夹具的静态控件，text 在调用期间存活。
                        unsafe {
                            let _ = SetWindowTextW(as_hwnd(status), PCWSTR(text.as_ptr()));
                        }
                    };
                    if delay == 0 {
                        write_status();
                    } else {
                        thread::spawn(move || {
                            thread::sleep(Duration::from_millis(delay));
                            write_status();
                        });
                    }
                }
                return LRESULT(0);
            }
            LRESULT(0)
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

pub(super) struct Ready {
    pub(super) hwnd: isize,
    pub(super) edit: isize,
    pub(super) password: isize,
    pub(super) button: isize,
    pub(super) status: isize,
    pub(super) listbox: isize,
    pub(super) richedit: isize,
    pub(super) drag: isize,
}

pub(super) fn control_text(raw: isize) -> String {
    let len = unsafe { SendMessageW(as_hwnd(raw), WM_GETTEXTLENGTH, None, None) }
        .0
        .max(0) as usize;
    let mut buf = vec![0u16; len + 2];
    let copied = unsafe {
        SendMessageW(
            as_hwnd(raw),
            WM_GETTEXT,
            Some(WPARAM(buf.len())),
            Some(LPARAM(buf.as_mut_ptr() as isize)),
        )
    }
    .0
    .max(0) as usize;
    String::from_utf16_lossy(&buf[..copied.min(buf.len())])
}

pub(super) fn button_clicks() -> usize {
    CLICKS.load(Ordering::SeqCst)
}

/// 测试专用：设置下一次按钮回调后的状态回写延迟（毫秒）。
pub(super) fn set_button_delay(ms: u64) {
    BUTTON_DELAY_MS.store(ms, Ordering::SeqCst);
}

impl Ready {
    fn text(&self, raw: isize) -> String {
        control_text(raw)
    }

    pub(super) fn set_text(&self, raw: isize, text: &str) {
        let wide = to_wide(text);
        // SAFETY: raw is this fixture's own control; wide outlives the call.
        unsafe { SetWindowTextW(as_hwnd(raw), PCWSTR(wide.as_ptr())) }.expect("SetWindowTextW");
    }
}

fn create_control(
    class: PCWSTR,
    text: &str,
    style: WINDOW_STYLE,
    [x, y, w, h]: [i32; 4],
    parent: HWND,
    id: usize,
    instance: HINSTANCE,
) -> Result<HWND, String> {
    let text = to_wide(text);
    // SAFETY: valid class/strings; parent and module instance belong to this test process.
    unsafe {
        CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class,
            PCWSTR(text.as_ptr()),
            style,
            x,
            y,
            w,
            h,
            Some(parent),
            Some(windows::Win32::UI::WindowsAndMessaging::HMENU(
                id as *mut c_void,
            )),
            Some(instance),
            None,
        )
    }
    .map_err(|e| format!("create control failed: {e}"))
}

fn register_fixture_class(wc: &WNDCLASSEXW) -> u16 {
    // SAFETY: wc references the class name and procedure for the duration of the call.
    unsafe { RegisterClassExW(wc) }
}

fn build_fixture(with_extras: bool) -> Result<Ready, String> {
    // SAFETY: calls run on the fixture UI thread with valid strings/objects that outlive each call.
    unsafe {
        let module = GetModuleHandleW(None).map_err(|e| format!("module handle: {e}"))?;
        let instance = HINSTANCE(module.0);
        let class_name = to_wide("PRAgentNativeFixtureWindow");
        let wc = WNDCLASSEXW {
            cbSize: size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: Some(fixture_proc),
            hInstance: instance,
            hbrBackground: HBRUSH((COLOR_WINDOW.0 as isize + 1) as *mut c_void),
            lpszClassName: PCWSTR(class_name.as_ptr()),
            ..Default::default()
        };
        let atom = *FIXTURE_CLASS.get_or_init(|| register_fixture_class(&wc));
        if atom == 0 {
            return Err("RegisterClassExW failed".into());
        }
        let drag_class = to_wide("PRAgentDragSurface");
        if with_extras {
            let drag_wc = WNDCLASSEXW {
                cbSize: size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(drag_proc),
                hInstance: instance,
                hbrBackground: HBRUSH((COLOR_WINDOW.0 as isize + 1) as *mut c_void),
                lpszClassName: PCWSTR(drag_class.as_ptr()),
                ..Default::default()
            };
            if *DRAG_CLASS.get_or_init(|| register_fixture_class(&drag_wc)) == 0 {
                return Err("RegisterClassExW for drag surface failed".into());
            }
            let _richedit_module =
                LoadLibraryW(w!("Msftedit.dll")).map_err(|e| format!("load Msftedit.dll: {e}"))?;
        }
        let title = to_wide(FIXTURE_TITLE);
        let main = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            PCWSTR(class_name.as_ptr()),
            PCWSTR(title.as_ptr()),
            WINDOW_STYLE(WS_OVERLAPPEDWINDOW.0 | WS_VISIBLE.0),
            120,
            120,
            560,
            440,
            None,
            None,
            Some(instance),
            None,
        )
        .map_err(|e| format!("create fixture window: {e}"))?;

        let edit = create_control(
            w!("EDIT"),
            "",
            WINDOW_STYLE(WS_CHILD.0 | WS_VISIBLE.0 | WS_BORDER.0 | ES_AUTOHSCROLL as u32),
            [20, 20, 300, 26],
            main,
            101,
            instance,
        )?;
        let password = create_control(
            w!("EDIT"),
            "",
            WINDOW_STYLE(
                WS_CHILD.0
                    | WS_VISIBLE.0
                    | WS_BORDER.0
                    | ES_AUTOHSCROLL as u32
                    | ES_PASSWORD as u32,
            ),
            [20, 55, 300, 26],
            main,
            103,
            instance,
        )?;
        let button = create_control(
            w!("BUTTON"),
            "Push",
            WINDOW_STYLE(WS_CHILD.0 | WS_VISIBLE.0 | BS_PUSHBUTTON as u32),
            [20, 95, 140, 32],
            main,
            BUTTON_ID,
            instance,
        )?;
        let status = create_control(
            w!("STATIC"),
            "ready",
            WINDOW_STYLE(WS_CHILD.0 | WS_VISIBLE.0),
            [180, 100, 220, 24],
            main,
            104,
            instance,
        )?;
        let listbox = create_control(
            w!("LISTBOX"),
            "",
            WINDOW_STYLE(
                WS_CHILD.0 | WS_VISIBLE.0 | WS_BORDER.0 | WS_VSCROLL.0 | LBS_NOTIFY as u32,
            ),
            [20, 150, 300, 160],
            main,
            105,
            instance,
        )?;
        for i in 1..=30 {
            let item = to_wide(&format!("item {i}"));
            let added = SendMessageW(
                listbox,
                LB_ADDSTRING,
                None,
                Some(LPARAM(item.as_ptr() as isize)),
            )
            .0;
            if added < 0 {
                return Err("LB_ADDSTRING failed".into());
            }
        }
        // Give inspect something distinct to hide from the password subtree.
        let secret = to_wide("hunter2");
        SetWindowTextW(password, PCWSTR(secret.as_ptr()))
            .map_err(|e| format!("set password: {e}"))?;
        let (richedit, drag) = if with_extras {
            let richedit = create_control(
                w!("RICHEDIT50W"),
                "",
                WINDOW_STYLE(WS_CHILD.0 | WS_VISIBLE.0 | WS_BORDER.0 | ES_AUTOHSCROLL as u32),
                [20, 320, 300, 26],
                main,
                107,
                instance,
            )?;
            let drag = create_control(
                PCWSTR(drag_class.as_ptr()),
                "",
                WINDOW_STYLE(WS_CHILD.0 | WS_VISIBLE.0 | WS_BORDER.0),
                [340, 20, 180, 70],
                main,
                106,
                instance,
            )?;
            (richedit.0 as isize, drag.0 as isize)
        } else {
            (0, 0)
        };
        STATUS_HWND.store(status.0 as isize, Ordering::SeqCst);
        SetWindowPos(
            main,
            Some(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
        )
        .map_err(|e| format!("show fixture: {e}"))?;
        Ok(Ready {
            hwnd: main.0 as isize,
            edit: edit.0 as isize,
            password: password.0 as isize,
            button: button.0 as isize,
            status: status.0 as isize,
            listbox: listbox.0 as isize,
            richedit,
            drag,
        })
    }
}

pub(super) struct Fixture {
    pub(super) ready: Ready,
    join: Option<JoinHandle<()>>,
    _lock: MutexGuard<'static, ()>,
}

impl Fixture {
    pub(super) fn spawn() -> Fixture {
        Self::spawn_mode(false)
    }

    /// 仅原生输入用例使用的扩展布局；既有桌面闭环保持原 fixture 控件不变。
    fn spawn_with_extras() -> Fixture {
        Self::spawn_mode(true)
    }

    pub(super) fn register_window(&self) -> String {
        let targets = window::fixture_target(self.ready.hwnd).expect("fixture target");
        let listed = parse_text(&super::register_windows(targets).expect("register fixture"));
        let windows = listed["windows"].as_array().unwrap();
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0]["title"], FIXTURE_TITLE);
        assert_eq!(windows[0]["pid"], std::process::id());
        windows[0]["window"].as_str().unwrap().to_owned()
    }

    fn spawn_mode(with_extras: bool) -> Fixture {
        let lock = FIXTURE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (tx, rx) = mpsc::channel();
        let join = thread::spawn(move || {
            match window::with_thread_dpi(|| build_fixture(with_extras)) {
                Ok(ready) => {
                    let _ = tx.send(Ok(ready));
                    let mut msg = MSG::default();
                    loop {
                        // SAFETY: standard UI thread message pump.
                        let ret = unsafe { GetMessageW(&mut msg, None, 0, 0) };
                        if ret.0 <= 0 {
                            break;
                        }
                        unsafe {
                            let _ = TranslateMessage(&msg);
                            DispatchMessageW(&msg);
                        }
                    }
                }
                Err(e) => {
                    let _ = tx.send(Err(e));
                }
            }
        });
        let ready = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("fixture thread did not report")
            .expect("fixture creation failed");
        Fixture {
            ready,
            join: Some(join),
            _lock: lock,
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(join) = self.join.take() {
            // SAFETY: posting WM_CLOSE to our own fixture window.
            unsafe {
                let _ = PostMessageW(
                    Some(as_hwnd(self.ready.hwnd)),
                    WM_CLOSE,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
            let _ = join.join();
        }
    }
}

fn parse_text(out: &ToolExecutionOutput) -> Value {
    let text = out
        .content
        .iter()
        .find_map(|part| match part {
            ToolResultContentPart::Text { text } => Some(text),
            _ => None,
        })
        .expect("tool output has text");
    serde_json::from_str(text).expect("tool text is JSON")
}

fn find_node<'a>(node: &'a Value, role: &str, name: &str) -> Option<&'a Value> {
    if node.get("role").and_then(Value::as_str) == Some(role)
        && node.get("name").and_then(Value::as_str) == Some(name)
    {
        return Some(node);
    }
    for child in node
        .get("children")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(found) = find_node(child, role, name) {
            return Some(found);
        }
    }
    None
}

pub(super) fn center_of(hwnd_raw: isize) -> (i32, i32) {
    let mut rect = RECT::default();
    // SAFETY: plain query on our fixture control.
    unsafe { GetWindowRect(as_hwnd(hwnd_raw), &mut rect) }.expect("GetWindowRect");
    (
        rect.left + (rect.right - rect.left) / 2,
        rect.top + (rect.bottom - rect.top) / 2,
    )
}

fn client_to_screen(hwnd_raw: isize, x: i32, y: i32) -> (i32, i32) {
    let mut pt = POINT { x, y };
    // SAFETY: plain coordinate query on our fixture control.
    assert!(
        unsafe { ClientToScreen(as_hwnd(hwnd_raw), &mut pt) }.as_bool(),
        "ClientToScreen failed"
    );
    (pt.x, pt.y)
}

pub(super) fn to_screenshot_point(screen: (i32, i32), meta: &Value) -> (u32, u32) {
    let b = &meta["bounds"];
    let left = b["x"].as_i64().unwrap();
    let top = b["y"].as_i64().unwrap();
    let sbw = b["width"].as_i64().unwrap() as f64;
    let sbh = b["height"].as_i64().unwrap() as f64;
    let iw = meta["width"].as_u64().unwrap() as f64;
    let ih = meta["height"].as_u64().unwrap() as f64;
    let x = (((screen.0 as i64 - left) as f64) * iw / sbw)
        .floor()
        .clamp(0.0, iw - 1.0) as u32;
    let y = (((screen.1 as i64 - top) as f64) * ih / sbh)
        .floor()
        .clamp(0.0, ih - 1.0) as u32;
    (x, y)
}

pub(super) fn poll_until(mut condition: impl FnMut() -> bool, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if condition() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
#[ignore = "requires an interactive Windows desktop for real window capture and input"]
fn fixture_observe_inspect_click_type_key_scroll_and_close() {
    window::with_thread_dpi(run_fixture_checks);
}

// 仅测本地原生调用，不计入测试轮询、模型请求和人工确认时间。
fn execute(
    name: &str,
    args: &Value,
    cancel: &CancellationToken,
) -> Result<ToolExecutionOutput, String> {
    let started = Instant::now();
    let output = super::execute(name, args, cancel)?;
    eprintln!("{name}: {:.2?}", started.elapsed());
    Ok(output)
}

/// 以与产品调用相同的 ComputerTool/ToolContext 边界执行一个桌面动作。
fn tool_call(
    rt: &tokio::runtime::Runtime,
    name: &'static str,
    observation: Option<String>,
    args: Value,
    cancel: &CancellationToken,
) -> crate::error::AppResult<ToolExecutionOutput> {
    rt.block_on(
        crate::tools::computer::ComputerTool {
            name,
            settings_path: None,
        }
        .execute(
            args,
            &ToolContext {
                computer_intent: Some(super::FIXTURE_INTENT),
                computer_observation_id: observation,
                supports_image: true,
                ..Default::default()
            },
            cancel.clone(),
        ),
    )
}

#[test]
#[ignore = "requires an interactive Windows desktop for the local fixture"]
fn fixture_stale_landing_never_reaches_button() {
    window::with_thread_dpi(|| {
        let fixture = Fixture::spawn();
        let cancel = CancellationToken::new();
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        CLICKS.store(0, Ordering::SeqCst);
        let token = fixture.register_window();
        let observe = || execute("computer_observe", &json!({"window":token}), &cancel).unwrap();
        let metadata = parse_text(&observe());
        let id = observation_id(&token).unwrap();
        let (x, y) = to_screenshot_point(center_of(fixture.ready.button), &metadata);
        let args = json!({"window":token,"x":x,"y":y});
        let scope = Some(super::FIXTURE_INTENT);
        let size = [
            metadata["width"].as_u64().unwrap() as u32,
            metadata["height"].as_u64().unwrap() as u32,
        ];
        assert!(super::frame_is_current(&token, &id, scope, size));
        assert!(!super::frame_is_current(
            &token,
            &id,
            scope,
            [size[0] + 1, size[1]]
        ));
        let submitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let click = |intent, observation| {
            rt.block_on(
                crate::tools::computer::ComputerTool {
                    name: "computer_click",
                    settings_path: None,
                }
                .execute(
                    args.clone(),
                    &ToolContext {
                        supports_image: true,
                        computer_intent: intent,
                        computer_observation_id: Some(observation),
                        computer_submitted: Some(submitted.clone()),
                        ..Default::default()
                    },
                    cancel.clone(),
                ),
            )
            .unwrap()
        };
        let other = Some(uuid::Uuid::new_v4());
        assert!(!super::frame_is_current(&token, &id, other, size));
        assert!(super::validate_approval_frame(&args, &id, other).is_err());
        assert!(click(other, id.clone()).is_error);
        let read = super::inspect(&token, other).unwrap();
        assert_eq!(parse_text(&read)["coordinateSpace"], "window");
        super::validate_approval_frame(&args, &id, scope).unwrap();

        // 外层窗口和边界没变，但原按钮已移走：不得确认，更不能投递到空白处。
        let move_button = |left| unsafe {
            SetWindowPos(
                as_hwnd(fixture.ready.button),
                None,
                left,
                95,
                0,
                0,
                SWP_NOSIZE | SWP_SHOWWINDOW,
            )
            .unwrap();
        };
        move_button(330);
        assert!(super::validate_approval_frame(&args, &id, scope)
            .unwrap_err()
            .contains("Target control changed"));
        assert!(click(scope, id.clone()).is_error);
        move_button(20);
        observe();
        let id = observation_id(&token).unwrap();
        super::validate_approval_frame(&args, &id, scope).unwrap();
        // 同一按钮、同一位置，但名称发生了变化。原生回调不得先于落点复核。
        fixture.ready.set_text(fixture.ready.button, "Changed");
        let blocked = click(scope, id.clone());
        assert!(
            blocked.is_error && format!("{:?}", blocked.content).contains("Window content changed"),
            "{blocked:?}"
        );
        assert!(!submitted.load(Ordering::Acquire));
        assert_eq!(button_clicks(), 0);
        observe();
        assert!(click(scope, id).is_error);
        let current = observation_id(&token).unwrap();
        let accepted = click(scope, current.clone());
        assert!(!accepted.is_error, "{accepted:?}");
        assert!(poll_until(|| button_clicks() == 1, Duration::from_secs(2)));
        assert!(submitted.load(Ordering::Acquire));
        super::forget_observation(super::FIXTURE_INTENT);
        assert!(!super::frame_is_current(&token, &current, scope, size));
    });
}

fn run_fixture_checks() {
    CLICKS.store(0, Ordering::SeqCst);
    STATUS_HWND.store(0, Ordering::SeqCst);
    let fixture = Fixture::spawn_with_extras();
    let cancel = CancellationToken::new();

    let token = fixture.register_window();
    let label = window_label(&token).expect("registered label");
    assert!(label.contains(FIXTURE_TITLE), "label was {label:?}");
    assert!(label.contains("PID"), "label was {label:?}");

    let observe_args = json!({ "window": token });
    let first = execute("computer_observe", &observe_args, &cancel).expect("first screenshot");
    let first_details = first.details.as_ref().expect("first observation details");
    assert_eq!(
        first_details["frameSettled"],
        Value::Bool(true),
        "static fixture should settle from consecutive frames or a quiet WGC interval"
    );
    let first_id = first_details["observationId"].as_str().unwrap().to_owned();
    assert_eq!(observation_id(&token).as_deref(), Some(first_id.as_str()));
    let obs = execute("computer_observe", &observe_args, &cancel).expect("computer_observe failed");
    let meta = parse_text(&obs);
    assert_eq!(
        meta["frameSettled"],
        Value::Bool(true),
        "static fixture should settle from consecutive frames or a quiet WGC interval"
    );
    assert_ne!(observation_id(&token).unwrap(), first_id);
    assert!(meta.get("observationId").is_none());
    let image_data = obs
        .content
        .iter()
        .find_map(|part| match part {
            ToolResultContentPart::Image { data, mime_type } => {
                assert_eq!(mime_type, "image/jpeg");
                Some(data)
            }
            _ => None,
        })
        .expect("observe returned an image");
    let jpeg = BASE64.decode(image_data).expect("base64 jpeg");
    assert_eq!(&jpeg[..2], &[0xff, 0xd8]);
    let decoded = image::load_from_memory(&jpeg).expect("decode screenshot");
    assert_eq!(
        (decoded.width(), decoded.height()),
        (
            meta["width"].as_u64().unwrap() as u32,
            meta["height"].as_u64().unwrap() as u32
        )
    );
    assert!(
        decoded.to_rgb8().pixels().any(|p| p.0 != [0, 0, 0]),
        "captured screenshot was entirely black"
    );

    let inspect_out = execute("computer_inspect", &observe_args, &cancel).expect("inspect fixture");
    let tree = parse_text(&inspect_out);
    let tree_text = tree.to_string();
    assert!(
        tree_text.contains("Push"),
        "UIA tree did not contain the button: {tree_text}"
    );
    assert!(
        tree_text.contains("\"secure\":true"),
        "UIA tree did not mark password field: {tree_text}"
    );
    assert!(
        !tree_text.contains("hunter2"),
        "UIA tree leaked a password value"
    );
    let controls = tree["controls"]
        .as_array()
        .expect("semantic controls table");
    let push_control = controls
        .iter()
        .find(|control| control["role"] == "button" && control["name"] == "Push")
        .expect("semantic table contains Push");
    assert!(push_control["path"].is_array());
    assert!(
        controls
            .iter()
            .all(|control| control.get("value").and_then(Value::as_str) != Some("hunter2")),
        "semantic controls leaked a password value"
    );

    let push_bounds = tree["nodes"]
        .as_array()
        .expect("top-level UIA nodes")
        .iter()
        .find_map(|node| find_node(node, "button", "Push"))
        .and_then(|node| node.get("bounds"))
        .expect("button bounds in UIA tree");
    let bx = push_bounds["x"].as_i64().unwrap() + push_bounds["width"].as_i64().unwrap() / 2;
    let by = push_bounds["y"].as_i64().unwrap() + push_bounds["height"].as_i64().unwrap() / 2;
    let rt = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let click = |id| {
        tool_call(
            &rt,
            "computer_click",
            Some(id),
            json!({ "window": token, "x": bx, "y": by }),
            &cancel,
        )
        .unwrap()
    };
    let current_id = observation_id(&token).expect("current observation id");
    let forged = tool_call(
        &rt,
        "computer_click",
        Some(current_id.clone()),
        json!({ "window": token, "x": bx, "y": by, "observationId": current_id.clone() }),
        &cancel,
    )
    .unwrap();
    assert!(
        forged.is_error,
        "a model-supplied observationId must be refused even when the host has the current frame"
    );
    assert!(
        format!("{:?}", forged.content).contains("observationId"),
        "unexpected rejection: {:?}",
        forged.content
    );
    assert_eq!(
        CLICKS.load(Ordering::SeqCst),
        0,
        "rejected click reached fixture"
    );
    assert!(click(first_id.clone()).is_error, "不能按旧审批在新图上点击");
    let click_button = parse_text(&click(observation_id(&token).unwrap()));
    eprintln!("click via {}", click_button["via"]);
    assert!(
        poll_until(|| CLICKS.load(Ordering::SeqCst) > 0, Duration::from_secs(2)),
        "button click did not reach the fixture"
    );

    let (ex, ey) = to_screenshot_point(center_of(fixture.ready.edit), &meta);
    let edit_click = parse_text(
        &execute(
            "computer_click",
            &json!({ "window": token, "x": ex, "y": ey }),
            &cancel,
        )
        .expect("click edit"),
    );
    eprintln!("edit click via {}", edit_click["via"]);
    assert_eq!(edit_click["via"], "window-message");

    // 同一窗口令牌不能让另一意图借用刚点击的后台输入目标。
    let submitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let other = super::InputDispatch::new(
        cancel.clone(),
        Some(submitted.clone()),
        Some(uuid::Uuid::new_v4()),
    );
    for (tool, args) in [
        ("computer_type", json!({ "window": token, "text": "other" })),
        (
            "computer_key",
            json!({ "window": token, "key": "backspace" }),
        ),
    ] {
        assert!(super::dispatch(tool, &args, &other).is_err(), "{tool}");
        assert!(!submitted.load(Ordering::Acquire));
    }
    assert_eq!(fixture.ready.text(fixture.ready.edit), "");
    let entry = super::get_entry(&token).unwrap();
    assert!(window::focus_window(&entry.target, Some(0)).is_err());

    let typed = "PRAgent 123 世界";
    execute(
        "computer_type",
        &json!({ "window": token, "text": typed }),
        &cancel,
    )
    .expect("type into edit");
    assert!(
        poll_until(
            || fixture.ready.text(fixture.ready.edit) == typed,
            Duration::from_secs(2)
        ),
        "edit text was {:?}",
        fixture.ready.text(fixture.ready.edit)
    );

    execute(
        "computer_key",
        &json!({ "window": token, "key": "backspace" }),
        &cancel,
    )
    .expect("backspace in edit");
    assert!(
        poll_until(
            || fixture.ready.text(fixture.ready.edit) == "PRAgent 123 世",
            Duration::from_secs(2)
        ),
        "edit text after backspace was {:?}",
        fixture.ready.text(fixture.ready.edit)
    );

    let (iw, ih) = (
        meta["width"].as_u64().unwrap() as u32,
        meta["height"].as_u64().unwrap() as u32,
    );
    for (x, y) in [(iw, 0), (iw - 1, ih), (0, ih)] {
        let rejected = execute(
            "computer_click",
            &json!({ "window": token, "x": x, "y": y }),
            &cancel,
        );
        assert!(
            rejected
                .as_ref()
                .err()
                .is_some_and(|e| e.contains("outside the last observed screenshot")),
            "out-of-bounds ({x}, {y}) was not rejected: {rejected:?}"
        );
    }
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    let cancelled_out = tool_call(
        &rt,
        "computer_type",
        Some(current_id.clone()),
        json!({ "window": token, "text": "CANCELLED" }),
        &cancelled,
    );
    assert!(
        matches!(cancelled_out, Err(crate::error::AppError::Aborted)),
        "pre-cancelled tool call must abort: {cancelled_out:?}"
    );
    let native_cancelled = execute(
        "computer_type",
        &json!({ "window": token, "text": "CANCELLED" }),
        &cancelled,
    );
    assert!(
        native_cancelled
            .as_ref()
            .err()
            .is_some_and(|e| e.contains("cancelled")),
        "native execute must refuse cancelled input: {native_cancelled:?}"
    );
    assert_eq!(fixture.ready.text(fixture.ready.edit), "PRAgent 123 世");

    // ctrl+a 是原生 Edit 语义全选：随后输入必须替换整段文本，而不是只收到盲发按键成功。
    let select_all = execute(
        "computer_key",
        &json!({ "window": token, "key": " Ctrl+A " }),
        &cancel,
    )
    .expect("ctrl+a on edit");
    let select_all = parse_text(&select_all);
    assert_eq!(select_all["key"], "ctrl+a");
    assert_eq!(select_all["via"], "edit-select-all");
    assert_eq!(
        select_all["selectedChars"].as_u64(),
        Some("PRAgent 123 世".encode_utf16().count() as u64)
    );
    execute(
        "computer_type",
        &json!({ "window": token, "text": "X" }),
        &cancel,
    )
    .expect("replace selected edit text");
    assert!(
        poll_until(
            || fixture.ready.text(fixture.ready.edit) == "X",
            Duration::from_secs(2)
        ),
        "ctrl+a did not select all edit text: {:?}",
        fixture.ready.text(fixture.ready.edit)
    );
    // ctrl+z 撤销上一步替换，恢复原文本，验证语义撤销真实生效。
    let undo = execute(
        "computer_key",
        &json!({ "window": token, "key": "ctrl+z" }),
        &cancel,
    )
    .expect("ctrl+z on edit");
    let undo = parse_text(&undo);
    assert_eq!(undo["key"], "ctrl+z");
    assert_eq!(undo["via"], "edit-undo");
    assert!(
        poll_until(
            || fixture.ready.text(fixture.ready.edit) == "PRAgent 123 世",
            Duration::from_secs(2)
        ),
        "ctrl+z did not restore edit text: {:?}",
        fixture.ready.text(fixture.ready.edit)
    );

    let (px, py) = to_screenshot_point(center_of(fixture.ready.password), &meta);
    let secure = execute(
        "computer_click",
        &json!({ "window": token, "x": px, "y": py }),
        &cancel,
    );
    assert!(
        secure
            .as_ref()
            .err()
            .is_some_and(|e| e.contains("secure text field")),
        "password click should be refused, got {secure:?}"
    );
    let control_text = execute(
        "computer_type",
        &json!({ "window": token, "text": "line1\nline2" }),
        &cancel,
    );
    assert!(
        control_text
            .as_ref()
            .err()
            .is_some_and(|e| e.contains("control characters")),
        "control characters should be refused, got {control_text:?}"
    );
    let entry = super::get_entry(&token).expect("registered entry");
    super::with_com(|| {
        let submitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let dispatch = super::InputDispatch::new(
            cancel.clone(),
            Some(submitted.clone()),
            Some(super::FIXTURE_INTENT),
        );
        let typed = super::input::type_text(
            &entry.target,
            Some(fixture.ready.password),
            "secret",
            &dispatch,
        );
        assert!(
            typed
                .as_ref()
                .err()
                .is_some_and(|e| e.contains("secure text field")),
            "typing into a password field should be refused, got {typed:?}"
        );
        let keyed = super::input::press_key(
            &entry.target,
            Some(fixture.ready.password),
            "delete",
            &dispatch,
        );
        assert!(
            keyed
                .as_ref()
                .err()
                .is_some_and(|e| e.contains("secure text field")),
            "keys on a password field should be refused, got {keyed:?}"
        );
        for combo in ["ctrl+a", "ctrl+z"] {
            let denied = super::input::press_key(
                &entry.target,
                Some(fixture.ready.password),
                combo,
                &dispatch,
            );
            assert!(
                denied
                    .as_ref()
                    .err()
                    .is_some_and(|e| e.contains("secure text field")),
                "{combo} on a password field should be refused, got {denied:?}"
            );
            let unsupported = super::input::press_key(
                &entry.target,
                Some(fixture.ready.listbox),
                combo,
                &dispatch,
            );
            assert!(
                unsupported
                    .as_ref()
                    .err()
                    .is_some_and(|e| e.contains("only supported in native Edit or RichEdit")),
                "{combo} on a non-edit control should be refused, got {unsupported:?}"
            );
        }
        // RichEdit 走同一组语义消息：空字段/无可撤销拒绝、真实输入撤销与全选替换。
        let rich_text = || {
            fixture
                .ready
                .text(fixture.ready.richedit)
                .trim_end_matches(['\r', '\n'])
                .to_string()
        };
        let empty_select = super::input::press_key(
            &entry.target,
            Some(fixture.ready.richedit),
            "ctrl+a",
            &dispatch,
        );
        assert!(
            empty_select
                .as_ref()
                .err()
                .is_some_and(|e| e.contains("edit field is empty")),
            "empty ctrl+a on richedit should be refused, got {empty_select:?}"
        );
        let empty_undo = super::input::press_key(
            &entry.target,
            Some(fixture.ready.richedit),
            "ctrl+z",
            &dispatch,
        );
        assert!(
            empty_undo
                .as_ref()
                .err()
                .is_some_and(|e| e.contains("nothing to undo")),
            "empty ctrl+z on richedit should be refused, got {empty_undo:?}"
        );
        assert!(
            !submitted.load(std::sync::atomic::Ordering::Acquire),
            "rejected inputs must not reach submission"
        );
        fixture.ready.set_text(fixture.ready.richedit, "abc");
        super::input::type_text(&entry.target, Some(fixture.ready.richedit), "Z", &dispatch)
            .expect("type into richedit");
        assert!(submitted.load(std::sync::atomic::Ordering::Acquire));
        assert!(
            poll_until(
                || rich_text() != "abc" && rich_text().contains('Z'),
                Duration::from_secs(2)
            ),
            "richedit did not receive typed char: {:?}",
            fixture.ready.text(fixture.ready.richedit)
        );
        let undo = super::input::press_key(
            &entry.target,
            Some(fixture.ready.richedit),
            "ctrl+z",
            &dispatch,
        )
        .expect("ctrl+z on richedit");
        assert_eq!(undo.name, "ctrl+z");
        assert_eq!(undo.via, Some("edit-undo"));
        assert!(
            poll_until(|| rich_text() == "abc", Duration::from_secs(2)),
            "richedit undo did not restore text: {:?}",
            fixture.ready.text(fixture.ready.richedit)
        );
        let select = super::input::press_key(
            &entry.target,
            Some(fixture.ready.richedit),
            "ctrl+a",
            &dispatch,
        )
        .expect("ctrl+a on richedit");
        assert_eq!(select.name, "ctrl+a");
        assert_eq!(select.via, Some("edit-select-all"));
        assert!(select.selected_chars.is_some_and(|n| n > 0));
        super::input::type_text(&entry.target, Some(fixture.ready.richedit), "Q", &dispatch)
            .expect("replace selected richedit text");
        assert!(
            poll_until(|| rich_text() == "Q", Duration::from_secs(2)),
            "richedit ctrl+a did not select all: {:?}",
            fixture.ready.text(fixture.ready.richedit)
        );
        Ok(())
    })
    .expect("COM scope");
    assert_eq!(fixture.ready.text(fixture.ready.password), "hunter2");

    let (lx, ly) = to_screenshot_point(center_of(fixture.ready.listbox), &meta);
    let before_top =
        unsafe { SendMessageW(as_hwnd(fixture.ready.listbox), LB_GETTOPINDEX, None, None) }.0;
    assert_eq!(before_top, 0);
    execute(
        "computer_scroll",
        &json!({ "window": token, "x": lx, "y": ly, "delta": -3 }),
        &cancel,
    )
    .expect("scroll listbox");
    assert!(
        poll_until(
            || unsafe { SendMessageW(as_hwnd(fixture.ready.listbox), LB_GETTOPINDEX, None, None) }
                .0
                > 0,
            Duration::from_secs(2)
        ),
        "listbox did not scroll"
    );

    // 拖放：真实自建拖放子控件记录按下/移动/抬起；只向命中的本地子控件发消息。
    let mut drag_rect = RECT::default();
    // SAFETY: plain query on our fixture control.
    unsafe { GetClientRect(as_hwnd(fixture.ready.drag), &mut drag_rect) }.expect("drag rect");
    let drag_start_client = (drag_rect.right / 4, drag_rect.bottom / 2);
    let drag_end_client = (drag_rect.right * 3 / 4, drag_rect.bottom / 2);
    let (dsx, dsy) = to_screenshot_point(
        client_to_screen(fixture.ready.drag, drag_start_client.0, drag_start_client.1),
        &meta,
    );
    let (dex, dey) = to_screenshot_point(
        client_to_screen(fixture.ready.drag, drag_end_client.0, drag_end_client.1),
        &meta,
    );
    let drag_args = json!({ "window": token, "x": dsx, "y": dsy, "toX": dex, "toY": dey });
    assert_ne!((dsx, dsy), (dex, dey));

    reset_drag_log();
    let stale_drag = tool_call(
        &rt,
        "computer_drag",
        Some(first_id.clone()),
        drag_args.clone(),
        &cancel,
    )
    .unwrap();
    assert!(
        stale_drag.is_error
            && format!("{:?}", stale_drag.content).contains("Missing or changed screenshot"),
        "stale screenshot drag must be refused: {:?}",
        stale_drag.content
    );
    let forged_drag = tool_call(
        &rt,
        "computer_drag",
        Some(current_id.clone()),
        json!({
            "window": token, "x": dsx, "y": dsy, "toX": dex, "toY": dey,
            "observationId": current_id
        }),
        &cancel,
    )
    .unwrap();
    assert!(
        forged_drag.is_error && format!("{:?}", forged_drag.content).contains("observationId"),
        "model-supplied observationId drag must be refused: {:?}",
        forged_drag.content
    );
    assert_eq!(drag_snapshot().down, 0, "rejected drag pressed target");

    let dragged = tool_call(
        &rt,
        "computer_drag",
        Some(current_id.clone()),
        drag_args.clone(),
        &cancel,
    )
    .unwrap();
    assert!(!dragged.is_error, "drag failed: {:?}", dragged.content);
    let drag_json = parse_text(&dragged);
    assert_eq!(drag_json["window"], token);
    assert_eq!(drag_json["x"], dsx);
    assert_eq!(drag_json["y"], dsy);
    assert_eq!(drag_json["toX"], dex);
    assert_eq!(drag_json["toY"], dey);
    assert_eq!(drag_json["via"], "window-message");
    assert_eq!(drag_json["moves"], super::input::DRAG_MOVE_STEPS);
    assert!(dragged
        .details
        .as_ref()
        .and_then(|details| details["windowLabel"].as_str())
        .is_some_and(|label| label.contains(FIXTURE_TITLE)));
    assert!(
        poll_until(
            || {
                let log = drag_snapshot();
                log.up == 1 && !log.held
            },
            Duration::from_secs(2)
        ),
        "drag messages did not complete: {:?}",
        drag_snapshot()
    );
    let log = drag_snapshot();
    assert_eq!(log.down, 1);
    assert_eq!(log.up, 1);
    assert_eq!(log.moves, super::input::DRAG_MOVE_STEPS as usize);
    assert_eq!(log.bad_moves, 0);
    assert_eq!(
        log.last_move, log.up_at,
        "release point must equal last move"
    );
    let down_at = log.down_at.expect("down point");
    let up_at = log.up_at.expect("up point");
    assert!(
        (down_at.0 - drag_start_client.0).abs() <= 3
            && (down_at.1 - drag_start_client.1).abs() <= 3,
        "drag down {down_at:?} did not match start {drag_start_client:?}"
    );
    assert!(
        (up_at.0 - drag_end_client.0).abs() <= 3 && (up_at.1 - drag_end_client.1).abs() <= 3,
        "drag up {up_at:?} did not match end {drag_end_client:?}"
    );
    assert!(down_at.0 < up_at.0);

    // 拒绝：不同控件、相同起终点、越界终点、密码控件都不得发送按下消息。
    reset_drag_log();
    let cross_end = execute(
        "computer_drag",
        &json!({ "window": token, "x": dsx, "y": dsy, "toX": ex, "toY": ey }),
        &cancel,
    );
    assert!(
        cross_end
            .as_ref()
            .err()
            .is_some_and(|e| e.contains("same control")),
        "different end control drag should be refused, got {cross_end:?}"
    );
    let cross_start = execute(
        "computer_drag",
        &json!({ "window": token, "x": ex, "y": ey, "toX": dsx, "toY": dsy }),
        &cancel,
    );
    assert!(
        cross_start
            .as_ref()
            .err()
            .is_some_and(|e| e.contains("same control")),
        "different start control drag should be refused, got {cross_start:?}"
    );
    let same_point = execute(
        "computer_drag",
        &json!({ "window": token, "x": dsx, "y": dsy, "toX": dsx, "toY": dsy }),
        &cancel,
    );
    assert!(
        same_point
            .as_ref()
            .err()
            .is_some_and(|e| e.contains("must differ")),
        "zero-length drag should be refused, got {same_point:?}"
    );
    let beyond = execute(
        "computer_drag",
        &json!({ "window": token, "x": dsx, "y": dsy, "toX": iw, "toY": dey }),
        &cancel,
    );
    assert!(
        beyond
            .as_ref()
            .err()
            .is_some_and(|e| e.contains("outside the last observed screenshot")),
        "out-of-bounds drag should be refused, got {beyond:?}"
    );
    let (pcx, pcy) = center_of(fixture.ready.password);
    let (psx, psy) = to_screenshot_point((pcx - 20, pcy), &meta);
    let (pex, pey) = to_screenshot_point((pcx + 20, pcy), &meta);
    let secure_drag = execute(
        "computer_drag",
        &json!({ "window": token, "x": psx, "y": psy, "toX": pex, "toY": pey }),
        &cancel,
    );
    assert!(
        secure_drag
            .as_ref()
            .err()
            .is_some_and(|e| e.contains("secure text field")),
        "password drag should be refused, got {secure_drag:?}"
    );
    assert_eq!(fixture.ready.text(fixture.ready.password), "hunter2");
    assert_eq!(
        drag_snapshot().down,
        0,
        "rejected drag must not press target"
    );
    assert_eq!(
        drag_snapshot().up,
        0,
        "rejected drag must not release target"
    );

    // 中途取消：目标处理到按下后触发取消，守卫必须向最后位置补发抬起且只发一次。
    reset_drag_log();
    let cancel_mid = CancellationToken::new();
    *DRAG_CANCEL.lock().unwrap_or_else(|e| e.into_inner()) = Some(cancel_mid.clone());
    let submitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cancelled_drag = rt.block_on(
        crate::tools::computer::ComputerTool {
            settings_path: None,
            name: "computer_drag",
        }
        .execute(
            drag_args.clone(),
            &ToolContext {
                computer_intent: Some(super::FIXTURE_INTENT),
                computer_observation_id: Some(current_id.clone()),
                computer_submitted: Some(submitted.clone()),
                supports_image: true,
                ..Default::default()
            },
            cancel_mid.clone(),
        ),
    );
    assert!(
        submitted.load(Ordering::Acquire),
        "mid-drag cancellation cannot undo the press"
    );
    *DRAG_CANCEL.lock().unwrap_or_else(|e| e.into_inner()) = None;
    assert!(
        matches!(cancelled_drag, Err(crate::error::AppError::Aborted)),
        "mid-drag cancel must abort: {cancelled_drag:?}"
    );
    assert!(
        poll_until(
            || {
                let log = drag_snapshot();
                log.up >= 1 && !log.held
            },
            Duration::from_secs(2)
        ),
        "cancelled drag did not release: {:?}",
        drag_snapshot()
    );
    let log = drag_snapshot();
    assert_eq!(log.down, 1, "drag must have started before cancel");
    assert_eq!(log.up, 1, "cancelled drag must release exactly once");
    assert!(!log.held);
    assert_eq!(log.bad_moves, 0);
    assert!(log.moves <= super::input::DRAG_MOVE_STEPS as usize);
    assert_eq!(
        log.up_at,
        log.last_move.or(log.down_at),
        "cancelled drag release must use the last sent point"
    );

    let before_move = observation_id(&token).expect("current observation id");
    let text_before_move = fixture.ready.text(fixture.ready.edit);
    let mut rect = RECT::default();
    // SAFETY: plain query on our fixture window.
    unsafe { GetWindowRect(as_hwnd(fixture.ready.hwnd), &mut rect) }.expect("fixture rect");
    // SAFETY: moving our own fixture window; no global input is sent.
    unsafe {
        SetWindowPos(
            as_hwnd(fixture.ready.hwnd),
            Some(HWND_TOPMOST),
            rect.left + 24,
            rect.top + 24,
            0,
            0,
            SWP_NOSIZE | SWP_SHOWWINDOW,
        )
    }
    .expect("move fixture window");
    assert!(super::validate_approval_frame(
        &json!({"window":token,"x":ex,"y":ey}),
        &before_move,
        Some(super::FIXTURE_INTENT)
    )
    .unwrap_err()
    .contains("computer_observe"));
    let moved = tool_call(
        &rt,
        "computer_click",
        Some(before_move.clone()),
        json!({ "window": token, "x": ex, "y": ey }),
        &cancel,
    )
    .unwrap();
    assert!(
        moved.is_error,
        "moved window must reject the old screenshot"
    );
    assert!(
        format!("{:?}", moved.content).contains("moved or resized since the last observation"),
        "unexpected move rejection: {:?}",
        moved.content
    );
    reset_drag_log();
    let moved_drag =
        tool_call(&rt, "computer_drag", Some(before_move), drag_args, &cancel).unwrap();
    assert!(
        moved_drag.is_error
            && format!("{:?}", moved_drag.content)
                .contains("moved or resized since the last observation"),
        "moved window must reject the old drag screenshot: {:?}",
        moved_drag.content
    );
    assert_eq!(drag_snapshot().down, 0, "moved-window drag pressed target");
    assert_eq!(fixture.ready.text(fixture.ready.edit), text_before_move);

    drop(fixture);
    assert!(
        execute("computer_observe", &observe_args, &cancel).is_err(),
        "closed fixture window must not remain observable"
    );
}
