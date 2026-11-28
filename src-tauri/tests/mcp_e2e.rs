use std::path::PathBuf;
use std::process::Stdio;

use serde_json::json;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use pragent_lib::mcp::{McpManager, McpServerConfig, McpServerConnection};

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
    let session_counter = Arc::new(AtomicUsize::new(0));
    let expire_flag = Arc::clone(&expire_next_call);
    let session_seq = Arc::clone(&session_counter);

    let server_task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let expire_flag = Arc::clone(&expire_flag);
            let session_seq = Arc::clone(&session_seq);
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

    server_task.abort();
    let _ = std::fs::remove_dir_all(root);
}
