//! 标准 ListBox 的 UIA Select 可能只改变选中项，不通知父窗口；收起的 ComboBox
//! 也不一定可见选项。按原生样式选择消息，用 MSAA 读 BSTR，避免无长度上限的文本缓冲区。
use super::{
    agree, choose, window, Attempt, IUIAutomationElement, InputDispatch, Options, Target, DISABLED,
    INCOMPLETE, MAX_LOCATOR_NODES, MULTIPLE, SECURE, STALE, UNSUPPORTED,
};
use crate::tools::computer::native::input::send_sync;
use windows::core::{Interface, BSTR};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Variant::{VARIANT, VT_I4};
use windows::Win32::UI::Accessibility::{
    AccessibleObjectFromWindow, IAccessible, UIA_ComboBoxControlTypeId, UIA_ListControlTypeId,
    WindowFromAccessibleObject, ROLE_SYSTEM_LIST, ROLE_SYSTEM_LISTITEM,
};
use windows::Win32::UI::Controls::{GetComboBoxInfo, COMBOBOXINFO, STATE_SYSTEM_UNAVAILABLE};
use windows::Win32::UI::WindowsAndMessaging::{
    GetDlgCtrlID, GetDlgItem, GetParent, GetWindowLongPtrW, GetWindowThreadProcessId,
    CBN_SELCHANGE, CBS_DROPDOWNLIST, CBS_OWNERDRAWFIXED, CBS_OWNERDRAWVARIABLE, CB_GETCOUNT,
    CB_GETCURSEL, CB_GETDROPPEDSTATE, CB_SETCURSEL, GWL_STYLE, LBN_SELCHANGE, LBS_EXTENDEDSEL,
    LBS_MULTIPLESEL, LBS_NODATA, LBS_NOSEL, LBS_NOTIFY, LBS_OWNERDRAWFIXED, LBS_OWNERDRAWVARIABLE,
    LB_ERR, LB_GETCOUNT, LB_GETCURSEL, LB_SETCURSEL, OBJID_CLIENT, STATE_SYSTEM_EXTSELECTABLE,
    STATE_SYSTEM_MULTISELECTABLE, STATE_SYSTEM_PROTECTED, STATE_SYSTEM_SELECTABLE,
    STATE_SYSTEM_SELECTED, WM_COMMAND,
};

#[derive(PartialEq)]
struct Binding {
    parent: HWND,
    id: u16,
    list: HWND,
    count: usize,
    get: u32,
    set: u32,
    notify: Option<u32>,
}

// LB_SETCURSEL 只约定 LB_ERR 表示出错，不保证成功返回选中序号。两者均需读回。
fn accepted(message: u32, result: usize, index: usize) -> bool {
    match message {
        LB_SETCURSEL => result as i32 != LB_ERR,
        CB_SETCURSEL => result == index,
        _ => false,
    }
}

// UIA 曾在 LBS_MULTIPLESEL 上错误报告 CanSelectMultiple=false，原生样式优先。
fn list_notification(style: i32) -> Result<Option<u32>, String> {
    if style & (LBS_EXTENDEDSEL | LBS_MULTIPLESEL) != 0 {
        return Err(MULTIPLE.into());
    }
    if style == 0
        || style & (LBS_NOSEL | LBS_NODATA | LBS_OWNERDRAWFIXED | LBS_OWNERDRAWVARIABLE) != 0
    {
        return Err(UNSUPPORTED.into());
    }
    Ok((style & LBS_NOTIFY != 0).then_some(LBN_SELCHANGE))
}

fn combo_list(target: &Target, h: HWND, style: i32) -> Result<HWND, String> {
    if style & (CBS_DROPDOWNLIST | CBS_OWNERDRAWFIXED | CBS_OWNERDRAWVARIABLE) != CBS_DROPDOWNLIST {
        return Err(UNSUPPORTED.into());
    }
    // SAFETY: 隐藏列表不是普通子控件，只信任系统返回的关联句柄，并核对进程和线程。
    unsafe {
        let mut info = COMBOBOXINFO {
            cbSize: std::mem::size_of::<COMBOBOXINFO>() as u32,
            ..Default::default()
        };
        GetComboBoxInfo(h, &mut info).map_err(|_| UNSUPPORTED)?;
        let list = info.hwndList;
        if info.hwndCombo != h
            || window::pid_of(list) != target.pid
            || !window::class_name(list).eq_ignore_ascii_case("ComboLBox")
            || GetWindowThreadProcessId(list, None) != GetWindowThreadProcessId(h, None)
        {
            return Err(STALE.into());
        }
        if send_sync(h, CB_GETDROPPEDSTATE, 0, 0, "dropdown state")? != 0 {
            return Err(UNSUPPORTED.into());
        }
        Ok(list)
    }
}

fn bind(target: &Target, element: &IUIAutomationElement, h: HWND) -> Result<Binding, String> {
    // SAFETY: 仅核对已绑定的原生控件、父窗口及消息接收方。
    unsafe {
        if !window::owned_by(target, h)
            || element.CurrentNativeWindowHandle().map_err(|_| STALE)? != h
        {
            return Err(STALE.into());
        }
        let style = GetWindowLongPtrW(h, GWL_STYLE) as i32;
        let class = window::class_name(h);
        let kind = element.CachedControlType().map_err(|_| STALE)?;
        let (list, count_msg, get, set, notify) =
            if kind == UIA_ListControlTypeId && class.eq_ignore_ascii_case("ListBox") {
                (
                    h,
                    LB_GETCOUNT,
                    LB_GETCURSEL,
                    LB_SETCURSEL,
                    list_notification(style)?,
                )
            } else if kind == UIA_ComboBoxControlTypeId && class.eq_ignore_ascii_case("ComboBox") {
                (
                    combo_list(target, h, style)?,
                    CB_GETCOUNT,
                    CB_GETCURSEL,
                    CB_SETCURSEL,
                    Some(CBN_SELCHANGE),
                )
            } else {
                return Err(STALE.into());
            };
        let parent = GetParent(h).map_err(|_| STALE)?;
        let id = u16::try_from(GetDlgCtrlID(h)).map_err(|_| UNSUPPORTED)?;
        if !window::owned_by(target, parent)
            || GetDlgItem(Some(parent), i32::from(id)).ok() != Some(h)
        {
            return Err(STALE.into());
        }
        let count = send_sync(h, count_msg, 0, 0, "option count")?;
        if count > MAX_LOCATOR_NODES {
            return Err(INCOMPLETE.into());
        }
        Ok(Binding {
            parent,
            id,
            list,
            count,
            get,
            set,
            notify,
        })
    }
}

fn accessible(list: HWND) -> Result<IAccessible, String> {
    let mut raw = std::ptr::null_mut();
    // SAFETY: 成功时接口指针对应明确请求的 IID，非空后仅接管一次引用，且不跨出 COM 线程。
    unsafe {
        AccessibleObjectFromWindow(list, OBJID_CLIENT.0 as u32, &IAccessible::IID, &mut raw)
            .map_err(|_| UNSUPPORTED)?;
        if raw.is_null() {
            return Err(UNSUPPORTED.into());
        }
        let acc = IAccessible::from_raw(raw);
        let mut actual = HWND::default();
        WindowFromAccessibleObject(&acc, Some(&mut actual)).map_err(|_| UNSUPPORTED)?;
        if actual != list {
            return Err(STALE.into());
        }
        Ok(acc)
    }
}

fn number(field: windows::core::Result<VARIANT>) -> Result<u32, String> {
    let value = field.map_err(|_| INCOMPLETE)?;
    if value.vt() != VT_I4 {
        return Err(INCOMPLETE.into());
    }
    u32::try_from(&value).map_err(|_| INCOMPLETE.into())
}

fn check(acc: &IAccessible, id: &VARIANT, role: u32) -> Result<u32, String> {
    // SAFETY: 仅读已绑定的标准列表及其一基子项，不取受保护项的名称。
    unsafe {
        if number(acc.get_accRole(id))? != role {
            return Err(UNSUPPORTED.into());
        }
        let state = number(acc.get_accState(id))?;
        if state & STATE_SYSTEM_PROTECTED != 0 {
            return Err(SECURE.into());
        }
        Ok(state)
    }
}

fn item(acc: &IAccessible, index: usize) -> Result<(BSTR, u32), String> {
    // Win32 选中序号从 0 开始，MSAA 的 0 表示列表自身。
    let id = VARIANT::from(index as i32 + 1);
    let state = check(acc, &id, ROLE_SYSTEM_LISTITEM)?;
    // SAFETY: 只读取受限范围内、核对过角色和保护状态的子项。
    let name = unsafe { acc.get_accName(&id) }.map_err(|_| INCOMPLETE)?;
    Ok((name, state))
}

pub(super) fn select(
    target: &Target,
    element: &IUIAutomationElement,
    h: HWND,
    label: &str,
    dispatch: &InputDispatch,
    guard: impl Fn() -> Result<(), String>,
) -> Result<Attempt, String> {
    let binding = bind(target, element, h)?;
    let list = accessible(binding.list)?;
    let flags = check(&list, &VARIANT::from(0i32), ROLE_SYSTEM_LIST)?;
    if flags & (STATE_SYSTEM_MULTISELECTABLE | STATE_SYSTEM_EXTSELECTABLE) != 0 {
        return Err(MULTIPLE.into());
    }
    if flags & STATE_SYSTEM_UNAVAILABLE.0 != 0 {
        return Err(DISABLED.into());
    }
    // SAFETY: 同时核对系统计数与辅助功能接口的计数，不用部分枚举证明唯一。
    if unsafe { list.accChildCount() }.map_err(|_| INCOMPLETE)? as usize != binding.count {
        return Err(INCOMPLETE.into());
    }
    let mut options = Options::new(label);
    for index in 0..binding.count {
        if dispatch.is_cancelled() {
            return Err("cancelled".into());
        }
        options.add(item(&list, index)?.0, index)?;
    }
    let index = options.unique()?;
    let wanted = BSTR::from(label);
    let state = || -> Result<bool, String> {
        guard()?;
        if bind(target, element, h)? != binding {
            return Err(STALE.into());
        }
        let (name, flags) = item(&list, index)?;
        if name != wanted {
            return Err(STALE.into());
        }
        if flags & STATE_SYSTEM_UNAVAILABLE.0 != 0 || flags & STATE_SYSTEM_SELECTABLE == 0 {
            return Err(DISABLED.into());
        }
        let current = send_sync(h, binding.get, 0, 0, "selected option")?;
        if current >= binding.count && current as i32 != -1 {
            return Err(STALE.into());
        }
        agree(flags & STATE_SYSTEM_SELECTED != 0, current == index)
    };
    let before = state()?;
    guard()?;
    choose(
        dispatch,
        before,
        || {
            // LB/CB_SETCURSEL 不发送变更通知。确认选中后仅按控件样式通知原父窗口一次；
            // 任一步报错或目标消失都视为已经提交，不再发送输入或通知。
            let failed = |_: String| windows::core::Error::empty();
            let result = send_sync(h, binding.set, index, 0, "select option").map_err(failed)?;
            if !accepted(binding.set, result, index) || !state().map_err(failed)? {
                return Err(windows::core::Error::empty());
            }
            let Some(notification) = binding.notify else {
                return Ok(());
            };
            guard().map_err(failed)?;
            let command = usize::from(binding.id) | ((notification as usize) << 16);
            send_sync(
                binding.parent,
                WM_COMMAND,
                command,
                h.0 as isize,
                "selection change",
            )
            .map_err(failed)?;
            Ok(())
        },
        || state().ok(),
    )
}

#[test]
fn native_selection_results_are_not_interchangeable() {
    assert!(accepted(LB_SETCURSEL, 0, 28));
    assert!(!accepted(LB_SETCURSEL, LB_ERR as usize, 28));
    assert!(!accepted(CB_SETCURSEL, 0, 2));
    assert!(accepted(CB_SETCURSEL, 2, 2));
}

#[test]
fn list_style_controls_notification_and_multi_select_refusal() {
    use windows::Win32::UI::WindowsAndMessaging::WS_CHILD;
    let base = WS_CHILD.0 as i32;
    assert_eq!(list_notification(base).unwrap(), None);
    assert_eq!(
        list_notification(base | LBS_NOTIFY).unwrap(),
        Some(LBN_SELCHANGE)
    );
    for style in [LBS_MULTIPLESEL, LBS_EXTENDEDSEL] {
        assert_eq!(
            list_notification(base | style | LBS_NOTIFY).unwrap_err(),
            MULTIPLE
        );
    }
    for style in [
        LBS_NOSEL,
        LBS_NODATA,
        LBS_OWNERDRAWVARIABLE,
        LBS_OWNERDRAWFIXED,
    ] {
        assert_eq!(list_notification(base | style).unwrap_err(), UNSUPPORTED);
    }
}
