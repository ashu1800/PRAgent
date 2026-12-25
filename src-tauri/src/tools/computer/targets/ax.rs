//! AX 概览、查询和动作使用完全相同的先序与原始子项路径。
//! 只将平台属性读取留给 macOS，在其他平台也能用合成树验证实际遍历逻辑。
use super::{selected_control, Locator};
use serde_json::{json, Value};
use std::collections::HashMap;

const MAX_OVERVIEW: usize = 220;
const MAX_CONTROLS: usize = 4096;
const MAX_VISITS: usize = 16_000;
const MAX_DEPTH: usize = 24;

#[derive(Debug)]
pub(crate) struct Unreadable;

pub(crate) type Read<T> = Result<T, Unreadable>;

pub(crate) trait Element: Sized {
    type Children: DoubleEndedIterator<Item = Read<Self>>;
    fn string(&self, key: &str) -> Read<Option<String>>;
    fn enabled(&self) -> Read<bool>;
    fn rect(&self) -> Option<[f64; 4]>;
    fn children(&self) -> Read<Self::Children>;

    fn role(&self) -> Read<(&'static str, bool)> {
        let raw = self
            .string("AXRole")?
            .filter(|s| !s.is_empty())
            .ok_or(Unreadable)?;
        let secure = raw == "AXSecureTextField"
            || self.string("AXSubrole")?.as_deref() == Some("AXSecureTextField");
        let role = match raw.as_str() {
            "AXButton" => "button",
            "AXTextField" | "AXTextArea" | "AXSecureTextField" => "field",
            "AXStaticText" => "text",
            "AXLink" => "link",
            "AXCheckBox" => "checkbox",
            "AXRadioButton" => "radio",
            "AXPopUpButton" | "AXComboBox" => "combobox",
            "AXMenuItem" => "menuitem",
            "AXTab" => "tab",
            "AXImage" => "image",
            "AXWindow" => "window",
            _ => "group",
        };
        Ok((role, secure))
    }
}

fn pressable(role: &str) -> bool {
    matches!(
        role,
        "button" | "link" | "checkbox" | "radio" | "menuitem" | "tab" | "combobox"
    )
}

/// 仅适用于调用方明确传入的坐标。遇到不可读子树时，不能猜测其父级才是目标。
pub(crate) fn at_point<E: Element>(
    root: E,
    point: [f64; 2],
    method: &str,
    stopped: &dyn Fn() -> bool,
) -> Result<Option<E>, String> {
    fn hit<E: Element>(
        el: E,
        point: [f64; 2],
        depth: usize,
        remaining: &mut usize,
        stopped: &dyn Fn() -> bool,
    ) -> Result<Option<(E, &'static str)>, String> {
        if stopped() {
            return Err("cancelled or timed out".into());
        }
        if depth >= MAX_DEPTH || *remaining == 0 {
            return Err(super::INCOMPLETE.into());
        }
        *remaining -= 1;
        let rect = el.rect();
        if let Some([x, y, w, h]) = rect {
            if point[0] < x || point[0] >= x + w || point[1] < y || point[1] >= y + h {
                return Ok(None);
            }
        }
        let (role, secure) = el.role().map_err(|_| super::INCOMPLETE)?;
        if secure {
            return Err("SECURE_TARGET: hand off to the user".into());
        }
        for child in el.children().map_err(|_| super::INCOMPLETE)?.rev() {
            if let Some(found) = hit(
                child.map_err(|_| super::INCOMPLETE)?,
                point,
                depth + 1,
                remaining,
                stopped,
            )? {
                return Ok(Some(found));
            }
        }
        Ok(rect.map(|_| (el, role)))
    }
    let mut budget = MAX_VISITS;
    let Some((el, role)) = hit(root, point, 0, &mut budget, stopped)? else {
        return Ok(None);
    };
    if !el.enabled().map_err(|_| super::INCOMPLETE)? {
        return Err("DISABLED_TARGET: control is disabled".into());
    }
    Ok(match method {
        "click" if pressable(role) => Some(el),
        "set_value" if matches!(role, "field" | "combobox") => Some(el),
        _ => None,
    })
}

pub(crate) struct Snapshot<E> {
    pub(crate) data: Value,
    // 仅本次定位有效，不能让原生对象进入 REPL 缓存或跨窗口复用。
    elements: HashMap<usize, E>,
}

impl<E> Snapshot<E> {
    /// 原生动作只使用本次遍历已消歧的元素，不能用其中心再次命中测试别的元素。
    pub(crate) fn take_native(
        &mut self,
        method: &str,
        params: &Value,
        background: bool,
    ) -> Result<Option<E>, String> {
        let press = method == "click"
            && background
            && params["button"]
                .as_str()
                .unwrap_or("left")
                .eq_ignore_ascii_case("left")
            && params["count"].as_u64().unwrap_or(1) == 1;
        if params.get("target").is_none() || (!press && method != "set_value") {
            return Ok(None);
        }
        let window = params["window"].as_str().ok_or(super::STALE)?;
        let control = selected_control(&self.data, window, &params["target"])?;
        let role = control["role"].as_str().unwrap_or_default();
        if press && !pressable(role) {
            return Ok(None);
        }
        if !press && !matches!(role, "field" | "combobox") {
            return Err("INVALID_TARGET: setValue requires a field or combobox".into());
        }
        let index = control["index"].as_u64().ok_or(super::STALE)? as usize;
        self.elements
            .remove(&index)
            .map(Some)
            .ok_or_else(|| super::STALE.into())
    }
}

struct Scan<'a, E> {
    transform: [f64; 4],
    locator: Option<Locator>,
    cancelled: &'a dyn Fn() -> bool,
    controls: Vec<Value>,
    elements: HashMap<usize, E>,
    path: Vec<usize>,
    next_index: usize,
    visits: usize,
}

impl<E: Element> Scan<'_, E> {
    fn finished(&self) -> bool {
        self.locator.as_ref().is_some_and(Locator::finished)
    }

    fn visit(&mut self, el: E) -> Read<()> {
        let cap = if self.locator.is_some() {
            MAX_CONTROLS
        } else {
            MAX_OVERVIEW
        };
        if (self.cancelled)()
            || self.path.len() >= MAX_DEPTH
            || self.visits >= MAX_VISITS
            || self.next_index >= cap
        {
            return Err(Unreadable);
        }
        self.visits += 1;
        let (role, secure) = el.role()?;
        let mut name = el.string("AXTitle")?.unwrap_or_default();
        if name.trim().is_empty() {
            name = el.string("AXDescription")?.unwrap_or_default();
        }
        // AXStaticText 的可见标签经常只存在于 AXValue，不是可编辑字段。
        if !secure && role == "text" && name.trim().is_empty() {
            name = el.string("AXValue")?.unwrap_or_default();
        }
        let id = el.string("AXIdentifier")?.unwrap_or_default();
        let mut retained = None;
        if role != "group" || !name.trim().is_empty() || !id.trim().is_empty() || secure {
            let index = self.next_index;
            self.next_index += 1;
            let mut item = json!({"role":role});
            super::describe(&mut item, &name, &id);
            if secure {
                item["secure"] = Value::Bool(true);
            } else if matches!(role, "field" | "combobox")
                && self
                    .locator
                    .as_ref()
                    .map_or(role == "field", |l| l.needs_value(&item))
            {
                match el.string("AXValue") {
                    Ok(Some(value)) => super::set_field_value(&mut item, &value),
                    _ if self
                        .locator
                        .as_ref()
                        .is_some_and(|l| l.requires_value(&item)) =>
                    {
                        return Err(Unreadable)
                    }
                    _ => {}
                }
            }
            if self.locator.as_mut().is_none_or(|l| l.keep(index, &item)) {
                item["index"] = json!(index);
                item["path"] = json!(self.path);
                item["enabled"] = json!(el.enabled()?);
                if !secure {
                    if let Some([left, top, width, height]) = el.rect() {
                        let [bx, by, sx, sy] = self.transform;
                        let x = ((left - bx) * sx).round() as i32;
                        let y = ((top - by) * sy).round() as i32;
                        let w = (width * sx).round() as i32;
                        let h = (height * sy).round() as i32;
                        if w > 0 && h > 0 {
                            item["bounds"] = json!({"x":x, "y":y, "width":w, "height":h});
                            if let Some([x, y]) = super::center(&item) {
                                item["center"] = json!({"x":x, "y":y});
                            }
                        }
                    }
                }
                self.controls.push(item);
                if self.locator.is_some() {
                    retained = Some(index);
                }
            }
        }
        // 不能把子项读取失败解释成空叶。先保留已读候选，再把错误传回根节点。
        let result = if secure || self.finished() {
            Ok(())
        } else {
            self.descend(&el)
        };
        if let Some(index) = retained {
            self.elements.insert(index, el);
        }
        result
    }

    fn descend(&mut self, el: &E) -> Read<()> {
        for (i, child) in el.children()?.enumerate() {
            self.path.push(i);
            self.visit(child?)?;
            self.path.pop();
            if self.finished() {
                break;
            }
        }
        Ok(())
    }
}

pub(crate) fn scan<E: Element>(
    root: E,
    window: &str,
    bounds: [i32; 4],
    dims: [u32; 2],
    locator: Option<Locator>,
    cancelled: &dyn Fn() -> bool,
) -> Result<Snapshot<E>, String> {
    let [x, y, w, h] = bounds;
    let mut scan = Scan {
        transform: [
            x as f64,
            y as f64,
            dims[0] as f64 / w.max(1) as f64,
            dims[1] as f64 / h.max(1) as f64,
        ],
        locator,
        cancelled,
        controls: Vec::new(),
        elements: HashMap::new(),
        path: Vec::new(),
        next_index: 0,
        visits: 0,
    };
    let truncated = scan.visit(root).is_err();
    if cancelled() {
        return Err("cancelled or timed out".into());
    }
    if !truncated {
        if let Some(locator) = &scan.locator {
            locator.mark_anchors(&mut scan.controls);
        }
    }
    let mut data =
        json!({"window":window, "width":dims[0], "height":dims[1], "truncated":truncated});
    data["controls"] = Value::Array(scan.controls);
    Ok(Snapshot {
        data,
        elements: scan.elements,
    })
}

#[cfg(test)]
mod tests;
