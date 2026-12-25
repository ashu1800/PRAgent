//! 在一次有界的 UIA 或 AX 遍历中筛出候选。不在这里决定是否唯一、可用或可执行；
//! 最终判断仍交给共享的 Query、selected_control 和动作前置检查。
use super::{Query, Selector, STALE};
use serde_json::Value;
use std::collections::HashMap;

pub(crate) struct Locator {
    selectors: Vec<(Selector, usize)>,
    references: Vec<u64>,
    return_values: bool,
    full_scan: bool,
    // 只为等待记录 ID 是否重复。即使某个同 ID 控件不满足名称筛选，也不能给出可重定位引用。
    unique_ids: Option<HashMap<String, bool>>,
}

impl Locator {
    pub(crate) fn query(query: &Query) -> Self {
        // 唯一性检查只需保留首项和证明重名的第二项。enabled 只能在消歧后检查。
        let cap = if query.filters.iter().any(|c| c.selector.within().is_some()) {
            usize::MAX
        } else {
            query.limit.unwrap_or(2)
        };
        Self {
            selectors: query
                .filters
                .iter()
                .map(|condition| (condition.selector.clone(), cap))
                .collect(),
            references: Vec::new(),
            return_values: !query.filters.iter().any(|c| c.selector.within().is_some()),
            full_scan: query.filters.iter().any(|c| c.selector.within().is_some()),
            unique_ids: query.limit.is_none().then(HashMap::new),
        }
    }

    pub(crate) fn action(params: &Value) -> Result<Self, String> {
        let mut selectors = Vec::new();
        let mut references = Vec::new();
        let mut scoped = false;
        for target in ["target", "toTarget"]
            .iter()
            .filter_map(|key| params.get(*key))
        {
            if let Some(reference) = target.get("reference") {
                if reference["recheckId"] == true {
                    let window = params["window"].as_str().ok_or(STALE)?;
                    selectors.push((Selector::anchor(window, reference)?, 2));
                } else {
                    references.push(reference["index"].as_u64().ok_or(STALE)?);
                }
            } else {
                let selector = Selector::parse(&target["selector"], true)?;
                scoped |= selector.within().is_some();
                selectors.push((selector, if scoped { usize::MAX } else { 2 }));
            }
        }
        // clickAndWait 的否定条件也要在同一次扫描里检查，即便按钮是引用。
        if let Some(status) = params["status"].as_str() {
            selectors.push((Selector::status(status)?, 2));
        }
        if scoped {
            for (_, left) in &mut selectors {
                *left = usize::MAX;
            }
        }
        Ok(Self {
            selectors,
            references,
            return_values: false,
            full_scan: scoped,
            unique_ids: None,
        })
    }

    pub(crate) fn needs_value(&self, control: &Value) -> bool {
        self.selectors.iter().any(|(s, left)| {
            *left > 0 && (self.return_values || s.terms[3].is_some()) && s.matches_identity(control)
        })
    }

    pub(crate) fn requires_value(&self, control: &Value) -> bool {
        self.selectors.iter().any(|(selector, left)| {
            if *left == 0 || selector.terms[3].is_none() || !selector.matches_identity(control) {
                return false;
            }
            let text = selector.terms[3].as_ref().unwrap();
            !selector.matches_term(control, "name", text)
                && !selector.matches_term(control, "id", text)
        })
    }

    pub(crate) fn keep(&mut self, index: usize, control: &Value) -> bool {
        if let (Some(ids), Some(id)) = (&mut self.unique_ids, control["id"].as_str()) {
            ids.entry(id.to_lowercase())
                .and_modify(|unique| *unique = false)
                .or_insert(true);
        }
        let was = self.references.len();
        self.references.retain(|&i| i != index as u64);
        let mut keep = self.full_scan || was != self.references.len();
        // 一项可能同时满足多条条件。分别计数，但只保留一份控件和原生引用。
        for (selector, left) in &mut self.selectors {
            if *left != 0 && selector.matches(control) {
                *left -= 1;
                keep = true;
            }
        }
        keep
    }

    // 仅对扫描完整的等待结果调用。只回传是否可重定位；不跨轮持有全窗 ID 索引。
    pub(crate) fn mark_anchors(&self, controls: &mut [Value]) {
        let Some(ids) = &self.unique_ids else { return };
        for c in controls {
            if c["secure"] != true
                && c["identityTruncated"] != true
                && c["id"].as_str().is_some_and(|id| {
                    !id.trim().is_empty() && ids.get(&id.to_lowercase()) == Some(&true)
                })
            {
                c["canRelocate"] = Value::Bool(true);
            }
        }
    }

    pub(crate) fn finished(&self) -> bool {
        self.references.is_empty() && self.selectors.iter().all(|(_, left)| *left == 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sparse_hits_have_per_selector_quotas_and_keep_the_global_index() {
        let filter = json!({"role":"button", "limit":1});
        let narrow = json!({"name":"尾部", "exact":true});
        let batch = Query::parse(&json!({"filters":[filter,narrow,narrow]})).unwrap();
        let mut locator = Locator::query(&batch);
        let mut hits = vec![];
        for i in 0..4000 {
            let name = if i == 3999 { "尾部" } else { "干扰" };
            if locator.keep(i, &json!({"role":"button", "name":name, "enabled":i!=1})) {
                hits.push(i);
            }
        }
        assert_eq!(hits, [0, 1, 3999]);
        assert!(!locator.finished());
        assert!(locator.keep(4000, &json!({"name":"尾部"})));
        assert!(locator.finished());
        let mut discovery = Locator::query(&Query::parse(&filter).unwrap());
        assert!(discovery.keep(123, &json!({"role":"button"})));
        assert!(discovery.finished());
        assert!(!discovery.keep(124, &json!({"role":"button"})));
    }

    #[test]
    fn scoped_actions_keep_the_full_snapshot_for_parent_validation() {
        let parent = json!({"window":"w","index":0,"role":"group","name":"A","id":"a","path":[0]});
        let params = json!({"window":"w","target":{"selector":{"within":parent,"name":"保存"}}});
        let mut locator = Locator::action(&params).unwrap();
        assert!(locator.full_scan);
        assert!(!locator.return_values);
        let unrelated_field = json!({"role":"field","name":"标题","id":"private-value"});
        assert!(!locator.needs_value(&unrelated_field));
        assert!(locator.keep(0, &json!({"role":"group","name":"A","id":"a"})));
        assert!(locator.keep(1, &json!({"role":"button","name":"保存","id":"save-a"})));
        assert!(locator.keep(3, &json!({"role":"button","name":"其他","id":"noise"})));
        assert!(!locator.finished());
    }

    #[test]
    fn references_do_not_hide_status_or_the_other_drag_endpoint() {
        let params = json!({"target":{"reference":{"index":250}}, "status":" 保存完成 "});
        let mut locator = Locator::action(&params).unwrap();
        assert!(locator.keep(250, &json!({"role":"button"})));
        assert!(!locator.finished());
        assert!(!locator.keep(251, &json!({"role":"text","name":"保存完成副本"})));
        assert!(locator.keep(252, &json!({"role":"text","name":"保存完成"})));
        let mut drag = Locator::action(&json!({
            "target":{"reference":{"index":260}}, "toTarget":{"reference":{"index":3}}
        }))
        .unwrap();
        assert!(drag.keep(3, &Value::Null));
        assert!(!drag.finished());
        assert!(!drag.keep(4, &Value::Null));
        assert!(drag.keep(260, &Value::Null));
        assert!(drag.finished());
    }

    #[test]
    fn action_text_reads_only_the_matching_fields() {
        let field = json!({"role":"field", "id":"101", "name":"任务标题"});
        let query = Query::parse(&json!({"filters":[{"role":"button"},{"id":"102","exact":true}]}))
            .unwrap();
        assert!(!Locator::query(&query).needs_value(&field));
        let by_id = Query::parse(&json!({"role":"FIELD","id":"101"})).unwrap();
        assert!(Locator::query(&by_id).needs_value(&field));
        for key in ["target", "toTarget"] {
            for (selector, read) in [
                (json!({"name":"标题"}), false),
                (json!({"id":"101","text":"标题"}), true),
                (json!({"id":"102","text":"标题"}), false),
                (json!({"role":"button","text":"标题"}), false),
            ] {
                assert_eq!(
                    Locator::action(&json!({key:{"selector":selector}}))
                        .unwrap()
                        .needs_value(&field),
                    read
                );
            }
        }
        for (key, selector, read) in [
            ("by-name", json!({"name":"标题","text":"标题"}), false),
            ("by-value", json!({"name":"标题","text":"完成"}), true),
            ("unrelated", json!({"name":"其他","text":"完成"}), false),
        ] {
            let locator = Locator::action(&json!({"target":{"selector":selector}})).unwrap();
            assert_eq!(locator.requires_value(&field), read, "{key}");
        }
        let by_value = Locator::action(&json!({"target":{"selector":{"text":"完成"}}})).unwrap();
        assert!(by_value.needs_value(&field));
        assert!(by_value.requires_value(&field));
        assert!(
            !Locator::action(&json!({"target":{"reference":{"index":0}}}))
                .unwrap()
                .needs_value(&field)
        );
    }
}
