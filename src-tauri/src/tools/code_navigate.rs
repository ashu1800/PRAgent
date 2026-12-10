use async_trait::async_trait;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::{isolation::ShellIsolation, AgentTool, ToolContext, ToolExecutionOutput};
use crate::config::paths::PiPaths;
use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::workspace::navigation::{navigate_agent, NavigationResult};

pub(super) struct CodeNavigateTool(pub PiPaths);

#[async_trait]
impl AgentTool for CodeNavigateTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "code_navigate".into(),
            description: "Find the definition or semantic references of a symbol at a source position (Rust, Go, Python). Starts an installed language server in a trusted workspace; never falls back to text matches.".into(),
            parameters: json!({"type":"object", "additionalProperties":false, "properties":{
                "path":{"type":"string","description":"Workspace-relative source file"},
                "line":{"type":"integer","minimum":1,"description":"1-based line"},
                "column":{"type":"integer","minimum":1,"description":"1-based UTF-16 column inside the identifier"},
                "mode":{"type":"string","enum":["definition","references"]}
            },"required":["path","line","column","mode"]}),
        }
    }

    async fn execute(
        &self,
        args: Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        if ctx.shell_isolation != ShellIsolation::Off {
            return Ok(ToolExecutionOutput::error("Code navigation cannot start an external language server under required shell isolation. Use `grep` for text matches instead."));
        }
        let path = args["path"].as_str().filter(|s| !s.is_empty());
        let coord = |name: &str| {
            args[name]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .filter(|n| *n > 0)
        };
        let references = match args["mode"].as_str() {
            Some("definition") => Some(false),
            Some("references") => Some(true),
            _ => None,
        };
        let (Some(path), Some(line), Some(column), Some(references)) =
            (path, coord("line"), coord("column"), references)
        else {
            return Ok(ToolExecutionOutput::error("Expected a workspace-relative path, positive line and UTF-16 column, and mode `definition` or `references`."));
        };
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(AppError::Aborted),
            result = navigate_agent(ctx.cwd.clone(), path.into(), line, column, references, self.0.clone()) => result,
        };
        if let NavigationResult::Found { .. } = &result {
            return Ok(ToolExecutionOutput::text(serde_json::to_string(&result)?));
        }
        let message = match result {
            NavigationResult::Untrusted => "Workspace is not trusted for language server execution.",
            NavigationResult::Unsupported => "Supported sources: Rust, Go, and Python.",
            NavigationResult::MissingServer => "Required language server not found on PATH (rust-analyzer, gopls, or pyright-langserver).",
            NavigationResult::Stale => "Source changed or cannot be read; re-read the file and verify the position.",
            NavigationResult::InvalidPosition => "Use a 1-based line and UTF-16 column inside an identifier.",
            NavigationResult::Busy => "Another semantic query is running; retry after it finishes.",
            NavigationResult::TimedOut => "Language server timed out.",
            _ => "Semantic navigation unavailable; check the workspace-relative source path and language server.",
        };
        Ok(ToolExecutionOutput::error(format!(
            "{message} No semantic result. Use `grep` only for same-name text matches."
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_invalid_positions_modes_and_required_isolation() {
        let tool = CodeNavigateTool(PiPaths::resolve());
        let context = ToolContext::default();
        for args in [
            json!({"path":"lib.rs", "line":0, "column":1,"mode":"references"}),
            json!({"path":"lib.rs", "line":1,"column":1,"mode":"text"}),
        ] {
            assert!(
                tool.execute(args, &context, CancellationToken::new())
                    .await
                    .unwrap()
                    .is_error
            );
        }
        let isolated = ToolContext {
            shell_isolation: ShellIsolation::Required,
            ..context
        };
        let out = tool
            .execute(
                json!({"path":"lib.rs", "line":1,"column":1,"mode":"definition"}),
                &isolated,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(out.is_error);
        assert!(
            matches!(&out.content[..], [crate::llm::ToolResultContentPart::Text { text }] if text.contains("isolation"))
        );
    }
}
