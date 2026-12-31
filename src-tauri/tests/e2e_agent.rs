use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use pragent_lib::agent::runner::{
    start_agent_run_with_sink, AgentRunOptions, AgentStreamEvent, EventSink,
};
use pragent_lib::agent::state::{
    ActiveRunHandle, AppRuntimeState, PlanReviewDecision, QueuedInput, ToolApprovalDecision,
};
use pragent_lib::agent::user_question::{self, UserQuestionReply};
use pragent_lib::cli::{parse_cli_args, run_rpc_io};
use pragent_lib::config::auth::{AuthCredential, AuthStore};
use pragent_lib::config::models::{
    load_models_config, save_models_config, ApiProtocol, ModelDefinition, ModelsConfig,
    ProviderConfig,
};
use pragent_lib::config::paths::PiPaths;
use pragent_lib::config::settings::{
    save_settings, CompactionSettings, PiSettings, RetrySettings, ThinkingLevel,
};
use pragent_lib::config::write_file_atomic;
use pragent_lib::error::AppError;
use pragent_lib::llm::{
    AgentMessage, AssistantContentPart, StopReason, ToolResultContentPart, UserContentPart,
};
use pragent_lib::mcp::{McpManager, McpToolExposure};
use pragent_lib::session::goal::{human_goal_action, GoalPhase};
use pragent_lib::session::manager::SessionManager;
use pragent_lib::session::schema::SessionPayload;
use pragent_lib::tools::bash::BashTool;
use pragent_lib::tools::edit::EditTool;
use pragent_lib::tools::find::FindTool;
use pragent_lib::tools::grep::GrepTool;
use pragent_lib::tools::ls::LsTool;
use pragent_lib::tools::read::ReadTool;
use pragent_lib::tools::write::WriteTool;
use pragent_lib::tools::{AgentTool, ToolContext};
use pragent_lib::workspace::{ensure_within_workspace, list_workspace_tree, read_file_preview};

/// Receives the next agent event, failing fast instead of hanging CI when a run stalls.
async fn recv_ev<T>(rx: &mut mpsc::UnboundedReceiver<T>) -> Option<T> {
    tokio::time::timeout(std::time::Duration::from_secs(120), rx.recv())
        .await
        .expect("timed out after 120s waiting for agent event (run stalled?)")
}

enum MockHttpReply {
    Sse {
        chunks: Vec<String>,
        delay_per_chunk_ms: u64,
    },
    Error {
        status: u16,
        body: String,
    },
}

async fn start_discovery_mcp() -> (String, Arc<tokio::sync::Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let calls = Arc::new(tokio::sync::Mutex::new(Vec::new()));
    let recorded_calls = Arc::clone(&calls);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let request = read_http_request_json(&mut socket).await.unwrap();
            if request["method"] == "tools/call"
                && request["params"]["arguments"]["keyword"] == "expired-session"
            {
                recorded_calls.lock().await.push("expired-session".into());
                socket
                    .write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .await
                    .unwrap();
                continue;
            }
            let response = if let Some(id) = request.get("id") {
                let result = match request["method"].as_str().unwrap() {
                    "initialize" => {
                        recorded_calls.lock().await.push("initialize".into());
                        json!({"protocolVersion": "2025-03-26", "capabilities": {"tools": {}, "resources": {}}})
                    }
                    "tools/list" => json!({"tools": [
                        {"name": "z_direct", "inputSchema": {"type": "object"}},
                        {"name": "search_notes", "description": "Find notes by keyword", "annotations": {"readOnlyHint": true}, "inputSchema": {
                            "type": "object", "properties": {"keyword": {"type": "string", "description": "deferred-schema-marker"}}, "required": ["keyword"]
                        }},
                        {"name": "hidden_notes", "description": "Find hidden notes by keyword", "inputSchema": {"type": "object"}},
                        {"name": "a_direct", "inputSchema": {"type": "object"}}
                    ]}),
                    "tools/call" => {
                        let name = request["params"]["name"].as_str().unwrap();
                        recorded_calls.lock().await.push(name.to_string());
                        let text = if request["params"]["arguments"]["keyword"] == "large-output" {
                            format!(
                                "{}mcp_saved_marker\n{}",
                                "record\n".repeat(9000),
                                "end\n".repeat(500)
                            )
                        } else {
                            "mock notes".to_owned()
                        };
                        json!({"content": [{"type": "text", "text": text}]})
                    }
                    "resources/list" => {
                        recorded_calls.lock().await.push("resources/list".into());
                        json!({"resources": [{"name": "Guide", "uri": "notes://guide"}]})
                    }
                    "resources/read" => {
                        let uri = request["params"]["uri"].as_str().unwrap();
                        recorded_calls
                            .lock()
                            .await
                            .push(format!("resources/read {uri}"));
                        json!({"contents": [
                            {"uri": uri, "text": "mock resource reference"},
                            {"uri": "notes://binary", "blob": "binary-marker-not-visible"}
                        ]})
                    }
                    _ => json!({}),
                };
                let body = json!({"jsonrpc": "2.0", "id": id, "result": result}).to_string();
                format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: mock-session\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
            } else {
                "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .to_string()
            };
            socket.write_all(response.as_bytes()).await.unwrap();
        }
    });
    (url, calls)
}

struct MockServer {
    base_url: String,
    requests: Arc<tokio::sync::Mutex<Vec<Value>>>,
    authorizations: Arc<tokio::sync::Mutex<Vec<Option<String>>>>,
}

impl MockServer {
    async fn start(replies: Vec<MockHttpReply>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let queue = Arc::new(tokio::sync::Mutex::new(VecDeque::from(replies)));
        let requests = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let authorizations = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let req_clone = Arc::clone(&requests);
        let auth_clone = Arc::clone(&authorizations);

        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let queue_arc = Arc::clone(&queue);
                let req_arc = Arc::clone(&req_clone);
                let auth_arc = Arc::clone(&auth_clone);
                tokio::spawn(async move {
                    if let Some((body, authorization)) = read_http_request(&mut socket).await {
                        req_arc.lock().await.push(body);
                        auth_arc.lock().await.push(authorization);
                    }
                    let next_reply = queue_arc.lock().await.pop_front();
                    match next_reply {
                        Some(MockHttpReply::Error { status, body }) => {
                            let hdr = format!(
                                "HTTP/1.1 {status} Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = socket.write_all(hdr.as_bytes()).await;
                            let _ = socket.flush().await;
                        }
                        Some(MockHttpReply::Sse {
                            chunks,
                            delay_per_chunk_ms,
                        }) => {
                            let hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
                            let _ = socket.write_all(hdr.as_bytes()).await;
                            let _ = socket.flush().await;
                            for c in chunks {
                                if delay_per_chunk_ms > 0 {
                                    tokio::time::sleep(std::time::Duration::from_millis(
                                        delay_per_chunk_ms,
                                    ))
                                    .await;
                                }
                                if socket.write_all(c.as_bytes()).await.is_err() {
                                    break;
                                }
                                let _ = socket.flush().await;
                            }
                        }
                        None => {
                            let hdr = "HTTP/1.1 500 Internal Error\r\nContent-Length: 16\r\nConnection: close\r\n\r\nNo mock replies!";
                            let _ = socket.write_all(hdr.as_bytes()).await;
                        }
                    }
                });
            }
        });

        Self {
            base_url: format!("http://127.0.0.1:{port}/v1"),
            requests,
            authorizations,
        }
    }
}

async fn read_http_request_json(socket: &mut tokio::net::TcpStream) -> Option<Value> {
    read_http_request(socket).await.map(|(body, _)| body)
}

async fn read_http_request(socket: &mut tokio::net::TcpStream) -> Option<(Value, Option<String>)> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let mut header_end = None;
    let mut content_length = 0usize;
    let mut authorization = None;

    loop {
        let Ok(n) = socket.read(&mut tmp).await else {
            return None;
        };
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if header_end.is_none() {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                header_end = Some(pos + 4);
                let headers_str = String::from_utf8_lossy(&buf[..pos]);
                for line in headers_str.lines() {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_length = v.trim().parse().unwrap_or(0);
                        }
                        if k.trim().eq_ignore_ascii_case("authorization") {
                            authorization = Some(v.trim().to_string());
                        }
                    }
                }
            }
        }
        if let Some(he) = header_end {
            if buf.len() >= he + content_length {
                let body_slice = &buf[he..he + content_length];
                return Some((serde_json::from_slice(body_slice).ok()?, authorization));
            }
        }
    }
    None
}

fn new_temp_env(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
    let base = std::env::temp_dir().join(format!(
        "pragent_e2e_{tag}_{}",
        &uuid::Uuid::new_v4().to_string()[..8]
    ));
    let agent_dir = base.join("agent");
    let workspace = base.join("ws");
    std::fs::create_dir_all(&agent_dir).unwrap();
    std::fs::create_dir_all(&workspace).unwrap();
    (base, agent_dir, workspace)
}

fn write_mock_provider_config(
    agent_dir: &Path,
    provider_id: &str,
    base_url: &str,
    api: ApiProtocol,
    model_id: &str,
    context_window: u32,
) {
    let paths = PiPaths::resolve_with_dir(Some(agent_dir));
    let mut models_cfg = ModelsConfig::default();
    models_cfg.providers.insert(
        provider_id.to_string(),
        ProviderConfig {
            name: Some(provider_id.to_string()),
            base_url: base_url.to_string(),
            api: Some(api),
            models: vec![ModelDefinition {
                id: model_id.to_string(),
                name: Some(model_id.to_string()),
                api: Some(api),
                api_key_id: None,
                reasoning: true,
                reasoning_levels: vec![],
                input: Some(vec!["text".to_string()]),
                context_window: Some(context_window),
                max_tokens: Some(4096),
                compaction_keep_recent_tokens: None,
                cost: None,
                headers: None,
                compat: None,
                extra: Default::default(),
            }],
            ..Default::default()
        },
    );
    save_models_config(&paths.models_path(), &models_cfg).unwrap();

    let mut auth = AuthStore::default();
    auth.entries.insert(
        provider_id.to_string(),
        AuthCredential::ApiKey {
            key: "test-secret-key".to_string(),
        },
    );
    auth.save(&paths.auth_path()).unwrap();
}

fn openai_chat_tool_sse(calls: Vec<(&str, &str, Value)>) -> MockHttpReply {
    let mut chunks = Vec::new();
    for (idx, (id, name, args)) in calls.into_iter().enumerate() {
        let delta_start = json!({
            "choices": [{
                "index": 0,
                "delta": {
                    "tool_calls": [{
                        "index": idx,
                        "id": id,
                        "type": "function",
                        "function": { "name": name, "arguments": "" }
                    }]
                }
            }]
        });
        let delta_args = json!({
            "choices": [{
                "index": 0,
                "delta": {
                    "tool_calls": [{
                        "index": idx,
                        "function": { "arguments": args.to_string() }
                    }]
                }
            }]
        });
        chunks.push(format!("data: {delta_start}\n\n"));
        chunks.push(format!("data: {delta_args}\n\n"));
    }
    let finish = json!({
        "choices": [{ "index": 0, "delta": {}, "finish_reason": "tool_calls" }],
        "usage": { "prompt_tokens": 120, "completion_tokens": 30, "total_tokens": 150 }
    });
    chunks.push(format!("data: {finish}\n\n"));
    chunks.push("data: [DONE]\n\n".to_string());
    MockHttpReply::Sse {
        chunks,
        delay_per_chunk_ms: 0,
    }
}

fn openai_chat_text_sse(text: &str) -> MockHttpReply {
    let d = json!({ "choices": [{ "index": 0, "delta": { "content": text } }] });
    let end = json!({
        "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
        "usage": { "prompt_tokens": 200, "completion_tokens": 15, "total_tokens": 215 }
    });
    MockHttpReply::Sse {
        chunks: vec![
            format!("data: {d}\n\n"),
            format!("data: {end}\n\n"),
            "data: [DONE]\n\n".to_string(),
        ],
        delay_per_chunk_ms: 0,
    }
}

#[tokio::test]
async fn e2e_mcp_on_demand_exposure_is_request_scoped_and_preserves_approval() {
    let (base, agent_dir, workspace) = new_temp_env("mcp_on_demand");
    let (url, remote_calls) = start_discovery_mcp().await;
    let config_path = agent_dir.join("mcp.json");
    std::fs::write(
        &config_path,
        json!({"mcpServers": {"notes": {
            "url": url,
            "toolExposure": {"search_notes": "deferred", "hidden_notes": "hidden"}
        }}})
        .to_string(),
    )
    .unwrap();
    let mcp = Arc::new(McpManager::new(config_path.clone()));
    let llm = MockServer::start(vec![
        openai_chat_tool_sse(vec![
            ("search", "mcp_search", json!({"query": "find notes"})),
            (
                "same_batch",
                "mcp__notes__search_notes",
                json!({"keyword": "test"}),
            ),
            ("hidden", "mcp__notes__hidden_notes", json!({})),
        ]),
        openai_chat_tool_sse(vec![
            (
                "approved_notes",
                "mcp__notes__search_notes",
                json!({"keyword": "test"}),
            ),
            (
                "stale_notes",
                "mcp__notes__search_notes",
                json!({"keyword": "old"}),
            ),
        ]),
        openai_chat_text_sse("Finished."),
        openai_chat_tool_sse(vec![(
            "after_run",
            "mcp__notes__search_notes",
            json!({"keyword": "test"}),
        )]),
        openai_chat_text_sse("No retained activation."),
        openai_chat_tool_sse(vec![
            ("readonly_search", "mcp_search", json!({"query": "notes"})),
            ("readonly_direct", "mcp__notes__a_direct", json!({})),
        ]),
        openai_chat_text_sse("Read only."),
        openai_chat_tool_sse(vec![
            ("disabled_search", "mcp_search", json!({"query": "notes"})),
            ("disabled_direct", "mcp__notes__a_direct", json!({})),
        ]),
        openai_chat_text_sse("Tools disabled."),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &llm.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );

    let manager =
        SessionManager::create_in_memory(&workspace, "oai", "m", ThinkingLevel::Off, None).unwrap();
    let session_id = manager.header.id.clone();
    let session = Arc::new(tokio::sync::Mutex::new(manager));
    let state = Arc::new(AppRuntimeState::new());
    let mut results = std::collections::HashMap::new();
    let mut approvals = Vec::new();
    for (run_number, mode, tools_override) in [
        (1, "confirm", None),
        (2, "confirm", None),
        (3, "readonly", None),
        (4, "full", Some(Vec::new())),
    ] {
        let handle = ActiveRunHandle::new(format!("mcp-run-{run_number}"));
        let (sender, mut receiver) = mpsc::unbounded_channel();
        let task = tokio::spawn(start_agent_run_with_sink(
            Arc::clone(&state),
            Arc::clone(&session),
            session_id.clone(),
            handle.run_id.clone(),
            AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "Find notes.".into(),
                }],
                timestamp: Utc::now().timestamp_millis(),
            },
            handle.clone(),
            AgentRunOptions {
                agent_dir_override: Some(agent_dir.clone()),
                mcp_manager: Some(Arc::clone(&mcp)),
                permission_mode_override: Some(mode.to_string()),
                tools_override,
                ..Default::default()
            },
            EventSink::Channel(sender),
        ));
        while let Some(event) = recv_ev(&mut receiver).await {
            match event {
                AgentStreamEvent::ToolApprovalRequested { tool_call_id, .. } => {
                    if tool_call_id == "stale_notes" {
                        mcp.set_tool_exposure(
                            "notes",
                            "search_notes",
                            Some(McpToolExposure::Hidden),
                        )
                        .await
                        .unwrap();
                    }
                    assert!(matches!(
                        tool_call_id.as_str(),
                        "approved_notes" | "stale_notes"
                    ));
                    approvals.push(tool_call_id);
                    let pending = handle.pending_tool_approval.lock().unwrap().take().unwrap();
                    pending
                        .responder
                        .send(ToolApprovalDecision {
                            approved: true,
                            allow_for_session: false,
                            feedback: None,
                        })
                        .unwrap();
                }
                AgentStreamEvent::ToolExecEnd {
                    tool_call_id,
                    result,
                    is_error,
                    ..
                } => {
                    results.insert(tool_call_id, (is_error, format!("{:?}", result.content)));
                }
                AgentStreamEvent::RunFinished { status, .. } => {
                    assert_eq!(status, "completed");
                    break;
                }
                _ => {}
            }
        }
        task.await.unwrap();
        if run_number == 1 {
            mcp.set_tool_exposure("notes", "search_notes", Some(McpToolExposure::Deferred))
                .await
                .unwrap();
        }
    }
    assert_eq!(approvals, ["approved_notes", "stale_notes"]);
    assert_eq!(*remote_calls.lock().await, ["initialize", "search_notes"]);
    assert!(!results["search"].0 && results["search"].1.contains("mcp__notes__search_notes"));
    assert!(!results["search"].1.contains("hidden_notes"));
    assert!(!results["approved_notes"].0);
    for id in [
        "same_batch",
        "hidden",
        "stale_notes",
        "after_run",
        "readonly_search",
        "readonly_direct",
        "disabled_search",
        "disabled_direct",
    ] {
        assert!(
            results[id].0,
            "unexpected result for {id}: {:?}",
            results[id]
        );
    }

    let requests = llm.requests.lock().await;
    assert_eq!(requests.len(), 9);
    for (index, request) in requests.iter().enumerate() {
        let names: Vec<_> = request["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|tool| tool["function"]["name"].as_str())
            .filter(|name| name.starts_with("mcp_"))
            .collect();
        let direct = ["mcp__notes__a_direct", "mcp__notes__z_direct"];
        match index {
            0 | 3 | 4 => assert_eq!(names, ["mcp_search", direct[0], direct[1]]),
            1 => assert_eq!(
                names,
                [
                    "mcp_search",
                    direct[0],
                    direct[1],
                    "mcp__notes__search_notes"
                ]
            ),
            2 => assert_eq!(names, direct),
            _ => assert!(names.is_empty(), "unexpected schema in {index}: {names:?}"),
        }
        assert_eq!(
            request["tools"]
                .to_string()
                .contains("deferred-schema-marker"),
            index == 1
        );
    }
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_mcp_app_metadata_stays_out_of_model_requests_and_saved_session() {
    let python = if cfg!(windows) { "python" } else { "python3" };
    assert!(tokio::process::Command::new(python)
        .arg("--version")
        .output()
        .await
        .unwrap()
        .status
        .success());
    let (base, agent_dir, workspace) = new_temp_env("mcp_app_privacy");
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mock_mcp.py");
    let config_path = agent_dir.join("mcp.json");
    std::fs::write(
        &config_path,
        json!({"mcpServers": {"notes": {
            "command": python, "args": [script, "--apps"], "allowAppPreviews": true,
            "toolExposure": {"echo": "direct"}
        }}})
        .to_string(),
    )
    .unwrap();
    let mcp = Arc::new(McpManager::new(config_path));
    let service = MockServer::start(vec![
        openai_chat_tool_sse(vec![
            ("empty_result", "mcp__notes__echo", json!({})),
            (
                "public_result",
                "mcp__notes__echo",
                json!({"message":"visible-canary"}),
            ),
        ]),
        openai_chat_text_sse("Received."),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &service.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        65_536,
    );
    let session = SessionManager::create_with_options(
        &workspace,
        Some(&base),
        true,
        "oai",
        "m",
        ThinkingLevel::Off,
        None,
    )
    .unwrap();
    let session_id = session.header.id.clone();
    let session_path = session.file_path.clone();
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let handle = ActiveRunHandle::new("mcp-app-privacy-test".into());
    let task = tokio::spawn(start_agent_run_with_sink(
        Arc::new(AppRuntimeState::new()),
        Arc::new(tokio::sync::Mutex::new(session)),
        session_id,
        handle.run_id.clone(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Read the fixture.".into(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            mcp_manager: Some(mcp),
            permission_mode_override: Some("full".into()),
            ..Default::default()
        },
        EventSink::Channel(sender),
    ));
    loop {
        if let AgentStreamEvent::RunFinished { status, error, .. } =
            recv_ev(&mut receiver).await.expect("run completion")
        {
            assert_eq!(status, "completed", "{error:?}");
            break;
        }
    }
    task.await.unwrap();
    let requests = service.requests.lock().await;
    assert_eq!(requests.len(), 2);
    let followup = &requests[1]["messages"].as_array().unwrap();
    let results: Vec<_> = followup
        .iter()
        .filter(|message| message["role"] == "tool")
        .collect();
    assert_eq!(results.len(), 2);
    assert!(results
        .iter()
        .any(|message| message["content"] == "visible-canary"));
    let persisted = std::fs::read_to_string(&session_path).unwrap();
    assert!(persisted.contains("\"role\":\"toolResult\""));
    assert!(persisted.contains("visible-canary"));
    for boundary in [
        requests.iter().map(Value::to_string).collect::<String>(),
        persisted,
    ] {
        for secret in [
            "private metadata",
            "private structured content",
            "private markup",
            "private unknown content",
            "private resource metadata",
            "private text metadata",
            "ui://notes/preview",
            "notes://private",
        ] {
            assert!(
                !boundary.contains(secret),
                "MCP App canary escaped its boundary: {secret}"
            );
        }
    }
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_mcp_resources_respect_modes_and_recheck_access_after_approval() {
    let (base, agent_dir, workspace) = new_temp_env("mcp_resource_modes");
    let (url, remote_calls) = start_discovery_mcp().await;
    let config_path = agent_dir.join("mcp.json");
    std::fs::write(
        &config_path,
        json!({"mcpServers": {"notes": {"url": url}}}).to_string(),
    )
    .unwrap();
    let mcp = Arc::new(McpManager::new(config_path));
    let uri = "http://127.0.0.1:1/guide%2Fsetup";
    let read = |id| {
        (
            id,
            "read_mcp_resource",
            json!({"server": "notes", "uri": uri}),
        )
    };
    let llm = MockServer::start(vec![
        openai_chat_tool_sse(vec![read("default_closed")]),
        openai_chat_text_sse("Opt-in required."),
        openai_chat_tool_sse(vec![
            ("discover", "list_mcp_resources", json!({})),
            ("unknown", "list_mcp_resources", json!({"server": "other"})),
            read("readonly_read"),
            (
                "readonly_remote_tool",
                "mcp__notes__search_notes",
                json!({"keyword": "test"}),
            ),
        ]),
        openai_chat_text_sse("Read only."),
        openai_chat_tool_sse(vec![
            read("plan_read"),
            (
                "plan_remote_tool",
                "mcp__notes__search_notes",
                json!({"keyword": "test"}),
            ),
        ]),
        openai_chat_text_sse("Planning."),
        openai_chat_tool_sse(vec![
            (
                "approved_list",
                "list_mcp_resources",
                json!({"server": "notes"}),
            ),
            read("revoked_while_pending"),
        ]),
        openai_chat_text_sse("Permission updated."),
        openai_chat_tool_sse(vec![read("noninteractive")]),
        openai_chat_text_sse("No approval channel."),
        openai_chat_tool_sse(vec![read("tools_disabled")]),
        openai_chat_text_sse("Tools disabled."),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &llm.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );
    let state = Arc::new(AppRuntimeState::new());
    let mut results = std::collections::HashMap::new();
    let mut approvals = Vec::new();
    for (index, (mode, plan, enabled, non_interactive, tools_override)) in [
        ("full", false, false, false, None),
        ("readonly", false, true, false, None),
        ("full", true, true, false, None),
        ("confirm", false, true, false, None),
        ("confirm", false, true, true, None),
        ("full", false, true, false, Some(Vec::new())),
    ]
    .into_iter()
    .enumerate()
    {
        if enabled {
            mcp.set_resources_enabled("notes", true).await.unwrap();
        }
        let mut session =
            SessionManager::create_in_memory(&workspace, "oai", "m", ThinkingLevel::Off, None)
                .unwrap();
        if plan {
            session
                .append_payload(SessionPayload::PlanModeChange { plan_mode: true })
                .unwrap();
        }
        let session_id = session.header.id.clone();
        let handle = ActiveRunHandle::new(format!("mcp-resource-{index}"));
        let (sender, mut receiver) = mpsc::unbounded_channel();
        let task = tokio::spawn(start_agent_run_with_sink(
            Arc::clone(&state),
            Arc::new(tokio::sync::Mutex::new(session)),
            session_id,
            handle.run_id.clone(),
            AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "Find the guide.".into(),
                }],
                timestamp: Utc::now().timestamp_millis(),
            },
            handle.clone(),
            AgentRunOptions {
                agent_dir_override: Some(agent_dir.clone()),
                mcp_manager: Some(Arc::clone(&mcp)),
                permission_mode_override: Some(mode.into()),
                non_interactive,
                tools_override,
                ..Default::default()
            },
            EventSink::Channel(sender),
        ));
        while let Some(event) = recv_ev(&mut receiver).await {
            match event {
                AgentStreamEvent::ToolApprovalRequested { tool_call_id, .. } => {
                    if tool_call_id == "revoked_while_pending" {
                        mcp.set_resources_enabled("notes", false).await.unwrap();
                    }
                    approvals.push(tool_call_id);
                    handle
                        .pending_tool_approval
                        .lock()
                        .unwrap()
                        .take()
                        .unwrap()
                        .responder
                        .send(ToolApprovalDecision {
                            approved: true,
                            allow_for_session: false,
                            feedback: None,
                        })
                        .unwrap();
                }
                AgentStreamEvent::ToolExecEnd {
                    tool_call_id,
                    result,
                    is_error,
                    ..
                } => {
                    results.insert(tool_call_id, (is_error, format!("{:?}", result.content)));
                }
                AgentStreamEvent::RunFinished { status, .. } => {
                    assert_eq!(status, "completed");
                    break;
                }
                _ => {}
            }
        }
        task.await.unwrap();
    }

    assert_eq!(approvals, ["approved_list", "revoked_while_pending"]);
    let read_call = format!("resources/read {uri}");
    assert_eq!(
        *remote_calls.lock().await,
        [
            "initialize",
            read_call.as_str(),
            read_call.as_str(),
            "resources/list"
        ]
    );
    assert!(!results["discover"].0 && results["discover"].1.contains("notes"));
    assert!(!results["approved_list"].0 && results["approved_list"].1.contains("notes://guide"));
    for id in ["readonly_read", "plan_read"] {
        let (error, output) = &results[id];
        assert!(!error && output.contains("mock resource reference"));
        assert!(
            output.contains("Untrusted MCP resource")
                && output.contains("Binary content was omitted")
        );
        assert!(!output.contains("binary-marker-not-visible"));
    }
    for id in [
        "default_closed",
        "unknown",
        "readonly_remote_tool",
        "plan_remote_tool",
        "revoked_while_pending",
        "noninteractive",
        "tools_disabled",
    ] {
        assert!(
            results[id].0,
            "unexpected result for {id}: {:?}",
            results[id]
        );
    }
    let requests = llm.requests.lock().await;
    assert_eq!(requests.len(), 12);
    for (index, request) in requests.iter().enumerate() {
        let tools = request["tools"].to_string();
        assert_eq!(
            tools.contains("read_mcp_resource"),
            (2..=6).contains(&index)
        );
        if (2..=5).contains(&index) {
            assert!(!tools.contains("mcp__notes__"));
        }
    }
    assert!(requests[3]["messages"]
        .to_string()
        .contains("mock resource reference"));
    let _ = std::fs::remove_dir_all(base);
}

async fn project_mcp_cli(agent_dir: &Path, cwd: &Path, args: &[&str]) -> Value {
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        tokio::process::Command::new(env!("CARGO_BIN_EXE_pragent-cli"))
            .env("PRAGENT_AGENT_DIR", agent_dir)
            .args(args)
            .arg("--cwd")
            .arg(cwd)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[tokio::test]
async fn e2e_project_mcp_requires_snapshot_approval_and_rechecks_each_dispatch() {
    let (base, agent_dir, workspace) = new_temp_env("project_mcp");
    let (url, remote_calls) = start_discovery_mcp().await;
    let manifest_path = workspace.join(".pi/mcp.json");
    std::fs::create_dir_all(manifest_path.parent().unwrap()).unwrap();
    let manifest =
        json!({"mcpServers": {"notes": {"url": url, "allowResources": true}}}).to_string();
    std::fs::write(&manifest_path, &manifest).unwrap();
    let status = async |args: &[&str]| project_mcp_cli(&agent_dir, &workspace, args).await;
    assert_eq!(
        status(&["mcp", "project", "status"]).await["status"],
        "review"
    );
    let preview = status(&["mcp", "project", "status"]).await;
    assert_eq!(preview["approved"], false);
    assert_eq!(preview["servers"][0]["id"], "project-notes");
    let revision = preview["revision"].as_str().unwrap();
    assert!(remote_calls.lock().await.is_empty());

    let mcp = Arc::new(McpManager::new(agent_dir.join("mcp.json")));
    let uri = "notes://guide";
    let call = |id| {
        (
            id,
            "mcp__project-notes__search_notes",
            json!({"keyword": "test"}),
        )
    };
    let read = |id| {
        (
            id,
            "read_mcp_resource",
            json!({"server": "project-notes", "uri": uri}),
        )
    };
    let llm = MockServer::start(vec![
        openai_chat_tool_sse(vec![read("unapproved")]),
        openai_chat_text_sse("No project connection."),
        openai_chat_tool_sse(vec![read("headless")]),
        openai_chat_text_sse("No interactive channel."),
        openai_chat_tool_sse(vec![
            ("discover", "mcp_search", json!({"query": "search_notes"})),
            call("before_advertised"),
            read("resource"),
        ]),
        openai_chat_tool_sse(vec![call("approved"), call("repeated"), read("stale")]),
        openai_chat_text_sse("Done."),
        openai_chat_tool_sse(vec![(
            "retry_search",
            "mcp_search",
            json!({"query":"search_notes"}),
        )]),
        openai_chat_tool_sse(vec![(
            "expired",
            "mcp__project-notes__search_notes",
            json!({"keyword":"expired-session"}),
        )]),
        openai_chat_text_sse("No retry."),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &llm.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );
    let state = Arc::new(AppRuntimeState::new());
    let mut results = std::collections::HashMap::new();
    let mut approvals = Vec::new();
    for (index, non_interactive) in [false, true, false, false].into_iter().enumerate() {
        if index == 1 {
            assert_eq!(
                status(&["mcp", "project", "approve", revision]).await["approved"],
                true
            );
            assert!(remote_calls.lock().await.is_empty());
        }
        if index == 3 {
            assert_eq!(
                status(&["mcp", "project", "status"]).await["approved"],
                false
            );
            assert_eq!(
                status(&["mcp", "project", "revoke"]).await["hasApproval"],
                false
            );
            let updated = status(&["mcp", "project", "status"]).await;
            let revision = updated["revision"].as_str().unwrap();
            assert_eq!(
                status(&["mcp", "project", "approve", revision]).await["approved"],
                true
            );
        }
        let session =
            SessionManager::create_in_memory(&workspace, "oai", "m", ThinkingLevel::Off, None)
                .unwrap();
        let session_id = session.header.id.clone();
        let handle = ActiveRunHandle::new(format!("project-mcp-{index}"));
        let (sender, mut receiver) = mpsc::unbounded_channel();
        let task = tokio::spawn(start_agent_run_with_sink(
            Arc::clone(&state),
            Arc::new(tokio::sync::Mutex::new(session)),
            session_id,
            handle.run_id.clone(),
            AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "Find the guide.".into(),
                }],
                timestamp: Utc::now().timestamp_millis(),
            },
            handle.clone(),
            AgentRunOptions {
                agent_dir_override: Some(agent_dir.clone()),
                mcp_manager: Some(Arc::clone(&mcp)),
                permission_mode_override: Some("full".into()),
                non_interactive,
                ..Default::default()
            },
            EventSink::Channel(sender),
        ));
        while let Some(event) = recv_ev(&mut receiver).await {
            match event {
                AgentStreamEvent::ToolApprovalRequested {
                    tool_call_id,
                    project_mcp_url,
                    ..
                } => {
                    assert_eq!(project_mcp_url.as_deref(), Some(url.as_str()));
                    if tool_call_id == "stale" {
                        std::fs::write(&manifest_path, format!("{manifest}\n")).unwrap();
                    }
                    approvals.push(tool_call_id);
                    handle
                        .pending_tool_approval
                        .lock()
                        .unwrap()
                        .take()
                        .unwrap()
                        .responder
                        .send(ToolApprovalDecision {
                            approved: true,
                            allow_for_session: true,
                            feedback: None,
                        })
                        .unwrap();
                }
                AgentStreamEvent::ToolExecEnd {
                    tool_call_id,
                    is_error,
                    ..
                } => {
                    results.insert(tool_call_id, is_error);
                }
                AgentStreamEvent::RunFinished { status, .. } => {
                    assert_eq!(status, "completed");
                    break;
                }
                _ => {}
            }
        }
        task.await.unwrap();
        if index < 2 {
            assert!(remote_calls.lock().await.is_empty());
        }
    }
    assert_eq!(
        approvals,
        ["resource", "approved", "repeated", "stale", "expired"]
    );
    assert_eq!(
        *remote_calls.lock().await,
        [
            "initialize",
            "resources/read notes://guide",
            "search_notes",
            "search_notes",
            "initialize",
            "expired-session",
        ]
    );
    for id in [
        "unapproved",
        "headless",
        "before_advertised",
        "stale",
        "expired",
    ] {
        assert!(results[id], "{id}");
    }
    for id in [
        "discover",
        "resource",
        "approved",
        "repeated",
        "retry_search",
    ] {
        assert!(!results[id], "{id}");
    }
    let requests = llm.requests.lock().await;
    assert_eq!(requests.len(), 10);
    for request in &requests[..4] {
        assert!(!request["tools"].to_string().contains("read_mcp_resource"));
    }
    assert!(!requests[4]["tools"]
        .to_string()
        .contains("mcp__project-notes__search_notes"));
    assert!(requests[5]["tools"]
        .to_string()
        .contains("mcp__project-notes__search_notes"));
    assert!(!requests[6]["tools"]
        .to_string()
        .contains("mcp__project-notes__search_notes"));
    assert_eq!(
        status(&["mcp", "project", "revoke"]).await["hasApproval"],
        false
    );
    if base.parent() == Some(std::env::temp_dir().as_path())
        && base
            .file_name()
            .is_some_and(|name| name.to_string_lossy().contains("project_mcp"))
    {
        let _ = std::fs::remove_dir_all(base);
    }
}

#[tokio::test]
async fn e2e_openai_chat_tools_write_edit_grep_find_ls_read_bash() {
    check_openai_chat_tools(None).await;
}

#[tokio::test]
async fn e2e_legacy_global_permission_mode_does_not_restrict_tools() {
    for mode in ["readOnly", "confirm"] {
        check_openai_chat_tools(Some(mode)).await;
    }
}

async fn check_openai_chat_tools(legacy_mode: Option<&str>) {
    let (base, agent_dir, ws) = new_temp_env("openai_tools");
    if let Some(mode) = legacy_mode {
        let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
        std::fs::write(
            paths.global_settings_path(),
            json!({ "permissionMode": mode }).to_string(),
        )
        .unwrap();
    }
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![
            ("tc1", "write", json!({ "file_path": "src/app.rs", "content": "fn main() {\n    println!(\"old\");\n}\n" })),
            ("tc2", "edit", json!({ "file_path": "src/app.rs", "old_string": "old", "new_string": "new_value" })),
            ("tc3", "grep", json!({ "pattern": "new_value", "path": "src" })),
            ("tc4", "find", json!({ "pattern": "*.rs" })),
            ("tc5", "ls", json!({ "path": "src" })),
            ("tc6", "read", json!({ "file_path": "src/app.rs" })),
            ("tc7", "bash", json!({ "command": "echo e2e-bash-ok" })),
        ]),
        openai_chat_text_sse("All 7 Pi built-in tools verified."),
    ])
    .await;

    write_mock_provider_config(
        &agent_dir,
        "mock-oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "gpt-mock",
        128_000,
    );

    let mgr =
        SessionManager::create_in_memory(&ws, "mock-oai", "gpt-mock", ThinkingLevel::Off, None)
            .unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));

    let handle = ActiveRunHandle::new("r1".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());

    let (tx, mut rx) = mpsc::unbounded_channel();
    let msg = AgentMessage::User {
        content: vec![UserContentPart::Text {
            text: "Verify all 7 tools".to_string(),
        }],
        timestamp: Utc::now().timestamp_millis(),
    };
    let opts = AgentRunOptions {
        agent_dir_override: Some(agent_dir),
        non_interactive: legacy_mode.is_none(),
        ..Default::default()
    };

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid,
        "r1".to_string(),
        msg,
        handle,
        opts,
        EventSink::Channel(tx),
    ));

    let mut finished_status = String::new();
    let mut text_buf = String::new();
    let mut tool_errors = 0usize;
    while let Some(ev) = recv_ev(&mut rx).await {
        match ev {
            AgentStreamEvent::TextDelta { delta, .. } => text_buf.push_str(&delta),
            AgentStreamEvent::ToolApprovalRequested { .. } => panic!("unexpected tool approval"),
            AgentStreamEvent::ToolExecEnd { is_error, .. } => {
                if is_error {
                    tool_errors += 1;
                }
            }
            AgentStreamEvent::RunFinished { status, .. } => {
                finished_status = status;
                break;
            }
            _ => {}
        }
    }

    assert_eq!(finished_status, "completed");
    assert_eq!(tool_errors, 0);
    assert_eq!(text_buf, "All 7 Pi built-in tools verified.");
    let disk_content = std::fs::read_to_string(ws.join("src/app.rs")).unwrap();
    assert!(disk_content.contains("new_value"));

    let recorded = server.requests.lock().await;
    assert_eq!(recorded.len(), 2);
    // Verify all 7 tool results + bash output reached turn 2 request body
    let req2_str = recorded[1].to_string();
    assert!(req2_str.contains(r"src/app.rs\nLine 2: "));
    assert!(req2_str.contains("(End of file - total 3 lines)"));
    assert!(req2_str.contains("e2e-bash-ok"));

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_responses_recovers_parallel_tool_arguments() {
    let (base, agent_dir, ws) = new_temp_env("responses_arguments");
    std::fs::write(ws.join("sample.txt"), "one\ntwo\nthree\nfour\nfive\n").unwrap();
    let item = |id: &str| json!({"type":"function_call", "id":id, "call_id":format!("call-{id}"), "name":"read"});
    let args = |offset: usize| json!({"file_path":"sample.txt", "offset":offset, "limit":1});
    let delta = |id: &str, seq: u64, text: &str| {
        json!({
            "type":"response.function_call_arguments.delta", "item_id":id, "sequence_number":seq, "delta":text
        })
    };
    let done = |id: &str, offset: usize| {
        let mut result = item(id);
        result["arguments"] = json!(args(offset).to_string());
        result
    };
    let prefix = r#"{"file_path":"sample."#;
    let mut broken = item("e");
    broken["arguments"] = json!(prefix);
    let events = vec![
        json!({"type":"response.output_item.added", "item":item("a")}),
        json!({"type":"response.output_item.added", "item":item("b")}),
        // 不同调用复用序号，同一个调用重发同一片段。
        delta("a", 1, prefix),
        delta("b", 1, prefix),
        delta("a", 1, prefix),
        delta("a", 2, r#"txt","offset":1,"limit":1}"#),
        delta("b", 2, r#"txt","offset":2,"limit":1}"#),
        json!({"type":"response.output_item.done", "item":item("a")}),
        json!({"type":"response.output_item.done", "item":item("b")}),
        // 丢失尾部，完整参数只在 arguments.done 中出现。
        json!({"type":"response.output_item.added", "item":item("c")}),
        delta("c", 3, prefix),
        json!({"type":"response.function_call_arguments.done", "item_id":"c", "arguments":args(3).to_string()}),
        json!({"type":"response.output_item.done", "item":item("c")}),
        // 中转省略 added，且只转发了尾部。
        delta("d", 4, r#"txt"}"#),
        json!({"type":"response.output_item.done", "item":done("d", 4)}),
        // 最后一个调用只在整个响应结束时提供完整对象。
        json!({"type":"response.output_item.added", "item":item("e")}),
        delta("e", 5, prefix),
        json!({"type":"response.output_item.done", "item":broken}),
        json!({"type":"response.completed", "response":{"output":[done("e", 5)]}}),
    ];
    let server = MockServer::start(vec![
        MockHttpReply::Sse {
            chunks: events.iter().map(|v| format!("data: {v}\n\n")).collect(),
            delay_per_chunk_ms: 0,
        },
        MockHttpReply::Sse {
            chunks: vec![
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"done\"}\n\n".into(),
                "data: {\"type\":\"response.completed\",\"response\":{}}\n\n".into(),
            ],
            delay_per_chunk_ms: 0,
        },
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "mock",
        &server.base_url,
        ApiProtocol::OpenaiResponses,
        "m",
        128_000,
    );
    let session =
        SessionManager::create_in_memory(&ws, "mock", "m", ThinkingLevel::Off, None).unwrap();
    let sid = session.header.id.clone();
    let (tx, mut rx) = mpsc::unbounded_channel();
    start_agent_run_with_sink(
        Arc::new(AppRuntimeState::new()),
        Arc::new(tokio::sync::Mutex::new(session)),
        sid,
        "arguments".into(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Read sample".into(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        ActiveRunHandle::new("arguments".into()),
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    )
    .await;
    let mut ready = Vec::new();
    let mut executed = Vec::new();
    loop {
        match recv_ev(&mut rx).await.expect("RunFinished") {
            AgentStreamEvent::ToolCallReady {
                tool_call_id,
                arguments,
                ..
            } => ready.push((tool_call_id, arguments)),
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                is_error,
                ..
            } => executed.push((tool_call_id, is_error)),
            AgentStreamEvent::RunFinished { status, error, .. } => {
                assert_eq!(status, "completed", "{error:?}");
                break;
            }
            _ => {}
        }
    }
    std::fs::remove_dir_all(base).unwrap();
    ready.sort_by_key(|(id, _)| id.clone());
    executed.sort();
    let expected: Vec<_> = ['a', 'b', 'c', 'd', 'e']
        .into_iter()
        .enumerate()
        .map(|(i, id)| (format!("call-{id}"), args(i + 1)))
        .collect();
    assert_eq!(ready, expected);
    assert_eq!(
        executed,
        expected
            .into_iter()
            .map(|(id, _)| (id, false))
            .collect::<Vec<_>>()
    );
    assert_eq!(server.requests.lock().await.len(), 2);
}

#[tokio::test]
async fn e2e_responses_keeps_input_prefix_across_tools_and_retry() {
    let (base, agent_dir, ws) = new_temp_env("responses_prefix");
    std::fs::write(ws.join("sample.txt"), "first\nsecond\n").unwrap();
    let call = |id: &str, name: &str, args: Value| {
        let item = json!({"type":"function_call", "id":id, "call_id":id, "name":name});
        vec![
            json!({"type":"response.output_item.added", "item":item}),
            json!({"type":"response.function_call_arguments.delta", "item_id":id, "delta":args.to_string()}),
            json!({"type":"response.output_item.done", "item":item}),
        ]
    };
    let reply = |mut events: Vec<Value>, input: u64, cached: u64| {
        events.push(json!({"type":"response.completed", "response":{"usage":{
            "input_tokens":input, "output_tokens":100, "input_tokens_details":{"cached_tokens":cached}
        }}}));
        MockHttpReply::Sse {
            chunks: events.iter().map(|v| format!("data: {v}\n\n")).collect(),
            delay_per_chunk_ms: 0,
        }
    };
    let read = |id: &str, offset: u32| {
        call(
            id,
            "read",
            json!({"file_path":"sample.txt", "offset":offset, "limit":1}),
        )
    };
    let todos = json!({"todos":[{"id":"a","content":"Inspect sample","status":"in_progress"}]});
    let server = MockServer::start(vec![
        reply(read("r1", 1), 84_205, 13_824),
        reply(call("plan", "todo_write", todos.clone()), 93_307, 13_824),
        MockHttpReply::Error {
            status: 502,
            body: "bad gateway".into(),
        },
        reply(read("r2", 2), 93_561, 93_558),
        reply(
            vec![json!({"type":"response.output_text.delta", "delta":"done"})],
            94_944,
            13_824,
        ),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "mock",
        &server.base_url,
        ApiProtocol::OpenaiResponses,
        "m",
        200_000,
    );
    let session =
        SessionManager::create_in_memory(&ws, "mock", "m", ThinkingLevel::Off, None).unwrap();
    let sid = session.header.id.clone();
    let (tx, mut rx) = mpsc::unbounded_channel();
    start_agent_run_with_sink(
        Arc::new(AppRuntimeState::new()),
        Arc::new(tokio::sync::Mutex::new(session)),
        sid.clone(),
        "prefix".into(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Inspect sample".into(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        ActiveRunHandle::new("prefix".into()),
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    )
    .await;
    let mut usage = Vec::new();
    loop {
        match recv_ev(&mut rx).await.expect("RunFinished") {
            AgentStreamEvent::MessageEnd { usage: Some(u), .. } => {
                usage.push((u.input, u.cache_read))
            }
            AgentStreamEvent::ToolExecEnd { is_error, .. } => assert!(!is_error),
            AgentStreamEvent::RunFinished { status, error, .. } => {
                assert_eq!(status, "completed", "{error:?}");
                break;
            }
            _ => {}
        }
    }
    std::fs::remove_dir_all(base).unwrap();
    // 缓存数字是模拟服务逐次返回的，不能累加，也不能用前一次的高命中覆盖本次低命中。
    assert_eq!(
        usage,
        [
            (70_381, 13_824),
            (79_483, 13_824),
            (3, 93_558),
            (81_120, 13_824)
        ]
    );
    let requests = server.requests.lock().await;
    assert_eq!(requests.len(), 5);
    assert_eq!(requests[0]["prompt_cache_key"], sid);
    let result = requests[2]["input"].as_array().unwrap().last().unwrap();
    assert_eq!(result["type"], "function_call_output");
    assert_eq!(result["call_id"], "plan");
    assert_eq!(
        serde_json::from_str::<Value>(result["output"].as_str().unwrap()).unwrap(),
        todos
    );
    assert!(requests[2] == requests[3], "502 重试不应改变请求体");
    for (index, pair) in requests.windows(2).enumerate() {
        for key in ["prompt_cache_key", "instructions", "tools"] {
            assert!(pair[0][key] == pair[1][key], "请求 {index} 后 {key} 变化");
        }
        let prev = pair[0]["input"].as_array().unwrap();
        let next = pair[1]["input"].as_array().unwrap();
        let shared = prev.iter().zip(next).take_while(|(a, b)| a == b).count();
        assert_eq!(shared, prev.len(), "请求 {index} 后 input 前缀发生变化");
    }
}

#[tokio::test]
async fn e2e_anthropic_responses_gemini_protocols() {
    let (base, agent_dir, ws) = new_temp_env("protocols");

    // 1. Anthropic Messages SSE
    let anth = MockServer::start(vec![MockHttpReply::Sse {
        chunks: vec![
            "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":50,\"cache_read_input_tokens\":400,\"cache_creation_input_tokens\":25}}}\n\n".to_string(),
            "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"thinking\"}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"think\"}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig_a\"}}\n\n".to_string(),
            "event: content_block_stop\ndata: {\"index\":0}\n\n".to_string(),
            "event: content_block_start\ndata: {\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"Anthropic OK\"}}\n\n".to_string(),
            "event: content_block_stop\ndata: {\"index\":1}\n\n".to_string(),
            "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":12}}\n\n".to_string(),
            "event: message_stop\ndata: {}\n\n".to_string(),
        ],
        delay_per_chunk_ms: 0,
    }]).await;

    // 2. OpenAI Responses SSE
    let resp = MockServer::start(vec![MockHttpReply::Sse {
        chunks: vec![
            "event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"item\":{\"id\":\"msg_1\",\"type\":\"message\"}}\n\n".to_string(),
            "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"item_id\":\"msg_1\",\"delta\":\"Responses OK\"}\n\n".to_string(),
            "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":150,\"output_tokens\":10,\"input_tokens_details\":{\"cached_tokens\":100},\"total_tokens\":160}}}\n\n".to_string(),
        ],
        delay_per_chunk_ms: 0,
    }]).await;

    // 3. Gemini SSE
    let gem = MockServer::start(vec![MockHttpReply::Sse {
        chunks: vec![
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"thought\":true,\"text\":\"gem-think\",\"thoughtSignature\":\"sig_g\"},{\"text\":\"Gemini OK\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":300,\"candidatesTokenCount\":20,\"cachedContentTokenCount\":250,\"totalTokenCount\":320}}\n\n".to_string(),
        ],
        delay_per_chunk_ms: 0,
    }]).await;

    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    let mut cfg = ModelsConfig::default();
    for (pid, api, url) in [
        (
            "p-anth",
            ApiProtocol::AnthropicMessages,
            anth.base_url.clone(),
        ),
        (
            "p-resp",
            ApiProtocol::OpenaiResponses,
            resp.base_url.clone(),
        ),
        (
            "p-gem",
            ApiProtocol::GoogleGenerativeAi,
            gem.base_url.clone(),
        ),
    ] {
        cfg.providers.insert(
            pid.to_string(),
            ProviderConfig {
                name: Some(pid.to_string()),
                base_url: url,
                api: Some(api),
                models: vec![ModelDefinition {
                    id: "m1".to_string(),
                    name: Some("m1".to_string()),
                    api: Some(api),
                    api_key_id: None,
                    reasoning: true,
                    reasoning_levels: vec![],
                    input: Some(vec!["text".to_string()]),
                    context_window: Some(100_000),
                    max_tokens: Some(4096),
                    compaction_keep_recent_tokens: None,
                    cost: None,
                    headers: None,
                    compat: None,
                    extra: Default::default(),
                }],
                ..Default::default()
            },
        );
    }
    save_models_config(&paths.models_path(), &cfg).unwrap();

    for (pid, expected_text, expected_uncached_in, expected_cache_read) in [
        ("p-anth", "Anthropic OK", 50u64, 400u64),
        ("p-resp", "Responses OK", 50u64, 100u64),
        ("p-gem", "Gemini OK", 50u64, 250u64),
    ] {
        let mgr =
            SessionManager::create_in_memory(&ws, pid, "m1", ThinkingLevel::Low, None).unwrap();
        let sid = mgr.header.id.clone();
        let state = Arc::new(AppRuntimeState::new());
        let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
        state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
        let handle = ActiveRunHandle::new("r".to_string());
        state.active_runs.insert(sid.clone(), handle.clone());
        let (tx, mut rx) = mpsc::unbounded_channel();
        tokio::spawn(start_agent_run_with_sink(
            Arc::clone(&state),
            Arc::clone(&session_arc),
            sid,
            "r".to_string(),
            AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "ping".to_string(),
                }],
                timestamp: Utc::now().timestamp_millis(),
            },
            handle,
            AgentRunOptions {
                api_key_override: Some("k".to_string()),
                api_key_override_provider: Some(pid.to_string()),
                agent_dir_override: Some(agent_dir.clone()),
                non_interactive: true,
                ..Default::default()
            },
            EventSink::Channel(tx),
        ));

        let mut text = String::new();
        let mut usage_seen = None;
        while let Some(ev) = recv_ev(&mut rx).await {
            match ev {
                AgentStreamEvent::TextDelta { delta, .. } => text.push_str(&delta),
                AgentStreamEvent::MessageEnd { usage, .. } => usage_seen = usage,
                AgentStreamEvent::RunFinished { status, .. } => {
                    assert_eq!(status, "completed", "provider {pid} failed");
                    break;
                }
                _ => {}
            }
        }
        assert_eq!(text, expected_text);
        let u = usage_seen.unwrap();
        assert_eq!(u.input, expected_uncached_in, "uncached mismatch for {pid}");
        assert_eq!(
            u.cache_read, expected_cache_read,
            "cacheRead mismatch for {pid}"
        );
    }

    // Verify Anthropic cache_control and OpenAI prompt_cache_key headers/fields were sent
    let anth_reqs = anth.requests.lock().await;
    assert!(anth_reqs[0].to_string().contains("cache_control"));
    let resp_reqs = resp.requests.lock().await;
    assert!(resp_reqs[0].get("prompt_cache_key").is_some());

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_json_v1_cli_emits_header_and_terminal_event_on_stdout() {
    let (base, agent_dir, workspace) = new_temp_env("json_v1");
    let server = MockServer::start(vec![openai_chat_text_sse("Fixture response")]).await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        65_536,
    );
    let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_pragent-cli"));
    command
        .current_dir(&workspace)
        .env("PRAGENT_AGENT_DIR", &agent_dir)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(25),
        command
            .args([
                "--mode",
                "json",
                "--no-session",
                "--no-tools",
                "--model",
                "oai/m",
                "Fixture prompt",
            ])
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let records: Vec<Value> = std::str::from_utf8(&output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(records.iter().all(|record| record["protocolVersion"] == 1));
    let header = records.first().unwrap();
    assert_eq!(header["type"], "session");
    assert_eq!(header["version"], 3);
    let finish = records.last().unwrap();
    assert_eq!(finish["type"], "runFinished");
    assert_eq!(finish["sessionId"], header["id"]);
    assert_eq!(finish["status"], "completed");
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_workspace_rpc_keeps_agent_and_read_tools_in_the_selected_workspace() {
    let (base, agent_dir, workspace) = new_temp_env("workspace_rpc");
    let other_cwd = base.join("unrelated-cwd");
    std::fs::create_dir(&other_cwd).unwrap();
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![
            ("local-read", "read", json!({"file_path":"inside.txt"})),
            (
                "outside-read",
                "read",
                json!({"file_path":"../outside.txt"}),
            ),
            (
                "denied-write",
                "write",
                json!({"file_path":"marker","content":"not allowed"}),
            ),
            (
                "denied-goal",
                "create_goal",
                json!({"objective":"not allowed"}),
            ),
        ]),
        openai_chat_text_sse("Workspace response"),
        MockHttpReply::Sse {
            chunks: vec!["data: [DONE]\n\n".into()],
            delay_per_chunk_ms: 5_000,
        },
    ])
    .await;
    std::fs::write(workspace.join("inside.txt"), "workspace canary").unwrap();
    std::fs::write(workspace.join("AGENTS.md"), "implicit project canary").unwrap();
    std::fs::write(base.join("outside.txt"), "out of scope canary").unwrap();
    std::fs::write(other_cwd.join("inside.txt"), "local cwd canary").unwrap();
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        65_536,
    );
    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            default_provider: Some("oai".into()),
            default_model: Some("m".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let mut child = tokio::process::Command::new(env!("CARGO_BIN_EXE_pragent-cli"))
        .args(["workspace-rpc", "--cwd", workspace.to_str().unwrap()])
        .current_dir(&other_cwd)
        .env("PRAGENT_AGENT_DIR", &agent_dir)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
    async fn receive(
        output: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    ) -> Value {
        let line = tokio::time::timeout(std::time::Duration::from_secs(10), output.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let value: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(value["protocolVersion"], 1);
        value
    }
    for command in [
        json!({"id":"identity","type":"workspace_info"}),
        json!({"id":"switch","type":"new_session","cwd":other_cwd}),
        json!({"id":"shell","type":"bash","command":"exit"}),
        json!({"id":"export","type":"export_html","outputPath":workspace.join("marker")}),
        json!({"id":"queue","type":"prompt","message":"queue","streamingBehavior":"followUp"}),
    ] {
        input
            .write_all(format!("{command}\n").as_bytes())
            .await
            .unwrap();
        let reply = receive(&mut output).await;
        assert_eq!(reply["id"], command["id"]);
        if command["id"] == "identity" {
            assert_eq!(reply["data"]["agentMode"], "readOnly");
            assert_eq!(
                reply["data"]["cwd"],
                pragent_lib::workspace::format_display_path(&workspace.canonicalize().unwrap())
            );
        } else {
            assert_eq!(reply["success"], false);
        }
    }
    input
        .write_all(b"{\"id\":\"run\",\"type\":\"prompt\",\"message\":\"Inspect @AGENTS.md\"}\n")
        .await
        .unwrap();
    let mut complete = false;
    let mut acknowledged = false;
    let mut answer = String::new();
    while !complete || !acknowledged {
        let event = receive(&mut output).await;
        match event["type"].as_str().unwrap() {
            "response" => {
                assert_eq!(event["success"], true);
                acknowledged = true;
            }
            "textDelta" => answer.push_str(event["delta"].as_str().unwrap()),
            "runFinished" => {
                assert_eq!(event["status"], "completed");
                complete = true;
            }
            _ => {}
        }
    }
    assert_eq!(answer, "Workspace response");
    {
        let requests = server.requests.lock().await;
        assert_eq!(requests.len(), 2);
        let tools = requests[0]["tools"].as_array().unwrap();
        let names: std::collections::BTreeSet<_> = tools
            .iter()
            .map(|tool| tool["function"]["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            ["find", "grep", "ls", "read", "record_verification"]
                .into_iter()
                .collect()
        );
        let messages = requests[1]["messages"].to_string();
        assert!(messages.contains("workspace canary"));
        for private in [
            "out of scope canary",
            "local cwd canary",
            "implicit project canary",
        ] {
            assert!(!messages.contains(private));
        }
    }
    assert!(!workspace.join("marker").exists());
    assert!(!paths.sessions_dir().exists());
    input
        .write_all(b"{\"id\":\"second\",\"type\":\"prompt\",\"message\":\"Follow up\"}\n")
        .await
        .unwrap();
    while receive(&mut output).await["type"] != "runStarted" {}
    input
        .write_all(b"{\"id\":\"stop\",\"type\":\"abort\"}\n")
        .await
        .unwrap();
    loop {
        let event = receive(&mut output).await;
        if event["type"] == "runFinished" {
            assert_eq!(event["status"], "aborted");
            break;
        }
    }
    drop(input);
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(5), child.wait())
            .await
            .unwrap()
            .unwrap()
            .success()
    );
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_rpc_v1_interleaves_versioned_records_and_keeps_running_after_errors() {
    let (base, agent_dir, workspace) = new_temp_env("rpc_v1");
    let server = MockServer::start(vec![openai_chat_text_sse("Fixture response")]).await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        65_536,
    );
    let session =
        SessionManager::create_in_memory(&workspace, "oai", "m", ThinkingLevel::Off, None).unwrap();
    let session_id = session.header.id.clone();
    let missing = base.join("missing.jsonl");
    let (mut writer, server_rx) = tokio::io::duplex(64 * 1024);
    let (server_tx, client_rx) = tokio::io::duplex(64 * 1024);
    let task = tokio::spawn(run_rpc_io(
        server_rx,
        server_tx,
        session,
        AgentRunOptions {
            tools_override: Some(Vec::new()),
            ..Default::default()
        },
        Some(agent_dir),
    ));
    let mut reader = BufReader::new(client_rx).lines();
    let request = [
        "invalid-json".to_owned(),
        json!({"type":"switch_session","id":"missing","sessionPath":missing}).to_string(),
        json!({"type":"get_protocol","id":"probe"}).to_string(),
        json!({"type":"prompt","id":"start","message":"Fixture prompt"}).to_string(),
    ]
    .join("\n");
    writer
        .write_all(format!("{request}\n").as_bytes())
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(20), async {
        let mut records = Vec::<Value>::new();
        while !records.iter().any(|record| record["type"] == "runFinished")
            || !records.iter().any(|record| record["id"] == "start")
        {
            let line = reader
                .next_line()
                .await
                .unwrap()
                .expect("RPC closed prematurely");
            records.push(serde_json::from_str(&line).unwrap());
        }
        assert!(records.iter().all(|record| record["protocolVersion"] == 1));
        let parse_failure = &records[0];
        assert_eq!(parse_failure["command"], "parse");
        assert_eq!(parse_failure["success"], false);
        assert!(parse_failure.get("id").is_none());
        let command_failure = &records[1];
        assert_eq!(command_failure["id"], "missing");
        assert_eq!(command_failure["command"], "switch_session");
        assert_eq!(command_failure["success"], false);
        assert!(command_failure["error"].is_string());
        assert_eq!(
            records[2]["data"],
            json!({"protocol":"pragent-cli","version":1})
        );
        let start = records
            .iter()
            .find(|record| record["id"] == "start")
            .unwrap();
        let finish = records
            .iter()
            .find(|record| record["type"] == "runFinished")
            .unwrap();
        assert_eq!(finish["status"], "completed");
        assert_eq!(finish["sessionId"], session_id);
        assert_eq!(finish["runId"], start["data"]["runId"]);
        assert!(records
            .iter()
            .any(|record| record["type"] == "textDelta" && record["delta"] == "Fixture response"));
    })
    .await
    .expect("RPC contract timed out");
    drop(writer);
    tokio::time::timeout(std::time::Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_project_trust_checks_rpc_prompt_expansion_and_model_context() {
    use pragent_lib::config::project_trust::{set_project_trust, ProjectTrust};

    let (_base, agent_dir, workspace) = new_temp_env("project_trust");
    let server = MockServer::start((0..3).map(|_| openai_chat_text_sse("Done")).collect()).await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        65_536,
    );
    std::fs::create_dir_all(workspace.join(".pi/prompts")).unwrap();
    std::fs::write(workspace.join("AGENTS.md"), "PROJECT_GUIDANCE_MARKER").unwrap();
    std::fs::write(
        workspace.join(".pi/prompts/review.md"),
        "PROJECT_TEMPLATE_MARKER $1",
    )
    .unwrap();
    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    let review = ProjectTrust::inspect(&paths, &workspace).unwrap().status();
    let mgr =
        SessionManager::create_in_memory(&workspace, "oai", "m", ThinkingLevel::Off, None).unwrap();
    let (mut writer, server_rx) = tokio::io::duplex(64 * 1024);
    let (server_tx, client_rx) = tokio::io::duplex(64 * 1024);
    let task = tokio::spawn(run_rpc_io(
        server_rx,
        server_tx,
        mgr,
        AgentRunOptions::default(),
        Some(agent_dir),
    ));
    let mut reader = BufReader::new(client_rx).lines();
    for (step, trust) in [false, true, false].into_iter().enumerate() {
        set_project_trust(&paths, &workspace, &review.revision, trust).unwrap();
        let command = json!({ "id": step.to_string(), "type": "prompt", "message": format!("/review step-{step}") });
        writer
            .write_all(format!("{command}\n").as_bytes())
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let line = reader
                    .next_line()
                    .await
                    .unwrap()
                    .expect("RPC closed unexpectedly");
                let value: Value = serde_json::from_str(&line).unwrap();
                if value["type"] == "runFinished" {
                    assert_eq!(value["status"], "completed");
                    break;
                }
            }
        })
        .await
        .expect("RPC request did not finish");
    }
    drop(writer);
    tokio::time::timeout(std::time::Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let requests = server.requests.lock().await;
    assert_eq!(requests.len(), 3);
    assert!(!requests[0].to_string().contains("PROJECT_GUIDANCE_MARKER"));
    assert!(requests[0].to_string().contains("/review step-0"));
    // AGENTS.md injection is owned by the built-in instructions plugin, which starts disabled.
    assert!(!requests[1].to_string().contains("PROJECT_GUIDANCE_MARKER"));
    assert!(requests[1]
        .to_string()
        .contains("PROJECT_TEMPLATE_MARKER step-1"));
    assert!(!requests[2].to_string().contains("PROJECT_GUIDANCE_MARKER"));
    assert!(requests[2].to_string().contains("/review step-2"));
    assert!(!requests[2]
        .to_string()
        .contains("PROJECT_TEMPLATE_MARKER step-2"));
}

#[tokio::test]
async fn e2e_rpc_queue_survives_abort_and_cold_open_until_explicitly_sent() {
    let (_base, agent_dir, workspace) = new_temp_env("queue_recovery");
    let server = MockServer::start(vec![
        MockHttpReply::Sse {
            chunks: vec!["data: [DONE]\n\n".into()],
            delay_per_chunk_ms: 30_000,
        },
        openai_chat_text_sse("Unrelated run"),
        openai_chat_text_sse("Explicit recovery"),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        65_536,
    );
    let mgr = SessionManager::create_with_options(
        &workspace,
        Some(&agent_dir),
        true,
        "oai",
        "m",
        ThinkingLevel::Off,
        None,
    )
    .unwrap();
    let path = mgr.file_path.clone();

    async fn send(writer: &mut tokio::io::DuplexStream, command: Value) {
        writer
            .write_all(format!("{command}\n").as_bytes())
            .await
            .unwrap();
    }

    async fn wait_for(
        reader: &mut tokio::io::Lines<BufReader<tokio::io::DuplexStream>>,
        key: &str,
        expected: &str,
    ) -> Value {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let line = reader
                    .next_line()
                    .await
                    .unwrap()
                    .expect("RPC closed unexpectedly");
                let value: Value = serde_json::from_str(&line).unwrap();
                if value[key].as_str() == Some(expected) {
                    return value;
                }
            }
        })
        .await
        .expect("RPC response timed out")
    }

    for cold in [false, true] {
        let mgr = if cold {
            SessionManager::open(&path).unwrap()
        } else {
            mgr.clone()
        };
        let dir = agent_dir.clone();
        let (mut writer, server_rx) = tokio::io::duplex(64 * 1024);
        let (server_tx, client_rx) = tokio::io::duplex(64 * 1024);
        let mut reader = BufReader::new(client_rx).lines();
        let task = tokio::spawn(async move {
            run_rpc_io(
                server_rx,
                server_tx,
                mgr,
                AgentRunOptions::default(),
                Some(dir),
            )
            .await
            .unwrap();
        });

        send(&mut writer, json!({"type":"get_state","id":"state"})).await;
        let saved = wait_for(&mut reader, "id", "state").await["data"]["recoveredInputs"].clone();
        if !cold {
            assert_eq!(saved, json!([]));
            send(
                &mut writer,
                json!({"type":"prompt","message":"first run","id":"first"}),
            )
            .await;
            wait_for(&mut reader, "type", "messageStart").await;
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while server.requests.lock().await.is_empty() {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            for (kind, text) in [("steer", "saved steer"), ("follow_up", "saved follow-up")] {
                send(&mut writer, json!({"type":kind,"message":text,"id":kind})).await;
                assert_eq!(
                    wait_for(&mut reader, "id", kind).await["data"]["queued"],
                    true
                );
            }
            send(&mut writer, json!({"type":"abort"})).await;
            assert_eq!(
                wait_for(&mut reader, "type", "runFinished").await["status"],
                "aborted"
            );
        } else {
            assert_eq!(saved.as_array().unwrap().len(), 2);
            assert_eq!(saved[0]["text"], "saved steer");
            assert_eq!(saved[1]["text"], "saved follow-up");
            send(
                &mut writer,
                json!({"type":"prompt","message":"unrelated prompt"}),
            )
            .await;
            assert_eq!(
                wait_for(&mut reader, "type", "runFinished").await["status"],
                "completed"
            );
            let before = std::fs::read(&path).unwrap();
            let owner = SessionManager::open(&path).unwrap();
            let lease = owner.try_acquire_run_lease().unwrap().unwrap();
            send(
                &mut writer,
                json!({"type":"send_recovered","itemId":saved[0]["id"].clone(),"id":"blocked"}),
            )
            .await;
            let blocked = wait_for(&mut reader, "id", "blocked").await;
            assert_eq!(blocked["success"], false);
            assert!(blocked["error"]
                .as_str()
                .unwrap()
                .contains("another process"));
            assert_eq!(std::fs::read(&path).unwrap(), before);
            send(&mut writer, json!({"type":"get_state","id":"still-saved"})).await;
            let after = wait_for(&mut reader, "id", "still-saved").await;
            assert_eq!(after["data"]["recoveredInputs"], saved);
            drop(lease);

            send(
                &mut writer,
                json!({"type":"send_recovered","itemId":saved[0]["id"].clone()}),
            )
            .await;
            assert_eq!(
                wait_for(&mut reader, "type", "runFinished").await["status"],
                "completed"
            );
            send(&mut writer, json!({"type":"remove_recovered","itemId":saved[1]["id"].clone(),"mode":"followUp","id":"remove"})).await;
            assert_eq!(
                wait_for(&mut reader, "id", "remove").await["data"]["removed"],
                true
            );
        }
        drop(writer);
        tokio::time::timeout(std::time::Duration::from_secs(5), task)
            .await
            .unwrap()
            .unwrap();
    }
    let requests = server.requests.lock().await;
    assert_eq!(requests.len(), 3);
    assert!(!requests[1].to_string().contains("saved steer"));
    assert!(requests[2].to_string().contains("saved steer"));
    assert!(!requests[2].to_string().contains("saved follow-up"));
    let end = std::fs::read_to_string(path).unwrap();
    assert_eq!(end.matches("saved steer").count(), 1);
    assert!(!end.contains("saved follow-up"));
}

#[tokio::test]
async fn e2e_steer_and_followup_queues_and_skip_pairing() {
    let (base, agent_dir, ws) = new_temp_env("steer_followup");
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![
            (
                "tc_keep",
                "write",
                json!({ "file_path": "first.txt", "content": "one" }),
            ),
            (
                "tc_skip",
                "write",
                json!({ "file_path": "second.txt", "content": "two" }),
            ),
        ]),
        openai_chat_text_sse("Steered turn done"),
        openai_chat_text_sse("FollowUp turn done"),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );

    let mgr = SessionManager::create_in_memory(&ws, "oai", "m", ThinkingLevel::Off, None).unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));

    let handle = ActiveRunHandle::new("r1".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());

    // Queue steering before the run starts. The runner checks this after the first tool
    // finishes, so the assertion no longer races with a fast in-memory write tool.
    {
        let mut mgr = session_arc.lock().await;
        handle
            .enqueue_input(
                &mut mgr,
                QueuedInput {
                    id: "s1".to_string(),
                    text: "Stop after first file!".to_string(),
                    images: vec![],
                    mode: "steer".to_string(),
                    created_at: Utc::now().timestamp_millis(),
                },
            )
            .unwrap();
        handle
            .enqueue_input(
                &mut mgr,
                QueuedInput {
                    id: "f1".to_string(),
                    text: "Now summarize".to_string(),
                    images: vec![],
                    mode: "followUp".to_string(),
                    created_at: Utc::now().timestamp_millis(),
                },
            )
            .unwrap();
    }

    let (tx, mut rx) = mpsc::unbounded_channel();
    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid,
        "r1".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "write both files".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle.clone(),
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut texts = Vec::new();
    let mut skipped = 0;
    while let Some(ev) = recv_ev(&mut rx).await {
        match ev {
            AgentStreamEvent::TextDelta { delta, .. } => texts.push(delta),
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                is_error,
                duration_ms,
                result,
                ..
            } if tool_call_id == "tc_skip" => {
                assert!(is_error);
                assert_eq!(duration_ms, 0);
                let details = result.details.unwrap();
                assert_eq!(details["status"], "skipped");
                assert_eq!(details["skipReason"], "queuedUserMessage");
                skipped += 1;
            }
            AgentStreamEvent::RunFinished { status, .. } => {
                assert_eq!(status, "completed");
                break;
            }
            _ => {}
        }
    }

    assert_eq!(skipped, 1);
    assert!(ws.join("first.txt").is_file());
    assert!(
        !ws.join("second.txt").exists(),
        "second tool call should be skipped on steer"
    );
    let combined = texts.join("|");
    assert!(combined.contains("Steered turn done"));
    assert!(combined.contains("FollowUp turn done"));

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_abort_and_overflow_compaction_recovery() {
    // 1. Mid-stream Abort
    let (base, agent_dir, ws) = new_temp_env("abort_compact");
    let abort_srv = MockServer::start(vec![MockHttpReply::Sse {
        chunks: vec![
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Partial chunk\"}}]}\n\n"
                .to_string(),
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Never sent\"}}]}\n\n"
                .to_string(),
        ],
        delay_per_chunk_ms: 400,
    }])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &abort_srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );

    let mgr = SessionManager::create_in_memory(&ws, "oai", "m", ThinkingLevel::Off, None).unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_abort".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();
    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_abort".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "stream slow".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle.clone(),
        AgentRunOptions {
            agent_dir_override: Some(agent_dir.clone()),
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut aborted_status = String::new();
    while let Some(ev) = recv_ev(&mut rx).await {
        match ev {
            AgentStreamEvent::TextDelta { .. } => handle.cancel.cancel(),
            AgentStreamEvent::RunFinished { status, .. } => {
                aborted_status = status;
                break;
            }
            _ => {}
        }
    }
    assert_eq!(aborted_status, "aborted");
    {
        let mgr_locked = session_arc.lock().await;
        let has_aborted_msg = mgr_locked.entries.iter().any(|e| {
            matches!(
                &e.payload,
                SessionPayload::Message {
                    message: AgentMessage::Assistant {
                        stop_reason: Some(StopReason::Aborted),
                        ..
                    }
                }
            )
        });
        assert!(
            has_aborted_msg,
            "Partial aborted assistant message must be persisted"
        );
    }

    // 2. Context overflow error recovery via emergency compaction (history + split-turn prefix)
    let ov_srv = MockServer::start(vec![
        MockHttpReply::Error {
            status: 400,
            body: "{\"error\":{\"message\":\"maximum context length exceeded\"}}".to_string(),
        },
        openai_chat_text_sse("Recovered after compaction"),
    ])
    .await;
    let emergency_summary_srv =
        MockServer::start(vec![openai_chat_text_sse("Emergency summary of history")]).await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &ov_srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );
    let models_path = PiPaths::resolve_with_dir(Some(&agent_dir)).models_path();
    let mut models = load_models_config(&models_path).unwrap();
    models.providers.get_mut("oai").unwrap().models[0].compaction_keep_recent_tokens =
        std::num::NonZeroU32::new(14);
    let mut summary_provider = models.providers.get("oai").unwrap().clone();
    summary_provider.name = Some("Emergency summary".into());
    summary_provider.base_url = emergency_summary_srv.base_url.clone();
    summary_provider.models[0].id = "summary-m".into();
    summary_provider.models[0].name = Some("summary-m".into());
    models.providers.insert("summary".into(), summary_provider);
    save_models_config(&models_path, &models).unwrap();
    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    let mut auth = AuthStore::load(&paths.auth_path()).unwrap();
    auth.entries.insert(
        "summary".into(),
        AuthCredential::ApiKey {
            key: "emergency-summary-secret".into(),
        },
    );
    auth.save(&paths.auth_path()).unwrap();
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            compaction: Some(CompactionSettings {
                model_provider: Some("summary".into()),
                model_id: Some("summary-m".into()),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();

    let mut mgr2 =
        SessionManager::create_in_memory(&ws, "oai", "m", ThinkingLevel::Off, None).unwrap();
    let mut last_historical_reply = String::new();
    for i in 0..8 {
        mgr2.append_payload(SessionPayload::Message {
            message: AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: format!("Historical user turn {i} {}", "x".repeat(400)),
                }],
                timestamp: 100 + i,
            },
        })
        .unwrap();
        last_historical_reply = mgr2
            .append_payload(SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![pragent_lib::llm::AssistantContentPart::Text {
                        text: format!("Historical reply {i} {}", "y".repeat(400)),
                    }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "oai".to_string(),
                    model: "m".to_string(),
                    usage: None,
                    stop_reason: Some(StopReason::Stop),
                    error_message: None,
                    timestamp: 200 + i,
                },
            })
            .unwrap()
            .id;
    }
    let sid2 = mgr2.header.id.clone();
    let s_arc2 = Arc::new(tokio::sync::Mutex::new(mgr2));
    state.sessions.insert(sid2.clone(), Arc::clone(&s_arc2));
    let handle2 = ActiveRunHandle::new("r_ov".to_string());
    state.active_runs.insert(sid2.clone(), handle2.clone());
    let (tx2, mut rx2) = mpsc::unbounded_channel();
    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&s_arc2),
        sid2,
        "r_ov".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "continue now".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle2,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir.clone()),
            api_key_override: Some("session-only-override".into()),
            api_key_override_provider: Some("oai".into()),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx2),
    ));

    let mut retained_entry = None;
    let mut final_text = String::new();
    while let Some(ev) = recv_ev(&mut rx2).await {
        match ev {
            AgentStreamEvent::CompactionEnd {
                first_kept_entry_id,
                context_stats,
                ..
            } => {
                let stats = context_stats.expect("超限重试压缩成功后应立即返回新统计");
                assert_eq!(stats.context_window, 128_000);
                assert_eq!(stats.compaction_count, 1);
                assert!(stats.estimated_tokens > stats.system_tokens);
                retained_entry = Some(first_kept_entry_id);
            }
            AgentStreamEvent::TextDelta { delta, .. } => final_text.push_str(&delta),
            AgentStreamEvent::RunFinished { status, error, .. } => {
                assert_eq!(status, "completed", "error: {error:?}");
                break;
            }
            _ => {}
        }
    }
    assert_eq!(retained_entry, Some(last_historical_reply));
    assert_eq!(final_text, "Recovered after compaction");
    let chat_requests = ov_srv.requests.lock().await;
    let chat_auth = ov_srv.authorizations.lock().await;
    assert_eq!(chat_requests.len(), 2);
    assert_eq!(chat_requests[0]["model"], "m");
    assert_eq!(
        chat_auth[0].as_deref(),
        Some("Bearer session-only-override")
    );
    assert_eq!(chat_requests[1]["model"], "m");
    assert_eq!(
        chat_auth[1].as_deref(),
        Some("Bearer session-only-override")
    );
    let summary_requests = emergency_summary_srv.requests.lock().await;
    let summary_auth = emergency_summary_srv.authorizations.lock().await;
    assert_eq!(summary_requests.len(), 1);
    let prompt = summary_requests[0]["messages"].to_string();
    assert!(prompt.contains("Historical user turn 0"));
    assert!(prompt.contains("Historical user turn 7"));
    assert!(!prompt.contains("Historical reply 7"));
    for (request, auth) in summary_requests.iter().zip(summary_auth.iter()) {
        assert_eq!(request["model"], "summary-m");
        assert_eq!(auth.as_deref(), Some("Bearer emergency-summary-secret"));
    }

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_auto_compaction_keeps_task_across_tool_rounds() {
    check_mid_turn_compaction(false).await;
}

#[tokio::test]
async fn e2e_emergency_compaction_keeps_task_across_tool_rounds() {
    check_mid_turn_compaction(true).await;
}

async fn check_mid_turn_compaction(overflow: bool) {
    const TASK: &str = "核对三份样本的差异，列出缺项。只读，未经确认不要修改文件。";
    let (base, agent_dir, ws) = new_temp_env("mid_turn_compaction");
    let mut replies = Vec::new();
    for (idx, name) in ["alpha", "beta", "gamma"].iter().enumerate() {
        std::fs::write(ws.join(name), format!("{name}-evidence\n").repeat(600)).unwrap();
        replies.push(openai_chat_tool_sse(vec![(
            name,
            "read",
            json!({"file_path": name}),
        )]));
        if overflow {
            // 第一轮只有任务正文和未消费的 alpha 工具组，不注入伪造的 400；
            // 从 beta 起连续触发溢出压缩，验证连续压缩时仍保留任务且不重复。
            if idx >= 1 {
                replies.push(MockHttpReply::Error {
                    status: 400,
                    body: json!({"error":{"message":"maximum context length exceeded"}})
                        .to_string(),
                });
                // 摘要故意漏掉任务与限制，不能靠摘要模型恰好复述用户原话。
                replies.push(openai_chat_text_sse(&format!(
                    "Checkpoint after reading {name}."
                )));
            }
        } else {
            // auto 模式每轮都会尝试压缩：alpha 轮只能替换短任务，候选会变大并被拒绝；
            // beta 与 gamma 轮可替换上一轮工具结果，应成功提交两次。
            replies.push(openai_chat_text_sse(&format!(
                "Checkpoint after reading {name}."
            )));
        }
    }
    replies.push(openai_chat_text_sse("Done"));
    let server = MockServer::start(replies).await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );
    save_settings(
        &PiPaths::resolve_with_dir(Some(&agent_dir)).global_settings_path(),
        &PiSettings {
            compaction: Some(CompactionSettings {
                threshold_percent: Some(if overflow { 99 } else { 1 }),
                keep_recent_tokens: Some(32),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();
    let mgr = SessionManager::create_in_memory(&ws, "oai", "m", ThinkingLevel::Off, None).unwrap();
    let sid = mgr.header.id.clone();
    let mgr_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    let state = Arc::new(AppRuntimeState::new());
    let handle = ActiveRunHandle::new("mid-turn".into());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();
    let run = tokio::spawn(start_agent_run_with_sink(
        state,
        Arc::clone(&mgr_arc),
        sid,
        handle.run_id.clone(),
        AgentMessage::User {
            content: vec![UserContentPart::Text { text: TASK.into() }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            auto_title: false,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));
    let mut commits = 0;
    let mut rejected = 0;
    while let Some(event) = recv_ev(&mut rx).await {
        match event {
            AgentStreamEvent::CompactionEnd { entry_id, .. } if !entry_id.is_empty() => {
                commits += 1
            }
            AgentStreamEvent::CompactionEnd { .. } => rejected += 1,
            AgentStreamEvent::RunFinished { status, error, .. } => {
                assert_eq!(status, "completed", "{error:?}");
                break;
            }
            _ => {}
        }
    }
    run.await.unwrap();
    assert_eq!(commits, 2);
    assert_eq!(rejected, usize::from(!overflow));
    let requests = server.requests.lock().await;
    if overflow {
        assert_eq!(requests.len(), 8);
        assert_eq!(requests[1]["messages"].to_string().matches(TASK).count(), 1);
        assert!(requests[1]["messages"]
            .to_string()
            .contains("alpha-evidence"));
        for (req_idx, name) in [(4, "beta"), (7, "gamma")] {
            let body = requests[req_idx]["messages"].to_string();
            assert!(body.contains(&format!("Checkpoint after reading {name}.")));
            assert!(body.contains(&format!("{name}-evidence")));
            assert_eq!(
                body.matches(TASK).count(),
                1,
                "第 {req_idx} 号请求丢失或重复了任务"
            );
            assert!(!body.contains("alpha-evidence"));
            if name == "gamma" {
                assert!(!body.contains("beta-evidence"));
            }
        }
    } else {
        assert_eq!(requests.len(), 7);
        // alpha 轮被拒绝后，原始任务与 alpha 工具结果应原样保留。
        let after_rejected = requests[2]["messages"].to_string();
        assert_eq!(after_rejected.matches(TASK).count(), 1);
        assert!(after_rejected.contains("alpha-evidence"));
        assert!(!after_rejected.contains("Checkpoint after reading alpha."));
        for (req_idx, name) in [(4, "beta"), (6, "gamma")] {
            let body = requests[req_idx]["messages"].to_string();
            assert!(body.contains(&format!("Checkpoint after reading {name}.")));
            assert!(body.contains(&format!("{name}-evidence")));
            assert_eq!(
                body.matches(TASK).count(),
                1,
                "第 {req_idx} 号请求丢失或重复了任务"
            );
            assert!(!body.contains("alpha-evidence"));
            if name == "gamma" {
                assert!(!body.contains("beta-evidence"));
            }
        }
    }
    drop(requests);
    let final_mgr = mgr_arc.lock().await;
    assert_eq!(
        final_mgr
            .entries
            .iter()
            .filter(|e| matches!(e.payload, SessionPayload::Compaction { .. }))
            .count(),
        2
    );
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_skill_catalog_reads_and_compaction_are_task_scoped() {
    let (base, _, ws) = new_temp_env("skill_compaction");
    let agent_dir = ws.join("agent");
    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    for i in 0..46 {
        let name = if i == 45 {
            "zz-audit".into()
        } else {
            format!("case-{i:02}")
        };
        let folder = paths.global_skills_dir().join(&name);
        std::fs::create_dir_all(&folder).unwrap();
        let body = if i == 45 {
            "KEEP_AUDIT_RULE\n".to_owned() + &"evidence\n".repeat(480)
        } else {
            String::new()
        };
        std::fs::write(
            folder.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: Review changes\n---\n{body}"),
        )
        .unwrap();
    }
    let file = paths.global_skills_dir().join("zz-audit/SKILL.md");
    std::fs::write(ws.join("latest.txt"), "LATEST_RESULT\n".repeat(200)).unwrap();
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![("skill1", "read", json!({"file_path":file}))]),
        openai_chat_tool_sse(vec![("skill2", "read", json!({"file_path":file}))]),
        openai_chat_tool_sse(vec![("latest", "read", json!({"file_path":"latest.txt"}))]),
        MockHttpReply::Error {
            status: 400,
            body: json!({"error":{"message":"maximum context length exceeded"}}).to_string(),
        },
        openai_chat_text_sse("Checkpoint without skill names."),
        openai_chat_text_sse("Done"),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            compaction: Some(CompactionSettings {
                keep_recent_tokens: Some(32),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();
    let mgr = SessionManager::create_in_memory(&ws, "oai", "m", ThinkingLevel::Off, None).unwrap();
    let sid = mgr.header.id.clone();
    let mgr = Arc::new(tokio::sync::Mutex::new(mgr));
    let state = Arc::new(AppRuntimeState::new());
    let handle = ActiveRunHandle::new("skill-test".into());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();
    let run = tokio::spawn(start_agent_run_with_sink(
        state,
        Arc::clone(&mgr),
        sid,
        handle.run_id.clone(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Use the skill \"zz-audit\" for this review".into(),
            }],
            timestamp: 1,
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            auto_title: false,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));
    while let Some(event) = recv_ev(&mut rx).await {
        if let AgentStreamEvent::RunFinished { status, error, .. } = event {
            assert_eq!(status, "completed", "{error:?}");
            break;
        }
    }
    run.await.unwrap();
    let requests = server.requests.lock().await;
    assert_eq!(requests.len(), 6);
    let messages = |i: usize| requests[i]["messages"].to_string();
    assert!(!messages(0).contains("KEEP_AUDIT_RULE"));
    assert_eq!(messages(1).matches("KEEP_AUDIT_RULE").count(), 1);
    assert_eq!(messages(2).matches("KEEP_AUDIT_RULE").count(), 1);
    assert!(messages(2).contains("skill2") && messages(2).contains("unchanged"));
    assert!(
        messages(0).contains("<name>zz-audit</name>") && messages(0).contains("skills omitted")
    );
    assert!(
        messages(5).contains("LATEST_RESULT") && messages(5).contains("<skills-at-compaction>")
    );
    let mgr = mgr.lock().await;
    assert_eq!(mgr.entries.iter().filter(|e| matches!(&e.payload, SessionPayload::Message { message: AgentMessage::ToolResult {content, ..} } if matches!(&content[..], [ToolResultContentPart::Text {text}] if text.contains("KEEP_AUDIT_RULE")))).count(),2);
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_compaction_paused_goal_does_not_loop_on_invalid_updates() {
    let (base, agent_dir, ws) = new_temp_env("compaction_paused_goal");
    let mut replies = vec![openai_chat_text_sse("Historical checkpoint.")];
    // 查询本身会成功，但不能让同一缺参更新获得无限次重试。
    for i in 0..8 {
        replies.push(openai_chat_tool_sse(vec![(
            &format!("update-{i}"),
            "update_goal",
            json!({"action":"resume"}),
        )]));
        replies.push(openai_chat_tool_sse(vec![(
            &format!("get-{i}"),
            "get_goal",
            json!({}),
        )]));
    }
    replies.push(openai_chat_text_sse("Unexpected continuation"));
    let server = MockServer::start(replies).await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );
    save_settings(
        &PiPaths::resolve_with_dir(Some(&agent_dir)).global_settings_path(),
        &PiSettings {
            compaction: Some(CompactionSettings {
                keep_recent_tokens: Some(32),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();
    let mut mgr =
        SessionManager::create_in_memory(&ws, "oai", "m", ThinkingLevel::Off, None).unwrap();
    let active = human_goal_action(None, "set", Some("Previous goal"), Some(5), 5).unwrap();
    let paused = human_goal_action(active.as_ref(), "pause", None, None, 5)
        .unwrap()
        .unwrap();
    mgr.append_payload(SessionPayload::GoalUpdate { goal: active })
        .unwrap();
    for text in [
        "old evidence ".repeat(800),
        "<goal_continue round=\"1\">STALE_CONTINUATION</goal_continue>".into(),
        "<background_job_completed job_id=\"test\">BUILD_OK</background_job_completed>".into(),
    ] {
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::User {
                content: vec![UserContentPart::Text { text }],
                timestamp: 1,
            },
        })
        .unwrap();
    }
    mgr.append_payload(SessionPayload::Message {
        message: AgentMessage::Assistant {
            content: vec![AssistantContentPart::Text {
                text: "retained reply ".repeat(24),
            }],
            api: ApiProtocol::OpenaiCompletions,
            provider: "oai".into(),
            model: "m".into(),
            usage: Some(pragent_lib::llm::TokenUsage {
                input: 120_000,
                total_tokens: 120_000,
                ..Default::default()
            }),
            stop_reason: Some(StopReason::Stop),
            error_message: None,
            timestamp: 2,
        },
    })
    .unwrap();
    mgr.append_payload(SessionPayload::GoalUpdate {
        goal: Some(paused.clone()),
    })
    .unwrap();
    let sid = mgr.header.id.clone();
    let mgr = Arc::new(tokio::sync::Mutex::new(mgr));
    let state = Arc::new(AppRuntimeState::new());
    let handle = ActiveRunHandle::new("paused-goal".into());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();
    let run = tokio::spawn(start_agent_run_with_sink(
        state,
        Arc::clone(&mgr),
        sid,
        handle.run_id.clone(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Inspect only, do not resume.".into(),
            }],
            timestamp: 3,
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            auto_title: false,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));
    let (status, error) = loop {
        if let AgentStreamEvent::RunFinished { status, error, .. } =
            recv_ev(&mut rx).await.expect("run finished")
        {
            break (status, error);
        }
    };
    run.await.unwrap();
    let requests = server.requests.lock().await;
    let transcript = requests[0]["messages"].to_string();
    let first = requests[1]["messages"].to_string();
    assert!(transcript.contains("old evidence") && first.contains("Historical checkpoint."));
    assert!(!transcript.contains("STALE_CONTINUATION"));
    assert!(
        transcript.contains("Runtime notice: <background_job_completed")
            && transcript.contains("BUILD_OK")
    );
    assert!(first.contains("Inspect only, do not resume."));
    assert!(!first.contains("Keep working persistently"));
    assert!(
        first.contains(&paused.goal_id) && first.contains(&format!("revision={}", paused.revision))
    );
    assert_eq!(status, "error", "{error:?}");
    assert!(error.unwrap().contains("update_goal"));
    assert!(requests[2]["messages"]
        .to_string()
        .contains("Invalid update_goal"));
    let mgr = mgr.lock().await;
    assert_eq!(mgr.active_goal_state(), Some(paused));
    let results = mgr
        .entries
        .iter()
        .filter(|e| {
            matches!(
                &e.payload,
                SessionPayload::Message {
                    message: AgentMessage::ToolResult { .. }
                }
            )
        })
        .count();
    assert_eq!(results, requests.len() - 1);
    assert_eq!(results, 7, "四次无效更新，期间允许三次状态查询");
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_auto_compaction_unifies_split_turn_once_across_rpc_prompts() {
    check_split_turn_compaction(ApiProtocol::OpenaiCompletions).await;
}

#[tokio::test]
async fn e2e_compaction_ignores_stale_responses_cache_across_rpc_prompts() {
    check_split_turn_compaction(ApiProtocol::OpenaiResponses).await;
}

async fn check_split_turn_compaction(api: ApiProtocol) {
    const CHAT: &str = "GPT-6.2-Sol";
    const SUMMARY: &str = "DeepSeek-V4.1-Flash";
    let (base, agent_dir, ws) = new_temp_env("single_compaction");
    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    // 回放压缩后仍命中旧前缀的 Responses 用量，连续多轮不应再次摘要。
    let responses = api == ApiProtocol::OpenaiResponses;
    let chat_reply = |_| {
        if !responses {
            return openai_chat_text_sse("continued");
        }
        let added =
            json!({"type":"response.output_item.added","item":{"id":"msg_1","type":"message"}});
        let text =
            json!({"type":"response.output_text.delta","item_id":"msg_1","delta":"continued"});
        let done = json!({"type":"response.completed","response":{"usage":{
            "input_tokens":273_834, "output_tokens":42,
            "input_tokens_details":{"cached_tokens":272_952}, "total_tokens":273_876
        }}});
        MockHttpReply::Sse {
            chunks: vec![
                format!("event: response.output_item.added\ndata: {added}\n\n"),
                format!("event: response.output_text.delta\ndata: {text}\n\n"),
                format!("event: response.completed\ndata: {done}\n\n"),
            ],
            delay_per_chunk_ms: 0,
        }
    };
    let chat = MockServer::start((0..5).map(chat_reply).collect()).await;
    let checkpoint = "Unified checkpoint with completed steps and pending work, including the latest user request.";
    let delta = json!({"choices":[{"index":0,"delta":{"content":format!("{checkpoint}\nunfinished-line")}}]});
    let end = json!({"choices":[{"index":0,"delta":{},"finish_reason":"length"}]});
    let summary = MockServer::start(vec![
        MockHttpReply::Sse {
            chunks: vec![
                format!("data: {delta}\n\n"),
                format!("data: {end}\n\n"),
                "data: [DONE]\n\n".into(),
            ],
            delay_per_chunk_ms: 0,
        },
        openai_chat_text_sse("unexpected second request"),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &chat.base_url,
        ApiProtocol::OpenaiCompletions,
        CHAT,
        272_000,
    );
    let mut models = load_models_config(&paths.models_path()).unwrap();
    let provider = models.providers.get_mut("oai").unwrap();
    provider.models[0].max_tokens = Some(128_000);
    let mut dedicated = provider.clone();
    provider.api = Some(api);
    provider.models[0].api = Some(api);
    dedicated.base_url = summary.base_url.clone();
    dedicated.models[0].id = SUMMARY.into();
    dedicated.models[0].name = Some(SUMMARY.into());
    dedicated.models[0].context_window = Some(500_000);
    models.providers.insert("summary".into(), dedicated);
    save_models_config(&paths.models_path(), &models).unwrap();
    let mut auth = AuthStore::load(&paths.auth_path()).unwrap();
    auth.entries.insert(
        "summary".into(),
        AuthCredential::ApiKey {
            key: "summary-test-key".into(),
        },
    );
    auth.save(&paths.auth_path()).unwrap();
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            compaction: Some(CompactionSettings {
                threshold_percent: Some(90),
                model_provider: Some("summary".into()),
                model_id: Some(SUMMARY.into()),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();
    let mut mgr =
        SessionManager::create_in_memory(&ws, "oai", CHAT, ThinkingLevel::Off, None).unwrap();
    // 模拟历史、被切开的当前轮以及必须保留的 20K 近期内容。
    for i in 0..=8 {
        let text = if i == 8 {
            "split-turn-prefix".to_owned()
        } else {
            format!("old-history-{i} {}", "x".repeat(30_000))
        };
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::User {
                content: vec![UserContentPart::Text { text }],
                timestamp: i,
            },
        })
        .unwrap();
    }
    // 超窗时仍有可折叠的旧工具结果，不能让折叠后的本地估算取消摘要。
    if responses {
        for message in [
            AgentMessage::Assistant {
                content: vec![AssistantContentPart::ToolCall {
                    id: "old-read".into(),
                    name: "read".into(),
                    arguments: json!({"file_path": "old.txt"}),
                }],
                api,
                provider: "oai".into(),
                model: CHAT.into(),
                usage: None,
                stop_reason: None,
                error_message: None,
                timestamp: 8,
            },
            AgentMessage::ToolResult {
                tool_call_id: "old-read".into(),
                tool_name: "read".into(),
                content: vec![ToolResultContentPart::Text {
                    text: "evidence".repeat(1_500),
                }],
                is_error: false,
                details: None,
                timestamp: 8,
            },
        ] {
            mgr.append_payload(SessionPayload::Message { message })
                .unwrap();
        }
    }
    let total_tokens = if responses { 312_700 } else { 247_271 };
    let kept = mgr
        .append_payload(SessionPayload::Message {
            message: AgentMessage::Assistant {
                content: vec![AssistantContentPart::Text {
                    text: format!("retained-reply {}", "y".repeat(80_000)),
                }],
                api: ApiProtocol::OpenaiCompletions,
                provider: "oai".into(),
                model: CHAT.into(),
                usage: Some(pragent_lib::llm::TokenUsage {
                    input: total_tokens - 20_000,
                    output: 20_000,
                    total_tokens,
                    ..Default::default()
                }),
                stop_reason: Some(StopReason::Stop),
                error_message: None,
                timestamp: 9,
            },
        })
        .unwrap()
        .id;
    let (mut writer, server_rx) = tokio::io::duplex(64 * 1024);
    let (server_tx, client_rx) = tokio::io::duplex(64 * 1024);
    let rpc = tokio::spawn(run_rpc_io(
        server_rx,
        server_tx,
        mgr,
        AgentRunOptions::default(),
        Some(agent_dir),
    ));
    let mut reader = BufReader::new(client_rx).lines();
    let mut commits = 0;
    let mut cache_key = String::new();
    let mut live_updates = 0;
    for i in 0..5 {
        let cmd =
            json!({"type":"prompt","id":format!("turn-{i}"),"message":format!("continue-{i}")});
        writer
            .write_all(format!("{cmd}\n").as_bytes())
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            loop {
                let line = reader.next_line().await.unwrap().unwrap();
                let event: Value = serde_json::from_str(&line).unwrap();
                if event["type"] == "compactionEnd" {
                    commits += 1;
                    assert_eq!(i, 0);
                    assert_eq!(event["firstKeptEntryId"], kept);
                    let before = event["tokensBefore"].as_u64().unwrap();
                    assert!(before >= total_tokens);
                    let stats = &event["contextStats"];
                    // 分母必须用对话模型的窗口，不能用独立摘要模型的 500k 窗口。
                    assert_eq!(stats["contextWindow"], 272_000);
                    assert_eq!(stats["compactionCount"], 1);
                    let after = stats["estimatedTokens"].as_u64().unwrap();
                    assert!(after > 0 && after < before);
                    assert_eq!(stats["uncachedInputTokens"], 0);
                    cache_key = event["entryId"].as_str().unwrap().to_owned();
                }
                if event["type"] == "messageEnd" {
                    live_updates += 1;
                    if !responses {
                        assert!(event.get("contextTokens").is_none());
                        continue;
                    }
                    assert_eq!(event["usage"]["totalTokens"], 273_876);
                    assert!(
                        event["contextTokens"]
                            .as_u64()
                            .is_some_and(|n| (20_000..100_000).contains(&n)),
                        "{event}"
                    );
                }
                if event["type"] == "runFinished" {
                    assert_eq!(event["status"], "completed", "{event}");
                    break;
                }
            }
        })
        .await
        .unwrap();
    }
    drop(writer);
    rpc.await.unwrap().unwrap();
    assert_eq!(commits, 1);
    assert_eq!(live_updates, 5);
    let requests = summary.requests.lock().await;
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["model"], SUMMARY);
    assert_eq!(requests[0]["max_tokens"], 8192);
    let prompt = requests[0]["messages"].to_string();
    assert!(prompt.contains("old-history-0") && prompt.contains("split-turn-prefix"));
    assert!(!prompt.contains("retained-reply"));
    let chats = chat.requests.lock().await;
    assert_eq!(chats.len(), 5);
    for (i, request) in chats.iter().enumerate() {
        assert_eq!(request["model"], CHAT);
        if responses {
            let key = request["prompt_cache_key"].as_str().unwrap();
            assert!(key.ends_with(&cache_key));
            assert_eq!(key, chats[0]["prompt_cache_key"]);
        }
        let messages = request[if responses { "input" } else { "messages" }].to_string();
        assert!(messages.contains(checkpoint) && messages.contains("retained-reply"));
        assert!(messages.contains(&format!("continue-{i}")));
        assert!(!messages.contains("old-history-") && !messages.contains("split-turn-prefix"));
        assert!(!messages.contains("unfinished-line"));
    }
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_model_retention_controls_automatic_and_manual_rpc_compaction() {
    let (base, agent_dir, ws) = new_temp_env("model_compaction");
    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));

    for mode in ["compact", "prompt", "overflow"] {
        save_settings(
            &paths.global_settings_path(),
            &PiSettings {
                compaction: Some(CompactionSettings {
                    threshold_percent: Some(if mode == "overflow" { 99 } else { 1 }),
                    keep_recent_tokens: Some(1_600),
                    model_provider: Some("summary".into()),
                    model_id: Some("summary-m".into()),
                }),
                ..Default::default()
            },
        )
        .unwrap();
        let chat_replies = match mode {
            "prompt" => vec![openai_chat_text_sse("Work continued")],
            "overflow" => vec![
                MockHttpReply::Error {
                    status: 400,
                    body: "{\"error\":{\"message\":\"maximum context length exceeded\"}}"
                        .to_string(),
                },
                openai_chat_text_sse("Recovered after emergency compaction"),
            ],
            _ => Vec::new(),
        };
        let server = MockServer::start(chat_replies).await;
        let summary_server = MockServer::start(vec![openai_chat_text_sse("History summary")]).await;
        write_mock_provider_config(
            &agent_dir,
            "oai",
            &server.base_url,
            ApiProtocol::OpenaiCompletions,
            "m",
            // 完整系统提示与默认工具定义约占 9.9k tokens，加上 4096 输出预算需 16k 窗口才可发送；
            // 溢出场景仍使用 128k 避免先触发自动压缩。
            if mode == "overflow" { 128_000 } else { 16_000 },
        );
        let mut config = load_models_config(&paths.models_path()).unwrap();
        config.providers.get_mut("oai").unwrap().models[0].compaction_keep_recent_tokens =
            std::num::NonZeroU32::new(18);
        let mut summary_provider = config.providers.get("oai").unwrap().clone();
        summary_provider.name = Some("Summary".into());
        summary_provider.base_url = summary_server.base_url.clone();
        summary_provider.models[0].id = "summary-m".into();
        summary_provider.models[0].name = Some("summary-m".into());
        summary_provider.models[0].compaction_keep_recent_tokens = None;
        config.providers.insert("summary".into(), summary_provider);
        save_models_config(&paths.models_path(), &config).unwrap();
        let auth_path = paths.auth_path();
        let mut auth = AuthStore::load(&auth_path).unwrap();
        auth.entries.insert(
            "summary".into(),
            AuthCredential::ApiKey {
                key: "summary-only-secret".into(),
            },
        );
        auth.save(&auth_path).unwrap();

        let mut mgr =
            SessionManager::create_in_memory(&ws, "oai", "m", ThinkingLevel::Off, None).unwrap();
        let mut expected = String::new();
        for marker in ["oldest", "older", "recent"] {
            expected = mgr
                .append_payload(SessionPayload::Message {
                    message: AgentMessage::User {
                        content: vec![UserContentPart::Text {
                            text: format!("{marker} {}", "x".repeat(400)),
                        }],
                        timestamp: Utc::now().timestamp_millis(),
                    },
                })
                .unwrap()
                .id;
            // 手动 /compact 发生在正常终答之后，不能依赖下一条用户消息来切分历史。
            if marker != "recent" || mode == "compact" {
                mgr.append_payload(SessionPayload::Message {
                    message: AgentMessage::Assistant {
                        content: vec![AssistantContentPart::Text { text: "ack".into() }],
                        api: ApiProtocol::OpenaiCompletions,
                        provider: "oai".into(),
                        model: "m".into(),
                        usage: None,
                        stop_reason: Some(StopReason::Stop),
                        error_message: None,
                        timestamp: Utc::now().timestamp_millis(),
                    },
                })
                .unwrap();
            }
        }
        let (mut writer, server_rx) = tokio::io::duplex(64 * 1024);
        let (server_tx, client_rx) = tokio::io::duplex(64 * 1024);
        let rpc = tokio::spawn(run_rpc_io(
            server_rx,
            server_tx,
            mgr,
            AgentRunOptions {
                api_key_override: Some("session-only-override".into()),
                api_key_override_provider: Some("oai".into()),
                ..Default::default()
            },
            Some(agent_dir.clone()),
        ));
        writer
            .write_all(
                format!(
                    "{}\n",
                    json!({
                        "type": if mode == "overflow" { "prompt" } else { mode },
                        "id": mode,
                        "message": "continue after trigger",
                    })
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut reader = BufReader::new(client_rx).lines();
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            let mut saw_cut = false;
            while let Some(line) = reader.next_line().await.unwrap() {
                let event: Value = serde_json::from_str(&line).unwrap();
                if event["id"] == mode {
                    assert_eq!(event["success"], true, "{event}");
                    if mode == "compact" {
                        assert_eq!(event["data"]["firstKeptEntryId"], expected, "{event}");
                        return;
                    }
                }
                if event["type"] == "compactionEnd" {
                    assert_eq!(event["firstKeptEntryId"], expected, "{event}");
                    saw_cut = true;
                }
                if event["type"] == "runFinished" {
                    assert_eq!(event["status"], "completed", "{event}");
                    assert!(saw_cut);
                    return;
                }
            }
            panic!("RPC closed before confirming compaction ({mode})");
        })
        .await
        .unwrap();
        writer
            .write_all(b"{\"type\":\"get_state\",\"id\":\"state\"}\n")
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while let Some(line) = reader.next_line().await.unwrap() {
                let event: Value = serde_json::from_str(&line).unwrap();
                if event["id"] == "state" {
                    assert_eq!(event["success"], true, "{event}");
                    assert_eq!(event["data"]["model"]["provider"], "oai");
                    assert_eq!(event["data"]["model"]["id"], "m");
                    return;
                }
            }
            panic!("RPC closed before confirming active model");
        })
        .await
        .unwrap();
        drop(writer);
        rpc.await.unwrap().unwrap();
        let chat_requests = server.requests.lock().await;
        let chat_authorizations = server.authorizations.lock().await;
        let expected_chat_requests = match mode {
            "prompt" => 1,
            "overflow" => 2,
            _ => 0,
        };
        assert_eq!(chat_requests.len(), expected_chat_requests);
        assert_eq!(chat_authorizations.len(), expected_chat_requests);
        if mode == "overflow" {
            let original = chat_requests[0]["messages"].to_string();
            let retry = chat_requests[1]["messages"].to_string();
            assert!(original.contains("oldest ") && !original.contains("History summary"));
            assert!(!retry.contains("oldest ") && retry.contains("History summary"));
        }
        for (request, authorization) in chat_requests.iter().zip(chat_authorizations.iter()) {
            assert_eq!(request["model"], "m");
            assert_eq!(
                authorization.as_deref(),
                Some("Bearer session-only-override")
            );
        }
        let summary_requests = summary_server.requests.lock().await;
        let summary_authorizations = summary_server.authorizations.lock().await;
        assert_eq!(summary_requests.len(), 1, "compaction requests for {mode}");
        assert_eq!(summary_requests.len(), summary_authorizations.len());
        for (request, authorization) in summary_requests.iter().zip(summary_authorizations.iter()) {
            assert_eq!(request["model"], "summary-m");
            assert_eq!(authorization.as_deref(), Some("Bearer summary-only-secret"));
        }
    }
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_stale_provider_is_not_silently_replaced() {
    use pragent_lib::cli::{run_oneshot_headless, CliMode};

    let (base, agent_dir, ws) = new_temp_env("stale_provider");
    let server = MockServer::start(vec![openai_chat_text_sse("ok")]).await;
    write_mock_provider_config(
        &agent_dir,
        "available",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "catalog-model",
        128_000,
    );
    let options = AgentRunOptions {
        agent_dir_override: Some(agent_dir),
        ..Default::default()
    };
    let stale =
        SessionManager::create_in_memory(&ws, "removed", "old-model", ThinkingLevel::Off, None)
            .unwrap();
    assert_ne!(
        run_oneshot_headless(stale, options.clone(), "hi", CliMode::Print)
            .await
            .unwrap(),
        0
    );
    assert!(server.requests.lock().await.is_empty());

    let unlisted = SessionManager::create_in_memory(
        &ws,
        "available",
        "unlisted-model",
        ThinkingLevel::Off,
        None,
    )
    .unwrap();
    assert_eq!(
        run_oneshot_headless(unlisted, options, "hi", CliMode::Print)
            .await
            .unwrap(),
        0
    );
    assert_eq!(server.requests.lock().await[0]["model"], "unlisted-model");
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_permissions() {
    for mode in ["full", "confirm"] {
        check_computer_permissions(mode).await;
    }
}

#[cfg(windows)]
async fn check_computer_permissions(mode: &str) {
    let (base, agent_dir, workspace) = new_temp_env("computer_approval");
    // 缺图点击必须在审批前拒绝；用无效令牌读取控件验证逐次审批，不触碰真实窗口。
    let args = json!({"window": "expired"});
    let mut replies = vec![openai_chat_tool_sse(vec![(
        "missing",
        "computer_click",
        json!({"window": "expired", "x": 12, "y": 34}),
    )])];
    if mode == "confirm" {
        for id in ["first", "again", "last"] {
            replies.push(openai_chat_tool_sse(vec![(
                id,
                "computer_inspect",
                args.clone(),
            )]));
        }
    }
    replies.push(openai_chat_text_sse("Stopped."));
    let server = MockServer::start(replies).await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );
    // 本用例专门验证缺图点击拒绝与审批，模型必须支持视觉，避免被 text-only 前置校验抢先拒绝。
    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    let mut models = load_models_config(&paths.models_path()).unwrap();
    let model = &mut models.providers.get_mut("oai").unwrap().models[0];
    model.input = Some(vec!["text".to_string(), "image".to_string()]);
    model.extra.insert("desktopProfile".into(), json!("pixels"));
    save_models_config(&paths.models_path(), &models).unwrap();
    let mut manager =
        SessionManager::create_in_memory(&workspace, "oai", "m", ThinkingLevel::High, None)
            .unwrap();
    manager
        .append_payload(SessionPayload::Message {
            message: AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "prior-chat-marker".into(),
                }],
                timestamp: 1,
            },
        })
        .unwrap();
    let session_id = manager.header.id.clone();
    let session = Arc::new(tokio::sync::Mutex::new(manager));
    let handle = ActiveRunHandle::new("computer-approval".into());
    let state = Arc::new(AppRuntimeState::new());
    state.active_runs.insert(session_id.clone(), handle.clone());
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let channel = tauri::ipc::Channel::new(move |body| {
        let event: AgentStreamEvent = body.deserialize().unwrap();
        let _ = sender.send(event);
        Ok(())
    });
    let task = tokio::spawn(start_agent_run_with_sink(
        state,
        Arc::clone(&session),
        session_id,
        handle.run_id.clone(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: if mode == "full" {
                    "/computer Click the test window."
                } else {
                    "Click the test window."
                }
                .into(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle.clone(),
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            permission_mode_override: Some(mode.into()),
            ..Default::default()
        },
        EventSink::Tauri(channel),
    ));
    let mut approvals = Vec::new();
    let mut finished = Vec::new();
    while let Some(event) = recv_ev(&mut receiver).await {
        match event {
            AgentStreamEvent::ToolApprovalRequested {
                tool_call_id,
                tool_name,
                arguments,
                observation_id,
                ..
            } => {
                assert_eq!(mode, "confirm", "完全权限不应等待桌面审批");
                assert_eq!(tool_name, "computer_inspect", "缺图点击不应触发审批");
                assert!(observation_id.is_none());
                assert_eq!(arguments, args);
                let first = tool_call_id == "first";
                if !first {
                    session
                        .lock()
                        .await
                        .append_payload(SessionPayload::PlanModeChange { plan_mode: true })
                        .unwrap();
                }
                approvals.push(tool_call_id);
                let pending = handle.pending_tool_approval.lock().unwrap().take().unwrap();
                pending
                    .responder
                    .send(ToolApprovalDecision {
                        approved: first,
                        allow_for_session: false,
                        feedback: (!first).then(|| "Do not click again.".into()),
                    })
                    .unwrap();
            }
            AgentStreamEvent::ToolExecEnd {
                is_error,
                result,
                tool_call_id,
                ..
            } => {
                assert!(is_error);
                if tool_call_id == "missing" {
                    assert!(format!("{:?}", result.content).contains("computer_observe again"));
                } else if tool_call_id == "again" {
                    assert_eq!(result.details.unwrap()["status"], "denied");
                } else if tool_call_id == "last" {
                    assert!(format!("{:?}", result.content).contains("Blocked by Plan Mode"));
                }
                finished.push(tool_call_id);
            }
            AgentStreamEvent::RunFinished { status, .. } => {
                assert_eq!(status, "completed");
                break;
            }
            _ => {}
        }
    }
    task.await.unwrap();
    if mode == "confirm" {
        assert_eq!(finished, ["missing", "first", "again", "last"]);
    } else {
        assert_eq!(finished, ["missing"]);
    }
    let stored = session.lock().await.build_llm_context(&Default::default());
    assert_eq!(stored.thinking_level, ThinkingLevel::High);
    assert!(format!("{:?}", stored.llm_messages).contains("prior-chat-marker"));
    let requests = server.requests.lock().await;
    for (i, req) in requests.iter().take(4).enumerate() {
        let messages = req["messages"].to_string();
        if mode == "confirm" && i == 0 {
            assert!(messages.contains("prior-chat-marker"));
            assert_eq!(req["reasoning_effort"], "high");
            continue;
        }
        assert!(messages.contains("Computer Use capabilities"));
        assert!(messages.contains("Click the test window."));
        assert!(!messages.contains("/computer "));
        if mode == "full" || i == 1 {
            let tools = req["tools"].as_array().unwrap();
            let advertised: Vec<_> = tools
                .iter()
                .map(|t| t["function"]["name"].as_str().unwrap())
                .collect();
            for name in pragent_lib::tools::COMPUTER_TOOL_NAMES {
                assert!(advertised.contains(name), "missing tool {name}");
            }
            // 对齐 Codex：普通工具（bash/read 等）与桌面工具混用，不再被清空。
            assert!(advertised.contains(&"bash"));
            assert!(advertised.contains(&"cua_repl"));
            assert!(advertised.contains(&"computer_drag"));
        }
    }
    assert!(requests[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .any(|tool| tool["function"]["name"] == "computer_click"));
    if mode == "confirm" {
        assert_eq!(approvals, ["first", "again"]);
        assert!(requests[3]["messages"]
            .to_string()
            .contains("Do not click again."));
        assert!(!requests[3]["tools"].to_string().contains("computer_click"));
    }
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
fn set_computer_use(paths: &PiPaths, provider: &str, model_id: &str) {
    let settings = json!({"computerUse": {"modelProvider": provider, "modelId": model_id}});
    std::fs::write(paths.global_settings_path(), settings.to_string()).unwrap();
}

#[cfg(windows)]
fn write_computer_routes(agent_dir: &Path, chat_url: &str, desktop_url: &str, disabled: bool) {
    let paths = PiPaths::resolve_with_dir(Some(agent_dir));
    let models = json!({"providers": {
        "chat": {"baseUrl": chat_url, "apiKey": "chat-key",
            "models": [{"id": "chat-m", "input": ["text", "image"], "desktopProfile": "pixels"}]},
        "desk": {"baseUrl": desktop_url, "apiKey": "desk-key", "disabled": disabled,
            "models": [{"id": "desk-m", "input": ["text", "image"], "desktopProfile": "relative1000"}]}
    }});
    std::fs::write(paths.models_path(), models.to_string()).unwrap();
    set_computer_use(&paths, "desk", "desk-m");
}

#[cfg(windows)]
fn write_computer_test_config(agent_dir: &Path, models: Value, settings: Value) {
    let paths = PiPaths::resolve_with_dir(Some(agent_dir));
    std::fs::write(paths.models_path(), models.to_string()).unwrap();
    std::fs::write(paths.global_settings_path(), settings.to_string()).unwrap();
}

#[cfg(windows)]
async fn run_route_with_statuses(
    session: &Arc<tokio::sync::Mutex<SessionManager>>,
    agent_dir: &Path,
    text: &str,
    run_tag: &str,
) -> (String, Option<String>, Vec<Value>) {
    let mut statuses = Vec::new();
    let (status, error) =
        run_route_observing(session, agent_dir, text, run_tag, "full", |event, _| {
            if let AgentStreamEvent::ComputerUseStatus { status, .. } = event {
                statuses.push(serde_json::to_value(status).unwrap());
            }
        })
        .await;
    (status, error, statuses)
}

#[cfg(windows)]
fn assert_standard_status(statuses: &[Value], provider: &str, model_id: &str, reason: &str) {
    assert!(!statuses.is_empty(), "expected ComputerUseStatus events");
    for status in statuses {
        assert_eq!(status["mode"], "standard");
        assert_eq!(status["provider"], provider);
        assert_eq!(status["modelId"], model_id);
        assert_eq!(status["reason"], reason);
        assert_eq!(status["observing"], false);
    }
}

#[cfg(windows)]
async fn run_route(
    session: &Arc<tokio::sync::Mutex<SessionManager>>,
    agent_dir: &Path,
    text: &str,
    run_tag: &str,
) -> (String, Option<String>) {
    run_route_observing(session, agent_dir, text, run_tag, "full", |_, _| {}).await
}

#[cfg(windows)]
async fn run_route_observing(
    session: &Arc<tokio::sync::Mutex<SessionManager>>,
    agent_dir: &Path,
    text: &str,
    run_tag: &str,
    mode: &str,
    on_event: impl FnMut(&AgentStreamEvent, &ActiveRunHandle),
) -> (String, Option<String>) {
    run_route_observing_with_auto_title(session, agent_dir, text, run_tag, mode, false, on_event)
        .await
}

#[cfg(windows)]
async fn run_route_observing_with_auto_title(
    session: &Arc<tokio::sync::Mutex<SessionManager>>,
    agent_dir: &Path,
    text: &str,
    run_tag: &str,
    mode: &str,
    auto_title: bool,
    mut on_event: impl FnMut(&AgentStreamEvent, &ActiveRunHandle),
) -> (String, Option<String>) {
    let state = Arc::new(AppRuntimeState::new());
    let session_id = session.lock().await.header.id.clone();
    let handle = ActiveRunHandle::new(format!("computer-route-{run_tag}"));
    state.active_runs.insert(session_id.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();
    let channel = tauri::ipc::Channel::new(move |body| {
        let event: AgentStreamEvent = body.deserialize().unwrap();
        let _ = tx.send(event);
        Ok(())
    });
    let task = tokio::spawn(start_agent_run_with_sink(
        state,
        Arc::clone(session),
        session_id,
        handle.run_id.clone(),
        AgentMessage::User {
            content: vec![UserContentPart::Text { text: text.into() }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle.clone(),
        AgentRunOptions {
            agent_dir_override: Some(agent_dir.to_path_buf()),
            permission_mode_override: Some(mode.into()),
            auto_title,
            ..Default::default()
        },
        EventSink::Tauri(channel),
    ));
    let mut finished = None;
    while let Some(event) = recv_ev(&mut rx).await {
        on_event(&event, &handle);
        if let AgentStreamEvent::RunFinished { status, error, .. } = event {
            finished = Some((status, error));
            break;
        }
    }
    task.await.unwrap();
    finished.expect("RunFinished")
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_shortcuts_obey_approval_without_model_requests() {
    let (base, dir, workspace) = new_temp_env("desktop_shortcut");
    let server = MockServer::start(vec![openai_chat_text_sse("unexpected request")]).await;
    write_computer_routes(&dir, &server.base_url, &server.base_url, false);
    for (task, cancel) in [
        ("/computer 列出窗口", false),
        ("/computer inspect \"PRAgent Fixture\"", true),
    ] {
        let session = Arc::new(tokio::sync::Mutex::new(
            SessionManager::create_in_memory(
                &workspace,
                "chat",
                "chat-m",
                ThinkingLevel::High,
                None,
            )
            .unwrap(),
        ));
        let mut approvals = 0;
        let mut denied = false;
        // 在第一步就拒绝或停止：不读取本机窗口，不允许模型接管或重试。
        let (status, error) = run_route_observing(
            &session,
            &dir,
            task,
            "instant",
            "confirm",
            |event, handle| match event {
                AgentStreamEvent::ToolApprovalRequested { tool_name, .. } => {
                    assert_eq!(tool_name, "computer_windows");
                    approvals += 1;
                    if cancel {
                        handle.cancel.cancel();
                    } else {
                        let pending = handle.pending_tool_approval.lock().unwrap().take().unwrap();
                        pending
                            .responder
                            .send(ToolApprovalDecision {
                                approved: false,
                                allow_for_session: false,
                                feedback: None,
                            })
                            .unwrap();
                    }
                }
                AgentStreamEvent::ToolExecEnd {
                    is_error, result, ..
                } => {
                    assert!(*is_error);
                    denied = result
                        .details
                        .as_ref()
                        .is_some_and(|d| d["status"] == "denied");
                }
                _ => {}
            },
        )
        .await;
        assert_eq!(approvals, 1, "{task}: {status} {error:?}");
        if cancel {
            assert_eq!(status, "aborted");
        } else {
            assert!(denied);
        }
        assert!(server.requests.lock().await.is_empty());
    }
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_repl_image_approval_is_not_session_input_approval() {
    let (base, dir, workspace) = new_temp_env("repl_approval");
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![(
            "ordinary",
            "cua_repl",
            json!({"code":"console.log(1)"}),
        )]),
        openai_chat_tool_sse(vec![(
            "shot1",
            "cua_repl",
            json!({"code":"console.log(2)","allowScreenshots":true}),
        )]),
        openai_chat_tool_sse(vec![(
            "shot2",
            "cua_repl",
            json!({"code":"console.log(3)","allowScreenshots":true}),
        )]),
        openai_chat_text_sse("Stopped."),
    ])
    .await;
    write_computer_routes(&dir, &server.base_url, &server.base_url, false);
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "chat", "chat-m", ThinkingLevel::Off, None)
            .unwrap(),
    ));
    let mut approvals = Vec::new();
    let (status, error) = run_route_observing(
        &session,
        &dir,
        "/computer Check a fixture",
        "repl-auth",
        "confirm",
        |event, handle| {
            if let AgentStreamEvent::ToolApprovalRequested {
                tool_call_id,
                computer_authorization,
                ..
            } = event
            {
                approvals.push(tool_call_id.clone());
                if tool_call_id == "ordinary" {
                    assert!(computer_authorization.is_none());
                } else {
                    let auth = serde_json::to_value(computer_authorization).unwrap();
                    assert_eq!(auth["scope"], "replScreenshot");
                    assert_eq!(auth["modelId"], "desk-m");
                    assert_eq!(auth["provider"], "desk");
                }
                handle
                    .pending_tool_approval
                    .lock()
                    .unwrap()
                    .take()
                    .unwrap()
                    .responder
                    .send(ToolApprovalDecision {
                        approved: tool_call_id != "shot2",
                        allow_for_session: true,
                        feedback: None,
                    })
                    .unwrap();
            }
        },
    )
    .await;
    assert_eq!(status, "completed", "{error:?}");
    assert_eq!(approvals, ["ordinary", "shot1", "shot2"]);
    assert!(!server
        .requests
        .lock()
        .await
        .iter()
        .any(|r| r["messages"].to_string().contains("image_url")));
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_mixed_tools_keep_task_and_results_after_takeover() {
    let (base, dir, workspace) = new_temp_env("mixed_computer_tools");
    std::fs::write(workspace.join("SKILL.md"), "skill-result-marker").unwrap();
    let read = json!({"file_path": "SKILL.md"});
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![
            ("first-read", "read", read.clone()),
            ("repl", "cua_repl", json!({"code":"console.log('permissions ok'); console.log('window-result-marker')"})),
        ]),
        openai_chat_tool_sse(vec![
            ("second-read", "read", read),
            ("windows", "computer_windows", json!({})),
        ]),
        openai_chat_text_sse("Stopped."),
    ])
    .await;
    write_computer_test_config(
        &dir,
        json!({"providers":{"oai":{
            "baseUrl": server.base_url, "apiKey": "mock",
            "models": [{"id":"m", "input":["text","image"]}]
        }}}),
        json!({"computerUse":{"approvalPolicy":"alwaysAsk"}}),
    );
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "oai", "m", ThinkingLevel::Off, None).unwrap(),
    ));
    let task = "请读取说明并检查测试窗口";
    let mut approvals = Vec::new();
    let mut outcomes = Vec::new();
    let (status, error) = run_route_observing(
        &session,
        &dir,
        task,
        "mixed",
        "confirm",
        |event, handle| match event {
            AgentStreamEvent::ToolApprovalRequested { tool_call_id, .. } => {
                // 只让 REPL 输出模拟数据；窗口枚举必须抵达审批，但不访问真实桌面。
                approvals.push(tool_call_id.clone());
                handle
                    .pending_tool_approval
                    .lock()
                    .unwrap()
                    .take()
                    .unwrap()
                    .responder
                    .send(ToolApprovalDecision {
                        approved: tool_call_id == "repl",
                        allow_for_session: false,
                        feedback: None,
                    })
                    .unwrap();
            }
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                is_error,
                ..
            } => {
                outcomes.push((tool_call_id.clone(), *is_error));
            }
            _ => {}
        },
    )
    .await;
    assert_eq!(status, "completed", "{error:?}");
    let requests = server.requests.lock().await;
    assert_eq!(requests.len(), 3);
    for request in requests.iter() {
        assert!(request["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| { m["role"] == "user" && m["content"].to_string().contains(task) }));
    }
    let next = requests[1]["messages"].to_string();
    assert!(
        next.contains("SKILL.md")
            && next.contains("skill-result-marker")
            && next.contains("window-result-marker"),
        "续轮缺少文件或 REPL 文本；审批：{approvals:?}，结果：{outcomes:?}"
    );
    assert_eq!(approvals, ["repl", "windows"]);
    assert_eq!(
        outcomes,
        [
            ("first-read".into(), false),
            ("repl".into(), false),
            ("second-read".into(), false),
            ("windows".into(), true),
        ]
    );
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_explicit_task_keeps_normal_tools_and_stops_on_real_failure() {
    let (base, dir, workspace) = new_temp_env("explicit_mixed_tools");
    std::fs::write(workspace.join("notes.txt"), "notes-result-marker").unwrap();
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![("notes", "read", json!({"file_path":"notes.txt"}))]),
        openai_chat_tool_sse(vec![
            ("repl", "cua_repl", json!({"code":"console.log('test ok')"})),
            ("missing", "read", json!({"file_path":"missing.txt"})),
            (
                "after-error",
                "cua_repl",
                json!({"code":"console.log('should not run')"}),
            ),
        ]),
        openai_chat_text_sse("File not found."),
    ])
    .await;
    write_mock_provider_config(
        &dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "oai", "m", ThinkingLevel::Off, None).unwrap(),
    ));
    let mut outcomes = Vec::new();
    let (status, error) = run_route_observing(
        &session,
        &dir,
        "/computer Check the test notes",
        "explicit-mixed",
        "full",
        |event, _| {
            if let AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                is_error,
                result,
                ..
            } = event
            {
                let skipped = result
                    .details
                    .as_ref()
                    .is_some_and(|d| d["status"] == "skipped");
                outcomes.push((tool_call_id.clone(), *is_error, skipped));
            }
        },
    )
    .await;
    assert_eq!(status, "completed", "{error:?}");
    assert_eq!(
        outcomes,
        [
            ("notes".into(), false, false),
            ("repl".into(), false, false),
            ("missing".into(), true, false),
            ("after-error".into(), true, true),
        ]
    );
    let requests = server.requests.lock().await;
    assert_eq!(requests.len(), 3);
    assert!(requests[1]["messages"]
        .to_string()
        .contains("notes-result-marker"));
    assert!(requests[2]["messages"].to_string().contains("missing.txt"));
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_dedicated_model_routes_and_restores_chat() {
    let (base, dir, workspace) = new_temp_env("computer_route");
    let args = json!({"window": "expired", "x": 12, "y": 34});
    let chat = MockServer::start(vec![
        openai_chat_tool_sse(vec![("probe", "computer_click", args)]),
        openai_chat_text_sse("Back to chat."),
    ])
    .await;
    let desktop = MockServer::start(vec![
        openai_chat_text_sse("Desktop done."),
        openai_chat_text_sse("Desktop done."),
    ])
    .await;
    write_computer_routes(&dir, &chat.base_url, &desktop.base_url, false);
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "chat", "chat-m", ThinkingLevel::Off, None)
            .unwrap(),
    ));

    // /computer 首轮直接请求专用模型。
    let (status, error) = run_route(&session, &dir, "/computer Do the task", "explicit").await;
    assert_eq!(status, "completed", "{error:?}");
    assert!(chat.requests.lock().await.is_empty());

    // 普通聊天首轮由主模型识别，执行桌面工具后的下一轮转专用模型。
    let (status, error) = run_route(&session, &dir, "Click the test window.", "takeover").await;
    assert_eq!(status, "completed", "{error:?}");

    // 同一会话再发普通聊天恢复主模型。
    let (status, error) = run_route(&session, &dir, "Continue our chat.", "restore").await;
    assert_eq!(status, "completed", "{error:?}");

    for auth in chat.authorizations.lock().await.iter() {
        assert_eq!(auth.as_deref(), Some("Bearer chat-key"));
    }
    {
        let requests = chat.requests.lock().await;
        assert_eq!(requests.len(), 2, "显式 /computer 不应请求聊天模型");
        assert_eq!(requests[0]["model"], "chat-m");
        let first = requests[0]["messages"].to_string();
        assert!(first.contains("Click the test window."));
        assert!(first.contains("Computer Use capabilities"));
        assert_eq!(requests[1]["model"], "chat-m");
        assert!(requests[1]["messages"]
            .to_string()
            .contains("Continue our chat."));
    }
    for auth in desktop.authorizations.lock().await.iter() {
        assert_eq!(auth.as_deref(), Some("Bearer desk-key"));
    }
    {
        let requests = desktop.requests.lock().await;
        assert_eq!(requests.len(), 2);
        let tasks = ["Do the task", "Click the test window."];
        for (i, task) in tasks.iter().copied().enumerate() {
            let req = &requests[i];
            assert_eq!(req["model"], "desk-m");
            let click = req["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["function"]["name"] == "computer_click")
                .unwrap();
            assert_eq!(
                click["function"]["parameters"]["properties"]["x"]["maximum"],
                1000
            );
            let messages = req["messages"].to_string();
            assert!(messages.contains("0..1000"));
            assert!(messages.contains("Computer Use capabilities"));
            assert!(messages.contains(task));
            assert!(!messages.contains("/computer "));
        }
    }
    let stored = session.lock().await.build_llm_context(&Default::default());
    assert_eq!(stored.active_provider, "chat");
    assert_eq!(stored.active_model_id, "chat-m");
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_never_sends_task_excerpt_for_auto_title() {
    let (base, dir, workspace) = new_temp_env("computer_auto_title_isolation");
    let server = RoutedMockServer::start(|request, _| {
        let messages = request["messages"].to_string();
        if messages.contains("Summarize the conversation below into one short session title") {
            openai_chat_text_sse("Desktop task title")
        } else if messages.contains("Click the fixture.")
            && !messages.contains("computer_click")
            && !request.to_string().contains("\"role\":\"tool\"")
        {
            openai_chat_tool_sse(vec![(
                "takeover",
                "computer_click",
                json!({"window":"expired","x":20,"y":30}),
            )])
        } else if messages.contains("Computer Use capabilities") {
            openai_chat_text_sse("The desktop task is done.")
        } else {
            openai_chat_text_sse("The explicit desktop task is done.")
        }
    })
    .await;
    write_computer_test_config(
        &dir,
        json!({"providers":{"chat":{"baseUrl":server.base_url,"apiKey":"chat-key","models":[
            {"id":"chat-m","input":["text","image"],"desktopProfile":"pixels"},
            {"id":"gpt-6.1-terra","input":["text","image"],"desktopProfile":"pixels","api":"openai-responses"}
        ]}}}),
        json!({"computerUse":{"mode":"auto"}}),
    );
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "chat", "chat-m", ThinkingLevel::Off, None)
            .unwrap(),
    ));

    for (prompt, run_tag) in [
        ("/computer Write a synthetic draft.", "auto-title-explicit"),
        ("Click the fixture.", "auto-title-takeover"),
    ] {
        let (status, error) = run_route_observing_with_auto_title(
            &session,
            &dir,
            prompt,
            run_tag,
            "full",
            true,
            |_, _| {},
        )
        .await;
        assert_eq!(status, "completed", "{run_tag}: {error:?}");
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let requests = server.requests.lock().await;
        assert!(
            requests.iter().all(|request| !request["messages"]
                .to_string()
                .contains("Summarize the conversation below")),
            "desktop task content must not trigger a chat-model title request: {run_tag}"
        );
        drop(requests);
    }

    let requests = server.requests.lock().await;
    assert_eq!(
        requests.len(),
        3,
        "one request for /computer; two for takeover"
    );
    assert!(requests.iter().all(|request| request["model"] == "chat-m"));
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_responses_replay_and_candidate_stay_on_standard() {
    let (base, dir, workspace) = new_temp_env("computer_response_replay");
    let events = |items: Vec<Value>, delay_per_chunk_ms| MockHttpReply::Sse {
        chunks: items
            .into_iter()
            .map(|v| format!("data: {v}\n\n"))
            .collect(),
        delay_per_chunk_ms,
    };
    let item = json!({"id":"fc1", "call_id":"c1", "type":"function_call", "name":"computer_type"});
    let delta = |seq, text: &str| json!({"type":"response.function_call_arguments.delta","item_id":"fc1","sequence_number":seq,"delta":text});
    let done = json!({"type":"response.output_item.done", "item":item});
    let end = json!({"type":"response.completed", "response":{"status":"completed"}});
    let server = MockServer::start(vec![
        events(
            vec![
                json!({"type":"response.output_item.added", "item":item}),
                delta(1, r#"{"window":"fixture","text":""#),
                delta(2, "a"),
                delta(2, "a"),
                delta(3, "a"),
                delta(4, r#""}"#),
                done.clone(),
                done,
                end.clone(),
            ],
            100,
        ),
        events(
            vec![
                json!({"type":"response.output_text.delta","delta":"Declined."}),
                end,
            ],
            0,
        ),
    ])
    .await;
    let models = json!({"providers":{"local":{"baseUrl":server.base_url,"apiKey":"mock", "api":"openai-responses","models":[
        {"id":"standard","input":["text","image"],"desktopProfile":"pixels"},
        {"id":"gpt-6.1-terra","input":["text","image"],"desktopProfile":"pixels"}
    ]}}});
    std::fs::write(
        PiPaths::resolve_with_dir(Some(&dir)).models_path(),
        models.to_string(),
    )
    .unwrap();
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "local", "standard", ThinkingLevel::Off, None)
            .unwrap(),
    ));
    let mut approvals = 0;
    let mut results = 0;
    let mut phases = vec![];
    let mut tool_ready_at = None;
    let mut ready_to_approval_ms = None;
    let (status, error) = run_route_observing(
        &session,
        &dir,
        "Type the fixture text.",
        "response-replay",
        "confirm",
        |event, handle| match event {
            AgentStreamEvent::ComputerUseStatus { status, .. } => {
                let data = serde_json::to_value(status).unwrap();
                assert_eq!(data["modelId"], "standard");
                assert_eq!(data["mode"], "standard");
                assert_eq!(data["reason"], "unverified");
                assert!(!status.observing);
                phases.push(data["phase"].clone());
            }
            AgentStreamEvent::ToolCallReady { tool_name, .. } if tool_name == "computer_type" => {
                tool_ready_at = Some(std::time::Instant::now());
            }
            AgentStreamEvent::ToolApprovalRequested { arguments, .. } => {
                ready_to_approval_ms = Some(
                    tool_ready_at
                        .expect("complete tool item must be previewed before approval")
                        .elapsed()
                        .as_millis() as u64,
                );
                approvals += 1;
                assert_eq!(arguments["text"], "aa");
                handle
                    .pending_tool_approval
                    .lock()
                    .unwrap()
                    .take()
                    .unwrap()
                    .responder
                    .send(ToolApprovalDecision {
                        approved: false,
                        allow_for_session: false,
                        feedback: None,
                    })
                    .unwrap();
            }
            AgentStreamEvent::ToolExecEnd { result, .. } => {
                results += 1;
                let details = result.details.as_ref().unwrap();
                assert_eq!(details["actionState"], "blocked");
                assert_eq!(details["status"], "denied");
            }
            _ => {}
        },
    )
    .await;
    assert_eq!(status, "completed", "{error:?}");
    assert_eq!((approvals, results), (1, 1));
    assert!(
        ready_to_approval_ms.is_some_and(|elapsed| elapsed >= 80),
        "approval must wait for the delayed successful response terminal: {ready_to_approval_ms:?} ms"
    );
    assert_eq!(phases, ["acting", "planning", "ended"]);
    let requests = server.requests.lock().await;
    assert_eq!(requests.len(), 2, "接管不应额外发探测请求");
    assert!(requests.iter().all(|r| r["model"] == "standard"));
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_never_screenshots_removes_pixel_tools_and_rejects_unadvertised_call() {
    let (base, dir, workspace) = new_temp_env("no_screenshot");
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![(
            "shot",
            "computer_observe",
            json!({"window":"fixture"}),
        )]),
        openai_chat_text_sse("No image."),
    ])
    .await;
    write_computer_routes(&dir, &server.base_url, &server.base_url, false);
    let paths = PiPaths::resolve_with_dir(Some(&dir));
    std::fs::write(
        paths.global_settings_path(),
        json!({"computerUse":{"screenshots":"never"}}).to_string(),
    )
    .unwrap();
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "chat", "chat-m", ThinkingLevel::Off, None)
            .unwrap(),
    ));
    let mut blocked = 0;
    let (status, error) = run_route_observing(
        &session,
        &dir,
        "/computer Check fixture",
        "no-shot",
        "full",
        |event, _| match event {
            AgentStreamEvent::ToolApprovalRequested { .. } => panic!("never must not prompt"),
            AgentStreamEvent::ToolExecEnd {
                tool_name,
                is_error,
                result,
                ..
            } => {
                assert_eq!(tool_name, "computer_observe");
                assert!(*is_error);
                assert_eq!(result.details.as_ref().unwrap()["status"], "unavailable");
                blocked += 1;
            }
            _ => {}
        },
    )
    .await;
    assert_eq!(status, "completed", "{error:?}");
    assert_eq!(blocked, 1);
    let requests = server.requests.lock().await;
    assert_eq!(requests.len(), 2);
    for request in requests.iter() {
        let tools = request["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["function"]["name"].as_str().unwrap())
            .collect::<Vec<_>>();
        // 对齐 Codex：不隔离普通工具，同时严格移除截图/坐标像素工具。
        for expected in [
            "bash",
            "read",
            "cua_repl",
            "computer_windows",
            "computer_launch_app",
            "computer_activate_window",
            "computer_inspect",
            "computer_type",
            "computer_key",
        ] {
            assert!(tools.contains(&expected), "missing {expected} in {tools:?}");
        }
        for pixel_tool in [
            "computer_observe",
            "computer_click",
            "computer_scroll",
            "computer_drag",
        ] {
            assert!(
                !tools.contains(&pixel_tool),
                "pixel tool {pixel_tool} must be excluded when screenshots=never"
            );
        }
        assert!(!request["messages"].to_string().contains("image_url"));
    }
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_steer_interrupts_generation_and_approval_once() {
    for during_stream in [true, false] {
        let (base, dir, workspace) = new_temp_env("computer_steer");
        let mut old = openai_chat_tool_sse(vec![
            (
                "old",
                "computer_type",
                json!({"window":"fixture", "text":"old draft"}),
            ),
            (
                "queued",
                "computer_key",
                json!({"window":"fixture", "key":"enter"}),
            ),
        ]);
        if during_stream {
            let MockHttpReply::Sse {
                chunks,
                delay_per_chunk_ms,
            } = &mut old
            else {
                unreachable!()
            };
            chunks.insert(
                0,
                "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"old plan\"}}]}\n\n"
                    .into(),
            );
            *delay_per_chunk_ms = 100;
        }
        let server = MockServer::start(vec![old, openai_chat_text_sse("Stopped typing.")]).await;
        write_computer_routes(&dir, &server.base_url, &server.base_url, false);
        let session = Arc::new(tokio::sync::Mutex::new(
            SessionManager::create_in_memory(
                &workspace,
                "chat",
                "chat-m",
                ThinkingLevel::Off,
                None,
            )
            .unwrap(),
        ));
        let mut corrections = 0;
        let mut approvals = 0;
        let mut closed = 0;
        let mut skipped = Vec::new();
        let (status, error) = run_route_observing(
            &session,
            &dir,
            if during_stream {
                "/computer Prepare a draft"
            } else {
                "Prepare a draft"
            },
            "steer",
            "confirm",
            |event, handle| {
                let interrupt = match event {
                    AgentStreamEvent::TextDelta { delta, .. } => {
                        during_stream && delta == "old plan"
                    }
                    AgentStreamEvent::ToolApprovalRequested { tool_call_id, .. } => {
                        assert!(!during_stream);
                        assert_eq!(tool_call_id, "old");
                        approvals += 1;
                        true
                    }
                    AgentStreamEvent::ToolApprovalResolved { approved, .. } => {
                        assert!(!approved);
                        assert!(handle.pending_tool_approval.lock().unwrap().is_none());
                        closed += 1;
                        false
                    }
                    AgentStreamEvent::ToolExecEnd {
                        tool_call_id,
                        is_error,
                        ..
                    } => {
                        assert!(*is_error);
                        skipped.push(tool_call_id.clone());
                        false
                    }
                    _ => false,
                };
                if interrupt {
                    corrections += 1;
                    let mut mgr = session.try_lock().unwrap();
                    handle
                        .enqueue_input(
                            &mut mgr,
                            QueuedInput {
                                id: uuid::Uuid::new_v4().to_string(),
                                text: "Do not type anything".into(),
                                images: vec![],
                                mode: "steer".into(),
                                created_at: Utc::now().timestamp_millis(),
                            },
                        )
                        .unwrap();
                    assert!(!handle.cancel.is_cancelled());
                }
            },
        )
        .await;
        assert_eq!(status, "completed", "{error:?}");
        assert_eq!(corrections, 1);
        assert_eq!(
            (approvals, closed),
            if during_stream { (0, 0) } else { (1, 1) }
        );
        if during_stream {
            assert!(skipped.is_empty());
        } else {
            assert_eq!(skipped, ["old", "queued"]);
        }
        let requests = server.requests.lock().await;
        assert_eq!(requests.len(), 2);
        assert_eq!(
            requests[0]["model"],
            if during_stream { "desk-m" } else { "chat-m" }
        );
        assert_eq!(requests[1]["model"], "desk-m");
        let prompt = requests[1]["messages"].to_string();
        assert_eq!(prompt.matches("Do not type anything").count(), 1);
        assert!(prompt.contains("Prepare a draft"));
        assert!(!prompt.contains("old plan") && !prompt.contains("old draft"));
        let _ = std::fs::remove_dir_all(base);
    }
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_queued_task_does_not_inherit_the_previous_route() {
    let (base, dir, workspace) = new_temp_env("computer_queued_route");
    let desk = MockServer::start(vec![
        openai_chat_tool_sse(vec![("list", "computer_windows", json!({}))]),
        openai_chat_text_sse("First task refused."),
        openai_chat_text_sse("Unexpected old route."),
    ])
    .await;
    let chat = MockServer::start(vec![
        openai_chat_text_sse("Second task done."),
        openai_chat_text_sse("Back to chat."),
    ])
    .await;
    write_computer_routes(&dir, &chat.base_url, &desk.base_url, false);
    let paths = PiPaths::resolve_with_dir(Some(&dir));
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "chat", "chat-m", ThinkingLevel::Off, None)
            .unwrap(),
    ));
    let mut statuses = Vec::new();
    let (status, error) = run_route_observing(
        &session,
        &dir,
        "/computer First task",
        "queued-route",
        "confirm",
        |event, handle| {
            if let AgentStreamEvent::ComputerUseStatus {
                run_id,
                seq,
                status,
            } = event
            {
                assert_eq!(run_id, &handle.run_id);
                assert_eq!(*seq, statuses.len() as u64 + 1);
                assert!(!status.observing);
                statuses.push(serde_json::to_value(status).unwrap());
            }
            if let AgentStreamEvent::ToolApprovalRequested { tool_name, .. } = event {
                assert_eq!(tool_name, "computer_windows");
                // 只改临时设置。当前任务仍应由原专用模型收尾，下一任务须重读路由。
                std::fs::write(paths.global_settings_path(), "{}").unwrap();
                let mut mgr = session.try_lock().unwrap();
                for text in ["/computer Second task", "Ordinary follow-up"] {
                    handle
                        .enqueue_input(
                            &mut mgr,
                            QueuedInput {
                                id: uuid::Uuid::new_v4().to_string(),
                                text: text.into(),
                                images: vec![],
                                mode: "followUp".into(),
                                created_at: Utc::now().timestamp_millis(),
                            },
                        )
                        .unwrap();
                }
                let pending = handle.pending_tool_approval.lock().unwrap().take().unwrap();
                pending
                    .responder
                    .send(ToolApprovalDecision {
                        approved: false,
                        allow_for_session: false,
                        feedback: None,
                    })
                    .unwrap();
            }
        },
    )
    .await;
    assert_eq!(status, "completed", "{error:?}");
    let ended: Vec<_> = statuses.iter().filter(|s| s["phase"] == "ended").collect();
    assert_eq!(ended.len(), 2, "普通追问不能继承任务状态");
    assert_ne!(ended[0]["taskId"], ended[1]["taskId"]);
    assert_eq!(ended[0]["modelId"], "desk-m");
    assert_eq!(ended[0]["reason"], "unsupported");
    assert_eq!(ended[1]["modelId"], "chat-m");
    assert_eq!(ended[1]["reason"], "unsupported");
    assert_eq!(statuses.last().unwrap(), ended[1]);
    let old = desk.requests.lock().await;
    assert_eq!(old.len(), 2, "旧专用端点只应处理第一项任务");
    assert!(old[1]["messages"].to_string().contains("First task"));
    let next = chat.requests.lock().await;
    assert_eq!(next.len(), 2);
    let second = next[0]["messages"].to_string();
    assert!(second.contains("Computer Use capabilities") && second.contains("Second task"));
    assert!(!second.contains("First task"));
    let ordinary = next[1]["messages"].to_string();
    assert!(ordinary.contains("Ordinary follow-up"));
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_invalid_model_errors_without_fallback() {
    let (base, dir, workspace) = new_temp_env("computer_route_invalid");
    let args = json!({"window": "expired", "x": 12, "y": 34});
    let chat = MockServer::start(vec![
        openai_chat_tool_sse(vec![("probe", "computer_click", args)]),
        openai_chat_text_sse("unexpected chat"),
    ])
    .await;
    let desktop = MockServer::start(vec![openai_chat_text_sse("unexpected desktop")]).await;
    write_computer_routes(&dir, &chat.base_url, &desktop.base_url, false);
    let paths = PiPaths::resolve_with_dir(Some(&dir));
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "chat", "chat-m", ThinkingLevel::Off, None)
            .unwrap(),
    ));

    // 未列出的模型不能被通用任意模型兜底。
    set_computer_use(&paths, "desk", "unlisted-m");
    let (status, error) = run_route(&session, &dir, "/computer Do the task", "unlisted").await;
    assert_eq!(status, "error");
    let error = error.unwrap_or_default();
    assert!(error.contains("desk/unlisted-m"), "{error}");

    // 禁用的供应商必须报错，不能回落到会话主模型。
    write_computer_routes(&dir, &chat.base_url, &desktop.base_url, true);
    let (status, error) = run_route(&session, &dir, "/computer Do the task", "disabled").await;
    assert_eq!(status, "error");
    let error = error.unwrap_or_default();
    assert!(error.contains("desk/desk-m"), "{error}");

    // 自然语言识别到桌面工具后，失效配置同样不能回落到主模型。
    let (status, error) = run_route(&session, &dir, "Click the test window.", "takeover").await;
    assert_eq!(status, "error");
    assert!(error.unwrap_or_default().contains("desk/desk-m"));
    assert!(desktop.requests.lock().await.is_empty());
    let requests = chat.requests.lock().await;
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["model"], "chat-m");
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_dual_endpoint_auto_route_and_restores_chat_reasoning() {
    let (base, dir, workspace) = new_temp_env("computer_dual_auto");
    let chat = MockServer::start(vec![
        openai_chat_text_sse("Explicit done."),
        openai_chat_tool_sse(vec![(
            "probe",
            "computer_click",
            json!({"window": "expired", "x": 12, "y": 34}),
        )]),
        openai_chat_text_sse("Takeover done."),
        openai_chat_text_sse("Chat restored."),
    ])
    .await;
    let other = MockServer::start(vec![]).await;
    write_computer_test_config(
        &dir,
        json!({"providers": {
            "chat": {"baseUrl": chat.base_url, "apiKey": "chat-key", "models": [
                {"id": "chat-m", "input": ["text", "image"], "desktopProfile": "pixels", "reasoning": true}
            ]},
            "other": {"baseUrl": other.base_url, "apiKey": "other-key", "models": [
                {"id": "gpt-6.1-terra", "input": ["text", "image"], "desktopProfile": "pixels", "api": "openai-responses"}
            ]}
        }}),
        json!({"computerUse": {"mode": "auto"}}),
    );
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "chat", "chat-m", ThinkingLevel::High, None)
            .unwrap(),
    ));

    let (status, error, explicit_statuses) =
        run_route_with_statuses(&session, &dir, "/computer Do the task", "dual-explicit").await;
    assert_eq!(status, "completed", "{error:?}");
    assert_standard_status(&explicit_statuses, "chat", "chat-m", "unsupported");

    let (status, error, takeover_statuses) =
        run_route_with_statuses(&session, &dir, "Click the test window.", "dual-takeover").await;
    assert_eq!(status, "completed", "{error:?}");
    assert_standard_status(&takeover_statuses, "chat", "chat-m", "unsupported");

    let (status, error, followup_statuses) =
        run_route_with_statuses(&session, &dir, "Continue our chat.", "dual-followup").await;
    assert_eq!(status, "completed", "{error:?}");
    assert!(
        followup_statuses.is_empty(),
        "ordinary follow-up must not inherit desktop status: {followup_statuses:?}"
    );

    assert!(other.requests.lock().await.is_empty());
    assert!(other.authorizations.lock().await.is_empty());
    let requests = chat.requests.lock().await;
    assert_eq!(
        requests.len(),
        4,
        "four expected turns, no capability probe"
    );
    for request in requests.iter() {
        assert_eq!(request["model"], "chat-m");
    }
    let explicit = requests[0]["messages"].to_string();
    assert!(explicit.contains("Computer Use capabilities") && explicit.contains("Do the task"));
    assert!(!explicit.contains("/computer "));
    assert!(requests[0]["tools"].to_string().contains("computer_click"));

    let chat_first = requests[1]["messages"].to_string();
    assert!(chat_first.contains("Click the test window."));
    assert!(chat_first.contains("Computer Use capabilities"));
    assert_eq!(requests[1]["reasoning_effort"], "high");

    let takeover = requests[2]["messages"].to_string();
    assert!(takeover.contains("Computer Use capabilities"));
    assert!(takeover.contains("Click the test window."));
    assert!(!takeover.contains("Do the task"));

    let followup = requests[3]["messages"].to_string();
    assert!(followup.contains("Continue our chat."));
    assert_eq!(requests[3]["reasoning_effort"], "high");
    assert!(chat
        .authorizations
        .lock()
        .await
        .iter()
        .all(|auth| auth.as_deref() == Some("Bearer chat-key")));

    let stored = session.lock().await.build_llm_context(&Default::default());
    assert_eq!(stored.active_provider, "chat");
    assert_eq!(stored.active_model_id, "chat-m");
    assert_eq!(stored.thinking_level, ThinkingLevel::High);
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_manual_route_precedes_auto_candidate_without_probe() {
    let (base, dir, workspace) = new_temp_env("computer_manual_priority");
    let chat = MockServer::start(vec![openai_chat_text_sse("Back to chat.")]).await;
    let desk = MockServer::start(vec![openai_chat_text_sse("Desktop done.")]).await;
    write_computer_test_config(
        &dir,
        json!({"providers": {
            "chat": {"baseUrl": chat.base_url, "apiKey": "chat-key", "models": [
                {"id": "chat-m", "input": ["text", "image"], "desktopProfile": "pixels", "reasoning": true},
                {"id": "gpt-6.1-terra", "input": ["text", "image"], "desktopProfile": "pixels", "api": "openai-responses"}
            ]},
            "desk": {"baseUrl": desk.base_url, "apiKey": "desk-key", "models": [
                {"id": "desk-m", "input": ["text", "image"], "desktopProfile": "relative1000"},
                {"id": "gpt-6.1-terra", "input": ["text", "image"], "desktopProfile": "pixels", "api": "openai-responses"}
            ]}
        }}),
        json!({"computerUse": {"mode": "auto", "modelProvider": "desk", "modelId": "desk-m"}}),
    );
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "chat", "chat-m", ThinkingLevel::High, None)
            .unwrap(),
    ));

    let (status, error, statuses) = run_route_with_statuses(
        &session,
        &dir,
        "/computer Do the manual task",
        "manual-priority",
    )
    .await;
    assert_eq!(status, "completed", "{error:?}");
    assert_standard_status(&statuses, "desk", "desk-m", "unsupported");

    let (status, error, followup_statuses) =
        run_route_with_statuses(&session, &dir, "Continue our chat.", "manual-followup").await;
    assert_eq!(status, "completed", "{error:?}");
    assert!(followup_statuses.is_empty());

    let desk_requests = desk.requests.lock().await;
    assert_eq!(
        desk_requests.len(),
        1,
        "manual task must not probe auto candidates"
    );
    assert_eq!(desk_requests[0]["model"], "desk-m");
    let click = desk_requests[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["function"]["name"] == "computer_click")
        .unwrap();
    assert_eq!(
        click["function"]["parameters"]["properties"]["x"]["maximum"],
        1000
    );
    assert!(desk_requests[0]["messages"].to_string().contains("0..1000"));
    assert!(desk
        .authorizations
        .lock()
        .await
        .iter()
        .all(|auth| auth.as_deref() == Some("Bearer desk-key")));
    drop(desk_requests);

    let chat_requests = chat.requests.lock().await;
    assert_eq!(chat_requests.len(), 1);
    assert_eq!(chat_requests[0]["model"], "chat-m");
    assert_eq!(chat_requests[0]["reasoning_effort"], "high");
    let followup = chat_requests[0]["messages"].to_string();
    assert!(followup.contains("Continue our chat."));
    assert!(!followup.contains("PRAgent Computer Use"));
    drop(chat_requests);

    // 手选模型被 enabledModels 排除时停在本任务报错，不改投已存在的自动候选。
    write_computer_test_config(
        &dir,
        json!({"providers": {
            "chat": {"baseUrl": chat.base_url, "apiKey": "chat-key", "models": [
                {"id": "chat-m", "input": ["text", "image"], "desktopProfile": "pixels", "reasoning": true},
                {"id": "gpt-6.1-terra", "input": ["text", "image"], "desktopProfile": "pixels", "api": "openai-responses"}
            ]},
            "desk": {"baseUrl": desk.base_url, "apiKey": "desk-key", "models": [
                {"id": "desk-m", "input": ["text", "image"], "desktopProfile": "relative1000"}
            ]}
        }}),
        json!({"enabledModels": ["chat/*"], "computerUse": {"mode": "auto", "modelProvider": "desk", "modelId": "desk-m"}}),
    );
    let (status, error) =
        run_route(&session, &dir, "/computer Do not reroute", "manual-invalid").await;
    assert_eq!(status, "error");
    let error = error.unwrap_or_default();
    assert!(error.contains("desk/desk-m"), "{error}");
    assert_eq!(desk.requests.lock().await.len(), 1);
    assert_eq!(chat.requests.lock().await.len(), 1);
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_auto_fallbacks_keep_standard_route_without_probing() {
    let (base, dir, workspace) = new_temp_env("computer_auto_reasons");
    let standard = json!({
        "id": "standard", "input": ["text", "image"], "desktopProfile": "pixels"
    });
    let cases = vec![
        (
            "notListed",
            json!({"id": "gpt-6.1-terra-preview", "name": "gpt-6.1-terra", "input": ["text", "image"], "desktopProfile": "pixels", "api": "openai-responses"}),
            json!({"computerUse": {"mode": "auto"}}),
            "unsupported",
        ),
        (
            "disabled",
            json!({"id": "gpt-6.1-terra", "input": ["text", "image"], "desktopProfile": "pixels", "api": "openai-responses"}),
            json!({"enabledModels": ["local/standard"], "computerUse": {"mode": "auto"}}),
            "unsupported",
        ),
        (
            "noImage",
            json!({"id": "gpt-6.1-terra", "input": ["text"], "desktopProfile": "pixels", "api": "openai-responses"}),
            json!({"computerUse": {"mode": "auto"}}),
            "unsupported",
        ),
        (
            "readOnly",
            json!({"id": "gpt-6.1-terra", "input": ["text", "image"], "api": "openai-responses"}),
            json!({"computerUse": {"mode": "auto"}}),
            "unsupported",
        ),
        (
            "unsupportedApi",
            json!({"id": "gpt-6.1-terra", "input": ["text", "image"], "desktopProfile": "pixels"}),
            json!({"computerUse": {"mode": "auto"}}),
            "unsupported",
        ),
        (
            "unverified",
            json!({"id": "gpt-6.1-terra", "input": ["text", "image"], "desktopProfile": "pixels", "api": "openai-responses"}),
            json!({"computerUse": {"mode": "auto"}}),
            "unsupported",
        ),
    ];
    let server = MockServer::start(
        (0..cases.len())
            .map(|_| openai_chat_text_sse("Standard done."))
            .collect(),
    )
    .await;
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "local", "standard", ThinkingLevel::Off, None)
            .unwrap(),
    ));
    for (index, (name, candidate, settings, reason)) in cases.into_iter().enumerate() {
        write_computer_test_config(
            &dir,
            json!({"providers": {"local": {
                "baseUrl": server.base_url,
                "apiKey": "local-key",
                "models": [standard.clone(), candidate]
            }}}),
            settings,
        );
        let (status, error, statuses) = run_route_with_statuses(
            &session,
            &dir,
            &format!("/computer Check {name}"),
            &format!("auto-reason-{name}"),
        )
        .await;
        assert_eq!(status, "completed", "{name}: {error:?}");
        assert_standard_status(&statuses, "local", "standard", reason);
        let requests = server.requests.lock().await;
        assert_eq!(
            requests.len(),
            index + 1,
            "{name}: exactly one task request"
        );
        assert_eq!(
            requests[index]["model"], "standard",
            "{name}: no probe or switch"
        );
    }
    assert!(server
        .requests
        .lock()
        .await
        .iter()
        .all(|request| request["model"] == "standard"));
    assert!(server
        .authorizations
        .lock()
        .await
        .iter()
        .all(|auth| auth.as_deref() == Some("Bearer local-key")));
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_read_only_entry_never_advertises_coordinates() {
    let (base, dir, workspace) = new_temp_env("computer_read_only_entry");
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![(
            "coords",
            "computer_click",
            json!({"window": "fixture", "x": 12, "y": 34}),
        )]),
        openai_chat_text_sse("Read-only done."),
    ])
    .await;
    write_computer_test_config(
        &dir,
        json!({"providers": {"local": {
            "baseUrl": server.base_url,
            "apiKey": "local-key",
            "models": [
                {"id": "ro-m", "input": ["text", "image"], "desktopProfile": "readOnly"},
                {"id": "gpt-6.1-terra", "input": ["text", "image"], "desktopProfile": "readOnly", "api": "openai-responses"}
            ]
        }}}),
        json!({"computerUse": {"mode": "auto"}}),
    );
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "local", "ro-m", ThinkingLevel::Off, None)
            .unwrap(),
    ));
    let mut statuses = Vec::new();
    let mut approvals = 0;
    let mut refused = 0;
    let (status, error) = run_route_observing(
        &session,
        &dir,
        "/computer Click the test window.",
        "read-only-entry",
        "full",
        |event, _| match event {
            AgentStreamEvent::ComputerUseStatus { status, .. } => {
                statuses.push(serde_json::to_value(status).unwrap());
            }
            AgentStreamEvent::ToolApprovalRequested { .. } => approvals += 1,
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                tool_name,
                is_error,
                result,
                ..
            } if tool_call_id == "coords" => {
                assert_eq!(tool_name, "computer_click");
                assert!(*is_error);
                let text = result
                    .content
                    .iter()
                    .find_map(|part| match part {
                        ToolResultContentPart::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .unwrap_or_default();
                assert!(
                    text.contains(
                        "当前桌面协议仅允许列窗和读取控件；截图和输入需要图片能力及明确的桌面坐标制式"
                    ),
                    "unexpected refusal: {text}"
                );
                if let Some(details) = &result.details {
                    assert!(details.get("actionId").is_none(), "unexpected details: {details}");
                    assert!(
                        details.get("actionState").is_none(),
                        "unexpected details: {details}"
                    );
                }
                refused += 1;
            }
            _ => {}
        },
    )
    .await;
    assert_eq!(status, "completed", "{error:?}");
    assert_eq!((refused, approvals), (1, 0));
    assert_standard_status(&statuses, "local", "ro-m", "readOnly");
    let requests = server.requests.lock().await;
    assert_eq!(requests.len(), 2);
    for request in requests.iter() {
        assert_eq!(request["model"], "ro-m");
        let names: Vec<_> = request["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|tool| tool["function"]["name"].as_str())
            .collect();
        assert!(names.contains(&"computer_windows") && names.contains(&"computer_inspect"));
        for forbidden in [
            "computer_observe",
            "computer_click",
            "computer_type",
            "computer_key",
            "computer_scroll",
            "computer_drag",
        ] {
            assert!(
                !names.contains(&forbidden),
                "{forbidden} advertised for readOnly"
            );
        }
    }
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_shortcuts_skip_auto_candidate_probes_on_both_endpoints() {
    let (base, dir, workspace) = new_temp_env("computer_shortcut_auto");
    let chat = MockServer::start(vec![]).await;
    let desk = MockServer::start(vec![]).await;
    write_computer_test_config(
        &dir,
        json!({"providers": {
            "chat": {"baseUrl": chat.base_url, "apiKey": "chat-key", "models": [
                {"id": "chat-m", "input": ["text", "image"], "desktopProfile": "pixels"},
                {"id": "gpt-6.1-terra", "input": ["text", "image"], "desktopProfile": "pixels", "api": "openai-responses"}
            ]},
            "desk": {"baseUrl": desk.base_url, "apiKey": "desk-key", "models": [
                {"id": "desk-m", "input": ["text", "image"], "desktopProfile": "relative1000"},
                {"id": "gpt-6.1-terra", "input": ["text", "image"], "desktopProfile": "pixels", "api": "openai-responses"}
            ]}
        }}),
        json!({"computerUse": {"mode": "auto"}}),
    );
    for (task, cancel) in [
        ("/computer 列出窗口", false),
        ("/computer inspect \"PRAgent Fixture\"", true),
    ] {
        let session = Arc::new(tokio::sync::Mutex::new(
            SessionManager::create_in_memory(
                &workspace,
                "chat",
                "chat-m",
                ThinkingLevel::Off,
                None,
            )
            .unwrap(),
        ));
        let mut approvals = 0;
        let mut denied = false;
        let (status, error) = run_route_observing(
            &session,
            &dir,
            task,
            "shortcut-auto",
            "confirm",
            |event, handle| match event {
                AgentStreamEvent::ToolApprovalRequested {
                    tool_name,
                    computer_authorization,
                    ..
                } => {
                    assert_eq!(tool_name, "computer_windows");
                    assert!(computer_authorization.is_none());
                    approvals += 1;
                    if cancel {
                        handle.cancel.cancel();
                    } else {
                        let pending = handle.pending_tool_approval.lock().unwrap().take().unwrap();
                        pending
                            .responder
                            .send(ToolApprovalDecision {
                                approved: false,
                                allow_for_session: false,
                                feedback: None,
                            })
                            .unwrap();
                    }
                }
                AgentStreamEvent::ToolExecEnd {
                    is_error, result, ..
                } => {
                    assert!(*is_error);
                    denied = result
                        .details
                        .as_ref()
                        .is_some_and(|details| details["status"] == "denied");
                }
                _ => {}
            },
        )
        .await;
        assert_eq!(approvals, 1, "{task}: {status} {error:?}");
        if cancel {
            assert_eq!(status, "aborted");
        } else {
            assert!(denied);
        }
    }
    assert!(chat.requests.lock().await.is_empty());
    assert!(desk.requests.lock().await.is_empty());
    assert!(chat.authorizations.lock().await.is_empty());
    assert!(desk.authorizations.lock().await.is_empty());
    let _ = std::fs::remove_dir_all(base);
}

#[cfg(windows)]
#[tokio::test]
async fn e2e_computer_use_disabled_tool_scope_never_routes_or_probes() {
    let (base, dir, workspace) = new_temp_env("computer_disabled_entry");
    let chat = MockServer::start(vec![]).await;
    write_computer_test_config(
        &dir,
        json!({"providers": {"chat": {
            "baseUrl": chat.base_url,
            "apiKey": "chat-key",
            "models": [
                {"id": "chat-m", "input": ["text", "image"], "desktopProfile": "pixels"},
                {"id": "gpt-6.1-terra", "input": ["text", "image"], "desktopProfile": "pixels", "api": "openai-responses"}
            ]
        }}}),
        json!({"defaultTools": ["read"], "computerUse": {"mode": "auto"}}),
    );
    let session = Arc::new(tokio::sync::Mutex::new(
        SessionManager::create_in_memory(&workspace, "chat", "chat-m", ThinkingLevel::Off, None)
            .unwrap(),
    ));
    let (status, error, statuses) = run_route_with_statuses(
        &session,
        &dir,
        "/computer Click the test window.",
        "disabled-entry",
    )
    .await;
    assert_eq!(status, "error");
    let error = error.unwrap_or_default();
    assert_eq!(
        error,
        "Tool error: Windows desktop tasks require an interactive main session with desktop tools enabled, outside Plan and Read-Only modes."
    );
    assert!(statuses.is_empty());
    assert!(chat.requests.lock().await.is_empty());
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_desktop_question_round_trip_does_not_approve_or_run_sibling_tools() {
    let (base, agent_dir, workspace) = new_temp_env("desktop_question");
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![
            (
                "early_write",
                "write",
                json!({"file_path": "early.txt", "content": "no"}),
            ),
            (
                "question",
                "ask_user",
                json!({"question": "Which path?", "options": [{"id": "keep", "label": "Keep it"}]}),
            ),
            (
                "late_write",
                "write",
                json!({"file_path": "late.txt", "content": "no"}),
            ),
        ]),
        openai_chat_tool_sse(vec![
            (
                "blocked_write",
                "write",
                json!({"file_path": "blocked.txt", "content": "no"}),
            ),
            ("blocked_bash", "bash", json!({"command": "echo no"})),
        ]),
        openai_chat_text_sse("Stayed in Plan Mode."),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );

    let mut manager =
        SessionManager::create_in_memory(&workspace, "oai", "m", ThinkingLevel::Off, None).unwrap();
    manager
        .append_payload(SessionPayload::PlanModeChange { plan_mode: true })
        .unwrap();
    let session_id = manager.header.id.clone();
    let session = Arc::new(tokio::sync::Mutex::new(manager));
    let state = Arc::new(AppRuntimeState::new());
    let handle = ActiveRunHandle::new("desktop-question".to_string());
    state.active_runs.insert(session_id.clone(), handle.clone());
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let desktop_channel = tauri::ipc::Channel::new(move |body| {
        let event: AgentStreamEvent = body.deserialize().unwrap();
        let _ = sender.send(event);
        Ok(())
    });
    let task = tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session),
        session_id.clone(),
        handle.run_id.clone(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Ask first.".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle.clone(),
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            permission_mode_override: Some("readonly".to_string()),
            ..Default::default()
        },
        EventSink::Tauri(desktop_channel),
    ));

    let mut blocked_calls = 0;
    let mut result_count = 0;
    while let Some(event) = recv_ev(&mut receiver).await {
        match event {
            AgentStreamEvent::UserQuestionRequested {
                run_id,
                request_id,
                question,
            } => {
                assert_eq!(question.question, "Which path?");
                assert!(!workspace.join("early.txt").exists());
                assert!(!workspace.join("late.txt").exists());
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                user_question::resolve(
                    &handle,
                    &run_id,
                    &request_id,
                    UserQuestionReply::Answer {
                        option_id: Some("keep".to_string()),
                        option_ids: None,
                        text: Some("  Keep the old API.  ".to_string()),
                    },
                )
                .unwrap();
                assert!(user_question::resolve(
                    &handle,
                    &run_id,
                    &request_id,
                    UserQuestionReply::Cancel
                )
                .is_err());
            }
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                is_error,
                result,
                ..
            } if tool_call_id == "question" => {
                assert!(!is_error);
                let details = result.details.unwrap();
                assert_eq!(details["userQuestion"]["optionLabel"], "Keep it");
                assert_eq!(details["userQuestion"]["text"], "Keep the old API.");
                result_count += 1;
            }
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                is_error,
                ..
            } if matches!(
                tool_call_id.as_str(),
                "early_write" | "late_write" | "blocked_write" | "blocked_bash"
            ) =>
            {
                assert!(is_error);
                blocked_calls += 1;
            }
            AgentStreamEvent::PlanModeChanged { plan_mode: false }
            | AgentStreamEvent::ToolApprovalRequested { .. } => {
                panic!("question changed approval state")
            }
            AgentStreamEvent::RunFinished { status, .. } => {
                assert_eq!(status, "completed");
                break;
            }
            _ => {}
        }
    }
    task.await.unwrap();
    assert_eq!(result_count, 1);
    assert_eq!(blocked_calls, 4);
    assert!(handle.pending_user_question.lock().unwrap().is_none());
    for file in ["early.txt", "late.txt", "blocked.txt"] {
        assert!(!workspace.join(file).exists());
    }
    let requests = server.requests.lock().await;
    assert!(requests[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .any(|tool| tool["function"]["name"] == "ask_user"));
    assert!(requests[1]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|message| {
            message["role"] == "tool"
                && message["content"]
                    .as_str()
                    .is_some_and(|text| text.contains("Keep the old API."))
        }));
    let report = serde_json::to_value(state.run_reports.latest(&session_id).unwrap()).unwrap();
    assert_eq!(report["runId"], handle.run_id.as_str());
    assert_eq!(report["protocol"], "openai-completions");
    let rows = report["rows"].as_array().unwrap();
    let timing = |phase: &str| {
        rows.iter()
            .find(|row| row["phase"] == phase)
            .and_then(|row| row["durationMs"].as_u64())
            .unwrap()
    };
    let question_ms = timing("question");
    assert!(question_ms >= 25);
    assert_eq!(rows.last().unwrap()["status"], "completed");
    assert!(!report.to_string().contains("Keep the old API"));
    eprintln!(
        "diagnostics baseline: first output {} ms; question wait {question_ms} ms; first request tool schema {} bytes",
        timing("firstOutput"),
        serde_json::to_vec(&requests[0]["tools"]).unwrap().len()
    );
    assert!(
        session
            .lock()
            .await
            .build_context(&PiSettings::default())
            .plan_mode
    );
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_question_without_desktop_answer_channel_fails_without_waiting() {
    let (base, agent_dir, workspace) = new_temp_env("unavailable_question");
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![(
            "question",
            "ask_user",
            json!({"question": "Which path?"}),
        )]),
        openai_chat_text_sse("No answer channel."),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );
    let manager =
        SessionManager::create_in_memory(&workspace, "oai", "m", ThinkingLevel::Off, None).unwrap();
    let session_id = manager.header.id.clone();
    let handle = ActiveRunHandle::new("no-desktop-question".to_string());
    let (sender, mut receiver) = mpsc::unbounded_channel();
    tokio::spawn(start_agent_run_with_sink(
        Arc::new(AppRuntimeState::new()),
        Arc::new(tokio::sync::Mutex::new(manager)),
        session_id,
        handle.run_id.clone(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Ask first.".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            ..Default::default()
        },
        EventSink::Channel(sender),
    ));

    let mut failures = 0;
    while let Some(event) =
        tokio::time::timeout(std::time::Duration::from_secs(10), receiver.recv())
            .await
            .unwrap()
    {
        match event {
            AgentStreamEvent::UserQuestionRequested { .. } => {
                panic!("requested an answer with no desktop channel")
            }
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                is_error,
                result,
                ..
            } if tool_call_id == "question" => {
                assert!(is_error);
                assert!(
                    format!("{:?}", result.content).contains("no enabled desktop answer channel")
                );
                failures += 1;
            }
            AgentStreamEvent::RunFinished { status, .. } => {
                assert_eq!(status, "completed");
                break;
            }
            _ => {}
        }
    }
    assert_eq!(failures, 1);
    let requests = server.requests.lock().await;
    assert!(!requests[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .any(|tool| tool["function"]["name"] == "ask_user"));
    assert!(!requests[0]["tools"]
        .to_string()
        .contains("computer_windows"));
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_plan_mode_and_goal_mode_and_rpc_loop() {
    let (base, agent_dir, ws) = new_temp_env("modes_rpc");

    // Part A: mutations are blocked until the plan is approved, including within one batch.
    std::fs::write(ws.join("existing.txt"), "original").unwrap();
    let srv = MockServer::start(vec![
        openai_chat_tool_sse(vec![
            ("read_first", "read", json!({ "file_path": "existing.txt" })),
            ("blocked_write", "write", json!({ "file_path": "blocked.txt", "content": "no" })),
            ("blocked_edit", "edit", json!({ "file_path": "existing.txt", "old_string": "original", "new_string": "changed" })),
            ("blocked_bash", "bash", json!({ "command": "echo no > bash.txt" })),
            ("blocked_mcp", "mcp__mock__write", json!({})),
            ("p1", "exit_plan_mode", json!({ "title": "Draft", "plan": "1. Do X" })),
            ("blocked_after_rejection", "write", json!({ "file_path": "rejected.txt", "content": "no" })),
        ]),
        openai_chat_tool_sse(vec![
            ("p2", "exit_plan_mode", json!({ "title": "Final", "plan": "1. Do X\n2. Verify" })),
            ("approved_write", "write", json!({ "file_path": "approved.txt", "content": "yes" })),
        ]),
        openai_chat_text_sse("Plan approved and executed."),
    ])
    .await;

    write_mock_provider_config(
        &agent_dir,
        "oai",
        &srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );

    let mut mgr =
        SessionManager::create_in_memory(&ws, "oai", "m", ThinkingLevel::Off, None).unwrap();
    mgr.append_payload(SessionPayload::PlanModeChange { plan_mode: true })
        .unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_plan".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();
    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_plan".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "plan and ship".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle.clone(),
        AgentRunOptions {
            agent_dir_override: Some(agent_dir.clone()),
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut review_count = 0usize;
    let mut plan_exited = false;
    let mut plan_finished_status = String::new();
    let mut blocked_calls = 0;
    while let Some(ev) = recv_ev(&mut rx).await {
        match ev {
            AgentStreamEvent::PlanReviewRequested { .. } => {
                review_count += 1;
                let pending = handle.pending_plan_review.lock().unwrap().take().unwrap();
                if review_count == 1 {
                    let _ = pending.responder.send(PlanReviewDecision {
                        approved: false,
                        feedback: Some("Add step 2".to_string()),
                    });
                } else {
                    let _ = pending.responder.send(PlanReviewDecision {
                        approved: true,
                        feedback: None,
                    });
                }
            }
            AgentStreamEvent::PlanModeChanged { plan_mode } if !plan_mode => {
                plan_exited = true;
            }
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                is_error,
                result,
                ..
            } if tool_call_id.starts_with("blocked_") => {
                assert!(is_error);
                assert!(format!("{:?}", result.content).contains("Blocked by Plan Mode"));
                blocked_calls += 1;
            }
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                is_error,
                ..
            } if tool_call_id == "read_first" || tool_call_id == "approved_write" => {
                assert!(!is_error, "{tool_call_id} must be permitted");
            }
            AgentStreamEvent::RunFinished { status, .. } => {
                plan_finished_status = status;
                break;
            }
            _ => {}
        }
    }
    assert_eq!(review_count, 2);
    assert_eq!(blocked_calls, 5);
    assert!(plan_exited);
    assert_eq!(plan_finished_status, "completed");
    for name in ["blocked.txt", "bash.txt", "rejected.txt"] {
        assert!(
            !ws.join(name).exists(),
            "unexpected Plan Mode change: {name}"
        );
    }
    assert_eq!(
        std::fs::read_to_string(ws.join("existing.txt")).unwrap(),
        "original"
    );
    assert_eq!(
        std::fs::read_to_string(ws.join("approved.txt")).unwrap(),
        "yes"
    );

    // Part B: Goal Mode automatic round continuation & completion
    let init_goal = human_goal_action(None, "set", Some("Ship feature"), Some(3), 3)
        .unwrap()
        .unwrap();
    let goal_srv = MockServer::start(vec![
        // Turn 1: stops without complete -> auto-continuation bumps revision 1 -> 2 and injects <goal_continue>
        openai_chat_text_sse("Working step 1"),
        // Turn 2: calls update_goal(complete) with expected revision 2
        openai_chat_tool_sse(vec![
            (
                "g1",
                "update_goal",
                json!({ "goal_id": init_goal.goal_id, "revision": 2, "action": "complete", "summary": "Verified" }),
            ),
        ]),
        // Turn 3: final summary
        openai_chat_text_sse("Goal finished cleanly"),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &goal_srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );

    let mut gmgr =
        SessionManager::create_in_memory(&ws, "oai", "m", ThinkingLevel::Off, None).unwrap();
    gmgr.append_payload(SessionPayload::GoalUpdate {
        goal: Some(init_goal.clone()),
    })
    .unwrap();
    let gsid = gmgr.header.id.clone();
    let gs_arc = Arc::new(tokio::sync::Mutex::new(gmgr));
    state.sessions.insert(gsid.clone(), Arc::clone(&gs_arc));
    let ghandle = ActiveRunHandle::new("r_goal".to_string());
    state.active_runs.insert(gsid.clone(), ghandle.clone());
    let (gtx, mut grx) = mpsc::unbounded_channel();
    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&gs_arc),
        gsid,
        "r_goal".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "execute goal".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        ghandle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir.clone()),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(gtx),
    ));

    let mut saw_round1 = false;
    let mut saw_complete = false;
    let mut goal_status = String::new();
    while let Some(ev) = recv_ev(&mut grx).await {
        match ev {
            AgentStreamEvent::GoalUpdated { goal: Some(g) } => {
                if g.rounds_used == 1 {
                    saw_round1 = true;
                }
                if g.phase == GoalPhase::Complete {
                    saw_complete = true;
                }
            }
            AgentStreamEvent::RunFinished { status, .. } => {
                goal_status = status;
                break;
            }
            _ => {}
        }
    }
    assert!(saw_round1);
    assert!(saw_complete);
    assert_eq!(goal_status, "completed");
    let greqs = goal_srv.requests.lock().await;
    assert_eq!(greqs.len(), 3);
    assert!(greqs[1]
        .to_string()
        .contains("<goal_continue round=\\\"1\\\""));

    // Part C: Headless RPC mode full protocol roundtrip
    let rpc_srv = MockServer::start(vec![openai_chat_text_sse("RPC reply OK")]).await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &rpc_srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        65_536,
    );
    let rpc_mgr =
        SessionManager::create_in_memory(&ws, "oai", "m", ThinkingLevel::Off, None).unwrap();
    let (client_tx, server_rx) = tokio::io::duplex(64 * 1024);
    let (server_tx, client_rx) = tokio::io::duplex(64 * 1024);
    let agent_dir_clone = agent_dir.clone();
    let rpc_task = tokio::spawn(async move {
        run_rpc_io(
            server_rx,
            server_tx,
            rpc_mgr,
            AgentRunOptions::default(),
            Some(agent_dir_clone),
        )
        .await
        .unwrap();
    });

    let mut writer = client_tx;
    let mut reader = BufReader::new(client_rx).lines();
    let html_out = base.join("rpc_export.html");

    for line in [
        json!({ "id": "1", "type": "get_state" }).to_string(),
        json!({ "id": "stats", "type": "get_session_stats" }).to_string(),
        json!({ "id": "2", "type": "set_session_name", "name": "RPC Enterprise Test" }).to_string(),
        json!({ "id": "3", "type": "prompt", "message": "hello over rpc" }).to_string(),
    ] {
        writer
            .write_all(format!("{line}\n").as_bytes())
            .await
            .unwrap();
        writer.flush().await.unwrap();
    }

    let mut state_stats = None;
    let mut saw_stats_ok = false;
    let mut saw_name_ok = false;
    let mut saw_run_finished = false;
    while let Ok(Some(resp_line)) = reader.next_line().await {
        let v: Value = serde_json::from_str(&resp_line).unwrap();
        if v.get("id").and_then(|x| x.as_str()) == Some("1") {
            assert_eq!(v["success"], true);
            assert_eq!(v["data"]["contextStats"]["contextWindow"], 65_536);
            state_stats = Some(v["data"]["contextStats"].clone());
        } else if v.get("id").and_then(|x| x.as_str()) == Some("stats") {
            assert_eq!(v["success"], true);
            assert_eq!(Some(&v["data"]), state_stats.as_ref());
            saw_stats_ok = true;
        } else if v.get("id").and_then(|x| x.as_str()) == Some("2") {
            assert_eq!(v["success"], true);
            saw_name_ok = true;
        } else if v.get("type").and_then(|x| x.as_str()) == Some("runFinished") {
            assert_eq!(v["status"], "completed");
            saw_run_finished = true;
            break;
        }
    }
    assert!(saw_stats_ok && saw_name_ok && saw_run_finished);

    writer
        .write_all(
            format!(
                "{}\n",
                json!({ "id": "4", "type": "export_html", "outputPath": html_out.to_string_lossy() })
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    writer.flush().await.unwrap();
    while let Ok(Some(resp_line)) = reader.next_line().await {
        let v: Value = serde_json::from_str(&resp_line).unwrap();
        if v.get("id").and_then(|x| x.as_str()) == Some("4") {
            assert_eq!(v["success"], true);
            break;
        }
    }
    drop(writer);
    let _ = rpc_task.await;
    assert!(html_out.is_file());
    let html_content = std::fs::read_to_string(&html_out).unwrap();
    assert!(html_content.contains("RPC reply OK"));

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn enterprise_tools_security_atomic_and_cli_parser() {
    let (base, _agent_dir, ws) = new_temp_env("infra");
    std::fs::create_dir_all(ws.join("sub")).unwrap();
    std::fs::write(ws.join("sub/a.rs"), "alpha\nbeta needle gamma\ndelta\n").unwrap();
    std::fs::write(ws.join("sub/b.txt"), "unrelated line\n").unwrap();
    std::fs::write(ws.join(".gitignore"), "ignored_dir/\n").unwrap();
    std::fs::create_dir_all(ws.join("ignored_dir")).unwrap();
    std::fs::write(ws.join("ignored_dir/secret.rs"), "needle\n").unwrap();

    let ctx = ToolContext {
        cwd: ws.clone(),
        supports_image: false,
        shell_path_override: None,
        output_tx: None,
        allow_outside_workspace: false,
        strict_workspace_reads: false,
        file_rewind: None,
        jobs: None,
        web_search: None,
        ..Default::default()
    };

    // 在仓库根目录测试 .gitignore 与 include 的筛选。
    std::fs::create_dir_all(ws.join(".git")).unwrap();
    let grep_out = GrepTool
        .execute(
            json!({ "pattern": "needle", "include": "*.rs" }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!grep_out.is_error);
    assert!(
        matches!(&grep_out.content[..], [ToolResultContentPart::Text { text }]
        if text == "Found 1 match\n\nsub/a.rs\nLine 2: beta needle gamma"),
        "{:?}",
        grep_out.content
    );

    // find glob match
    let find_out = FindTool
        .execute(json!({ "pattern": "*.rs" }), &ctx, CancellationToken::new())
        .await
        .unwrap();
    let ftxt = format!("{:?}", find_out.content);
    assert!(ftxt.contains("sub/a.rs"));
    assert!(!ftxt.contains("secret.rs"));

    // ls directory listing
    let ls_out = LsTool
        .execute(json!({ "path": "." }), &ctx, CancellationToken::new())
        .await
        .unwrap();
    let ltxt = format!("{:?}", ls_out.content);
    assert!(ltxt.contains("sub/"));

    // Workspace path traversal protection
    assert!(matches!(
        ensure_within_workspace(&ws, &ws.join("../outside.txt")),
        Err(AppError::InvalidArg(_)) | Err(AppError::NotFound(_))
    ));
    let outside = base.join("outside.txt");
    std::fs::write(&outside, "secret").unwrap();
    assert!(matches!(
        read_file_preview(&ws, &outside.to_string_lossy()),
        Err(AppError::InvalidArg(_))
    ));
    assert!(matches!(
        list_workspace_tree(&ws, Some("../agent"), 1),
        Err(AppError::InvalidArg(_))
    ));

    // Concurrent atomic write safety
    let atomic_target = base.join("concurrent.json");
    let mut handles = Vec::new();
    for i in 0..24 {
        let p = atomic_target.clone();
        handles.push(tokio::spawn(async move {
            let payload = serde_json::to_vec(&json!({ "worker": i, "ok": true })).unwrap();
            write_file_atomic(&p, &payload).unwrap();
        }));
    }
    for h in handles {
        h.await.unwrap();
    }
    let final_bytes = std::fs::read(&atomic_target).unwrap();
    let parsed_json: Value = serde_json::from_slice(&final_bytes).unwrap();
    assert_eq!(parsed_json["ok"], true);

    // CLI argument parsing coverage
    let cli = parse_cli_args(&[
        "-p".into(),
        "--mode".into(),
        "json".into(),
        "--tools".into(),
        "read,grep,find,ls".into(),
        "--model".into(),
        "openai/gpt-4o:high".into(),
        "@sub/a.rs".into(),
        "Explain this file".into(),
    ])
    .unwrap();
    assert!(cli.print);
    assert_eq!(cli.mode.as_deref(), Some("json"));
    assert_eq!(
        cli.tools.as_deref(),
        Some(&["read".into(), "grep".into(), "find".into(), "ls".into()][..])
    );
    assert_eq!(cli.files, vec!["sub/a.rs"]);
    assert_eq!(cli.messages, vec!["Explain this file"]);

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_file_tools_ergonomics_and_clean_paths() {
    let (base, _agent_dir, ws) = new_temp_env("file_tools");
    std::fs::create_dir_all(ws.join("sub")).unwrap();
    std::fs::write(
        ws.join("sub/a.rs"),
        "one\nmatch1\nthree\nfour\nfive\nsix\nmatch2\n",
    )
    .unwrap();
    std::fs::write(ws.join("empty.txt"), "").unwrap();

    let outside_file = base.join("outside.rs");
    std::fs::write(&outside_file, "hit outside\n").unwrap();

    let ctx = ToolContext {
        cwd: ws.clone(),
        supports_image: false,
        shell_path_override: None,
        output_tx: None,
        allow_outside_workspace: false,
        strict_workspace_reads: false,
        file_rewind: None,
        jobs: None,
        web_search: None,
        ..Default::default()
    };

    // 1. 目录不是文件，错误信息不应包含 Windows 扩展路径前缀。
    let read_dir = ReadTool
        .execute(
            json!({ "file_path": "sub" }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(read_dir.is_error);
    let rdir_txt = format!("{:?}", read_dir.content);
    assert!(!rdir_txt.contains(r"\\?\"), "{rdir_txt}");
    assert!(rdir_txt.contains("not a regular file"), "{rdir_txt}");

    // 2. Reading an empty file succeeds cleanly without bogus `1| `.
    let read_empty = ReadTool
        .execute(
            json!({ "file_path": "empty.txt" }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!read_empty.is_error);
    let empty_txt = format!("{:?}", read_empty.content);
    assert!(
        empty_txt.contains("(End of file - total 0 lines)"),
        "{empty_txt}"
    );
    assert_eq!(read_empty.details.unwrap()["lines"], json!([]));

    // 3. `edit` and `write` on directory reject gracefully without panics or `\\?\`.
    let edit_dir = EditTool
        .execute(
            json!({ "file_path": "sub", "old_string": "x", "new_string": "y" }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(edit_dir.is_error);
    assert!(format!("{:?}", edit_dir.content).contains("not a regular file"));

    let write_dir = WriteTool
        .execute(
            json!({ "file_path": "sub", "content": "hi" }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(write_dir.is_error);
    assert!(format!("{:?}", write_dir.content).contains("not a regular file"));

    // 4. `find` inside subdirectory returns workspace-relative `sub/a.rs` directly usable by `read`.
    let find_sub = FindTool
        .execute(
            json!({ "pattern": "./*.rs", "path": "sub" }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!find_sub.is_error);
    let fsub_txt = format!("{:?}", find_sub.content);
    assert!(fsub_txt.contains("sub/a.rs"), "{fsub_txt}");

    std::fs::create_dir_all(ws.join("sub/nested")).unwrap();
    std::fs::write(ws.join("sub/nested/file.txt"), "sample").unwrap();
    for pattern in ["nested/*.txt", "sub/nested/*.txt", "file.txt"] {
        let result = FindTool
            .execute(
                json!({"path":"sub", "pattern":pattern}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!result.is_error);
        assert!(
            matches!(&result.content[..], [ToolResultContentPart::Text { text }] if text == "sub/nested/file.txt"),
            "{pattern}: {:?}",
            result.content
        );
    }
    for args in [json!({"path":"sub"}), json!({"pattern":"  "})] {
        let result = FindTool
            .execute(args, &ctx, CancellationToken::new())
            .await
            .unwrap();
        assert!(result.is_error);
        assert!(
            matches!(&result.content[..], [ToolResultContentPart::Text { text }] if text.contains("*.rs") && text.contains("`ls`"))
        );
    }

    // 5. 同一文件的多个匹配共用文件标题。
    let grep_ctx = GrepTool
        .execute(
            json!({ "pattern": "match", "include": "*.rs" }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!grep_ctx.is_error);
    let gctx_txt = format!("{:?}", grep_ctx.content);
    assert!(gctx_txt.contains("Line 2: match1"), "{gctx_txt}");
    assert!(gctx_txt.contains("Line 7: match2"), "{gctx_txt}");

    // 6. `grep` on a single outside file (Full Access) retains its file path and strips `\\?\`.
    let mut full_ctx = ctx.clone();
    full_ctx.allow_outside_workspace = true;
    let grep_out_file = GrepTool
        .execute(
            json!({ "pattern": "outside", "path": outside_file.to_string_lossy() }),
            &full_ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!grep_out_file.is_error);
    let gof_txt = format!("{:?}", grep_out_file.content);
    assert!(
        gof_txt.contains(r"outside.rs\nLine 1: hit outside"),
        "{gof_txt}"
    );
    assert!(!gof_txt.contains(r"\\?\"), "{gof_txt}");
    assert!(!gof_txt.contains("//?/"), "{gof_txt}");

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_write_replaces_bom_crlf_and_read_rejects_negative_offset() {
    let (base, _agent_dir, ws) = new_temp_env("write_bom_read_neg");
    let bom_file = ws.join("bom.txt");
    std::fs::write(&bom_file, b"\xEF\xBB\xBFold\r\nline2\r\n").unwrap();

    let ctx = ToolContext {
        cwd: ws.clone(),
        supports_image: false,
        shell_path_override: None,
        output_tx: None,
        allow_outside_workspace: false,
        strict_workspace_reads: false,
        file_rewind: None,
        jobs: None,
        web_search: None,
        ..Default::default()
    };

    // Canonical write replaces the complete UTF-8 content without preserving prior BOM/line endings.
    let wout = WriteTool
        .execute(
            json!({ "file_path": "bom.txt", "content": "新内容\n第二行\n" }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!wout.is_error, "{:?}", wout.content);
    let raw = std::fs::read(&bom_file).unwrap();
    assert_eq!(std::str::from_utf8(&raw).unwrap(), "新内容\n第二行\n");

    // Negative / zero `offset` and `limit` fail fast instead of clamping silently to 1.
    let neg_read = ReadTool
        .execute(
            json!({ "file_path": "bom.txt", "offset": -2 }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(neg_read.is_error);
    let neg_txt = format!("{:?}", neg_read.content);
    assert!(neg_txt.contains("positive integer"), "{neg_txt}");

    let zero_limit = ReadTool
        .execute(
            json!({ "file_path": "bom.txt", "limit": 0 }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(zero_limit.is_error);

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_runner_background_bash_does_not_block_turn() {
    let (base, agent_dir, ws) = new_temp_env("bg_runner");
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![(
            "tc_bg",
            "bash",
            json!({ "command": "echo runner-bg-started; sleep 25", "run_in_background": true }),
        )]),
        openai_chat_text_sse("Background job launched without blocking."),
    ])
    .await;

    write_mock_provider_config(
        &agent_dir,
        "mock-oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "gpt-mock",
        128_000,
    );

    let mgr =
        SessionManager::create_in_memory(&ws, "mock-oai", "gpt-mock", ThinkingLevel::Off, None)
            .unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));

    let handle = ActiveRunHandle::new("r_bg".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();

    let t0 = std::time::Instant::now();
    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_bg".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Start background command".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut launched_job_id = None;
    let mut final_status = String::new();
    while let Some(ev) = recv_ev(&mut rx).await {
        match ev {
            AgentStreamEvent::ToolExecEnd {
                tool_name, result, ..
            } if tool_name == "bash" => {
                launched_job_id = result
                    .details
                    .as_ref()
                    .and_then(|d| d.get("jobId"))
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string);
            }
            AgentStreamEvent::RunFinished { status, .. } => {
                final_status = status;
                break;
            }
            _ => {}
        }
    }

    assert_eq!(final_status, "completed");
    assert!(
        t0.elapsed() < std::time::Duration::from_secs(5),
        "agent turn blocked waiting for 25s background bash job: {:?}",
        t0.elapsed()
    );
    let job_id = launched_job_id.expect("expected jobId in bash ToolExecEnd details");
    let context = ToolContext {
        cwd: ws.clone(),
        jobs: Some(pragent_lib::tools::jobs::JobContext::new(
            Arc::clone(&state.jobs),
            sid.clone(),
            ws.clone(),
            "another-run".to_string(),
            None,
        )),
        ..Default::default()
    };

    // Verify job is still running cleanly after the turn completed, then kill it.
    let status_out = BashTool
        .execute(
            json!({ "job_id": job_id }),
            &context,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(
        format!("{:?}", status_out.content).contains("status=running"),
        "{:?}",
        status_out.content
    );
    let _ = BashTool
        .execute(
            json!({ "job_id": job_id, "kill": true }),
            &context,
            CancellationToken::new(),
        )
        .await;

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_internal_permission_overrides_preserve_readonly_and_approval_gates() {
    let (base, agent_dir, ws) = new_temp_env("perm_gates");
    std::fs::write(ws.join("existing.txt"), "hello world").unwrap();

    // Phase A: readOnly allows `read` and blocks mutating tools (`write`, `bash`)
    let server_ro = MockServer::start(vec![
        openai_chat_tool_sse(vec![
            ("tc_r", "read", json!({ "file_path": "existing.txt" })),
            (
                "tc_w",
                "write",
                json!({ "file_path": "blocked.txt", "content": "nope" }),
            ),
            ("tc_b", "bash", json!({ "command": "echo should_not_run" })),
            (
                "tc_nav",
                "code_navigate",
                json!({ "path":"main.go", "line":1,"column":1,"mode":"definition" }),
            ),
        ]),
        openai_chat_text_sse("ReadOnly complete"),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server_ro.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );

    let mgr = SessionManager::create_in_memory(&ws, "oai", "m", ThinkingLevel::Off, None).unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_ro".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid,
        "r_ro".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "test readonly".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir.clone()),
            permission_mode_override: Some("readOnly".into()),
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut ro_errors = Vec::new();
    while let Some(ev) = recv_ev(&mut rx).await {
        match ev {
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                is_error,
                result,
                ..
            } => {
                ro_errors.push((tool_call_id, is_error, format!("{:?}", result.content)));
            }
            AgentStreamEvent::RunFinished { status, .. } => {
                assert_eq!(status, "completed");
                break;
            }
            _ => {}
        }
    }
    assert!(
        !ws.join("blocked.txt").exists(),
        "write must be blocked in readOnly"
    );
    assert!(ro_errors.iter().any(|(id, err, _)| id == "tc_r" && !err));
    assert!(ro_errors
        .iter()
        .any(|(id, err, txt)| id == "tc_w" && *err && txt.contains("Read-Only")));
    assert!(ro_errors
        .iter()
        .any(|(id, err, txt)| id == "tc_b" && *err && txt.contains("Read-Only")));

    assert!(ro_errors
        .iter()
        .any(|(id, err, txt)| id == "tc_nav" && *err && txt.contains("Read-Only")));

    // Phase B: confirm gates mutating tools, honors deny feedback, and remembers allow_for_session
    let server_cf = MockServer::start(vec![
        openai_chat_tool_sse(vec![
            (
                "tc_deny",
                "write",
                json!({ "file_path": "denied.txt", "content": "x" }),
            ),
            (
                "tc_allow_sess",
                "write",
                json!({ "file_path": "b.txt", "content": "ok1" }),
            ),
            (
                "tc_auto_sess",
                "write",
                json!({ "content": "ok1", "file_path": "b.txt" }),
            ),
            (
                "tc_changed_args",
                "write",
                json!({ "file_path": "c.txt", "content": "ok2" }),
            ),
            (
                "tc_enable_plan_while_waiting",
                "write",
                json!({ "file_path": "d.txt", "content": "no" }),
            ),
        ]),
        openai_chat_text_sse("Confirm complete"),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server_cf.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );

    let mgr2 = SessionManager::create_in_memory(&ws, "oai", "m", ThinkingLevel::Off, None).unwrap();
    let sid2 = mgr2.header.id.clone();
    let state2 = Arc::new(AppRuntimeState::new());
    let session_arc2 = Arc::new(tokio::sync::Mutex::new(mgr2));
    state2
        .sessions
        .insert(sid2.clone(), Arc::clone(&session_arc2));
    let handle2 = ActiveRunHandle::new("r_cf".to_string());
    state2.active_runs.insert(sid2.clone(), handle2.clone());
    let (tx2, mut rx2) = mpsc::unbounded_channel();

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state2),
        Arc::clone(&session_arc2),
        sid2,
        "r_cf".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "test confirm".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle2.clone(),
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            permission_mode_override: Some("confirm".into()),
            non_interactive: false,
            ..Default::default()
        },
        EventSink::Channel(tx2),
    ));

    let mut approval_prompts = Vec::new();
    let mut deny_msg_seen = false;
    let mut plan_denial_seen = false;
    while let Some(ev) = recv_ev(&mut rx2).await {
        match ev {
            AgentStreamEvent::ToolApprovalRequested { tool_call_id, .. } => {
                if tool_call_id == "tc_enable_plan_while_waiting" {
                    session_arc2
                        .lock()
                        .await
                        .append_payload(SessionPayload::PlanModeChange { plan_mode: true })
                        .unwrap();
                }
                let pending = handle2
                    .pending_tool_approval
                    .lock()
                    .unwrap()
                    .take()
                    .unwrap();
                let decision = if tool_call_id == "tc_deny" {
                    ToolApprovalDecision {
                        approved: false,
                        allow_for_session: false,
                        feedback: Some("Do not create denied.txt".to_string()),
                    }
                } else {
                    ToolApprovalDecision {
                        approved: true,
                        allow_for_session: true,
                        feedback: None,
                    }
                };
                let _ = pending.responder.send(decision);
                approval_prompts.push(tool_call_id);
            }
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                is_error,
                result,
                ..
            } if tool_call_id == "tc_enable_plan_while_waiting" => {
                assert!(is_error);
                plan_denial_seen = format!("{:?}", result.content).contains("Blocked by Plan Mode");
            }
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                is_error,
                result,
                ..
            } if tool_call_id == "tc_deny" => {
                assert!(is_error);
                deny_msg_seen =
                    format!("{:?}", result.content).contains("Do not create denied.txt");
            }
            AgentStreamEvent::RunFinished { status, .. } => {
                assert_eq!(status, "completed");
                break;
            }
            _ => {}
        }
    }

    assert_eq!(
        approval_prompts,
        [
            "tc_deny",
            "tc_allow_sess",
            "tc_changed_args",
            "tc_enable_plan_while_waiting"
        ]
    );
    assert!(deny_msg_seen);
    assert!(plan_denial_seen);
    assert!(!ws.join("denied.txt").exists());
    assert!(!ws.join("d.txt").exists());
    assert_eq!(std::fs::read_to_string(ws.join("b.txt")).unwrap(), "ok1");
    assert_eq!(std::fs::read_to_string(ws.join("c.txt")).unwrap(), "ok2");

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_sse_error_truncated_eof_steering_and_malformed_tool() {
    let (base, agent_dir, ws) = new_temp_env("sse_steer_malformed");
    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            retry: Some(RetrySettings {
                enabled: Some(false),
                max_retries: Some(0),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();

    // 1. HTTP 200 SSE error frame must fail the run rather than report completed
    let err_srv = MockServer::start(vec![MockHttpReply::Sse {
        chunks: vec!["data: {\"error\":{\"message\":\"upstream overloaded\"}}\n\n".to_string()],
        delay_per_chunk_ms: 0,
    }])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "p-sse-err",
        &err_srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m1",
        128_000,
    );
    {
        let mgr =
            SessionManager::create_in_memory(&ws, "p-sse-err", "m1", ThinkingLevel::Off, None)
                .unwrap();
        let sid = mgr.header.id.clone();
        let state = Arc::new(AppRuntimeState::new());
        let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
        state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
        let handle = ActiveRunHandle::new("r_err".to_string());
        state.active_runs.insert(sid.clone(), handle.clone());
        let (tx, mut rx) = mpsc::unbounded_channel();
        tokio::spawn(start_agent_run_with_sink(
            Arc::clone(&state),
            Arc::clone(&session_arc),
            sid,
            "r_err".to_string(),
            AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "trigger sse error".to_string(),
                }],
                timestamp: Utc::now().timestamp_millis(),
            },
            handle,
            AgentRunOptions {
                agent_dir_override: Some(agent_dir.clone()),
                non_interactive: true,
                ..Default::default()
            },
            EventSink::Channel(tx),
        ));

        let mut finished = None;
        while let Some(ev) = recv_ev(&mut rx).await {
            if let AgentStreamEvent::RunFinished { status, error, .. } = ev {
                finished = Some((status, error));
                break;
            }
        }
        let (status, error) = finished.expect("RunFinished");
        assert_eq!(status, "error");
        assert!(error.unwrap_or_default().contains("upstream overloaded"));
    }

    // 2. Unexpected premature SSE EOF (no finish_reason and no [DONE]) must error
    let eof_srv = MockServer::start(vec![MockHttpReply::Sse {
        chunks: vec![
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"half\"}}]}\n\n".to_string(),
        ],
        delay_per_chunk_ms: 0,
    }])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "p-sse-eof",
        &eof_srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m1",
        128_000,
    );
    {
        let mgr =
            SessionManager::create_in_memory(&ws, "p-sse-eof", "m1", ThinkingLevel::Off, None)
                .unwrap();
        let sid = mgr.header.id.clone();
        let state = Arc::new(AppRuntimeState::new());
        let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
        state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
        let handle = ActiveRunHandle::new("r_eof".to_string());
        state.active_runs.insert(sid.clone(), handle.clone());
        let (tx, mut rx) = mpsc::unbounded_channel();
        tokio::spawn(start_agent_run_with_sink(
            Arc::clone(&state),
            Arc::clone(&session_arc),
            sid,
            "r_eof".to_string(),
            AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "trigger truncated eof".to_string(),
                }],
                timestamp: Utc::now().timestamp_millis(),
            },
            handle,
            AgentRunOptions {
                agent_dir_override: Some(agent_dir.clone()),
                non_interactive: true,
                ..Default::default()
            },
            EventSink::Channel(tx),
        ));

        let mut finished_status = String::new();
        while let Some(ev) = recv_ev(&mut rx).await {
            if let AgentStreamEvent::RunFinished { status, .. } = ev {
                finished_status = status;
                break;
            }
        }
        assert_eq!(finished_status, "error");
    }

    // 3. Malformed tool call JSON args rejected with is_error + 4. Text-only turn drains steering queue
    let bad_tool_chunk_1 = json!({
        "choices": [{
            "index": 0,
            "delta": {
                "tool_calls": [{
                    "index": 0,
                    "id": "tc_bad",
                    "type": "function",
                    "function": { "name": "write", "arguments": "" }
                }]
            }
        }]
    });
    let bad_tool_chunk_2 = json!({
        "choices": [{
            "index": 0,
            "delta": {
                "tool_calls": [{
                    "index": 0,
                    "function": { "arguments": "{not_valid_json" }
                }]
            }
        }]
    });
    let bad_tool_finish = json!({
        "choices": [{ "index": 0, "delta": {}, "finish_reason": "tool_calls" }],
        "usage": { "prompt_tokens": 50, "completion_tokens": 10, "total_tokens": 60 }
    });
    let text_turn_part_1 = json!({
        "choices": [{ "index": 0, "delta": { "content": "First text" } }]
    });
    let text_turn_end = json!({
        "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
        "usage": { "prompt_tokens": 80, "completion_tokens": 12, "total_tokens": 92 }
    });

    let srv = MockServer::start(vec![
        MockHttpReply::Sse {
            chunks: vec![
                format!("data: {bad_tool_chunk_1}\n\n"),
                format!("data: {bad_tool_chunk_2}\n\n"),
                format!("data: {bad_tool_finish}\n\n"),
                "data: [DONE]\n\n".to_string(),
            ],
            delay_per_chunk_ms: 0,
        },
        MockHttpReply::Sse {
            chunks: vec![
                format!("data: {text_turn_part_1}\n\n"),
                format!("data: {text_turn_end}\n\n"),
                "data: [DONE]\n\n".to_string(),
            ],
            delay_per_chunk_ms: 35,
        },
        openai_chat_text_sse("Steered follow-through"),
    ])
    .await;

    write_mock_provider_config(
        &agent_dir,
        "p-combo",
        &srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m1",
        128_000,
    );
    {
        let mgr = SessionManager::create_in_memory(&ws, "p-combo", "m1", ThinkingLevel::Off, None)
            .unwrap();
        let sid = mgr.header.id.clone();
        let state = Arc::new(AppRuntimeState::new());
        let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
        state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
        let handle = ActiveRunHandle::new("r_combo".to_string());
        state.active_runs.insert(sid.clone(), handle.clone());
        let (tx, mut rx) = mpsc::unbounded_channel();

        tokio::spawn(start_agent_run_with_sink(
            Arc::clone(&state),
            Arc::clone(&session_arc),
            sid,
            "r_combo".to_string(),
            AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "bad json then steer on text".to_string(),
                }],
                timestamp: Utc::now().timestamp_millis(),
            },
            handle.clone(),
            AgentRunOptions {
                agent_dir_override: Some(agent_dir),
                non_interactive: true,
                ..Default::default()
            },
            EventSink::Channel(tx),
        ));

        let mut malformed_err_seen = false;
        let mut steer_injected = false;
        let mut user_appended_seen = false;
        let mut text_buf = String::new();
        let mut finished_status = String::new();
        while let Some(ev) = recv_ev(&mut rx).await {
            match ev {
                AgentStreamEvent::ToolExecEnd {
                    tool_call_id,
                    is_error,
                    result,
                    ..
                } if tool_call_id == "tc_bad" => {
                    assert!(is_error);
                    let s = serde_json::to_string(&result).unwrap();
                    assert!(s.contains("Malformed JSON arguments"));
                    malformed_err_seen = true;
                }
                AgentStreamEvent::UserMessageAppended { entry } => {
                    if let pragent_lib::session::schema::DisplayEntry::Message { message, .. } =
                        *entry
                    {
                        if matches!(message, pragent_lib::llm::AgentMessage::User { .. }) {
                            user_appended_seen = true;
                        }
                    }
                }
                AgentStreamEvent::TextDelta { delta, .. } => {
                    text_buf.push_str(&delta);
                    if !steer_injected && text_buf.contains("First text") {
                        steer_injected = true;
                        let mut mgr = session_arc.lock().await;
                        handle
                            .enqueue_input(
                                &mut mgr,
                                QueuedInput {
                                    id: "steer-on-text".to_string(),
                                    text: "Handle steering now".to_string(),
                                    images: vec![],
                                    mode: "steer".to_string(),
                                    created_at: Utc::now().timestamp_millis(),
                                },
                            )
                            .unwrap();
                    }
                }
                AgentStreamEvent::RunFinished { status, .. } => {
                    finished_status = status;
                    break;
                }
                _ => {}
            }
        }
        assert!(
            malformed_err_seen,
            "expected malformed JSON tool error event"
        );
        assert!(
            steer_injected,
            "expected steer queued during text-only turn"
        );
        assert!(
            user_appended_seen,
            "expected UserMessageAppended event when steering message is drained into session"
        );
        assert_eq!(finished_status, "completed");
        assert!(text_buf.contains("First text"));
        assert!(text_buf.contains("Steered follow-through"));
        assert_eq!(srv.requests.lock().await.len(), 3);
    }

    let _ = std::fs::remove_dir_all(base);
}

#[derive(Clone)]
struct RoutedMockServer {
    base_url: String,
    requests: Arc<tokio::sync::Mutex<Vec<Value>>>,
}

impl RoutedMockServer {
    async fn start<F>(handler: F) -> Self
    where
        F: Fn(&Value, usize) -> MockHttpReply + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let reqs_ref = Arc::clone(&requests);
        let handler = Arc::new(handler);

        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let reqs_ref = Arc::clone(&reqs_ref);
                let handler = Arc::clone(&handler);
                tokio::spawn(async move {
                    let body_json = read_http_request_json(&mut socket)
                        .await
                        .unwrap_or_else(|| json!({}));
                    let seq = {
                        let mut g = reqs_ref.lock().await;
                        let idx = g.len();
                        g.push(body_json.clone());
                        idx
                    };
                    match handler(&body_json, seq) {
                        MockHttpReply::Error { status, body } => {
                            let hdr = format!(
                                "HTTP/1.1 {status} Mock\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                body.len()
                            );
                            let _ = socket.write_all(hdr.as_bytes()).await;
                            let _ = socket.flush().await;
                        }
                        MockHttpReply::Sse {
                            chunks,
                            delay_per_chunk_ms,
                        } => {
                            let hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
                            let _ = socket.write_all(hdr.as_bytes()).await;
                            let _ = socket.flush().await;
                            for c in chunks {
                                if delay_per_chunk_ms > 0 {
                                    tokio::time::sleep(std::time::Duration::from_millis(
                                        delay_per_chunk_ms,
                                    ))
                                    .await;
                                }
                                if socket.write_all(c.as_bytes()).await.is_err() {
                                    break;
                                }
                                let _ = socket.flush().await;
                            }
                        }
                    }
                });
            }
        });

        Self {
            base_url: format!("http://127.0.0.1:{port}/v1"),
            requests,
        }
    }
}

fn count_subagent_notices(req_json: &Value, needle: &str) -> usize {
    req_json["messages"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter(|m| m.to_string().contains(needle))
                .count()
        })
        .unwrap_or(0)
}

#[tokio::test]
async fn e2e_manual_retry_after_tool_and_provider_error_reuses_context() {
    use pragent_lib::agent::runner::InitialUserMessage;
    let (base, agent_dir, ws) = new_temp_env("manual_retry");
    std::fs::write(ws.join("sample.txt"), "saved tool output").unwrap();
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![("read1", "read", json!({"file_path":"sample.txt"}))]),
        MockHttpReply::Error {
            status: 402,
            body: "insufficient_quota".into(),
        },
        MockHttpReply::Sse {
            chunks: vec![
                "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial answer\"}}]}

"
                .into(),
                "data: {\"error\":{\"message\":\"partial stream failed\"}}

"
                .into(),
            ],
            delay_per_chunk_ms: 0,
        },
        openai_chat_text_sse("done"),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "mock",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );
    let session =
        SessionManager::create_in_memory(&ws, "mock", "m", ThinkingLevel::Off, None).unwrap();
    let sid = session.header.id.clone();
    let session = Arc::new(tokio::sync::Mutex::new(session));
    let state = Arc::new(AppRuntimeState::new());
    let mut initial = InitialUserMessage::New(AgentMessage::User {
        content: vec![UserContentPart::Text {
            text: "inspect sample once".into(),
        }],
        timestamp: Utc::now().timestamp_millis(),
    });
    let mut executions = 0;
    for (run, expected) in [
        ("quota", "error"),
        ("partial", "error"),
        ("retry", "completed"),
    ] {
        let (tx, mut rx) = mpsc::unbounded_channel();
        start_agent_run_with_sink(
            state.clone(),
            session.clone(),
            sid.clone(),
            run.into(),
            initial,
            ActiveRunHandle::new(run.into()),
            AgentRunOptions {
                agent_dir_override: Some(agent_dir.clone()),
                non_interactive: true,
                ..Default::default()
            },
            EventSink::Channel(tx),
        )
        .await;
        loop {
            match recv_ev(&mut rx).await.expect("RunFinished") {
                AgentStreamEvent::ToolExecStart { .. } => executions += 1,
                AgentStreamEvent::RunFinished { status, error, .. } => {
                    assert_eq!(status, expected, "{error:?}");
                    if run == "quota" {
                        assert!(error.unwrap().contains("402"));
                    }
                    break;
                }
                _ => {}
            }
        }
        let mgr = session.lock().await;
        let prompts: Vec<_> = mgr
            .entries
            .iter()
            .filter(|e| {
                matches!(
                    e.payload,
                    SessionPayload::Message {
                        message: AgentMessage::User { .. }
                    }
                )
            })
            .collect();
        assert_eq!(prompts.len(), 1);
        let id = &prompts[0].id;
        assert_eq!(mgr.retryable_user_message(id).is_ok(), expected == "error");
        initial = InitialUserMessage::Retry(id.clone());
    }
    assert_eq!(executions, 1);
    let requests = server.requests.lock().await;
    assert_eq!(requests.len(), 4);
    for request in &requests[1..] {
        let messages = request["messages"].to_string();
        assert!(messages.contains("saved tool output"));
        assert_eq!(messages.matches("inspect sample once").count(), 1);
        assert!(!messages.contains("partial answer"));
    }
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_sse_error_persists_partial_and_drops_unfinished_tool_calls() {
    let (base, agent_dir, ws) = new_temp_env("sse_partial_persist");
    let srv = MockServer::start(vec![MockHttpReply::Sse {
        chunks: vec![
            format!(
                "data: {}\n\n",
                json!({"choices":[{"index":0,"delta":{"content":"partial answer"}}]})
            ),
            format!(
                "data: {}\n\n",
                json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"tc_unfinished","type":"function","function":{"name":"bash","arguments":""}}]}}]})
            ),
            format!(
                "data: {}\n\n",
                json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"command\":\"echo hi\"}"}}]}}]})
            ),
            "data: {\"error\":{\"message\":\"partial stream failed\"}}\n\n".to_string(),
        ],
        delay_per_chunk_ms: 0,
    }])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "p-partial",
        &srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m1",
        128_000,
    );
    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            retry: Some(RetrySettings {
                enabled: Some(false),
                max_retries: Some(0),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();

    let mgr =
        SessionManager::create_in_memory(&ws, "p-partial", "m1", ThinkingLevel::Off, None).unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_partial".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();
    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_partial".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "trigger partial sse error".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut message_end = None;
    let mut status = String::new();
    while let Some(ev) = recv_ev(&mut rx).await {
        match ev {
            AgentStreamEvent::MessageEnd {
                entry_id,
                stop_reason,
                ..
            } => message_end = Some((entry_id, stop_reason)),
            AgentStreamEvent::RunFinished { status: s, .. } => {
                status = s;
                break;
            }
            _ => {}
        }
    }
    assert_eq!(status, "error");
    let (entry_id, stop_reason) = message_end.expect("error partial must emit MessageEnd");
    assert!(!entry_id.is_empty());
    assert_eq!(stop_reason, StopReason::Error);

    let mgr = session_arc.lock().await;
    let saved = mgr
        .entries
        .iter()
        .find(|entry| entry.id == entry_id)
        .expect("partial assistant entry must be persisted")
        .clone();
    let SessionPayload::Message { message } = saved.payload else {
        panic!("expected message payload");
    };
    match message {
        AgentMessage::Assistant {
            content,
            stop_reason,
            error_message,
            ..
        } => {
            assert_eq!(stop_reason, Some(StopReason::Error));
            assert!(error_message
                .unwrap_or_default()
                .contains("partial stream failed"));
            assert!(content.iter().any(
                |part| matches!(part, AssistantContentPart::Text { text } if text == "partial answer")
            ));
            assert!(
                !content
                    .iter()
                    .any(|part| matches!(part, AssistantContentPart::ToolCall { .. })),
                "unexecuted tool call must not survive in the persisted partial: {content:?}"
            );
        }
        other => panic!("expected assistant message, got {other:?}"),
    }
    assert!(
        !mgr.entries.iter().any(|entry| matches!(
            &entry.payload,
            SessionPayload::Message {
                message: AgentMessage::ToolResult { tool_call_id, .. }
            } if tool_call_id == "tc_unfinished"
        )),
        "unfinished tool must never be executed"
    );
    drop(mgr);

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_early_error_escalates_auto_promoted_job_for_cross_run_delivery() {
    let (base, agent_dir, ws) = new_temp_env("auto_bg_error");
    let srv = MockServer::start(vec![
        openai_chat_tool_sse(vec![("tc_bg", "bash", json!({ "command": "sleep 30" }))]),
        MockHttpReply::Sse {
            chunks: vec![
                "data: {\"error\":{\"message\":\"provider failed after background launch\"}}\n\n"
                    .to_string(),
            ],
            delay_per_chunk_ms: 0,
        },
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "p-auto-bg",
        &srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m1",
        128_000,
    );
    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            bash_auto_background_secs: Some(1),
            retry: Some(RetrySettings {
                enabled: Some(false),
                max_retries: Some(0),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();

    let mgr =
        SessionManager::create_in_memory(&ws, "p-auto-bg", "m1", ThinkingLevel::Off, None).unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_auto_bg".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();
    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_auto_bg".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "start a foreground command that auto-backgrounds".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut job_id = None;
    let mut status = String::new();
    while let Some(ev) = recv_ev(&mut rx).await {
        match ev {
            AgentStreamEvent::ToolExecEnd {
                tool_name, result, ..
            } if tool_name == "bash" => {
                let details = result.details.as_ref();
                if details
                    .and_then(|d| d.get("autoPromoted"))
                    .and_then(Value::as_bool)
                    == Some(true)
                {
                    job_id = details
                        .and_then(|d| d.get("jobId"))
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                }
            }
            AgentStreamEvent::RunFinished { status: s, .. } => {
                status = s;
                break;
            }
            _ => {}
        }
    }
    assert_eq!(status, "error");
    let job_id = job_id.expect("expected auto-promoted job id");

    let summaries = state.jobs.list(&sid);
    let summary = summaries
        .iter()
        .find(|summary| {
            serde_json::to_value(summary)
                .ok()
                .and_then(|v| v.get("jobId").and_then(Value::as_str).map(str::to_owned))
                .as_deref()
                == Some(job_id.as_str())
        })
        .expect("auto-promoted job must remain visible");
    let value = serde_json::to_value(summary).unwrap();
    assert_eq!(
        value.get("notifyOnComplete"),
        Some(&Value::Bool(true)),
        "failed run must hand the still-running job to cross-run delivery: {value}"
    );
    assert_eq!(value.get("status").and_then(Value::as_str), Some("running"));

    let context = ToolContext {
        cwd: ws.clone(),
        jobs: Some(pragent_lib::tools::jobs::JobContext::new(
            Arc::clone(&state.jobs),
            sid.clone(),
            ws.clone(),
            "cleanup-run".to_string(),
            None,
        )),
        ..Default::default()
    };
    let _ = BashTool
        .execute(
            json!({ "job_id": job_id, "kill": true }),
            &context,
            CancellationToken::new(),
        )
        .await;

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_subagent_parallel_spawn_settlement_wait_and_cold_resume() {
    use pragent_lib::config::settings::SubagentSettings;

    let (base, agent_dir, ws) = new_temp_env("subagent_parallel");
    let srv_lead = RoutedMockServer::start(|req, _| {
        let s = req.to_string();
        if !s.contains("started subagent alpha") {
            return openai_chat_tool_sse(vec![
                (
                    "tc_lm",
                    "list_subagent_models",
                    json!({ "provider": "p-w1" }),
                ),
                (
                    "tc_alpha",
                    "subagent",
                    json!({
                        "name": "alpha",
                        "description": "Analyze A",
                        "prompt": "Compute part A",
                        "provider": "p-w1",
                        "model": "m-w1"
                    }),
                ),
                (
                    "tc_beta",
                    "subagent",
                    json!({
                        "name": "beta",
                        "description": "Analyze B",
                        "prompt": "Compute part B",
                        "provider": "p-w2",
                        "model": "m-w2"
                    }),
                ),
            ]);
        }
        let settled_alpha = count_subagent_notices(req, "Background subagent alpha");
        let settled_beta = count_subagent_notices(req, "Background subagent beta");
        if settled_alpha == 0 || settled_beta == 0 {
            return openai_chat_tool_sse(vec![(
                "tc_wait",
                "wait_agent",
                json!({ "timeout_ms": 10000 }),
            )]);
        }
        if !s.contains("sent message ") {
            return openai_chat_tool_sse(vec![
                ("tc_la", "list_agents", json!({})),
                (
                    "tc_msg",
                    "send_message",
                    json!({ "agent": "alpha", "message": "Verify edge case X" }),
                ),
            ]);
        }
        if !s.contains("Alpha epoch 2 verified") {
            // End turn with text to verify lead waits cleanly for resumed alpha to settle!
            return openai_chat_text_sse("Waiting on cold-resumed alpha...");
        }
        openai_chat_text_sse("Aggregated alpha + beta + resumed alpha!")
    })
    .await;

    let srv_w1 = RoutedMockServer::start(|req, _| {
        let s = req.to_string();
        if s.contains("Verify edge case X") {
            openai_chat_text_sse("Alpha epoch 2 verified")
        } else {
            openai_chat_text_sse("Alpha epoch 1 result")
        }
    })
    .await;

    let srv_w2 = RoutedMockServer::start(|_req, _| {
        let d =
            json!({ "choices": [{ "index": 0, "delta": { "content": "Beta delayed result" } }] });
        let end = json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }] });
        MockHttpReply::Sse {
            chunks: vec![
                format!("data: {d}\n\n"),
                format!("data: {end}\n\n"),
                "data: [DONE]\n\n".to_string(),
            ],
            delay_per_chunk_ms: 40,
        }
    })
    .await;

    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    std::fs::create_dir_all(paths.sessions_dir()).unwrap();
    let mut cfg = ModelsConfig::default();
    for (pid, url, mid) in [
        ("p-lead", &srv_lead.base_url, "m-lead"),
        ("p-w1", &srv_w1.base_url, "m-w1"),
        ("p-w2", &srv_w2.base_url, "m-w2"),
    ] {
        cfg.providers.insert(
            pid.to_string(),
            ProviderConfig {
                name: Some(pid.to_string()),
                base_url: url.clone(),
                api: Some(ApiProtocol::OpenaiCompletions),
                api_key: Some("test-key".to_string()),
                models: vec![ModelDefinition {
                    id: mid.to_string(),
                    name: Some(mid.to_string()),
                    context_window: Some(128_000),
                    ..Default::default()
                }],
                ..Default::default()
            },
        );
    }
    save_models_config(&paths.models_path(), &cfg).unwrap();
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            subagent: Some(SubagentSettings {
                enabled: Some(true),
                max_depth: Some(1),
                max_active_subagents: Some(4),
                model_selection: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();

    let sess_dir = paths.sessions_dir();
    let mgr = SessionManager::create_with_options(
        &ws,
        Some(&sess_dir),
        true,
        "p-lead",
        "m-lead",
        ThinkingLevel::Off,
        None,
    )
    .unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_sub_par".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_sub_par".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Run parallel subagents".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut text_out = String::new();
    let mut subagent_events = 0usize;
    let mut inbox_events = 0usize;
    let mut finished_status = String::new();
    while let Some(ev) = recv_ev(&mut rx).await {
        match ev {
            AgentStreamEvent::TextDelta { delta, .. } => text_out.push_str(&delta),
            AgentStreamEvent::SubagentUpdated { .. } => subagent_events += 1,
            AgentStreamEvent::SubagentInboxAppended { .. } => inbox_events += 1,
            AgentStreamEvent::RunFinished { status, .. } => {
                finished_status = status;
                break;
            }
            _ => {}
        }
    }

    assert_eq!(finished_status, "completed");
    assert!(text_out.contains("Aggregated alpha + beta + resumed alpha!"));
    assert!(subagent_events >= 2);
    assert!(inbox_events >= 2);
    assert_eq!(
        srv_w1.requests.lock().await.len(),
        2,
        "expected epoch 1 + cold resume epoch 2 on alpha"
    );
    assert_eq!(srv_w2.requests.lock().await.len(), 1);

    let snap = state
        .subagents
        .snapshot_for_session(&state, &sid)
        .await
        .unwrap();
    assert_eq!(snap.subagents.len(), 2);
    assert_eq!(snap.running, 0);
    for info in &snap.subagents {
        assert!(
            std::path::Path::new(&info.session_path).exists(),
            "persisted child session file must exist: {}",
            info.session_path
        );
    }

    let _ = std::fs::remove_dir_all(base);
}

/// `wait_agent` must not sleep to its 60s default timeout when nothing is running that could
/// ever wake the caller (no live subagents, no background jobs that report back).
#[tokio::test]
async fn e2e_wait_agent_returns_immediately_when_nothing_can_wake_the_caller() {
    use pragent_lib::config::settings::SubagentSettings;

    let (base, agent_dir, ws) = new_temp_env("wait_agent_idle");
    let server = MockServer::start(vec![
        openai_chat_tool_sse(vec![("tc_wait", "wait_agent", json!({}))]),
        openai_chat_text_sse("Nothing was running, so I did not wait."),
    ])
    .await;

    write_mock_provider_config(
        &agent_dir,
        "mock-oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "gpt-mock",
        128_000,
    );

    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    std::fs::create_dir_all(paths.sessions_dir()).unwrap();
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            subagent: Some(SubagentSettings {
                enabled: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();

    let sess_dir = paths.sessions_dir();
    let mgr = SessionManager::create_with_options(
        &ws,
        Some(&sess_dir),
        true,
        "mock-oai",
        "gpt-mock",
        ThinkingLevel::Off,
        None,
    )
    .unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_wait_idle".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_wait_idle".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Wait for anything".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut finished_status = String::new();
    let mut tool_errors = 0usize;
    let started = std::time::Instant::now();
    // A guard-less wait would block for the 60s default and blow this 20s budget.
    let events = tokio::time::timeout(std::time::Duration::from_secs(20), async {
        while let Some(ev) = recv_ev(&mut rx).await {
            match ev {
                AgentStreamEvent::ToolExecEnd { is_error, .. } => {
                    if is_error {
                        tool_errors += 1;
                    }
                }
                AgentStreamEvent::RunFinished { status, .. } => {
                    finished_status = status;
                    break;
                }
                _ => {}
            }
        }
    })
    .await;
    assert!(
        events.is_ok(),
        "wait_agent must not sleep to its 60s default timeout when nothing can wake the caller"
    );
    assert!(started.elapsed() < std::time::Duration::from_secs(20));
    assert_eq!(finished_status, "completed");
    assert_eq!(tool_errors, 0);

    let recorded = server.requests.lock().await;
    assert_eq!(recorded.len(), 2);
    assert!(
        recorded[1].to_string().contains("nothing to wait for"),
        "second request must carry the nothing-to-wait-for tool result: {}",
        recorded[1]
    );

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_subagent_fork_prefix_isolation_depth_cap_and_permissions() {
    use pragent_lib::config::settings::SubagentSettings;

    let (base, agent_dir, ws) = new_temp_env("subagent_fork_caps");
    std::fs::write(ws.join("data.txt"), "parent-secret-fact").unwrap();

    let combined = RoutedMockServer::start(|req, _| {
        let s = req.to_string();
        if s.contains("<subagent_delegation_context>") {
            if !s.contains("DEPTH_EXCEEDED") {
                assert!(
                    s.contains("parent-secret-fact"),
                    "forked subagent must inherit completed turn 1 context"
                );
                assert!(
                    !s.contains("\"id\":\"tc_fork\""),
                    "forked subagent must exclude parent's unfinished in-flight turn"
                );
                return openai_chat_tool_sse(vec![
                    (
                        "tc_nested",
                        "subagent",
                        json!({ "description": "too deep", "prompt": "hi" }),
                    ),
                    (
                        "tc_write_ro",
                        "write",
                        json!({ "file_path": "x.txt", "content": "nope" }),
                    ),
                ]);
            }
            assert!(
                s.contains("Blocked by Read-Only permission policy"),
                "plan-mode parent must pin child permission scope to readOnly"
            );
            return openai_chat_text_sse("Child respected depth cap and readOnly scope");
        }
        if !s.contains("parent-secret-fact") {
            return openai_chat_tool_sse(vec![(
                "tc_read",
                "read",
                json!({ "file_path": "data.txt" }),
            )]);
        }
        if !s.contains("started subagent forkie") {
            return openai_chat_tool_sse(vec![(
                "tc_fork",
                "subagent_fork",
                json!({
                    "name": "forkie",
                    "description": "Inspect parent context safely",
                    "prompt": "Try nested spawn and write"
                }),
            )]);
        }
        if count_subagent_notices(req, "Background subagent forkie") == 0 {
            return openai_chat_text_sse("Waiting for forkie...");
        }
        openai_chat_text_sse("Fork verification completed")
    })
    .await;

    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    std::fs::create_dir_all(paths.sessions_dir()).unwrap();
    write_mock_provider_config(
        &agent_dir,
        "p-lead",
        &combined.base_url,
        ApiProtocol::OpenaiCompletions,
        "m-lead",
        128_000,
    );
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            subagent: Some(SubagentSettings {
                enabled: Some(true),
                max_depth: Some(1),
                max_active_subagents: Some(4),
                model_selection: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();

    let mut mgr =
        SessionManager::create_in_memory(&ws, "p-lead", "m-lead", ThinkingLevel::Off, None)
            .unwrap();
    mgr.append_payload(
        pragent_lib::session::schema::SessionPayload::PlanModeChange { plan_mode: true },
    )
    .unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_fork".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_fork".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Read then fork".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut out = String::new();
    let mut finished = String::new();
    while let Some(ev) = recv_ev(&mut rx).await {
        match ev {
            AgentStreamEvent::TextDelta { delta, .. } => out.push_str(&delta),
            AgentStreamEvent::RunFinished { status, .. } => {
                finished = status;
                break;
            }
            _ => {}
        }
    }

    assert_eq!(finished, "completed");
    assert!(out.contains("Fork verification completed"));
    assert!(!ws.join("x.txt").exists());
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_subagent_abort_tree_drain_capacity_and_interrupt_auth() {
    use pragent_lib::config::settings::SubagentSettings;

    let (base, agent_dir, ws) = new_temp_env("subagent_abort_cap");
    let srv = RoutedMockServer::start(|req, _| {
        let s = req.to_string();
        if s.contains("<subagent_delegation_context>") {
            let d =
                json!({ "choices": [{ "index": 0, "delta": { "content": "working slowly" } }] });
            let end = json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }] });
            return MockHttpReply::Sse {
                chunks: vec![
                    format!("data: {d}\n\n"),
                    format!("data: {end}\n\n"),
                    "data: [DONE]\n\n".to_string(),
                ],
                delay_per_chunk_ms: 400,
            };
        }
        if !s.contains("ACTIVATION_LIMIT_REACHED") {
            return openai_chat_tool_sse(vec![
                (
                    "tc_c1",
                    "subagent",
                    json!({ "name": "slow-1", "description": "Slow 1", "prompt": "Wait" }),
                ),
                (
                    "tc_c2",
                    "subagent",
                    json!({ "name": "slow-2", "description": "Slow 2", "prompt": "Overflow" }),
                ),
            ]);
        }
        openai_chat_text_sse("Waiting for slow-1 while capacity limit enforced")
    })
    .await;

    write_mock_provider_config(
        &agent_dir,
        "p-cap",
        &srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m1",
        128_000,
    );
    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            subagent: Some(SubagentSettings {
                enabled: Some(true),
                max_depth: Some(1),
                max_active_subagents: Some(1),
                model_selection: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();

    let mgr =
        SessionManager::create_in_memory(&ws, "p-cap", "m1", ThinkingLevel::Off, None).unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_cap".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_cap".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Spawn over capacity then abort".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle.clone(),
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut limit_err_seen = false;
    let mut finished_status = String::new();
    while let Some(ev) = recv_ev(&mut rx).await {
        match ev {
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                is_error,
                result,
                ..
            } if tool_call_id == "tc_c2" => {
                assert!(is_error);
                assert!(serde_json::to_string(&result)
                    .unwrap()
                    .contains("ACTIVATION_LIMIT_REACHED"));
                limit_err_seen = true;
            }
            AgentStreamEvent::TextDelta { delta, .. } if delta.contains("Waiting for slow-1") => {
                handle.cancel.cancel();
            }
            AgentStreamEvent::RunFinished { status, .. } => {
                finished_status = status;
                break;
            }
            _ => {}
        }
    }

    assert!(
        limit_err_seen,
        "second concurrent subagent must hit maxActiveSubagents=1"
    );
    assert_eq!(finished_status, "aborted");
    assert!(
        !state.subagents.has_active_children(&sid),
        "root abort must drain all live child subagents before RunFinished"
    );
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_subagent_model_and_thinking_inheritance_and_overrides() {
    use pragent_lib::config::models::{ModelDefinition, ModelsConfig, ProviderConfig};
    use pragent_lib::config::settings::{save_settings, SubagentSettings};
    use std::sync::{Arc, Mutex as StdMutex};

    let (base, agent_dir, ws) = new_temp_env("subagent_route_inherit_override");
    let recorded: Arc<StdMutex<Vec<(String, String)>>> = Arc::new(StdMutex::new(Vec::new()));
    let recorded_hook = Arc::clone(&recorded);

    let srv = RoutedMockServer::start(move |req, _| {
        let model = req
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let effort = req
            .get("reasoning_effort")
            .and_then(|v| v.as_str())
            .unwrap_or("none")
            .to_string();
        let s = req.to_string();
        if s.contains("<subagent_delegation_context>") {
            recorded_hook
                .lock()
                .unwrap()
                .push((model.clone(), effort.clone()));
            return openai_chat_text_sse(&format!("ran {model}:{effort}"));
        }
        if count_subagent_notices(req, "Background subagent") == 0
            && !s.contains("started subagent")
        {
            return openai_chat_tool_sse(vec![
                (
                    "tc_inherit",
                    "subagent",
                    json!({ "name": "inherit-both", "description": "d1", "prompt": "p1" }),
                ),
                (
                    "tc_effort_only",
                    "subagent",
                    json!({
                        "name": "effort-only",
                        "description": "d2",
                        "prompt": "p2",
                        "reasoning_effort": "low"
                    }),
                ),
                (
                    "tc_custom",
                    "subagent",
                    json!({
                        "name": "custom-both",
                        "description": "d3",
                        "prompt": "p3",
                        "provider": "p-sub",
                        "model": "m-sub",
                        "reasoning_effort": "medium"
                    }),
                ),
            ]);
        }
        if count_subagent_notices(req, "Background subagent") < 3 {
            return openai_chat_text_sse("Waiting for children...");
        }
        openai_chat_text_sse("All child routes checked")
    })
    .await;

    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    std::fs::create_dir_all(paths.sessions_dir()).unwrap();
    let mut cfg = ModelsConfig::default();
    for (pid, mid) in [("p-lead", "m-lead"), ("p-sub", "m-sub")] {
        cfg.providers.insert(
            pid.to_string(),
            ProviderConfig {
                name: Some(pid.to_string()),
                base_url: srv.base_url.clone(),
                api: Some(ApiProtocol::OpenaiCompletions),
                api_key: Some("test-key".to_string()),
                models: vec![ModelDefinition {
                    id: mid.to_string(),
                    name: Some(mid.to_string()),
                    reasoning: true,
                    context_window: Some(128_000),
                    ..Default::default()
                }],
                ..Default::default()
            },
        );
    }
    save_models_config(&paths.models_path(), &cfg).unwrap();
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            subagent: Some(SubagentSettings {
                enabled: Some(true),
                max_depth: Some(1),
                max_active_subagents: Some(4),
                model_selection: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();

    // Phase 1: Inherit parent model+thinking, override only reasoning_effort, and override full route.
    let mgr = SessionManager::create_in_memory(&ws, "p-lead", "m-lead", ThinkingLevel::High, None)
        .unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_route_1".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_route_1".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Check subagent routes".to_string(),
            }],
            timestamp: 1,
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir.clone()),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    while let Some(ev) = recv_ev(&mut rx).await {
        if let AgentStreamEvent::RunFinished { .. } = ev {
            break;
        }
    }

    let seen_phase1 = recorded.lock().unwrap().clone();
    assert!(
        seen_phase1.contains(&("m-lead".to_string(), "high".to_string())),
        "default subagent should inherit parent model and thinking level: {seen_phase1:?}"
    );
    assert!(
        seen_phase1.contains(&("m-lead".to_string(), "low".to_string())),
        "effort-only subagent should inherit parent model with overridden reasoning_effort: {seen_phase1:?}"
    );
    assert!(
        seen_phase1.contains(&("m-sub".to_string(), "medium".to_string())),
        "explicit provider+model+effort should apply cleanly: {seen_phase1:?}"
    );

    // Phase 2: Configured default subagent model & thinking level in SubagentSettings (even with model_selection=false).
    let mgr2 = SessionManager::create_in_memory(&ws, "p-lead", "m-lead", ThinkingLevel::High, None)
        .unwrap();
    let sid2 = mgr2.header.id.clone();
    let session_arc2 = Arc::new(tokio::sync::Mutex::new(mgr2));
    state
        .sessions
        .insert(sid2.clone(), Arc::clone(&session_arc2));
    let handle3 = ActiveRunHandle::new("r_route_2".to_string());
    state.active_runs.insert(sid2.clone(), handle3.clone());
    let (tx3, mut rx3) = mpsc::unbounded_channel();
    let agent_dir2 = base.join("agent2");
    std::fs::create_dir_all(&agent_dir2).unwrap();
    let paths2 = PiPaths::resolve_with_dir(Some(&agent_dir2));
    std::fs::create_dir_all(paths2.sessions_dir()).unwrap();
    let recorded2: Arc<StdMutex<Vec<(String, String)>>> = Arc::new(StdMutex::new(Vec::new()));
    let hook2 = Arc::clone(&recorded2);
    let srv2 = RoutedMockServer::start(move |req, _| {
        let model = req
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let effort = req
            .get("reasoning_effort")
            .and_then(|v| v.as_str())
            .unwrap_or("none")
            .to_string();
        let s = req.to_string();
        if s.contains("<subagent_delegation_context>") {
            hook2.lock().unwrap().push((model, effort));
            return openai_chat_text_sse("done");
        }
        if count_subagent_notices(req, "Background subagent") == 0
            && !s.contains("started subagent")
        {
            return openai_chat_tool_sse(vec![(
                "tc_cfg",
                "subagent",
                json!({ "name": "cfg-child", "description": "d", "prompt": "p" }),
            )]);
        }
        if count_subagent_notices(req, "Background subagent") == 0 {
            return openai_chat_text_sse("Waiting for cfg-child...");
        }
        openai_chat_text_sse("finished")
    })
    .await;
    cfg.providers.get_mut("p-lead").unwrap().base_url = srv2.base_url.clone();
    cfg.providers.get_mut("p-sub").unwrap().base_url = srv2.base_url.clone();
    save_models_config(&paths2.models_path(), &cfg).unwrap();
    save_settings(
        &paths2.global_settings_path(),
        &PiSettings {
            subagent: Some(SubagentSettings {
                enabled: Some(true),
                team_enabled: None,
                max_depth: Some(1),
                max_active_subagents: Some(4),
                model_selection: Some(false),
                default_provider: Some("p-sub".to_string()),
                default_model: Some("m-sub".to_string()),
                default_thinking_level: Some(ThinkingLevel::Low),
            }),
            ..Default::default()
        },
    )
    .unwrap();

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc2),
        sid2,
        "r_route_2".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Use configured subagent route".to_string(),
            }],
            timestamp: 2,
        },
        handle3,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir2),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx3),
    ));

    while let Some(ev) = recv_ev(&mut rx3).await {
        if let AgentStreamEvent::RunFinished { .. } = ev {
            break;
        }
    }

    let seen_phase2 = recorded2.lock().unwrap().clone();
    assert!(
        seen_phase2.contains(&("m-sub".to_string(), "low".to_string())),
        "configured SubagentSettings defaults should apply even when modelSelection is false: {seen_phase2:?}"
    );
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_subagent_fork_prefers_configured_and_explicit_model_overrides() {
    use pragent_lib::config::models::{ModelDefinition, ModelsConfig, ProviderConfig};
    use pragent_lib::config::settings::{save_settings, SubagentSettings};
    use std::sync::{Arc, Mutex as StdMutex};

    let (base, agent_dir, ws) = new_temp_env("subagent_fork_model_priority");
    let recorded: Arc<StdMutex<Vec<(String, String)>>> = Arc::new(StdMutex::new(Vec::new()));
    let recorded_hook = Arc::clone(&recorded);

    let srv = RoutedMockServer::start(move |req, _| {
        let model = req
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let effort = req
            .get("reasoning_effort")
            .and_then(|v| v.as_str())
            .unwrap_or("none")
            .to_string();
        let s = req.to_string();
        if s.contains("<subagent_delegation_context>") {
            recorded_hook
                .lock()
                .unwrap()
                .push((model.clone(), effort.clone()));
            return openai_chat_text_sse(&format!("ran {model}:{effort}"));
        }
        if count_subagent_notices(req, "Background subagent") == 0
            && !s.contains("started subagent")
        {
            return openai_chat_tool_sse(vec![
                (
                    "tc_fork_default",
                    "subagent_fork",
                    json!({
                        "name": "fork-default",
                        "description": "d1",
                        "prompt": "p1"
                    }),
                ),
                (
                    "tc_fork_override",
                    "subagent_fork",
                    json!({
                        "name": "fork-override",
                        "description": "d2",
                        "prompt": "p2",
                        "provider": "p-override",
                        "model": "m-override",
                        "reasoning_effort": "low"
                    }),
                ),
            ]);
        }
        if count_subagent_notices(req, "Background subagent") < 2 {
            return openai_chat_text_sse("Waiting for forked children...");
        }
        openai_chat_text_sse("Fork routes checked")
    })
    .await;

    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    std::fs::create_dir_all(paths.sessions_dir()).unwrap();
    let mut cfg = ModelsConfig::default();
    for (pid, mid) in [
        ("p-lead", "m-lead"),
        ("p-default", "m-default"),
        ("p-override", "m-override"),
    ] {
        cfg.providers.insert(
            pid.to_string(),
            ProviderConfig {
                name: Some(pid.to_string()),
                base_url: srv.base_url.clone(),
                api: Some(ApiProtocol::OpenaiCompletions),
                api_key: Some("test-key".to_string()),
                models: vec![ModelDefinition {
                    id: mid.to_string(),
                    name: Some(mid.to_string()),
                    reasoning: true,
                    context_window: Some(128_000),
                    ..Default::default()
                }],
                ..Default::default()
            },
        );
    }
    save_models_config(&paths.models_path(), &cfg).unwrap();
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            subagent: Some(SubagentSettings {
                enabled: Some(true),
                team_enabled: None,
                max_depth: Some(1),
                max_active_subagents: Some(4),
                model_selection: Some(true),
                default_provider: Some("p-default".to_string()),
                default_model: Some("m-default".to_string()),
                default_thinking_level: Some(ThinkingLevel::High),
            }),
            ..Default::default()
        },
    )
    .unwrap();

    let mgr = SessionManager::create_in_memory(&ws, "p-lead", "m-lead", ThinkingLevel::Low, None)
        .unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_fork_route_1".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_fork_route_1".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Check forked subagent routes".to_string(),
            }],
            timestamp: 1,
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir.clone()),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    while let Some(ev) = recv_ev(&mut rx).await {
        if let AgentStreamEvent::RunFinished { .. } = ev {
            break;
        }
    }

    let seen = recorded.lock().unwrap().clone();
    assert!(
        seen.contains(&("m-default".to_string(), "high".to_string())),
        "fork should prefer the configured subagent default model and thinking: {seen:?}"
    );
    assert!(
        seen.contains(&("m-override".to_string(), "low".to_string())),
        "fork should prioritize explicit provider/model/reasoning over the session model: {seen:?}"
    );
    assert!(
        !seen.iter().any(|(model, _)| model == "m-lead"),
        "fork must not fall back to the parent session model when a model is configured: {seen:?}"
    );
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_auto_session_title_summarization() {
    let (base, agent_dir, ws) = new_temp_env("auto_session_title");
    let srv = RoutedMockServer::start(|req, _| {
        let s = req.to_string();
        if s.contains("Summarize the conversation below into one short session title") {
            return openai_chat_text_sse("「后端 Rust 安全审查。」");
        }
        openai_chat_text_sse("已完成 src-tauri 后端代码与安全审查。")
    })
    .await;

    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    std::fs::create_dir_all(paths.sessions_dir()).unwrap();
    write_mock_provider_config(
        &agent_dir,
        "mock",
        &srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "mock-model",
        128_000,
    );

    let mgr = SessionManager::create_in_memory(&ws, "mock", "mock-model", ThinkingLevel::Off, None)
        .unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_title_1".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_title_1".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "请帮我详细检查一下当前项目后端有哪些安全风险".to_string(),
            }],
            timestamp: 1,
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            auto_title: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut renamed: Option<String> = None;
    let mut finished = false;
    while let Some(ev) = recv_ev(&mut rx).await {
        match ev {
            AgentStreamEvent::SessionRenamed { session_id, name } if session_id == sid => {
                renamed = Some(name);
                if finished {
                    break;
                }
            }
            AgentStreamEvent::RunFinished { .. } => {
                finished = true;
                if renamed.is_some() {
                    break;
                }
            }
            _ => {}
        }
    }
    assert!(finished, "expected RunFinished event");

    assert_eq!(renamed.as_deref(), Some("后端 Rust 安全审查"));
    let mgr_after = session_arc.lock().await;
    assert_eq!(
        mgr_after.session_name().as_deref(),
        Some("后端 Rust 安全审查")
    );
    drop(mgr_after);
    assert_eq!(srv.requests.lock().await.len(), 2);
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_agent_team_collaboration() {
    let (base, agent_dir, ws) = new_temp_env("agent_team_collab");
    let srv = RoutedMockServer::start(|req, _| {
        let s = req.to_string();
        let msgs = req
            .get("messages")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let tool_msgs: Vec<String> = msgs
            .iter()
            .filter(|m| m.get("role").and_then(|r| r.as_str()) == Some("tool"))
            .filter_map(|m| m.get("content").and_then(|c| c.as_str()).map(str::to_string))
            .collect();
        let last_tool = tool_msgs.last().map(String::as_str).unwrap_or("");

        if s.contains("Your name is \\\"worker-a\\\"") || s.contains("Your name is \"worker-a\"") {
            return match tool_msgs.len() {
                0 => openai_chat_tool_sse(vec![(
                    "tw_list",
                    "team_task_list",
                    serde_json::json!({ "ready": true }),
                )]),
                1 => {
                    assert!(
                        last_tool.contains("task-1") && last_tool.contains("\"ready\":true"),
                        "expected ready task-1 in team_task_list: {last_tool}"
                    );
                    openai_chat_tool_sse(vec![(
                        "tw_claim",
                        "team_task_update",
                        serde_json::json!({
                            "task_id": "task-1",
                            "expected_revision": 1,
                            "action": "claim"
                        }),
                    )])
                }
                2 => {
                    assert!(
                        last_tool.contains("\"status\":\"in_progress\""),
                        "expected in_progress after claim: {last_tool}"
                    );
                    openai_chat_tool_sse(vec![(
                        "tw_done",
                        "team_task_update",
                        serde_json::json!({
                            "task_id": "task-1",
                            "expected_revision": 2,
                            "action": "complete"
                        }),
                    )])
                }
                3 => {
                    assert!(
                        last_tool.contains("\"status\":\"completed\""),
                        "expected completed after complete: {last_tool}"
                    );
                    openai_chat_tool_sse(vec![(
                        "tw_get",
                        "team_task_get",
                        serde_json::json!({ "task_id": "task-2" }),
                    )])
                }
                _ => {
                    assert!(
                        last_tool.contains("task-2") && last_tool.contains("\"ready\":true"),
                        "expected task-2 to unlock and become ready: {last_tool}"
                    );
                    openai_chat_text_sse("Completed task-1; task-2 is now ready.")
                }
            };
        }

        // Root agent ("lead") turn sequence
        if s.contains("Completed task-1; task-2 is now ready.") {
            return openai_chat_text_sse("Team task-1 completed by worker-a and task-2 is ready.");
        }
        match tool_msgs.len() {
            0 => openai_chat_tool_sse(vec![(
                "tl_t1",
                "team_task_create",
                serde_json::json!({
                    "subject": "Build task-1",
                    "description": "Initial shared task",
                    "write_scopes": ["src/a"]
                }),
            )]),
            1 => openai_chat_tool_sse(vec![(
                "tl_t2",
                "team_task_create",
                serde_json::json!({
                    "subject": "Wire task-2",
                    "description": "Depends on task-1",
                    "blocked_by": ["task-1"],
                    "write_scopes": ["src/b"]
                }),
            )]),
            2 => openai_chat_tool_sse(vec![(
                "tl_spawn",
                "subagent",
                serde_json::json!({
                    "name": "worker-a",
                    "description": "Claim and complete task-1",
                    "prompt": "Check ready team tasks, claim task-1, complete it, and inspect task-2."
                }),
            )]),
            _ => openai_chat_tool_sse(vec![(
                "tl_wait",
                "wait_agent",
                serde_json::json!({ "timeout_ms": 15000 }),
            )]),
        }
    })
    .await;

    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    std::fs::create_dir_all(paths.sessions_dir()).unwrap();
    write_mock_provider_config(
        &agent_dir,
        "mock",
        &srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "mock-model",
        128_000,
    );

    let mgr = SessionManager::create_with_options(
        &ws,
        Some(&paths.sessions_dir()),
        true,
        "mock",
        "mock-model",
        ThinkingLevel::Off,
        None,
    )
    .unwrap();
    let sid = mgr.header.id.clone();
    let sess_path = mgr.file_path.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_team_1".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_team_1".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Coordinate task-1 and task-2 with worker-a".to_string(),
            }],
            timestamp: 1,
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            auto_title: false,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut team_updates = 0usize;
    while let Some(ev) = recv_ev(&mut rx).await {
        match ev {
            AgentStreamEvent::TeamUpdated { team, .. } => {
                team_updates += 1;
                assert!(team.enabled);
            }
            AgentStreamEvent::RunFinished { status, error, .. } => {
                assert_eq!(status, "completed", "run failed: {error:?}");
                break;
            }
            _ => {}
        }
    }

    assert!(
        team_updates >= 4,
        "expected create*2 + claim + complete TeamUpdated events"
    );
    let reloaded = SessionManager::open(&sess_path).unwrap();
    let loaded = reloaded.to_loaded_state(&PiSettings::default(), 128_000);
    assert!(loaded.team_view.enabled);
    assert_eq!(loaded.team_view.tasks.len(), 2);
    assert_eq!(loaded.team_view.tasks[0].id, "task-1");
    assert_eq!(
        loaded.team_view.tasks[0].status,
        pragent_lib::session::team::TeamTaskStatus::Completed
    );
    assert_eq!(
        loaded.team_view.tasks[0].owner_name.as_deref(),
        Some("worker-a")
    );
    assert_eq!(loaded.team_view.tasks[1].id, "task-2");
    assert!(loaded.team_view.tasks[1].ready);
    let completion = reloaded
        .active_path_entries()
        .into_iter()
        .find_map(|entry| match &entry.payload {
            SessionPayload::TeamTaskUpdate { task, completion } if task.id == "task-1" => {
                completion.as_ref()
            }
            _ => None,
        })
        .expect("the worker's task completion stores a receipt anchor");
    assert_eq!(completion.root_session_id, sid);
    assert_eq!(completion.agent_name, "worker-a");
    assert_eq!(completion.tool_call_id, "tw_done");
    assert_eq!(
        loaded.team_view.tasks[0].owner_id.as_deref(),
        Some(completion.session_id.as_str())
    );

    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_subagent_finishes_after_root_provider_error() {
    use pragent_lib::config::settings::SubagentSettings;

    let (base, agent_dir, ws) = new_temp_env("subagent_survive_error");
    let srv = RoutedMockServer::start(|req, seq| {
        let s = req.to_string();
        // 子代理请求：慢速但成功的回答。
        if s.contains("<subagent_delegation_context>") {
            let d = json!({ "choices": [{ "index": 0, "delta": { "content": "child completed" } }] });
            let end = json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }] });
            return MockHttpReply::Sse {
                chunks: vec![
                    format!("data: {d}\n\n"),
                    format!("data: {end}\n\n"),
                    "data: [DONE]\n\n".to_string(),
                ],
                delay_per_chunk_ms: 600,
            };
        }
        // 主代理：第一次派生子代理，之后的模型请求直接失败。
        if seq == 0 {
            return openai_chat_tool_sse(vec![(
                "tc_sub",
                "subagent",
                json!({ "name": "worker", "description": "Background worker", "prompt": "Do work" }),
            )]);
        }
        MockHttpReply::Error {
            status: 400,
            body: r#"{"error":{"message":"provider rejected"}}"#.to_string(),
        }
    })
    .await;

    write_mock_provider_config(
        &agent_dir,
        "p-err",
        &srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m1",
        128_000,
    );
    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            subagent: Some(SubagentSettings {
                enabled: Some(true),
                max_depth: Some(1),
                ..Default::default()
            }),
            retry: Some(RetrySettings {
                max_retries: Some(0),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();

    let mgr =
        SessionManager::create_in_memory(&ws, "p-err", "m1", ThinkingLevel::Off, None).unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_survive".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid.clone(),
        "r_survive".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Spawn a worker then fail".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle.clone(),
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    let mut finished_status = String::new();
    while let Some(ev) = recv_ev(&mut rx).await {
        if let AgentStreamEvent::RunFinished { status, .. } = ev {
            finished_status = status;
            break;
        }
    }
    assert_eq!(finished_status, "error");
    assert!(
        state.subagents.has_active_children(&sid),
        "意外的供应商错误不应终止仍在工作的子代理"
    );

    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        while state.subagents.has_active_children(&sid) {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("子代理应在主运行结束后自行完成");

    let mgr = session_arc.lock().await;
    let persisted = mgr.entries.iter().any(|entry| {
        matches!(
            &entry.payload,
            SessionPayload::SubagentMessage { message, .. }
                if serde_json::to_string(message)
                    .unwrap_or_default()
                    .contains("child completed")
        )
    });
    assert!(persisted, "子代理完成通知应写入父会话");
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_record_verification_result_is_persisted_with_structured_details() {
    let (base, agent_dir, ws) = new_temp_env("record_verification");
    let srv = MockServer::start(vec![
        openai_chat_tool_sse(vec![(
            "tc_verify",
            "record_verification",
            json!({
                "summary": "中文 UTF-16 文件可以被 grep 搜到",
                "reproduce": "grep 中文 utf16.txt",
                "before": "No matches found.",
                "after": "utf16.txt:2: needle 中文",
                "status": "passed"
            }),
        )]),
        openai_chat_text_sse("verification recorded"),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "p-verify",
        &srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m1",
        128_000,
    );
    let mgr =
        SessionManager::create_in_memory(&ws, "p-verify", "m1", ThinkingLevel::Off, None).unwrap();
    let sid = mgr.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
    let handle = ActiveRunHandle::new("r_verify".to_string());
    state.active_runs.insert(sid.clone(), handle.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();

    tokio::spawn(start_agent_run_with_sink(
        Arc::clone(&state),
        Arc::clone(&session_arc),
        sid,
        "r_verify".to_string(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Record the verification".to_string(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle,
        AgentRunOptions {
            agent_dir_override: Some(agent_dir),
            non_interactive: true,
            ..Default::default()
        },
        EventSink::Channel(tx),
    ));

    while let Some(ev) = recv_ev(&mut rx).await {
        if let AgentStreamEvent::RunFinished { status, .. } = ev {
            assert_eq!(status, "completed");
            break;
        }
    }

    let mgr = session_arc.lock().await;
    let record = mgr.entries.iter().find_map(|entry| {
        let SessionPayload::Message {
            message:
                AgentMessage::ToolResult {
                    tool_name,
                    details,
                    is_error,
                    ..
                },
        } = &entry.payload
        else {
            return None;
        };
        (tool_name == "record_verification" && !is_error)
            .then(|| details.as_ref()?.get("verification").cloned())
            .flatten()
    });
    let record = record.expect("record_verification result must be persisted");
    assert_eq!(record["status"], "passed");
    assert_eq!(record["reproduce"], "grep 中文 utf16.txt");
    assert_eq!(record["before"], "No matches found.");
    assert!(srv.requests.lock().await.len() >= 2);
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn zcode_session_recovers_when_anthropic_rejects_the_compaction_request() {
    let (base, agent_dir, workspace) = new_temp_env("zcode_long_history");
    let overflow = || MockHttpReply::Error {
        status: 400,
        body: json!({"type":"error","error":{
            "type":"invalid_request_error","code":"1261","message":"[1261][prompt is too long]"
        }})
        .to_string(),
    };
    let text_reply = |text: &str| {
        MockHttpReply::Sse {
        chunks: vec![
            "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":10}}}\n\n".into(),
            "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n".into(),
            format!("event: content_block_delta\ndata: {}\n\n", json!({"index":0,"delta":{"type":"text_delta","text":text}})),
            "event: content_block_stop\ndata: {\"index\":0}\n\n".into(),
            "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":10}}\n\n".into(),
            "event: message_stop\ndata: {}\n\n".into(),
        ],
        delay_per_chunk_ms: 0,
    }
    };
    let server = MockServer::start(vec![
        overflow(),
        overflow(),
        text_reply("first segment summary"),
        text_reply("combined history summary"),
        text_reply("continued after compaction"),
        text_reply("final answer after compaction"),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "anth",
        server.base_url.trim_end_matches("/v1"),
        ApiProtocol::AnthropicMessages,
        "m",
        128_000,
    );
    let models_path = PiPaths::resolve_with_dir(Some(&agent_dir)).models_path();
    let mut models = load_models_config(&models_path).unwrap();
    models.providers.get_mut("anth").unwrap().models[0].compaction_keep_recent_tokens =
        std::num::NonZeroU32::new(12);
    save_models_config(&models_path, &models).unwrap();

    let mut session = SessionManager::create_with_options(
        &workspace,
        Some(&base),
        true,
        "anth",
        "m",
        ThinkingLevel::Off,
        Some("zcode:fixture".into()),
    )
    .unwrap();
    let original = format!("历史{}结尾", "x".repeat(24_000));
    let original_entry = session
        .append_payload(SessionPayload::Message {
            message: AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: original.clone(),
                }],
                timestamp: 100,
            },
        })
        .unwrap();
    let prompt = "Continue this imported session using the previous history and the latest prompt.";
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        tokio::process::Command::new(env!("CARGO_BIN_EXE_pragent-cli"))
            .current_dir(&workspace)
            .env("PRAGENT_AGENT_DIR", &agent_dir)
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .args(["--mode", "json", "--no-tools", "--session"])
            .arg(&session.file_path)
            .arg(prompt)
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success(),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(stdout.contains("continued after compaction"), "{stdout}");
    assert!(stdout.contains("final answer after compaction"), "{stdout}");

    let requests = server.requests.lock().await;
    assert_eq!(requests.len(), 6);
    assert!(requests[1].to_string().contains(&original));
    let compaction_requests = requests[2..5]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join(
            "
",
        );
    assert!(compaction_requests.contains("历史"));
    assert!(compaction_requests.contains("结尾"));
    let merge_request = requests
        .iter()
        .map(Value::to_string)
        .find(|request| {
            request.contains("first segment summary")
                && request.contains("combined history summary")
        })
        .expect("chunk summaries must be merged");
    assert!(!merge_request.contains(&original));
    let retry = requests
        .iter()
        .map(Value::to_string)
        .find(|request| request.contains("continued after compaction") && request.contains(prompt))
        .expect("compacted history and latest prompt must be retried");
    assert!(!retry.contains(&original));

    let reopened = SessionManager::open(&session.file_path).unwrap();
    assert!(reopened
        .entries
        .iter()
        .any(|entry| entry.id == original_entry.id));
    assert!(reopened.entries.iter().any(|entry| matches!(
        &entry.payload, SessionPayload::Compaction { summary, .. } if summary == "continued after compaction"
    )));
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn cli_does_not_modify_a_session_owned_by_another_process() {
    let (base, agent_dir, workspace) = new_temp_env("cli_session_lease");
    let server = MockServer::start(vec![openai_chat_text_sse("reply after release")]).await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        65_536,
    );
    let mgr = SessionManager::create_with_options(
        &workspace,
        Some(&base),
        true,
        "oai",
        "m",
        ThinkingLevel::Off,
        None,
    )
    .unwrap();
    let before = std::fs::read(&mgr.file_path).unwrap();
    let run = |prompt: &str| {
        let mut cmd = tokio::process::Command::new(env!("CARGO_BIN_EXE_pragent-cli"));
        cmd.current_dir(&workspace)
            .env("PRAGENT_AGENT_DIR", &agent_dir)
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .args([
                "--mode",
                "json",
                "--no-tools",
                "--model",
                "oai/m",
                "--session",
            ])
            .arg(&mgr.file_path)
            .arg(prompt);
        cmd
    };
    let lease = mgr.try_acquire_run_lease().unwrap().unwrap();
    let blocked = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        run("must not be saved").output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(!blocked.status.success());
    assert!(String::from_utf8_lossy(&blocked.stderr).contains("another process"));
    assert_eq!(std::fs::read(&mgr.file_path).unwrap(), before);
    assert!(server.requests.lock().await.is_empty());
    drop(lease);

    let allowed = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        run("prompt after release").output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        allowed.status.success(),
        "{}",
        String::from_utf8_lossy(&allowed.stderr)
    );
    let saved = std::fs::read_to_string(&mgr.file_path).unwrap();
    assert!(saved.contains("reply after release"));
    assert!(!saved.contains("must not be saved"));
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
async fn e2e_provider_status_retry_overrides_request_attempts() {
    for (label, status, max_retries, enabled, policy, expected_attempts) in [
        ("matched", 400, 2, true, "default", 3),
        ("unmatched", 503, 2, true, "default", 2),
        ("zero", 429, 0, true, "default", 1),
        ("global-off", 429, 2, false, "default", 1),
        ("provider-off", 429, 2, true, "none", 1),
    ] {
        let (base, agent_dir, workspace) = new_temp_env(label);
        let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
        save_settings(
            &paths.global_settings_path(),
            &PiSettings {
                retry: Some(RetrySettings {
                    enabled: Some(enabled),
                    max_retries: Some(1),
                    base_delay_ms: Some(1),
                    max_delay_ms: Some(5),
                }),
                ..Default::default()
            },
        )
        .unwrap();
        let server = MockServer::start(
            (0..4)
                .map(|_| MockHttpReply::Error {
                    status,
                    body: "provider is unavailable".into(),
                })
                .collect(),
        )
        .await;
        write_mock_provider_config(
            &agent_dir,
            "retry",
            &server.base_url,
            ApiProtocol::OpenaiCompletions,
            "m",
            128_000,
        );
        let mut config = load_models_config(&paths.models_path()).unwrap();
        let provider = config.providers.get_mut("retry").unwrap();
        provider.retry_policy = Some(policy.into());
        provider.retry_status_codes = vec![400, 429];
        provider.retry_status_max_retries = Some(max_retries);
        save_models_config(&paths.models_path(), &config).unwrap();

        let session =
            SessionManager::create_in_memory(&workspace, "retry", "m", ThinkingLevel::Off, None)
                .unwrap();
        let session_id = session.header.id.clone();
        let (sender, mut receiver) = mpsc::unbounded_channel();
        let run = tokio::spawn(start_agent_run_with_sink(
            Arc::new(AppRuntimeState::new()),
            Arc::new(tokio::sync::Mutex::new(session)),
            session_id,
            label.into(),
            AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "Try the provider".into(),
                }],
                timestamp: Utc::now().timestamp_millis(),
            },
            ActiveRunHandle::new(label.into()),
            AgentRunOptions {
                agent_dir_override: Some(agent_dir),
                non_interactive: true,
                ..Default::default()
            },
            EventSink::Channel(sender),
        ));
        let mut retries = Vec::new();
        loop {
            match recv_ev(&mut receiver).await.expect("RunFinished") {
                AgentStreamEvent::Retrying {
                    attempt,
                    max_attempts,
                    ..
                } => retries.push((attempt, max_attempts)),
                AgentStreamEvent::RunFinished {
                    status: outcome,
                    error,
                    ..
                } => {
                    assert_eq!(outcome, "error", "{label}");
                    assert!(
                        error
                            .unwrap_or_default()
                            .contains(&format!("HTTP {status}")),
                        "{label}"
                    );
                    break;
                }
                _ => {}
            }
        }
        run.await.unwrap();
        assert_eq!(
            retries,
            (1..expected_attempts)
                .map(|i| (i, expected_attempts))
                .collect::<Vec<_>>(),
            "{label}"
        );
        assert_eq!(
            server.requests.lock().await.len(),
            expected_attempts as usize,
            "{label}"
        );
        std::fs::remove_dir_all(base).unwrap();
    }
}

/// A gateway between the client and the model reports its own hop failing ("Upstream HTTP/2
/// stream failed") with neither `code` nor `type`, so the provider classifies it as
/// non-retryable even though nothing about the request was rejected. Such a failure must be
/// retried on its own, including when visible output already reached the UI; a request-level
/// error after output must still surface immediately.
///
/// Retrying after visible output is only safe for sinks that can replace the partial, i.e. the
/// Tauri UI. This test drives `EventSink::Channel` (what the CLI and the runner tests use), so
/// each case below must NOT retry once output exists; `channel_sinks_cannot_replace_a_partial_retry`
/// in the runner unit tests guards the sink-level decision.
#[tokio::test]
async fn e2e_upstream_stream_failure_after_output_does_not_retry_line_sinks() {
    let (base, agent_dir, ws) = new_temp_env("upstream_retry");
    let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
    save_settings(
        &paths.global_settings_path(),
        &PiSettings {
            retry: Some(RetrySettings {
                enabled: Some(true),
                max_retries: Some(2),
                // Keep the backoff out of the test's wall clock.
                base_delay_ms: Some(1),
                max_delay_ms: Some(5),
            }),
            ..Default::default()
        },
    )
    .unwrap();

    let half_answer =
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"half an answer\"}}]}\n\n";

    // 1. Mid-stream gateway failure after visible output: retry, then finish on the next reply.
    let gateway_srv = MockServer::start(vec![
        MockHttpReply::Sse {
            chunks: vec![
                half_answer.to_string(),
                "data: {\"error\":{\"message\":\"Upstream HTTP/2 stream failed\"}}\n\n".to_string(),
            ],
            delay_per_chunk_ms: 0,
        },
        openai_chat_text_sse("recovered answer"),
    ])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "p-upstream",
        &gateway_srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m1",
        128_000,
    );
    {
        let mgr =
            SessionManager::create_in_memory(&ws, "p-upstream", "m1", ThinkingLevel::Off, None)
                .unwrap();
        let sid = mgr.header.id.clone();
        let state = Arc::new(AppRuntimeState::new());
        let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
        state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
        let handle = ActiveRunHandle::new("r_upstream".to_string());
        state.active_runs.insert(sid.clone(), handle.clone());
        let (tx, mut rx) = mpsc::unbounded_channel();
        tokio::spawn(start_agent_run_with_sink(
            Arc::clone(&state),
            Arc::clone(&session_arc),
            sid,
            "r_upstream".to_string(),
            AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "trigger upstream failure".to_string(),
                }],
                timestamp: Utc::now().timestamp_millis(),
            },
            handle,
            AgentRunOptions {
                agent_dir_override: Some(agent_dir.clone()),
                non_interactive: true,
                ..Default::default()
            },
            EventSink::Channel(tx),
        ));

        let mut retry_reasons: Vec<String> = Vec::new();
        let mut text_before_retry = String::new();
        let mut text_after_retry = String::new();
        let mut finished = None;
        while let Some(ev) = recv_ev(&mut rx).await {
            match ev {
                AgentStreamEvent::Retrying { reason, .. } => retry_reasons.push(reason),
                AgentStreamEvent::TextDelta { delta, .. } => {
                    if retry_reasons.is_empty() {
                        text_before_retry.push_str(&delta);
                    } else {
                        text_after_retry.push_str(&delta);
                    }
                }
                AgentStreamEvent::RunFinished { status, error, .. } => {
                    finished = Some((status, error));
                    break;
                }
                _ => {}
            }
        }
        let (status, error) = finished.expect("RunFinished");
        // The CLI has already printed the partial, so a retry would append a second answer to
        // stdout. The transport failure must surface instead of retrying.
        assert_eq!(status, "error");
        assert!(error
            .unwrap_or_default()
            .contains("Upstream HTTP/2 stream failed"));
        assert_eq!(retry_reasons.len(), 0, "{retry_reasons:?}");
        assert_eq!(text_before_retry, "half an answer");
        assert!(text_after_retry.is_empty());
        assert_eq!(gateway_srv.requests.lock().await.len(), 1);
    }

    // 2. A request-level error after output is not a transport failure: no retry, run fails.
    let request_srv = MockServer::start(vec![MockHttpReply::Sse {
        chunks: vec![
            half_answer.to_string(),
            "data: {\"error\":{\"message\":\"invalid_request_error: tool schema rejected\"}}\n\n"
                .to_string(),
        ],
        delay_per_chunk_ms: 0,
    }])
    .await;
    write_mock_provider_config(
        &agent_dir,
        "p-request-error",
        &request_srv.base_url,
        ApiProtocol::OpenaiCompletions,
        "m1",
        128_000,
    );
    {
        let mgr = SessionManager::create_in_memory(
            &ws,
            "p-request-error",
            "m1",
            ThinkingLevel::Off,
            None,
        )
        .unwrap();
        let sid = mgr.header.id.clone();
        let state = Arc::new(AppRuntimeState::new());
        let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
        state.sessions.insert(sid.clone(), Arc::clone(&session_arc));
        let handle = ActiveRunHandle::new("r_request_error".to_string());
        state.active_runs.insert(sid.clone(), handle.clone());
        let (tx, mut rx) = mpsc::unbounded_channel();
        tokio::spawn(start_agent_run_with_sink(
            Arc::clone(&state),
            Arc::clone(&session_arc),
            sid,
            "r_request_error".to_string(),
            AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "trigger request error".to_string(),
                }],
                timestamp: Utc::now().timestamp_millis(),
            },
            handle,
            AgentRunOptions {
                agent_dir_override: Some(agent_dir.clone()),
                non_interactive: true,
                ..Default::default()
            },
            EventSink::Channel(tx),
        ));

        let mut retries = 0;
        let mut finished = None;
        while let Some(ev) = recv_ev(&mut rx).await {
            match ev {
                AgentStreamEvent::Retrying { .. } => retries += 1,
                AgentStreamEvent::RunFinished { status, error, .. } => {
                    finished = Some((status, error));
                    break;
                }
                _ => {}
            }
        }
        let (status, error) = finished.expect("RunFinished");
        assert_eq!(status, "error");
        assert!(error
            .unwrap_or_default()
            .contains("invalid_request_error: tool schema rejected"));
        assert_eq!(retries, 0, "a rejected request must not be retried");
        assert_eq!(request_srv.requests.lock().await.len(), 1);
    }

    let _ = std::fs::remove_dir_all(base);
}

// The same two real grep calls exercise the parallel path under different scopes.
#[tokio::test]
async fn e2e_native_smart_context_compacts_parallel_grep_and_serial_mcp() {
    check_smart_context(true, true, AgentRunOptions::default()).await;
}

#[tokio::test]
async fn e2e_native_smart_context_is_off_for_non_persisted_sessions() {
    check_smart_context(false, false, AgentRunOptions::default()).await;
}

#[tokio::test]
async fn e2e_native_smart_context_respects_permission_and_tool_scope() {
    for options in [
        AgentRunOptions {
            permission_mode_override: Some("readonly".into()),
            ..Default::default()
        },
        AgentRunOptions {
            tools_override: Some(vec!["grep".into()]),
            ..Default::default()
        },
    ] {
        check_smart_context(true, false, options).await;
    }
}

async fn check_smart_context(persist: bool, enabled: bool, mut options: AgentRunOptions) {
    let (base, agent_dir, ws) = new_temp_env("smart_context");
    for tag in ["alpha", "beta"] {
        let mut data = String::new();
        for i in 0..96 {
            let marker = if i == 48 { "MIDDLE" } else { "row" };
            data.push_str(&format!(
                "{tag}_{marker}_{i} needle {}\n",
                "padding-".repeat(38)
            ));
        }
        std::fs::write(ws.join(format!("{tag}.log")), data).unwrap();
    }
    let mut calls = vec![
        (
            "alpha",
            "grep",
            json!({"pattern":"needle", "path":"alpha.log"}),
        ),
        (
            "beta",
            "grep",
            json!({"pattern":"needle", "path":"beta.log"}),
        ),
    ];
    if enabled {
        let (url, _) = start_discovery_mcp().await;
        let cfg = agent_dir.join("mcp.json");
        std::fs::write(
            &cfg,
            json!({"mcpServers":{"notes":{"url":url}}}).to_string(),
        )
        .unwrap();
        options.mcp_manager = Some(Arc::new(McpManager::new(cfg)));
        calls.push((
            "notes",
            "mcp__notes__search_notes",
            json!({"keyword":"large-output"}),
        ));
    }
    let mut responses = vec![openai_chat_tool_sse(calls)];
    if enabled {
        responses.push(openai_chat_tool_sse(vec![
            (
                "lookup",
                "context_search",
                json!({"query":"alpha_MIDDLE_48"}),
            ),
            (
                "lookup_mcp",
                "context_search",
                json!({"query":"mcp_saved_marker","literal":true}),
            ),
        ]));
    }
    responses.push(openai_chat_text_sse("Done."));
    let server = MockServer::start(responses).await;
    write_mock_provider_config(
        &agent_dir,
        "oai",
        &server.base_url,
        ApiProtocol::OpenaiCompletions,
        "m",
        128_000,
    );
    let session = SessionManager::create_with_options(
        &ws,
        Some(&base),
        persist,
        "oai",
        "m",
        ThinkingLevel::Off,
        None,
    )
    .unwrap();
    let path = session.file_path.clone();
    let id = session.header.id.clone();
    let state = Arc::new(AppRuntimeState::new());
    let session = Arc::new(tokio::sync::Mutex::new(session));
    state.sessions.insert(id.clone(), session.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();
    let run = tokio::spawn(start_agent_run_with_sink(
        state,
        session,
        id,
        "smart".into(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "Inspect the logs".into(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        ActiveRunHandle::new("smart".into()),
        AgentRunOptions {
            agent_dir_override: Some(agent_dir.clone()),
            ..options
        },
        EventSink::Channel(tx),
    ));
    let mut visible = std::collections::HashMap::new();
    loop {
        match recv_ev(&mut rx).await.expect("RunFinished") {
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                result,
                is_error,
                ..
            } => {
                assert!(!is_error, "{tool_call_id}: {result:?}");
                visible.insert(tool_call_id, serde_json::to_value(result).unwrap());
            }
            AgentStreamEvent::RunFinished { status, error, .. } => {
                assert_eq!(status, "completed", "{error:?}");
                break;
            }
            _ => {}
        }
    }
    run.await.unwrap();
    let requests = server.requests.lock().await;
    assert_eq!(requests.len(), if enabled { 3 } else { 2 });
    for (i, request) in requests.iter().enumerate() {
        let offers_search = request["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["function"]["name"] == "context_search");
        assert_eq!(offers_search, enabled && i > 0);
    }
    let tool_text = |index: usize, call: &str| {
        requests[index]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["role"] == "tool" && m["tool_call_id"] == call)
            .unwrap()["content"]
            .as_str()
            .unwrap()
    };
    for name in ["alpha", "beta"] {
        let ui = &visible[name];
        let raw = ui["content"][0]["text"].as_str().unwrap();
        let marker = format!("{name}_MIDDLE_48");
        assert!(raw.len() > 20 * 1024 && raw.contains(&marker));
        assert_eq!(ui["details"]["matchCount"], 96);
        let preview = tool_text(1, name);
        if enabled {
            let id = ui["details"]["smartContext"]["id"].as_str().unwrap();
            assert!(
                preview.len() <= 4096 && preview.contains("context_search") && preview.contains(id)
            );
            assert!(!preview.contains(&marker));
            assert_eq!(tool_text(2, name), preview);
        } else {
            assert!(ui["details"]["smartContext"].is_null());
            assert_eq!(preview, raw);
        }
    }
    if enabled {
        let lookup = tool_text(2, "lookup");
        assert!(lookup.contains("alpha_MIDDLE_48"));
        assert_eq!(visible["lookup"]["details"]["searchBytes"], lookup.len());
        // The model and UI must keep the existing MCP limit. The index is
        // built before truncation, so a later lookup can still read the tail.
        let notes = &visible["notes"];
        let raw = notes["content"][0]["text"].as_str().unwrap();
        assert!(raw.contains("truncated") && !raw.contains("mcp_saved_marker"));
        assert!(
            notes["details"]["smartContext"]["indexedBytes"]
                .as_u64()
                .unwrap()
                > raw.len() as u64
        );
        assert!(tool_text(1, "notes").len() <= 4096);
        assert!(tool_text(2, "lookup_mcp").contains("mcp_saved_marker"));
        let mut checked = 0;
        for line in std::fs::read_to_string(path).unwrap().lines() {
            let entry: Value = serde_json::from_str(line).unwrap();
            let msg = &entry["message"];
            if let Some(call) = msg["toolCallId"].as_str() {
                assert_eq!(msg["content"], visible[call]["content"]);
                assert_eq!(
                    msg["details"]["smartContext"],
                    visible[call]["details"]["smartContext"]
                );
                checked += 1;
            }
        }
        assert_eq!(checked, 5);
    } else {
        assert!(!agent_dir.join("context").exists());
    }
    let _ = std::fs::remove_dir_all(base);
}
