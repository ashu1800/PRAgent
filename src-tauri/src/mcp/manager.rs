use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use dashmap::DashMap;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::tools::ToolExecutionOutput;

use super::client::{safe_tool_name, tool_definition, McpServerConnection};
use super::config::{
    load_mcp_config, save_mcp_config, McpConfig, McpServerConfig, McpServerStatus, McpState,
    McpToolStatus,
};

const MCP_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// A failed server is retried by `ensure_all` once this long has passed, so one
/// timeout or a session-expired 404 does not leave it in the error state forever.
const MCP_ERROR_RETRY_AFTER: Duration = Duration::from_secs(30);

struct McpServerError {
    message: String,
    at: Instant,
}

pub struct McpManager {
    config_path: PathBuf,
    servers: DashMap<String, Arc<McpServerConnection>>,
    errors: DashMap<String, McpServerError>,
    starting: DashMap<String, ()>,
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

    fn record_error(&self, id: String, message: String) {
        self.errors.insert(
            id,
            McpServerError {
                message,
                at: Instant::now(),
            },
        );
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
        let mut pending = Vec::new();
        for (id, server_config) in &config.mcp_servers {
            if server_config.disabled {
                self.servers.remove(id);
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
                let result = tokio::time::timeout(
                    MCP_CONNECT_TIMEOUT,
                    McpServerConnection::connect(id.clone(), server_config),
                )
                .await;
                let result = match result {
                    Ok(result) => result,
                    Err(_) => Err("MCP server connection timed out".to_string()),
                };
                (id, result)
            });
        }
        let results = futures::future::join_all(pending).await;
        for (id, result) in results {
            self.starting.remove(&id);
            match result {
                Ok(connection) => {
                    self.errors.remove(&id);
                    self.servers.insert(id, Arc::new(connection));
                }
                Err(error) => self.record_error(id, error),
            }
        }
        let stale: Vec<String> = self
            .servers
            .iter()
            .map(|entry| entry.key().clone())
            .filter(|id| {
                !config
                    .mcp_servers
                    .get(id)
                    .is_some_and(|server| !server.disabled)
            })
            .collect();
        for id in stale {
            self.servers.remove(&id);
            self.errors.remove(&id);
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
        for (server_id, connection) in servers {
            if let Some(tool) = connection
                .tools()
                .await
                .into_iter()
                .find(|tool| safe_tool_name(&server_id, &tool.name) == name)
            {
                let result = tokio::select! {
                    _ = cancel.cancelled() => Err("MCP tool call cancelled".to_string()),
                    result = connection.call_tool(&tool.name, arguments) => result,
                };
                if let Err(error) = &result {
                    // JSON-RPC application errors (bad arguments, unknown tool) do not
                    // mean the transport is dead; keep the connection for the next call.
                    if !error.starts_with("MCP error ") && error != "MCP tool call cancelled" {
                        self.servers.remove(&server_id);
                        self.record_error(server_id, error.clone());
                    }
                }
                return Some(result);
            }
        }
        None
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
