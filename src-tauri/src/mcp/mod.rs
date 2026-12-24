mod app_protocol;
mod apps;
pub mod client;
pub mod config;
pub(crate) mod discovery;
pub mod manager;
mod oauth;
pub(crate) mod project;
pub(crate) mod prompts;
pub(crate) mod resources;

pub use client::{McpNotification, McpServerConnection, McpToolInfo};
pub use config::{
    load_mcp_config, save_mcp_config, McpConfig, McpOAuthConfig, McpServerConfig, McpServerStatus,
    McpState, McpTokenEndpointAuthMethod, McpToolExposure, McpToolStatus, TransportKind,
};
pub use manager::McpManager;
pub use prompts::{
    McpPromptArgument, McpPromptContent, McpPromptEntry, McpPromptGet, McpPromptMessage,
    McpPromptPage,
};
pub use resources::{McpResourceContent, McpResourceEntry, McpResourcePage, McpResourceRead};
