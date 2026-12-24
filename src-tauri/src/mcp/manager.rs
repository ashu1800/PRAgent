use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use dashmap::{mapref::entry::Entry, DashMap};
use tokio_util::sync::CancellationToken;

use crate::config::paths::PiPaths;
use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::tools::ToolExecutionOutput;

use super::client::{
    advertises_app, safe_tool_name, sanitize_mcp_segment, tool_definition, McpNotification,
    McpServerConnection, McpToolInfo,
};
use super::config::{
    load_mcp_config, save_mcp_config, McpConfig, McpServerConfig, McpServerStatus, McpState,
    McpToolExposure, McpToolStatus,
};
use super::oauth::{
    forget_client_for_server, forget_for_server, lock_for_server, OAuthRoute, AUTH_REQUIRED,
};
use super::project::{ProjectMcpScope, ProjectRequestGuard};
use super::prompts::{self, McpPromptGet, McpPromptPage};
use super::resources::{self, McpResourcePage, McpResourceRead};
use super::{app_protocol::AppProtocol, apps};

const MCP_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const MCP_RESOURCE_TIMEOUT: Duration = Duration::from_secs(20);
/// Passive polling via `ensure_all` waits this long before retrying a failed server.
const MCP_ERROR_RETRY_AFTER: Duration = Duration::from_secs(15);
/// Direct tool execution retries a previously failed server after this brief cooldown so a
/// newly started local MCP server recovers quickly without hammering dead processes every ms.
const MCP_DIRECT_CALL_RETRY_AFTER: Duration = Duration::from_secs(2);

struct McpServerError {
    message: String,
    config: McpServerConfig,
    at: Instant,
    oauth_revision: Option<std::time::SystemTime>,
}

pub struct McpManager {
    config_path: PathBuf,
    project: Option<Arc<ProjectMcpScope>>,
    servers: DashMap<String, Arc<McpServerConnection>>,
    errors: DashMap<String, McpServerError>,
    starting: DashMap<String, Arc<()>>,
    config_write: tokio::sync::Mutex<()>,
    notifications: tokio::sync::broadcast::Sender<McpNotification>,
}

pub struct McpAppPage {
    id: uuid::Uuid,
    server: String,
    tool: String,
    uri: String,
    connection: Weak<McpServerConnection>,
    closed: CancellationToken,
    protocol: tokio::sync::Mutex<AppProtocol>,
}

impl McpAppPage {
    pub fn id(&self) -> uuid::Uuid {
        self.id
    }

    pub fn close(&self) {
        self.closed.cancel();
    }
}

struct Startup<'a> {
    starting: &'a DashMap<String, Arc<()>>,
    id: String,
    ticket: Arc<()>,
}

impl Drop for Startup<'_> {
    fn drop(&mut self) {
        self.starting
            .remove_if(&self.id, |_, current| Arc::ptr_eq(current, &self.ticket));
    }
}

#[derive(Clone)]
pub(crate) struct McpCatalogTool {
    pub server_id: String,
    pub raw_name: String,
    pub definition: Arc<ToolDefinition>,
    pub exposure: McpToolExposure,
    pub project: bool,
    config: Arc<McpServerConfig>,
}

pub(crate) type ResourceServers = BTreeMap<String, Arc<McpServerConnection>>;

impl McpCatalogTool {
    pub fn project_url(&self) -> Option<&str> {
        self.config.url.as_deref().filter(|_| self.project)
    }

    pub fn same_route(&self, other: &Self) -> bool {
        self.server_id == other.server_id
            && self.raw_name == other.raw_name
            && self.project == other.project
            && self.config.same_connection(&other.config)
    }

    pub fn current_exposure(&self, config: &McpConfig) -> Option<McpToolExposure> {
        let server = config.mcp_servers.get(&self.server_id)?;
        (!server.disabled && server.same_connection(&self.config))
            .then(|| server.exposure_for(&self.raw_name))
    }
}

async fn connect_server_with_timeout(
    id: String,
    config: McpServerConfig,
    oauth: Option<OAuthRoute>,
    project: Option<ProjectRequestGuard>,
    notifications: Option<tokio::sync::broadcast::Sender<McpNotification>>,
) -> Result<McpServerConnection, String> {
    match tokio::time::timeout(
        MCP_CONNECT_TIMEOUT,
        McpServerConnection::connect_with_policy(id, config, oauth, project, notifications),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => Err("MCP server connection timed out".to_string()),
    }
}

fn match_server_id_for_tool<'a>(
    tool_name: &str,
    server_ids: impl IntoIterator<Item = &'a str>,
) -> Option<String> {
    if !tool_name.starts_with("mcp__") {
        return None;
    }
    server_ids
        .into_iter()
        .filter(|id| {
            let prefix = format!("mcp__{}__", sanitize_mcp_segment(id));
            tool_name.starts_with(&prefix)
        })
        .max_by_key(|id| id.len())
        .map(str::to_string)
}

fn missing_tool_error(
    server_id: &str,
    requested: &str,
    tools: &[McpToolInfo],
    config: &McpServerConfig,
) -> String {
    let mut names: Vec<String> = tools
        .iter()
        .filter(|tool| {
            tool.model_visible && config.exposure_for(&tool.name) == McpToolExposure::Direct
        })
        .map(|tool| safe_tool_name(server_id, &tool.name))
        .collect();
    names.sort();
    let preview: Vec<&str> = names.iter().take(15).map(String::as_str).collect();
    let suffix = if names.len() > preview.len() {
        format!(", ... (+{} more)", names.len() - preview.len())
    } else {
        String::new()
    };
    format!(
        "MCP server '{server_id}' has no directly available tool named '{requested}'. Available tools: {}{suffix}",
        if preview.is_empty() {
            "<none>".to_string()
        } else {
            preview.join(", ")
        }
    )
}

impl McpManager {
    pub fn new(config_path: PathBuf) -> Self {
        let (notifications, _) = tokio::sync::broadcast::channel(256);
        Self {
            config_path,
            project: None,
            servers: DashMap::new(),
            errors: DashMap::new(),
            starting: DashMap::new(),
            config_write: tokio::sync::Mutex::new(()),
            notifications,
        }
    }

    pub(crate) fn for_project(&self, paths: &PiPaths, cwd: &Path) -> Option<Self> {
        let scope = ProjectMcpScope::open(paths, cwd)?;
        let mut manager = Self::new(self.config_path.clone());
        manager.project = Some(Arc::new(scope));
        Some(manager)
    }

    pub(crate) fn load_configuration(&self) -> AppResult<McpConfig> {
        match &self.project {
            Some(scope) => scope.load(&self.config_path),
            None => load_mcp_config(&self.config_path),
        }
    }

    pub fn config_path(&self) -> &Path {
        &self.config_path
    }

    fn same_oauth_client(
        &self,
        id: &str,
        previous: &McpServerConfig,
        next: &McpServerConfig,
    ) -> bool {
        let previous = OAuthRoute::new(&self.config_path, id, previous).ok();
        let next = OAuthRoute::new(&self.config_path, id, next).ok();
        previous
            .zip(next)
            .is_some_and(|(previous, next)| previous.same_client_binding(&next))
    }

    fn record_error(&self, id: String, message: String, config: McpServerConfig) {
        let oauth_revision = self.oauth_revision(&id, &config);
        self.errors.insert(
            id,
            McpServerError {
                message,
                config,
                at: Instant::now(),
                oauth_revision,
            },
        );
    }

    fn oauth_revision(&self, id: &str, config: &McpServerConfig) -> Option<std::time::SystemTime> {
        config.oauth.as_ref()?;
        OAuthRoute::new(&self.config_path, id, config)
            .ok()?
            .revision()
    }

    fn start(&self, id: &str) -> Option<Startup<'_>> {
        let Entry::Vacant(slot) = self.starting.entry(id.to_string()) else {
            return None;
        };
        let ticket = Arc::new(());
        slot.insert(Arc::clone(&ticket));
        Some(Startup {
            starting: &self.starting,
            id: id.to_string(),
            ticket,
        })
    }

    async fn connect(
        &self,
        startup: Startup<'_>,
        config: McpServerConfig,
    ) -> Result<Arc<McpServerConnection>, String> {
        let oauth = config
            .oauth
            .as_ref()
            .map(|_| OAuthRoute::new(&self.config_path, &startup.id, &config))
            .transpose()
            .map_err(|error| error.to_string())?;
        let project = self.project.as_ref().map(|scope| ProjectRequestGuard {
            scope: Arc::clone(scope),
            global_path: self.config_path.clone(),
            id: startup.id.clone(),
            config: config.clone(),
        });
        let result = connect_server_with_timeout(
            startup.id.clone(),
            config.clone(),
            oauth,
            project,
            Some(self.notifications.clone()),
        )
        .await;
        let current = self
            .load_configuration()
            .map_err(|error| error.to_string())?;
        if !current
            .mcp_servers
            .get(&startup.id)
            .is_some_and(|server| !server.disabled && server.same_connection(&config))
        {
            return Err("MCP server configuration changed while connecting".into());
        }
        let ticket = self
            .starting
            .get(&startup.id)
            .filter(|entry| Arc::ptr_eq(entry.value(), &startup.ticket))
            .ok_or_else(|| "MCP server was restarted while connecting".to_string())?;
        let result = match result {
            Ok(connection) => {
                let connection = Arc::new(connection);
                self.errors.remove(&startup.id);
                self.servers
                    .insert(startup.id.clone(), Arc::clone(&connection));
                Ok(connection)
            }
            Err(error) => {
                self.record_error(startup.id.clone(), error.clone(), config);
                Err(error)
            }
        };
        drop(ticket);
        result
    }

    fn evict_stale_entries(&self, config: &McpConfig) {
        let stale_servers: Vec<String> =
            self.servers
                .iter()
                .filter_map(|entry| {
                    let id = entry.key();
                    let keep = config.mcp_servers.get(id).is_some_and(|cfg| {
                        !cfg.disabled && entry.value().config.same_connection(cfg)
                    });
                    (!keep).then(|| id.clone())
                })
                .collect();
        for id in stale_servers {
            self.servers.remove(&id);
        }

        let stale_errors: Vec<String> =
            self.errors
                .iter()
                .filter_map(|entry| {
                    let id = entry.key();
                    let keep = config.mcp_servers.get(id).is_some_and(|cfg| {
                        !cfg.disabled && entry.value().config.same_connection(cfg)
                    });
                    (!keep).then(|| id.clone())
                })
                .collect();
        for id in stale_errors {
            self.errors.remove(&id);
        }
    }

    pub async fn snapshot(&self) -> AppResult<McpState> {
        let config = load_mcp_config(&self.config_path)?;
        self.evict_stale_entries(&config);
        let mut servers = Vec::new();
        for (id, server_config) in &config.mcp_servers {
            let transport = server_config
                .transport_kind()
                .map(|kind| kind.as_str().to_string())
                .unwrap_or_else(|| "unknown".to_string());
            let (command, url) = server_config.summary();
            let oauth_revision = self.oauth_revision(id, server_config);
            let recent_error = self
                .errors
                .get(id)
                .filter(|entry| entry.oauth_revision == oauth_revision)
                .map(|entry| entry.message.clone());
            let connection = self.servers.get(id).map(|entry| entry.clone());
            let supports_resources = connection.as_ref().is_some_and(|connection| {
                connection.supports_resources() && !connection.oauth_needs_attention()
            });
            let supports_prompts = connection.as_ref().is_some_and(|connection| {
                connection.supports_prompts() && !connection.oauth_needs_attention()
            });
            let oauth_route = server_config
                .oauth
                .as_ref()
                .and_then(|_| OAuthRoute::new(&self.config_path, id, server_config).ok());
            let confidential = server_config
                .oauth
                .as_ref()
                .is_some_and(|oauth| oauth.token_endpoint_auth_method.uses_secret());
            let oauth_client_secret_configured = confidential.then(|| {
                oauth_route
                    .as_ref()
                    .is_some_and(OAuthRoute::has_client_secret)
            });
            let oauth_client_revision = oauth_route
                .as_ref()
                .filter(|_| confidential)
                .map(OAuthRoute::client_revision);
            let mut oauth_status = server_config.oauth.as_ref().map(|_| {
                if !recent_error
                    .as_deref()
                    .is_some_and(|error| error.contains(AUTH_REQUIRED))
                    && oauth_route.as_ref().is_some_and(OAuthRoute::is_signed_in)
                {
                    "signedIn"
                } else {
                    "required"
                }
            });
            let (status, error, tools) = if server_config.disabled {
                ("disabled".to_string(), None, Vec::new())
            } else if oauth_status == Some("required") {
                ("authRequired".to_string(), None, Vec::new())
            } else if let Some(connection) = connection {
                let tools = connection
                    .tools()
                    .await
                    .into_iter()
                    .filter(|tool| tool.model_visible)
                    .map(|tool| McpToolStatus {
                        exposure: server_config.exposure_for(&tool.name),
                        name: tool.name,
                        description: tool.description,
                        read_only: tool.read_only,
                        app_resource_uri: if server_config.allow_app_previews && supports_resources
                        {
                            tool.app_resource_uri
                        } else {
                            None
                        },
                    })
                    .collect();
                if connection.oauth_needs_attention() {
                    oauth_status = Some("required");
                    ("authRequired".to_string(), None, Vec::new())
                } else {
                    ("running".to_string(), None, tools)
                }
            } else if let Some(error) = recent_error {
                ("error".to_string(), Some(error), Vec::new())
            } else {
                ("stopped".to_string(), None, Vec::new())
            };
            servers.push(McpServerStatus {
                id: id.clone(),
                transport,
                supports_resources: supports_resources && status == "running",
                supports_prompts: supports_prompts && status == "running",
                status,
                error,
                command,
                url,
                disabled: server_config.disabled,
                tools,
                oauth_status,
                oauth_client_secret_configured,
                oauth_client_revision,
            });
        }
        servers.sort_by(|left, right| left.id.cmp(&right.id));
        Ok(McpState {
            config_path: self.config_path.to_string_lossy().to_string(),
            config,
            servers,
        })
    }

    pub async fn ensure_all(&self) {
        let Ok(config) = self.load_configuration() else {
            if self.project.is_some() {
                self.servers.clear();
                self.errors.clear();
            }
            return;
        };
        self.evict_stale_entries(&config);
        let mut pending = Vec::new();
        for (id, server_config) in &config.mcp_servers {
            if server_config.disabled {
                continue;
            }
            if let Some(connection) = self.servers.get(id).map(|entry| entry.clone()) {
                if !connection.oauth_was_rejected() {
                    continue;
                }
                if self
                    .servers
                    .remove_if(id, |_, current| Arc::ptr_eq(current, &connection))
                    .is_some()
                {
                    self.record_error(
                        id.clone(),
                        super::oauth::auth_error(),
                        server_config.clone(),
                    );
                }
                continue;
            }
            let failed_recently = self.errors.get(id).is_some_and(|error| {
                self.oauth_revision(id, server_config) == error.oauth_revision
                    && (error.at.elapsed() < MCP_ERROR_RETRY_AFTER
                        || (server_config.oauth.is_some() && error.message.contains(AUTH_REQUIRED)))
            });
            if failed_recently {
                continue;
            }
            if let Some(startup) = self.start(id) {
                pending.push(self.connect(startup, server_config.clone()));
            }
        }
        futures::future::join_all(pending).await;
    }

    pub(crate) async fn resource_servers(&self) -> ResourceServers {
        let Ok(config) = self.load_configuration() else {
            return BTreeMap::new();
        };
        let pending = config
            .mcp_servers
            .into_iter()
            .filter(|(id, server)| {
                resources::valid_server_id(id) && !server.disabled && server.allow_resources
            })
            .map(|(id, server)| async move {
                self.resource_connection(&id, &server)
                    .await
                    .ok()
                    .map(|connection| (id, connection))
            });
        futures::future::join_all(pending)
            .await
            .into_iter()
            .flatten()
            .collect()
    }

    fn effective_resource_config(&self, id: &str) -> Result<McpServerConfig, String> {
        if !resources::valid_server_id(id) {
            return Err("Invalid MCP server ID.".into());
        }
        let config = self
            .load_configuration()
            .map_err(|_| "Could not load the active MCP configuration.")?;
        config
            .mcp_servers
            .get(id)
            .filter(|server| !server.disabled && server.allow_resources)
            .cloned()
            .ok_or_else(|| "Read-only resources are not enabled for this MCP server.".into())
    }

    async fn resource_connection(
        &self,
        id: &str,
        server: &McpServerConfig,
    ) -> Result<Arc<McpServerConnection>, String> {
        let current = self.effective_resource_config(id)?;
        if !current.same_connection(server) {
            return Err("The MCP server configuration changed.".into());
        }
        self.servers.remove_if(id, |_, connection| {
            !connection.config.same_connection(&current)
        });
        if self.errors.get(id).is_some_and(|error| {
            error.config.same_connection(&current)
                && error.oauth_revision == self.oauth_revision(id, &current)
                && (error.at.elapsed() < MCP_ERROR_RETRY_AFTER
                    || error.message.contains(AUTH_REQUIRED))
        }) {
            return Err(
                "MCP resource server is not connected; check MCP settings and retry.".into(),
            );
        }
        let connection = self
            .connect_single(id, current)
            .await
            .map_err(|_| "Could not connect to the MCP resource server; check MCP settings.")?;
        if !connection.supports_resources() || connection.oauth_needs_attention() {
            return Err(
                "The MCP server does not currently offer authenticated resource access.".into(),
            );
        }
        self.check_resource_route(id, &connection)?;
        Ok(connection)
    }

    pub(crate) fn check_resource_route(
        &self,
        id: &str,
        connection: &Arc<McpServerConnection>,
    ) -> Result<(), String> {
        let current = self.effective_resource_config(id)?;
        if !connection.config.same_connection(&current)
            || !self
                .servers
                .get(id)
                .is_some_and(|entry| Arc::ptr_eq(entry.value(), connection))
            || connection.oauth_needs_attention()
        {
            return Err(
                "The MCP resource server changed or disconnected. Refresh and try again.".into(),
            );
        }
        Ok(())
    }

    pub async fn set_resources_enabled(&self, id: &str, enabled: bool) -> AppResult<()> {
        let _write = self.config_write.lock().await;
        let mut config = load_mcp_config(&self.config_path)?;
        let server = config
            .mcp_servers
            .get_mut(id)
            .ok_or_else(|| AppError::NotFound(format!("MCP server '{id}'")))?;
        server.allow_resources = enabled;
        save_mcp_config(&self.config_path, &config)
    }

    pub async fn list_resources(
        &self,
        id: &str,
        templates: bool,
        cursor: Option<&str>,
    ) -> Result<McpResourcePage, String> {
        if let Some(cursor) = cursor {
            resources::cursor_param(cursor)?;
        }
        let server = self.effective_resource_config(id)?;
        let connection = self.resource_connection(id, &server).await?;
        self.list_advertised_resources(id, &connection, templates, cursor)
            .await
    }

    pub async fn read_resource(&self, id: &str, uri: &str) -> Result<McpResourceRead, String> {
        resources::read_uri(uri)?;
        let server = self.effective_resource_config(id)?;
        let connection = self.resource_connection(id, &server).await?;
        self.read_advertised_resource(id, &connection, uri).await
    }

    pub fn subscribe_notifications(&self) -> tokio::sync::broadcast::Receiver<McpNotification> {
        self.notifications.subscribe()
    }

    pub fn drain_notifications(&self, server: Option<&str>) -> Vec<McpNotification> {
        if let Some(server) = server {
            return self
                .servers
                .get(server)
                .map(|entry| entry.value().take_notifications())
                .unwrap_or_default();
        }
        let mut notifications = Vec::new();
        for entry in self.servers.iter() {
            notifications.extend(entry.value().take_notifications());
        }
        notifications
    }

    pub async fn subscribe_resource(&self, id: &str, uri: &str) -> Result<(), String> {
        resources::read_uri(uri)?;
        let server = self.effective_resource_config(id)?;
        let connection = self.resource_connection(id, &server).await?;
        if !connection.supports_resource_subscriptions() {
            return Err("The MCP server does not support resource subscriptions.".into());
        }
        self.check_resource_route(id, &connection)?;
        tokio::time::timeout(MCP_RESOURCE_TIMEOUT, connection.subscribe_resource(uri))
            .await
            .map_err(|_| "MCP resource subscription timed out.")??;
        self.check_resource_route(id, &connection)?;
        Ok(())
    }

    pub async fn unsubscribe_resource(&self, id: &str, uri: &str) -> Result<(), String> {
        resources::read_uri(uri)?;
        let server = self.effective_resource_config(id)?;
        let connection = self.resource_connection(id, &server).await?;
        if !connection.supports_resource_subscriptions() {
            return Err("The MCP server does not support resource subscriptions.".into());
        }
        self.check_resource_route(id, &connection)?;
        tokio::time::timeout(MCP_RESOURCE_TIMEOUT, connection.unsubscribe_resource(uri))
            .await
            .map_err(|_| "MCP resource unsubscription timed out.")??;
        self.check_resource_route(id, &connection)?;
        Ok(())
    }

    pub async fn subscribed_resources(&self, id: &str) -> Result<Vec<String>, String> {
        let server = self.effective_resource_config(id)?;
        // Reading the local subscription list must not start or connect a stopped server:
        // subscriptions only exist on live connections, so a non-live server has none.
        let Some(connection) = self.servers.get(id).map(|entry| Arc::clone(entry.value())) else {
            return Ok(Vec::new());
        };
        if !connection.config.same_connection(&server) {
            return Ok(Vec::new());
        }
        Ok(connection.subscribed_resources())
    }

    fn check_app_preview_route(
        &self,
        id: &str,
        connection: &Arc<McpServerConnection>,
    ) -> Result<(), String> {
        let config = load_mcp_config(&self.config_path)
            .map_err(|_| "Could not load the active MCP configuration.")?;
        if !Self::app_preview_route_allowed(&config, id, connection)
            || !self
                .servers
                .get(id)
                .is_some_and(|entry| Arc::ptr_eq(entry.value(), connection))
            || !connection.supports_resources()
            || connection.oauth_needs_attention()
        {
            return Err("MCP App previews are disabled or the global connection changed.".into());
        }
        Ok(())
    }

    fn app_preview_route_allowed(
        config: &McpConfig,
        id: &str,
        connection: &McpServerConnection,
    ) -> bool {
        config.mcp_servers.get(id).is_some_and(|server| {
            !server.disabled
                && server.allow_app_previews
                && server.same_connection(&connection.config)
        })
    }

    fn revoke_unavailable_app_pages(&self, config: &McpConfig) {
        for connection in &self.servers {
            if !Self::app_preview_route_allowed(config, connection.key(), connection.value()) {
                connection.revoke_app_pages();
            }
        }
    }

    pub async fn read_app_preview(
        &self,
        id: &str,
        tool: &str,
        uri: &str,
    ) -> Result<String, String> {
        let connection = self.app_preview_connection(id, uri)?;
        self.load_app_page(id, tool, uri, &connection).await
    }

    pub async fn prepare_app_page(
        &self,
        id: &str,
        tool: &str,
        uri: &str,
    ) -> Result<(McpAppPage, String), String> {
        let connection = self.app_preview_connection(id, uri)?;
        let closed = connection.app_page_token();
        let html = tokio::select! {
            biased;
            _ = closed.cancelled() => return Err("MCP App page authorization was revoked.".into()),
            result = self.load_app_page(id, tool, uri, &connection) => result?,
        };
        if closed.is_cancelled() {
            return Err("MCP App page authorization was revoked.".into());
        }
        Ok((
            McpAppPage {
                id: uuid::Uuid::new_v4(),
                server: id.into(),
                tool: tool.into(),
                uri: uri.into(),
                connection: Arc::downgrade(&connection),
                closed,
                protocol: tokio::sync::Mutex::new(AppProtocol::default()),
            },
            html,
        ))
    }

    fn app_preview_connection(
        &self,
        id: &str,
        uri: &str,
    ) -> Result<Arc<McpServerConnection>, String> {
        if self.project.is_some() || !resources::valid_server_id(id) || !apps::valid_uri(uri) {
            return Err("Invalid global MCP App preview request.".into());
        }
        self.servers
            .get(id)
            .map(|entry| entry.clone())
            .ok_or_else(|| "Connect to the global MCP server before previewing an App.".into())
    }

    async fn load_app_page(
        &self,
        id: &str,
        tool: &str,
        uri: &str,
        connection: &Arc<McpServerConnection>,
    ) -> Result<String, String> {
        self.check_app_preview_route(id, connection)?;
        tokio::time::timeout(MCP_RESOURCE_TIMEOUT, async {
            let inventory = connection
                .refresh_tools()
                .await
                .map_err(|_| "Could not verify the MCP App tool inventory.")?;
            let unavailable = || "The tool no longer advertises this MCP App resource.".to_string();
            if !advertises_app(&inventory, tool, uri) || !connection.has_cached_app(tool, uri).await
            {
                return Err(unavailable());
            }
            self.check_app_preview_route(id, connection)?;
            let html = connection.read_app_preview(uri).await?;
            if !connection.has_cached_app(tool, uri).await {
                return Err(unavailable());
            }
            self.check_app_preview_route(id, connection)?;
            Ok(html)
        })
        .await
        .map_err(|_| "MCP App preview timed out.")?
    }

    pub async fn check_app_page(
        &self,
        binding: &McpAppPage,
        page: uuid::Uuid,
    ) -> Result<(), String> {
        let unavailable = || "MCP App page is closed or its route changed".to_string();
        if binding.id != page || binding.closed.is_cancelled() || self.project.is_some() {
            return Err(unavailable());
        }
        let result = async {
            let connection = binding.connection.upgrade().ok_or_else(unavailable)?;
            self.check_app_preview_route(&binding.server, &connection)?;
            if !connection.has_cached_app(&binding.tool, &binding.uri).await {
                return Err(unavailable());
            }
            self.check_app_preview_route(&binding.server, &connection)
        };
        let verdict = tokio::select! {
            biased;
            _ = binding.closed.cancelled() => Err(unavailable()),
            result = tokio::time::timeout(MCP_RESOURCE_TIMEOUT, result) => {
                result.unwrap_or_else(|_| Err(unavailable()))
            }
        };
        if verdict.is_err() || binding.closed.is_cancelled() {
            binding.close();
            return Err(unavailable());
        }
        Ok(())
    }

    pub async fn handle_app_page_message(
        &self,
        binding: &McpAppPage,
        source_page: uuid::Uuid,
        message: &[u8],
    ) -> Result<Option<serde_json::Value>, String> {
        if binding.id != source_page || binding.closed.is_cancelled() {
            return Err("MCP App page is closed or its route changed".into());
        }
        let mut protocol = binding.protocol.lock().await;
        self.check_app_page(binding, source_page).await?;
        let response = protocol.handle(message).map_err(str::to_owned)?;
        if binding.closed.is_cancelled() {
            return Err("MCP App page is closed or its route changed".into());
        }
        Ok(response)
    }

    pub(crate) async fn list_advertised_resources(
        &self,
        id: &str,
        connection: &Arc<McpServerConnection>,
        templates: bool,
        cursor: Option<&str>,
    ) -> Result<McpResourcePage, String> {
        self.check_resource_route(id, connection)?;
        let result = tokio::time::timeout(
            MCP_RESOURCE_TIMEOUT,
            connection.list_resources(templates, cursor),
        )
        .await
        .map_err(|_| "MCP resource listing timed out.")??;
        self.check_resource_route(id, connection)?;
        Ok(result)
    }

    pub(crate) async fn read_advertised_resource(
        &self,
        id: &str,
        connection: &Arc<McpServerConnection>,
        uri: &str,
    ) -> Result<McpResourceRead, String> {
        self.check_resource_route(id, connection)?;
        let result = tokio::time::timeout(MCP_RESOURCE_TIMEOUT, connection.read_resource(uri))
            .await
            .map_err(|_| "MCP resource read timed out.")??;
        self.check_resource_route(id, connection)?;
        Ok(result)
    }

    fn effective_prompt_config(&self, id: &str) -> Result<McpServerConfig, String> {
        if !resources::valid_server_id(id) {
            return Err("Invalid MCP server ID.".into());
        }
        let config = self
            .load_configuration()
            .map_err(|_| "Could not load the active MCP configuration.")?;
        let server = config
            .mcp_servers
            .get(id)
            .ok_or_else(|| "MCP server is not configured.".to_string())?;
        if server.disabled {
            return Err("MCP server is disabled.".into());
        }
        Ok(server.clone())
    }

    async fn prompt_connection(
        &self,
        id: &str,
        server: &McpServerConfig,
    ) -> Result<Arc<McpServerConnection>, String> {
        let current = self.effective_prompt_config(id)?;
        if !current.same_connection(server) {
            return Err("The MCP server configuration changed.".into());
        }
        self.servers.remove_if(id, |_, connection| {
            !connection.config.same_connection(&current)
        });
        if self.errors.get(id).is_some_and(|error| {
            error.config.same_connection(&current)
                && error.oauth_revision == self.oauth_revision(id, &current)
                && (error.at.elapsed() < MCP_ERROR_RETRY_AFTER
                    || error.message.contains(AUTH_REQUIRED))
        }) {
            return Err("MCP server is not connected; check MCP settings and retry.".into());
        }
        let connection = self
            .connect_single(id, current)
            .await
            .map_err(|_| "Could not connect to the MCP prompt server; check MCP settings.")?;
        if !connection.supports_prompts() || connection.oauth_needs_attention() {
            return Err(
                "The MCP server does not currently offer authenticated prompt access.".into(),
            );
        }
        self.check_prompt_route(id, &connection)?;
        Ok(connection)
    }

    pub(crate) fn check_prompt_route(
        &self,
        id: &str,
        connection: &Arc<McpServerConnection>,
    ) -> Result<(), String> {
        let current = self.effective_prompt_config(id)?;
        if !connection.config.same_connection(&current)
            || !self
                .servers
                .get(id)
                .is_some_and(|entry| Arc::ptr_eq(entry.value(), connection))
            || connection.oauth_needs_attention()
            || !connection.supports_prompts()
        {
            return Err(
                "The MCP prompt server changed or disconnected. Refresh and try again.".into(),
            );
        }
        Ok(())
    }

    pub async fn list_prompts(
        &self,
        id: &str,
        cursor: Option<&str>,
    ) -> Result<McpPromptPage, String> {
        if let Some(cursor) = cursor {
            prompts::cursor_param(cursor)?;
        }
        let server = self.effective_prompt_config(id)?;
        let connection = self.prompt_connection(id, &server).await?;
        self.check_prompt_route(id, &connection)?;
        let page = tokio::time::timeout(MCP_RESOURCE_TIMEOUT, connection.list_prompts(cursor))
            .await
            .map_err(|_| "MCP prompt listing timed out.")??;
        self.check_prompt_route(id, &connection)?;
        Ok(page)
    }

    pub async fn get_prompt(
        &self,
        id: &str,
        name: &str,
        arguments: BTreeMap<String, String>,
    ) -> Result<McpPromptGet, String> {
        prompts::prompt_name(name)?;
        prompts::arguments_value(&arguments)?;
        let server = self.effective_prompt_config(id)?;
        let connection = self.prompt_connection(id, &server).await?;
        self.check_prompt_route(id, &connection)?;
        let prompt =
            tokio::time::timeout(MCP_RESOURCE_TIMEOUT, connection.get_prompt(name, arguments))
                .await
                .map_err(|_| "MCP prompt request timed out.")??;
        self.check_prompt_route(id, &connection)?;
        Ok(prompt)
    }

    async fn connect_single(
        &self,
        id: &str,
        server_config: McpServerConfig,
    ) -> Result<Arc<McpServerConnection>, String> {
        if let Some(connection) = self.servers.get(id).map(|entry| entry.clone()) {
            return Ok(connection);
        }
        let startup = self
            .start(id)
            .ok_or_else(|| format!("MCP server '{id}' is still connecting; retry shortly"))?;
        self.connect(startup, server_config).await
    }

    pub async fn tool_definitions(&self) -> Vec<ToolDefinition> {
        self.catalog()
            .await
            .into_values()
            .filter(|tool| tool.exposure == McpToolExposure::Direct)
            .map(|tool| Arc::unwrap_or_clone(tool.definition))
            .collect()
    }

    pub(crate) async fn catalog(&self) -> BTreeMap<String, McpCatalogTool> {
        self.ensure_all().await;
        let servers: Vec<_> = self
            .servers
            .iter()
            .map(|entry| (entry.key().clone(), entry.value().clone()))
            .collect();
        let inventories = futures::future::join_all(servers.into_iter().map(
            |(server_id, connection)| async move {
                let tools = if connection.oauth_needs_attention() {
                    Vec::new()
                } else {
                    connection.tools().await
                };
                (server_id, connection, tools)
            },
        ))
        .await;
        let Ok(config) = self.load_configuration() else {
            return BTreeMap::new();
        };
        let mut catalog = BTreeMap::new();
        let mut seen = HashSet::new();
        for (server_id, connection, tools) in inventories {
            let Some(server) = config
                .mcp_servers
                .get(&server_id)
                .filter(|server| !server.disabled && server.same_connection(&connection.config))
            else {
                continue;
            };
            if connection.oauth_needs_attention() {
                continue;
            }
            let config = Arc::new(server.clone());
            for tool in tools {
                let name = safe_tool_name(&server_id, &tool.name);
                if !seen.insert(name.clone()) {
                    catalog.remove(&name);
                    continue;
                }
                let exposure = server.exposure_for(&tool.name);
                if tool.model_visible && exposure != McpToolExposure::Hidden {
                    catalog.insert(
                        name,
                        McpCatalogTool {
                            server_id: server_id.clone(),
                            raw_name: tool.name.clone(),
                            definition: Arc::new(tool_definition(&server_id, &tool)),
                            exposure,
                            project: self.project.is_some(),
                            config: Arc::clone(&config),
                        },
                    );
                }
            }
        }
        catalog
    }

    async fn invoke_on_connection(
        &self,
        connection: &Arc<McpServerConnection>,
        tool: &McpCatalogTool,
        app_tool: bool,
        arguments: serde_json::Value,
        cancel: CancellationToken,
    ) -> Result<ToolExecutionOutput, String> {
        let result = tokio::select! {
            _ = cancel.cancelled() => Err("MCP tool call cancelled".to_string()),
            result = connection.call_tool_with_visibility(&tool.raw_name, arguments, app_tool) => result,
        };
        if let Err(error) = &result {
            // JSON-RPC application errors (bad arguments, unknown tool) do not
            // mean the transport is dead; keep the connection for the next call.
            if !error.starts_with("MCP error ")
                && error != "MCP tool call cancelled"
                && self
                    .servers
                    .remove_if(&tool.server_id, |_, current| {
                        Arc::ptr_eq(connection, current)
                    })
                    .is_some()
            {
                self.record_error(
                    tool.server_id.clone(),
                    error.clone(),
                    connection.config.clone(),
                );
            }
        }
        result
    }

    pub(crate) async fn execute_advertised_tool(
        &self,
        tool: &McpCatalogTool,
        arguments: serde_json::Value,
        cancel: CancellationToken,
    ) -> Result<ToolExecutionOutput, String> {
        let unavailable =
            || "MCP tool is no longer available under the current configuration".to_string();
        let connection = self
            .servers
            .get(&tool.server_id)
            .map(|entry| entry.clone())
            .filter(|connection| connection.config.same_connection(&tool.config))
            .ok_or_else(unavailable)?;
        let inventory = connection.cached_tools().await;
        let mut matching = inventory
            .iter()
            .filter(|candidate| candidate.name == tool.raw_name);
        let candidate = matching
            .next()
            .filter(|candidate| {
                candidate.model_visible && candidate.input_schema == tool.definition.parameters
            })
            .filter(|_| matching.next().is_none())
            .ok_or_else(unavailable)?;
        let config = self
            .load_configuration()
            .map_err(|error| error.to_string())?;
        if tool.project != self.project.is_some()
            || tool.current_exposure(&config) != Some(tool.exposure)
        {
            return Err(unavailable());
        }
        self.invoke_on_connection(
            &connection,
            tool,
            candidate.has_app_resource,
            arguments,
            cancel,
        )
        .await
    }

    pub async fn execute_tool(
        &self,
        name: &str,
        arguments: serde_json::Value,
        cancel: CancellationToken,
    ) -> Option<Result<ToolExecutionOutput, String>> {
        let catalog = self.catalog().await;
        if let Some(tool) = catalog.get(name) {
            if tool.exposure == McpToolExposure::Direct {
                return Some(self.execute_advertised_tool(tool, arguments, cancel).await);
            }
            return Some(Err(
                "Deferred MCP tools must be discovered first".to_string()
            ));
        }
        let config = load_mcp_config(&self.config_path).ok()?;
        let server_ids: Vec<&str> = config.mcp_servers.keys().map(String::as_str).collect();
        let target_id = match_server_id_for_tool(name, server_ids)?;
        let server_config = config.mcp_servers.get(&target_id)?;
        if server_config.disabled {
            return Some(Err(format!(
                "MCP server '{target_id}' is disabled in MCP configuration."
            )));
        }

        if let Some(connection) = self.servers.get(&target_id).map(|entry| entry.clone()) {
            let tools = connection.cached_tools().await;
            return Some(Err(missing_tool_error(
                &target_id,
                name,
                &tools,
                server_config,
            )));
        }

        if let Some(err) = self.errors.get(&target_id) {
            if err.oauth_revision == self.oauth_revision(&target_id, server_config)
                && (err.at.elapsed() < MCP_DIRECT_CALL_RETRY_AFTER
                    || (server_config.oauth.is_some() && err.message.contains(AUTH_REQUIRED)))
            {
                return Some(Err(format!(
                    "MCP server '{target_id}' is not connected: {}",
                    err.message
                )));
            }
        }

        match self.connect_single(&target_id, server_config.clone()).await {
            Ok(connection) => {
                let catalog = self.catalog().await;
                if let Some(tool) = catalog
                    .get(name)
                    .filter(|tool| tool.exposure == McpToolExposure::Direct)
                {
                    Some(self.execute_advertised_tool(tool, arguments, cancel).await)
                } else {
                    let tools = connection.cached_tools().await;
                    let config = load_mcp_config(&self.config_path).ok()?;
                    let server = config.mcp_servers.get(&target_id).filter(|server| {
                        !server.disabled && server.same_connection(&connection.config)
                    })?;
                    Some(Err(missing_tool_error(&target_id, name, &tools, server)))
                }
            }
            Err(error) => Some(Err(format!(
                "MCP server '{target_id}' failed to connect: {error}"
            ))),
        }
    }

    pub async fn restart_all(&self) -> AppResult<()> {
        self.servers.clear();
        self.errors.clear();
        self.starting.clear();
        self.ensure_all().await;
        Ok(())
    }

    pub async fn restart_server(&self, id: &str) -> AppResult<()> {
        let config = load_mcp_config(&self.config_path)?;
        let server = config
            .mcp_servers
            .get(id)
            .ok_or_else(|| AppError::NotFound(format!("MCP server '{id}'")))?;
        if server.disabled {
            return Err(AppError::InvalidArg(format!(
                "MCP server '{id}' is disabled"
            )));
        }
        self.servers.remove(id);
        self.errors.remove(id);
        self.starting.remove(id);
        self.ensure_all().await;
        Ok(())
    }

    fn oauth_route(&self, id: &str) -> AppResult<(McpServerConfig, OAuthRoute)> {
        let mut config = load_mcp_config(&self.config_path)?;
        let server = config
            .mcp_servers
            .remove(id)
            .ok_or_else(|| AppError::NotFound(format!("MCP server '{id}'")))?;
        if server.oauth.is_none() {
            return Err(AppError::InvalidArg(
                "Enable OAuth on this MCP server first".into(),
            ));
        }
        let route = OAuthRoute::new(&self.config_path, id, &server)?;
        Ok((server, route))
    }

    pub async fn oauth_login<F>(&self, id: &str, open_browser: F) -> AppResult<()>
    where
        F: FnOnce(&reqwest::Url) -> AppResult<()>,
    {
        let (server, route) = self.oauth_route(id)?;
        server.validate().map_err(AppError::InvalidArg)?;
        route.login(open_browser).await?;
        self.restart_server(id).await
    }

    pub async fn oauth_logout(&self, id: &str) -> AppResult<()> {
        let _write = self.config_write.lock().await;
        let config = load_mcp_config(&self.config_path)?;
        if !config
            .mcp_servers
            .get(id)
            .is_some_and(|server| server.oauth.is_some())
        {
            return Err(AppError::NotFound(format!("MCP OAuth server '{id}'")));
        }
        let _credential = lock_for_server(&self.config_path, id)?;
        forget_for_server(&self.config_path, id)?;
        self.starting.remove(id);
        self.servers.remove(id);
        self.errors.remove(id);
        Ok(())
    }

    pub async fn set_oauth_client_secret(
        &self,
        id: &str,
        expected_revision: &str,
        value: Option<String>,
    ) -> AppResult<()> {
        let _write = self.config_write.lock().await;
        let _credential = lock_for_server(&self.config_path, id)?;
        let (_, route) = self.oauth_route(id)?;
        if route.client_revision() != expected_revision {
            return Err(AppError::Config("MCP OAuth client configuration changed. Refresh the server before changing its secret.".into()));
        }
        route.replace_client_secret(value)?;
        self.starting.remove(id);
        self.servers.remove(id);
        self.errors.remove(id);
        Ok(())
    }

    pub async fn upsert_server(&self, id: &str, server: McpServerConfig) -> AppResult<()> {
        let id = id.trim();
        if id.is_empty() {
            return Err(AppError::InvalidArg(
                "MCP server id must not be empty".to_string(),
            ));
        }
        server
            .validate()
            .map_err(|error| AppError::InvalidArg(format!("MCP server '{id}': {error}")))?;
        {
            let _write = self.config_write.lock().await;
            let mut config = load_mcp_config(&self.config_path)?;
            let changes_route = config.mcp_servers.get(id).is_some_and(|previous| {
                previous.oauth.is_some() && !previous.same_connection(&server)
            });
            let changes_client = changes_route
                && config
                    .mcp_servers
                    .get(id)
                    .is_some_and(|previous| !self.same_oauth_client(id, previous, &server));
            let _credential = changes_route
                .then(|| lock_for_server(&self.config_path, id))
                .transpose()?;
            config.mcp_servers.insert(id.to_string(), server);
            save_mcp_config(&self.config_path, &config)?;
            self.revoke_unavailable_app_pages(&config);
            if changes_route {
                forget_for_server(&self.config_path, id)?;
            }
            if changes_client {
                forget_client_for_server(&self.config_path, id)?;
            }
        }
        self.ensure_all().await;
        Ok(())
    }

    pub async fn set_tool_exposure(
        &self,
        id: &str,
        tool_name: &str,
        exposure: Option<McpToolExposure>,
    ) -> AppResult<()> {
        if tool_name.trim().is_empty() {
            return Err(AppError::InvalidArg(
                "MCP tool name must not be empty".into(),
            ));
        }
        let _write = self.config_write.lock().await;
        let mut config = load_mcp_config(&self.config_path)?;
        let server = config
            .mcp_servers
            .get_mut(id)
            .ok_or_else(|| AppError::NotFound(format!("MCP server '{id}'")))?;
        if let Some(exposure) = exposure {
            server.tool_exposure.insert(tool_name.to_string(), exposure);
        } else {
            server.tool_exposure.remove(tool_name);
        }
        save_mcp_config(&self.config_path, &config)
    }

    pub async fn delete_server(&self, id: &str) -> AppResult<()> {
        let _write = self.config_write.lock().await;
        let mut config = load_mcp_config(&self.config_path)?;
        let previous = config
            .mcp_servers
            .remove(id)
            .ok_or_else(|| AppError::NotFound(format!("MCP server '{id}'")))?;
        let _credential = previous
            .oauth
            .is_some()
            .then(|| lock_for_server(&self.config_path, id))
            .transpose()?;
        save_mcp_config(&self.config_path, &config)?;
        self.revoke_unavailable_app_pages(&config);
        if previous.oauth.is_some() {
            forget_for_server(&self.config_path, id)?;
            forget_client_for_server(&self.config_path, id)?;
        }
        self.starting.remove(id);
        self.servers.remove(id);
        self.errors.remove(id);
        Ok(())
    }

    pub async fn save_config(&self, config: McpConfig) -> AppResult<()> {
        {
            let _write = self.config_write.lock().await;
            let changed: Vec<_> = load_mcp_config(&self.config_path)?
                .mcp_servers
                .into_iter()
                .filter(|(id, previous)| {
                    previous.oauth.is_some()
                        && !config
                            .mcp_servers
                            .get(id)
                            .is_some_and(|server| server.same_connection(previous))
                })
                .map(|(id, previous)| {
                    let changes_client = config
                        .mcp_servers
                        .get(&id)
                        .is_none_or(|next| !self.same_oauth_client(&id, &previous, next));
                    (id, changes_client)
                })
                .collect();
            let _credentials = changed
                .iter()
                .map(|(id, _)| lock_for_server(&self.config_path, id))
                .collect::<AppResult<Vec<_>>>()?;
            save_mcp_config(&self.config_path, &config)?;
            self.revoke_unavailable_app_pages(&config);
            for (id, changes_client) in changed {
                forget_for_server(&self.config_path, &id)?;
                if changes_client {
                    forget_client_for_server(&self.config_path, &id)?;
                }
            }
        }
        self.ensure_all().await;
        Ok(())
    }
}

#[cfg(test)]
pub(crate) fn catalog_tool_for_test(
    server_id: &str,
    raw_name: &str,
    exposure: McpToolExposure,
    project: bool,
) -> McpCatalogTool {
    McpCatalogTool {
        server_id: server_id.into(),
        raw_name: raw_name.into(),
        definition: Arc::new(ToolDefinition {
            name: safe_tool_name(server_id, raw_name),
            description: String::new(),
            parameters: serde_json::json!({}),
        }),
        exposure,
        project,
        config: Arc::new(McpServerConfig {
            default_tool_exposure: exposure,
            ..Default::default()
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::discovery::Discovery;
    use serde_json::json;

    #[test]
    fn search_caps_results_and_evictions_and_reloads_policy() {
        let server_id = "notes";
        let server = Arc::new(McpServerConfig {
            default_tool_exposure: McpToolExposure::Deferred,
            ..Default::default()
        });
        let mut config = McpConfig::default();
        config
            .mcp_servers
            .insert(server_id.into(), (*server).clone());
        let catalog: BTreeMap<_, _> = (0..16)
            .rev()
            .map(|index| {
                let raw_name = format!("note_{index:02}");
                let name = safe_tool_name(server_id, &raw_name);
                let tool = McpCatalogTool {
                    server_id: server_id.into(),
                    raw_name,
                    definition: Arc::new(ToolDefinition {
                        name: name.clone(),
                        description: "检索便签".into(),
                        parameters: json!({}),
                    }),
                    exposure: McpToolExposure::Deferred,
                    project: false,
                    config: Arc::clone(&server),
                };
                (name, tool)
            })
            .collect();
        let mut discovery = Discovery::default();
        assert!(discovery
            .search(
                &catalog,
                |tool| tool.current_exposure(&config) == Some(tool.exposure),
                &json!({"query": 3}),
                false,
            )
            .is_err());
        assert!(discovery
            .search(
                &catalog,
                |tool| tool.current_exposure(&config) == Some(tool.exposure),
                &json!({"query": " "}),
                false,
            )
            .unwrap()
            .contains("[\"notes\"]"));
        assert!(discovery
            .advertised(&catalog, |tool| tool.current_exposure(&config)
                == Some(tool.exposure))
            .1
            .is_empty());
        let result = discovery
            .search(
                &catalog,
                |tool| tool.current_exposure(&config) == Some(tool.exposure),
                &json!({"query": "检索便签"}),
                false,
            )
            .unwrap();
        assert!(result.contains("More matches exist") && !result.contains("note_05"));
        assert_eq!(
            discovery
                .advertised(&catalog, |tool| tool.current_exposure(&config)
                    == Some(tool.exposure))
                .1
                .len(),
            5
        );
        for index in 5..16 {
            let query = format!("NOTE_{index:02}");
            discovery
                .search(
                    &catalog,
                    |tool| tool.current_exposure(&config) == Some(tool.exposure),
                    &json!({"query": query}),
                    false,
                )
                .unwrap();
        }
        let (_, visible) = discovery.advertised(&catalog, |tool| {
            tool.current_exposure(&config) == Some(tool.exposure)
        });
        assert_eq!(visible.len(), 12);
        assert_eq!(visible.first_key_value().unwrap().0, &"mcp__notes__note_04");
        config
            .mcp_servers
            .get_mut(server_id)
            .unwrap()
            .tool_exposure
            .insert("note_04".into(), McpToolExposure::Hidden);
        assert!(!discovery
            .advertised(&catalog, |tool| tool.current_exposure(&config)
                == Some(tool.exposure))
            .1
            .contains_key("mcp__notes__note_04"));
        assert!(!discovery
            .search(
                &catalog,
                |tool| tool.current_exposure(&config) == Some(tool.exposure),
                &json!({"query": "note_04"}),
                false,
            )
            .unwrap()
            .contains("note_04"));
    }
}
