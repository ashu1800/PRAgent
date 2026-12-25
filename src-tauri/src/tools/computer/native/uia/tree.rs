//! 展开状态属于可变观察值，不参与树节点身份判断。
use windows::Win32::System::Variant::VT_I4;
use windows::Win32::UI::Accessibility::{
    ExpandCollapseState, ExpandCollapseState_Collapsed, ExpandCollapseState_Expanded,
    ExpandCollapseState_LeafNode, ExpandCollapseState_PartiallyExpanded, IUIAutomationElement,
    UIA_ExpandCollapseExpandCollapseStatePropertyId,
};

pub(super) const UNSUPPORTED: &str =
    "UNSUPPORTED_PATTERN: setExpanded requires an expandable UIA tree item";

pub(super) fn cached_state(element: &IUIAutomationElement) -> Option<&'static str> {
    // SAFETY: 仅读取当前线程缓存的属性，忽略提供方不支持时 UIA 合成的默认零值。
    let value = unsafe {
        element.GetCachedPropertyValueEx(UIA_ExpandCollapseExpandCollapseStatePropertyId, true)
    }
    .ok()?;
    if value.vt() != VT_I4 {
        return None;
    }
    let state = ExpandCollapseState(i32::try_from(&value).ok()?);
    if state == ExpandCollapseState_LeafNode {
        Some("leaf")
    } else if state == ExpandCollapseState_PartiallyExpanded {
        Some("partial")
    } else {
        binary(state)
            .ok()
            .map(|v| if v { "expanded" } else { "collapsed" })
    }
}

pub(super) fn binary(state: ExpandCollapseState) -> Result<bool, &'static str> {
    if state == ExpandCollapseState_Expanded {
        Ok(true)
    } else if state == ExpandCollapseState_Collapsed {
        Ok(false)
    } else if state == ExpandCollapseState_LeafNode {
        Err(UNSUPPORTED)
    } else {
        Err("INDETERMINATE_TARGET: tree item is not in a binary expansion state")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_binary_tree_states_allow_action() {
        assert_eq!(binary(ExpandCollapseState_Expanded), Ok(true));
        assert_eq!(binary(ExpandCollapseState_Collapsed), Ok(false));
        assert_eq!(binary(ExpandCollapseState_LeafNode), Err(UNSUPPORTED));
        for state in [
            ExpandCollapseState_PartiallyExpanded,
            ExpandCollapseState(-1),
        ] {
            assert!(binary(state)
                .unwrap_err()
                .starts_with("INDETERMINATE_TARGET"));
        }
    }
}
