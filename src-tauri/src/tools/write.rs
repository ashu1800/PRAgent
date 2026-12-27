use async_trait::async_trait;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::tools::{
    format_display_path, run_file_mutation, AgentTool, ToolContext, ToolExecutionOutput,
};

use super::fs_backend;

pub struct WriteTool;

fn parse_args(args: &serde_json::Value) -> Result<(&str, &str), String> {
    let file_path = args
        .get("file_path")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "file_path must be a string".to_string())?;
    if file_path.trim().is_empty() {
        return Err("file_path must be a non-empty string".into());
    }
    let content = args
        .get("content")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "content must be a string".to_string())?;
    fs_backend::validate_keys(args, &["file_path", "content"])?;
    Ok((file_path, content))
}

pub(crate) fn valid_write_arguments(args: &serde_json::Value) -> bool {
    parse_args(args).is_ok()
}

#[async_trait]
impl AgentTool for WriteTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "write".into(),
            description: "Create or fully replace a UTF-8 text file.".into(),
            parameters: json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "file_path": { "type": "string", "description": "Path to write, resolved by the filesystem backend. Provide `file_path` before `content` in the arguments." },
                    "content": { "type": "string", "description": "Full UTF-8 text content to write." }
                },
                "required": ["file_path", "content"]
            }),
        }
    }

    async fn execute(
        &self,
        args: serde_json::Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        if let Err(error) = parse_args(&args) {
            return Ok(ToolExecutionOutput::error(error));
        }
        run_file_mutation(args, ctx, cancel, write_file).await
    }
}

fn write_file(
    args: &serde_json::Value,
    ctx: &ToolContext,
    _raw_path: &str,
    resolved: &std::path::Path,
    cancel: &CancellationToken,
) -> AppResult<ToolExecutionOutput> {
    let (_, content) = match parse_args(args) {
        Ok(value) => value,
        Err(error) => return Ok(ToolExecutionOutput::error(error)),
    };
    if cancel.is_cancelled() {
        return Err(AppError::Aborted);
    }

    let existing = if resolved.try_exists()? {
        match fs_backend::read_utf8_for_write(resolved) {
            Ok(value) => Some(value),
            Err(error) => return Ok(ToolExecutionOutput::error(error)),
        }
    } else {
        None
    };
    let operation = if existing.is_some() {
        "update"
    } else {
        "create"
    };
    let before = existing.as_ref().map(|value| value.text.as_str());
    let file_rewind = fs_backend::commit_text(ctx, resolved, before, content, cancel)?;

    let display_path = format_display_path(resolved);
    let verb = if operation == "create" {
        "Created"
    } else {
        "Updated"
    };
    let mut details = json!({
        "path": display_path,
        "operation": operation,
        "bytes": content.len(),
    });
    fs_backend::attach_rewind(&mut details, file_rewind);
    Ok(ToolExecutionOutput::text_with_details(
        format!(
            "<path>{display_path}</path>\n<type>file</type>\n<content>\n{verb} file\n</content>"
        ),
        details,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_legacy_path() {
        assert!(parse_args(&json!({"path": "a", "content": "x"})).is_err());
    }

    #[test]
    fn accepts_empty_content() {
        assert_eq!(
            parse_args(&json!({"file_path": "a", "content": ""}))
                .unwrap()
                .1,
            ""
        );
    }
}
