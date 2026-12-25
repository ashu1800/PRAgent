use std::ffi::c_void;
use std::sync::atomic::{AtomicIsize, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex, MutexGuard, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use windows::core::{w, PCWSTR, PWSTR};
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{ClientToScreen, COLOR_WINDOW, HBRUSH};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, LoadLibraryW};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetClientRect, GetMessageW, GetWindowRect,
    PostMessageW, PostQuitMessage, RegisterClassExW, SendMessageW, SetWindowPos, SetWindowTextW,
    TranslateMessage, BS_PUSHBUTTON, ES_AUTOHSCROLL, ES_PASSWORD, HWND_TOPMOST, LBS_NOTIFY,
    LB_ADDSTRING, LB_GETTOPINDEX, MSG, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, WINDOW_EX_STYLE,
    WINDOW_STYLE, WM_CLOSE, WM_COMMAND, WM_DESTROY, WM_GETTEXT, WM_GETTEXTLENGTH, WM_LBUTTONDOWN,
    WM_LBUTTONUP, WM_MOUSEMOVE, WM_NOTIFY, WNDCLASSEXW, WS_BORDER, WS_CHILD, WS_OVERLAPPEDWINDOW,
    WS_VISIBLE, WS_VSCROLL,
};

use super::{observation_id, window, window_label};
use crate::llm::ToolResultContentPart;
use crate::tools::{AgentTool, ToolContext, ToolExecutionOutput};

pub(super) const FIXTURE_TITLE: &str = "PRAgent Native Fixture";
const BUTTON_ID: usize = 102;
static CLICKS: AtomicUsize = AtomicUsize::new(0);
static LIST_CHANGES: AtomicUsize = AtomicUsize::new(0);
static SILENT_CHANGES: AtomicUsize = AtomicUsize::new(0);
static COMBO_CHANGES: AtomicUsize = AtomicUsize::new(0);
static REVERTED_CHANGES: AtomicUsize = AtomicUsize::new(0);
static TREE_EXPANDED: AtomicUsize = AtomicUsize::new(0);
static TREE_SELECTED: AtomicUsize = AtomicUsize::new(0);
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
            use windows::Win32::UI::WindowsAndMessaging::{
                GetDlgItem, CBN_SELCHANGE, CB_SETCURSEL, LBN_SELCHANGE,
            };
            if code == LBN_SELCHANGE as usize && id == 105 {
                LIST_CHANGES.fetch_add(1, Ordering::SeqCst);
            }
            if code == LBN_SELCHANGE as usize && id == 113 {
                SILENT_CHANGES.fetch_add(1, Ordering::SeqCst);
            }
            if code == CBN_SELCHANGE as usize && id == 109 {
                COMBO_CHANGES.fetch_add(1, Ordering::SeqCst);
            }
            if code == CBN_SELCHANGE as usize && id == 112 {
                // 模拟应用校验不通过，在收到通知时立即撤回选择。
                if let Ok(combo) = GetDlgItem(Some(hwnd), 112) {
                    REVERTED_CHANGES.fetch_add(1, Ordering::SeqCst);
                    SendMessageW(combo, CB_SETCURSEL, Some(WPARAM(0)), None);
                }
            }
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
        WM_NOTIFY if wparam.0 == 114 && lparam.0 != 0 => {
            use windows::Win32::UI::Controls::{
                NMHDR, TVN_ITEMEXPANDEDA, TVN_ITEMEXPANDEDW, TVN_SELCHANGEDA, TVN_SELCHANGEDW,
            };
            // SAFETY: 只在夹具树控件的同步通知期间读取其 NMHDR。
            let header = &*(lparam.0 as *const NMHDR);
            if header.idFrom == 114 {
                if header.code == TVN_ITEMEXPANDEDW || header.code == TVN_ITEMEXPANDEDA {
                    TREE_EXPANDED.fetch_add(1, Ordering::SeqCst);
                } else if header.code == TVN_SELCHANGEDW || header.code == TVN_SELCHANGEDA {
                    TREE_SELECTED.fetch_add(1, Ordering::SeqCst);
                }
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum Layout {
    Standard,
    Extras,
    Semantic,
    Form,
    Choices,
    Tree,
}

fn build_fixture(layout: Layout) -> Result<Ready, String> {
    use windows::Win32::UI::WindowsAndMessaging::{
        BS_AUTOCHECKBOX, HWND_BOTTOM, SWP_NOACTIVATE, WS_EX_NOACTIVATE,
    };
    let with_extras = layout == Layout::Extras;
    let semantic = matches!(
        layout,
        Layout::Semantic | Layout::Form | Layout::Choices | Layout::Tree
    );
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
        // 语义测试窗口不激活、不置顶、不向用户应用发送输入。
        let main = CreateWindowExW(
            if semantic {
                WS_EX_NOACTIVATE
            } else {
                WINDOW_EX_STYLE(0)
            },
            PCWSTR(class_name.as_ptr()),
            PCWSTR(title.as_ptr()),
            if semantic {
                WS_OVERLAPPEDWINDOW
            } else {
                WINDOW_STYLE(WS_OVERLAPPEDWINDOW.0 | WS_VISIBLE.0)
            },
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
        if semantic {
            create_control(
                w!("BUTTON"),
                "Preview",
                WINDOW_STYLE(WS_CHILD.0 | WS_VISIBLE.0 | BS_AUTOCHECKBOX as u32),
                [340, 20, 160, 30],
                main,
                108,
                instance,
            )?;
        }
        if layout == Layout::Choices {
            use windows::Win32::UI::WindowsAndMessaging::{
                CBS_DROPDOWNLIST, CB_ADDSTRING, CB_SETCURSEL, LBS_MULTIPLESEL, WS_DISABLED,
            };
            for (id, y, style) in [(109, 60, 0), (110, 100, WS_DISABLED.0), (112, 300, 0)] {
                let combo = create_control(
                    w!("COMBOBOX"),
                    "",
                    WINDOW_STYLE(WS_CHILD.0 | WS_VISIBLE.0 | CBS_DROPDOWNLIST as u32 | style),
                    [340, y, 160, 160],
                    main,
                    id,
                    instance,
                )?;
                for name in ["默认", "item 29", "中文选项 🌱", "重复", "重复"] {
                    let value = to_wide(name);
                    assert!(
                        SendMessageW(
                            combo,
                            CB_ADDSTRING,
                            None,
                            Some(LPARAM(value.as_ptr() as isize))
                        )
                        .0 >= 0
                    );
                }
                assert_eq!(
                    SendMessageW(combo, CB_SETCURSEL, Some(WPARAM(0)), None).0,
                    0
                );
            }
            let silent = create_control(
                w!("LISTBOX"),
                "",
                WINDOW_STYLE(WS_CHILD.0 | WS_VISIBLE.0),
                [20, 320, 200, 55],
                main,
                113,
                instance,
            )?;
            let multiple = create_control(
                w!("LISTBOX"),
                "",
                WINDOW_STYLE(WS_CHILD.0 | WS_VISIBLE.0 | LBS_MULTIPLESEL as u32),
                [340, 160, 160, 120],
                main,
                111,
                instance,
            )?;
            for name in ["item 29", "中文选项 🌱"] {
                let value = to_wide(name);
                for list in [multiple, silent] {
                    assert!(
                        SendMessageW(
                            list,
                            LB_ADDSTRING,
                            None,
                            Some(LPARAM(value.as_ptr() as isize)),
                        )
                        .0 >= 0
                    );
                }
            }
        }
        if layout == Layout::Form {
            // 同一表单上还有与本次操作无关的值；完整检查仍必须能读取这些输入框。
            for i in 0..12 {
                create_control(
                    w!("EDIT"),
                    &format!("form-{i}"),
                    WINDOW_STYLE(WS_CHILD.0 | WS_VISIBLE.0 | WS_BORDER.0 | ES_AUTOHSCROLL as u32),
                    [340, 60 + i * 26, 160, 22],
                    main,
                    (200 + i) as usize,
                    instance,
                )?;
            }
        }
        if layout == Layout::Tree {
            use windows::Win32::UI::Controls::{
                InitCommonControlsEx, HTREEITEM, ICC_TREEVIEW_CLASSES, INITCOMMONCONTROLSEX,
                TVE_EXPAND, TVGN_CARET, TVIF_CHILDREN, TVIF_TEXT, TVINSERTSTRUCTW,
                TVINSERTSTRUCTW_0, TVITEMEXW, TVITEMEXW_CHILDREN, TVI_LAST, TVI_ROOT, TVM_EXPAND,
                TVM_INSERTITEMW, TVM_SELECTITEM, TVS_HASBUTTONS, TVS_LINESATROOT,
                TVS_SHOWSELALWAYS, WC_TREEVIEWW,
            };
            let icc = INITCOMMONCONTROLSEX {
                dwSize: size_of::<INITCOMMONCONTROLSEX>() as u32,
                dwICC: ICC_TREEVIEW_CLASSES,
            };
            if !InitCommonControlsEx(&icc).as_bool() {
                return Err("InitCommonControlsEx for tree view failed".into());
            }
            let tree = create_control(
                WC_TREEVIEWW,
                "",
                WINDOW_STYLE(
                    WS_CHILD.0
                        | WS_VISIBLE.0
                        | WS_BORDER.0
                        | TVS_HASBUTTONS
                        | TVS_LINESATROOT
                        | TVS_SHOWSELALWAYS,
                ),
                [340, 60, 200, 300],
                main,
                114,
                instance,
            )?;
            let insert = |parent: HTREEITEM, label: &str, has_children: bool| -> HTREEITEM {
                let mut text = to_wide(label);
                let item = TVITEMEXW {
                    mask: TVIF_TEXT | TVIF_CHILDREN,
                    pszText: PWSTR(text.as_mut_ptr()),
                    cchTextMax: text.len() as i32,
                    cChildren: TVITEMEXW_CHILDREN(i32::from(has_children)),
                    ..Default::default()
                };
                let insert = TVINSERTSTRUCTW {
                    hParent: parent,
                    hInsertAfter: TVI_LAST,
                    Anonymous: TVINSERTSTRUCTW_0 { itemex: item },
                };
                let result = SendMessageW(
                    tree,
                    TVM_INSERTITEMW,
                    None,
                    Some(LPARAM(&insert as *const TVINSERTSTRUCTW as isize)),
                );
                assert!(result.0 != 0, "TVM_INSERTITEMW failed for {label}");
                HTREEITEM(result.0)
            };
            let root = insert(TVI_ROOT, "工作区", true);
            let docs = insert(root, "文档", true);
            let images = insert(root, "图片", true);
            insert(root, "空分类", false);
            insert(docs, "设计说明", false);
            insert(images, "封面.png", false);
            assert_ne!(
                SendMessageW(
                    tree,
                    TVM_EXPAND,
                    Some(WPARAM(TVE_EXPAND.0 as usize)),
                    Some(LPARAM(root.0)),
                )
                .0,
                0
            );
            assert_ne!(
                SendMessageW(
                    tree,
                    TVM_SELECTITEM,
                    Some(WPARAM(TVGN_CARET as usize)),
                    Some(LPARAM(docs.0)),
                )
                .0,
                0
            );
        }
        STATUS_HWND.store(status.0 as isize, Ordering::SeqCst);
        SetWindowPos(
            main,
            Some(if semantic { HWND_BOTTOM } else { HWND_TOPMOST }),
            0,
            0,
            0,
            0,
            if semantic {
                SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | SWP_NOACTIVATE
            } else {
                SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW
            },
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
        Self::spawn_mode(Layout::Standard)
    }

    /// 仅原生输入用例使用的扩展布局；既有桌面闭环保持原 fixture 控件不变。
    fn spawn_with_extras() -> Fixture {
        Self::spawn_mode(Layout::Extras)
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

    fn spawn_mode(layout: Layout) -> Fixture {
        let lock = FIXTURE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (tx, rx) = mpsc::channel();
        let join = thread::spawn(move || {
            match window::with_thread_dpi(|| build_fixture(layout)) {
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
#[ignore = "requires a Windows UIA session; nonactivating test window only, no screenshot or physical input"]
fn fixture_semantic_no_capture() {
    use super::uia::semantic::{attempt, Attempt};
    use crate::config::settings::ComputerUseInputMode::Background;
    use windows::Win32::UI::WindowsAndMessaging::{GetDlgItem, BM_GETCHECK};

    window::with_thread_dpi(|| {
        let fixture = Fixture::spawn_mode(Layout::Semantic);
        let token = fixture.register_window();
        let cancel = CancellationToken::new();
        let invoke = |method: &str, selector: Value, value: &str| {
            let args = json!({"window":token,"target":{"selector":selector},"value":value});
            attempt(
                method,
                &args,
                Background,
                super::FIXTURE_INTENT,
                &cancel,
                Instant::now() + Duration::from_secs(15),
            )
        };
        let require_receipt = |result: Result<Attempt, String>, via: &str, verified: bool| {
            let Attempt::Done(receipt) = result.unwrap() else {
                panic!("unexpected coordinate fallback for {via}")
            };
            assert_eq!(receipt["via"], via);
            assert_eq!(receipt["submitted"], true);
            assert_eq!(receipt["verified"], verified);
            assert!(receipt.get("value").is_none());
        };
        let edit = json!({"role":"field", "id":"101", "exact":true});
        let push = json!({"role":"button", "name":"Push", "exact":true});
        let checkbox = json!({"role":"checkbox", "name":"Preview", "exact":true});
        assert!(observation_id(&token).is_none());
        let clicks = button_clicks();
        let denied = invoke(
            "set_value",
            json!({"role":"field","id":"103","exact":true}),
            "blocked",
        );
        assert!(
            matches!(denied, Err(ref e) if e.starts_with("SECURE_TARGET")),
            "secure control was not rejected"
        );
        let ambiguous = invoke("set_value", json!({"role":"field"}), "blocked");
        assert!(matches!(ambiguous, Err(ref e) if e.starts_with("AMBIGUOUS_TARGET")));
        assert_eq!(fixture.ready.text(fixture.ready.edit), "");
        let content = "会议纪要 2026 — 测试 🌱";
        let start = Instant::now();
        require_receipt(invoke("set_value", edit, content), "uia-set-value", true);
        assert_eq!(fixture.ready.text(fixture.ready.edit), content);
        let write = start.elapsed();
        // SAFETY: 只读取当前测试线程所属进程创建的子控件，不查询其他窗口。
        let check = unsafe { GetDlgItem(Some(as_hwnd(fixture.ready.hwnd)), 108) }.unwrap();
        let checked = || unsafe { SendMessageW(check, BM_GETCHECK, None, None) }.0;
        assert_eq!(checked(), 0);
        require_receipt(invoke("click", checkbox, ""), "uia-toggle", true);
        assert_eq!(checked(), 1);
        require_receipt(invoke("click", push, ""), "uia-invoke", false);
        assert!(poll_until(
            || button_clicks() > clicks
                && fixture.ready.text(fixture.ready.status) == format!("clicked {}", clicks + 1),
            Duration::from_secs(2)
        ));
        assert_eq!(button_clicks(), clicks + 1);
        assert_eq!(
            fixture.ready.text(fixture.ready.status),
            format!("clicked {}", clicks + 1)
        );
        assert!(observation_id(&token).is_none());
        eprintln!("Win32 UIA: set and read {write:?}; three actions with independent checks {:?}; captures=0", start.elapsed());
    });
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

/// 两类夹具共用用户实际调用的 ComputerTool 和 QuickJS。只允许本进程的窗口令牌，禁止截图和前台回退。
pub(super) fn run_background_script(token: &str, body: &str) -> Duration {
    use crate::config::settings::ComputerUseInputMode;
    let target = super::get_entry(token).unwrap().target;
    assert_eq!(target.pid, std::process::id());
    window::validate_target(&target).expect("fixture must still match the registered window");
    assert!(observation_id(token).is_none());
    let ctx = ToolContext {
        session_id: Some(format!("fixture-semantic-{}", uuid::Uuid::new_v4())),
        computer_intent: Some(super::FIXTURE_INTENT),
        computer_input_mode: ComputerUseInputMode::Background,
        computer_allow_screenshots: false,
        supports_image: false,
        ..Default::default()
    };
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let script = r#"
        const app = await cua.getApp({window: __TOKEN__});
        if (app.token !== __TOKEN__ || app.pid !== __PID__ || app.foreground) throw Error('wrong or active fixture');
        __BODY__
        console.log('verified-fixture');
    "#.replace("__TOKEN__", &json!(token).to_string())
        .replace("__PID__", &std::process::id().to_string())
        .replace("__BODY__", body);
    let tool = crate::tools::computer::ComputerTool {
        name: "cua_repl",
        settings_path: None,
    };
    let start = Instant::now();
    let output = rt
        .block_on(tool.execute(
            json!({"code":script,"reset":true,"allowScreenshots":false,"timeoutMs":15000}),
            &ctx,
            CancellationToken::new(),
        ))
        .unwrap();
    assert!(!output.is_error, "{output:?}");
    assert!(
        matches!(output.content.as_slice(), [ToolResultContentPart::Text { text }] if text.contains("verified-fixture"))
    );
    assert!(observation_id(token).is_none());
    start.elapsed()
}

#[test]
#[ignore = "requires Windows UIA; background only on this process's nonactivating fixture"]
fn fixture_repl_semantic_round_trip() {
    use windows::Win32::UI::WindowsAndMessaging::{GetDlgItem, BM_GETCHECK};
    let fixture = Fixture::spawn_mode(Layout::Semantic);
    let token = fixture.register_window();
    let clicks = button_clicks();
    let script = r#"
        const [input, box, push] = await app.waitForAll([
            {role:'field',id:'101',exact:true},
            {role:'checkbox',name:'Preview',exact:true},
            {role:'button',name:'Push',exact:true,enabled:true}
        ],{timeoutMs:1500});
        const written = await app.setValue(input, '清单 A — 测试 🌱');
        if (!written.submitted || !written.verified || written.via !== 'uia-set-value') throw Error('no text readback');
        const same = await app.setValue(input, '清单 A — 测试 🌱');
        if (!same.verified || same.submitted !== false) throw Error('text replay');
        const first = await app.setChecked(box,true);
        const second = await app.setChecked(box,true);
        if (!first.verified || !first.checked || !first.submitted || !second.verified || second.submitted !== false || !second.checked) throw Error('checkbox replay');
        const pushed = await app.clickAndWait(push, 'clicked __COUNT__', {timeoutMs:2000, intervalMs:50});
        if (pushed.via !== 'uia-invoke' || !pushed.statusObserved || pushed.verified !== false || !pushed.submitted) throw Error('invalid receipt');
        let rejected = false;
        try { await app.clickAndWait(push, 'clicked __COUNT__'); }
        catch (e) { if (!e.message.startsWith('STATUS_ALREADY_PRESENT')) throw e; rejected = true; }
        if (!rejected) throw Error('unexpected repeat');
        await app.waitForAll([{role:'text', name:'clicked __COUNT__', exact:true}, {role:'field', text:'清单 A — 测试 🌱',exact:true}], {timeoutMs:2000, intervalMs:50});
    "#.replace("__COUNT__", &(clicks+1).to_string());
    let elapsed = run_background_script(&token, &script);
    assert_eq!(fixture.ready.text(fixture.ready.edit), "清单 A — 测试 🌱");
    // SAFETY: 只访问本进程自建窗口的复选框。
    let check = unsafe { GetDlgItem(Some(as_hwnd(fixture.ready.hwnd)), 108) }.unwrap();
    assert_eq!(unsafe { SendMessageW(check, BM_GETCHECK, None, None) }.0, 1);
    assert_eq!(button_clicks(), clicks + 1);
    assert_eq!(
        fixture.ready.text(fixture.ready.status),
        format!("clicked {}", clicks + 1)
    );
    assert!(observation_id(&token).is_none());
    eprintln!("Win32 ComputerTool + QuickJS + UIA: {elapsed:?}, captures=0, button callbacks=1");
    // 失效的令牌不能再被解释为窗口标题或进程名。
    drop(fixture);
    assert!(super::resolve_window_token(&json!(&token)).is_err());
    assert!(super::resolve_window_token(&json!({"window":token})).is_err());
}

/// 标准列表只滚动视口，不选择条目或更改焦点。
#[test]
#[ignore = "requires Windows UIA; nonactivating list viewport, no screenshots or physical input"]
fn fixture_scroll_into_view() {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetDlgItem, GetGUIThreadInfo, GetWindowThreadProcessId, GUITHREADINFO, LB_GETCURSEL,
        LB_GETITEMRECT, LB_SETCURSEL,
    };
    let fixture = Fixture::spawn_mode(Layout::Semantic);
    let token = fixture.register_window();
    let main = as_hwnd(fixture.ready.hwnd);
    // SAFETY: 只有本进程拥有的非激活夹具子控件收到这些消息。
    let list = unsafe { GetDlgItem(Some(main), 105).unwrap() };
    let state = |message| unsafe { SendMessageW(list, message, None, None).0 };
    let gui_focus = || {
        let mut info = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        unsafe {
            let tid = GetWindowThreadProcessId(main, None);
            assert_ne!(tid, 0);
            GetGUIThreadInfo(tid, &mut info).unwrap();
        }
        info.hwndFocus
    };
    unsafe { SendMessageW(list, LB_SETCURSEL, Some(WPARAM(1)), None) };
    let before_focus = gui_focus();
    let before_events = LIST_CHANGES.load(Ordering::SeqCst);
    assert_eq!(state(LB_GETTOPINDEX), 0);
    assert_eq!(state(LB_GETCURSEL), 1);
    let elapsed = run_background_script(
        &token,
        r#"
        async function denied(p, code) {
            try {await p;} catch(e) {if (e.message.startsWith(code)) return; throw e;}
            throw Error('missing refusal: '+code);
        }
        const first = {role:'row',name:'item 1',exact:true};
        const far = {role:'row',name:'item 29',exact:true};
        await denied(app.scrollIntoView([100,200]), 'INVALID_TARGET');
        await denied(app.scrollIntoView({role:'row',name:'item'}), 'AMBIGUOUS_TARGET');
        await denied(app.scrollIntoView({role:'row',name:'missing',exact:true}), 'NO_MATCH');
        await denied(app.scrollIntoView({role:'window'}), 'INVALID_TARGET');
        await denied(app.scrollIntoView({id:'103',exact:true}), 'SECURE_TARGET');
        const visible = await app.scrollIntoView(first);
        if (!visible.verified || visible.submitted !== false) throw Error('already visible item was scrolled');
        const sent = await app.scrollIntoView(far);
        if (sent.via !== 'uia-scroll-item' || !sent.verified || !sent.submitted || 'bounds' in sent) throw Error('invalid viewport receipt');
        const again = await app.scrollIntoView(far);
        if (!again.verified || again.submitted !== false) throw Error('repeated scroll');
        if ((await app.refresh()).foreground) throw Error('fixture was activated');
        "#,
    );
    let top = state(LB_GETTOPINDEX);
    assert!(top > 0 && top <= 28);
    let mut item = RECT::default();
    let mut client = RECT::default();
    // SAFETY: 这些矩形在同步调用返回前保持有效；列表和消息均属于自建夹具。
    unsafe {
        assert_ne!(
            SendMessageW(
                list,
                LB_GETITEMRECT,
                Some(WPARAM(28)),
                Some(LPARAM(&mut item as *mut RECT as isize))
            )
            .0,
            -1
        );
        GetClientRect(list, &mut client).unwrap();
    }
    assert!(item.top < client.bottom && item.bottom > client.top);
    assert_eq!(state(LB_GETCURSEL), 1);
    assert_eq!(LIST_CHANGES.load(Ordering::SeqCst), before_events);
    assert_eq!(gui_focus(), before_focus);
    assert!(observation_id(&token).is_none());
    eprintln!("Win32 viewport: {elapsed:?}, top={top}, revealed=28, selection=1, focus unchanged, captures=0");
}

/// 原生树控件按目标状态展开或收起，不改变选择、焦点，也不重复提交。
#[test]
#[ignore = "requires Windows UIA; nonactivating tree control, no screenshots or physical input"]
fn fixture_set_expanded() {
    use windows::Win32::UI::Controls::{
        TVGN_CARET, TVGN_CHILD, TVGN_NEXT, TVGN_ROOT, TVIS_EXPANDED, TVM_GETCOUNT,
        TVM_GETITEMSTATE, TVM_GETNEXTITEM,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetDlgItem, GetGUIThreadInfo, GetWindowThreadProcessId, GUITHREADINFO,
    };
    let fixture = Fixture::spawn_mode(Layout::Tree);
    let token = fixture.register_window();
    let main = as_hwnd(fixture.ready.hwnd);
    // SAFETY: 只检查本进程自建的非激活夹具子控件。
    let tree = unsafe { GetDlgItem(Some(main), 114).unwrap() };
    let next_item = |flag: u32, item: isize| {
        // SAFETY: 只向自建夹具树控件发送只读查询消息。
        unsafe {
            SendMessageW(
                tree,
                TVM_GETNEXTITEM,
                Some(WPARAM(flag as usize)),
                Some(LPARAM(item)),
            )
            .0
        }
    };
    let root = next_item(TVGN_ROOT, 0);
    let docs = next_item(TVGN_CHILD, root);
    let images = next_item(TVGN_NEXT, docs);
    let leaf = next_item(TVGN_NEXT, images);
    assert!(root != 0 && docs != 0 && images != 0 && leaf != 0);
    let is_expanded = |item: isize| {
        // SAFETY: 只向自建夹具树控件发送只读状态查询消息。
        unsafe {
            (SendMessageW(
                tree,
                TVM_GETITEMSTATE,
                Some(WPARAM(item as usize)),
                Some(LPARAM(TVIS_EXPANDED.0 as isize)),
            )
            .0 & (TVIS_EXPANDED.0 as isize))
                != 0
        }
    };
    let selected = || next_item(TVGN_CARET, 0);
    let count = || {
        // SAFETY: 只向自建夹具树控件发送只读计数查询消息。
        unsafe { SendMessageW(tree, TVM_GETCOUNT, None, None).0 }
    };
    let gui_focus = || {
        let mut info = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        // SAFETY: 只读取本进程夹具线程的焦点窗口。
        unsafe {
            let tid = GetWindowThreadProcessId(main, None);
            assert_ne!(tid, 0);
            GetGUIThreadInfo(tid, &mut info).unwrap();
        }
        info.hwndFocus
    };
    assert!(is_expanded(root));
    assert!(!is_expanded(docs));
    assert!(!is_expanded(images));
    assert_eq!(selected(), docs);
    assert_eq!(count(), 6);
    let before_focus = gui_focus();
    let before_events = TREE_EXPANDED.load(Ordering::SeqCst);
    let before_selections = TREE_SELECTED.load(Ordering::SeqCst);
    let elapsed = run_background_script(
        &token,
        r#"
        async function denied(p, code) {
            try { await p; } catch (e) { if (e.message.startsWith(code)) return; throw e; }
            throw Error('missing refusal: ' + code);
        }
        if (typeof app.setExpanded !== 'function') throw Error('missing setExpanded');
        const item = name => ({role:'treeitem', name, exact:true});
        const [root, docs, images, leaf] = await app.waitForAll(['工作区','文档','图片','空分类'].map(item));
        if (root.role !== 'row' || root.treeItem !== true || root.expandState !== 'expanded') throw Error('root state mismatch: ' + JSON.stringify(root));
        if (docs.expandState !== 'collapsed' || images.expandState !== 'collapsed' || leaf.expandState !== 'leaf') throw Error('initial state mismatch: ' + JSON.stringify([docs, images, leaf]));
        // 非树项、坐标、前台、安全目标及状态不明的目标都不提交。
        await denied(app.setExpanded([100,200], true), 'INVALID_TARGET');
        await denied(app.setExpanded({role:'button', name:'Push', exact:true}, true), 'INVALID_TARGET');
        await denied(app.setExpanded({role:'row', name:'item 1', exact:true}, true), 'INVALID_TARGET');
        await denied(app.setExpanded({role:'window'}, true), 'INVALID_TARGET');
        await denied(app.setExpanded({id:'103', exact:true}, true), 'SECURE_TARGET');
        await denied(app.setExpanded({role:'treeitem', name:'不存在', exact:true}, true), 'NO_MATCH');
        await denied(app.setExpanded({role:'treeitem'}, true), 'AMBIGUOUS_TARGET');
        await denied(app.setExpanded(docs, 'true'), 'setExpanded requires a boolean');
        await denied(app.setExpanded(docs, true, {mode:'foreground'}), 'Foreground input is disabled');
        await denied(app.setExpanded(leaf, true), 'UNSUPPORTED_PATTERN');
        await denied(app.setExpanded(leaf, false), 'UNSUPPORTED_PATTERN');
        const opened = await app.setExpanded(docs, true);
        if (opened.via !== 'uia-expand-collapse' || opened.submitted !== true || opened.verified !== true || opened.expanded !== true) throw Error('invalid expand receipt: ' + JSON.stringify(opened));
        if ('bounds' in opened) throw Error('receipt leaked bounds');
        const repeated = await app.setExpanded({role:'treeitem', name:'文档', exact:true}, true);
        if (repeated.via !== 'uia-expand-collapse' || repeated.submitted !== false || repeated.verified !== true || repeated.expanded !== true) throw Error('repeat expand submitted: ' + JSON.stringify(repeated));
        const [child, openedAgain, sibling] = await app.waitForAll(['设计说明','文档','图片'].map(item));
        if (child.expandState !== 'leaf') throw Error('expanded child missing: ' + JSON.stringify(child));
        if (openedAgain.expandState !== 'expanded') throw Error('expand state not read back: ' + JSON.stringify(openedAgain));
        if (sibling.expandState !== 'collapsed') throw Error('sibling changed: ' + JSON.stringify(sibling));
        if ((await app.refresh()).foreground) throw Error('fixture was activated');
    "#,
    );
    // UIA 状态之外，直接向树控件核对中间状态，防止未执行任何操作也通过最终收起检查。
    assert!(is_expanded(docs));
    assert!(!is_expanded(images));
    assert_eq!(selected(), docs);
    assert_eq!(gui_focus(), before_focus);
    let elapsed = elapsed
        + run_background_script(
            &token,
            r#"
        const closed = await app.setExpanded({role:'treeitem', name:'文档', exact:true}, false);
        if (closed.via !== 'uia-expand-collapse' || closed.submitted !== true || closed.verified !== true || closed.expanded !== false) throw Error('invalid collapse receipt: ' + JSON.stringify(closed));
        const repeatedClose = await app.setExpanded({role:'treeitem', name:'文档', exact:true}, false);
        if (repeatedClose.via !== 'uia-expand-collapse' || repeatedClose.submitted !== false || repeatedClose.verified !== true || repeatedClose.expanded !== false) throw Error('repeat collapse submitted: ' + JSON.stringify(repeatedClose));
        const collapsedAgain = await app.waitFor({role:'treeitem', name:'文档', exact:true});
        if (collapsedAgain.expandState !== 'collapsed') throw Error('collapse state not read back: ' + JSON.stringify(collapsedAgain));
        const children = await app.query({role:'treeitem', name:'设计说明', exact:true});
        if (children.length) throw Error('collapsed child still exposed');
        if ((await app.refresh()).foreground) throw Error('fixture was activated');
    "#,
        );
    assert_eq!(selected(), docs);
    assert_eq!(count(), 6);
    assert!(is_expanded(root));
    assert!(!is_expanded(docs));
    assert!(!is_expanded(images));
    // TVIS_EXPANDEDONCE 置位后，后续 TVM_EXPAND 可以不再触发 TVN_ITEMEXPANDED。
    let notifications = TREE_EXPANDED.load(Ordering::SeqCst) - before_events;
    assert!(
        (1..=2).contains(&notifications),
        "notifications={notifications}"
    );
    assert_eq!(TREE_SELECTED.load(Ordering::SeqCst), before_selections);
    assert_eq!(gui_focus(), before_focus);
    assert!(observation_id(&token).is_none());
    eprintln!("Win32 tree: {elapsed:?}, collapsed -> expanded -> collapsed, notifications={notifications}, selection unchanged, focus unchanged, captures=0");
}

#[test]
#[ignore = "requires Windows UIA; choices on this process's nonactivating fixture only"]
fn fixture_select_option() {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetDlgItem, CB_GETCURSEL, CB_GETDROPPEDSTATE, LB_GETCURSEL, LB_GETSELCOUNT,
    };
    let fixture = Fixture::spawn_mode(Layout::Choices);
    let token = fixture.register_window();
    let list_before = LIST_CHANGES.load(Ordering::SeqCst);
    let silent_before = SILENT_CHANGES.load(Ordering::SeqCst);
    let combo_before = COMBO_CHANGES.load(Ordering::SeqCst);
    let rejected_before = REVERTED_CHANGES.load(Ordering::SeqCst);
    let elapsed = run_background_script(
        &token,
        r#"
        async function denied(p, code) {
            try {await p;} catch(e) {if (e.message.startsWith(code)) return; throw e;}
            throw Error('missing refusal: '+code);
        }
        const list = {role:'list',id:'105',exact:true};
        const combo = await app.waitFor({role:'combobox',id:'109',exact:true});
        await denied(app.selectOption(combo,'重复'), 'AMBIGUOUS_TARGET');
        await denied(app.selectOption(combo,'中文选项'), 'NO_MATCH');
        await denied(app.selectOption({id:'110',exact:true},'item 29'), 'DISABLED_TARGET');
        await denied(app.selectOption({id:'111',exact:true},'item 29'), 'MULTI_SELECT_TARGET');
        await denied(app.selectOption({id:'103',exact:true},'item 29'), 'SECURE_TARGET');
        await denied(app.selectOption({id:'101',exact:true},'item 29'), 'INVALID_TARGET');
        await denied(app.selectOption({role:'list'},'item 29'), 'AMBIGUOUS_TARGET');
        await denied(app.selectOption({role:'row',name:'item 1',exact:true},'item 29'), 'INVALID_TARGET');
        async function selectOnce(target,label) {
            const first = await app.selectOption(target,label);
            const same = await app.selectOption(target,label);
            if (first.via!=='native-select-option' || !first.submitted || !first.verified || same.submitted!==false || !same.verified) throw Error('invalid selection receipt');
        }
        await selectOnce(list,'item 29');
        // 列表滚动后，滚动条的子节点和后续控件序号可能改变。只重读下拉框，不重复输入。
        const current = await app.waitFor({control:combo, enabled:true});
        await selectOnce(current,'中文选项 🌱');
        await selectOnce({role:'list',id:'113',exact:true},'中文选项 🌱');
        await denied(app.selectOption({id:'112',exact:true},'item 29'), 'READBACK_MISMATCH');
        if ((await app.refresh()).foreground) throw Error('fixture was activated');
    "#,
    );
    // SAFETY: 仅检查自建测试窗原生子控件的真实状态。
    let state = |id, msg| unsafe {
        let control = GetDlgItem(Some(as_hwnd(fixture.ready.hwnd)), id).unwrap();
        SendMessageW(control, msg, None, None).0
    };
    assert_eq!(SILENT_CHANGES.load(Ordering::SeqCst), silent_before);
    assert_eq!(state(113, LB_GETCURSEL), 1);
    assert_eq!(LIST_CHANGES.load(Ordering::SeqCst), list_before + 1);
    assert_eq!(COMBO_CHANGES.load(Ordering::SeqCst), combo_before + 1);
    assert_eq!(REVERTED_CHANGES.load(Ordering::SeqCst), rejected_before + 1);
    assert_eq!(state(112, CB_GETCURSEL), 0);
    assert_eq!(state(105, LB_GETCURSEL), 28);
    assert_eq!(state(109, CB_GETCURSEL), 2);
    assert_eq!(state(109, CB_GETDROPPEDSTATE), 0);
    assert_eq!(state(110, CB_GETCURSEL), 0);
    assert_eq!(state(111, LB_GETSELCOUNT), 0);
    assert!(observation_id(&token).is_none());
    eprintln!("Win32 choices: {elapsed:?}, list=28, combo=2, dropdown=closed, notifications=1,1, reverted=1, captures=0");
}

#[test]
#[ignore = "paired UIA benchmark; nonactivating form only, no screenshots or physical input"]
fn fixture_query_batch_benchmark() {
    use super::uia::{semantic::controls, View};
    use crate::tools::computer::targets::Query;
    window::with_thread_dpi(|| {
        let fixture = Fixture::spawn_mode(Layout::Form);
        let token = fixture.register_window();
        let cancel = CancellationToken::new();
        let filters = [
            json!({"role":"field","id":"101","exact":true}),
            json!({"role":"checkbox","name":"Preview","exact":true}),
            json!({"role":"button","name":"Push","exact":true}),
        ];
        let batch = json!({"window":token,"filters":filters});
        let inspect = || super::inspect_window_value(&token, Some(super::FIXTURE_INTENT)).unwrap();
        let full = inspect();
        assert_eq!(full["truncated"], false);
        let password = full["controls"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == "103")
            .unwrap();
        assert_eq!(password["secure"], true);
        assert!(password.get("value").is_none() && password.get("editable").is_none());
        assert_eq!(
            full["controls"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|c| c.get("value").is_some())
                .count(),
            13
        );
        let single = |filter: &Value| {
            let mut request = filter.clone();
            request["unique"] = json!(true);
            let query = Query::parse(&request).unwrap();
            let frame = inspect();
            let mut hit = query.collect(&frame).unwrap()[0].take();
            // 概览没有等待专用的重定位标记。独立用完整表核实每个预期 ID，
            // 再与按需扫描的结果逐字段比较，不能丢掉身份、内容或顺序的断言。
            let id = hit["id"].as_str().unwrap();
            assert!(!id.is_empty() && hit["secure"] == false && hit["identityTruncated"] != true);
            assert_eq!(
                frame["controls"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|c| c["id"].as_str().is_some_and(|s| s.eq_ignore_ascii_case(id)))
                    .count(),
                1
            );
            hit["canRelocate"] = json!(true);
            hit
        };
        let baseline = || Value::Array(filters.iter().map(single).collect());
        let grouped = || {
            let query = Query::parse(&batch).unwrap();
            let snapshot =
                controls(&batch, super::FIXTURE_INTENT, &cancel, View::Query(&query)).unwrap();
            query.collect(&snapshot).unwrap()
        };
        let expected = baseline();
        assert!(expected.as_array().unwrap().iter().all(Value::is_object));
        assert_eq!(grouped(), expected);
        let query = Query::parse(&batch).unwrap();
        let sliced = controls(&batch, super::FIXTURE_INTENT, &cancel, View::Query(&query)).unwrap();
        assert!(sliced.get("nodes").is_none());
        assert_eq!(sliced["controls"].as_array().unwrap().len(), filters.len());
        assert_eq!(
            sliced["controls"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|c| c.get("value").is_some())
                .count(),
            1
        );
        let mut samples = [Vec::new(), Vec::new()];
        for pair in 0..30 {
            // 交替先后，两个分支都读取真实窗口。匹配、取值或顺序不一致时直接失败。
            for arm in [pair % 2, 1 - pair % 2] {
                let start = Instant::now();
                let actual = if arm == 0 { baseline() } else { grouped() };
                samples[arm].push(start.elapsed().as_micros());
                assert_eq!(actual, expected);
            }
        }
        for (i, times) in samples.iter_mut().enumerate() {
            times.sort_unstable();
            let mode = ["sequential_full", "batch_filtered"][i];
            eprintln!(
                "{}",
                json!({"scope":"win32_form_uia", "mode":mode, "runs":times.len(),"p50_us":times[14],"p95_us":times[28],"debug":cfg!(debug_assertions)})
            );
        }
        assert!(observation_id(&token).is_none());
    });
}
