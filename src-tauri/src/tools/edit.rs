use std::borrow::Cow;

use async_trait::async_trait;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::tools::{
    format_display_path, run_file_mutation, AgentTool, ToolContext, ToolExecutionOutput,
};

use super::fs_backend;

pub struct EditTool;

#[derive(Debug, Clone)]
struct EditArgs<'a> {
    old_string: &'a str,
    new_string: &'a str,
    replace_all: bool,
}

fn parse_args(args: &serde_json::Value) -> Result<EditArgs<'_>, String> {
    let file_path = args
        .get("file_path")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "file_path must be a string".to_string())?;
    if file_path.trim().is_empty() {
        return Err("file_path must be a non-empty string".into());
    }
    let old_string = args
        .get("old_string")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "old_string must be a string".to_string())?;
    if old_string.is_empty() {
        return Err("old_string must be a non-empty string".into());
    }
    let new_string = args
        .get("new_string")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "new_string must be a string".to_string())?;
    if old_string == new_string {
        return Err("old_string and new_string must differ".into());
    }
    let replace_all = match args.get("replace_all") {
        None => false,
        Some(value) => value
            .as_bool()
            .ok_or_else(|| "replace_all must be a boolean".to_string())?,
    };
    fs_backend::validate_keys(
        args,
        &["file_path", "old_string", "new_string", "replace_all"],
    )?;
    Ok(EditArgs {
        old_string,
        new_string,
        replace_all,
    })
}

/// 保留旧 diff helper 的换行归一化能力，供 session diff 展示使用；canonical edit 不调用它。
pub(super) fn normalize_lf(text: &str) -> Cow<'_, str> {
    if text.contains("\r\n") {
        Cow::Owned(text.replace("\r\n", "\n"))
    } else {
        Cow::Borrowed(text)
    }
}

pub(crate) fn valid_edit_arguments(args: &serde_json::Value) -> bool {
    parse_args(args).is_ok()
}

#[async_trait]
impl AgentTool for EditTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "edit".into(),
            description: "Edit an existing UTF-8 text file by replacing literal text.".into(),
            parameters: json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "file_path": { "type": "string", "description": "Path to edit, resolved by the filesystem backend. Provide `file_path` before `old_string` and `new_string` in the arguments." },
                    "old_string": { "type": "string", "description": "Literal text to replace." },
                    "new_string": { "type": "string", "description": "Literal replacement text. Use an empty string to delete the match." },
                    "replace_all": { "type": "boolean", "description": "Replace all matches. Defaults to false; when false, old_string must appear exactly once." }
                },
                "required": ["file_path", "old_string", "new_string"]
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
        run_file_mutation(args, ctx, cancel, edit_file).await
    }
}

fn line_numbers_at(text: &str, offsets: impl IntoIterator<Item = usize>) -> Vec<usize> {
    offsets
        .into_iter()
        .map(|offset| text[..offset].bytes().filter(|byte| *byte == b'\n').count() + 1)
        .collect()
}

fn edit_file(
    args: &serde_json::Value,
    ctx: &ToolContext,
    _raw_path: &str,
    resolved: &std::path::Path,
    cancel: &CancellationToken,
) -> AppResult<ToolExecutionOutput> {
    let input = match parse_args(args) {
        Ok(value) => value,
        Err(error) => return Ok(ToolExecutionOutput::error(error)),
    };
    if cancel.is_cancelled() {
        return Err(AppError::Aborted);
    }
    let observed = match fs_backend::read_utf8(resolved) {
        Ok(value) => value,
        Err(error) => return Ok(ToolExecutionOutput::error(error)),
    };
    let offsets: Vec<usize> = observed
        .text
        .match_indices(input.old_string)
        .map(|(offset, _)| offset)
        .collect();
    if offsets.is_empty() {
        return Ok(ToolExecutionOutput::error(format!(
            "No replacement was performed, old_string `{}` did not appear verbatim in {}.",
            input.old_string,
            format_display_path(resolved)
        )));
    }
    if !input.replace_all && offsets.len() > 1 {
        let lines = line_numbers_at(&observed.text, offsets);
        return Ok(ToolExecutionOutput::error(format!(
            "No replacement was performed. Multiple occurrences of old_string `{}` in lines {:?}. Please ensure it is unique.",
            input.old_string, lines
        )));
    }

    let after = if input.replace_all {
        observed.text.replace(input.old_string, input.new_string)
    } else {
        let offset = offsets[0];
        let end = offset + input.old_string.len();
        format!(
            "{}{}{}",
            &observed.text[..offset],
            input.new_string,
            &observed.text[end..]
        )
    };
    if let Err(error) = fs_backend::ensure_version(resolved, &observed.version) {
        return Ok(ToolExecutionOutput::error(error));
    }
    let file_rewind = fs_backend::commit_text(ctx, resolved, Some(&observed.text), &after, cancel)?;

    let display_path = format_display_path(resolved);
    let text = if input.replace_all {
        format!(
            "The file {display_path} has been updated. All occurrences were successfully replaced."
        )
    } else {
        format!("The file {display_path} has been updated successfully.")
    };
    let mut details = json!({
        "path": display_path,
        "replace_all": input.replace_all,
    });
    fs_backend::attach_rewind(&mut details, file_rewind);
    Ok(ToolExecutionOutput::text_with_details(text, details))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_harness_edit_arguments() {
        assert!(parse_args(&json!({
            "file_path": "a",
            "old_string": "x",
            "new_string": "y"
        }))
        .is_ok());
        assert!(parse_args(&json!({
            "path": "a",
            "oldText": "x",
            "newText": "y"
        }))
        .is_err());
        assert!(parse_args(&json!({
            "file_path": "a",
            "old_string": "x",
            "new_string": "x"
        }))
        .is_err());
    }
}
