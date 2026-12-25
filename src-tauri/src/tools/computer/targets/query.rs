//! 等待首先确定同一窗内唯一身份，再检查可变条件。轮询只读取，不派发动作。
use super::{
    center, scoped_matches, unique_match, Condition, Query, Selector, FIELDS, INCOMPLETE,
    MAX_VALUE_CHARS, SECURE, STALE,
};
use serde_json::{json, Value};

impl Condition {
    fn parse(filter: &Value, unique: bool, window: Option<&str>) -> Result<Self, String> {
        let enabled = match filter.get("enabled") {
            None => None,
            Some(Value::Bool(b)) => Some(*b),
            _ => return Err("INVALID_SELECTOR: enabled must be a boolean".into()),
        };
        let value_equals = match filter.get("valueEquals") {
            None => None,
            Some(Value::String(v))
                if unique && !v.contains('\0') && v.chars().nth(MAX_VALUE_CHARS).is_none() =>
            {
                Some(v.clone())
            }
            _ => return Err(format!(
                "INVALID_SELECTOR: wait for a string of at most {MAX_VALUE_CHARS} characters without NUL using valueEquals"
            )),
        };
        // text 会同时匹配标签、ID 或当前值，不能用于按内容消除歧义。
        if value_equals.is_some() && filter.get("text").is_some() {
            return Err(
                "INVALID_SELECTOR: use role/name/id instead of text with valueEquals".into(),
            );
        }
        let reference = filter.get("reference");
        let selector = if let Some(r) = reference {
            if !unique
                || FIELDS.iter().any(|k| filter.get(*k).is_some())
                || filter.get("exact").is_some()
            {
                return Err("INVALID_SELECTOR: wait for a control or a selector, not both".into());
            }
            Selector::anchor(window.ok_or(STALE)?, r)?
        } else {
            Selector::parse(filter, unique)?
        };
        Ok(Self {
            selector,
            reference: reference.cloned(),
            enabled,
            value_equals,
        })
    }

    fn ready(&self, control: &Value) -> Result<bool, String> {
        if control["secure"] == true && (self.reference.is_some() || self.value_equals.is_some()) {
            return Err(SECURE.into());
        }
        if let Some(reference) = &self.reference {
            if control["identityTruncated"] == true
                || ["role", "treeItem", "id", "name"]
                    .iter()
                    .any(|k| control[*k] != reference[*k])
            {
                return Err(STALE.into());
            }
        }
        if let Some(wanted) = &self.value_equals {
            if !matches!(control["role"].as_str(), Some("field" | "combobox")) {
                return Err(
                    "INVALID_TARGET: valueEquals requires a readable field or combobox".into(),
                );
            }
            let actual = control["value"].as_str().ok_or(INCOMPLETE)?;
            if control["valueTruncated"] == true || actual != wanted {
                return Ok(false);
            }
        }
        Ok(self.enabled.is_none_or(|v| control["enabled"] == v))
    }
}

impl Query {
    pub(in crate::tools::computer) fn parse(params: &Value) -> Result<Self, String> {
        let batch = params.get("filters");
        let unique = batch.is_some() || params["unique"] == true;
        let filters = match batch {
            Some(v) => v
                .as_array()
                .map(Vec::as_slice)
                .filter(|items| (1..=16).contains(&items.len()))
                .ok_or("INVALID_SELECTOR: waitForAll requires 1-16 selectors")?,
            None => std::slice::from_ref(params),
        };
        let filters = filters
            .iter()
            .map(|f| Condition::parse(f, unique, params["window"].as_str()))
            .collect::<Result<_, _>>()?;
        let limit =
            (!unique).then(|| params["limit"].as_u64().unwrap_or(20).clamp(1, 100) as usize);
        Ok(Self { filters, limit })
    }

    pub(in crate::tools::computer) fn collect(&self, snapshot: &Value) -> Result<Value, String> {
        let decorate = |control: &Value| {
            let mut item = control.clone();
            if snapshot["truncated"] == true {
                item["snapshotTruncated"] = Value::Bool(true);
            }
            if let Some([x, y]) = center(control) {
                item["center"] = json!({"x": x, "y": y});
            }
            item
        };
        if let Some(cap) = self.limit {
            let selector = &self.filters[0].selector;
            let hits: Vec<_> = scoped_matches(snapshot, selector)?
                .into_iter()
                .take(cap)
                .map(decorate)
                .collect();
            if hits.is_empty() && snapshot["truncated"] == true {
                return Err(INCOMPLETE.into());
            }
            return Ok(Value::Array(hits));
        }
        let mut hits = Vec::with_capacity(self.filters.len());
        for condition in &self.filters {
            if let Some(r) = &condition.reference {
                if snapshot["window"] != r["window"] {
                    return Err(STALE.into());
                }
            }
            // 未就绪时仍须检查后续条件，不能掩盖歧义或截断。
            if let Some(c) = unique_match(snapshot, &condition.selector)? {
                if condition.ready(c)? {
                    hits.push(c);
                }
            }
        }
        if hits.len() != self.filters.len() {
            return Ok(Value::Array(Vec::new()));
        }
        Ok(Value::Array(hits.into_iter().map(decorate).collect()))
    }
}
