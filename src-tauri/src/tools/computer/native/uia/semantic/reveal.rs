//! 滚动只作用于本次定位到的 UIA 元素，不用点击、按键或滚轮模拟。
use super::{
    perform, validate_path, Attempt, IUIAutomation, IUIAutomationElement, InputDispatch, Operation,
    Target, STALE,
};
use serde_json::json;
use windows::Win32::Foundation::RECT;
use windows::Win32::System::Variant::VT_BOOL;
use windows::Win32::UI::Accessibility::{
    IUIAutomationScrollItemPattern, UIA_DocumentControlTypeId, UIA_IsOffscreenPropertyId,
    UIA_PaneControlTypeId, UIA_ScrollItemPatternId,
};

const UNSUPPORTED: &str =
    "UNSUPPORTED_PATTERN: scrollIntoView requires explicit UIA IsOffscreen values";

fn intersect(a: RECT, b: RECT) -> Option<RECT> {
    let rect = RECT {
        left: a.left.max(b.left),
        top: a.top.max(b.top),
        right: a.right.min(b.right),
        bottom: a.bottom.min(b.bottom),
    };
    (rect.left < rect.right && rect.top < rect.bottom).then_some(rect)
}

fn visibility(
    uia: &IUIAutomation,
    target: &Target,
    element: &IUIAutomationElement,
    viewport: RECT,
    webview: bool,
    check_window: &impl Fn() -> Result<(), String>,
) -> Result<bool, String> {
    check_window()?;
    // 不把默认属性值、单独的矩形或屏幕命中测试当作视口证据。
    let mut area = Some(viewport);
    let mut document = None;
    let mut first = true;
    validate_path(uia, target, element, |node, is_root| {
        if first && is_root {
            return Err(
                "INVALID_TARGET: scrollIntoView requires a control inside the window".into(),
            );
        }
        first = false;
        if let Some(region) = area {
            // SAFETY: 只读已校验进程、非密码的当前父链；不采集屏幕。
            unsafe {
                let flag = node
                    .GetCurrentPropertyValueEx(UIA_IsOffscreenPropertyId, true)
                    .map_err(|_| UNSUPPORTED)?;
                if flag.vt() == VT_BOOL && bool::try_from(&flag).map_err(|_| UNSUPPORTED)? {
                    area = None;
                    return Ok(());
                }
                let rect = node.CurrentBoundingRectangle().map_err(|_| STALE)?;
                // WebView2 文档上方的宿主面板可能只提供边界。只有 UIA 确认属性不支持且
                // 面板完整包含已验证的文档时才接受；目标和文档内部绝不使用默认值。
                if flag.vt() != VT_BOOL {
                    if !document.is_some_and(|doc| intersect(rect, doc) == Some(doc))
                        || node.CurrentControlType().map_err(|_| STALE)? != UIA_PaneControlTypeId
                        || !uia.CheckNotSupported(&flag).is_ok_and(|v| v.as_bool())
                    {
                        return Err(UNSUPPORTED.into());
                    }
                } else if webview
                    && document.is_none()
                    && node.CurrentControlType().map_err(|_| STALE)? == UIA_DocumentControlTypeId
                {
                    document = Some(rect);
                }
                area = intersect(region, rect);
            }
        }
        Ok(())
    })?;
    check_window()?;
    Ok(area.is_some())
}

pub(super) fn reveal(
    uia: &IUIAutomation,
    target: &Target,
    element: &IUIAutomationElement,
    bounds: [i32; 4],
    webview: bool,
    dispatch: &InputDispatch,
    check_window: impl Fn() -> Result<(), String>,
) -> Result<Attempt, String> {
    let [left, top, width, height] = bounds;
    let viewport = RECT {
        left,
        top,
        right: left.checked_add(width).ok_or(STALE)?,
        bottom: top.checked_add(height).ok_or(STALE)?,
    };
    let state = || visibility(uia, target, element, viewport, webview, &check_window);
    let op = Operation::Reveal;
    let already_visible =
        || Attempt::Done(json!({"ok":true,"via":op.via(),"submitted":false,"verified":true}));
    if state()? {
        return Ok(already_visible());
    }
    // SAFETY: 与上面的实时校验使用同一个 COM 元素，仅一次调用滚动模式。
    let pattern = unsafe {
        element.GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId)
    }
    .map_err(|_| "UNSUPPORTED_PATTERN: target does not expose UIA ScrollItemPattern")?;
    // 取得模式期间提供方可能已自行滚动，提交前再核对当前状态。
    if state()? {
        return Ok(already_visible());
    }
    perform(
        dispatch,
        op,
        || unsafe { pattern.ScrollIntoView() },
        || state().ok(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect([left, top, right, bottom]: [i32; 4]) -> RECT {
        RECT {
            left,
            top,
            right,
            bottom,
        }
    }

    #[test]
    fn only_a_positive_intersection_with_all_viewports_counts() {
        let window = rect([-20, 0, 300, 250]);
        let item = rect([10, 60, 140, 90]);
        assert!(intersect(window, item).is_some());
        assert!(intersect(item, rect([0, 30, 160, 60])).is_none());
        assert!(intersect(item, rect([10, 80, 160, 80])).is_none());
        let clipped = intersect(item, rect([0, 68, 160, 100])).unwrap();
        assert_eq!(clipped.top, 68);
        assert!(intersect(clipped, rect([0, 61, 160, 68])).is_none());
        assert!(intersect(clipped, rect([0, 60, 160, 69])).is_some());
    }
}
