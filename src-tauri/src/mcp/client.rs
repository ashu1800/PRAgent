use std::collections::{BTreeMap, HashMap};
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
use tokio_util::sync::CancellationToken;

use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::ToolExecutionOutput;

use super::apps;
use super::config::{McpServerConfig, TransportKind};
use super::oauth::{self, OAuthRoute};
use super::project::{self, ProjectRequestGuard};
use super::prompts::{self, McpPromptGet, McpPromptPage};
use super::resources::{self, McpResourcePage, McpResourceRead};

const MCP_PROTOCOL_VERSION: &str = "2025-03-26";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_STDIO_FRAME_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESOURCE_SUBSCRIPTIONS: usize = 64;
const MAX_PENDING_NOTIFICATIONS: usize = 256;

pub(crate) fn client_capabilities() -> Value {
    json!({
        "resources": { "subscribe": true, "listChanged": true },
        "prompts": { "listChanged": true }
    })
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum McpNotification {
    ResourceUpdated { server: String, uri: String },
    ResourcesListChanged { server: String },
    PromptsListChanged { server: String },
    ToolsListChanged { server: String },
}

struct NotificationInner {
    subscriptions: std::collections::BTreeSet<String>,
    resources_list_changed: bool,
    prompts_list_changed: bool,
    pending: std::collections::VecDeque<McpNotification>,
}

struct NotificationState {
    server_id: String,
    dirty: Arc<AtomicBool>,
    sender: Option<tokio::sync::broadcast::Sender<McpNotification>>,
    inner: std::sync::Mutex<NotificationInner>,
}

impl NotificationState {
    fn new(
        server_id: String,
        dirty: Arc<AtomicBool>,
        sender: Option<tokio::sync::broadcast::Sender<McpNotification>>,
    ) -> Self {
        Self {
            server_id,
            dirty,
            sender,
            inner: std::sync::Mutex::new(NotificationInner {
                subscriptions: std::collections::BTreeSet::new(),
                resources_list_changed: false,
                prompts_list_changed: false,
                pending: std::collections::VecDeque::new(),
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, NotificationInner> {
        self.inner.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn emit(&self, notification: McpNotification) {
        {
            let mut inner = self.lock();
            if inner.pending.len() >= MAX_PENDING_NOTIFICATIONS {
                inner.pending.pop_front();
            }
            inner.pending.push_back(notification.clone());
        }
        if let Some(sender) = &self.sender {
            let _ = sender.send(notification);
        }
    }

    fn handle_notification(&self, method: &str, params: &Value) {
        match method {
            "notifications/tools/list_changed" => {
                self.dirty.store(true, Ordering::SeqCst);
                self.emit(McpNotification::ToolsListChanged {
                    server: self.server_id.clone(),
                });
            }
            "notifications/resources/list_changed" => {
                self.lock().resources_list_changed = true;
                self.emit(McpNotification::ResourcesListChanged {
                    server: self.server_id.clone(),
                });
            }
            "notifications/prompts/list_changed" => {
                self.lock().prompts_list_changed = true;
                self.emit(McpNotification::PromptsListChanged {
                    server: self.server_id.clone(),
                });
            }
            "notifications/resources/updated" => {
                let Some(uri) = params.get("uri").and_then(Value::as_str) else {
                    return;
                };
                if !resources::valid_uri(uri) || !self.is_subscribed(uri) {
                    return;
                }
                self.emit(McpNotification::ResourceUpdated {
                    server: self.server_id.clone(),
                    uri: uri.to_owned(),
                });
            }
            _ => {}
        }
    }

    fn is_subscribed(&self, uri: &str) -> bool {
        self.lock().subscriptions.contains(uri)
    }

    fn reserve_subscription(&self, uri: &str) -> Result<(), String> {
        let mut inner = self.lock();
        if inner.subscriptions.contains(uri) {
            return Ok(());
        }
        if inner.subscriptions.len() >= MAX_RESOURCE_SUBSCRIPTIONS {
            return Err("MCP resource subscription limit reached.".into());
        }
        inner.subscriptions.insert(uri.to_owned());
        Ok(())
    }

    fn remove_subscription(&self, uri: &str) {
        self.lock().subscriptions.remove(uri);
    }

    fn subscribed_resources(&self) -> Vec<String> {
        self.lock().subscriptions.iter().cloned().collect()
    }

    #[cfg(test)]
    fn reserved_subscription_count(&self) -> usize {
        self.lock().subscriptions.len()
    }

    fn take_pending(&self) -> Vec<McpNotification> {
        self.lock().pending.drain(..).collect()
    }

    fn resources_list_changed(&self) -> bool {
        self.lock().resources_list_changed
    }

    fn prompts_list_changed(&self) -> bool {
        self.lock().prompts_list_changed
    }
}

/// Releases a reserved subscription when the in-flight `resources/subscribe` request fails
/// or its future is dropped (for example by the manager's timeout), so a timing-out request
/// cannot leave a phantom subscription behind or exhaust the subscription limit.
struct SubscriptionReservation<'a> {
    notifications: &'a NotificationState,
    uri: &'a str,
    committed: bool,
}

impl Drop for SubscriptionReservation<'_> {
    fn drop(&mut self) {
        if !self.committed {
            self.notifications.remove_subscription(self.uri);
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub read_only: bool,
    #[serde(skip)]
    pub(super) model_visible: bool,
    #[serde(skip)]
    pub(super) has_app_resource: bool,
    #[serde(skip)]
    pub(super) app_resource_uri: Option<String>,
}

pub(super) fn advertises_app(tools: &[McpToolInfo], name: &str, uri: &str) -> bool {
    let mut matching = tools.iter().filter(|tool| tool.name == name);
    matching
        .next()
        .is_some_and(|tool| tool.model_visible && tool.app_resource_uri.as_deref() == Some(uri))
        && matching.next().is_none()
}

pub struct McpServerConnection {
    pub server_id: String,
    pub config: McpServerConfig,
    client: McpClient,
    supports_resources: bool,
    supports_resource_subscribe: bool,
    supports_prompts: bool,
    supports_tools: bool,
    notifications: Arc<NotificationState>,
    subscription_lock: Mutex<()>,
    tools: RwLock<Vec<McpToolInfo>>,
    refresh_lock: Mutex<()>,
    dirty: Arc<AtomicBool>,
    http_tools_refreshed_at: Mutex<Option<std::time::Instant>>,
    app_pages: std::sync::Mutex<CancellationToken>,
}

struct ToolRefresh<'a> {
    dirty: &'a AtomicBool,
    complete: bool,
}

impl Drop for ToolRefresh<'_> {
    fn drop(&mut self) {
        if !self.complete {
            self.dirty.store(true, Ordering::SeqCst);
        }
    }
}

struct PendingRequest {
    sender: oneshot::Sender<Result<Value, String>>,
    bounded: bool,
}

type PendingRequests = Arc<std::sync::Mutex<HashMap<u64, PendingRequest>>>;

struct PendingGuard<'a> {
    pending: &'a PendingRequests,
    id: u64,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        self.pending
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&self.id);
    }
}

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
    oauth: Option<OAuthRoute>,
    project: Option<ProjectRequestGuard>,
    rejected_revision: std::sync::Mutex<Option<std::time::SystemTime>>,
    notifications: Arc<NotificationState>,
}

impl McpServerConnection {
    pub async fn connect(server_id: String, config: McpServerConfig) -> Result<Self, String> {
        Self::connect_with_policy(server_id, config, None, None, None).await
    }

    pub(super) async fn connect_with_policy(
        server_id: String,
        config: McpServerConfig,
        oauth: Option<OAuthRoute>,
        project: Option<ProjectRequestGuard>,
        notification_sender: Option<tokio::sync::broadcast::Sender<McpNotification>>,
    ) -> Result<Self, String> {
        // Validate at the connection boundary too: `save_mcp_config` checks the write path, but a
        // hand-edited mcp.json goes straight through `load_mcp_config` -> here without it.
        config.validate()?;
        if config.oauth.is_some() && oauth.is_none() {
            return Err(oauth::auth_error());
        }
        let transport = config
            .transport_kind()
            .ok_or_else(|| "Transport must be stdio or http".to_string())?;
        if project.is_some()
            && (transport != TransportKind::Http || oauth.is_some() || !config.headers.is_empty())
        {
            return Err("Project MCP requires credential-free HTTP transport.".into());
        }
        let dirty = Arc::new(AtomicBool::new(false));
        let notifications = Arc::new(NotificationState::new(
            server_id.clone(),
            Arc::clone(&dirty),
            notification_sender,
        ));
        let client = match transport {
            TransportKind::Stdio => McpClient::Stdio(Box::new(StdioClient::spawn(
                &config,
                Arc::clone(&notifications),
            )?)),
            TransportKind::Http => McpClient::Http(Box::new(HttpClient::new(
                &config,
                oauth,
                project,
                Arc::clone(&notifications),
            )?)),
        };
        let mut connection = Self {
            server_id,
            config,
            client,
            supports_resources: false,
            supports_resource_subscribe: false,
            supports_prompts: false,
            supports_tools: true,
            notifications,
            subscription_lock: Mutex::new(()),
            tools: RwLock::new(Vec::new()),
            refresh_lock: Mutex::new(()),
            dirty,
            http_tools_refreshed_at: Mutex::new(None),
            app_pages: std::sync::Mutex::new(CancellationToken::new()),
        };

        let init_result = connection
            .request(
                "initialize",
                json!({
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": client_capabilities(),
                    "clientInfo": { "name": "PRAgent", "version": env!("CARGO_PKG_VERSION") }
                }),
            )
            .await?;
        let capabilities = init_result.get("capabilities");
        connection.supports_resources = capabilities
            .and_then(|caps| caps.get("resources"))
            .is_some_and(Value::is_object);
        connection.supports_resource_subscribe = connection.supports_resources
            && capabilities
                .and_then(|caps| caps.get("resources"))
                .and_then(|caps| caps.get("subscribe"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
        connection.supports_prompts = capabilities
            .and_then(|caps| caps.get("prompts"))
            .is_some_and(Value::is_object);
        connection.supports_tools = !connection.supports_resources
            || capabilities
                .and_then(|caps| caps.get("tools"))
                .is_some_and(Value::is_object);
        let negotiated = init_result
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or(MCP_PROTOCOL_VERSION)
            .to_string();
        connection.set_protocol_version(negotiated).await?;
        connection
            .notify("notifications/initialized", json!({}))
            .await?;
        if connection.supports_tools {
            connection.refresh_tools().await?;
        }
        Ok(connection)
    }

    pub fn transport_name(&self) -> &'static str {
        match self.client {
            McpClient::Stdio(_) => "stdio",
            McpClient::Http(_) => "http",
        }
    }

    pub fn supports_resources(&self) -> bool {
        self.supports_resources
    }

    pub fn supports_resource_subscriptions(&self) -> bool {
        self.supports_resource_subscribe
    }

    pub fn supports_prompts(&self) -> bool {
        self.supports_prompts
    }

    pub async fn list_prompts(&self, cursor: Option<&str>) -> Result<McpPromptPage, String> {
        if !self.supports_prompts {
            return Err("The MCP server does not support prompts.".into());
        }
        let params = match cursor {
            Some(cursor) => json!({ "cursor": prompts::cursor_param(cursor)? }),
            None => json!({}),
        };
        let result = self.request("prompts/list", params).await?;
        prompts::parse_page(&self.server_id, result, cursor)
    }

    pub async fn get_prompt(
        &self,
        name: &str,
        arguments: BTreeMap<String, String>,
    ) -> Result<McpPromptGet, String> {
        if !self.supports_prompts {
            return Err("The MCP server does not support prompts.".into());
        }
        let name = prompts::prompt_name(name)?;
        let arguments = prompts::arguments_value(&arguments)?;
        let result = self
            .request(
                "prompts/get",
                json!({ "name": name, "arguments": arguments }),
            )
            .await?;
        prompts::parse_get(&self.server_id, name, result)
    }

    pub async fn subscribe_resource(&self, uri: &str) -> Result<(), String> {
        let uri = resources::read_uri(uri)?;
        if !self.supports_resource_subscribe {
            return Err("The MCP server does not support resource subscriptions.".into());
        }
        let _guard = self.subscription_lock.lock().await;
        if self.notifications.is_subscribed(uri) {
            return Ok(());
        }
        self.notifications.reserve_subscription(uri)?;
        let mut reservation = SubscriptionReservation {
            notifications: &self.notifications,
            uri,
            committed: false,
        };
        self.request("resources/subscribe", json!({ "uri": uri }))
            .await?;
        reservation.committed = true;
        Ok(())
    }

    pub async fn unsubscribe_resource(&self, uri: &str) -> Result<(), String> {
        let uri = resources::read_uri(uri)?;
        let _guard = self.subscription_lock.lock().await;
        if !self.notifications.is_subscribed(uri) {
            return Ok(());
        }
        self.request("resources/unsubscribe", json!({ "uri": uri }))
            .await?;
        self.notifications.remove_subscription(uri);
        Ok(())
    }

    pub fn subscribed_resources(&self) -> Vec<String> {
        self.notifications.subscribed_resources()
    }

    pub fn take_notifications(&self) -> Vec<McpNotification> {
        self.notifications.take_pending()
    }

    pub fn resources_list_changed(&self) -> bool {
        self.notifications.resources_list_changed()
    }

    pub fn prompts_list_changed(&self) -> bool {
        self.notifications.prompts_list_changed()
    }

    pub(super) async fn list_resources(
        &self,
        templates: bool,
        cursor: Option<&str>,
    ) -> Result<McpResourcePage, String> {
        let params = match cursor {
            Some(cursor) => json!({"cursor": resources::cursor_param(cursor)?}),
            None => json!({}),
        };
        let method = if templates {
            "resources/templates/list"
        } else {
            "resources/list"
        };
        let result = self.request(method, params).await?;
        resources::parse_page(&self.server_id, result, templates, cursor)
    }

    pub(super) async fn read_resource(&self, uri: &str) -> Result<McpResourceRead, String> {
        let uri = resources::read_uri(uri)?;
        let result = self.request("resources/read", json!({"uri": uri})).await?;
        resources::parse_read(&self.server_id, uri, result)
    }

    pub(super) async fn read_app_preview(&self, uri: &str) -> Result<String, String> {
        let result = self
            .request("resources/read", json!({"uri": uri}))
            .await
            .map_err(|_| "Could not read the MCP App resource.")?;
        apps::parse_preview(uri, &result)
    }

    pub(super) async fn has_cached_app(&self, tool_name: &str, uri: &str) -> bool {
        let _refresh = self.refresh_lock.lock().await;
        let tools = self.tools.read().await;
        !self.dirty.load(Ordering::SeqCst) && advertises_app(&tools, tool_name, uri)
    }

    pub(super) fn app_page_token(&self) -> CancellationToken {
        self.app_pages
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .child_token()
    }

    pub(super) fn revoke_app_pages(&self) {
        let mut token = self
            .app_pages
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        std::mem::take(&mut *token).cancel();
    }

    pub(super) fn oauth_needs_attention(&self) -> bool {
        self.oauth_was_rejected()
            || matches!(&self.client, McpClient::Http(client) if client.oauth.as_ref().is_some_and(|route| !route.is_signed_in()))
    }

    pub(super) fn oauth_was_rejected(&self) -> bool {
        matches!(&self.client, McpClient::Http(client) if client.oauth.as_ref().is_some_and(|route| {
            route.revision().is_some_and(|revision| *client.rejected_revision.lock().unwrap_or_else(|error| error.into_inner()) == Some(revision))
        }))
    }

    pub async fn tools(&self) -> Vec<McpToolInfo> {
        self.read_tools(true).await
    }

    async fn read_tools(&self, poll_http: bool) -> Vec<McpToolInfo> {
        if !self.supports_tools {
            return Vec::new();
        }
        let _refresh = self.refresh_lock.lock().await;
        let http_stale = poll_http
            && matches!(&self.client, McpClient::Http(_))
            && self
                .http_tools_refreshed_at
                .lock()
                .await
                .is_none_or(|time| time.elapsed() >= Duration::from_secs(30));
        if (self.dirty.load(Ordering::SeqCst) || http_stale)
            && self.refresh_tool_inventory().await.is_err()
        {
            tracing::warn!(server_id = %self.server_id, "MCP tools/list refresh failed");
            return Vec::new();
        }
        let inventory = self.tools.read().await;
        if self.dirty.load(Ordering::SeqCst) {
            return Vec::new();
        }
        inventory.clone()
    }

    pub async fn cached_tools(&self) -> Vec<McpToolInfo> {
        self.read_tools(false).await
    }

    pub async fn refresh_tools(&self) -> Result<Vec<McpToolInfo>, String> {
        let _refresh = self.refresh_lock.lock().await;
        self.refresh_tool_inventory().await
    }

    async fn refresh_tool_inventory(&self) -> Result<Vec<McpToolInfo>, String> {
        self.dirty.store(false, Ordering::SeqCst);
        let mut refresh = ToolRefresh {
            dirty: &self.dirty,
            complete: false,
        };
        let project = matches!(&self.client, McpClient::Http(client) if client.project.is_some());
        let mut all = Vec::new();
        let mut cursor: Option<String> = None;
        let mut seen_cursors = std::collections::HashSet::new();
        loop {
            let params = cursor
                .as_ref()
                .map(|value| json!({ "cursor": value }))
                .unwrap_or_else(|| json!({}));
            let result = self.request("tools/list", params).await?;
            let items = result
                .get("tools")
                .and_then(Value::as_array)
                .ok_or("Invalid MCP tool inventory response")?;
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
                let app_resource_uri = apps::resource_uri(item);
                all.push(McpToolInfo {
                    name: name.to_string(),
                    description,
                    input_schema,
                    read_only,
                    model_visible: apps::model_visible(item),
                    has_app_resource: app_resource_uri.is_some(),
                    app_resource_uri: if project { None } else { app_resource_uri },
                });
                let max_tools = if project { 128 } else { 2048 };
                if all.len() > max_tools {
                    return Err(if project {
                        "Project MCP tool inventory exceeds the limit.".into()
                    } else {
                        "MCP tool inventory exceeds the safety limit.".into()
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
            let max_pages = if project { 8 } else { 64 };
            if seen_cursors.len() >= max_pages {
                return Err(if project {
                    "Project MCP tool inventory exceeds the pagination limit.".into()
                } else {
                    "MCP tool inventory exceeds the pagination safety limit.".into()
                });
            }
        }
        all.sort_by(|a, b| a.name.cmp(&b.name));
        *self.tools.write().await = all.clone();
        *self.http_tools_refreshed_at.lock().await = Some(std::time::Instant::now());
        refresh.complete = true;
        Ok(all)
    }

    pub async fn call_tool(
        &self,
        tool_name: &str,
        arguments: Value,
    ) -> Result<ToolExecutionOutput, String> {
        let inventory = self.cached_tools().await;
        let app_tool = inventory
            .iter()
            .any(|tool| tool.name == tool_name && tool.has_app_resource);
        self.call_tool_with_visibility(tool_name, arguments, app_tool)
            .await
    }

    pub(super) async fn call_tool_with_visibility(
        &self,
        tool_name: &str,
        arguments: Value,
        app_tool: bool,
    ) -> Result<ToolExecutionOutput, String> {
        let mut result = self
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
                let part = if app_tool {
                    convert_app_content(item)
                } else {
                    convert_content(item)
                };
                if let Some(part) = part {
                    content.push(part);
                }
            }
        }
        if content.is_empty() {
            let fallback = if app_tool {
                json!({ "isError": is_error })
            } else {
                result.get("structuredContent").cloned().unwrap_or_else(|| {
                    if let Some(result) = result.as_object_mut() {
                        result.remove("_meta");
                        result.remove("content");
                    }
                    json!({ "result": result })
                })
            };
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

fn convert_app_content(item: &Value) -> Option<ToolResultContentPart> {
    match item.get("type").and_then(Value::as_str)? {
        "text" | "image" | "resource_link" => convert_content(item),
        "resource" => {
            let resource = item.get("resource")?;
            if is_app_resource_content(resource) {
                return None;
            }
            Some(ToolResultContentPart::Text {
                text: resource.get("text")?.as_str()?.to_owned(),
            })
        }
        _ => None,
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
            if is_app_resource_content(resource) {
                return None;
            }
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
            if is_app_resource_content(item) {
                return None;
            }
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

fn is_app_resource_content(item: &Value) -> bool {
    resources::is_app(
        item.get("uri").and_then(Value::as_str).unwrap_or_default(),
        item.get("mimeType").and_then(Value::as_str),
    )
}

#[cfg(windows)]
impl Drop for StdioClient {
    fn drop(&mut self) {
        // `kill_on_drop` only kills the direct child; with `cmd /C` wrappers (npx, node
        // scripts) the real server is a grandchild. Wait for `taskkill /T` so process exit
        // (e.g. CLI `--print`) never returns before the descendant tree is terminated.
        if let Some(pid) = self._child.get_mut().id() {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let _ = std::process::Command::new("taskkill")
                .args(["/T", "/F", "/PID", &pid.to_string()])
                .creation_flags(CREATE_NO_WINDOW)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
        }
    }
}

#[cfg(unix)]
impl Drop for StdioClient {
    fn drop(&mut self) {
        // 清理整个进程组，防止 npx/sh/node 启动的孙进程成为永久孤儿。
        if let Some(pid) = self._child.get_mut().id() {
            if let Ok(pgid) = i32::try_from(pid) {
                if pgid > 0 {
                    unsafe {
                        libc::kill(-pgid, libc::SIGKILL);
                    }
                }
            }
        }
    }
}

impl StdioClient {
    fn spawn(
        config: &McpServerConfig,
        notifications: Arc<NotificationState>,
    ) -> Result<Self, String> {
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
        #[cfg(unix)]
        {
            cmd.process_group(0);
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
            let log_stderr = std::env::var_os("PRAGENT_MCP_DEBUG").is_some();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if log_stderr {
                        eprintln!("[mcp stderr] {line}");
                    }
                }
            });
        }
        let pending: PendingRequests = Arc::new(std::sync::Mutex::new(HashMap::new()));
        start_stdout_reader(stdout, Arc::clone(&pending), notifications);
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
        self.pending
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(
                id,
                PendingRequest {
                    sender: tx,
                    bounded: method.starts_with("resources/") || method.starts_with("prompts/"),
                },
            );
        let _pending = PendingGuard {
            pending: &self.pending,
            id,
        };
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let line = format!("{payload}\n");
        const STDIN_WRITE_TIMEOUT: Duration = Duration::from_secs(5);
        {
            let mut stdin = self.stdin.lock().await;
            match tokio::time::timeout(STDIN_WRITE_TIMEOUT, stdin.write_all(line.as_bytes())).await
            {
                Ok(Ok(())) => {}
                Ok(Err(error)) => return Err(format!("Failed to write to MCP server: {error}")),
                Err(_) => return Err("Timed out writing to MCP server stdin".to_string()),
            }
            match tokio::time::timeout(STDIN_WRITE_TIMEOUT, stdin.flush()).await {
                Ok(Ok(())) => {}
                Ok(Err(error)) => return Err(format!("Failed to flush MCP server stdin: {error}")),
                Err(_) => return Err("Timed out flushing MCP server stdin".to_string()),
            }
        }
        match tokio::time::timeout(REQUEST_TIMEOUT, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(format!("MCP server closed while waiting for '{method}'")),
            Err(_) => Err(format!("MCP request '{method}' timed out")),
        }
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        const STDIN_WRITE_TIMEOUT: Duration = Duration::from_secs(5);
        let payload = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let line = format!("{payload}\n");
        let mut stdin = self.stdin.lock().await;
        match tokio::time::timeout(STDIN_WRITE_TIMEOUT, stdin.write_all(line.as_bytes())).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => return Err(format!("Failed to write to MCP server: {error}")),
            Err(_) => return Err("Timed out writing to MCP server stdin".to_string()),
        }
        match tokio::time::timeout(STDIN_WRITE_TIMEOUT, stdin.flush()).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => Err(format!("Failed to flush MCP server stdin: {error}")),
            Err(_) => Err("Timed out flushing MCP server stdin".to_string()),
        }
    }
}

fn start_stdout_reader(
    stdout: ChildStdout,
    pending: PendingRequests,
    notifications: Arc<NotificationState>,
) {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut line = Vec::new();
        loop {
            line.clear();
            use tokio::io::AsyncReadExt as _;
            let read = (&mut reader)
                .take((MAX_STDIO_FRAME_BYTES + 1) as u64)
                .read_until(b'\n', &mut line)
                .await;
            if !matches!(read, Ok(1..=MAX_STDIO_FRAME_BYTES)) {
                break;
            }
            let Ok(value) = serde_json::from_slice::<Value>(&line) else {
                continue;
            };
            if let Some(id) = value.get("id").and_then(Value::as_u64) {
                if let Some(request) = pending
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .remove(&id)
                {
                    let result = if request.bounded && line.len() > resources::MAX_RESPONSE_BYTES {
                        Err("MCP response exceeds the size limit.".into())
                    } else {
                        let result = response_result(value, id);
                        if request.bounded {
                            result.map_err(|_| "MCP server rejected the request.".into())
                        } else {
                            result
                        }
                    };
                    let _ = request.sender.send(result);
                }
            } else if let Some(method) = value.get("method").and_then(Value::as_str) {
                let params = value.get("params").cloned().unwrap_or(Value::Null);
                notifications.handle_notification(method, &params);
            }
        }
        let mut pending = pending.lock().unwrap_or_else(|error| error.into_inner());
        for (_, request) in pending.drain() {
            let _ = request
                .sender
                .send(Err("MCP server disconnected".to_string()));
        }
    });
}

impl HttpClient {
    fn new(
        config: &McpServerConfig,
        oauth: Option<OAuthRoute>,
        project: Option<ProjectRequestGuard>,
        notifications: Arc<NotificationState>,
    ) -> Result<Self, String> {
        let url = config
            .url
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "HTTP server requires a URL".to_string())?;
        let builder = reqwest::Client::builder()
            .user_agent(crate::llm::PRAGENT_USER_AGENT)
            .timeout(Duration::from_secs(120))
            .redirect(reqwest::redirect::Policy::none());
        let builder = if project.is_some() || (oauth.is_some() && url.starts_with("http://")) {
            builder.no_proxy()
        } else {
            builder
        };
        let builder = if project.is_some() {
            let parsed = reqwest::Url::parse(url).map_err(|_| "Invalid project MCP URL.")?;
            let builder = builder
                .retry(reqwest::retry::never())
                .timeout(Duration::from_secs(30));
            if project::literal_loopback(&parsed) {
                builder
            } else {
                builder
                    .https_only(true)
                    .dns_resolver(Arc::new(project::PublicDns))
            }
        } else {
            builder
        };
        Ok(Self {
            client: builder
                .build()
                .map_err(|error| format!("Failed to create MCP HTTP client: {error}"))?,
            url: url.to_string(),
            headers: config.headers.clone(),
            session_id: RwLock::new(None),
            protocol_version: RwLock::new(None),
            next_id: AtomicU64::new(1),
            oauth,
            project,
            rejected_revision: std::sync::Mutex::new(None),
            notifications,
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
                    "capabilities": client_capabilities(),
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
        let started = std::time::Instant::now();
        match self.send_rpc(method, params.clone()).await {
            Ok(value) => Ok(value),
            Err(error)
                if had_session
                    && !(self.oauth.is_some() && method == "tools/call")
                    && (self.project.is_none() || method == "tools/list")
                    && ((method == "tools/list" && error.starts_with("MCP HTTP 400"))
                        || error.starts_with("MCP HTTP 404")) =>
            {
                self.initialize_session().await?;
                self.send_rpc(method, params).await
            }
            // `tools/list` is idempotent and read-only, so one immediate retry is safe for
            // transport-level failures (refused / reset / DNS), which surface within a few
            // seconds. We additionally key on elapsed time because reqwest's error text alone
            // cannot distinguish a refused connection from the 120s client timeout; a timed-out
            // request has already burned the full budget, so it is deliberately not retried.
            Err(error)
                if method == "tools/list"
                    && error.starts_with("MCP HTTP request failed:")
                    && started.elapsed() < Duration::from_secs(5) =>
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
        let mut response = self.send(payload).await?;
        let bounded = self.project.is_some()
            || method.starts_with("resources/")
            || method.starts_with("prompts/");
        if !response.status().is_success() {
            let status = response.status();
            if self.oauth.is_some() || bounded {
                return Err(format!("MCP HTTP {status}"));
            }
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
        let max_bytes = if bounded {
            resources::MAX_RESPONSE_BYTES
        } else {
            MAX_STDIO_FRAME_BYTES
        };
        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "Could not read the MCP response.")?
        {
            if chunk.len() > max_bytes.saturating_sub(body.len()) {
                return Err("MCP response exceeds the size limit.".into());
            }
            body.extend_from_slice(&chunk);
        }
        if bounded {
            if let Some(project) = &self.project {
                project.check()?;
            }
            let body =
                std::str::from_utf8(&body).map_err(|_| "Invalid text encoding in MCP response.")?;
            let (result, notifications) = parse_http_response_collect(body, id);
            self.dispatch_notifications(notifications);
            result.map_err(|_| "Invalid or rejected MCP response.".into())
        } else {
            let body = std::str::from_utf8(&body).map_err(|error| error.to_string())?;
            let (result, notifications) = parse_http_response_collect(body, id);
            self.dispatch_notifications(notifications);
            result
        }
    }

    fn dispatch_notifications(&self, notifications: Vec<(String, Value)>) {
        for (method, params) in notifications {
            self.notifications.handle_notification(&method, &params);
        }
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
        let revision = if let Some(route) = &self.oauth {
            let token = route
                .access_token()
                .await
                .map_err(|error| error.to_string())?;
            request =
                oauth::authorize_request(request, &token).map_err(|error| error.to_string())?;
            route.revision()
        } else {
            None
        };
        if let Some(project) = &self.project {
            project.check()?;
        }
        let response = request
            .send()
            .await
            .map_err(|error| format!("MCP HTTP request failed: {}", error.without_url()))?;
        if self.oauth.is_some() && oauth::auth_rejected(&response) {
            *self
                .rejected_revision
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = revision;
            return Err(oauth::auth_error());
        }
        Ok(response)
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
    // Accept a matching id; or an error with no id at all (JSON-RPC 2.0 permits omitting `id`
    // when it could not be determined). An error carrying a *different* id is a late response to
    // some other request and must not be attributed to this one. Messages with `method` are
    // notifications/server requests, never responses, even if they somehow carry an `error`.
    let matches_id = value.get("id").and_then(Value::as_u64) == Some(id);
    let id_less_error =
        value.get("id").is_none() && value.get("method").is_none() && value.get("error").is_some();
    if matches_id || id_less_error {
        return Some(response_result(value, id));
    }
    None
}

fn collect_http_notifications(value: &Value, notifications: &mut Vec<(String, Value)>) {
    let mut collect = |item: &Value| {
        if item.get("id").is_none() {
            if let Some(method) = item.get("method").and_then(Value::as_str) {
                notifications.push((
                    method.to_owned(),
                    item.get("params").cloned().unwrap_or(Value::Null),
                ));
            }
        }
    };
    if let Some(items) = value.as_array() {
        for item in items {
            collect(item);
        }
    } else {
        collect(value);
    }
}

fn parse_http_response_collect(
    body: &str,
    id: u64,
) -> (Result<Value, String>, Vec<(String, Value)>) {
    let mut notifications = Vec::new();
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        collect_http_notifications(&value, &mut notifications);
        if let Some(res) = parse_http_event_value(value, id) {
            return (res, notifications);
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
                        collect_http_notifications(&value, &mut notifications);
                        if let Some(res) = parse_http_event_value(value, id) {
                            return (res, notifications);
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
    (
        Err(format!(
            "MCP HTTP response did not contain a JSON-RPC result ({preview})"
        )),
        notifications,
    )
}

#[cfg(test)]
fn parse_http_response(body: &str, id: u64) -> Result<Value, String> {
    parse_http_response_collect(body, id).0
}

fn response_result(value: Value, id: u64) -> Result<Value, String> {
    // Verify the id *before* honouring `error`: a late error for a different request must surface
    // as an id mismatch (and be skipped by callers), not be misreported as this request failing.
    if let Some(response_id) = value.get("id") {
        if response_id.as_u64() != Some(id) {
            return Err(format!(
                "MCP response id mismatch: expected {id}, got {response_id}"
            ));
        }
    }
    if let Some(error) = value.get("error") {
        let code = error.get("code").and_then(Value::as_i64).unwrap_or(0);
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("unknown MCP error");
        return Err(format!("MCP error {code}: {message}"));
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_error_with_matching_id_is_accepted() {
        let value =
            json!({ "jsonrpc": "2.0", "id": 7, "error": { "code": -32602, "message": "bad" } });
        assert_eq!(
            parse_http_event_value(value, 7),
            Some(Err("MCP error -32602: bad".to_string()))
        );
    }

    #[test]
    fn http_error_without_id_is_accepted() {
        // JSON-RPC 2.0: `id` may be omitted when it could not be determined.
        let value = json!({ "jsonrpc": "2.0", "error": { "code": -32700, "message": "parse" } });
        assert_eq!(
            parse_http_event_value(value, 7),
            Some(Err("MCP error -32700: parse".to_string()))
        );
    }

    #[test]
    fn http_error_for_other_request_is_not_attributed_to_this_one() {
        let value =
            json!({ "jsonrpc": "2.0", "id": 6, "error": { "code": -32602, "message": "late" } });
        assert_eq!(parse_http_event_value(value, 7), None);
    }

    #[test]
    fn http_notification_with_error_is_not_a_response() {
        let value = json!({ "jsonrpc": "2.0", "method": "notifications/progress", "error": { "code": 1, "message": "x" } });
        assert_eq!(parse_http_event_value(value, 7), None);
    }

    #[test]
    fn response_result_reports_id_mismatch_before_error() {
        let value = json!({ "id": 6, "error": { "code": 1, "message": "late" } });
        let err = response_result(value, 7).unwrap_err();
        assert!(err.starts_with("MCP response id mismatch"), "got: {err}");
    }

    #[test]
    fn response_result_accepts_matching_success() {
        let value = json!({ "id": 7, "result": { "tools": [] } });
        assert_eq!(response_result(value, 7).unwrap(), json!({ "tools": [] }));
    }

    #[test]
    fn sse_body_with_mismatched_error_then_matching_result_resolves_to_result() {
        let body = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":6,\"error\":{\"code\":1,\"message\":\"late\"}}\n\n\
                    event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"tools\":[]}}\n\n";
        assert_eq!(
            parse_http_response(body, 7).unwrap(),
            json!({ "tools": [] })
        );
    }

    #[test]
    fn client_capabilities_declare_resources_prompts_and_subscriptions() {
        let capabilities = client_capabilities();
        assert_eq!(capabilities["resources"]["subscribe"], json!(true));
        assert_eq!(capabilities["resources"]["listChanged"], json!(true));
        assert_eq!(capabilities["prompts"]["listChanged"], json!(true));
    }

    fn notification_state(
        sender: Option<tokio::sync::broadcast::Sender<McpNotification>>,
    ) -> (Arc<NotificationState>, Arc<AtomicBool>) {
        let dirty = Arc::new(AtomicBool::new(false));
        (
            Arc::new(NotificationState::new(
                "notes".into(),
                Arc::clone(&dirty),
                sender,
            )),
            dirty,
        )
    }

    #[test]
    fn dropped_subscription_reservation_is_released() {
        let (state, _) = notification_state(None);
        state.reserve_subscription("notes://doc").unwrap();
        {
            let _pending = SubscriptionReservation {
                notifications: &state,
                uri: "notes://doc",
                committed: false,
            };
        }
        assert!(!state.is_subscribed("notes://doc"));
        assert_eq!(state.reserved_subscription_count(), 0);

        state.reserve_subscription("notes://doc").unwrap();
        {
            let mut reservation = SubscriptionReservation {
                notifications: &state,
                uri: "notes://doc",
                committed: false,
            };
            reservation.committed = true;
        }
        assert!(state.is_subscribed("notes://doc"));
    }

    #[test]
    fn notifications_track_subscriptions_and_classify_methods() {
        let (tx, mut rx) = tokio::sync::broadcast::channel(16);
        let (state, dirty) = notification_state(Some(tx));
        state.reserve_subscription("notes://doc").unwrap();
        assert_eq!(state.reserved_subscription_count(), 1);
        assert!(state.is_subscribed("notes://doc"));
        assert_eq!(state.subscribed_resources(), vec!["notes://doc"]);

        state.handle_notification(
            "notifications/resources/updated",
            &json!({ "uri": "notes://doc" }),
        );
        state.handle_notification(
            "notifications/resources/updated",
            &json!({ "uri": "notes://unsubscribed" }),
        );
        state.handle_notification(
            "notifications/resources/updated",
            &json!({ "uri": "ui://notes/preview" }),
        );
        state.handle_notification("notifications/resources/list_changed", &json!({}));
        state.handle_notification("notifications/prompts/list_changed", &json!({}));
        state.handle_notification("notifications/tools/list_changed", &json!({}));
        state.handle_notification("notifications/progress", &json!({}));
        assert!(dirty.load(Ordering::SeqCst));
        assert!(state.resources_list_changed());
        assert!(state.prompts_list_changed());
        let expected = vec![
            McpNotification::ResourceUpdated {
                server: "notes".into(),
                uri: "notes://doc".into(),
            },
            McpNotification::ResourcesListChanged {
                server: "notes".into(),
            },
            McpNotification::PromptsListChanged {
                server: "notes".into(),
            },
            McpNotification::ToolsListChanged {
                server: "notes".into(),
            },
        ];
        assert_eq!(state.take_pending(), expected);
        assert!(state.take_pending().is_empty());
        let received: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        assert_eq!(received, expected);

        state.remove_subscription("notes://doc");
        assert!(!state.is_subscribed("notes://doc"));
        state.handle_notification(
            "notifications/resources/updated",
            &json!({ "uri": "notes://doc" }),
        );
        assert!(state.take_pending().is_empty());
    }

    #[test]
    fn subscriptions_and_pending_notifications_are_capped() {
        let (state, _) = notification_state(None);
        for index in 0..MAX_RESOURCE_SUBSCRIPTIONS {
            state
                .reserve_subscription(&format!("notes://doc-{index}"))
                .unwrap();
        }
        let error = state.reserve_subscription("notes://overflow").unwrap_err();
        assert!(error.contains("limit"));
        assert_eq!(
            state.reserved_subscription_count(),
            MAX_RESOURCE_SUBSCRIPTIONS
        );

        for _ in 0..(MAX_PENDING_NOTIFICATIONS + 10) {
            state.handle_notification("notifications/resources/list_changed", &json!({}));
        }
        let pending = state.take_pending();
        assert_eq!(pending.len(), MAX_PENDING_NOTIFICATIONS);
        assert!(pending
            .iter()
            .all(|item| matches!(item, McpNotification::ResourcesListChanged { .. })));
    }

    #[test]
    fn http_sse_collects_notifications_before_response() {
        let body = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/resources/updated\",\"params\":{\"uri\":\"notes://doc\"}}\n\n\
                    event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"prompts\":[]}}\n\n";
        let (result, notifications) = parse_http_response_collect(body, 7);
        assert_eq!(result.unwrap(), json!({ "prompts": [] }));
        assert_eq!(
            notifications,
            vec![(
                "notifications/resources/updated".to_string(),
                json!({ "uri": "notes://doc" }),
            )]
        );
    }

    #[test]
    fn http_batch_collects_notifications_and_finds_matching_response() {
        let body = json!([
            {"jsonrpc": "2.0", "method": "notifications/resources/list_changed"},
            {"jsonrpc": "2.0", "id": 7, "result": {"tools": []}}
        ])
        .to_string();
        let (result, notifications) = parse_http_response_collect(&body, 7);
        assert_eq!(result.unwrap(), json!({ "tools": [] }));
        assert_eq!(
            notifications,
            vec![(
                "notifications/resources/list_changed".to_string(),
                Value::Null,
            )]
        );
    }

    #[test]
    fn notification_serialization_is_tagged_camel_case() {
        let value = serde_json::to_value(McpNotification::ResourceUpdated {
            server: "notes".into(),
            uri: "notes://doc".into(),
        })
        .unwrap();
        assert_eq!(
            value,
            json!({"kind": "resourceUpdated", "server": "notes", "uri": "notes://doc"})
        );
    }
}
