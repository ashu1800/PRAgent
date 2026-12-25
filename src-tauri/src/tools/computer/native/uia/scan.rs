//! 概览与定位共用控制视图的先序、匿名容器折叠和密码边界。
//! 只给概览构造嵌套树；定位保留原索引和路径，不保留无关控件。
use super::{
    cache_request, children_of, err, flatten_controls, node_bounds, reads_value, role, window,
    IUIAutomation, IUIAutomationElement, IUIAutomationValuePattern, Target, UIA_ValuePatternId,
    View, MAX_CONTROLS, MAX_DEPTH, MAX_LOCATOR_NODES, MAX_LOCATOR_VISITED, MAX_VISITED,
};
use crate::tools::computer::targets::{describe, set_field_value, Locator};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use tokio_util::sync::CancellationToken;
use windows::Win32::UI::Accessibility::{
    UIA_ExpandCollapseExpandCollapseStatePropertyId, UIA_TreeItemControlTypeId,
};

const INCOMPLETE: &str = "INCOMPLETE_SNAPSHOT: could not read the cached control tree. Inspect the selected window again.";

#[derive(Default)]
struct Branch {
    // 同层可见节点序号，不能用命中项数替代。匿名容器的子项与其兄弟共享序号。
    next: usize,
    nodes: Vec<Value>,
}

struct Scan<'a> {
    pid: u32,
    bounds: [i32; 4],
    dims: [u32; 2],
    locator: Option<Locator>,
    elements: Option<&'a mut HashMap<usize, IUIAutomationElement>>,
    cancel: Option<&'a CancellationToken>,
    path: Vec<usize>,
    controls: Vec<Value>,
    next_index: usize,
    visits_left: usize,
    truncated: bool,
    budget_exhausted: bool,
}

// 概览不带定位器，按既有契约返回普通字段值；定位时仅取候选需要的值。
fn wants_value(locator: Option<&Locator>, kind: i32, control: &Value) -> bool {
    control["secure"] != true && reads_value(kind) && locator.is_none_or(|l| l.needs_value(control))
}

impl Scan<'_> {
    fn can_visit(&mut self, depth: usize) -> bool {
        let cap = if self.locator.is_some() {
            MAX_LOCATOR_NODES
        } else {
            MAX_CONTROLS
        };
        if self.next_index >= cap || self.visits_left == 0 {
            // 全局节点/访问预算耗尽，停止整棵树的后续遍历。
            self.truncated = true;
            self.budget_exhausted = true;
            return false;
        }
        if depth >= MAX_DEPTH {
            // 单支过深（常见于 Electron/VS Code 侧边栏）仅裁剪该子树，不能中断其余兄弟分支。
            self.truncated = true;
            return false;
        }
        // 候选额度已经满足时是有意的提前结束，不是截断；已有证据足够
        // 证明 limit 或重名，不能把它变成 INCOMPLETE_SNAPSHOT。
        if self.locator.as_ref().is_some_and(Locator::finished) {
            return false;
        }
        true
    }

    fn children(
        &mut self,
        e: &IUIAutomationElement,
        depth: usize,
        out: &mut Branch,
    ) -> Result<(), String> {
        if depth >= MAX_DEPTH {
            self.truncated = true;
            return Ok(());
        }
        let children = children_of(e).map_err(|_| INCOMPLETE)?;
        for child in children {
            if !self.can_visit(depth) {
                break;
            }
            self.visit(&child.map_err(|_| INCOMPLETE)?, depth, out)?;
            if self.budget_exhausted {
                break;
            }
        }
        Ok(())
    }

    fn visit(
        &mut self,
        e: &IUIAutomationElement,
        depth: usize,
        out: &mut Branch,
    ) -> Result<(), String> {
        if self.cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err("cancelled".into());
        }
        self.visits_left -= 1;
        // SAFETY: 只读本次 UIA 缓存，未知身份、属性读失败不能作为唯一性证据。
        let pid = unsafe { e.CachedProcessId() }.map_err(|_| INCOMPLETE)? as u32;
        if pid != self.pid {
            return Ok(());
        }
        let secure = unsafe { e.CachedIsPassword() }
            .map_err(|_| INCOMPLETE)?
            .as_bool();
        let kind = unsafe { e.CachedControlType() }.map_err(|_| INCOMPLETE)?.0;
        let role = role(kind);
        let name = String::from_utf16(&unsafe { e.CachedName() }.map_err(|_| INCOMPLETE)?)
            .map_err(|_| INCOMPLETE)?;
        let id = String::from_utf16(&unsafe { e.CachedAutomationId() }.map_err(|_| INCOMPLETE)?)
            .map_err(|_| INCOMPLETE)?;
        if role == "group" && name.trim().is_empty() && id.trim().is_empty() && !secure {
            return self.children(e, depth + 1, out);
        }

        let index = self.next_index;
        self.next_index += 1;
        self.path.push(out.next);
        out.next += 1;
        let mut node = json!({"role":role});
        describe(&mut node, &name, &id);
        // 保留原脚本使用的 row，同时让定位器能区分树项与列表项。
        if kind == UIA_TreeItemControlTypeId.0 {
            node["treeItem"] = json!(true);
        }
        if secure {
            node["secure"] = json!(true);
        }
        let enabled = unsafe { e.CachedIsEnabled() }
            .map_err(|_| INCOMPLETE)?
            .as_bool();
        if !enabled {
            node["enabled"] = json!(false);
        }
        // 标签或 ID 已能证明 text 命中时，不强求字段值；valueEquals 在消歧后单独检查。
        if wants_value(self.locator.as_ref(), kind, &node)
            && !read_value(e, &mut node, role == "field" && enabled)
            && self
                .locator
                .as_ref()
                .is_some_and(|l| l.requires_value(&node))
        {
            self.truncated = true;
        }
        let keep = self
            .locator
            .as_mut()
            .is_none_or(|locator| locator.keep(index, &node));
        if keep && !secure {
            if kind == UIA_TreeItemControlTypeId.0 && self.elements.is_none() {
                if let Some(state) = super::tree::cached_state(e) {
                    node["expandState"] = json!(state);
                }
            }
            if let Ok(rect) = unsafe { e.CachedBoundingRectangle() } {
                if let Some(bounds) = node_bounds(rect, self.bounds, self.dims) {
                    node["bounds"] = bounds;
                }
            }
        }
        if keep && self.locator.is_some() {
            node["index"] = json!(index);
            node["path"] = json!(self.path);
            node["enabled"] = json!(enabled);
            node["secure"] = json!(secure);
            self.controls.push(node.take());
            if let Some(elements) = &mut self.elements {
                elements.insert(index, e.clone());
            }
        }
        // 不读取密码子树。即使父控件不是候选，子节点仍有自己的路径和匹配机会。
        let mut children = Branch::default();
        if !secure {
            self.children(e, depth + 1, &mut children)?;
        }
        if self.locator.is_none() {
            if !children.nodes.is_empty() {
                node["children"] = Value::Array(children.nodes);
            }
            out.nodes.push(node);
        }
        self.path.pop();
        Ok(())
    }
}

fn read_value(e: &IUIAutomationElement, node: &mut Value, writable_candidate: bool) -> bool {
    // SAFETY: 只访问同一线程中的非密码编辑框、组合框。只有完整可写的值可以作为输入证据。
    let Ok(pattern) =
        (unsafe { e.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) })
    else {
        return false;
    };
    let Ok(value) = (unsafe { pattern.CurrentValue() }) else {
        return false;
    };
    let Ok(value) = String::from_utf16(&value) else {
        return false;
    };
    set_field_value(node, &value);
    if writable_candidate
        && node["valueTruncated"] != true
        && unsafe { pattern.CurrentIsReadOnly() }.is_ok_and(|flag| !flag.as_bool())
    {
        node["editable"] = json!(true);
    }
    true
}

pub(super) fn scan(
    uia: &IUIAutomation,
    target: &Target,
    bounds: [i32; 4],
    dims: [u32; 2],
    view: View<'_>,
    elements: Option<&mut HashMap<usize, IUIAutomationElement>>,
    cancel: Option<&CancellationToken>,
) -> Result<Value, String> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err("cancelled".into());
    }
    let locator = match view {
        View::Inspect => None,
        View::Query(query) => Some(Locator::query(query)),
        View::Action(params) => Some(Locator::action(params)?),
    };
    let cache = cache_request(uia)?;
    // 查询时随树批量读取状态；写入路径只读取命中节点的实时模式。
    if elements.is_none() {
        unsafe { cache.AddProperty(UIA_ExpandCollapseExpandCollapseStatePropertyId) }
            .map_err(err("cache tree state"))?;
    }
    // SAFETY: 本次调用只获取已验证的目标窗口的缓存，不在调用间共享 COM 对象。
    let root = unsafe { uia.ElementFromHandleBuildCache(window::hwnd(target.root_hwnd), &cache) }
        .map_err(err("root window; it may be closing or elevated"))?;
    if unsafe { root.CachedProcessId() }.map_err(|_| INCOMPLETE)? as u32 != target.pid {
        return Err("uia: the window's accessibility root belongs to another process".into());
    }
    let mut scan = Scan {
        pid: target.pid,
        bounds,
        dims,
        visits_left: if locator.is_some() {
            MAX_LOCATOR_VISITED
        } else {
            MAX_VISITED
        },
        locator,
        cancel,
        elements,
        path: Vec::new(),
        controls: Vec::new(),
        next_index: 0,
        truncated: false,
        budget_exhausted: false,
    };
    let mut root_branch = Branch::default();
    scan.visit(&root, 0, &mut root_branch)?;
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err("cancelled".into());
    }
    let mut snapshot = Map::new();
    if let Some(locator) = &scan.locator {
        if !scan.truncated {
            locator.mark_anchors(&mut scan.controls);
        }
    } else {
        scan.controls = flatten_controls(&root_branch.nodes, MAX_CONTROLS);
        snapshot.insert("nodes".into(), Value::Array(root_branch.nodes));
    }
    snapshot.insert("controls".into(), Value::Array(scan.controls));
    snapshot.insert("truncated".into(), Value::Bool(scan.truncated));
    Ok(Value::Object(snapshot))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::computer::targets::Query;

    #[test]
    fn overview_reads_plain_fields_but_locators_only_read_candidates() {
        let field = json!({"role":"field", "id":"101"});
        let secure = json!({"role":"field", "id":"101", "secure":true});
        let query = Query::parse(&json!({"filters":[{"id":"101", "valueEquals":""}]})).unwrap();
        let locator = Locator::query(&query);
        for view in [None, Some(&locator)] {
            assert!(wants_value(view, 50004, &field));
            assert!(!wants_value(view, 50004, &secure));
            assert!(!wants_value(view, 50000, &field));
        }
        let other = json!({"role":"combobox", "id":"103"});
        assert!(wants_value(None, 50003, &other));
        assert!(!wants_value(Some(&locator), 50003, &other));
        let action = Locator::action(&json!({"target":{"reference":{"index":0}}})).unwrap();
        assert!(!wants_value(Some(&action), 50004, &field));
    }
}
