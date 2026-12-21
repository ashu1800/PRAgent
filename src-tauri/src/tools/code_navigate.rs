use async_trait::async_trait;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::{AgentTool, ToolContext, ToolExecutionOutput};
use crate::config::paths::PiPaths;
use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::workspace::navigation::{navigate_agent, Mode, NavigationResult};

pub(super) struct CodeNavigateTool(pub PiPaths);

#[async_trait]
impl AgentTool for CodeNavigateTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "code_navigate".into(),
            description: "Use local semantic services for definitions and references (Rust, TypeScript/TSX, Go, Python). Rust and TypeScript also support typeDefinition, hover, symbols and diagnostics. Use line=column=1 for file queries. Requires a trusted workspace; never substitutes text matches.".into(),
            parameters: json!({"type":"object", "additionalProperties":false, "properties":{
                "path":{"type":"string","description":"Workspace-relative source file"},
                "line":{"type":"integer","minimum":1,"description":"1-based line"},
                "column":{"type":"integer","minimum":1,"description":"1-based UTF-16 column inside the identifier"},
                "mode":{"type":"string","enum":["definition","references","typeDefinition","hover","symbols","diagnostics"]}
            },"required":["path","line","column","mode"]}),
        }
    }

    async fn execute(
        &self,
        args: Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        let path = args["path"].as_str().filter(|s| !s.is_empty());
        let coord = |name: &str| {
            args[name]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .filter(|n| *n > 0)
        };
        let mode = serde_json::from_value::<Mode>(args["mode"].clone())
            .ok()
            .filter(|m| *m != Mode::Text);
        let (Some(path), Some(line), Some(column), Some(mode)) =
            (path, coord("line"), coord("column"), mode)
        else {
            return Ok(ToolExecutionOutput::error("Expected a workspace-relative path, positive line and UTF-16 column, and a semantic mode."));
        };
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(AppError::Aborted),
            result = navigate_agent(ctx.cwd.clone(), path.into(), line, column, mode, self.0.clone()) => result,
        };
        if matches!(
            &result,
            NavigationResult::Found { .. }
                | NavigationResult::Hover { .. }
                | NavigationResult::Symbols { .. }
                | NavigationResult::Diagnostics { .. }
        ) {
            return Ok(ToolExecutionOutput::text(serde_json::to_string(&result)?));
        }
        let message = match result {
            NavigationResult::Untrusted => "Workspace is not trusted for language server execution.",
            NavigationResult::Unsupported => "Unsupported source or query. Rust and TypeScript support all modes; Go and Python support definition and references.",
            NavigationResult::MissingServer => "Required language server not found. Check PATH for rust-analyzer, gopls, pyright-langserver or Node with global TypeScript (PRAGENT_TSSERVER can point to tsserver.js).",
            NavigationResult::Stale => "Source changed or cannot be read; re-read the file and verify the position.",
            NavigationResult::InvalidPosition if matches!(mode, Mode::Symbols | Mode::Diagnostics) => "Use line=1 and column=1 for symbols and diagnostics.",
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

// 在写入锁释放后查询当前文件。诊断失败或用户取消不改变已落盘的写入结果。
pub(crate) async fn attach_diagnostics(
    cwd: &std::path::Path,
    paths: &PiPaths,
    output: &mut ToolExecutionOutput,
    cancel: &CancellationToken,
) {
    use crate::llm::ToolResultContentPart;
    let Some(details) = output.details.as_mut() else {
        return;
    };
    if output.is_error || details["fileUnchanged"] == true {
        return;
    }
    let Some(path) = details["path"].as_str() else {
        return;
    };
    let file = super::resolve_tool_path(cwd, path);
    if !matches!(
        file.extension().and_then(|s| s.to_str()),
        Some("rs" | "ts" | "tsx" | "mts" | "cts")
    ) {
        return;
    }
    let Ok(relative) = file.strip_prefix(cwd) else {
        return;
    };
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => return,
        result = tokio::time::timeout(std::time::Duration::from_secs(8), navigate_agent(
            cwd.to_owned(), relative.to_string_lossy().into_owned(), 1, 1, Mode::Diagnostics, paths.clone()
        )) => result.unwrap_or(NavigationResult::TimedOut),
    };
    let mut summary = String::new();
    if let NavigationResult::Diagnostics { items, limited } = &result {
        summary.push_str("Current file diagnostics (not a build):");
        if items.is_empty() && !limited {
            summary.push_str(" none reported.");
        }
        for d in items.iter().take(3) {
            summary.push_str(&format!(
                "\n{}:{} {}: {}",
                d.line, d.column, d.severity, d.message
            ));
        }
        if *limited || items.len() > 3 {
            summary.push_str("\nResults limited. Use code_navigate diagnostics for details.");
        }
    } else {
        summary = format!("File diagnostics unavailable ({result:?}); file was saved.");
    }
    details["diagnostics"] = json!(result);
    output
        .content
        .push(ToolResultContentPart::Text { text: summary });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancellation_aborts_a_query_but_preserves_a_completed_write() {
        let paths = PiPaths::resolve();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let query = json!({"path":"app.ts","mode":"diagnostics","line":1,"column":1});
        let result = CodeNavigateTool(paths.clone())
            .execute(query, &ToolContext::default(), cancel.clone())
            .await;
        assert!(matches!(result, Err(AppError::Aborted)));
        let details = json!({"path":"app.ts","diff":"+ok"});
        let mut output = ToolExecutionOutput::text_with_details("saved", details.clone());
        attach_diagnostics(&std::env::temp_dir(), &paths, &mut output, &cancel).await;
        assert!(!output.is_error);
        assert_eq!(output.details, Some(details));
        assert_eq!(output.content.len(), 1);
    }

    #[tokio::test]
    async fn rejects_invalid_positions_and_modes() {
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
    }
}
