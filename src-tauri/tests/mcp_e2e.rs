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
