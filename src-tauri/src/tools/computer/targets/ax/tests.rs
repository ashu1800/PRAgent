use super::*;
use crate::tools::computer::targets::{prepare, Query, AMBIGUOUS, INCOMPLETE, STALE};
use std::cell::Cell;

#[derive(Debug, Default)]
struct Node {
    role: &'static str,
    name: &'static str,
    id: &'static str,
    subrole: &'static str,
    value: &'static str,
    fail: &'static str,
    children: Vec<Node>,
    value_reads: Cell<usize>,
    child_reads: Cell<usize>,
}

impl Node {
    fn new(role: &'static str, name: &'static str) -> Self {
        Self {
            role,
            name,
            ..Self::default()
        }
    }

    fn window(children: Vec<Node>) -> Self {
        Self {
            children,
            ..Self::new("AXWindow", "测试窗口")
        }
    }

    fn scan(&self, locator: Option<Locator>) -> Snapshot<&Self> {
        scan(
            self,
            "w",
            [100, 200, 400, 300],
            [800, 600],
            locator,
            &|| false,
        )
        .unwrap()
    }

    fn query(&self, filter: Value) -> Result<Value, String> {
        let query = Query::parse(&filter)?;
        query.collect(&self.scan(Some(Locator::query(&query))).data)
    }

    fn action(&self, params: &Value) -> Snapshot<&Self> {
        self.scan(Some(Locator::action(params).unwrap()))
    }
}

impl Element for &Node {
    type Children = std::vec::IntoIter<Read<Self>>;

    fn string(&self, key: &str) -> Read<Option<String>> {
        if key == "AXValue" {
            self.value_reads.set(self.value_reads.get() + 1);
        }
        if key == self.fail {
            return Err(Unreadable);
        }
        let text = match key {
            "AXRole" => self.role,
            "AXTitle" => self.name,
            "AXSubrole" => self.subrole,
            "AXIdentifier" => self.id,
            "AXValue" => self.value,
            _ => "",
        };
        Ok((!text.is_empty()).then(|| text.to_string()))
    }

    fn enabled(&self) -> Read<bool> {
        if self.fail == "AXEnabled" {
            Err(Unreadable)
        } else {
            Ok(true)
        }
    }

    fn rect(&self) -> Option<[f64; 4]> {
        // 所有元素重叠，无法通过坐标区分原生目标。
        Some([115.0, 210.0, 15.0, 10.0])
    }

    fn children(&self) -> Read<Self::Children> {
        self.child_reads.set(self.child_reads.get() + 1);
        if self.fail == "AXChildren" {
            return Err(Unreadable);
        }
        Ok(self.children.iter().map(Ok).collect::<Vec<_>>().into_iter())
    }
}

fn reference(control: &Value) -> Value {
    let mut r = control.clone();
    r["window"] = json!("w");
    json!({"reference":r})
}

#[test]
fn wide_tree_keeps_overview_paths_and_binds_the_actual_tail_element() {
    let mut children: Vec<_> = (0..260).map(|_| Node::new("AXButton", "干扰")).collect();
    children[100].name = "保存";
    children[259].name = "保存";
    children.push(Node {
        children: vec![Node {
            id: "tail",
            value: "草稿",
            ..Node::new("AXTextField", "标题")
        }],
        ..Node::new("AXGroup", "")
    });
    let mut tree = Node::window(children);
    let overview = tree.scan(None).data;
    assert_eq!(overview["truncated"], true);
    assert_eq!(overview["controls"].as_array().unwrap().len(), MAX_OVERVIEW);
    let button = &overview["controls"][101];
    assert_eq!(button["path"], json!([100]));
    assert_eq!(button["center"], json!({"x":45,"y":30}));
    let click = json!({"window":"w", "target":reference(button)});
    let mut snapshot = tree.action(&click);
    let el = snapshot
        .take_native("click", &click, true)
        .unwrap()
        .unwrap();
    assert!(std::ptr::eq(el, &tree.children[100]));
    assert_eq!(
        snapshot.take_native("click", &click, true).unwrap_err(),
        STALE
    );
    let named = json!({"window":"w", "target":{"selector":{"name":"保存","limit":1}}});
    assert_eq!(
        tree.action(&named)
            .take_native("click", &named, true)
            .unwrap_err(),
        AMBIGUOUS
    );
    assert_eq!(
        tree.query(json!({"filters":[{"name":"保存"}]}))
            .unwrap_err(),
        AMBIGUOUS
    );
    let tail = tree.query(json!({"role":"field","id":"tail"})).unwrap();
    assert_eq!(tail[0]["index"], 261);
    assert_eq!(tail[0]["path"], json!([260, 0]));
    assert_eq!(tail[0]["value"], "草稿");
    let edit = json!({"window":"w", "target":reference(&tail[0])});
    let field = tree
        .action(&edit)
        .take_native("set_value", &edit, true)
        .unwrap()
        .unwrap();
    assert!(std::ptr::eq(field, &tree.children[260].children[0]));
    assert_eq!(field.value_reads.get(), 1);
    let drag = json!({"window":"w", "target":reference(button), "toTarget":reference(&tail[0])});
    let both = tree.action(&drag).data;
    assert_eq!(both["controls"].as_array().unwrap().len(), 2);
    assert_eq!(prepare("drag", &drag, || Ok(both)).unwrap()["toX"], 45);
    // 添加一个不占控件序号的容器，只改变原始路径。
    tree.children.insert(260, Node::new("AXGroup", ""));
    assert_eq!(
        tree.action(&edit)
            .take_native("set_value", &edit, true)
            .unwrap_err(),
        STALE
    );
}

#[test]
fn secure_nodes_are_leaves_and_unrelated_fields_are_not_read() {
    let tree = Node::window(vec![
        Node {
            value: "无关草稿",
            ..Node::new("AXTextField", "备注")
        },
        Node {
            subrole: "AXSecureTextField",
            value: "不可读取",
            children: vec![Node::new("AXButton", "隐藏项")],
            ..Node::new("AXTextField", "口令")
        },
        Node {
            value: "不可读取",
            ..Node::new("AXSecureTextField", "口令二")
        },
        Node {
            value: "已保存",
            ..Node::new("AXStaticText", "")
        },
        Node {
            value: "目标草稿",
            ..Node::new("AXTextArea", "正文")
        },
    ]);
    let hits = tree.query(json!({"filters":[{"role":"text","name":"已保存"},{"role":"field","name":"正文","text":"目标"}]})).unwrap();
    assert_eq!(hits[0]["index"], 4);
    assert_eq!(hits[1]["value"], "目标草稿");
    assert_eq!(tree.children[0].value_reads.get(), 0);
    assert_eq!(tree.children[4].value_reads.get(), 1);
    let safe = tree.scan(None).data;
    assert!(!safe.to_string().contains("不可读取"));
    assert!(!safe.to_string().contains("隐藏项"));
    for index in [2, 3] {
        let edit = json!({"window":"w", "target":reference(&safe["controls"][index])});
        assert!(tree
            .action(&edit)
            .take_native("set_value", &edit, true)
            .unwrap_err()
            .starts_with("SECURE_TARGET"));
        assert_eq!(tree.children[index - 1].value_reads.get(), 0);
        assert_eq!(tree.children[index - 1].child_reads.get(), 0);
    }
}

#[test]
fn relocation_uses_unique_complete_ids_and_binds_the_new_element_only() {
    let mut tree = Node::window(vec![
        Node {
            id: "draft",
            value: "初稿",
            ..Node::new("AXTextField", "内容")
        },
        Node {
            id: "commit",
            ..Node::new("AXButton", "提交")
        },
        Node {
            id: "other",
            value: "无关",
            ..Node::new("AXTextField", "备注")
        },
    ]);
    let initial = tree
        .query(json!({"filters":[{"name":"内容"},{"name":"提交"}]}))
        .unwrap();
    assert_eq!(initial[0]["canRelocate"], true);
    let old = json!({"window":"w","target":reference(&initial[1])});
    tree.children[0].value = "新草稿";
    tree.children
        .insert(0, Node::new("AXStaticText", "校验结果"));
    let mut condition = reference(&initial[0]);
    condition["valueEquals"] = json!("新草稿");
    let request = json!({"window":"w","filters":[condition, reference(&initial[1])]});
    let hits = tree.query(request.clone()).unwrap();
    assert_eq!(hits[0]["value"], "新草稿");
    assert_eq!(hits[1]["path"], json!([2]));
    assert_eq!(tree.children[3].value_reads.get(), 0);
    assert_eq!(
        tree.action(&old)
            .take_native("click", &old, true)
            .unwrap_err(),
        STALE
    );
    let mut live = json!({"window":"w","target":reference(&hits[1])});
    live["target"]["reference"]["recheckId"] = json!(true);
    let button = tree
        .action(&live)
        .take_native("click", &live, true)
        .unwrap()
        .unwrap();
    assert!(std::ptr::eq(button, &tree.children[2]));
    tree.children.push(Node {
        id: "COMMIT",
        ..Node::new("AXButton", "另一个操作")
    });
    assert_eq!(
        tree.action(&live)
            .take_native("click", &live, true)
            .unwrap_err(),
        AMBIGUOUS
    );
    assert_eq!(tree.query(request).unwrap_err(), AMBIGUOUS);
    let single = tree
        .query(json!({"filters":[{"role":"button","name":"提交"}]}))
        .unwrap();
    assert!(single[0].get("canRelocate").is_none());
    assert!(tree
        .query(json!({"window":"w","filters":[reference(&single[0])]}))
        .unwrap_err()
        .starts_with("STALE_TARGET"));
}

#[test]
fn value_checks_reject_protected_unreadable_or_clipped_ax_data() {
    let tree = Node::window(vec![
        Node {
            id: "pin",
            value: "不可读",
            ..Node::new("AXSecureTextField", "密码")
        },
        Node {
            id: "draft",
            fail: "AXValue",
            ..Node::new("AXTextField", "内容")
        },
        Node {
            id: "mode",
            value: "中文",
            ..Node::new("AXComboBox", "语言")
        },
        Node {
            id: concat!(
                "abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz0123456789",
                "abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz0123456789"
            ),
            ..Node::new("AXButton", "长标识")
        },
    ]);
    let query = |id, value| tree.query(json!({"filters":[{"id":id,"valueEquals":value}]}));
    assert!(query("pin", "").unwrap_err().starts_with("SECURE_TARGET"));
    assert_eq!(tree.children[0].value_reads.get(), 0);
    assert_eq!(query("draft", "").unwrap_err(), INCOMPLETE);
    assert_eq!(query("mode", "中文").unwrap()[0]["name"], "语言");
    let clipped = tree.query(json!({"filters":[{"name":"长标识"}]})).unwrap();
    assert_eq!(clipped[0]["identityTruncated"], true);
    assert!(clipped[0].get("canRelocate").is_none());
}

#[test]
fn failed_reads_cannot_prove_absence_or_uniqueness() {
    for key in [
        "AXRole",
        "AXSubrole",
        "AXTitle",
        "AXIdentifier",
        "AXChildren",
        "AXEnabled",
        "AXValue",
    ] {
        let value = if key == "AXEnabled" {
            "保存"
        } else {
            "其他"
        };
        let tree = Node::window(vec![
            Node::new("AXButton", "保存"),
            Node {
                fail: key,
                value,
                ..Node::new("AXTextField", "备注")
            },
        ]);
        let query = json!({"text":"保存"});
        let hits = tree.query(query.clone()).unwrap();
        assert_eq!(hits[0]["snapshotTruncated"], true, "{key}");
        let click = json!({"window":"w", "target":{"selector":query}});
        let err = tree
            .action(&click)
            .take_native("click", &click, true)
            .unwrap_err();
        assert_eq!(err, INCOMPLETE, "{key}");
        let first = tree.query(json!({"text":"保存", "limit":1})).unwrap();
        assert!(first[0].get("snapshotTruncated").is_none());
        if key == "AXSubrole" {
            assert_eq!(tree.children[1].value_reads.get(), 0);
        }
    }
    let tree = Node::window(vec![Node {
        fail: "AXChildren",
        ..Node::new("AXGroup", "")
    }]);
    assert_eq!(
        tree.query(json!({"name":"不存在"})).unwrap_err(),
        INCOMPLETE
    );
    assert_eq!(
        Node::window(vec![])
            .query(json!({"name":"不存在"}))
            .unwrap(),
        json!([])
    );
}

#[test]
fn exact_budgets_are_complete_but_unvisited_siblings_and_depth_are_not() {
    let mut tree = Node::window(
        (1..MAX_CONTROLS)
            .map(|_| Node::new("AXButton", "其他"))
            .collect(),
    );
    tree.children[0].name = "保存";
    let filter = json!({"filters":[{"role":"button", "name":"保存"}]});
    assert_eq!(tree.query(filter.clone()).unwrap()[0]["index"], 1);
    tree.children.push(Node::new("AXButton", "保存"));
    assert_eq!(tree.query(filter).unwrap_err(), INCOMPLETE);
    assert_eq!(tree.query(json!({"name":"末尾"})).unwrap_err(), INCOMPLETE);
    let click = json!({"window":"w", "target":{"selector":{"name":"保存"}}});
    assert_eq!(
        tree.action(&click)
            .take_native("click", &click, true)
            .unwrap_err(),
        INCOMPLETE
    );
    let hidden = Node::window((0..MAX_VISITS).map(|_| Node::new("AXGroup", "")).collect());
    assert_eq!(
        hidden.query(json!({"name":"末尾"})).unwrap_err(),
        INCOMPLETE
    );
    let mut deep = Node::new("AXButton", "末尾");
    for _ in 1..MAX_DEPTH {
        deep = Node::window(vec![deep]);
    }
    assert_eq!(
        deep.query(json!({"name":"末尾"})).unwrap()[0]["index"],
        MAX_DEPTH - 1
    );
    assert_eq!(
        Node::window(vec![deep])
            .query(json!({"name":"末尾"}))
            .unwrap_err(),
        INCOMPLETE
    );
}

#[test]
fn coordinate_hit_tests_use_the_whole_sibling_list_and_stop_at_secure_fields() {
    let mut tree = Node::window((0..260).map(|_| Node::new("AXButton", "重叠")).collect());
    let find = |root| at_point(root, [117.0, 211.0], "click", &|| false);
    let el = find(&tree).unwrap().unwrap();
    assert!(std::ptr::eq(el, &tree.children[259]));
    assert!(at_point(&tree, [130.0, 210.0], "click", &|| false)
        .unwrap()
        .is_none());
    tree.children.push(Node {
        subrole: "AXSecureTextField",
        children: vec![Node::new("AXButton", "内部")],
        ..Node::new("AXTextField", "口令")
    });
    for method in ["click", "set_value"] {
        assert!(at_point(&tree, [117.0, 211.0], method, &|| false)
            .unwrap_err()
            .starts_with("SECURE_TARGET"));
    }
    assert_eq!(tree.children[260].child_reads.get(), 0);
    tree.children[260].fail = "AXSubrole";
    assert_eq!(
        at_point(&tree, [117.0, 211.0], "set_value", &|| false).unwrap_err(),
        INCOMPLETE
    );
}

#[test]
fn interrupted_scan_never_returns_an_actionable_partial_result() {
    let tree = Node::window(vec![
        Node::new("AXButton", "保存"),
        Node::new("AXButton", "其他"),
    ]);
    let steps = Cell::new(0);
    let result = scan(&tree, "w", [0, 0, 100, 100], [100, 100], None, &|| {
        steps.set(steps.get() + 1);
        steps.get() >= 3
    });
    assert!(matches!(result, Err(e) if e.starts_with("cancelled")));
}
