use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{oneshot, Mutex, RwLock};

use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::ToolExecutionOutput;

use super::config::{McpServerConfig, TransportKind};

const MCP_PROTOCOL_VERSION: &str = "2025-03-26";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub read_only: bool,
}

pub struct McpServerConnection {
    pub server_id: String,
    pub config: McpServerConfig,
    client: McpClient,
    tools: RwLock<Vec<McpToolInfo>>,
    dirty: Arc<AtomicBool>,
}

type PendingRequests = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

enum McpClient {
    Stdio(Box<StdioClient>),
    Http(Box<HttpClient>),
}

struct StdioClient {
    _child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    pending: PendingRequests,
    next_id: AtomicU64,
}

struct HttpClient {
    client: reqwest::Client,
    url: String,
    headers: HashMap<String, String>,
    session_id: RwLock<Option<String>>,
    protocol_version: RwLock<Option<String>>,
    next_id: AtomicU64,
}

impl McpServerConnection {
    pub async fn connect(server_id: String, config: McpServerConfig) -> Result<Self, String> {
        let transport = config
            .transport_kind()
            .ok_or_else(|| "Transport must be stdio or http".to_string())?;
        let dirty = Arc::new(AtomicBool::new(false));
        let client = match transport {
            TransportKind::Stdio => {
                McpClient::Stdio(Box::new(StdioClient::spawn(&config, Arc::clone(&dirty))?))
            }
            TransportKind::Http => McpClient::Http(Box::new(HttpClient::new(&config)?)),
        };
        let connection = Self {
            server_id,
            config,
            client,
            tools: RwLock::new(Vec::new()),
            dirty,
        };

        let init_result = connection
            .request(
                "initialize",
                json!({
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": { "name": "PRAgent", "version": env!("CARGO_PKG_VERSION") }
                }),
            )
            .await?;
        let negotiated = init_result
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or(MCP_PROTOCOL_VERSION)
            .to_string();
        connection.set_protocol_version(negotiated).await?;
        connection
            .notify("notifications/initialized", json!({}))
            .await?;
        connection.refresh_tools().await?;
        Ok(connection)
    }

    pub fn transport_name(&self) -> &'static str {
        match self.client {
            McpClient::Stdio(_) => "stdio",
            McpClient::Http(_) => "http",
        }
    }

    pub async fn tools(&self) -> Vec<McpToolInfo> {
        if self.dirty.swap(false, Ordering::SeqCst) || matches!(&self.client, McpClient::Http(_)) {
            let _ = self.refresh_tools().await;
        }
        self.tools.read().await.clone()
    }

    pub async fn cached_tools(&self) -> Vec<McpToolInfo> {
        if self.dirty.swap(false, Ordering::SeqCst) {
            let _ = self.refresh_tools().await;
        }
        let cached = self.tools.read().await.clone();
        if !cached.is_empty() {
            return cached;
        }
        self.tools().await
    }

    pub async fn refresh_tools(&self) -> Result<Vec<McpToolInfo>, String> {
        let mut all = Vec::new();
        let mut cursor: Option<String> = None;
        let mut seen_cursors = std::collections::HashSet::new();
        loop {
            let params = cursor
                .as_ref()
                .map(|value| json!({ "cursor": value }))
                .unwrap_or_else(|| json!({}));
            let result = self.request("tools/list", params).await?;
            if let Some(items) = result.get("tools").and_then(Value::as_array) {
                for item in items {
                    let Some(name) = item.get("name").and_then(Value::as_str) else {
                        continue;
                    };
                    let description = item
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let input_schema = item
                        .get("inputSchema")
                        .cloned()
                        .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                    let read_only = item
                        .get("annotations")
                        .and_then(|value| value.get("readOnlyHint"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    all.push(McpToolInfo {
                        name: name.to_string(),
                        description,
                        input_schema,
                        read_only,
                    });
                }
            }
            cursor = result
                .get("nextCursor")
                .and_then(Value::as_str)
                .map(str::to_string);
            if cursor.is_none() || !seen_cursors.insert(cursor.clone().unwrap_or_default()) {
                break;
            }
        }
        all.sort_by(|a, b| a.name.cmp(&b.name));
        *self.tools.write().await = all.clone();
        Ok(all)
    }

    pub async fn call_tool(
        &self,
        tool_name: &str,
        arguments: Value,
    ) -> Result<ToolExecutionOutput, String> {
        let result = self
            .request(
                "tools/call",
                json!({ "name": tool_name, "arguments": arguments }),
            )
            .await?;
        let is_error = result
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let mut content = Vec::new();
        if let Some(items) = result.get("content").and_then(Value::as_array) {
            for item in items {
                if let Some(part) = convert_content(item) {
                    content.push(part);
                }
            }
        }
        if content.is_empty() {
            let fallback = result
                .get("structuredContent")
                .cloned()
                .unwrap_or_else(|| json!({ "result": result }));
            content.push(ToolResultContentPart::Text {
                text: serde_json::to_string_pretty(&fallback).unwrap_or_else(|_| "{}".to_string()),
            });
        }
        Ok(ToolExecutionOutput {
            content,
            is_error,
            details: None,
        })
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        match &self.client {
            McpClient::Stdio(client) => client.request(method, params).await,
            McpClient::Http(client) => client.request(method, params).await,
        }
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        match &self.client {
            McpClient::Stdio(client) => client.notify(method, params).await,
            McpClient::Http(client) => client.notify(method, params).await,
        }
    }

    async fn set_protocol_version(&self, version: String) -> Result<(), String> {
        if let McpClient::Http(client) = &self.client {
            *client.protocol_version.write().await = Some(version);
        }
        Ok(())
    }
}

fn convert_content(item: &Value) -> Option<ToolResultContentPart> {
    match item.get("type").and_then(Value::as_str) {
        Some("text") => {
            item.get("text")
                .and_then(Value::as_str)
                .map(|text| ToolResultContentPart::Text {
                    text: text.to_string(),
                })
        }
        Some("image") => {
            let data = item.get("data").and_then(Value::as_str)?;
            let mime_type = item
                .get("mimeType")
                .and_then(Value::as_str)
                .unwrap_or("image/png");
            Some(ToolResultContentPart::Image {
                data: data.to_string(),
                mime_type: mime_type.to_string(),
            })
        }
        Some("resource") => {
            let resource = item.get("resource")?;
            if let Some(text) = resource.get("text").and_then(Value::as_str) {
                Some(ToolResultContentPart::Text {
                    text: text.to_string(),
                })
            } else {
                Some(ToolResultContentPart::Text {
                    text: serde_json::to_string_pretty(resource).unwrap_or_default(),
                })
            }
        }
        Some("resource_link") => {
            let uri = item.get("uri").and_then(Value::as_str).unwrap_or_default();
            let name = item.get("name").and_then(Value::as_str).unwrap_or(uri);
            Some(ToolResultContentPart::Text {
                text: format!("{name}: {uri}"),
            })
        }
        Some(other) => Some(ToolResultContentPart::Text {
            text: format!(
                "[MCP {other} content] {}",
                serde_json::to_string(item).unwrap_or_default()
            ),
        }),
        None => Some(ToolResultContentPart::Text {
            text: serde_json::to_string_pretty(item).unwrap_or_default(),
        }),
    }
}

#[cfg(windows)]
impl Drop for StdioClient {
    fn drop(&mut self) {
        // `kill_on_drop` only kills the direct child; with `cmd /C` wrappers (npx, node
        // scripts) the real server is a grandchild. Terminate the whole tree.
        if let Some(pid) = self._child.get_mut().id() {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let _ = std::process::Command::new("taskkill")
                .args(["/T", "/F", "/PID", &pid.to_string()])
                .creation_flags(CREATE_NO_WINDOW)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn();
        }
    }
}

impl StdioClient {
    fn spawn(config: &McpServerConfig, dirty: Arc<AtomicBool>) -> Result<Self, String> {
        let command = config
            .command
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "Stdio server requires a command".to_string())?;
        let mut cmd = if cfg!(windows) && !command.to_ascii_lowercase().ends_with(".exe") {
            let mut cmd = Command::new("cmd");
            cmd.arg("/C").arg(command);
            cmd
        } else {
            Command::new(command)
        };
        cmd.args(&config.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        if let Some(cwd) = config
            .cwd
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            cmd.current_dir(crate::config::paths::expand_tilde(cwd));
        }
        for (key, value) in &config.env {
            cmd.env(key, value);
        }
        let mut child = cmd
            .spawn()
            .map_err(|error| format!("Failed to start MCP server '{command}': {error}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "MCP server stdin unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "MCP server stdout unavailable".to_string())?;
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    eprintln!("[mcp stderr] {line}");
                }
            });
        }
        let pending: PendingRequests = Arc::new(Mutex::new(HashMap::new()));
        start_stdout_reader(stdout, Arc::clone(&pending), dirty);
        Ok(Self {
            _child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            pending,
            next_id: AtomicU64::new(1),
        })
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let line = format!("{payload}\n");
        {
            let mut stdin = self.stdin.lock().await;
            if let Err(error) = stdin.write_all(line.as_bytes()).await {
                self.pending.lock().await.remove(&id);
                return Err(format!("Failed to write to MCP server: {error}"));
            }
            if let Err(error) = stdin.flush().await {
                self.pending.lock().await.remove(&id);
                return Err(format!("Failed to flush MCP server stdin: {error}"));
            }
        }
        match tokio::time::timeout(REQUEST_TIMEOUT, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(format!("MCP server closed while waiting for '{method}'")),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!("MCP request '{method}' timed out"))
            }
        }
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let payload = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let line = format!("{payload}\n");
        let mut stdin = self.stdin.lock().await;
        stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|error| format!("Failed to write to MCP server: {error}"))?;
        stdin
            .flush()
            .await
            .map_err(|error| format!("Failed to flush MCP server stdin: {error}"))
    }
}

fn start_stdout_reader(stdout: ChildStdout, pending: PendingRequests, dirty: Arc<AtomicBool>) {
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(id) = value.get("id").and_then(Value::as_u64) {
                if let Some(sender) = pending.lock().await.remove(&id) {
                    let _ = sender.send(response_result(value, id));
                }
            } else if value.get("method").and_then(Value::as_str)
                == Some("notifications/tools/list_changed")
            {
                dirty.store(true, Ordering::SeqCst);
            }
        }
        let mut pending = pending.lock().await;
        for (_, sender) in pending.drain() {
            let _ = sender.send(Err("MCP server disconnected".to_string()));
        }
    });
}

impl HttpClient {
    fn new(config: &McpServerConfig) -> Result<Self, String> {
        let url = config
            .url
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "HTTP server requires a URL".to_string())?;
        Ok(Self {
            client: reqwest::Client::builder()
                .timeout(Duration::from_secs(120))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|error| format!("Failed to create MCP HTTP client: {error}"))?,
            url: url.to_string(),
            headers: config.headers.clone(),
            session_id: RwLock::new(None),
            protocol_version: RwLock::new(None),
            next_id: AtomicU64::new(1),
        })
    }

    async fn initialize_session(&self) -> Result<(), String> {
        *self.session_id.write().await = None;
        *self.protocol_version.write().await = None;
        let init_result = self
            .send_rpc(
                "initialize",
                json!({
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": { "name": "PRAgent", "version": env!("CARGO_PKG_VERSION") }
                }),
            )
            .await?;
        let negotiated = init_result
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or(MCP_PROTOCOL_VERSION)
            .to_string();
        *self.protocol_version.write().await = Some(negotiated);
        self.notify("notifications/initialized", json!({})).await
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let had_session = self.session_id.read().await.is_some();
        match self.send_rpc(method, params.clone()).await {
            Ok(value) => Ok(value),
            Err(error)
                if had_session
                    && method != "initialize"
                    && (error.starts_with("MCP HTTP 400") || error.starts_with("MCP HTTP 404")) =>
            {
                self.initialize_session().await?;
                self.send_rpc(method, params).await
            }
            Err(error)
                if method == "tools/list" && error.starts_with("MCP HTTP request failed:") =>
            {
                self.send_rpc(method, params).await
            }
            Err(error) => Err(error),
        }
    }

    async fn send_rpc(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let response = self.send(payload).await?;
        if !response.status().is_success() {
            let status = response.status();
            let body = crate::llm::sanitize_error_body(&response.text().await.unwrap_or_default());
            return Err(format!("MCP HTTP {status}: {body}"));
        }
        if let Some(session_id) = response
            .headers()
            .get("mcp-session-id")
            .and_then(|value| value.to_str().ok())
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            *self.session_id.write().await = Some(session_id.to_string());
        }
        let body = response.text().await.map_err(|error| error.to_string())?;
        parse_http_response(&body, id)
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let payload = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let response = self.send(payload).await?;
        if !response.status().is_success() {
            return Err(format!(
                "MCP HTTP notification failed: {}",
                response.status()
            ));
        }
        Ok(())
    }

    async fn send(&self, payload: Value) -> Result<reqwest::Response, String> {
        let mut request = self
            .client
            .post(&self.url)
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/event-stream",
            )
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .json(&payload);
        if let Some(session_id) = self.session_id.read().await.as_deref() {
            request = request.header("Mcp-Session-Id", session_id);
        }
        if let Some(version) = self.protocol_version.read().await.as_deref() {
            request = request.header("MCP-Protocol-Version", version);
        }
        for (key, value) in &self.headers {
            request = request.header(key, value);
        }
        request
            .send()
            .await
            .map_err(|error| format!("MCP HTTP request failed: {error}"))
    }
}

fn parse_http_event_value(value: Value, id: u64) -> Option<Result<Value, String>> {
    if let Some(items) = value.as_array() {
        return items
            .iter()
            .find(|item| item.get("id").and_then(Value::as_u64) == Some(id))
            .cloned()
            .map(|item| response_result(item, id));
    }
    if value.get("id").and_then(Value::as_u64) == Some(id) || value.get("error").is_some() {
        return Some(response_result(value, id));
    }
    None
}

fn parse_http_response(body: &str, id: u64) -> Result<Value, String> {
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        if let Some(res) = parse_http_event_value(value, id) {
            return res;
        }
    }
    let mut data_lines: Vec<&str> = Vec::new();
    for line in body.lines().chain(std::iter::once("")) {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.is_empty() {
            if !data_lines.is_empty() {
                let payload = data_lines.join("\n");
                data_lines.clear();
                let payload = payload.trim();
                if !payload.is_empty() && payload != "[DONE]" {
                    if let Ok(value) = serde_json::from_str::<Value>(payload) {
                        if let Some(res) = parse_http_event_value(value, id) {
                            return res;
                        }
                    }
                }
            }
            continue;
        }
        if let Some(data) = trimmed.trim_start().strip_prefix("data:") {
            data_lines.push(data.trim_start());
        }
    }
    let preview = crate::llm::sanitize_error_body(body);
    Err(format!(
        "MCP HTTP response did not contain a JSON-RPC result ({preview})"
    ))
}

fn response_result(value: Value, id: u64) -> Result<Value, String> {
    if let Some(error) = value.get("error") {
        let code = error.get("code").and_then(Value::as_i64).unwrap_or(0);
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("unknown MCP error");
        return Err(format!("MCP error {code}: {message}"));
    }
    if value.get("id").and_then(Value::as_u64) != Some(id) {
        return Err("MCP response id mismatch".to_string());
    }
    Ok(value.get("result").cloned().unwrap_or(Value::Null))
}

pub fn tool_definition(server_id: &str, tool: &McpToolInfo) -> ToolDefinition {
    ToolDefinition {
        name: safe_tool_name(server_id, &tool.name),
        description: format!(
            "MCP server `{server_id}`: {}",
            if tool.description.is_empty() {
                &tool.name
            } else {
                &tool.description
            }
        ),
        parameters: tool.input_schema.clone(),
    }
}

pub fn sanitize_mcp_segment(value: &str) -> String {
    value
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

pub fn safe_tool_name(server_id: &str, tool_name: &str) -> String {
    let server = sanitize_mcp_segment(server_id);
    let tool = sanitize_mcp_segment(tool_name);
    let base = format!("mcp__{server}__{tool}");
    let sanitized_differently = server != server_id || tool != tool_name;
    if !sanitized_differently && base.len() <= 64 {
        return base;
    }
    let mut hasher = Sha256::new();
    hasher.update(server_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(tool_name.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    let suffix = &digest[..8];
    let mut truncated = base;
    if truncated.len() > 55 {
        truncated.truncate(55);
    }
    format!("{truncated}_{suffix}")
}
