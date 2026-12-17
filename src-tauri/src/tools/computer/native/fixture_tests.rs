use std::ffi::c_void;
use std::sync::atomic::{AtomicIsize, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{COLOR_WINDOW, HBRUSH};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, GetWindowRect, PostMessageW,
    PostQuitMessage, RegisterClassExW, SendMessageW, SetWindowPos, SetWindowTextW,
    TranslateMessage, BS_PUSHBUTTON, ES_AUTOHSCROLL, ES_PASSWORD, HWND_TOPMOST, LBS_NOTIFY,
    LB_ADDSTRING, LB_GETTOPINDEX, MSG, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, WINDOW_EX_STYLE,
    WINDOW_STYLE, WM_CLOSE, WM_COMMAND, WM_DESTROY, WM_GETTEXT, WM_GETTEXTLENGTH, WNDCLASSEXW,
    WS_BORDER, WS_CHILD, WS_OVERLAPPEDWINDOW, WS_VISIBLE, WS_VSCROLL,
};

use super::{execute, window, window_label};
use crate::llm::ToolResultContentPart;
use crate::tools::ToolExecutionOutput;

const FIXTURE_TITLE: &str = "PRAgent Native Fixture";
const BUTTON_ID: usize = 102;
static CLICKS: AtomicUsize = AtomicUsize::new(0);
static STATUS_HWND: AtomicIsize = AtomicIsize::new(0);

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
                // BN_CLICKED
                let count = CLICKS.fetch_add(1, Ordering::SeqCst) + 1;
                let status = STATUS_HWND.load(Ordering::SeqCst);
                if status != 0 {
                    let text = to_wide(&format!("clicked {count}"));
                    let _ = SetWindowTextW(as_hwnd(status), PCWSTR(text.as_ptr()));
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

struct Ready {
    hwnd: isize,
    edit: isize,
    password: isize,
    listbox: isize,
}

impl Ready {
    fn text(&self, raw: isize) -> String {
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

fn build_fixture() -> Result<Ready, String> {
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
        if RegisterClassExW(&wc) == 0 {
            return Err("RegisterClassExW failed".into());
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
        let _ = create_control(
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
            listbox: listbox.0 as isize,
        })
    }
}

struct Fixture {
    ready: Ready,
    join: Option<JoinHandle<()>>,
}

impl Fixture {
    fn spawn() -> Fixture {
        let (tx, rx) = mpsc::channel();
        let join = thread::spawn(move || match window::with_thread_dpi(build_fixture) {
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
        });
        let ready = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("fixture thread did not report")
            .expect("fixture creation failed");
        Fixture {
            ready,
            join: Some(join),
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

fn center_of(hwnd_raw: isize) -> (i32, i32) {
    let mut rect = RECT::default();
    // SAFETY: plain query on our fixture control.
    unsafe { GetWindowRect(as_hwnd(hwnd_raw), &mut rect) }.expect("GetWindowRect");
    (
        rect.left + (rect.right - rect.left) / 2,
        rect.top + (rect.bottom - rect.top) / 2,
    )
}

fn to_screenshot_point(screen: (i32, i32), meta: &Value) -> (u32, u32) {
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

fn poll_until(mut condition: impl FnMut() -> bool, timeout: Duration) -> bool {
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

fn run_fixture_checks() {
    CLICKS.store(0, Ordering::SeqCst);
    STATUS_HWND.store(0, Ordering::SeqCst);
    let fixture = Fixture::spawn();
    let cancel = CancellationToken::new();

    let listed =
        parse_text(&execute("computer_windows", &json!({}), &cancel).expect("list windows"));
    let token = listed["windows"]
        .as_array()
        .expect("windows array")
        .iter()
        .find(|w| w["title"].as_str() == Some(FIXTURE_TITLE))
        .and_then(|w| w["window"].as_str())
        .expect("fixture window is listed")
        .to_string();
    let label = window_label(&token).expect("registered label");
    assert!(label.contains(FIXTURE_TITLE), "label was {label:?}");
    assert!(label.contains("PID"), "label was {label:?}");

    let observe_args = json!({ "window": token });
    let obs = execute("computer_observe", &observe_args, &cancel).expect("computer_observe failed");
    let meta = parse_text(&obs);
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

    let push_bounds = tree["nodes"]
        .as_array()
        .expect("top-level UIA nodes")
        .iter()
        .find_map(|node| find_node(node, "button", "Push"))
        .and_then(|node| node.get("bounds"))
        .expect("button bounds in UIA tree");
    let bx = push_bounds["x"].as_i64().unwrap() + push_bounds["width"].as_i64().unwrap() / 2;
    let by = push_bounds["y"].as_i64().unwrap() + push_bounds["height"].as_i64().unwrap() / 2;
    let click_button = parse_text(
        &execute(
            "computer_click",
            &json!({ "window": token, "x": bx, "y": by }),
            &cancel,
        )
        .expect("click Push"),
    );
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
        let typed = super::input::type_text(
            &entry.target,
            Some(fixture.ready.password),
            "secret",
            &cancel,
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
            &cancel,
        );
        assert!(
            keyed
                .as_ref()
                .err()
                .is_some_and(|e| e.contains("secure text field")),
            "keys on a password field should be refused, got {keyed:?}"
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

    drop(fixture);
    assert!(
        execute("computer_observe", &observe_args, &cancel).is_err(),
        "closed fixture window must not remain observable"
    );
}
