// Adapted from Freefall `clients/windows/src/win/ax.rs` and `uia.rs`
// (https://github.com/walidboulanouar/freefall, commit 8fc22dd0255aebf05d1aa777dd2920ebdcdd472a,
// MIT License; see `src-tauri/third-party/freefall-LICENSE` and Freefall-NOTICE.md).
// Changes: selected single-window UIA root, flattened bounded JSON output,
// no generic element table/store, password subtrees and other processes skipped.

//! UI Automation for one selected window: cached properties, field values read
//! only for plain edit/combo controls, and pattern-based press at a screen point.
//! Never reads or acts on password subtrees.

use serde_json::{json, Map, Value};
use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement,
    IUIAutomationExpandCollapsePattern, IUIAutomationInvokePattern,
    IUIAutomationLegacyIAccessiblePattern, IUIAutomationSelectionItemPattern,
    IUIAutomationTogglePattern, IUIAutomationValuePattern, TreeScope_Subtree,
    UIA_AutomationIdPropertyId, UIA_BoundingRectanglePropertyId, UIA_ClassNamePropertyId,
    UIA_ControlTypePropertyId, UIA_ExpandCollapsePatternId, UIA_InvokePatternId,
    UIA_IsEnabledPropertyId, UIA_IsPasswordPropertyId, UIA_LegacyIAccessiblePatternId,
    UIA_NamePropertyId, UIA_ProcessIdPropertyId, UIA_SelectionItemPatternId, UIA_TogglePatternId,
    UIA_ValuePatternId,
};
use windows::Win32::UI::WindowsAndMessaging::WindowFromPoint;

use super::{window, Target};
use crate::tools::computer::targets::{Query, MAX_NAME_CHARS};

const MAX_CONTROLS: usize = 220;
const MAX_VISITED: usize = 3000;
// 两种预算约束 Rust 侧的遍历，不改变 UIA 提供方的单次子树缓存请求。
const MAX_LOCATOR_NODES: usize = 4096;
const MAX_LOCATOR_VISITED: usize = 16_000;
const MAX_DEPTH: usize = 32;

pub(super) enum PressOutcome {
    Pressed(&'static str),
    NotActionable,
}

mod scan;
mod tree;
use scan::scan;
pub(super) mod semantic;

pub(super) enum View<'a> {
    Inspect,
    Query(&'a Query),
    Action(&'a Value),
}

fn err(what: &'static str) -> impl Fn(windows::core::Error) -> String {
    move |e| format!("uia: {what}: {e}")
}

fn create() -> Result<IUIAutomation, String> {
    // SAFETY: COM is initialized on this worker thread by the desktop dispatcher.
    unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }
        .map_err(err("CUIAutomation"))
}

fn cache_request(uia: &IUIAutomation) -> Result<IUIAutomationCacheRequest, String> {
    // SAFETY: COM calls on a valid UIA client; only properties and scope are configured.
    unsafe {
        let cache = uia.CreateCacheRequest().map_err(err("cache request"))?;
        for id in [
            UIA_BoundingRectanglePropertyId,
            UIA_ProcessIdPropertyId,
            UIA_ControlTypePropertyId,
            UIA_NamePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_AutomationIdPropertyId,
            UIA_IsPasswordPropertyId,
            UIA_ClassNamePropertyId,
        ] {
            cache.AddProperty(id).map_err(err("cache property"))?;
        }
        cache
            .SetTreeScope(TreeScope_Subtree)
            .map_err(err("tree scope"))?;
        let condition = uia.ControlViewCondition().map_err(err("control view"))?;
        cache
            .SetTreeFilter(&condition)
            .map_err(err("tree filter"))?;
        Ok(cache)
    }
}

fn role(control_type: i32) -> &'static str {
    match control_type {
        50000 | 50031 => "button",
        50004 => "field",
        50030 => "document",
        50005 => "link",
        50019 => "tab",
        50011 => "menuitem",
        50029 => "cell",
        50008 => "list",
        50007 | 50024 => "row",
        50002 => "checkbox",
        50013 => "radio",
        50003 => "combobox",
        50015 | 50016 => "slider",
        50020 => "text",
        50006 => "image",
        50032 => "window",
        _ => "group",
    }
}

fn reads_value(control_type: i32) -> bool {
    matches!(control_type, 50004 | 50003)
}

fn node_bounds(rect: RECT, window_bounds: [i32; 4], dims: [u32; 2]) -> Option<Value> {
    let rw = rect.right as i64 - rect.left as i64;
    let rh = rect.bottom as i64 - rect.top as i64;
    if rw <= 0
        || rh <= 0
        || window_bounds[2] <= 0
        || window_bounds[3] <= 0
        || dims[0] == 0
        || dims[1] == 0
    {
        return None;
    }
    let sx = dims[0] as f64 / window_bounds[2] as f64;
    let sy = dims[1] as f64 / window_bounds[3] as f64;
    let x = ((rect.left as i64 - window_bounds[0] as i64) as f64 * sx).round() as i64;
    let y = ((rect.top as i64 - window_bounds[1] as i64) as f64 * sy).round() as i64;
    let w = (rw as f64 * sx).round() as i64;
    let h = (rh as f64 * sy).round() as i64;
    Some(json!({ "x": x, "y": y, "width": w, "height": h }))
}

// UIA 叶节点可能成功返回空指针，windows-rs 以 Error::empty() 表达它。
// 真正的读取错误不能吞掉；按需逐个获取子项，不为宽列表预先复制全部 COM 引用。
fn children_of(
    e: &IUIAutomationElement,
) -> windows::core::Result<impl Iterator<Item = windows::core::Result<IUIAutomationElement>>> {
    // SAFETY: 子项来自同线程的缓存请求。迭代器在访问过程中持有子项数组。
    let children = match unsafe { e.GetCachedChildren() } {
        Ok(array) => {
            let count = unsafe { array.Length()? };
            if count < 0 {
                return Err(windows::Win32::Foundation::E_UNEXPECTED.into());
            }
            Some((array, count))
        }
        Err(e) if e.code() == windows::Win32::Foundation::S_OK => None,
        Err(e) => return Err(e),
    };
    Ok(children
        .into_iter()
        .flat_map(|(array, count)| (0..count).map(move |i| unsafe { array.GetElement(i) })))
}

fn flatten_controls(nodes: &[Value], max_controls: usize) -> Vec<Value> {
    fn visit(nodes: &[Value], path: &mut Vec<usize>, out: &mut Vec<Value>, max_controls: usize) {
        for (index, node) in nodes.iter().enumerate() {
            if out.len() >= max_controls {
                return;
            }
            let Some(object) = node.as_object() else {
                continue;
            };
            path.push(index);
            let secure = object
                .get("secure")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut control = Map::new();
            control.insert("index".into(), json!(out.len()));
            control.insert("path".into(), json!(path));
            control.insert("secure".into(), json!(secure));
            control.insert(
                "enabled".into(),
                json!(object
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true)),
            );
            for key in [
                "role",
                "treeItem",
                "name",
                "id",
                "bounds",
                "identityTruncated",
            ] {
                if let Some(value) = object.get(key) {
                    control.insert(key.to_string(), value.clone());
                }
            }
            if !secure {
                for key in ["value", "valueTruncated", "editable", "expandState"] {
                    if let Some(value) = object.get(key) {
                        control.insert(key.to_string(), value.clone());
                    }
                }
            }
            out.push(Value::Object(control));
            if !secure {
                if let Some(children) = object.get("children").and_then(Value::as_array) {
                    visit(children, path, out, max_controls);
                }
            }
            path.pop();
        }
    }

    let mut controls = Vec::new();
    visit(nodes, &mut Vec::new(), &mut controls, max_controls);
    controls
}

/// Flattened UIA tree for one selected window, with bounds in `dims` units spanning `window_bounds`.
pub(super) fn inspect(
    target: &Target,
    window_bounds: [i32; 4],
    dims: [u32; 2],
) -> Result<Value, String> {
    scan(
        &create()?,
        target,
        window_bounds,
        dims,
        View::Inspect,
        None,
        None,
    )
}

// 仅从已验证的窗口根向下查找。被遮挡时 ElementFromPoint 会返回别的应用。
fn path_at(target: &Target, point: POINT) -> Result<Vec<IUIAutomationElement>, String> {
    let uia = create()?;
    let cache = cache_request(&uia)?;
    let mut node =
        unsafe { uia.ElementFromHandleBuildCache(window::hwnd(target.root_hwnd), &cache) }
            .map_err(err("target tree"))?;
    let mut path = Vec::new();
    for _ in 0..MAX_DEPTH {
        if unsafe { node.CachedProcessId() }.map_err(err("node process"))? as u32 != target.pid {
            return Err("uia: node belongs to another process".into());
        }
        if unsafe { node.CachedIsPassword() }.map_or(true, |b| b.as_bool()) {
            return Err("secure text fields cannot be operated by the desktop tools".into());
        }
        // GPU 绘图层可能覆盖整个视图，不能把它当作可操作控件。
        let mut next = None;
        for child in children_of(&node).map_err(err("cached children"))? {
            let child = child.map_err(err("cached child"))?;
            if unsafe { child.CachedProcessId() }.ok() == Some(target.pid as i32)
                && unsafe { child.CachedBoundingRectangle() }.is_ok_and(|r| {
                    r.left <= point.x && point.x < r.right && r.top <= point.y && point.y < r.bottom
                })
            {
                next = Some(child);
                break;
            }
        }
        path.push(node);
        let Some(child) = next else { break };
        node = child;
    }
    Ok(path)
}

pub(super) fn scroll_at(
    target: &Target,
    point: POINT,
    delta: i32,
    dispatch: &super::InputDispatch,
) -> Result<bool, String> {
    use windows::Win32::UI::Accessibility::{
        IUIAutomationScrollPattern, ScrollAmount_NoAmount, ScrollAmount_SmallDecrement,
        ScrollAmount_SmallIncrement, UIA_ScrollPatternId,
    };
    let amount = if delta > 0 {
        ScrollAmount_SmallDecrement
    } else {
        ScrollAmount_SmallIncrement
    };
    for node in path_at(target, point)?.iter().rev() {
        let Ok(scroll) = (unsafe {
            node.GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
        }) else {
            continue;
        };
        if unsafe { scroll.CurrentVerticallyScrollable() }.is_ok_and(|v| v.as_bool()) {
            for _ in 0..delta.unsigned_abs() {
                ensure_on_target(target, node, point, false)?;
                dispatch.commit()?;
                unsafe { scroll.Scroll(ScrollAmount_NoAmount, amount) }.map_err(err("scroll"))?;
            }
            return Ok(true);
        }
    }
    Ok(false)
}

fn ensure_on_target(
    target: &Target,
    element: &IUIAutomationElement,
    point: POINT,
    topmost: bool,
) -> Result<(), String> {
    if !window::owned_by(target, window::hwnd(target.root_hwnd))
        || unsafe { element.CurrentProcessId() }.map_err(err("process"))? as u32 != target.pid
    {
        return Err("uia: target changed".into());
    }
    if let Ok(native) = unsafe { element.CurrentNativeWindowHandle() } {
        if !native.0.is_null()
            && (!window::is_descendant_or_self(target.hwnd, native)
                || window::pid_of(native) != target.pid)
        {
            return Err("uia: the element belongs to another window; no action was taken".into());
        }
    }
    if !topmost {
        let rect = unsafe { element.CurrentBoundingRectangle() }.map_err(err("bounds"))?;
        if point.x < rect.left
            || point.x >= rect.right
            || point.y < rect.top
            || point.y >= rect.bottom
        {
            return Err("uia: control moved; observe again".into());
        }
        return Ok(());
    }
    // SAFETY: plain desktop hit-test query.
    let hit = unsafe { WindowFromPoint(point) };
    if !window::point_owned_by(target, hit) {
        return Err(
            "uia: the point no longer belongs to the selected window; no action was taken".into(),
        );
    }
    Ok(())
}

enum PressPattern {
    Invoke(IUIAutomationInvokePattern),
    Toggle(IUIAutomationTogglePattern),
    Select(IUIAutomationSelectionItemPattern),
    Expand(IUIAutomationExpandCollapsePattern),
    DefaultAction(IUIAutomationLegacyIAccessiblePattern),
}

/// Invoke the action pattern on the UIA element at a screen point without
/// touching the pointer. Returns `NotActionable` when there is no suitable
/// pattern (the caller may post a background mouse message instead).
pub(super) fn press_at(
    target: &Target,
    point: POINT,
    topmost: bool,
    dispatch: &super::InputDispatch,
) -> Result<PressOutcome, String> {
    let (element, topmost_uia) = if topmost {
        let uia = create()?;
        let element = unsafe { uia.ElementFromPoint(point) }.map_err(err("element at point"))?;
        (element, Some(uia))
    } else {
        (
            path_at(target, point)?
                .pop()
                .ok_or("uia: no control at point")?,
            None,
        )
    };
    let Ok(pid) = (unsafe { element.CurrentProcessId() }) else {
        return Ok(PressOutcome::NotActionable);
    };
    if pid as u32 != target.pid {
        return Err(
            "uia: the element at the point belongs to another process; no action was taken".into(),
        );
    }
    if let Some(uia) = &topmost_uia {
        ensure_not_password_ancestors(uia, &element)?;
    }
    let is_password = unsafe { element.CurrentIsPassword() }
        .map(|b| b.as_bool())
        .unwrap_or(true);
    if is_password {
        return Err("secure text fields cannot be operated by the desktop tools".into());
    }
    if !unsafe { element.CurrentIsEnabled() }
        .map(|b| b.as_bool())
        .unwrap_or(false)
    {
        return Err("uia: the element at the point is disabled".into());
    }
    ensure_on_target(target, &element, point, topmost)?;

    // Choose exactly one supported pattern before any action is taken.
    // SAFETY: pattern queries on a live element at the validated target point.
    let action = unsafe {
        if let Ok(pattern) =
            element.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
        {
            Some(PressPattern::Invoke(pattern))
        } else if let Ok(pattern) =
            element.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
        {
            Some(PressPattern::Toggle(pattern))
        } else if let Ok(pattern) = element
            .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
        {
            Some(PressPattern::Select(pattern))
        } else if let Ok(pattern) = element
            .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
        {
            Some(PressPattern::Expand(pattern))
        } else if let Ok(pattern) = element
            .GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                UIA_LegacyIAccessiblePatternId,
            )
        {
            pattern
                .CurrentDefaultAction()
                .is_ok_and(|a| !a.is_empty())
                .then_some(PressPattern::DefaultAction(pattern))
        } else {
            None
        }
    };
    let Some(action) = action else {
        return Ok(PressOutcome::NotActionable);
    };
    // Re-check immediately before the side effect (window may have changed or
    // another same-process window may now cover the point).
    ensure_on_target(target, &element, point, topmost)?;
    dispatch.commit()?;
    let via = unsafe {
        match action {
            PressPattern::Invoke(p) => p.Invoke().map(|_| "uia-invoke"),
            PressPattern::Toggle(p) => p.Toggle().map(|_| "uia-toggle"),
            PressPattern::Select(p) => p.Select().map(|_| "uia-select"),
            PressPattern::Expand(p) => p.Expand().map(|_| "uia-expand"),
            PressPattern::DefaultAction(p) => p.DoDefaultAction().map(|_| "uia-default-action"),
        }
    }
    .map_err(err("press"))?;
    Ok(PressOutcome::Pressed(via))
}

/// 沿控制视图父链核对元素及其密码祖先；无法确认时按受保护处理。
fn ensure_not_password_ancestors(
    uia: &IUIAutomation,
    element: &IUIAutomationElement,
) -> Result<(), String> {
    let walker = unsafe { uia.ControlViewWalker() }.map_err(err("tree walker"))?;
    let mut current = element.clone();
    for _ in 0..MAX_DEPTH {
        if unsafe { current.CurrentIsPassword() }.map_or(true, |b| b.as_bool()) {
            return Err("secure text fields cannot be operated by the desktop tools".into());
        }
        // 到达根节点时 UIA 没有父元素，遍历自然结束。
        let Ok(parent) = (unsafe { walker.GetParentElement(&current) }) else {
            break;
        };
        current = parent;
    }
    Ok(())
}

/// Best-effort secure-field check for one control handle inside the target.
/// Unknown password state is treated as secure.
pub(super) fn window_is_password(h: HWND) -> bool {
    let Ok(uia) = create() else {
        return true;
    };
    let Ok(element) = (unsafe { uia.ElementFromHandle(h) }) else {
        return true;
    };
    unsafe { element.CurrentIsPassword() }
        .map(|b| b.as_bool())
        .unwrap_or(true)
}

/// 向浏览器内容窗口投递后台消息前核对：命中点元素及其密码祖先都不是安全输入框。
pub(super) fn ensure_point_not_password(
    target: &Target,
    point: POINT,
    topmost: bool,
) -> Result<(), String> {
    if !topmost {
        // path_at 已逐层核对密码祖先。
        path_at(target, point)?;
        return Ok(());
    }
    let uia = create()?;
    let element = unsafe { uia.ElementFromPoint(point) }.map_err(err("element at point"))?;
    let pid = unsafe { element.CurrentProcessId() }.map_err(err("process"))?;
    if pid as u32 != target.pid {
        return Err(
            "uia: the element at the point belongs to another process; no action was taken".into(),
        );
    }
    ensure_not_password_ancestors(&uia, &element)
}

/// Best-effort secure-field check for the focused element, restricted to the
/// selected window tree. Unknown password state inside the target is treated
/// as secure; failures to query UIA do not block background messages.
pub(super) fn focused_is_password(target: &Target) -> bool {
    let Ok(uia) = create() else {
        return false;
    };
    let Ok(element) = (unsafe { uia.GetFocusedElement() }) else {
        return false;
    };
    let Ok(pid) = (unsafe { element.CurrentProcessId() }) else {
        return false;
    };
    if pid as u32 != target.pid {
        return false;
    }
    let native =
        unsafe { element.CurrentNativeWindowHandle() }.unwrap_or(HWND(std::ptr::null_mut()));
    if !native.0.is_null() && !window::is_descendant_or_self(target.hwnd, native) {
        return false;
    }
    unsafe { element.CurrentIsPassword() }
        .map(|b| b.as_bool())
        .unwrap_or(true)
}

/// 通过 UIA `ValuePattern::SetValue` 设置非密码输入框文本；无此模式时返回 `Ok(false)` 供调用方回退键入。
pub(super) fn set_value_at(target: &Target, point: POINT, value: &str) -> Result<bool, String> {
    let path = path_at(target, point)?;
    for node in path.iter().rev() {
        let is_password = unsafe { node.CurrentIsPassword() }
            .map(|b| b.as_bool())
            .unwrap_or(true);
        if is_password {
            return Err("secure text fields cannot be operated by the desktop tools".into());
        }
        let Ok(pattern) =
            (unsafe { node.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) })
        else {
            continue;
        };
        if unsafe { pattern.CurrentIsReadOnly() }.is_ok_and(|ro| ro.as_bool()) {
            continue;
        }
        let bstr = windows::core::BSTR::from(value);
        unsafe { pattern.SetValue(&bstr) }.map_err(err("set value"))?;
        return Ok(true);
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roles_and_value_policy_cover_standard_controls() {
        assert_eq!(role(50000), "button");
        assert_eq!(role(50004), "field");
        assert_eq!(role(50030), "document");
        assert_eq!(role(50003), "combobox");
        assert_eq!(role(50008), "list");
        assert_eq!(role(50007), "row");
        assert_eq!(role(50024), "row");
        assert_eq!(role(12345), "group");
        assert!(reads_value(50004));
        assert!(reads_value(50003));
        assert!(!reads_value(50030));
    }

    #[test]
    fn semantic_controls_are_bounded_and_never_copy_secure_values() {
        let nodes = vec![
            json!({
                "role": "field",
                "name": "Password",
                "secure": true,
                "editable": true,
                "value": "must-not-appear",
                "children": [{ "role": "text", "name": "must-not-appear" }]
            }),
            json!({ "role":"group", "children":[{"role":"button", "enabled":false,"name":"Submit"}] }),
        ];
        let controls = flatten_controls(&nodes, MAX_CONTROLS);
        assert_eq!(controls.len(), 3);
        assert!(!json!(controls).to_string().contains("must-not-appear"));
        assert_eq!(controls[0]["index"], 0);
        assert_eq!(controls[0]["path"], json!([0]));
        assert!(controls[0].get("value").is_none());
        assert!(controls[0].get("editable").is_none());
        assert_eq!(controls[2]["path"], json!([1, 0]));
        assert_eq!(controls[2]["enabled"], false);
        assert_eq!(controls[2]["name"], "Submit");
    }

    #[test]
    fn semantic_controls_keep_the_node_budget() {
        let nodes = (0..MAX_CONTROLS + 5)
            .map(|index| json!({ "role": "text", "name": format!("{index}") }))
            .collect::<Vec<_>>();
        assert_eq!(flatten_controls(&nodes, MAX_CONTROLS).len(), MAX_CONTROLS);
    }

    #[test]
    fn long_names_are_clipped() {
        let s = "a".repeat(MAX_NAME_CHARS + 10);
        let mut node = json!({});
        crate::tools::computer::targets::describe(&mut node, &s, "short");
        let control = &flatten_controls(&[node], 1)[0];
        assert_eq!(
            control["name"].as_str().unwrap().chars().count(),
            MAX_NAME_CHARS + 1
        );
        assert_eq!(control["identityTruncated"], true);
        assert_eq!(control["id"], "short");
    }
}
