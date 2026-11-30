use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde_json::{json, Value};

use crate::llm::ToolDefinition;

use super::config::McpToolExposure;
use super::manager::McpCatalogTool;

pub const SEARCH_TOOL: &str = "mcp_search";
const MAX_MATCHES: usize = 5;
const MAX_ACTIVE: usize = 12;

pub fn search_definition() -> ToolDefinition {
    ToolDefinition {
        name: SEARCH_TOOL.into(),
        description: "Search deferred MCP tools by capability, tool name, or server ID. Matching tools become available with their normal parameter schemas on the next model request. This does not execute them or grant approval. An empty query lists a few server IDs without exposing any tool definitions.".into(),
        parameters: json!({
            "type": "object",
            "properties": { "query": { "type": "string", "description": "Specific capability, tool name, or server ID; empty to list server IDs", "maxLength": 160 } },
            "required": ["query"],
            "additionalProperties": false
        }),
    }
}

#[derive(Default)]
pub struct Discovery {
    active: VecDeque<McpCatalogTool>,
}

impl Discovery {
    pub fn advertised<'a>(
        &mut self,
        catalog: &'a BTreeMap<String, McpCatalogTool>,
        is_current: impl Fn(&McpCatalogTool) -> bool,
    ) -> (bool, BTreeMap<&'a str, &'a McpCatalogTool>) {
        self.active.retain(|previous| {
            catalog.get(&previous.definition.name).is_some_and(|tool| {
                tool.exposure == McpToolExposure::Deferred
                    && is_current(tool)
                    && tool.same_route(previous)
            })
        });
        let mut searchable = false;
        let mut advertised = BTreeMap::new();
        for (name, tool) in catalog {
            if !is_current(tool) {
                continue;
            }
            if tool.exposure == McpToolExposure::Deferred {
                searchable = true;
                if !self
                    .active
                    .iter()
                    .any(|active| active.definition.name == *name)
                {
                    continue;
                }
            }
            advertised.insert(name.as_str(), tool);
        }
        (searchable, advertised)
    }

    pub fn search(
        &mut self,
        catalog: &BTreeMap<String, McpCatalogTool>,
        is_current: impl Fn(&McpCatalogTool) -> bool,
        args: &Value,
    ) -> Result<String, String> {
        let query = args
            .get("query")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|query| query.chars().count() <= 160)
            .ok_or_else(|| "Provide an MCP search query of at most 160 characters.".to_string())?
            .to_lowercase();
        let eligible = catalog
            .values()
            .filter(|tool| tool.exposure == McpToolExposure::Deferred && is_current(tool));
        if query.is_empty() {
            let servers: BTreeSet<_> = eligible.map(|tool| tool.server_id.as_str()).collect();
            if servers.is_empty() {
                return Ok("No deferred MCP tools are currently available.".into());
            }
            let listed: Vec<_> = servers.iter().copied().take(MAX_MATCHES).collect();
            return Ok(format!("Servers with deferred tools: {}{}. Search by server ID or specific capability to load tools.", json!(listed), if servers.len() > MAX_MATCHES { " (partial list)" } else { "" }));
        }
        let terms: Vec<_> = query.split_whitespace().collect();
        let mut matches: Vec<_> = eligible
            .filter_map(|tool| search_score(tool, &query, &terms).map(|score| (score, tool)))
            .collect();
        matches.sort_by(|left, right| {
            right
                .0
                .cmp(&left.0)
                .then_with(|| left.1.definition.name.cmp(&right.1.definition.name))
        });
        if matches.is_empty() {
            return Ok(
                "No deferred MCP tools match. Try a narrower capability or a server ID.".into(),
            );
        }
        let total = matches.len();
        let mut names = Vec::new();
        for (_, tool) in matches.into_iter().take(MAX_MATCHES) {
            let name = &tool.definition.name;
            self.active
                .retain(|previous| previous.definition.name != *name);
            self.active.push_back(tool.clone());
            names.push(name.as_str());
        }
        self.active
            .drain(..self.active.len().saturating_sub(MAX_ACTIVE));
        Ok(format!(
            "Available on the next model request: {}.{}",
            names.join(", "),
            if total > MAX_MATCHES {
                " More matches exist; refine the query to find them."
            } else {
                ""
            }
        ))
    }
}

fn search_score(tool: &McpCatalogTool, query: &str, terms: &[&str]) -> Option<usize> {
    let name = tool.definition.name.to_lowercase();
    let raw_name = tool.raw_name.to_lowercase();
    let server = tool.server_id.to_lowercase();
    let description = tool.definition.description.to_lowercase();
    let mut score = 0;
    for term in terms {
        score += if name.contains(term) || raw_name.contains(term) {
            4
        } else if server.contains(term) {
            3
        } else if description.contains(term) {
            1
        } else {
            return None;
        };
    }
    Some(score + 10 * usize::from(query == name || query == raw_name || query == server))
}
