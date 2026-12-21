use super::*;
use crate::config::models::ApiProtocol;
use crate::config::settings::{merge_settings, PiSettings, ThinkingLevel};
use crate::llm::AssistantContentPart;
use std::path::PathBuf;

struct Fixture {
    root: PathBuf,
    mgr: SessionManager,
}

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("pragent-context-{}", uuid::Uuid::new_v4()));
        let mgr = SessionManager::create_with_options(
            &root,
            Some(&root),
            true,
            "p",
            "m",
            ThinkingLevel::Off,
            None,
        )
        .unwrap();
        Self { root, mgr }
    }

    async fn prepare(&self, settings: SmartContextSettings) -> SmartContext {
        let built = self.mgr.build_llm_context(&PiSettings::default());
        SmartContext::prepare(
            settings.result_store(&self.root, &self.mgr),
            settings,
            &built,
            |_| true,
        )
        .await
    }

    fn append(&mut self, message: AgentMessage) -> String {
        self.mgr
            .append_payload(SessionPayload::Message { message })
            .unwrap()
            .id
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[test]
fn policy_does_not_allow_a_project_to_change_local_cache_preferences() {
    let prefs: PiSettings =
        serde_json::from_value(json!({"smartContext":{"mode":"off", "read":false}})).unwrap();
    let project: PiSettings =
        serde_json::from_value(json!({"smartContext":{"mode":"economy", "read":true}})).unwrap();
    let merged = merge_settings(&prefs, Some(&project))
        .smart_context
        .unwrap();
    assert_eq!(merged.mode, SmartContextMode::Off);
    assert!(!merged.enabled("bash"));
    assert!(!merged.enabled("read"));
    assert!(data_read(&json!({"path":"logs/data.json"})));
    for path in [
        "src/lib.rs",
        "AGENTS.md",
        "docs/SKILL.md",
        "C:\\dir\\CLAUDE.md",
    ] {
        assert!(!data_read(&json!({"path":path})));
    }
    assert!(!data_read(&json!({"path":"archive.log", "offset":1})));
    assert!(!data_read(&json!({"path":"archive.log", "limit":50})));
}

#[tokio::test]
async fn bypasses_errors_small_results_mixed_media_commands_and_explicit_pages() {
    let f = Fixture::new();
    let ctx = f.prepare(Default::default()).await;
    let args = json!({});
    let text = "data\n".repeat(5000);
    let mut out = ToolExecutionOutput::text(&text);
    for name in [
        "read",
        "write",
        "edit",
        "context_search",
        "mcp_search",
        "bash",
    ] {
        assert!(ctx.capture(name, &args, &out).await.is_none());
    }
    assert!(ctx
        .capture("web_fetch", &json!({"offset":42}), &out)
        .await
        .is_none());
    assert!(ctx
        .capture("grep", &args, &ToolExecutionOutput::text("a".repeat(16384)))
        .await
        .is_none());
    out.is_error = true;
    out.details = Some(json!({"exitCode":1}));
    for name in ["bash", "grep", "mcp__test__get"] {
        assert!(ctx.capture(name, &args, &out).await.is_none());
    }
    out.is_error = false;
    out.content.push(ToolResultContentPart::Image {
        mime_type: "image/png".into(),
        data: "AA==".into(),
    });
    assert!(ctx.capture("mcp__test__get", &args, &out).await.is_none());
    assert!(!f.root.join("context").exists());
}

#[tokio::test]
async fn snapshot_edit_requires_complete_lines_in_the_projected_request() {
    use crate::tools::{
        edit::{snapshot, EditTool},
        read::ReadTool,
        AgentTool, ToolContext,
    };
    use tokio_util::sync::CancellationToken;

    let mut f = Fixture::new();
    let policy = SmartContextSettings {
        read: Some(true),
        mode: SmartContextMode::Economy,
        ..Default::default()
    };
    let store = snapshot::Store::default();
    let mut ctx = ToolContext {
        cwd: f.root.clone(),
        edit_snapshots: Some(store.for_call("page")),
        ..Default::default()
    };
    let path = f.root.join("data.json");
    let before = "one two three four\n".repeat(1000);
    std::fs::write(&path, &before).unwrap();
    let args = json!({"path":"data.json"});
    let mut out = ReadTool
        .execute(args.clone(), &ctx, CancellationToken::new())
        .await
        .unwrap();
    let ToolResultContentPart::Text { text } = &out.content[0] else {
        panic!()
    };
    let revision = text
        .lines()
        .next()
        .unwrap()
        .strip_prefix("[revision=")
        .unwrap()
        .strip_suffix(']')
        .unwrap()
        .to_string();
    let edit = |n| json!({"path":"data.json", "revision":revision, "edits":[{"op":"replace","start":n,"end":n,"content":"changed"}]});
    assert!(
        EditTool
            .execute(edit(1), &ctx, CancellationToken::new())
            .await
            .unwrap()
            .is_error
    );
    f.prepare(policy)
        .await
        .capture("read", &args, &out)
        .await
        .unwrap()
        .attach(&mut out);
    f.append(AgentMessage::Assistant {
        content: vec![AssistantContentPart::ToolCall {
            id: "page".into(),
            name: "read".into(),
            arguments: args,
        }],
        api: ApiProtocol::OpenaiCompletions,
        provider: "p".into(),
        model: "m".into(),
        usage: None,
        stop_reason: None,
        error_message: None,
        timestamp: 1,
    });
    f.append(AgentMessage::ToolResult {
        tool_call_id: "page".into(),
        tool_name: "read".into(),
        content: out.content,
        details: out.details,
        is_error: false,
        timestamp: 2,
    });
    let mut built = f.mgr.build_llm_context(&PiSettings::default());
    f.prepare(policy).await.project(&mut built);
    store.observe(&built.llm_messages);
    let refused = EditTool
        .execute(edit(500), &ctx, CancellationToken::new())
        .await
        .unwrap();
    assert!(
        refused.is_error
            && matches!(&refused.content[0],ToolResultContentPart::Text{text} if text.contains("not visible"))
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), before);

    ctx.edit_snapshots = Some(store.for_call("more"));
    let more = ReadTool
        .execute(
            json!({"path":"data.json","offset":500,"limit":1}),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    built.llm_messages.push(AgentMessage::ToolResult {
        tool_call_id: "more".into(),
        tool_name: "read".into(),
        content: more.content,
        details: more.details,
        is_error: false,
        timestamp: 3,
    });
    store.observe(&built.llm_messages);
    let mut batch = edit(500);
    batch["edits"]
        .as_array_mut()
        .unwrap()
        .push(edit(1)["edits"][0].clone());
    let result = EditTool
        .execute(batch, &ctx, CancellationToken::new())
        .await
        .unwrap();
    assert!(!result.is_error, "{:?}", result.content);
    let after = std::fs::read_to_string(&path).unwrap();
    assert_eq!(after.lines().filter(|s| *s == "changed").count(), 2);
    std::fs::write(&path, &before).unwrap();
    store.observe(&built.llm_messages);
    assert!(
        EditTool
            .execute(edit(1), &ctx, CancellationToken::new())
            .await
            .unwrap()
            .is_error
    );
}

#[tokio::test]
async fn snapshot_survives_reload_and_compaction_but_not_branch_switch_or_cache_clear() {
    let mut f = Fixture::new();
    let policy = SmartContextSettings::default();
    let ctx = f.prepare(policy).await;
    let start = f.append(AgentMessage::Assistant {
        content: vec![AssistantContentPart::ToolCall {
            id: "t1".into(),
            name: "grep".into(),
            arguments: json!({}),
        }],
        api: ApiProtocol::OpenaiCompletions,
        provider: "p".into(),
        model: "m".into(),
        usage: None,
        stop_reason: None,
        error_message: None,
        timestamp: 1,
    });
    let raw = format!(
        "{}\nunique_result\n{}",
        "head\n".repeat(3000),
        "tail\n".repeat(3000)
    );
    let mut out = ToolExecutionOutput::text(&raw);
    let snap = ctx.capture("grep", &json!({}), &out).await.unwrap();
    let id = snap.id.clone();
    snap.attach(&mut out);
    f.append(AgentMessage::ToolResult {
        tool_call_id: "t1".into(),
        tool_name: "grep".into(),
        content: out.content,
        details: out.details,
        is_error: false,
        timestamp: 2,
    });
    let user = f.append(AgentMessage::User {
        content: vec![UserContentPart::Text {
            text: "continue".to_owned(),
        }],
        timestamp: 3,
    });
    f.mgr = SessionManager::open(&f.mgr.file_path).unwrap();
    let ctx = f.prepare(policy).await;
    let mut built = f.mgr.build_llm_context(&PiSettings::default());
    let original_tokens = built.estimated_tokens;
    let mut full = f.mgr.build_llm_context(&PiSettings::default());
    let full_ctx = f
        .prepare(SmartContextSettings {
            mode: SmartContextMode::Full,
            ..policy
        })
        .await;
    full_ctx.project(&mut full);
    assert!(full_ctx.has_results());
    assert_eq!(full.estimated_tokens, original_tokens);
    for restricted in [
        SmartContextSettings {
            mode: SmartContextMode::Off,
            ..policy
        },
        SmartContextSettings {
            grep: Some(false),
            ..policy
        },
    ] {
        assert!(!f.prepare(restricted).await.has_results());
    }
    let denied = SmartContext::prepare(ctx.store.clone(), policy, &full, |_| false).await;
    assert!(!denied.has_results());
    full.result_history.entries[0].0 = "bash".into();
    let relabelled = SmartContext::prepare(ctx.store.clone(), policy, &full, |_| true).await;
    assert!(!relabelled.has_results());
    ctx.project(&mut built);
    assert!(built.estimated_tokens < original_tokens);
    let AgentMessage::ToolResult { content, .. } = &built.llm_messages[1] else {
        panic!()
    };
    assert!(
        matches!(&content[0], ToolResultContentPart::Text{text} if text.contains(&id) && !text.contains("unique_result"))
    );
    f.mgr
        .append_payload(SessionPayload::Compaction {
            summary: "done".into(),
            first_kept_entry_id: user,
            tokens_before: original_tokens,
            details: None,
        })
        .unwrap();
    let mut compacted = f.mgr.build_llm_context(&PiSettings::default());
    ctx.project(&mut compacted);
    let AgentMessage::User { content, .. } = &compacted.llm_messages[0] else {
        panic!()
    };
    assert!(content
        .iter()
        .any(|part| matches!(part,UserContentPart::Text{text} if text.contains(&id))));
    let input = json!({"query":"unique_result", "result_id":id});
    let found = f.prepare(policy).await.search(&input).await;
    assert!(
        !found.is_error
            && matches!(&found.content[0],ToolResultContentPart::Text{text} if text.contains("unique_result"))
    );
    let leaf = f.mgr.active_leaf_id.replace(start);
    let branch = f.prepare(policy).await;
    assert!(!branch.has_results() && branch.search(&input).await.is_error);
    f.mgr.active_leaf_id = leaf;
    assert_eq!(Store::clear(&f.root).unwrap(), 1);
    assert!(ctx.search(&input).await.is_error);
    assert!(!f.prepare(policy).await.has_results());
    f.mgr.active_leaf_id = f.mgr.entries.iter().find_map(|e| {
        matches!(
            e.payload,
            SessionPayload::Message {
                message: AgentMessage::User { .. }
            }
        )
        .then(|| e.id.clone())
    });
    let mut restored = f.mgr.build_llm_context(&PiSettings::default());
    f.prepare(policy).await.project(&mut restored);
    assert_eq!(restored.estimated_tokens, original_tokens);
}

#[tokio::test]
async fn bash_spill_uses_the_original_middle_and_rejects_outside_log_paths() {
    let f = Fixture::new();
    let ctx = f.prepare(Default::default()).await;
    let logs = crate::tools::bash::bash_logs_dir();
    std::fs::create_dir_all(&logs).unwrap();
    let file = logs.join(format!("pi-bash-{}.log", uuid::Uuid::new_v4()));
    let raw = format!(
        "{}error: middle-only\n{}",
        "passed\n".repeat(6000),
        "passed\n".repeat(6000)
    );
    std::fs::write(&file, &raw).unwrap();
    let mut out = ToolExecutionOutput::text_with_details(
        "partial\n".repeat(5000),
        json!({"exitCode":0,"truncated":true,"fullOutputPath":file}),
    );
    let snap = ctx.capture("bash", &json!({}), &out).await;
    std::fs::remove_file(&file).unwrap();
    let snap = snap.unwrap();
    assert_eq!(snap.indexed_bytes, raw.len());
    assert!(snap.preview.unwrap().contains("middle-only"));
    let other = f.root.join("other.log");
    std::fs::write(&other, raw).unwrap();
    out.details.as_mut().unwrap()["fullOutputPath"] = json!(other);
    assert!(ctx.capture("bash", &json!({}), &out).await.is_none());
}

#[tokio::test]
async fn economy_only_indexes_eligible_documents_and_first_web_page() {
    let f = Fixture::new();
    let opts = SmartContextSettings {
        read: Some(true),
        mode: SmartContextMode::Economy,
        ..Default::default()
    };
    let ctx = f.prepare(opts).await;
    let out = ToolExecutionOutput::text_with_details(
        "测试数据".repeat(900),
        json!({
            "nextOffset":24,"webFetch":{"nextOffset":1200}
        }),
    );
    let args = json!({"path":"output.json"});
    let normal = f
        .prepare(SmartContextSettings {
            mode: SmartContextMode::Auto,
            ..opts
        })
        .await;
    assert!(normal.capture("read", &args, &out).await.is_none());
    assert!(ctx
        .capture("read", &json!({"path":"output.json","offset":1}), &out)
        .await
        .is_none());
    for (name, next) in [("read", "offset=24"), ("web_fetch", "offset=1200")] {
        let snapshot = ctx.capture(name, &args, &out).await.unwrap();
        let preview = snapshot.preview.unwrap();
        assert!(preview.len() <= 2048 && preview.contains(next));
    }
    assert!(ctx
        .capture(
            "grep",
            &args,
            &ToolExecutionOutput::text("x".repeat(MAX_SOURCE + 1))
        )
        .await
        .is_none());
    assert!(ctx
        .capture(
            "grep",
            &args,
            &ToolExecutionOutput::text("x\0".repeat(6000))
        )
        .await
        .is_none());
}

#[tokio::test]
async fn cache_write_errors_preserve_the_original_output() {
    let f = Fixture::new();
    std::fs::write(f.root.join("context"), "unavailable").unwrap();
    let ctx = f.prepare(Default::default()).await;
    let out = ToolExecutionOutput::text("large\n".repeat(5000));
    assert!(ctx.capture("grep", &json!({}), &out).await.is_none());
    assert!(!out.is_error && out.details.is_none());
}
