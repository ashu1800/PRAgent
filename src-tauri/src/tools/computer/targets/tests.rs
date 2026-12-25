use super::*;
use std::cell::Cell;
use std::rc::Rc;
use std::time::Instant;

fn button(i: usize, name: &str) -> Value {
    json!({"index":i, "role":"button", "name": name, "id":format!("btn-{i}"), "path":[i],
        "bounds":{"x": 10 + i*30, "y":20, "width":1, "height":20}, "enabled":true})
}

fn query(snapshot: &Value, filter: &Value) -> Result<Value, String> {
    Query::parse(filter)?.collect(snapshot)
}

#[test]
fn batch_requires_one_current_unambiguous_snapshot_and_preserves_order() {
    let mut tree = json!({"controls":[button(0,"保存"),button(1,"预览")]});
    let filters = json!({"filters":[{"name":"预览", "enabled":true},{"id":"btn-0"}]});
    let hits = query(&tree, &filters).unwrap();
    assert_eq!(hits[0]["index"], 1);
    assert_eq!(hits[1]["index"], 0);
    tree["controls"][1]["enabled"] = json!(false);
    assert_eq!(query(&tree, &filters).unwrap(), json!([]));
    tree["truncated"] = json!(true);
    assert_eq!(query(&tree, &filters).unwrap_err(), INCOMPLETE);
    tree["truncated"] = json!(false);
    tree["controls"][0]["name"] = json!("预览");
    let ambiguous =
        json!({"filters":[{"name":"尚未出现"},{"name":"预览","enabled":true,"limit":1}]});
    assert_eq!(query(&tree, &ambiguous).unwrap_err(), AMBIGUOUS);
    for invalid in [
        json!([]),
        json!([{}]),
        json!(false),
        json!([{"role":"field","enabled":"true"}]),
        Value::Array(vec![json!({"name":"x"}); 17]),
    ] {
        assert!(query(&tree, &json!({"filters":invalid}))
            .unwrap_err()
            .starts_with("INVALID_SELECTOR"));
    }
}

#[test]
fn treeitem_is_a_strict_subset_of_row_and_state_is_not_identity() {
    let mut frame = json!({"window":"w","controls":[
        {"index":0,"role":"row","name":"资料"},
        {"index":1,"role":"row","treeItem":true,"name":"资料","expandState":"collapsed","id":"folder"}
    ]});
    let selector = json!({"role":"TreeItem","name":"资料","exact":true});
    let hits = query(&frame, &selector).unwrap();
    assert_eq!(hits, json!([frame["controls"][1]]));
    assert_eq!(
        unique(&frame, &json!({"role":"row","name":"资料"})).unwrap_err(),
        AMBIGUOUS
    );
    let mut reference = hits[0].clone();
    reference["window"] = json!("w");
    reference["canRelocate"] = json!(true);
    let target = json!({"reference":reference});
    let wait = json!({"window":"w","unique":true,"reference":reference});
    frame["controls"][1]["expandState"] = json!("expanded");
    assert_eq!(
        selected_control(&frame, "w", &target).unwrap()["expandState"],
        "expanded"
    );
    assert_eq!(query(&frame, &wait).unwrap()[0]["expandState"], "expanded");
    frame["controls"][1]
        .as_object_mut()
        .unwrap()
        .remove("treeItem");
    assert_eq!(selected_control(&frame, "w", &target).unwrap_err(), STALE);
    assert_eq!(query(&frame, &wait).unwrap_err(), STALE);
    assert_eq!(query(&frame, &selector).unwrap(), json!([]));
}

#[test]
fn within_limits_same_name_to_current_parent_descendants() {
    let mut frame = json!({"window":"w","truncated":false,"controls":[
        {"index":0,"role":"group","name":"项目甲","id":"project-a","path":[0]},
        {"index":1,"role":"button","name":"文档","id":"doc-a","path":[0,0]},
        {"index":2,"role":"group","name":"项目乙","id":"project-b","path":[1]},
        {"index":3,"role":"button","name":"文档","id":"doc-b","path":[1,0]},
        {"index":4,"role":"button","name":"其他","id":"other","path":[0,1]}
    ]});
    let parent =
        json!({"window":"w","index":0,"role":"group","name":"项目甲","id":"project-a","path":[0]});
    let found = query(&frame, &json!({"within":parent,"name":"文档","exact":true})).unwrap();
    assert_eq!(found.as_array().unwrap().len(), 1);
    assert_eq!(found[0]["id"], "doc-a");
    let action = json!({"selector":{"within":parent,"name":"文档","exact":true}});
    assert_eq!(
        selected_control(&frame, "w", &action).unwrap()["id"],
        "doc-a"
    );
    let mut wrong_parent = action.clone();
    wrong_parent["selector"]["within"]["index"] = json!(2);
    assert_eq!(
        selected_control(&frame, "w", &wrong_parent).unwrap_err(),
        STALE
    );

    frame["controls"][0]["path"] = json!([4]);
    assert_eq!(
        query(&frame, &json!({"within":parent,"name":"文档","exact":true})).unwrap_err(),
        STALE
    );
    assert!(query(
        &frame,
        &json!({"within":{"window":"w","index":0},"name":"文档"})
    )
    .unwrap_err()
    .starts_with("INVALID_SELECTOR"));
}

#[test]
fn discovery_is_plural_but_actions_check_the_entire_result() {
    let tree = json!({"controls":[button(0,"保存"),button(1,"另存为"),button(2,"保存副本")]});
    let filter = json!({"name":"保存", "limit":1});
    assert_eq!(query(&tree, &filter).unwrap()[0]["center"]["x"], 10);
    assert_eq!(unique(&tree, &filter).unwrap_err(), AMBIGUOUS);
    assert_eq!(
        unique(
            &tree,
            &json!({"role":"Button", "name":"保存", "exact":true})
        )
        .unwrap()
        .unwrap()["index"],
        0
    );
    assert_eq!(
        query(&tree, &json!({"text":"BTN-"}))
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert!(unique(&tree, &json!({"name":"   "})).is_err());
    assert!(unique(&tree, &json!({"name":5,"role":"button"})).is_err());
    let partial = json!({"truncated":true,"controls":[button(0,"保存")]});
    assert_eq!(unique(&partial, &filter).unwrap_err(), INCOMPLETE);
    let candidates = query(&partial, &filter).unwrap();
    assert_eq!(candidates.as_array().unwrap().len(), 1);
    assert_eq!(candidates[0]["snapshotTruncated"], true);
    assert!(query(&tree, &filter).unwrap()[0]
        .get("snapshotTruncated")
        .is_none());
}

#[test]
fn missing_is_not_absent_until_the_scan_is_complete() {
    let mut tree = json!({"truncated":true, "controls":[button(0,"其他")]});
    let filter = json!({"name":"保存"});
    let target = json!({"selector":filter});
    for request in [
        filter.clone(),
        json!({"filters":[filter]}),
        json!({"unique":true,"name":"保存"}),
    ] {
        assert_eq!(query(&tree, &request).unwrap_err(), INCOMPLETE);
    }
    assert_eq!(
        selected_control(&tree, "w", &target).unwrap_err(),
        INCOMPLETE
    );
    assert_eq!(
        selected_control(&tree, "w", &json!({"reference":{"window":"w","index":999}}),)
            .unwrap_err(),
        INCOMPLETE
    );
    tree["truncated"] = json!(false);
    assert_eq!(
        selected_control(&tree, "w", &json!({"reference":{"window":"w","index":999}}),)
            .unwrap_err(),
        STALE
    );
    assert_eq!(query(&tree, &filter).unwrap(), json!([]));
    assert!(selected_control(&tree, "w", &target)
        .unwrap_err()
        .starts_with("NO_MATCH"));
}

#[test]
fn sparse_controls_keep_original_indices_paths_and_drag_endpoints() {
    let mut before = button(3, "起点");
    let mut after = button(306, "终点");
    before["path"] = json!([0, 2]);
    after["path"] = json!([0, 18, 283]);
    let tree = json!({"window":"a", "controls":[before,after]});
    after["window"] = json!("a");
    let mut args =
        json!({"window":"a","target":{"reference":after},"toTarget":{"selector":{"name":"起点"}}});
    let drag = prepare("drag", &args, || Ok(tree.clone())).unwrap();
    assert_eq!(drag["x"], 9190);
    assert_eq!(drag["toX"], 100);
    for (key, value) in [("index", json!(1)), ("path", json!([0, 18, 282]))] {
        args["target"]["reference"] = after.clone();
        args["target"]["reference"][key] = value;
        assert_eq!(
            prepare("drag", &args, || Ok(tree.clone())).unwrap_err(),
            STALE
        );
    }
}

#[test]
fn unavailable_or_mismatched_targets_never_resolve() {
    let params = json!({"window":"a","target":{"selector":{"name":"保存"}}});
    for (key, value, reason) in [
        ("enabled", json!(false), "DISABLED_TARGET"),
        ("secure", json!(true), "SECURE_TARGET"),
        ("bounds", json!(null), "INVALID_BOUNDS"),
    ] {
        let mut c = button(0, "保存");
        c[key] = value;
        assert!(prepare("click", &params, || Ok(json!({"controls":[c]})))
            .unwrap_err()
            .starts_with(reason));
    }
    assert_eq!(
        prepare("click", &params, || Ok(
            json!({"window":"b","controls":[button(0,"保存")]})
        ))
        .unwrap_err(),
        STALE
    );
    assert!(matches!(
        prepare("click", &json!({"x":5, "y":8}), || panic!(
            "coordinates must not scan"
        ))
        .unwrap(),
        Cow::Borrowed(_)
    ));
}

#[test]
fn window_edges_are_exclusive_and_drag_endpoints_share_one_snapshot() {
    let args = json!({"window":"a", "target":{"selector":{"id":"btn-0"}},
        "toTarget":{"selector":{"id":"btn-1"}}});
    let mut tree =
        json!({"window":"a", "controls":[button(0,"左"),button(1,"右")], "width":41, "height":31});
    let good = prepare("drag", &args, || Ok(tree.clone())).unwrap();
    assert_eq!(good["toX"], 40);
    assert_eq!(good["toY"], 30);
    for (w, h) in [(40, 31), (41, 30)] {
        tree["width"] = json!(w);
        tree["height"] = json!(h);
        let error = prepare("drag", &args, || Ok(tree.clone())).unwrap_err();
        assert!(error.starts_with("INVALID_BOUNDS"));
    }
}

#[test]
fn revalidation_checks_identity_and_geometry_but_not_editable_values() {
    let mut original = button(0, "保存");
    original["path"] = json!([0, 3]);
    let mut reference = original.clone();
    reference["window"] = json!("a");
    let params = json!({"window":"a","target":{"reference":reference}});
    for key in ["index", "path", "bounds", "role", "id", "name"] {
        let mut changed = original.clone();
        changed[key] = Value::Null;
        assert_eq!(
            prepare("set_value", &params, || Ok(json!({"controls":[changed]}))).unwrap_err(),
            STALE
        );
    }
    let mut shifted = original.clone();
    shifted["bounds"]["y"] = json!(19);
    assert_eq!(
        prepare("set_value", &params, || Ok(json!({"controls":[shifted]}))).unwrap_err(),
        STALE
    );
    original["value"] = json!("新值");
    assert_eq!(
        prepare("click", &params, || Ok(json!({"controls":[original]}))).unwrap()["x"],
        10
    );
}

#[test]
fn value_equals_is_literal_bounded_and_never_resolves_ambiguity() {
    let mut field =
        json!({"index":1,"role":"field","name":"标题","id":"msg","value":" A 🌱 ","enabled":true});
    let check = |f: &Value, expected: &str| {
        query(
            &json!({"controls":[f]}),
            &json!({"filters":[{"id":"msg","valueEquals":expected}]}),
        )
    };
    assert_eq!(check(&field, " A 🌱 ").unwrap()[0]["index"], 1);
    for other in ["标题", "msg", " a 🌱 ", "A 🌱", ""] {
        assert_eq!(check(&field, other).unwrap(), json!([]));
    }
    let other =
        json!({"index":2,"role":"field","id":"msg","name":"标题","value":"其他","enabled":false});
    let filters = json!({"filters":[{"name":"标题","enabled":true,"valueEquals":" A 🌱 "}]});
    assert_eq!(
        query(&json!({"controls":[field,other]}), &filters).unwrap_err(),
        AMBIGUOUS
    );
    field["value"] = Value::Null;
    assert_eq!(check(&field, "").unwrap_err(), INCOMPLETE);
    set_field_value(&mut field, "");
    assert_eq!(check(&field, "").unwrap()[0]["value"], "");
    let long = "🌱".repeat(200);
    set_field_value(&mut field, &long);
    assert_eq!(check(&field, &long).unwrap()[0]["value"], long);
    set_field_value(&mut field, &format!("{long}尾"));
    assert_eq!(field["valueTruncated"], true);
    assert_eq!(check(&field, &long).unwrap(), json!([]));
    field["value"] = json!(long);
    assert_eq!(check(&field, &long).unwrap(), json!([]));
    field["secure"] = json!(true);
    assert_eq!(check(&field, "").unwrap_err(), SECURE);
    for condition in [
        json!({"valueEquals":""}),
        json!({"name":"标题","text":"其他","valueEquals":"A"}),
        json!({"id":"msg","valueEquals":false}),
        json!({"id":"msg","valueEquals":"A\0B"}),
        json!({"role":"field","valueEquals":"🌱".repeat(201)}),
    ] {
        assert!(query(
            &json!({"controls":[field]}),
            &json!({"filters":[condition]})
        )
        .unwrap_err()
        .starts_with("INVALID_SELECTOR"));
    }
}

#[test]
fn relocation_rechecks_id_in_the_action_snapshot_without_following_a_second_move() {
    let mut original = button(1, "提交");
    original["window"] = json!("w");
    original["canRelocate"] = json!(true);
    let mut moved = original.clone();
    moved["index"] = json!(40);
    moved["bounds"]["y"] = json!(90);
    moved["path"] = json!([3, 10]);
    let mut tree = json!({"window":"w","controls":[moved],"truncated":false});
    let refresh = json!({"window":"w","filters":[{"reference":original,"enabled":true}]});
    let mut fresh = query(&tree, &refresh).unwrap()[0].clone();
    assert_eq!(fresh["index"], 40);
    fresh["recheckId"] = json!(true);
    let action = json!({"window":"w","target":{"reference":fresh}});
    let resolve = |snapshot: &Value| {
        prepare("click", &action, || Ok(snapshot.clone())).map(|v| v["y"].clone())
    };
    assert_eq!(resolve(&tree).unwrap(), 100);
    assert_eq!(
        selected_control(&tree, "w", &json!({"reference":original})).unwrap_err(),
        STALE
    );
    let mut changed = tree.clone();
    changed["controls"][0]["bounds"]["y"] = json!(91);
    assert_eq!(resolve(&changed).unwrap_err(), STALE);
    for (key, v) in [
        ("role", json!("field")),
        ("name", json!("提交副本")),
        ("id", json!("BTN-1")),
        ("identityTruncated", json!(true)),
    ] {
        changed = tree.clone();
        changed["controls"][0][key] = v;
        assert_eq!(query(&changed, &refresh).unwrap_err(), STALE, "{key}");
    }
    changed = tree.clone();
    changed["controls"][0]["secure"] = json!(true);
    assert_eq!(query(&changed, &refresh).unwrap_err(), SECURE);
    changed["window"] = json!("other");
    assert_eq!(query(&changed, &refresh).unwrap_err(), STALE);
    tree["truncated"] = json!(true);
    assert_eq!(query(&tree, &refresh).unwrap_err(), INCOMPLETE);
    assert_eq!(resolve(&tree).unwrap_err(), INCOMPLETE);
    tree["truncated"] = json!(false);
    let duplicate =
        json!({"index":102,"role":"text","name":"说明文字","id":"BTN-1","enabled":false});
    let mut locator = Locator::action(&action).unwrap();
    assert!(locator.keep(40, &moved));
    assert!(!locator.finished());
    assert!(locator.keep(102, &duplicate));
    tree["controls"].as_array_mut().unwrap().push(duplicate);
    assert_eq!(query(&tree, &refresh).unwrap_err(), AMBIGUOUS);
    assert_eq!(resolve(&tree).unwrap_err(), AMBIGUOUS);
    for (key, v) in [
        ("window", json!("other")),
        ("id", json!("")),
        ("canRelocate", json!(false)),
        ("identityTruncated", json!(true)),
    ] {
        let mut invalid = refresh.clone();
        invalid["filters"][0]["reference"][key] = v;
        assert!(
            query(&tree, &invalid)
                .unwrap_err()
                .starts_with("STALE_TARGET"),
            "{key}"
        );
    }
}

// 真实 QuickJS 预置脚本 + Rust 解析器；只替换系统 I/O，不访问真实桌面或模型。
#[test]
fn quickjs_actions_use_live_window_scoped_controls() {
    use rquickjs::{Context, Function, Runtime};
    let rt = Runtime::new().unwrap();
    let ctx = Context::full(&rt).unwrap();
    let actions = Rc::new(Cell::new(0));
    let scans = Rc::new(Cell::new(0));
    let sent = actions.clone();
    let reads = scans.clone();
    ctx.with(|ctx| {
        let clock = Cell::new(0_u64);
        let mut queries = 0_u64;
        let mut status_invokes = 0_u64;
        let mut snapshot = json!({"controls":[button(0,"保存"),button(1,"保存")]});
        let rpc = Function::new(ctx.clone(), rquickjs::function::MutFn::new(move |method: String, raw: String| -> String {
            let args: Value = serde_json::from_str(&raw).unwrap();
            let start = clock.get();
            let result = match method.as_str() {
                "clock" => Ok(json!(clock.get())),
                "sleep" => {
                    clock.set(clock.get() + args["ms"].as_u64().unwrap());
                    Ok(Value::Null)
                },
                "get_app" => {
                    let supported = args["identifier"] == "a";
                    Ok(json!({"window":args["identifier"], "supportsSetExpanded":supported, "supportsSetChecked":supported, "supportsSelectOption":supported, "supportsClickAndWait":supported, "supportsScrollIntoView":supported}))
                },
                "invoke_for_status" => {
                    assert_eq!(args["target"]["selector"]["id"], "btn-0");
                    assert_eq!(args["window"], "a");
                    assert_eq!(args["status"], "已保存");
                    status_invokes += 1;
                    Ok(json!({"ok":true,"via":"uia-invoke","verified":false,"submitted":true}))
                },
                "fixture_invokes" => Ok(json!(status_invokes)),
                "set_expanded" | "set_checked" | "select_option" => Ok(args.clone()),
                "scroll_into_view" => {
                    let mut live = snapshot.clone();
                    live["window"] = args["window"].clone();
                    assert!(args.get("x").is_none() && args.get("y").is_none());
                    selected_control(&live, "a", &args["target"]).map(|_| args.clone())
                },
                "inspect" => Ok(snapshot.clone()),
                "query" => wait::poll(&args, || false, |q| {
                    queries += 1;
                    let mut frame = snapshot.clone();
                    frame["window"] = args["window"].clone();
                    let mut locator = Locator::query(q);
                    let controls = frame["controls"].as_array_mut().unwrap();
                    controls.retain(|c| locator.keep(c["index"].as_u64().unwrap() as usize, c));
                    locator.mark_anchors(controls);
                    Ok(frame)
                }, || std::time::Duration::from_millis(clock.get() - start), |ms| clock.set(clock.get() + ms.as_millis() as u64)),
                "fixture_queries" => Ok(json!(queries)),
                "fixture_scope" => { snapshot["controls"][1]["path"] = json!([0,0]); Ok(Value::Null) },
                "fixture_move" => {snapshot["controls"][0]["bounds"]["x"] = json!(510); Ok(Value::Null)},
                "wait_for_user" => Ok(json!(true)),
                "click" | "drag" | "scroll" | "move_mouse" | "set_value" => prepare(&method, &args, || {
                    reads.set(reads.get()+1);
                    Ok(snapshot.clone())
                }).map(|resolved| {
                    sent.set(sent.get()+1);
                    json!([resolved["x"],resolved["y"],resolved["toX"],resolved["toY"]])
                }),
                _ => panic!("unexpected RPC: {method}"),
            };
            match result {
                Ok(data) => json!({"ok":true, "data":data}).to_string(),
                Err(error) => json!({"ok":false, "error":error}).to_string(),
            }
        })).unwrap();
        ctx.globals().set("__cua_rpc", rpc).unwrap();
        ctx.eval::<(),_>(include_str!("../repl_prelude.js")).unwrap();
        // 用真正的异步函数执行，避免依赖顶层 return 的求值语义。
        let promise: rquickjs::Promise = ctx.eval(r#"(async () => {
            const a = await cua.getApp('a'), b = await cua.getApp('b');
            async function rejects(p, code) {
                try { await p; } catch (e) { if (e.message.startsWith(code)) return; throw e; }
                throw Error('expected ' + code);
            }
            Date.now = () => JSON.parse(__cua_rpc('clock','{}')).data;
            await rejects(a.waitFor({name:'absent'},{timeoutMs:120, intervalMs:1000}), 'Timed out');
            if (Date.now() !== 120) throw Error('wait exceeded deadline');
            await rejects(a.waitFor({}), 'INVALID_SELECTOR');
            const both = { name: '保存' };
            if (typeof b.setChecked !== 'undefined' || typeof b.selectOption !== 'undefined' || typeof b.clickAndWait !== 'undefined' || typeof b.scrollIntoView !== 'undefined') throw Error('unsupported method advertised');
            if (typeof b.setExpanded !== 'undefined') throw Error('unsupported tree method');
            await rejects(a.setExpanded([1,2], true), 'INVALID_TARGET');
            await rejects(a.setExpanded({x:1,y:2}, false), 'INVALID_TARGET');
            await rejects(a.setExpanded({role:'treeitem'}, 'false'), 'setExpanded requires a boolean');
            const fold = await a.setExpanded({role:'treeitem', name:'资料', exact:true}, false, {mode:'background'});
            if (fold.window !== 'a' || fold.mode !== 'background' || fold.expanded !== false || fold.target.selector.role !== 'treeitem' || !fold.target.selector.exact) throw Error('setExpanded RPC mismatch');
            await rejects(a.scrollIntoView([1,2]), 'INVALID_TARGET');
            await rejects(a.scrollIntoView({x:1,y:2}), 'INVALID_TARGET');
            const reveal = await a.scrollIntoView({role:'button',id:'btn-0',exact:true},{mode:'background'});
            if (reveal.window !== 'a' || reveal.mode !== 'background' || !reveal.target.selector.exact || reveal.target.selector.id !== 'btn-0') throw Error('reveal RPC mismatch');
            await rejects(a.selectOption([1,2],'草稿'), 'INVALID_TARGET');
            for (const label of [' ',42,'草\0稿']) await rejects(a.selectOption({id:'box'},label), 'INVALID_SELECTOR');
            const choice = await a.selectOption({role:'list',id:'items',exact:true},' A🌱 ',{mode:'background'});
            if (choice.label !== ' A🌱 ' || choice.mode !== 'background' || !choice.target.selector.exact || choice.target.selector.role !== 'list') throw Error('option RPC mismatch');
            await rejects(a.clickAndWait([1,2],'已保存'), 'INVALID_TARGET');
            await rejects(a.clickAndWait({id:'btn-0'},' '), 'INVALID_SELECTOR');
            await rejects(a.clickAndWait({id:'btn-0'},'已保存',{timeoutMs:140,stableMs:140}), 'INVALID_SELECTOR');
            await rejects(a.clickAndWait({id:'btn-0'},'已保存',{timeoutMs:140,intervalMs:50}), 'OUTCOME_UNKNOWN');
            if (Date.now() !== 260 || JSON.parse(__cua_rpc('fixture_invokes','{}')).data !== 1) throw Error('postcondition replay or timeout');
            await rejects(a.setChecked([1,2],true), 'setChecked requires a control');
            await rejects(a.setChecked(both,'true'), 'setChecked requires a boolean');
            const checked = await a.setChecked({id:'box'},false,{mode:'background'});
            if (checked.checked !== false || checked.mode !== 'background' || checked.target.selector.id !== 'box') throw Error('checkbox RPC mismatch');
            await rejects(a.click(both), 'AMBIGUOUS_TARGET');
            await rejects(a.waitFor(both), 'AMBIGUOUS_TARGET');
            await rejects(a.waitForAll([]), 'INVALID_SELECTOR');
            await rejects(a.waitForAll([{id:'btn-0'},both]), 'AMBIGUOUS_TARGET');
            const reads = () => JSON.parse(__cua_rpc('fixture_queries','{}')).data;
            const before = reads();
            const pair = await a.waitForAll([{id:'btn-1', enabled:true},{id:'btn-0'}]);
            if (reads() !== before+1 || pair[0].index !== 1 || pair[1].index !== 0) throw Error('expected one ordered snapshot');
            await rejects(b.click(pair[0]), 'STALE_TARGET');
            const [foreign] = await b.query(both);
            await rejects(a.selectOption(foreign,'草稿'), 'STALE_TARGET');
            await rejects(a.setExpanded(foreign,true), 'STALE_TARGET');
            await rejects(a.setExpanded({...pair[0]},true), 'STALE_TARGET');
            await rejects(a.scrollIntoView(foreign), 'STALE_TARGET');
            await rejects(a.scrollIntoView({...pair[0]}), 'STALE_TARGET');
            if ((await a.scrollIntoView(pair[0])).target.reference.window !== 'a') throw Error('wrong reveal window');
            await rejects(a.selectOption({...pair[0]},'草稿'), 'STALE_TARGET');
            if ((await a.selectOption(pair[0],'草稿')).target.reference.window !== 'a') throw Error('wrong option window');
            await rejects(a.typeText('abc', both), 'AMBIGUOUS_TARGET');
            const [c, d] = await a.query(both);
            const {ax} = await a.getState({includeScreenshot:false});
            await rejects(b.click(c), 'STALE_TARGET');
            await rejects(a.hover({...c}), 'STALE_TARGET');
            const e = await a.waitFor({id:'btn-1',exact:true});
            const result = [await a.drag(pair[1],pair[0]), await a.click(0), await a.hover(e)];
            __cua_rpc('fixture_move','{}');
            await rejects(a.click(0), 'STALE_TARGET');
            await rejects(a.setValue(c,'abc'), 'STALE_TARGET');
            await rejects(a.scroll(ax.controls[0],1), 'STALE_TARGET');
            await rejects(a.scrollIntoView(ax.controls[0]), 'STALE_TARGET');
            await rejects(a.drag(d,c), 'STALE_TARGET');
            await rejects(a.waitFor({control:c}), 'STALE_TARGET');
            await rejects(a.waitFor({control:{...pair[1]}}), 'STALE_TARGET');
            await rejects(a.waitFor({control:pair[1],name:'保存'}), 'INVALID_SELECTOR');
            await rejects(a.query({id:'btn-0',valueEquals:''}), 'INVALID_SELECTOR');
            await rejects(a.click({id:'btn-0',valueEquals:''}), 'INVALID_TARGET');
            await rejects(a.waitFor({id:'btn-0',valueEquals:undefined}), 'INVALID_SELECTOR');
            await rejects(b.waitFor({control:pair[1]}), 'STALE_TARGET');
            await rejects(a.waitFor(pair[1]), 'STALE_TARGET');
            pair[1].id = 'btn-1'; pair[1].bounds.x = 900;
            const t = Date.now(), n = reads();
            const fresh = await a.waitFor({control:pair[1],enabled:true},{stableMs:120,intervalMs:50});
            if (fresh.id !== 'btn-0' || fresh.bounds.x !== 510 || reads() !== n+4 || Date.now() !== t+120) throw Error('bad refresh');
            result.push(await a.click(fresh), await a.click([2,3]));
            await cua.waitForUser('fixture');
            await rejects(a.waitFor({control:fresh}), 'STALE_TARGET');
            await rejects(a.click(d), 'STALE_TARGET');
            await rejects(a.click(1), 'STALE_TARGET');
            const [scopeParent] = await a.query({id:'btn-0', exact:true});
            __cua_rpc('fixture_scope','{}');
            const scoped = await a.query({name:'保存', exact:true, within:scopeParent});
            if (scoped.length !== 1 || scoped[0].id !== 'btn-1') throw Error('within parent was not forwarded or filtered');
            return JSON.stringify(result);
                })()"#).unwrap();
        let result = promise.finish::<String>().unwrap_or_else(|err| {
            let exception = ctx.catch();
            panic!("{err:?}: {exception:?}");
        });
        assert_eq!(result, "[[10,30,40,30],[10,30,null,null],[40,30,null,null],[510,30,null,null],[2,3,null,null]]");
    });
    assert_eq!(actions.get(), 5);
    assert_eq!(
        scans.get(),
        10,
        "one scan per semantic action, including both drag endpoints"
    );
}

#[test]
#[ignore = "offline selector microbenchmark; run explicitly with --ignored --nocapture"]
fn offline_selector_benchmark() {
    let repetitions = 500;
    for size in [10, 100, 220] {
        let mut rows: Vec<_> = (0..size).map(|i| button(i, "其他")).collect();
        rows[size - 1]["name"] = json!("保存");
        let snapshot = json!({"controls":rows});
        let filter = json!({"name":"保存", "role":"button"});
        let mut samples = Vec::with_capacity(repetitions);
        let mut passed = 0;
        for _ in 0..repetitions {
            let start = Instant::now();
            let hit = unique(std::hint::black_box(&snapshot), &filter);
            samples.push(start.elapsed().as_nanos());
            if matches!(hit, Ok(Some(c)) if c["index"] == size-1) {
                passed += 1;
            }
        }
        samples.sort_unstable();
        println!(
            "{}",
            json!({"scope":"selector_only", "controls":size, "runs":repetitions,"passed":passed,
            "p50_ns":samples[repetitions/2-1],"p95_ns":samples[repetitions*95/100-1],"debug":cfg!(debug_assertions)})
        );
        assert_eq!(passed, repetitions);
    }
}
