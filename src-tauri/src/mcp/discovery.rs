use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde_json::{json, Value};

use crate::llm::ToolDefinition;

use super::client::safe_tool_name;
use super::config::McpToolExposure;
use super::manager::McpCatalogTool;

pub const SEARCH_TOOL: &str = "mcp_search";
const MAX_MATCHES: usize = 5;
const MAX_ACTIVE: usize = 12;
const PLAYWRIGHT_SERVER: &str = "playwright";
const PLAYWRIGHT_ALIAS: &str = "@playwright";
const PLAYWRIGHT_TOOLS: &[&str] = &[
    "browser_navigate",
    "browser_snapshot",
    "browser_click",
    "browser_type",
    "browser_take_screenshot",
];
const CONTEXT7_SERVER: &str = "context7";
const CONTEXT7_ALIAS: &str = "@context7";
const CONTEXT7_TOOLS: &[&str] = &["resolve-library-id", "query-docs", "get-library-docs"];

pub fn search_definition(
    coding_mcp_hints: bool,
    catalog: &BTreeMap<String, McpCatalogTool>,
    is_current: impl Fn(&McpCatalogTool) -> bool,
) -> ToolDefinition {
    let mut description = "Search deferred MCP tools by capability, tool name, or server ID. Matching tools become available with their normal parameter schemas on the next model request. This does not execute them or grant approval. An empty query lists a few server IDs without exposing any tool definitions.".to_string();
    if coding_mcp_hints {
        let mut aliases = Vec::new();
        if !grouped_candidates(catalog, &is_current, PLAYWRIGHT_SERVER, PLAYWRIGHT_TOOLS).is_empty()
        {
            aliases.push(PLAYWRIGHT_ALIAS);
        }
        if !grouped_candidates(catalog, &is_current, CONTEXT7_SERVER, CONTEXT7_TOOLS).is_empty() {
            aliases.push(CONTEXT7_ALIAS);
        }
        if !aliases.is_empty() {
            description.push_str(&format!(
                " 中文提示：输入 {} 可按需加载当前已配置的对应标准工具；不会自动安装或连接服务，加载和执行仍遵循原有审批。通过远程文档服务查询时，请勿发送密钥、令牌或敏感隐私内容。",
                aliases.join("、")
            ));
        }
    }
    ToolDefinition {
        name: SEARCH_TOOL.into(),
        description,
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
        coding_mcp_hints: bool,
    ) -> Result<String, String> {
        let query = args
            .get("query")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|query| query.chars().count() <= 160)
            .ok_or_else(|| "Provide an MCP search query of at most 160 characters.".to_string())?
            .to_lowercase();
        if coding_mcp_hints {
            if let Some((server_id, standard_names)) = alias_group(&query) {
                let candidates =
                    grouped_candidates(catalog, &is_current, server_id, standard_names);
                if candidates.is_empty() {
                    return Ok(
                        "No deferred MCP tools match. Try a narrower capability or a server ID."
                            .into(),
                    );
                }
                let total = candidates.len();
                return Ok(self.activate(&candidates, total));
            }
        }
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
        let ordered: Vec<_> = matches.into_iter().map(|(_, tool)| tool).collect();
        let total = ordered.len();
        Ok(self.activate(&ordered, total))
    }

    fn activate(&mut self, tools: &[&McpCatalogTool], total: usize) -> String {
        let mut names = Vec::new();
        for tool in tools.iter().take(MAX_MATCHES).copied() {
            let name = &tool.definition.name;
            self.active
                .retain(|previous| previous.definition.name != *name);
            self.active.push_back(tool.clone());
            names.push(name.as_str());
        }
        self.active
            .drain(..self.active.len().saturating_sub(MAX_ACTIVE));
        format!(
            "Available on the next model request: {}.{}",
            names.join(", "),
            if total > MAX_MATCHES {
                " More matches exist; refine the query to find them."
            } else {
                ""
            }
        )
    }
}

fn alias_group(query: &str) -> Option<(&'static str, &'static [&'static str])> {
    match query {
        "@playwright" => Some((PLAYWRIGHT_SERVER, PLAYWRIGHT_TOOLS)),
        "@context7" => Some((CONTEXT7_SERVER, CONTEXT7_TOOLS)),
        _ => None,
    }
}

fn grouped_candidates<'a>(
    catalog: &'a BTreeMap<String, McpCatalogTool>,
    is_current: &impl Fn(&McpCatalogTool) -> bool,
    server_id: &str,
    standard_names: &[&str],
) -> Vec<&'a McpCatalogTool> {
    standard_names
        .iter()
        .filter_map(|raw_name| {
            let name = safe_tool_name(server_id, raw_name);
            let tool = catalog.get(&name)?;
            (tool.server_id.as_str() == server_id
                && tool.raw_name.as_str() == *raw_name
                && !tool.project
                && tool.exposure == McpToolExposure::Deferred
                && is_current(tool))
            .then_some(tool)
        })
        .collect()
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::manager::catalog_tool_for_test;

    fn catalog_of(
        tools: impl IntoIterator<Item = (&'static str, &'static str, McpToolExposure, bool)>,
    ) -> BTreeMap<String, McpCatalogTool> {
        tools
            .into_iter()
            .map(|(server_id, raw_name, exposure, project)| {
                let tool = catalog_tool_for_test(server_id, raw_name, exposure, project);
                (tool.definition.name.clone(), tool)
            })
            .collect()
    }

    #[test]
    fn coding_mcp_hints_only_name_available_standard_groups() {
        let unavailable = catalog_of([
            (
                "playwright",
                "browser_navigate_extra",
                McpToolExposure::Deferred,
                false,
            ),
            (
                "playwright-extra",
                "browser_navigate",
                McpToolExposure::Deferred,
                false,
            ),
            (
                "playwright",
                "browser_click",
                McpToolExposure::Direct,
                false,
            ),
            (
                "context7",
                "query-docs-v2",
                McpToolExposure::Deferred,
                false,
            ),
            ("context7", "query-docs", McpToolExposure::Hidden, false),
            (
                "context7",
                "resolve-library-id",
                McpToolExposure::Deferred,
                true,
            ),
        ]);
        let base = search_definition(false, &unavailable, |_| true).description;
        let hinted = search_definition(true, &unavailable, |_| true).description;
        assert_eq!(hinted, base);
        assert!(!base.contains("@playwright") && !base.contains("@context7"));

        let stale = catalog_of([(
            "playwright",
            "browser_snapshot",
            McpToolExposure::Deferred,
            false,
        )]);
        assert_eq!(
            search_definition(true, &stale, |_| false).description,
            search_definition(false, &stale, |_| false).description
        );

        let playwright = catalog_of([
            (
                "context7",
                "get-library-docs-v2",
                McpToolExposure::Deferred,
                false,
            ),
            (
                "playwright",
                "browser_snapshot",
                McpToolExposure::Deferred,
                false,
            ),
        ]);
        let hinted = search_definition(true, &playwright, |_| true).description;
        assert!(hinted.contains("@playwright") && !hinted.contains("@context7"));
        assert!(hinted.contains("隐私"));

        let both = catalog_of([
            (
                "playwright",
                "browser_click",
                McpToolExposure::Deferred,
                false,
            ),
            ("context7", "query-docs", McpToolExposure::Deferred, false),
        ]);
        let hinted = search_definition(true, &both, |_| true).description;
        assert!(hinted.contains("@playwright") && hinted.contains("@context7"));
    }

    #[test]
    fn playwright_alias_loads_standard_tools_in_order_and_keeps_limits() {
        let catalog = catalog_of([
            (
                "playwright",
                "browser_click",
                McpToolExposure::Deferred,
                false,
            ),
            (
                "playwright",
                "browser_navigate",
                McpToolExposure::Deferred,
                false,
            ),
            (
                "playwright",
                "browser_type",
                McpToolExposure::Deferred,
                false,
            ),
            (
                "playwright",
                "browser_take_screenshot",
                McpToolExposure::Deferred,
                false,
            ),
            (
                "playwright",
                "browser_snapshot",
                McpToolExposure::Deferred,
                false,
            ),
            (
                "playwright",
                "browser_navigate_extra",
                McpToolExposure::Deferred,
                false,
            ),
            (
                "playwright",
                "browser_evaluate",
                McpToolExposure::Deferred,
                false,
            ),
            (
                "playwright-extra",
                "browser_click",
                McpToolExposure::Deferred,
                false,
            ),
        ]);
        let mut discovery = Discovery::default();
        let result = discovery
            .search(&catalog, |_| true, &json!({"query": " @PLAYWRIGHT "}), true)
            .unwrap();
        assert_eq!(
            result,
            "Available on the next model request: mcp__playwright__browser_navigate, mcp__playwright__browser_snapshot, mcp__playwright__browser_click, mcp__playwright__browser_type, mcp__playwright__browser_take_screenshot."
        );
        let visible = discovery.advertised(&catalog, |_| true).1;
        let names: Vec<_> = visible.keys().copied().collect();
        assert_eq!(
            names,
            vec![
                "mcp__playwright__browser_click",
                "mcp__playwright__browser_navigate",
                "mcp__playwright__browser_snapshot",
                "mcp__playwright__browser_take_screenshot",
                "mcp__playwright__browser_type",
            ]
        );

        discovery
            .search(&catalog, |_| true, &json!({"query": "@playwright"}), true)
            .unwrap();
        assert_eq!(discovery.advertised(&catalog, |_| true).1.len(), 5);

        let mut off = Discovery::default();
        let result = off
            .search(&catalog, |_| true, &json!({"query": "@playwright"}), false)
            .unwrap();
        assert!(result.starts_with("No deferred MCP tools match."));
        assert!(off.advertised(&catalog, |_| true).1.is_empty());

        let mut ordinary = Discovery::default();
        let result = ordinary
            .search(&catalog, |_| true, &json!({"query": "browser"}), true)
            .unwrap();
        assert!(result.contains("mcp__playwright__browser_evaluate"));
    }

    #[test]
    fn context7_alias_skips_similar_project_and_stale_tools() {
        let catalog = catalog_of([
            ("context7", "query-docs", McpToolExposure::Deferred, false),
            (
                "context7",
                "get-library-docs",
                McpToolExposure::Deferred,
                false,
            ),
            (
                "context7",
                "resolve-library-id",
                McpToolExposure::Deferred,
                false,
            ),
            (
                "context7",
                "query-docs-extra",
                McpToolExposure::Deferred,
                false,
            ),
            (
                "context7",
                "get-library-docs-v2",
                McpToolExposure::Deferred,
                false,
            ),
        ]);
        let mut discovery = Discovery::default();
        let result = discovery
            .search(&catalog, |_| true, &json!({"query": "@context7"}), true)
            .unwrap();
        assert_eq!(
            result,
            "Available on the next model request: mcp__context7__resolve-library-id, mcp__context7__query-docs, mcp__context7__get-library-docs."
        );

        let mut stale = Discovery::default();
        let result = stale
            .search(
                &catalog,
                |tool| tool.raw_name != "query-docs",
                &json!({"query": "@context7"}),
                true,
            )
            .unwrap();
        assert_eq!(
            result,
            "Available on the next model request: mcp__context7__resolve-library-id, mcp__context7__get-library-docs."
        );

        let project = catalog_of([
            (
                "context7",
                "resolve-library-id",
                McpToolExposure::Deferred,
                true,
            ),
            ("context7", "query-docs", McpToolExposure::Deferred, true),
            (
                "context7",
                "get-library-docs",
                McpToolExposure::Deferred,
                true,
            ),
        ]);
        let mut project_discovery = Discovery::default();
        let result = project_discovery
            .search(&project, |_| true, &json!({"query": "@context7"}), true)
            .unwrap();
        assert!(result.starts_with("No deferred MCP tools match."));
        assert!(project_discovery
            .advertised(&project, |_| true)
            .1
            .is_empty());

        let mut partial = Discovery::default();
        let result = partial
            .search(
                &catalog,
                |_| true,
                &json!({"query": "@context7 docs"}),
                true,
            )
            .unwrap();
        assert!(result.starts_with("No deferred MCP tools match."));
    }
}
