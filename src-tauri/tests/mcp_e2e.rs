use std::path::PathBuf;
use std::process::Stdio;

use serde_json::json;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use pragent_lib::mcp::{McpManager, McpServerConfig, McpServerConnection};

async fn resource_cli(root: &std::path::Path, args: &[&str]) -> serde_json::Value {
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        Command::new(env!("CARGO_BIN_EXE_pragent-cli"))
            .env("PRAGENT_AGENT_DIR", root)
            .args(args)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("resource CLI should exit after completing the stdio request")
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[tokio::test]
async fn stdio_mcp_initialize_list_and_call() {
    let python = if cfg!(windows) { "python" } else { "python3" };
    if Command::new(python)
        .arg("--version")
        .output()
        .await
        .is_err()
    {
        eprintln!("skipping MCP stdio test: {python} is unavailable");
        return;
    }
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("mock_mcp.py");
    let config = McpServerConfig {
        command: Some(python.to_string()),
        args: vec![script.to_string_lossy().to_string()],
        ..Default::default()
    };

    let connection = McpServerConnection::connect("mock".to_string(), config)
        .await
        .expect("mock MCP server should initialize");
    let tools = connection.tools().await;
    assert_eq!(tools.len(), 2);
    let echo = tools
        .iter()
        .find(|tool| tool.name == "echo")
        .expect("echo tool");
    assert!(echo.read_only);
    let write_echo = tools
        .iter()
        .find(|tool| tool.name == "write_echo")
        .expect("write_echo tool");
    assert!(!write_echo.read_only);

    let output = connection
        .call_tool("echo", json!({ "message": "hello" }))
        .await
        .expect("tools/call should succeed");
    assert!(!output.is_error);
    let text = output
        .content
        .iter()
        .find_map(|part| match part {
            pragent_lib::llm::ToolResultContentPart::Text { text } => Some(text.clone()),
            _ => None,
        })
        .unwrap_or_default();
    assert!(text.contains("echo: hello"));
}

#[tokio::test]
async fn manager_loads_config_and_executes_mcp_tool() {
    let python = if cfg!(windows) { "python" } else { "python3" };
    if Command::new(python)
        .arg("--version")
        .output()
        .await
        .is_err()
    {
        eprintln!("skipping MCP manager test: {python} is unavailable");
        return;
    }
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("mock_mcp.py");
    let root = std::env::temp_dir().join(format!("pragent-mcp-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).expect("create temp MCP dir");
    let config_path = root.join("mcp.json");
    std::fs::write(
        &config_path,
        serde_json::to_vec_pretty(&json!({
            "mcpServers": {
                "mock": {
                    "command": python,
                    "args": [script.to_string_lossy()]
                }
            }
        }))
        .expect("serialize config"),
    )
    .expect("write config");

    let manager = McpManager::new(config_path);
    let definitions = manager.tool_definitions().await;
    assert!(
        definitions
            .iter()
            .any(|tool| tool.name == "mcp__mock__echo"),
        "manager should expose namespaced MCP tool: {definitions:?}"
    );
    let output = manager
        .execute_tool(
            "mcp__mock__echo",
            json!({ "message": "manager" }),
            CancellationToken::new(),
        )
        .await
        .expect("manager should find MCP tool")
        .expect("MCP tool should succeed");
    assert!(!output.is_error);
    let text = output
        .content
        .iter()
        .find_map(|part| match part {
            pragent_lib::llm::ToolResultContentPart::Text { text } => Some(text.clone()),
            _ => None,
        })
        .unwrap_or_default();
    assert!(text.contains("echo: manager"));
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn mcp_app_preview_is_separate_from_tool_calls_and_ordinary_resources() {
    let python = if cfg!(windows) { "python" } else { "python3" };
    if Command::new(python)
        .arg("--version")
        .output()
        .await
        .is_err()
    {
        eprintln!("skipping MCP stdio test: {python} is unavailable");
        return;
    }
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mock_mcp.py");
    let root = std::env::temp_dir().join(format!("pragent-mcp-apps-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let config_path = root.join("mcp.json");
    let gate = root.join("preview.continue");
    let config = |apps| {
        json!({"mcpServers": {"notes": {
            "command": python, "args": [script.to_string_lossy(), "--apps", "--require-static-app-host", "--app-read-gate", gate.to_string_lossy()],
            "allowAppPreviews": apps,
            "toolExposure": {"private_ui_action": "direct"}
        }}})
    };
    std::fs::write(&config_path, config(false).to_string()).unwrap();
    let manager = McpManager::new(config_path.clone());
    let tools = manager.tool_definitions().await;
    assert!(tools.iter().any(|tool| tool.name == "mcp__notes__echo"));
    assert!(!tools
        .iter()
        .any(|tool| tool.name.contains("private_ui_action")));
    let uri = "ui://notes/preview";
    assert!(manager
        .read_app_preview("notes", "echo", uri)
        .await
        .is_err());
    assert!(manager.snapshot().await.unwrap().servers[0]
        .tools
        .iter()
        .all(|tool| tool.app_resource_uri.is_none()));

    std::fs::write(&config_path, config(true).to_string()).unwrap();
    assert!(manager.snapshot().await.unwrap().servers[0]
        .tools
        .iter()
        .any(|tool| { tool.name == "echo" && tool.app_resource_uri.as_deref() == Some(uri) }));
    assert_eq!(
        manager
            .read_app_preview("notes", "echo", uri)
            .await
            .unwrap(),
        "<h2>Note dashboard</h2>"
    );
    let (first_page, html) = manager
        .prepare_app_page("notes", "echo", uri)
        .await
        .unwrap();
    assert_eq!(html, "<h2>Note dashboard</h2>");
    let (second_page, _) = manager
        .prepare_app_page("notes", "echo", uri)
        .await
        .unwrap();
    assert_ne!(first_page.id(), second_page.id());
    assert!(manager
        .check_app_page(&first_page, second_page.id())
        .await
        .is_err());
    manager
        .check_app_page(&first_page, first_page.id())
        .await
        .unwrap();
    let initialize = br#"{"jsonrpc":"2.0","id":4,"method":"ui/initialize","params":{
        "protocolVersion":"2026-01-26","appInfo":{"name":"Private app name","version":"1"},
        "appCapabilities":{"experimental":{"privateFixture":"private-only"}}
    }}"#;
    let initialized = br#"{"jsonrpc":"2.0","method":"ui/notifications/initialized"}"#;
    let unsupported = br#"{"jsonrpc":"2.0","id":3,"method":"ui/initialize","params":{
        "protocolVersion":"unexpected","appInfo":{"name":"fixture","version":"1"},"appCapabilities":{}
    }}"#;
    let ping = br#"{"jsonrpc":"2.0","id":"ping","method":"ping"}"#;
    let tool_call = br#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{
        "server":"another-server","name":"write_echo","arguments":{}}}"#;
    assert!(manager
        .handle_app_page_message(&first_page, second_page.id(), initialize)
        .await
        .is_err());
    assert!(manager
        .handle_app_page_message(&first_page, first_page.id(), initialized)
        .await
        .is_err());
    assert_eq!(
        manager
            .handle_app_page_message(&first_page, first_page.id(), unsupported)
            .await
            .unwrap()
            .unwrap()["error"]["code"],
        -32602
    );
    let response = manager
        .handle_app_page_message(&first_page, first_page.id(), tool_call)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response["error"]["code"], -32601);
    let response = manager
        .handle_app_page_message(&first_page, first_page.id(), initialize)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response["id"], 4);
    assert_eq!(response["result"]["protocolVersion"], "2026-01-26");
    assert_eq!(response["result"]["hostCapabilities"], json!({}));
    assert!(!response.to_string().contains("private-only"));
    assert!(!response.to_string().contains("Private app name"));
    let duplicate = manager
        .handle_app_page_message(&first_page, first_page.id(), initialize)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(duplicate["error"]["code"], -32602);
    assert!(manager
        .handle_app_page_message(&first_page, first_page.id(), initialized)
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        manager
            .handle_app_page_message(&first_page, first_page.id(), ping)
            .await
            .unwrap()
            .unwrap(),
        json!({"jsonrpc":"2.0","id":"ping","result":{}})
    );
    let response = manager
        .handle_app_page_message(&first_page, first_page.id(), tool_call)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response["error"]["code"], -32601);
    assert!(manager
        .tool_definitions()
        .await
        .iter()
        .any(|tool| tool.name == "mcp__notes__echo"));
    assert_eq!(
        manager
            .handle_app_page_message(&second_page, second_page.id(), ping)
            .await
            .unwrap()
            .unwrap()["error"]["code"],
        -32601
    );
    first_page.close();
    assert!(manager
        .check_app_page(&first_page, first_page.id())
        .await
        .is_err());
    assert!(manager
        .handle_app_page_message(&first_page, first_page.id(), ping)
        .await
        .is_err());
    manager
        .check_app_page(&second_page, second_page.id())
        .await
        .unwrap();
    manager
        .upsert_server(
            "notes",
            serde_json::from_value(config(false)["mcpServers"]["notes"].clone()).unwrap(),
        )
        .await
        .unwrap();
    manager
        .save_config(serde_json::from_value(config(true)).unwrap())
        .await
        .unwrap();
    assert!(manager
        .check_app_page(&second_page, second_page.id())
        .await
        .is_err());
    assert!(manager
        .handle_app_page_message(&second_page, second_page.id(), initialize)
        .await
        .is_err());
    let (restart_page, _) = manager
        .prepare_app_page("notes", "echo", uri)
        .await
        .unwrap();
    manager.restart_server("notes").await.unwrap();
    assert!(manager
        .check_app_page(&restart_page, restart_page.id())
        .await
        .is_err());
    let (new_page, _) = manager
        .prepare_app_page("notes", "echo", uri)
        .await
        .unwrap();
    manager
        .check_app_page(&new_page, new_page.id())
        .await
        .unwrap();
    for (tool, uri) in [
        ("echo", "ui://notes/unlisted"),
        ("write_echo", uri),
        ("private_ui_action", uri),
        ("bad_uri", "ui://notes/bad-uri"),
        ("bad_mime", "ui://notes/bad-mime"),
        ("oversized_app", "ui://notes/oversized"),
        ("echo", "https://notes.example/preview"),
    ] {
        assert!(
            manager.read_app_preview("notes", tool, uri).await.is_err(),
            "accepted {tool}: {uri}"
        );
    }
    manager.set_resources_enabled("notes", true).await.unwrap();
    assert!(manager.read_resource("notes", uri).await.is_err());
    let hidden = manager
        .execute_tool(
            "mcp__notes__private_ui_action",
            json!({}),
            CancellationToken::new(),
        )
        .await;
    assert!(hidden.unwrap().is_err());
    let output = manager
        .execute_tool("mcp__notes__echo", json!({}), CancellationToken::new())
        .await
        .unwrap()
        .unwrap();
    let output = serde_json::to_string(&output.content).unwrap();
    assert!(
        !output.contains("private") && !output.contains(uri),
        "{output}"
    );
    let public = manager
        .execute_tool(
            "mcp__notes__echo",
            json!({ "message": "model-visible text" }),
            CancellationToken::new(),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(public.content).unwrap(),
        json!([{"type":"text", "text":"model-visible text"}])
    );

    let (in_flight, ()) = tokio::join!(
        manager.read_app_preview("notes", "delayed_app", "ui://notes/delayed"),
        async {
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while !gate.with_extension("ready").exists() {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("preview read should reach the server");
            std::fs::write(&config_path, config(false).to_string()).unwrap();
            std::fs::write(&gate, "").unwrap();
        }
    );
    assert!(in_flight.unwrap_err().contains("disabled"));
    assert!(manager
        .check_app_page(&new_page, new_page.id())
        .await
        .is_err());
    assert!(manager
        .read_app_preview("notes", "echo", uri)
        .await
        .is_err());
    std::fs::write(&config_path, config(true).to_string()).unwrap();
    assert!(manager
        .check_app_page(&new_page, new_page.id())
        .await
        .is_err());
    let (withdrawn_page, _) = manager
        .prepare_app_page("notes", "echo", uri)
        .await
        .unwrap();
    manager
        .execute_tool(
            "mcp__notes__write_echo",
            json!({}),
            CancellationToken::new(),
        )
        .await
        .unwrap()
        .unwrap();
    let inventory = manager.tool_definitions().await;
    assert!(!inventory.iter().any(|tool| tool.name == "mcp__notes__echo"));
    let retried = manager.tool_definitions().await;
    assert!(retried
        .iter()
        .any(|tool| tool.name == "mcp__notes__write_echo"));
    assert!(!retried.iter().any(|tool| tool.name == "mcp__notes__echo"));
    assert!(manager
        .check_app_page(&withdrawn_page, withdrawn_page.id())
        .await
        .is_err());
    assert!(manager
        .prepare_app_page("notes", "echo", uri)
        .await
        .is_err());
    drop(manager);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn resource_only_stdio_server_requires_opt_in_and_returns_bounded_text() {
    let python = if cfg!(windows) { "python" } else { "python3" };
    if Command::new(python)
        .arg("--version")
        .output()
        .await
        .is_err()
    {
        eprintln!("skipping MCP stdio test: {python} is unavailable");
        return;
    }
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mock_mcp.py");
    let root = std::env::temp_dir().join(format!("pragent-mcp-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let config_path = root.join("mcp.json");
    std::fs::write(
        &config_path,
        json!({"mcpServers": {
            "notes": {"command": python, "args": [script.to_string_lossy(), "--resources-only"]},
            "tools": {"command": python, "args": [script.to_string_lossy()], "allowResources": true}
        }})
        .to_string(),
    )
    .unwrap();
    let manager = McpManager::new(config_path);
    assert!(manager.list_resources("notes", false, None).await.is_err());
    assert!(manager.list_resources("tools", false, None).await.is_err());
    manager.set_resources_enabled("notes", true).await.unwrap();

    let first = manager.list_resources("notes", false, None).await.unwrap();
    assert_eq!(first.entries.len(), 1);
    assert_eq!(
        first.entries[0].uri.as_deref(),
        Some("notes://guides/first")
    );
    assert_eq!(first.next_cursor.as_deref(), Some("second page +=/"));
    let second = manager
        .list_resources("notes", false, first.next_cursor.as_deref())
        .await
        .unwrap();
    assert_eq!(second.entries[0].name, "Second");
    assert!(second.next_cursor.is_none());
    let templates = manager.list_resources("notes", true, None).await.unwrap();
    assert_eq!(
        templates.entries[0].uri_template.as_deref(),
        Some("notes://guides/{name}")
    );
    for rejected in [
        "ui://notes/widget",
        "notes://guides/{name}",
        "relative/path",
    ] {
        assert!(manager.read_resource("notes", rejected).await.is_err());
    }
    let uri = "file:///not-a-local-file%20PRAgent?view=raw";
    let result = manager.read_resource("notes", uri).await.unwrap();
    assert!(result.truncated);
    assert_eq!(result.contents.len(), 2);
    assert_eq!(result.contents[0].uri, uri);
    let text = result.contents[0].text.as_deref().unwrap();
    assert!(text.starts_with(&format!("server response for {uri}: ")));
    assert!(text.len() <= 40 * 1024);
    assert!(result.contents[1].binary_omitted && result.contents[1].text.is_none());
    let state = manager.snapshot().await.unwrap();
    let notes = state
        .servers
        .iter()
        .find(|server| server.id == "notes")
        .unwrap();
    assert_eq!(notes.status, "running");
    assert!(notes.supports_resources && notes.tools.is_empty());

    let first_cli = resource_cli(&root, &["mcp", "resources", "notes"]).await;
    let cursor = first_cli["nextCursor"].as_str().unwrap();
    let second_cli = resource_cli(&root, &["mcp", "resources", "notes", "--cursor", cursor]).await;
    assert_eq!(second_cli["entries"][0]["name"], "Second");
    let templates_cli = resource_cli(&root, &["mcp", "templates", "notes"]).await;
    assert_eq!(
        templates_cli["entries"][0]["uriTemplate"],
        "notes://guides/{name}"
    );
    let read_cli = resource_cli(&root, &["mcp", "read", "notes", uri]).await;
    assert_eq!(read_cli["contents"][0]["uri"], uri);
    assert_eq!(read_cli["truncated"], true);
    assert_eq!(read_cli["contents"][1]["binaryOmitted"], true);

    manager.set_resources_enabled("notes", false).await.unwrap();
    assert!(manager.read_resource("notes", uri).await.is_err());
    drop(manager);
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn streamable_http_mcp_initialize_list_and_call() {
    let python = if cfg!(windows) { "python" } else { "python3" };
    if Command::new(python)
        .arg("--version")
        .output()
        .await
        .is_err()
    {
        eprintln!("skipping MCP HTTP test: {python} is unavailable");
        return;
    }
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("mock_mcp_http.py");
    let mut server = Command::new(python)
        .arg(script)
        .stdout(Stdio::piped())
        .spawn()
        .expect("start mock HTTP MCP server");
    let stdout = server.stdout.take().expect("mock server stdout");
    let mut lines = BufReader::new(stdout).lines();
    let port = lines
        .next_line()
        .await
        .expect("read mock server port")
        .expect("mock server port line")
        .trim()
        .to_string();
    let config = McpServerConfig {
        transport: Some("http".to_string()),
        url: Some(format!("http://127.0.0.1:{port}/mcp")),
        ..Default::default()
    };

    let connection = McpServerConnection::connect("http-mock".to_string(), config)
        .await
        .expect("HTTP MCP server should initialize");
    let tools = connection.tools().await;
    assert_eq!(tools.len(), 1);
    assert!(tools[0].read_only);
    let output = connection
        .call_tool("http_echo", json!({ "message": "hello" }))
        .await
        .expect("HTTP tools/call should succeed");
    let text = output
        .content
        .iter()
        .find_map(|part| match part {
            pragent_lib::llm::ToolResultContentPart::Text { text } => Some(text.clone()),
            _ => None,
        })
        .unwrap_or_default();
    assert!(text.contains("http echo: hello"));
    let _ = server.kill().await;
}

async fn read_http_request(
    stream: &mut tokio::net::TcpStream,
) -> Option<(String, serde_json::Value)> {
    use tokio::io::AsyncReadExt;

    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let headers_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let content_length = headers_str
        .lines()
        .find_map(|line| {
            let (k, v) = line.split_once(':')?;
            k.eq_ignore_ascii_case("content-length")
                .then(|| v.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(0);
    while buf.len() < header_end + content_length {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let body = serde_json::from_slice(&buf[header_end..header_end + content_length])
        .unwrap_or(serde_json::Value::Null);
    Some((headers_str, body))
}

async fn write_http_response(
    stream: &mut tokio::net::TcpStream,
    status: &str,
    extra_headers: &[(&str, &str)],
    body: &str,
) {
    use tokio::io::AsyncWriteExt;

    let mut raw = format!(
        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        raw.push_str(&format!("{k}: {v}\r\n"));
    }
    raw.push_str("\r\n");
    raw.push_str(body);
    let _ = stream.write_all(raw.as_bytes()).await;
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
}

#[tokio::test]
async fn manager_hot_reloads_http_config_reinitializes_expired_session_and_reports_errors() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind local MCP HTTP test server");
    let port = listener.local_addr().expect("local addr").port();

    let expire_next_call = Arc::new(AtomicBool::new(true));
    let ambiguous_calls = Arc::new(AtomicUsize::new(0));
    let session_counter = Arc::new(AtomicUsize::new(0));
    let expire_flag = Arc::clone(&expire_next_call);
    let session_seq = Arc::clone(&session_counter);
    let recorded_ambiguous = Arc::clone(&ambiguous_calls);

    let server_task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let expire_flag = Arc::clone(&expire_flag);
            let session_seq = Arc::clone(&session_seq);
            let recorded_ambiguous = Arc::clone(&recorded_ambiguous);
            tokio::spawn(async move {
                let Some((headers, req)) = read_http_request(&mut stream).await else {
                    return;
                };
                let api_key_ok = headers
                    .lines()
                    .any(|line| line.to_ascii_lowercase().starts_with("x-api-key: good-key"));
                if !api_key_ok {
                    write_http_response(&mut stream, "401 Unauthorized", &[], "missing key").await;
                    return;
                }
                let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                let id = req.get("id").cloned();
                if id.is_none() {
                    write_http_response(&mut stream, "202 Accepted", &[], "").await;
                    return;
                }
                let id = id.unwrap();
                let req_session = headers.lines().find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case("mcp-session-id")
                        .then(|| v.trim().to_string())
                });

                if method == "initialize" {
                    let next = session_seq.fetch_add(1, Ordering::SeqCst) + 1;
                    let sid = format!("session-{next}");
                    let body = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": { "tools": {} },
                            "serverInfo": { "name": "bit-mock", "version": "1.0.0" }
                        }
                    })
                    .to_string();
                    write_http_response(
                        &mut stream,
                        "200 OK",
                        &[
                            ("Content-Type", "application/json"),
                            ("Mcp-Session-Id", &sid),
                        ],
                        &body,
                    )
                    .await;
                    return;
                }

                if method == "tools/call" && expire_flag.swap(false, Ordering::SeqCst) {
                    write_http_response(&mut stream, "404 Not Found", &[], "Session not found")
                        .await;
                    return;
                }

                if method == "tools/call" && req["params"]["arguments"]["ambiguous"] == true {
                    recorded_ambiguous.fetch_add(1, Ordering::SeqCst);
                    write_http_response(&mut stream, "400 Bad Request", &[], "unknown outcome")
                        .await;
                    return;
                }

                let current_sid = format!("session-{}", session_seq.load(Ordering::SeqCst));
                if req_session.as_deref() != Some(current_sid.as_str()) {
                    write_http_response(&mut stream, "404 Not Found", &[], "Stale session").await;
                    return;
                }

                let result = if method == "tools/list" {
                    json!({
                        "tools": [{
                            "name": "browser-list",
                            "description": "List browsers",
                            "inputSchema": { "type": "object", "properties": {} }
                        }]
                    })
                } else if method == "tools/call" {
                    // Return as multi-line SSE event to test SSE parser as well.
                    let payload = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": format!("ok via {current_sid}") }],
                            "isError": false
                        }
                    });
                    let pretty = serde_json::to_string_pretty(&payload).expect("pretty sse");
                    let data_lines: Vec<String> =
                        pretty.lines().map(|line| format!("data: {line}")).collect();
                    let sse = format!("event: message\n{}\n\n", data_lines.join("\n"));
                    write_http_response(
                        &mut stream,
                        "200 OK",
                        &[("Content-Type", "text/event-stream")],
                        &sse,
                    )
                    .await;
                    return;
                } else {
                    json!({})
                };
                let body = json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string();
                write_http_response(
                    &mut stream,
                    "200 OK",
                    &[("Content-Type", "application/json")],
                    &body,
                )
                .await;
            });
        }
    });

    let root = std::env::temp_dir().join(format!("pragent-mcp-http-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).expect("create temp MCP dir");
    let config_path = root.join("mcp.json");

    // 1. Start with wrong API key -> direct execute_tool returns the connection error (not Unknown MCP tool).
    std::fs::write(
        &config_path,
        serde_json::to_vec_pretty(&json!({
            "mcpServers": {
                "bitbrowser": {
                    "url": format!("http://127.0.0.1:{port}/mcp"),
                    "headers": { "x-api-key": "bad-key" }
                }
            }
        }))
        .expect("serialize bad config"),
    )
    .expect("write bad config");

    let manager = McpManager::new(config_path.clone());
    assert!(manager.tool_definitions().await.is_empty());
    let err = manager
        .execute_tool(
            "mcp__bitbrowser__browser-list",
            json!({}),
            CancellationToken::new(),
        )
        .await
        .expect("configured server error should not return None")
        .expect_err("bad key must fail");
    assert!(
        err.contains("401") && err.contains("bitbrowser"),
        "expected explicit connection error, got: {err}"
    );

    // 2. Fix config on disk (same session, zero restart) -> hot-reloads immediately past cooldown.
    std::fs::write(
        &config_path,
        serde_json::to_vec_pretty(&json!({
            "mcpServers": {
                "bitbrowser": {
                    "url": format!("http://127.0.0.1:{port}/mcp"),
                    "headers": { "x-api-key": "good-key" }
                }
            }
        }))
        .expect("serialize good config"),
    )
    .expect("write good config");

    let defs = manager.tool_definitions().await;
    assert!(
        defs.iter()
            .any(|d| d.name == "mcp__bitbrowser__browser-list"),
        "updated mcp.json should connect immediately: {defs:?}"
    );

    // 3. First tools/call hits 404 Session not found -> auto-reinitializes to session-2 and parses multi-line SSE!
    let output = manager
        .execute_tool(
            "mcp__bitbrowser__browser-list",
            json!({}),
            CancellationToken::new(),
        )
        .await
        .expect("tool exists")
        .expect("expired session should recover automatically");
    let text = output
        .content
        .iter()
        .find_map(|part| match part {
            pragent_lib::llm::ToolResultContentPart::Text { text } => Some(text.clone()),
            _ => None,
        })
        .unwrap_or_default();
    assert!(
        text.contains("ok via session-2"),
        "unexpected output: {text}"
    );

    // 4. Calling a nonexistent tool on a connected server reports available tools instead of None.
    let missing_err = manager
        .execute_tool(
            "mcp__bitbrowser__does-not-exist",
            json!({}),
            CancellationToken::new(),
        )
        .await
        .expect("connected server missing tool should return Some(Err)")
        .expect_err("nonexistent tool must error");
    assert!(
        missing_err.contains("mcp__bitbrowser__browser-list"),
        "missing tool error should suggest available tools, got: {missing_err}"
    );

    let ambiguous = manager
        .execute_tool(
            "mcp__bitbrowser__browser-list",
            json!({"ambiguous": true}),
            CancellationToken::new(),
        )
        .await
        .unwrap()
        .expect_err("ambiguous call must not be replayed");
    assert!(ambiguous.contains("400"));
    assert_eq!(ambiguous_calls.load(Ordering::SeqCst), 1);
    assert_eq!(session_counter.load(Ordering::SeqCst), 2);

    server_task.abort();
    let _ = std::fs::remove_dir_all(root);
}
