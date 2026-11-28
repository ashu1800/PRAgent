use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use dashmap::DashMap;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::tools::ToolExecutionOutput;

use super::client::{
    safe_tool_name, sanitize_mcp_segment, tool_definition, McpServerConnection, McpToolInfo,
};
use super::config::{
    load_mcp_config, save_mcp_config, McpConfig, McpServerConfig, McpServerStatus, McpState,
    McpToolStatus,
};

const MCP_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// Passive polling via `ensure_all` waits this long before retrying a failed server.
const MCP_ERROR_RETRY_AFTER: Duration = Duration::from_secs(15);
/// Direct tool execution retries a previously failed server after this brief cooldown so a
/// newly started local MCP server recovers quickly without hammering dead processes every ms.
const MCP_DIRECT_CALL_RETRY_AFTER: Duration = Duration::from_secs(2);

struct McpServerError {
    message: String,
    config: McpServerConfig,
    at: Instant,
}

pub struct McpManager {
    config_path: PathBuf,
    servers: DashMap<String, Arc<McpServerConnection>>,
    errors: DashMap<String, McpServerError>,
    starting: DashMap<String, ()>,
}

async fn connect_server_with_timeout(
    id: String,
    config: McpServerConfig,
) -> Result<McpServerConnection, String> {
    match tokio::time::timeout(
        MCP_CONNECT_TIMEOUT,
        McpServerConnection::connect(id, config),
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

fn missing_tool_error(server_id: &str, requested: &str, tools: &[McpToolInfo]) -> String {
    let mut names: Vec<String> = tools
        .iter()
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
        "MCP server '{server_id}' is connected ({} tools), but has no tool named '{requested}'. Available tools: {}{suffix}",
        tools.len(),
        if preview.is_empty() {
            "<none>".to_string()
        } else {
            preview.join(", ")
        }
    )
}

impl McpManager {
    pub fn new(config_path: PathBuf) -> Self {
        Self {
            config_path,
            servers: DashMap::new(),
            errors: DashMap::new(),
            starting: DashMap::new(),
        }
    }

    pub fn config_path(&self) -> &Path {
        &self.config_path
    }

    fn record_error(&self, id: String, message: String, config: McpServerConfig) {
        self.errors.insert(
            id,
            McpServerError {
                message,
                config,
                at: Instant::now(),
            },
        );
    }

    fn evict_stale_entries(&self, config: &McpConfig) {
        let stale_servers: Vec<String> = self
            .servers
            .iter()
            .filter_map(|entry| {
                let id = entry.key();
                let keep = config
                    .mcp_servers
                    .get(id)
                    .is_some_and(|cfg| !cfg.disabled && &entry.value().config == cfg);
                (!keep).then(|| id.clone())
            })
            .collect();
        for id in stale_servers {
            self.servers.remove(&id);
        }

        let stale_errors: Vec<String> = self
            .errors
            .iter()
            .filter_map(|entry| {
                let id = entry.key();
                let keep = config
                    .mcp_servers
                    .get(id)
                    .is_some_and(|cfg| !cfg.disabled && &entry.value().config == cfg);
                (!keep).then(|| id.clone())
            })
            .collect();
        for id in stale_errors {
            self.errors.remove(&id);
        }
    }

    pub async fn snapshot(&self) -> AppResult<McpState> {
        let config = load_mcp_config(&self.config_path)?;
        let mut servers = Vec::new();
        for (id, server_config) in &config.mcp_servers {
            let transport = server_config
                .transport_kind()
                .map(|kind| kind.as_str().to_string())
                .unwrap_or_else(|| "unknown".to_string());
            let (command, url) = server_config.summary();
            let (status, error, tools) = if server_config.disabled {
                ("disabled".to_string(), None, Vec::new())
            } else if let Some(connection) = self.servers.get(id).map(|entry| entry.clone()) {
                let tools = connection
                    .tools()
                    .await
                    .into_iter()
                    .map(|tool| McpToolStatus {
                        name: tool.name,
                        description: tool.description,
                        read_only: tool.read_only,
                    })
                    .collect();
                ("running".to_string(), None, tools)
            } else if let Some(error) = self.errors.get(id).map(|entry| entry.message.clone()) {
                ("error".to_string(), Some(error), Vec::new())
            } else {
                ("stopped".to_string(), None, Vec::new())
            };
            servers.push(McpServerStatus {
                id: id.clone(),
                transport,
                status,
                error,
                command,
                url,
                disabled: server_config.disabled,
                tools,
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
        let Ok(config) = load_mcp_config(&self.config_path) else {
            return;
        };
        self.evict_stale_entries(&config);
        let mut pending = Vec::new();
        for (id, server_config) in &config.mcp_servers {
            if server_config.disabled {
                continue;
            }
            let failed_recently = self
                .errors
                .get(id)
                .is_some_and(|e| e.at.elapsed() < MCP_ERROR_RETRY_AFTER);
            if self.servers.contains_key(id) || failed_recently || self.starting.contains_key(id) {
                continue;
            }
            self.starting.insert(id.clone(), ());
            let id = id.clone();
            let server_config = server_config.clone();
            pending.push(async move {
                let result = connect_server_with_timeout(id.clone(), server_config.clone()).await;
                (id, server_config, result)
            });
        }
        let results = futures::future::join_all(pending).await;
        for (id, server_config, result) in results {
            self.starting.remove(&id);
            match result {
                Ok(connection) => {
                    self.errors.remove(&id);
                    self.servers.insert(id, Arc::new(connection));
                }
                Err(error) => self.record_error(id, error, server_config),
            }
        }
    }

    async fn connect_single(
        &self,
        id: &str,
        server_config: McpServerConfig,
    ) -> Result<Arc<McpServerConnection>, String> {
        if let Some(connection) = self.servers.get(id).map(|entry| entry.clone()) {
            return Ok(connection);
        }
        if self.starting.contains_key(id) {
            return Err(format!(
                "MCP server '{id}' is still connecting; retry shortly"
            ));
        }
        self.starting.insert(id.to_string(), ());
        let result = connect_server_with_timeout(id.to_string(), server_config.clone()).await;
        self.starting.remove(id);
        match result {
            Ok(connection) => {
                self.errors.remove(id);
                let arc = Arc::new(connection);
                self.servers.insert(id.to_string(), Arc::clone(&arc));
                Ok(arc)
            }
            Err(error) => {
                self.record_error(id.to_string(), error.clone(), server_config);
                Err(error)
            }
        }
    }

    pub async fn tool_definitions(&self) -> Vec<ToolDefinition> {
        self.ensure_all().await;
        let mut servers: Vec<(String, Arc<McpServerConnection>)> = self
            .servers
            .iter()
            .map(|entry| (entry.key().clone(), entry.value().clone()))
            .collect();
        // Sort deterministically by server_id and tool name so KV prompt cache prefixes never churn.
        servers.sort_by(|a, b| a.0.cmp(&b.0));
        let mut definitions = Vec::new();
        for (server_id, connection) in servers {
            let mut tools = connection.tools().await;
            tools.sort_by(|a, b| a.name.cmp(&b.name));
            for tool in tools {
                definitions.push(tool_definition(&server_id, &tool));
            }
        }
        definitions
    }

    async fn invoke_on_connection(
        &self,
        server_id: &str,
        connection: &Arc<McpServerConnection>,
        raw_tool_name: &str,
        arguments: serde_json::Value,
        cancel: CancellationToken,
    ) -> Result<ToolExecutionOutput, String> {
        let result = tokio::select! {
            _ = cancel.cancelled() => Err("MCP tool call cancelled".to_string()),
            result = connection.call_tool(raw_tool_name, arguments) => result,
        };
        if let Err(error) = &result {
            // JSON-RPC application errors (bad arguments, unknown tool) do not
            // mean the transport is dead; keep the connection for the next call.
            if !error.starts_with("MCP error ") && error != "MCP tool call cancelled" {
                self.servers.remove(server_id);
                self.record_error(
                    server_id.to_string(),
                    error.clone(),
                    connection.config.clone(),
                );
            }
        }
        result
    }

    pub async fn execute_tool(
        &self,
        name: &str,
        arguments: serde_json::Value,
        cancel: CancellationToken,
    ) -> Option<Result<ToolExecutionOutput, String>> {
        self.ensure_all().await;
        let mut servers: Vec<(String, Arc<McpServerConnection>)> = self
            .servers
            .iter()
            .map(|entry| (entry.key().clone(), entry.value().clone()))
            .collect();
        servers.sort_by(|a, b| a.0.cmp(&b.0));
        for (server_id, connection) in &servers {
            if let Some(tool) = connection
                .cached_tools()
                .await
                .into_iter()
                .find(|tool| safe_tool_name(server_id, &tool.name) == name)
            {
                return Some(
                    self.invoke_on_connection(server_id, connection, &tool.name, arguments, cancel)
                        .await,
                );
            }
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
            let fresh_tools = connection.tools().await;
            if let Some(tool) = fresh_tools
                .iter()
                .find(|tool| safe_tool_name(&target_id, &tool.name) == name)
            {
                return Some(
                    self.invoke_on_connection(
                        &target_id,
                        &connection,
                        &tool.name,
                        arguments,
                        cancel,
                    )
                    .await,
                );
            }
            return Some(Err(missing_tool_error(&target_id, name, &fresh_tools)));
        }

        if let Some(err) = self.errors.get(&target_id) {
            if err.at.elapsed() < MCP_DIRECT_CALL_RETRY_AFTER {
                return Some(Err(format!(
                    "MCP server '{target_id}' is not connected: {}",
                    err.message
                )));
            }
        }

        match self.connect_single(&target_id, server_config.clone()).await {
            Ok(connection) => {
                let tools = connection.cached_tools().await;
                if let Some(tool) = tools
                    .iter()
                    .find(|tool| safe_tool_name(&target_id, &tool.name) == name)
                {
                    Some(
                        self.invoke_on_connection(
                            &target_id,
                            &connection,
                            &tool.name,
                            arguments,
                            cancel,
                        )
                        .await,
                    )
                } else {
                    Some(Err(missing_tool_error(&target_id, name, &tools)))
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
        let mut config = load_mcp_config(&self.config_path)?;
        config.mcp_servers.insert(id.to_string(), server);
        save_mcp_config(&self.config_path, &config)?;
        self.servers.remove(id);
        self.errors.remove(id);
        self.starting.remove(id);
        self.ensure_all().await;
        Ok(())
    }

    pub async fn delete_server(&self, id: &str) -> AppResult<()> {
        let mut config = load_mcp_config(&self.config_path)?;
        if config.mcp_servers.remove(id).is_none() {
            return Err(AppError::NotFound(format!("MCP server '{id}'")));
        }
        save_mcp_config(&self.config_path, &config)?;
        self.servers.remove(id);
        self.errors.remove(id);
        Ok(())
    }

    pub async fn save_config(&self, config: McpConfig) -> AppResult<()> {
        save_mcp_config(&self.config_path, &config)?;
        self.servers.clear();
        self.errors.clear();
        self.ensure_all().await;
        Ok(())
    }
}
