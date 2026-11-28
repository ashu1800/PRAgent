use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::config::write_file_atomic_private;
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TransportKind {
    Stdio,
    Http,
}

impl TransportKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stdio => "stdio",
            Self::Http => "http",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct McpServerConfig {
    #[serde(alias = "type", skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub env: HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub headers: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub disabled: bool,
    #[serde(flatten)]
    pub unknown_fields: HashMap<String, serde_json::Value>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl McpServerConfig {
    pub fn transport_kind(&self) -> Option<TransportKind> {
        if let Some(raw) = self.transport.as_deref() {
            return match raw.trim().to_ascii_lowercase().as_str() {
                "stdio" => Some(TransportKind::Stdio),
                "http" | "streamable-http" | "streamable_http" => Some(TransportKind::Http),
                _ => None,
            };
        }
        if self
            .url
            .as_deref()
            .is_some_and(|url| !url.trim().is_empty())
        {
            Some(TransportKind::Http)
        } else if self
            .command
            .as_deref()
            .is_some_and(|cmd| !cmd.trim().is_empty())
        {
            Some(TransportKind::Stdio)
        } else {
            None
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.disabled {
            return Ok(());
        }
        let transport = self
            .transport_kind()
            .ok_or_else(|| "Transport must be stdio or http".to_string())?;
        match transport {
            TransportKind::Stdio => {
                if self
                    .command
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .is_none()
                {
                    return Err("Stdio server requires a command".to_string());
                }
            }
            TransportKind::Http => {
                let url = self
                    .url
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| "HTTP server requires a URL".to_string())?;
                let parsed = reqwest::Url::parse(url)
                    .map_err(|error| format!("Invalid MCP server URL: {error}"))?;
                if !matches!(parsed.scheme(), "http" | "https") {
                    return Err("MCP server URL must use http:// or https://".to_string());
                }
                if parsed.scheme() == "http" {
                    let is_loopback = match parsed.host_str() {
                        Some(host) if host.eq_ignore_ascii_case("localhost") => true,
                        Some(host) => host
                            .parse::<std::net::IpAddr>()
                            .map(|ip| ip.is_loopback())
                            .unwrap_or(false),
                        None => false,
                    };
                    if !is_loopback {
                        return Err(
                            "Plain http:// MCP servers are only allowed for localhost/127.0.0.1; use https:// for remote hosts".to_string(),
                        );
                    }
                }
            }
        }
        Ok(())
    }

    pub fn summary(&self) -> (Option<String>, Option<String>) {
        (
            self.command.clone(),
            self.url.clone().or_else(|| {
                if self.transport_kind() == Some(TransportKind::Http) {
                    self.url.clone()
                } else {
                    None
                }
            }),
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct McpConfig {
    #[serde(rename = "mcpServers")]
    pub mcp_servers: HashMap<String, McpServerConfig>,
    #[serde(flatten)]
    pub unknown_fields: HashMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolStatus {
    pub name: String,
    pub description: String,
    pub read_only: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerStatus {
    pub id: String,
    pub transport: String,
    pub status: String,
    pub error: Option<String>,
    pub command: Option<String>,
    pub url: Option<String>,
    pub disabled: bool,
    pub tools: Vec<McpToolStatus>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpState {
    pub config_path: String,
    pub config: McpConfig,
    pub servers: Vec<McpServerStatus>,
}

pub fn load_mcp_config(path: &Path) -> AppResult<McpConfig> {
    if !path.exists() {
        return Ok(McpConfig::default());
    }
    let content = std::fs::read_to_string(path)?;
    if content.trim().is_empty() {
        return Ok(McpConfig::default());
    }
    serde_json::from_str(&content)
        .map_err(|error| AppError::Config(format!("Invalid MCP config: {error}")))
}

pub fn save_mcp_config(path: &Path, config: &McpConfig) -> AppResult<()> {
    for (id, server) in &config.mcp_servers {
        if id.trim().is_empty() {
            return Err(AppError::InvalidArg(
                "MCP server id must not be empty".to_string(),
            ));
        }
        server
            .validate()
            .map_err(|error| AppError::InvalidArg(format!("MCP server '{id}': {error}")))?;
    }
    let json = serde_json::to_string_pretty(config)?;
    write_file_atomic_private(path, json.as_bytes())
}
