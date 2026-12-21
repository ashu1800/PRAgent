use super::*;
use serde_json::json;

struct Temp(Store);
impl Temp {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("result-store-{}", uuid::Uuid::new_v4()));
        Self(Store::new(
            &root,
            "s1",
            "work",
            Path::new("session.jsonl"),
            16,
            7,
        ))
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0.root);
    }
}

#[test]
fn never_reads_other_workspaces_sessions_transcripts_or_unlisted_results() {
    let temp = Temp::new();
    let store = &temp.0;
    let ids: Vec<String> = vec!["a".into(), "b".into()];
    assert!(store.available(&ids).unwrap().is_empty());
    assert!(!store.root.exists());
    store.put("a", "grep", "共同文字 a-only").unwrap();
    store.put("b", "bash", "共同文字 b-only").unwrap();
    assert!(store.put("a", "bash", "replacement").is_err());
    for (s, w, p) in [
        ("s2", "work", "session.jsonl"),
        ("s1", "other", "session.jsonl"),
        ("s1", "work", "other.jsonl"),
    ] {
        let other = Store::new(&store.root, s, w, Path::new(p), 16, 7);
        assert!(other.available(&ids).unwrap().is_empty());
        assert!(other.search(&ids, &json!({"query":"共同文字"})).is_err());
        assert!(other.search(&ids, &json!({"result_id":"a"})).is_err());
    }
    let hits = store
        .search(&ids[..1], &json!({"query":"共同文字"}))
        .unwrap();
    assert!(hits.contains("a-only") && !hits.contains("b-only"));
    assert!(store.search(&ids[..1], &json!({"result_id":"b"})).is_err());
    assert!(store.search(&[], &json!({"query":"共同文字"})).is_err());
    Store::remove_session(&store.root, "s2").unwrap();
    assert_eq!(store.available(&ids).unwrap().len(), 2);
    Store::remove_session(&store.root, "s1").unwrap();
    assert!(store.available(&ids).unwrap().is_empty());
}

#[test]
fn unicode_long_line_context_and_continuation_are_lossless() {
    let temp = Temp::new();
    let store = &temp.0;
    let ids: Vec<String> = vec!["a".into()];
    let line = format!("{}任务重试超时位置 Test_ID_473{0}", "长".repeat(7200));
    store
        .put("a", "bash", &format!("one\n{line}\nthree\nfour\n"))
        .unwrap();
    for term in ["超时", "任务重试超时", "test_id_473", "Test_ID_473 任务"] {
        let found = store
            .search(&ids, &json!({"query":term,"context":1}))
            .unwrap();
        assert!(
            found.contains("超时位置")
                && found.contains("one")
                && found.contains("three")
                && !found.contains("four")
        );
        assert!(found.len() <= 16384);
    }
    let mut restored = String::new();
    while restored.len() < line.len() {
        let page = store
            .search(
                &ids,
                &json!({"result_id":"a","offset":2,"column":restored.chars().count()+1,"limit":1}),
            )
            .unwrap();
        assert!(page.len() <= 16384 && page.contains("More:"));
        let part = page.lines().nth(1).unwrap().strip_prefix("2| ").unwrap();
        assert!(!part.is_empty());
        restored.push_str(part);
    }
    assert_eq!(restored, line);
    assert!(store
        .search(&ids, &json!({"result_id":"a","offset":4}))
        .unwrap()
        .contains("[End of result]"));
}

#[test]
fn distinguishes_bad_input_no_hits_and_paged_results() {
    let temp = Temp::new();
    let store = &temp.0;
    store
        .put(
            "t",
            "bash",
            "quoted \"WHERE\" *[a]\ncontinued\nquoted next\n",
        )
        .unwrap();
    let ids: Vec<String> = vec!["t".into()];
    for bad in [
        json!({}),
        json!({"query":"  "}),
        json!({"query":false}),
        json!({"query":"missing","offset":0}),
        json!({"query":"ok","limit":101}),
        json!({"result_id":"t","offset":4}),
        json!({"query":"quoted","offset":3}),
        json!({"result_id":"t","column":999}),
        json!({"path":"unused"}),
    ] {
        assert!(
            store.search(&ids, &bad).is_err(),
            "unexpected success for {bad}"
        );
    }
    for query in ["QUOTED next", "next quoted", "quoted  next"] {
        assert!(store
            .search(&ids, &json!({"query":query}))
            .unwrap()
            .contains("quoted next"));
        assert!(store
            .search(&ids, &json!({"query":query,"literal":true}))
            .unwrap()
            .contains("No matching"));
    }
    assert!(store
        .search(&ids, &json!({"query":"quoted next","literal":true}))
        .unwrap()
        .contains("quoted next"));
    let first = store
        .search(&ids, &json!({"query":"quoted", "limit":1, "context":0}))
        .unwrap();
    assert!(first.contains("offset=2") && !first.contains("next"));
    let next = store
        .search(&ids, &json!({"query":"quoted", "offset":2, "context":0}))
        .unwrap();
    assert!(next.contains("quoted next") && !next.contains("WHERE"));
    assert!(store
        .search(&ids, &json!({"query":"\"WHERE\" *[a]"}))
        .unwrap()
        .contains("quoted"));
    assert!(store
        .search(&ids, &json!({"query":"missing"}))
        .unwrap()
        .contains("No matching"));
}

#[test]
fn oldest_items_expire_and_space_is_reusable() {
    let mut temp = Temp::new();
    let store = &mut temp.0;
    store.max_bytes = 10;
    let ids: Vec<String> = vec!["a".into(), "b".into(), "c".into()];
    for id in &ids {
        store.put(id, "grep", "12345").unwrap();
    }
    assert_eq!(
        store.available(&ids).unwrap(),
        HashMap::from([("b".into(), "grep".into()), ("c".into(), "grep".into())])
    );
    let db = connection(&store.root, false).unwrap().unwrap();
    db.execute("UPDATE results SET created=0 WHERE id='b'", [])
        .unwrap();
    assert_eq!(
        store.available(&ids).unwrap(),
        HashMap::from([("c".into(), "grep".into())])
    );
    assert_eq!(Store::clear(&store.root).unwrap(), 1);
    store.put("a", "grep", "fresh").unwrap();
    let hits = store.search(&ids, &json!({"query":"12345"})).unwrap();
    assert!(hits.contains("No matching"));
}
