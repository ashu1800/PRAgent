//! 将本次窗口的 AX 对象交给可独立测试的 Rust 遍历器。CFArray 持有子项，
//! 从数组中按需取出时单独 retain，不能将借用指针留到数组释放之后。
use super::ffi::*;
use super::{find_ax_window, MacEntry};
use crate::tools::computer::targets::{
    ax::{self, Element, Read, Snapshot, Unreadable},
    Locator,
};
use serde_json::{json, Value};

pub(super) struct AxElement(CfOwned);

pub(super) struct Children {
    array: Option<CfOwned>,
    indices: std::ops::Range<CFIndex>,
}

impl Iterator for Children {
    type Item = Read<AxElement>;

    fn next(&mut self) -> Option<Self::Item> {
        let index = self.indices.next()?;
        self.child(index)
    }
}

impl DoubleEndedIterator for Children {
    fn next_back(&mut self) -> Option<Self::Item> {
        let index = self.indices.next_back()?;
        self.child(index)
    }
}

impl Children {
    fn child(&self, index: CFIndex) -> Option<Read<AxElement>> {
        let array = self.array.as_ref()?;
        // SAFETY: 已校验数组类型，索引在同一个不可变 CFArray 内。
        unsafe {
            let child = CFArrayGetValueAtIndex(array.as_ptr(), index);
            if child.is_null() || CFGetTypeID(child) != AXUIElementGetTypeID() {
                return Some(Err(Unreadable));
            }
            Some(
                CfOwned::from_owned(CFRetain(child))
                    .map(AxElement)
                    .ok_or(Unreadable),
            )
        }
    }
}

impl AxElement {
    fn attr(&self, key: &str) -> Read<Option<CfOwned>> {
        // SAFETY: 只有已验证为 AXUIElement 的持有引用可构造 AxElement。
        unsafe { ax_attr_checked(self.0.as_ptr(), key) }.map_err(|_| Unreadable)
    }

    pub(super) fn submit(&self, method: &str, params: &Value) -> Result<Value, String> {
        let el = self.0.as_ptr();
        let (via, result) = match method {
            "click" => ("ax-press", unsafe { ax_perform_action(el, "AXPress") }),
            "set_value" => {
                let value = params["value"]
                    .as_str()
                    .ok_or("setValue requires a string")?;
                ("ax-set-value", unsafe {
                    ax_set_string(el, "AXValue", value)
                })
            }
            _ => return Err("INVALID_TARGET: unsupported AX action".into()),
        };
        result.map_err(|e| {
            format!("OUTCOME_UNKNOWN: {e}. Inspect the result; do not repeat automatically.")
        })?;
        Ok(json!({"ok":true, "via":via, "submitted":true, "verified":false}))
    }
}

impl Element for AxElement {
    type Children = Children;

    fn string(&self, key: &str) -> Read<Option<String>> {
        self.attr(key)?
            .map(|value| unsafe { read_cf_string(value.as_ptr()) }.ok_or(Unreadable))
            .transpose()
    }

    fn enabled(&self) -> Read<bool> {
        self.attr("AXEnabled")?.map_or(Ok(true), |value| {
            unsafe { read_cf_bool(value.as_ptr()) }.ok_or(Unreadable)
        })
    }

    fn rect(&self) -> Option<[f64; 4]> {
        let el = self.0.as_ptr();
        let pos = unsafe { ax_point(el, "AXPosition") }?;
        let size = unsafe { ax_size(el, "AXSize") }?;
        let rect = [pos.x, pos.y, size.width, size.height];
        rect.iter().all(|v| v.is_finite()).then_some(rect)
    }

    fn children(&self) -> Read<Children> {
        let array = self.attr("AXChildren")?;
        let count = if let Some(value) = &array {
            unsafe {
                if CFGetTypeID(value.as_ptr()) != CFArrayGetTypeID() {
                    return Err(Unreadable);
                }
                CFArrayGetCount(value.as_ptr())
            }
        } else {
            0
        };
        Ok(Children {
            array,
            indices: 0..count,
        })
    }
}

impl MacEntry {
    pub(super) fn element_at(
        &self,
        point: CGPoint,
        method: &str,
        stopped: &dyn Fn() -> bool,
    ) -> Result<Option<AxElement>, String> {
        let root = AxElement(find_ax_window(&self.target)?);
        ax::at_point(root, [point.x, point.y], method, stopped)
    }

    pub(super) fn dimensions(&self) -> [u32; 2] {
        let [_, _, w, h] = self.target.bounds;
        self.observation
            .as_ref()
            .map_or([w.max(1) as u32, h.max(1) as u32], |o| [o.width, o.height])
    }

    pub(super) fn scan_ax(
        &self,
        token: &str,
        locator: Option<Locator>,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Snapshot<AxElement>, String> {
        let window = find_ax_window(&self.target)?;
        ax::scan(
            AxElement(window),
            token,
            self.target.bounds,
            self.dimensions(),
            locator,
            cancelled,
        )
    }
}
