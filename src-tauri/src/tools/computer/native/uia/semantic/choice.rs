//! 按可访问名称精确选择。只枚举已锁定控件的选项，不展开弹层、不模拟键鼠。
use super::super::{children_of, MAX_LOCATOR_NODES, MAX_NAME_CHARS};
use super::{perform, validate, window, Attempt, InputDispatch, Operation, Target, STALE};
use serde_json::{json, Value};
use windows::core::{Interface, BSTR};
use windows::Win32::UI::Accessibility::{
    IUIAutomation, IUIAutomationElement, IUIAutomationElement4, IUIAutomationItemContainerPattern,
    IUIAutomationSelectionItemPattern, IUIAutomationSelectionPattern, UIA_ComboBoxControlTypeId,
    UIA_ItemContainerPatternId, UIA_ListControlTypeId, UIA_ListItemControlTypeId,
    UIA_ScrollBarControlTypeId, UIA_SelectionItemPatternId, UIA_SelectionPatternId,
};
mod standard;

const UNSUPPORTED: &str =
    "UNSUPPORTED_PATTERN: cannot identify a complete single-choice list for this control";
const INCOMPLETE: &str = "INCOMPLETE_SNAPSHOT: could not inspect all options; no selection sent";
const MULTIPLE: &str = "MULTI_SELECT_TARGET: selectOption cannot replace a multi-selection";
const DISABLED: &str = "DISABLED_TARGET: option is disabled";
const AMBIGUOUS: &str =
    "AMBIGUOUS_TARGET: multiple options have this exact label; no selection sent";
const ABSENT: &str = "NO_MATCH: no option has this exact label";
const SECURE: &str = "SECURE_TARGET: hand off to the user";

pub(super) fn label(value: &Value) -> Result<&str, String> {
    value
        .as_str()
        .filter(|s| {
            !s.trim().is_empty() && !s.contains('\0') && s.chars().count() <= MAX_NAME_CHARS
        })
        .ok_or_else(|| {
            "INVALID_SELECTOR: expected an exact option label of 1 to 200 characters".into()
        })
}

// 直接比较完整 UTF-16，不用概览里的截短文本，也不通过启用状态过滤同名项。
struct Options<T> {
    wanted: BSTR,
    found: Option<T>,
    count: usize,
}

impl<T> Options<T> {
    fn new(label: &str) -> Self {
        Self {
            wanted: BSTR::from(label),
            found: None,
            count: 0,
        }
    }

    fn add(&mut self, name: BSTR, item: T) -> Result<(), String> {
        if self.count >= MAX_LOCATOR_NODES {
            return Err(INCOMPLETE.into());
        }
        self.count += 1;
        if name == self.wanted && self.found.replace(item).is_some() {
            return Err(AMBIGUOUS.into());
        }
        Ok(())
    }

    fn unique(self) -> Result<T, String> {
        if self.count == 0 {
            return Err(UNSUPPORTED.into());
        }
        self.found.ok_or_else(|| ABSENT.into())
    }
}

fn choose(
    dispatch: &InputDispatch,
    before: bool,
    send: impl FnOnce() -> windows::core::Result<()>,
    read: impl FnMut() -> Option<bool>,
) -> Result<Attempt, String> {
    if dispatch.is_cancelled() {
        return Err("cancelled".into());
    }
    if before {
        return Ok(Attempt::Done(
            json!({"ok":true,"via":Operation::Choose.via(),"submitted":false,"verified":true}),
        ));
    }
    perform(dispatch, Operation::Choose, send, read)
}

fn children<'a>(
    container: &IUIAutomationElement,
    pid: u32,
    dispatch: &'a InputDispatch,
) -> Result<impl Iterator<Item = Result<IUIAutomationElement, String>> + 'a, String> {
    let nodes = children_of(container).map_err(|_| INCOMPLETE)?;
    Ok(nodes.enumerate().map(move |(index, child)| {
        if dispatch.is_cancelled() {
            return Err("cancelled".into());
        }
        if index >= MAX_LOCATOR_NODES {
            return Err(INCOMPLETE.into());
        }
        let child = child.map_err(|_| INCOMPLETE)?;
        // SAFETY: 只读这次 UIA 定位的缓存，先确认进程和密码边界。
        unsafe {
            if child.CachedProcessId().map_err(|_| INCOMPLETE)? as u32 != pid {
                return Err(STALE.into());
            }
            if child.CachedIsPassword().map_err(|_| INCOMPLETE)?.as_bool() {
                return Err(SECURE.into());
            }
        }
        Ok(child)
    }))
}

fn find_item(
    list: &IUIAutomationElement,
    pid: u32,
    label: &str,
    dispatch: &InputDispatch,
) -> Result<IUIAutomationElement, String> {
    let mut options = Options::new(label);
    // SAFETY: 只枚举直属列表项，不把树节点、嵌套列表或其他可点击对象当作备选项。
    unsafe {
        if list
            .GetCurrentPatternAs::<IUIAutomationItemContainerPattern>(UIA_ItemContainerPatternId)
            .is_ok()
        {
            return Err(INCOMPLETE.into());
        }
        for child in children(list, pid, dispatch)? {
            let child = child?;
            let kind = child.CachedControlType().map_err(|_| INCOMPLETE)?;
            if kind == UIA_ScrollBarControlTypeId {
                continue;
            }
            if kind != UIA_ListItemControlTypeId {
                return Err(UNSUPPORTED.into());
            }
            options.add(child.CachedName().map_err(|_| INCOMPLETE)?, child)?;
        }
        let count = options.count;
        let item = options.unique()?;
        if !item.CachedIsEnabled().map_err(|_| INCOMPLETE)?.as_bool() {
            return Err(DISABLED.into());
        }
        if let Ok(v4) = item.cast::<IUIAutomationElement4>() {
            let size = v4.CurrentSizeOfSet().map_err(|_| INCOMPLETE)?;
            if size != 0 && usize::try_from(size) != Ok(count) {
                return Err(INCOMPLETE.into());
            }
        }
        Ok(item)
    }
}

fn single_list(
    list: &IUIAutomationElement,
    target: &Target,
    selection: &IUIAutomationSelectionPattern,
) -> Result<(), String> {
    // SAFETY: 只读已绑定的窗口子控件。没有 HWND 的网页列表仍须通过 UIA 父链和容器验证。
    unsafe {
        if selection
            .CurrentCanSelectMultiple()
            .map_err(|_| UNSUPPORTED)?
            .as_bool()
        {
            return Err(MULTIPLE.into());
        }
        let h = list.CurrentNativeWindowHandle().map_err(|_| STALE)?;
        if !h.is_invalid() {
            if !window::owned_by(target, h) {
                return Err(STALE.into());
            }
            // 标准 ListBox 只能从自身的原生路径操作，不能用复合控件绕过其样式与通知检查。
            if window::class_name(h).eq_ignore_ascii_case("ListBox") {
                return Err(UNSUPPORTED.into());
            }
        }
    }
    Ok(())
}

fn agree(selected: bool, current: bool) -> Result<bool, String> {
    if selected != current {
        return Err(STALE.into());
    }
    Ok(selected)
}

pub(super) fn select(
    uia: &IUIAutomation,
    target: &Target,
    element: &IUIAutomationElement,
    label: &str,
    dispatch: &InputDispatch,
    guard: impl Fn() -> Result<(), String>,
) -> Result<Attempt, String> {
    guard()?;
    // SAFETY: 接口均在本次 COM 工作线程内使用；目标容器、选项和实时父链都须一致。
    unsafe {
        let combo = element.CachedControlType().map_err(|_| STALE)? == UIA_ComboBoxControlTypeId;
        let h = element.CurrentNativeWindowHandle().map_err(|_| STALE)?;
        if !h.is_invalid() {
            if !window::owned_by(target, h) {
                return Err(STALE.into());
            }
            let class = window::class_name(h);
            if class.eq_ignore_ascii_case("ComboBox") || class.eq_ignore_ascii_case("ListBox") {
                let native = uia.ElementFromHandle(h).map_err(|_| STALE)?;
                if !uia
                    .CompareElements(&native, element)
                    .map_err(|_| STALE)?
                    .as_bool()
                {
                    return Err(STALE.into());
                }
                return standard::select(target, element, h, label, dispatch, guard);
            }
        }
        let list = if combo {
            let mut list = None;
            for child in children(element, target.pid, dispatch)? {
                let child = child?;
                if child.CachedControlType().map_err(|_| INCOMPLETE)? == UIA_ListControlTypeId
                    && list.replace(child).is_some()
                {
                    return Err(UNSUPPORTED.into());
                }
            }
            list.ok_or(UNSUPPORTED)?
        } else {
            element.clone()
        };
        let selection = list
            .GetCurrentPatternAs::<IUIAutomationSelectionPattern>(UIA_SelectionPatternId)
            .map_err(|_| UNSUPPORTED)?;
        single_list(&list, target, &selection)?;
        let item = find_item(&list, target.pid, label, dispatch)?;
        let p = item
            .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
            .map_err(|_| UNSUPPORTED)?;
        let state = || -> Result<bool, String> {
            if combo {
                validate(uia, target, &list)?;
                let parent = uia
                    .ControlViewWalker()
                    .and_then(|w| w.GetParentElement(&list))
                    .map_err(|_| STALE)?;
                if !uia
                    .CompareElements(&parent, element)
                    .map_err(|_| STALE)?
                    .as_bool()
                {
                    return Err(STALE.into());
                }
            }
            validate(uia, target, &item)?;
            single_list(&list, target, &selection)?;
            let parent = p.CurrentSelectionContainer().map_err(|_| UNSUPPORTED)?;
            if !uia
                .CompareElements(&parent, &list)
                .map_err(|_| STALE)?
                .as_bool()
            {
                return Err(STALE.into());
            }
            let selected = p.CurrentIsSelected().map_err(|_| UNSUPPORTED)?.as_bool();
            let all = selection.GetCurrentSelection().map_err(|_| UNSUPPORTED)?;
            let current = match all.Length().map_err(|_| UNSUPPORTED)? {
                0 => false,
                1 => uia
                    .CompareElements(&all.GetElement(0).map_err(|_| STALE)?, &item)
                    .map_err(|_| STALE)?
                    .as_bool(),
                _ => return Err(MULTIPLE.into()),
            };
            guard()?;
            agree(selected, current)
        };
        choose(dispatch, state()?, || p.Select(), || state().ok())
    }
}

#[cfg(test)]
mod tests;
