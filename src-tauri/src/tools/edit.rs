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
    if new_string.contains('\0') {
        return Err("new_string must not contain NUL bytes".into());
    }
    if normalize_lf(old_string) == normalize_lf(new_string) {
        return Err("old_string and new_string must differ beyond line endings".into());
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

/// 与 read 的行分隔符一致，其他空白和单独的回车仍按字面处理。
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
                    "old_string": { "type": "string", "description": "Literal text to replace. LF and CRLF match equivalently; all other whitespace must match exactly." },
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

/// 从上一个匹配的末尾继续扫描，归一化后的每个换行在原文占一或两个字节。
fn advance_raw(bytes: &[u8], mut raw: usize, distance: usize) -> usize {
    for _ in 0..distance {
        if bytes[raw] == b'\r' && bytes.get(raw + 1) == Some(&b'\n') {
            raw += 1;
        }
        raw += 1;
    }
    raw
}

fn replace_literal(
    text: &str,
    input: &EditArgs<'_>,
    path: &std::path::Path,
) -> Result<String, String> {
    let source = normalize_lf(text);
    let old = normalize_lf(input.old_string);
    let new = normalize_lf(input.new_string);
    let mut matches = source
        .match_indices(old.as_ref())
        .map(|(offset, _)| offset)
        .peekable();
    let preview = || {
        let mut snippet: String = input.old_string.chars().take(200).collect();
        if snippet.len() < input.old_string.len() {
            snippet.push('…');
        }
        snippet
    };
    let Some(first) = matches.next() else {
        return Err(format!(
            "No replacement was performed, old_string `{}` did not appear verbatim in {}. Re-read the file and check indentation and spaces; omit read's line numbers.",
            preview(), format_display_path(path)
        ));
    };
    if !input.replace_all && matches.peek().is_some() {
        // 只显示前 20 个位置，避免每个命中都重新扫描整个前缀。
        let mut lines = Vec::new();
        let (mut line, mut cursor) = (1, 0);
        let mut offsets = std::iter::once(first).chain(matches);
        for offset in offsets.by_ref().take(20) {
            line += source[cursor..offset]
                .bytes()
                .filter(|&b| b == b'\n')
                .count();
            lines.push(line);
            cursor = offset;
        }
        let count = lines.len() + offsets.count();
        return Err(format!(
            "No replacement was performed. Multiple occurrences of old_string `{}` in lines {:?} ({count} matches total). Provide more context or set replace_all to true.",
            preview(), lines
        ));
    }

    let mut result = String::with_capacity(text.len());
    let (mut cursor, mut normalized) = (0, 0);
    let mut line_end = 0;
    let mut crlf = false;
    for offset in std::iter::once(first).chain(matches) {
        let start = advance_raw(text.as_bytes(), cursor, offset - normalized);
        let end = advance_raw(text.as_bytes(), start, old.len());
        normalized = offset + old.len();
        result.push_str(&text[cursor..start]);
        // 显式匹配首行 BOM 时仍保留文件标记；正文中的 U+FEFF 仍是字面字符。
        let mut replacement = new.as_ref();
        if text.starts_with('\u{feff}') && (start == 0 || start == '\u{feff}'.len_utf8()) {
            if start == 0 {
                if old == "\u{feff}" {
                    return Err("Use write to change the file BOM.".into());
                }
                result.push('\u{feff}');
            }
            replacement = replacement.strip_prefix('\u{feff}').unwrap_or(replacement);
        }
        // 按每处匹配所在行选择换行符；末行没有行尾时沿用前一行。
        // 缓存行尾，避免同一长行内多次替换造成重复扫描。
        if replacement.contains('\n') && start >= line_end {
            if let Some(pos) = text[start..].find('\n') {
                let lf = start + pos;
                line_end = lf + 1;
                crlf = text[..lf].ends_with('\r');
            } else {
                line_end = text.len();
                crlf = text[..start]
                    .rsplit_once('\n')
                    .is_some_and(|(prefix, _)| prefix.ends_with('\r'));
            }
        }
        if crlf {
            result.push_str(&replacement.replace('\n', "\r\n"));
        } else {
            result.push_str(replacement);
        }
        cursor = end;
    }
    result.push_str(&text[cursor..]);
    if result == text {
        return Err("old_string and new_string must differ beyond line endings and BOM".into());
    }
    Ok(result)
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
    let after = match replace_literal(&observed.text, &input, resolved) {
        Ok(value) => value,
        Err(error) => return Ok(ToolExecutionOutput::error(error)),
    };
    let file_rewind = fs_backend::commit_text(ctx, resolved, Some(&observed), &after, cancel)?;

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

    fn replace(
        text: &str,
        old_string: &str,
        new_string: &str,
        replace_all: bool,
    ) -> Result<String, String> {
        replace_literal(
            text,
            &EditArgs {
                old_string,
                new_string,
                replace_all,
            },
            std::path::Path::new("test.txt"),
        )
    }

    #[test]
    fn mixed_endings_follow_each_match_and_preserve_unicode() {
        let text = "\u{feff}甲🙂\r\n乙\n甲🙂\n乙";
        let err = replace(text, "甲🙂\n乙", "丙", false).unwrap_err();
        assert!(err.contains("[1, 3]"));
        assert_eq!(
            replace(text, "甲🙂\r\n乙", "丙\n丁", true).unwrap(),
            "\u{feff}丙\r\n丁\n丙\n丁"
        );
        assert_eq!(replace(text, "甲🙂\n", "", true).unwrap(), "\u{feff}乙\n乙");
        assert_eq!(replace("a\nb", "a\r\nb", "c\r\nd", false).unwrap(), "c\nd");
        assert!(replace("a\rb", "a\nb", "c", false).is_err());
    }

    #[test]
    fn edit_preserves_one_file_bom() {
        let text = "\u{feff}foo\r\nfoo";
        assert_eq!(
            replace(text, "\u{feff}foo", "x", false).unwrap(),
            "\u{feff}x\r\nfoo"
        );
        assert_eq!(
            replace("\u{feff}abc", "abc", "\u{feff}xyz", false).unwrap(),
            "\u{feff}xyz"
        );
        assert!(replace(text, "\u{feff}", "", false).is_err());
    }

    #[test]
    fn ambiguous_edit_diagnostics_are_bounded() {
        let err = replace(&"a\n".repeat(5000), "a", "b", false).unwrap_err();
        assert!(err.len() < 512 && err.contains("5000") && err.contains("replace_all"));
        assert!(!valid_edit_arguments(
            &json!({"file_path":"a", "old_string":"a\r\n", "new_string":"a\n"})
        ));
    }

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
