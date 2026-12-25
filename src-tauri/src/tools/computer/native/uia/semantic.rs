//! 单次 UIA 扫描内操作选中的元素，不用坐标二次命中，不跨线程、跨轮缓存 COM 对象。
use super::super::{get_entry, require_window, with_com, InputDispatch, WindowInputSpace};
use super::{
    create, err, role, scan, tree, window, IUIAutomation, IUIAutomationElement,
    IUIAutomationExpandCollapsePattern, IUIAutomationInvokePattern,
    IUIAutomationSelectionItemPattern, IUIAutomationTogglePattern, IUIAutomationValuePattern,
    Target, UIA_ExpandCollapsePatternId, UIA_InvokePatternId, UIA_SelectionItemPatternId,
    UIA_TogglePatternId, UIA_ValuePatternId, View, MAX_DEPTH,
};
use crate::config::settings::ComputerUseInputMode;
use crate::tools::computer::targets;
use serde_json::{json, Value};
use std::time::Instant;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use windows::core::BSTR;
use windows::Win32::UI::Accessibility::{ToggleState_Off, ToggleState_On};

mod choice;
mod reveal;

pub(in crate::tools::computer::native) enum Attempt {
    Done(Value),
    // 非语义调用没有快照；缺少原生模式时复用已有快照，避免再遍历一次。
    Coordinates(Option<Value>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Operation {
    Invoke,
    Toggle,
    ExpandCollapse,
    Select,
    Choose,
    Reveal,
    Write,
}

impl Operation {
    fn via(self) -> &'static str {
        match self {
            Self::Invoke => "uia-invoke",
            Self::Toggle => "uia-toggle",
            Self::ExpandCollapse => "uia-expand-collapse",
            Self::Select => "uia-select",
            Self::Choose => "native-select-option",
            Self::Reveal => "uia-scroll-item",
            Self::Write => "uia-set-value",
        }
    }
}

fn eligible(method: &str, params: &Value, mode: ComputerUseInputMode) -> bool {
    mode != ComputerUseInputMode::Foreground
        && params.get("target").is_some()
        && (matches!(
            method,
            "set_value"
                | "set_checked"
                | "set_expanded"
                | "invoke_for_status"
                | "select_option"
                | "scroll_into_view"
        ) || (method == "click"
            && params.get("button").is_none_or(|b| b == "left")
            && params.get("count").is_none_or(|n| n == 1)))
}

fn operation(method: &str, kind: &str) -> Option<Operation> {
    match (method, kind) {
        ("click" | "invoke_for_status", "button" | "link" | "menuitem") => Some(Operation::Invoke),
        ("click" | "set_checked", "checkbox") => Some(Operation::Toggle),
        ("set_expanded", "row") => Some(Operation::ExpandCollapse),
        ("click", "radio" | "tab") => Some(Operation::Select),
        ("select_option", "list" | "combobox") => Some(Operation::Choose),
        ("scroll_into_view", kind) if kind != "window" => Some(Operation::Reveal),
        ("set_value", "field" | "combobox") => Some(Operation::Write),
        _ => None,
    }
}

const STALE: &str = "STALE_TARGET: UIA target changed; inspect the selected window again";
const UNKNOWN: &str = "OUTCOME_UNKNOWN: native action submitted, result not confirmed. Inspect before considering any further input; do not repeat automatically.";

/// 不将缺失的 native HWND 当作归属证明；沿当前 UIA 父链确认选定窗口及非密码祖先。
fn validate(
    uia: &IUIAutomation,
    target: &Target,
    element: &IUIAutomationElement,
) -> Result<(), String> {
    validate_path(uia, target, element, |_, _| Ok(()))
}

// 可见性读回与其他语义动作共用实时父链校验，不用另一次全窗扫描。
fn validate_path(
    uia: &IUIAutomation,
    target: &Target,
    element: &IUIAutomationElement,
    mut visit: impl FnMut(&IUIAutomationElement, bool) -> Result<(), String>,
) -> Result<(), String> {
    // SAFETY: 仅在 with_com 所在线程上使用由该客户端取得的接口。
    unsafe {
        if !window::owned_by(target, window::hwnd(target.root_hwnd)) {
            return Err(STALE.into());
        }
        let root = uia
            .ElementFromHandle(window::hwnd(target.root_hwnd))
            .map_err(|_| STALE)?;
        let walker = uia.ControlViewWalker().map_err(err("tree walker"))?;
        let mut current = element.clone();
        let mut reached_root = false;
        for _ in 0..=MAX_DEPTH {
            if current.CurrentProcessId().map_err(|_| STALE)? as u32 != target.pid {
                return Err(STALE.into());
            }
            if current.CurrentIsPassword().map_or(true, |v| v.as_bool()) {
                return Err("SECURE_TARGET: hand off to the user".into());
            }
            reached_root = uia
                .CompareElements(&current, &root)
                .map_err(|_| STALE)?
                .as_bool();
            visit(&current, reached_root)?;
            if reached_root {
                break;
            }
            current = walker.GetParentElement(&current).map_err(|_| STALE)?;
        }
        if !reached_root
            || element.CurrentControlType().map_err(|_| STALE)?
                != element.CachedControlType().map_err(|_| STALE)?
            || element.CurrentAutomationId().map_err(|_| STALE)?
                != element.CachedAutomationId().map_err(|_| STALE)?
            || element.CurrentName().map_err(|_| STALE)?
                != element.CachedName().map_err(|_| STALE)?
        {
            return Err(STALE.into());
        }
        if !element.CurrentIsEnabled().is_ok_and(|v| v.as_bool()) {
            return Err("DISABLED_TARGET: control is disabled".into());
        }
    }
    Ok(())
}

/// 所有原生写入只有一个提交点；读回失败、取消和提供方报错均不能进入后备输入路径。
fn perform(
    dispatch: &InputDispatch,
    op: Operation,
    send: impl FnOnce() -> windows::core::Result<()>,
    mut read: impl FnMut() -> Option<bool>,
) -> Result<Attempt, String> {
    dispatch.commit()?;
    send().map_err(|_| UNKNOWN)?;
    let mut verified = false;
    if op != Operation::Invoke {
        let delays: &[u64] = if matches!(op, Operation::Reveal | Operation::ExpandCollapse) {
            &[0, 15, 35, 70, 120, 200, 280]
        } else {
            &[0, 15, 35, 70]
        };
        for &delay in delays {
            if dispatch.is_cancelled() {
                return Err(UNKNOWN.into());
            }
            if delay > 0 {
                std::thread::sleep(std::time::Duration::from_millis(delay));
            }
            if dispatch.is_cancelled() {
                return Err(UNKNOWN.into());
            }
            let matches = read().ok_or(UNKNOWN)?;
            if dispatch.is_cancelled() {
                return Err(UNKNOWN.into());
            }
            if matches {
                verified = true;
                break;
            }
        }
        if !verified {
            return Err("READBACK_MISMATCH: native action submitted but control state differs. Inspect before proceeding; do not repeat automatically.".into());
        }
    }
    Ok(Attempt::Done(
        json!({"ok":true,"via":op.via(),"submitted":true,"verified":verified}),
    ))
}

// 状态已经满足时不触发 Toggle；三态控件无法确定下一状态时不猜测、不循环点击。
fn set_checked(
    dispatch: &InputDispatch,
    before: Option<bool>,
    requested: bool,
    send: impl FnOnce() -> windows::core::Result<()>,
    read: impl FnMut() -> Option<bool>,
) -> Result<Attempt, String> {
    let before = before.ok_or("INDETERMINATE_TARGET: checkbox is not in a binary state")?;
    set_binary(dispatch, Operation::Toggle, before, requested, send, read)
}

fn set_binary(
    dispatch: &InputDispatch,
    op: Operation,
    before: bool,
    requested: bool,
    send: impl FnOnce() -> windows::core::Result<()>,
    mut read: impl FnMut() -> Option<bool>,
) -> Result<Attempt, String> {
    if dispatch.is_cancelled() {
        return Err("cancelled".into());
    }
    let key = match op {
        Operation::Toggle => "checked",
        Operation::ExpandCollapse => "expanded",
        _ => unreachable!(),
    };
    let mut receipt = if before == requested {
        json!({"ok":true, "via":op.via(), "submitted":false, "verified":true})
    } else {
        let Attempt::Done(receipt) =
            perform(dispatch, op, send, || read().map(|v| v == requested))?
        else {
            return Err(UNKNOWN.into());
        };
        receipt
    };
    receipt[key] = json!(requested);
    Ok(Attempt::Done(receipt))
}

// 前置检查和按钮定位必须来自同一个锁内快照。状态已经存在或无法证明不存在时不发送。
fn check_new_status(snapshot: &Value, status: &Value) -> Result<(), String> {
    let name = status
        .as_str()
        .map(str::trim)
        .filter(|s| {
            !s.is_empty() && !s.contains('\0') && s.chars().count() <= super::MAX_NAME_CHARS
        })
        .ok_or("INVALID_SELECTOR: expected a non-empty status label of at most 200 characters")?;
    if snapshot["truncated"] != false {
        return Err("INCOMPLETE_SNAPSHOT: cannot check the previous status; no click sent".into());
    }
    if targets::has_status(snapshot, name)? {
        return Err("STATUS_ALREADY_PRESENT: status was visible before the action; no click sent. Inspect the result instead of retrying.".into());
    }
    Ok(())
}

/// 快照及其 COM 对象仅在这次调用内配对，读写两条路径共享同一坐标系。
pub(in crate::tools::computer::native) fn controls(
    params: &Value,
    intent: Uuid,
    cancel: &CancellationToken,
    view: View<'_>,
) -> Result<Value, String> {
    let token = require_window(params)?;
    let entry = get_entry(&token)?;
    let space = WindowInputSpace::for_entry(&entry, Some(intent))?;
    let dims = space.dims();
    with_com(|| {
        let mut snapshot = scan(
            &create()?,
            &entry.target.content(),
            space.bounds,
            dims,
            view,
            None,
            Some(cancel),
        )?;
        snapshot["window"] = json!(token);
        snapshot["width"] = json!(dims[0]);
        snapshot["height"] = json!(dims[1]);
        Ok(snapshot)
    })
}

pub(in crate::tools::computer::native) fn attempt(
    method: &str,
    params: &Value,
    mode: ComputerUseInputMode,
    intent: Uuid,
    cancel: &CancellationToken,
    deadline: Instant,
) -> Result<Attempt, String> {
    let option = if method == "select_option" {
        if !eligible(method, params, mode) {
            return Err("INVALID_TARGET: selectOption requires a semantic control and auto or background mode".into());
        }
        Some(choice::label(&params["label"])?)
    } else {
        None
    };
    if method == "set_expanded"
        && (!eligible(method, params, mode)
            || !params["target"].is_object()
            || !params["expanded"].is_boolean())
    {
        return Err("INVALID_TARGET: setExpanded requires a tree item, boolean state and auto or background mode".into());
    }
    if method == "scroll_into_view"
        && (!eligible(method, params, mode) || !params["target"].is_object())
    {
        return Err("INVALID_TARGET: scrollIntoView requires a semantic control and auto or background mode".into());
    }
    if method == "invoke_for_status" && !eligible(method, params, mode) {
        return Err(
            "INVALID_TARGET: clickAndWait requires a semantic control and auto or background mode"
                .into(),
        );
    }
    if method == "set_checked"
        && (!eligible(method, params, mode) || !params["checked"].is_boolean())
    {
        return Err("INVALID_TARGET: setChecked requires a semantic control, boolean state and auto or background mode".into());
    }
    if !eligible(method, params, mode) {
        return Ok(Attempt::Coordinates(None));
    }
    let token = require_window(params)?;
    let entry = get_entry(&token)?;
    let space = WindowInputSpace::for_entry(&entry, Some(intent))?;
    let bounds = space.bounds;
    let dims = space.dims();
    let target = entry.target.content();
    with_com(|| {
        let uia = create()?;
        let mut elements = std::collections::HashMap::new();
        let mut snapshot = scan(
            &uia,
            &target,
            bounds,
            dims,
            View::Action(params),
            Some(&mut elements),
            Some(cancel),
        )?;
        snapshot["window"] = json!(token);
        snapshot["width"] = json!(dims[0]);
        snapshot["height"] = json!(dims[1]);
        let dispatch =
            InputDispatch::new(cancel.clone(), None, Some(intent)).with_deadline(deadline);
        if dispatch.is_cancelled() {
            return Err("cancelled or timed out".into());
        }
        let control = targets::selected_control(&snapshot, &token, &params["target"])?;
        let index = control["index"].as_u64().ok_or(STALE)? as usize;
        // 候选列表是稀疏的，不能把候选的顺序当成原 UIA 遍历的序号。
        let element = elements.get(&index).ok_or(STALE)?;
        let kind = control["role"].as_str().ok_or(STALE)?;
        if snapshot["controls"].as_array().map(Vec::len) != Some(elements.len())
            || role(unsafe { element.CachedControlType() }.map_err(|_| STALE)?.0) != kind
        {
            return Err(STALE.into());
        }
        let check_window = || {
            if window::validate_target(&entry.target)?.bounds != bounds {
                return Err(STALE.into());
            }
            if dispatch.is_cancelled() {
                return Err("cancelled or timed out".into());
            }
            Ok(())
        };
        let guard = || {
            check_window()?;
            if method == "set_expanded" {
                let mut first = true;
                validate_path(&uia, &target, element, |_, root| {
                    if first && root {
                        return Err(
                            "INVALID_TARGET: setExpanded requires a tree item inside the window"
                                .into(),
                        );
                    }
                    first = false;
                    Ok(())
                })?;
            } else {
                validate(&uia, &target, element)?;
            }
            if dispatch.is_cancelled() {
                return Err("cancelled or timed out".into());
            }
            Ok(())
        };
        let op = operation(method, kind);
        if option.is_some() && op != Some(Operation::Choose) {
            return Err("INVALID_TARGET: selectOption requires a list or combobox".into());
        }
        if method == "scroll_into_view" && op != Some(Operation::Reveal) {
            return Err(
                "INVALID_TARGET: scrollIntoView requires a control inside the window".into(),
            );
        }
        if method == "invoke_for_status" {
            if op != Some(Operation::Invoke) {
                return Err(
                    "INVALID_TARGET: clickAndWait requires a button, link or menu item".into(),
                );
            }
            check_new_status(&snapshot, &params["status"])?;
        }
        if method == "set_expanded"
            && (op != Some(Operation::ExpandCollapse) || control["treeItem"] != true)
        {
            return Err("INVALID_TARGET: setExpanded requires a tree item".into());
        }
        if method == "set_checked" && op != Some(Operation::Toggle) {
            return Err("INVALID_TARGET: setChecked requires a checkbox".into());
        }
        if method == "set_value" && op.is_none() {
            return Err("INVALID_TARGET: setValue requires a field or combobox".into());
        }
        let Some(op) = op else {
            return Ok(Attempt::Coordinates(Some(snapshot)));
        };
        // SAFETY: 接口只在扫描线程使用，提交前和每次状态读回前复核窗口与控件。
        unsafe {
            match op {
                Operation::Invoke => {
                    if let Ok(p) = element
                        .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                    {
                        guard()?;
                        return perform(&dispatch, op, || p.Invoke(), || None);
                    }
                    if method == "invoke_for_status" {
                        return Err(
                            "UNSUPPORTED_PATTERN: clickAndWait requires InvokePattern".into()
                        );
                    }
                }
                Operation::Toggle => {
                    if let Ok(p) = element
                        .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                    {
                        let state = || {
                            let current = p.CurrentToggleState().ok()?;
                            if current == ToggleState_On {
                                Some(true)
                            } else if current == ToggleState_Off {
                                Some(false)
                            } else {
                                None
                            }
                        };
                        guard()?;
                        if method == "set_checked" {
                            let wanted = params["checked"]
                                .as_bool()
                                .ok_or("setChecked requires a boolean")?;
                            return set_checked(
                                &dispatch,
                                state(),
                                wanted,
                                || p.Toggle(),
                                || {
                                    guard().ok()?;
                                    state()
                                },
                            );
                        }
                        let before = p.CurrentToggleState().map_err(err("toggle state"))?;
                        return perform(
                            &dispatch,
                            op,
                            || p.Toggle(),
                            || {
                                guard().ok()?;
                                let now = p.CurrentToggleState().ok()?;
                                Some(
                                    now != before
                                        && (now == ToggleState_On || now == ToggleState_Off),
                                )
                            },
                        );
                    }
                    if method == "set_checked" {
                        return Err(
                            "UNSUPPORTED_PATTERN: checkbox does not expose TogglePattern".into(),
                        );
                    }
                }
                Operation::ExpandCollapse => {
                    let wanted = params["expanded"].as_bool().ok_or(STALE)?;
                    let pattern = element
                        .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                            UIA_ExpandCollapsePatternId,
                        )
                        .map_err(|_| tree::UNSUPPORTED)?;
                    let state = || {
                        tree::binary(
                            pattern
                                .CurrentExpandCollapseState()
                                .map_err(|_| tree::UNSUPPORTED)?,
                        )
                    };
                    guard()?;
                    return set_binary(
                        &dispatch,
                        op,
                        state()?,
                        wanted,
                        || {
                            if wanted {
                                pattern.Expand()
                            } else {
                                pattern.Collapse()
                            }
                        },
                        || {
                            guard().ok()?;
                            state().ok()
                        },
                    );
                }
                Operation::Choose => {
                    return choice::select(
                        &uia,
                        &target,
                        element,
                        option.ok_or(STALE)?,
                        &dispatch,
                        guard,
                    );
                }
                Operation::Reveal => {
                    return reveal::reveal(
                        &uia,
                        &target,
                        element,
                        bounds,
                        entry.target.webview.is_some(),
                        &dispatch,
                        check_window,
                    );
                }
                Operation::Select => {
                    if let Ok(p) = element.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                        UIA_SelectionItemPatternId,
                    ) {
                        guard()?;
                        return perform(
                            &dispatch,
                            op,
                            || p.Select(),
                            || {
                                guard().ok()?;
                                Some(p.CurrentIsSelected().ok()?.as_bool())
                            },
                        );
                    }
                }
                Operation::Write => {
                    let p = element
                        .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                        .map_err(|_| {
                            "UNSUPPORTED_PATTERN: target has no usable UIA ValuePattern"
                        })?;
                    if !p.CurrentIsReadOnly().is_ok_and(|v| !v.as_bool()) {
                        return Err("READ_ONLY: control is not writable".into());
                    }
                    let value = params["value"].as_str().ok_or("set_value requires text")?;
                    if value.contains('\0') {
                        return Err("Invalid NUL in text".into());
                    }
                    let wanted = BSTR::from(value);
                    guard()?;
                    // 框架可能在每次 SetValue 时触发脚本或校验。相同的值无需再次写入。
                    if p.CurrentValue().is_ok_and(|current| current == wanted) {
                        if dispatch.is_cancelled() {
                            return Err("cancelled".into());
                        }
                        return Ok(Attempt::Done(
                            json!({"ok":true, "via":op.via(),"submitted":false,"verified":true}),
                        ));
                    }
                    guard()?;
                    return perform(
                        &dispatch,
                        op,
                        || p.SetValue(&wanted),
                        || {
                            guard().ok()?;
                            Some(p.CurrentValue().ok()? == wanted)
                        },
                    );
                }
            }
        }
        guard()?;
        Ok(Attempt::Coordinates(Some(snapshot)))
    })
}

#[cfg(test)]
mod tests;
