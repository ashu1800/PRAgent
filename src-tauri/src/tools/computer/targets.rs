//! `cua_repl` 两端共享的控件选择。查询可以返回多个候选；动作必须在取得输入锁后
//! 用目标窗口的实时快照解析，绝不直接执行 JS 缓存里的坐标。
use std::borrow::Cow;

use serde_json::{json, Value};

#[cfg(any(target_os = "macos", test))]
pub(super) mod ax;
mod locator;
mod query;
mod wait;
pub(super) use locator::Locator;
pub(super) use wait::run_query;
pub(super) mod windows;

const AMBIGUOUS: &str = "AMBIGUOUS_TARGET: multiple controls match. Narrow the selector (exact: true, role or id), or use app.query() and choose a control explicitly.";
const STALE: &str = "STALE_TARGET: control or window changed. Read app.getAXState() or app.query() again before acting.";
const INCOMPLETE: &str = "INCOMPLETE_SNAPSHOT: cannot prove absence or uniqueness. Inspect the window and choose a known control explicitly; do not guess.";
const FIELDS: [&str; 4] = ["role", "name", "id", "text"];
const SECURE: &str = "SECURE_TARGET: hand off to the user";
pub(super) const MAX_NAME_CHARS: usize = 200;
const MAX_VALUE_CHARS: usize = 200;

// 两端使用相同的展示边界。截短的标识不能用于重定位，截短的值不能证明精确相等。
pub(super) fn describe(control: &mut Value, name: &str, id: &str) {
    for (key, raw, max) in [("name", name, MAX_NAME_CHARS), ("id", id, 120)] {
        if !raw.trim().is_empty() {
            let (text, truncated) = clipped(raw, max);
            control[key] = Value::String(text);
            if truncated {
                control["identityTruncated"] = Value::Bool(true);
            }
        }
    }
}

pub(super) fn set_field_value(control: &mut Value, value: &str) {
    let (text, truncated) = clipped(value, MAX_VALUE_CHARS);
    control["value"] = Value::String(text);
    if truncated {
        control["valueTruncated"] = Value::Bool(true);
    }
}

fn clipped(s: &str, max: usize) -> (String, bool) {
    match s.char_indices().nth(max) {
        Some((end, _)) => (format!("{}…", &s[..end]), true),
        None => (s.to_owned(), false),
    }
}

#[derive(Clone)]
pub(super) struct Selector {
    terms: [Option<String>; 4],
    exact: bool,
    within: Option<Value>,
}

impl Selector {
    fn status(name: &str) -> Result<Self, String> {
        Self::parse(&json!({"role":"text", "name":name, "exact":true}), true)
    }

    // 先在全窗中按 ID 消歧。即使第二项的名称、角色、启用状态或内容不同也不能跳过。
    fn anchor(window: &str, reference: &Value) -> Result<Self, String> {
        if reference["window"].as_str() != Some(window) || !reference["index"].is_u64() {
            return Err(STALE.into());
        }
        if reference["secure"] == true {
            return Err(SECURE.into());
        }
        let id = reference["id"].as_str().unwrap_or_default();
        if reference["canRelocate"] != true
            || reference["identityTruncated"] == true
            || id.trim().is_empty()
            || !reference["role"].is_string()
        {
            return Err("STALE_TARGET: relocation requires a unique full ID from waitFor or waitForAll. Inspect again; do not guess.".into());
        }
        Ok(Self {
            terms: [None, None, Some(id.to_lowercase()), None],
            exact: true,
            within: None,
        })
    }

    fn parse(filter: &Value, strict: bool) -> Result<Self, String> {
        let terms = FIELDS.map(|key| {
            filter[key]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_lowercase)
        });
        if (strict
            && (terms.iter().all(Option::is_none)
                || FIELDS
                    .iter()
                    .enumerate()
                    .any(|(i, key)| !filter[*key].is_null() && terms[i].is_none())
                || (!filter["exact"].is_null() && !filter["exact"].is_boolean())))
            || !filter.get("within").is_none_or(|v| {
                v.is_object()
                    && v["window"].is_string()
                    && v["index"].is_u64()
                    && v["path"].is_array()
            })
        {
            return Err("INVALID_SELECTOR: use non-empty role/name/id/text strings and an optional boolean exact flag.".into());
        }
        Ok(Self {
            terms,
            exact: filter["exact"] == true,
            within: filter.get("within").cloned(),
        })
    }

    fn matches_term(&self, control: &Value, key: &str, term: &str) -> bool {
        control[key].as_str().is_some_and(|s| {
            let s = s.to_lowercase();
            if self.exact {
                s == term
            } else {
                s.contains(term)
            }
        })
    }

    // 名称、角色和 ID 来自同一份缓存。只有这三项均可能匹配，才需要查询控件值。
    fn matches_identity(&self, control: &Value) -> bool {
        let [role, name, id, _] = &self.terms;
        role.as_ref().is_none_or(|q| {
            control["role"]
                .as_str()
                .is_some_and(|r| r.eq_ignore_ascii_case(q))
                || (control["treeItem"] == true && q.eq_ignore_ascii_case("treeitem"))
        }) && name
            .as_ref()
            .is_none_or(|q| self.matches_term(control, "name", q))
            && id
                .as_ref()
                .is_none_or(|q| self.matches_term(control, "id", q))
    }

    fn matches(&self, control: &Value) -> bool {
        self.matches_identity(control)
            && self.terms[3].as_ref().is_none_or(|q| {
                ["name", "id", "value"]
                    .iter()
                    .any(|key| self.matches_term(control, key, q))
            })
    }

    fn within(&self) -> Option<&Value> {
        self.within.as_ref()
    }
}

fn controls(snapshot: &Value) -> Result<&[Value], String> {
    snapshot["controls"]
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| "INVALID_SNAPSHOT: missing controls".into())
}

fn unique<'a>(snapshot: &'a Value, filter: &Value) -> Result<Option<&'a Value>, String> {
    unique_match(snapshot, &Selector::parse(filter, true)?)
}

pub(super) fn scoped_matches<'a>(
    snapshot: &'a Value,
    selector: &Selector,
) -> Result<Vec<&'a Value>, String> {
    let all = controls(snapshot)?;
    let parent = if let Some(reference) = selector.within() {
        if reference["window"] != snapshot["window"] {
            return Err(STALE.into());
        }
        let index = reference["index"].as_u64().ok_or(STALE)?;
        let parent = match all.iter().find(|c| c["index"].as_u64() == Some(index)) {
            Some(parent) => parent,
            None if snapshot["truncated"] == true => return Err(INCOMPLETE.into()),
            None => return Err(STALE.into()),
        };
        if ["role", "treeItem", "id", "name", "path"]
            .iter()
            .any(|key| parent[*key] != reference[*key])
        {
            return Err(STALE.into());
        }
        Some(parent)
    } else {
        None
    };
    let parent_path = parent
        .map(|p| p["path"].as_array().ok_or(STALE))
        .transpose()?;
    Ok(all
        .iter()
        .filter(|c| {
            if !selector.matches(c) {
                return false;
            }
            let Some(parent_path) = parent_path else {
                return true;
            };
            let Some(path) = c["path"].as_array() else {
                return false;
            };
            path.len() > parent_path.len() && path.starts_with(parent_path)
        })
        .collect())
}

fn unique_match<'a>(snapshot: &'a Value, selector: &Selector) -> Result<Option<&'a Value>, String> {
    let mut hits = scoped_matches(snapshot, selector)?.into_iter();
    let first = hits.next();
    if hits.next().is_some() {
        return Err(AMBIGUOUS.into());
    }
    if snapshot["truncated"] == true {
        return Err(INCOMPLETE.into());
    }
    Ok(first)
}

#[cfg(windows)]
pub(super) fn has_status(snapshot: &Value, name: &str) -> Result<bool, String> {
    Ok(unique_match(snapshot, &Selector::status(name)?)?.is_some())
}

// 用矩形内的像素；例如 1px 宽的按钮不能将中心四舍五入到右边界外。
fn center(c: &Value) -> Option<[i32; 2]> {
    let b = &c["bounds"];
    let axis = |origin: &str, size: &str| {
        let span = b[size].as_f64()?;
        let point = (b[origin].as_f64()? + span / 2.0).floor();
        (span >= 1.0 && (0.0..=i32::MAX as f64).contains(&point)).then_some(point as i32)
    };
    Some([axis("x", "width")?, axis("y", "height")?])
}

struct Condition {
    selector: Selector,
    reference: Option<Value>,
    enabled: Option<bool>,
    value_equals: Option<String>,
}

/// 每轮只读同一窗口一次。选择器用于消歧，不能用可变状态来排除重名项。
pub(super) struct Query {
    filters: Vec<Condition>,
    limit: Option<usize>,
}

/// 从同一窗口的实时快照中取得已消歧、可操作的控件。原生操作不依赖命中测试。
pub(super) fn selected_control<'a>(
    snapshot: &'a Value,
    window: &str,
    target: &Value,
) -> Result<&'a Value, String> {
    if snapshot
        .get("window")
        .is_some_and(|id| id.as_str() != Some(window))
    {
        return Err(STALE.into());
    }
    let c = if let Some(reference) = target.get("reference") {
        // 重定位只返回新引用，不给动作追踪移动目标的权限。锁内再查 ID 唯一性，
        // 同时仍要求当前路径、位置和序号与新引用逐项相同。
        let index = reference["index"].as_u64().ok_or(STALE)?;
        let c = if reference["recheckId"] == true {
            unique_match(snapshot, &Selector::anchor(window, reference)?)?.ok_or(STALE)?
        } else {
            match controls(snapshot)?
                .iter()
                .find(|item| item["index"].as_u64() == Some(index))
            {
                Some(c) => c,
                None if snapshot["truncated"] == true => return Err(INCOMPLETE.into()),
                None => return Err(STALE.into()),
            }
        };
        if reference["window"].as_str() != Some(window)
            || ["index", "role", "treeItem", "id", "name", "path", "bounds"]
                .iter()
                .any(|key| c[*key] != reference[*key])
        {
            return Err(STALE.into());
        }
        c
    } else {
        unique(snapshot, &target["selector"])?.ok_or("NO_MATCH: no control matched the selector")?
    };
    if c["secure"] == true {
        return Err(SECURE.into());
    }
    if c["enabled"] == false {
        return Err("DISABLED_TARGET: control is disabled".into());
    }
    Ok(c)
}

fn resolve(snapshot: &Value, window: &str, target: &Value) -> Result<[i32; 2], String> {
    let c = selected_control(snapshot, window, target)?;
    let [x, y] = center(c).ok_or("INVALID_BOUNDS: no usable control bounds")?;
    // 两个平台都按快照的坐标系核对，不允许把窗口外的控件夹到边缘像素。
    if snapshot["width"].as_u64().is_some_and(|w| x as u64 >= w)
        || snapshot["height"].as_u64().is_some_and(|h| y as u64 >= h)
    {
        return Err("INVALID_BOUNDS: control center is outside the target window".into());
    }
    Ok([x, y])
}

pub(super) fn needs_snapshot(method: &str, params: &Value) -> bool {
    matches!(
        method,
        "click" | "move_mouse" | "drag" | "scroll" | "set_value"
    ) && (params.get("target").is_some() || params.get("toTarget").is_some())
}

/// 只有语义目标才读树。拖拽的两端共享同一个快照，全部成功才交给原有的输入路径。
pub(super) fn prepare<'a>(
    method: &str,
    params: &'a Value,
    inspect: impl FnOnce() -> Result<Value, String>,
) -> Result<Cow<'a, Value>, String> {
    if !needs_snapshot(method, params) {
        return Ok(Cow::Borrowed(params));
    }
    let window = params["window"].as_str().ok_or(STALE)?;
    let snapshot = inspect()?;
    let mut resolved = params.clone();
    for (key, x, y) in [("target", "x", "y"), ("toTarget", "toX", "toY")] {
        if let Some(target) = params.get(key) {
            let [px, py] = resolve(&snapshot, window, target)?;
            resolved[x] = json!(px);
            resolved[y] = json!(py);
        }
    }
    Ok(Cow::Owned(resolved))
}

#[cfg(test)]
mod tests;
