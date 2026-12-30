use std::borrow::Cow;

use async_trait::async_trait;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::{
    format_display_path, run_file_mutation, AgentTool, ToolContext, ToolExecutionOutput,
};

use super::fs_backend;

pub struct EditTool;

#[derive(Debug, Clone)]
struct EditHunk<'a> {
    old_string: &'a str,
    new_string: &'a str,
    replace_all: bool,
}

#[derive(Debug, Clone)]
struct EditError {
    message: String,
    kind: &'static str,
    recoverable: bool,
}

impl EditError {
    fn hard(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: "edit_invalid",
            recoverable: false,
        }
    }

    fn miss(kind: &'static str, message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind,
            recoverable: true,
        }
    }

    fn into_output(self) -> ToolExecutionOutput {
        if self.recoverable {
            tracing::debug!(
                target: "pragent::tool_errors",
                tool = "edit",
                outcome = self.kind,
                "Recoverable edit miss"
            );
            ToolExecutionOutput {
                content: vec![ToolResultContentPart::Text { text: self.message }],
                is_error: true,
                details: Some(json!({
                    "recoverableMiss": true,
                    "errorKind": self.kind,
                })),
            }
        } else {
            ToolExecutionOutput::error(self.message)
        }
    }
}

fn parse_hunk_fields<'a>(
    obj: &'a serde_json::Value,
    allowed_keys: &[&str],
) -> Result<EditHunk<'a>, EditError> {
    fs_backend::validate_keys(obj, allowed_keys).map_err(EditError::hard)?;
    let old_string = obj
        .get("old_string")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| EditError::hard("old_string must be a string"))?;
    if old_string.is_empty() {
        return Err(EditError::hard("old_string must be a non-empty string"));
    }
    let new_string = obj
        .get("new_string")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| EditError::hard("new_string must be a string"))?;
    if old_string == new_string {
        return Err(EditError::miss(
            "edit_noop",
            "old_string and new_string must differ (the file already matches the target text; no edit is needed).",
        ));
    }
    if new_string.contains('\0') {
        return Err(EditError::hard("new_string must not contain NUL bytes"));
    }
    if normalize_lf(old_string) == normalize_lf(new_string) {
        return Err(EditError::miss(
            "edit_noop",
            "old_string and new_string must differ beyond line endings (no edit is needed).",
        ));
    }
    let replace_all = match obj.get("replace_all") {
        None => false,
        Some(value) => value
            .as_bool()
            .ok_or_else(|| EditError::hard("replace_all must be a boolean"))?,
    };
    Ok(EditHunk {
        old_string,
        new_string,
        replace_all,
    })
}

fn parse_args(args: &serde_json::Value) -> Result<Vec<EditHunk<'_>>, EditError> {
    fs_backend::validate_keys(
        args,
        &[
            "file_path",
            "old_string",
            "new_string",
            "replace_all",
            "edits",
        ],
    )
    .map_err(EditError::hard)?;
    let file_path = args
        .get("file_path")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| EditError::hard("file_path must be a string"))?;
    if file_path.trim().is_empty() {
        return Err(EditError::hard("file_path must be a non-empty string"));
    }
    if let Some(edits_val) = args.get("edits") {
        if args.get("old_string").is_some()
            || args.get("new_string").is_some()
            || args.get("replace_all").is_some()
        {
            return Err(EditError::hard(
                "Pass either `edits` or top-level `old_string`/`new_string`, not both.",
            ));
        }
        let arr = edits_val
            .as_array()
            .ok_or_else(|| EditError::hard("`edits` must be an array"))?;
        if arr.is_empty() {
            return Err(EditError::hard("`edits` must not be empty"));
        }
        let mut hunks = Vec::with_capacity(arr.len());
        for (idx, item) in arr.iter().enumerate() {
            match parse_hunk_fields(item, &["old_string", "new_string", "replace_all"]) {
                Ok(hunk) => hunks.push(hunk),
                Err(mut err) => {
                    err.message = format!("Edit #{} of {}: {}", idx + 1, arr.len(), err.message);
                    return Err(err);
                }
            }
        }
        return Ok(hunks);
    }
    let hunk = parse_hunk_fields(
        args,
        &["file_path", "old_string", "new_string", "replace_all"],
    )?;
    Ok(vec![hunk])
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
            description: "Edit a UTF-8 text file via literal replacement. Pass `edits` for atomic multi-hunk edits in one file; include 2-3 context lines when `old_string` may repeat.".into(),
            parameters: json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "file_path": { "type": "string", "description": "Path to edit. Put `file_path` before edit text." },
                    "old_string": { "type": "string", "description": "Literal text to replace (single-hunk mode)." },
                    "new_string": { "type": "string", "description": "Replacement text (empty string deletes)." },
                    "replace_all": { "type": "boolean", "description": "Replace all matches (default false)." },
                    "edits": {
                        "type": "array",
                        "minItems": 1,
                        "description": "Atomic sequence of edits for this file (do not mix with top-level `old_string`/`new_string`).",
                        "items": {
                            "type": "object",
                            "additionalProperties": false,
                            "properties": {
                                "old_string": { "type": "string" },
                                "new_string": { "type": "string" },
                                "replace_all": { "type": "boolean" }
                            },
                            "required": ["old_string", "new_string"]
                        }
                    }
                },
                "required": ["file_path"],
                "anyOf": [
                    { "required": ["old_string", "new_string"] },
                    { "required": ["edits"] }
                ]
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
            return Ok(error.into_output());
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

fn preview_snippet(raw: &str) -> String {
    let mut snippet: String = raw.chars().take(200).collect();
    if snippet.len() < raw.len() {
        snippet.push('…');
    }
    snippet
}

fn normalize_indent_and_tail(line: &str) -> &str {
    line.trim_matches(|c| c == ' ' || c == '\t')
}

fn normalize_horizontal_ws(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut in_ws = false;
    for ch in normalize_indent_and_tail(line).chars() {
        if ch == ' ' || ch == '\t' {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(ch);
            in_ws = false;
        }
    }
    out
}

fn leading_ws(line: &str) -> &str {
    let len = line
        .bytes()
        .take_while(|&b| b == b' ' || b == b'\t')
        .count();
    &line[..len]
}

fn split_lines_with_offsets(source: &str) -> Vec<(usize, usize, &str)> {
    let mut lines = Vec::new();
    let mut start = 0usize;
    for (idx, b) in source.bytes().enumerate() {
        if b == b'\n' {
            lines.push((start, idx, &source[start..idx]));
            start = idx + 1;
        }
    }
    if start < source.len() || source.is_empty() {
        lines.push((start, source.len(), &source[start..]));
    }
    lines
}

fn reindent_replacement(new_text: &str, old_lead: &str, file_lead: &str) -> String {
    if old_lead == file_lead || new_text.is_empty() {
        return new_text.to_string();
    }
    let mut out = String::with_capacity(new_text.len() + 16);
    for (idx, chunk) in new_text.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        if chunk.is_empty() {
            continue;
        }
        if let Some(rest) = chunk.strip_prefix(old_lead) {
            out.push_str(file_lead);
            out.push_str(rest);
        } else if idx == 0 && !old_lead.is_empty() && leading_ws(chunk).is_empty() {
            out.push_str(file_lead);
            out.push_str(chunk);
        } else {
            out.push_str(chunk);
        }
    }
    out
}

type UniqueNormalizedMatch = (usize, usize, &'static str, String, String);

fn try_unique_normalized_match(
    source: &str,
    old: &str,
) -> Result<Option<UniqueNormalizedMatch>, Vec<usize>> {
    if old.contains('\r') {
        return Ok(None);
    }
    let had_trailing_nl = old.ends_with('\n');
    let old_body = if had_trailing_nl {
        &old[..old.len() - 1]
    } else {
        old
    };
    let old_lines: Vec<&str> = old_body.split('\n').collect();
    if old_lines.is_empty()
        || old_lines
            .iter()
            .all(|l| normalize_indent_and_tail(l).is_empty())
    {
        return Ok(None);
    }
    let src_lines = split_lines_with_offsets(source);
    if src_lines.len() < old_lines.len() {
        return Ok(None);
    }

    for (tier, collapse_inner) in [("indent_trimmed", false), ("horizontal_ws", true)] {
        let mut hits: Vec<(usize, usize, &str)> = Vec::new();
        let old_norm: Vec<String> = old_lines
            .iter()
            .map(|l| {
                if collapse_inner {
                    normalize_horizontal_ws(l)
                } else {
                    normalize_indent_and_tail(l).to_string()
                }
            })
            .collect();
        for start_idx in 0..=src_lines.len() - old_lines.len() {
            let mut matched = true;
            for (offset, target) in old_norm.iter().enumerate() {
                let candidate = src_lines[start_idx + offset].2;
                let ok = if collapse_inner {
                    normalize_horizontal_ws(candidate) == *target
                } else {
                    normalize_indent_and_tail(candidate) == target
                };
                if !ok {
                    matched = false;
                    break;
                }
            }
            if matched {
                let span_start = src_lines[start_idx].0;
                let last_line = src_lines[start_idx + old_lines.len() - 1];
                let span_end = if had_trailing_nl && last_line.1 < source.len() {
                    last_line.1 + 1
                } else {
                    last_line.1
                };
                hits.push((span_start, span_end, src_lines[start_idx].2));
                if hits.len() > 20 {
                    break;
                }
            }
        }
        if hits.len() == 1 {
            let (s, e, first_src_line) = hits[0];
            return Ok(Some((
                s,
                e,
                tier,
                leading_ws(old_lines[0]).to_string(),
                leading_ws(first_src_line).to_string(),
            )));
        }
        if hits.len() > 1 {
            let line_nums = hits
                .into_iter()
                .map(|(offset, _, _)| source[..offset].bytes().filter(|&b| b == b'\n').count() + 1)
                .collect();
            return Err(line_nums);
        }
    }
    Ok(None)
}

fn token_set(line: &str) -> Vec<&str> {
    line.split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|s| !s.is_empty())
        .collect()
}

fn closest_line_hints(source: &str, old: &str) -> String {
    let needle = old
        .split('\n')
        .map(normalize_indent_and_tail)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    if needle.is_empty() {
        return String::new();
    }
    let needle_norm = normalize_horizontal_ws(needle).to_lowercase();
    let needle_tokens = token_set(&needle_norm);
    let src_lines = split_lines_with_offsets(source);
    let mut scored: Vec<(usize, usize, &str)> = Vec::new();
    for (idx, (_, _, line)) in src_lines.iter().enumerate() {
        let trimmed = normalize_indent_and_tail(line);
        if trimmed.is_empty() {
            continue;
        }
        let cand_norm = normalize_horizontal_ws(trimmed).to_lowercase();
        let mut score = 0usize;
        if cand_norm == needle_norm {
            score = 1000;
        } else if cand_norm.contains(&needle_norm) || needle_norm.contains(&cand_norm) {
            score = 400;
        } else if !needle_tokens.is_empty() {
            let cand_tokens = token_set(&cand_norm);
            let shared = needle_tokens
                .iter()
                .filter(|t| cand_tokens.contains(t))
                .count();
            if shared > 0 {
                score = (shared * 300) / needle_tokens.len().max(cand_tokens.len()).max(1);
            }
        }
        if score >= 120 {
            scored.push((score, idx, line));
        }
    }
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    scored.truncate(2);
    if scored.is_empty() {
        return String::new();
    }
    let old_lead = old.split('\n').next().map(leading_ws).unwrap_or("");
    let mut hint = String::from("\nClosest matching lines in file:");
    for (_, idx, line) in scored {
        let shown: String = line.chars().take(160).collect();
        let suffix = if shown.len() < line.len() { "…" } else { "" };
        hint.push_str(&format!(
            "\n  L{}: {}{}",
            idx + 1,
            shown.replace('\t', "\\t"),
            suffix
        ));
        let line_lead = leading_ws(line);
        if line_lead.contains('\t') && old_lead.contains(' ') {
            hint.push_str("  [file uses tabs (\\t), old_string used spaces]");
        } else if !line_lead.contains('\t') && line_lead.contains(' ') && old_lead.contains('\t') {
            hint.push_str("  [file uses spaces, old_string used tabs (\\t)]");
        } else if line.contains("  ") && !needle.contains("  ") {
            hint.push_str("  [line contains multiple alignment spaces]");
        }
    }
    hint
}

fn replace_hunk(
    text: &str,
    input: &EditHunk<'_>,
    path: &std::path::Path,
) -> Result<(String, bool), EditError> {
    let source = normalize_lf(text);
    let old = normalize_lf(input.old_string);
    let new = normalize_lf(input.new_string);
    let mut matches = source
        .match_indices(old.as_ref())
        .map(|(offset, _)| offset)
        .peekable();
    let Some(first) = matches.next() else {
        if !input.replace_all {
            match try_unique_normalized_match(source.as_ref(), old.as_ref()) {
                Ok(Some((norm_start, norm_end, tier, old_lead, file_lead))) => {
                    let start = advance_raw(text.as_bytes(), 0, norm_start);
                    let end = advance_raw(text.as_bytes(), start, norm_end - norm_start);
                    let adjusted = reindent_replacement(new.as_ref(), &old_lead, &file_lead);
                    let mut result = String::with_capacity(text.len() + adjusted.len());
                    result.push_str(&text[..start]);
                    let mut replacement = adjusted.as_str();
                    if text.starts_with('\u{feff}')
                        && (start == 0 || start == '\u{feff}'.len_utf8())
                    {
                        if start == 0 {
                            result.push('\u{feff}');
                        }
                        replacement = replacement.strip_prefix('\u{feff}').unwrap_or(replacement);
                    }
                    let crlf = text[start..]
                        .find('\n')
                        .map(|pos| text[..start + pos].ends_with('\r'))
                        .unwrap_or_else(|| {
                            text[..start]
                                .rsplit_once('\n')
                                .is_some_and(|(prefix, _)| prefix.ends_with('\r'))
                        });
                    if crlf && replacement.contains('\n') {
                        result.push_str(&replacement.replace('\n', "\r\n"));
                    } else {
                        result.push_str(replacement);
                    }
                    result.push_str(&text[end..]);
                    if result == text {
                        return Err(EditError::miss(
                            "edit_noop",
                            "old_string and new_string must differ beyond line endings, whitespace, and BOM (no edit is needed).",
                        ));
                    }
                    tracing::debug!(
                        target: "pragent::tool_errors",
                        tool = "edit",
                        outcome = "fuzzy_hit",
                        tier,
                        "Unique whitespace-normalized edit applied"
                    );
                    return Ok((result, true));
                }
                Err(lines) => {
                    return Err(EditError::miss(
                        "edit_ambiguous",
                        format!(
                            "No replacement was performed. Multiple whitespace-normalized matches of old_string `{}` near lines {:?}. Provide 2-3 surrounding context lines.",
                            preview_snippet(input.old_string),
                            lines
                        ),
                    ));
                }
                Ok(None) => {}
            }
        }
        let hint = closest_line_hints(source.as_ref(), old.as_ref());
        return Err(EditError::miss(
            "edit_not_found",
            format!(
                "No replacement was performed, old_string `{}` did not appear verbatim in {}. Omit read's line numbers and check indentation/tabs.{hint}",
                preview_snippet(input.old_string),
                format_display_path(path)
            ),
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
        return Err(EditError::miss(
            "edit_ambiguous",
            format!(
                "No replacement was performed. Multiple occurrences of old_string `{}` in lines {:?} ({count} matches total). Provide more context or set replace_all to true.",
                preview_snippet(input.old_string),
                lines
            ),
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
                    return Err(EditError::hard("Use write to change the file BOM."));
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
        return Err(EditError::miss(
            "edit_noop",
            "old_string and new_string must differ beyond line endings and BOM (no edit is needed).",
        ));
    }
    Ok((result, false))
}

fn edit_file(
    args: &serde_json::Value,
    ctx: &ToolContext,
    _raw_path: &str,
    resolved: &std::path::Path,
    cancel: &CancellationToken,
) -> AppResult<ToolExecutionOutput> {
    let hunks = match parse_args(args) {
        Ok(value) => value,
        Err(error) => return Ok(error.into_output()),
    };
    if cancel.is_cancelled() {
        return Err(AppError::Aborted);
    }
    let observed = match fs_backend::read_utf8(resolved) {
        Ok(value) => value,
        Err(error) => return Ok(ToolExecutionOutput::error(error)),
    };
    let mut after = observed.text.clone();
    let mut normalized_any = false;
    let total = hunks.len();
    for (idx, hunk) in hunks.iter().enumerate() {
        match replace_hunk(&after, hunk, resolved) {
            Ok((next, used_normalized)) => {
                after = next;
                normalized_any |= used_normalized;
            }
            Err(mut error) => {
                if total > 1 {
                    error.message =
                        format!("Edit #{} of {total} failed: {}", idx + 1, error.message);
                }
                return Ok(error.into_output());
            }
        }
    }
    let file_rewind = fs_backend::commit_text(ctx, resolved, Some(&observed), &after, cancel)?;

    let display_path = format_display_path(resolved);
    let mut text = if total > 1 {
        format!("The file {display_path} has been updated successfully ({total} edits applied).")
    } else if hunks[0].replace_all {
        format!(
            "The file {display_path} has been updated. All occurrences were successfully replaced."
        )
    } else {
        format!("The file {display_path} has been updated successfully.")
    };
    if normalized_any {
        text.push_str(
            " (Matched uniquely after normalizing indentation/horizontal whitespace; preserved file line endings.)",
        );
    }
    let mut details = json!({
        "path": display_path,
        "replace_all": total == 1 && hunks[0].replace_all,
        "editCount": total,
    });
    if args.get("edits").is_some() {
        let before = normalize_lf(&observed.text);
        let after = normalize_lf(&after);
        let diff = similar::TextDiff::configure()
            .timeout(std::time::Duration::from_millis(500))
            .diff_lines(before.as_ref(), after.as_ref());
        let mut added = 0;
        let mut removed = 0;
        for op in diff.ops() {
            if op.tag() != similar::DiffTag::Equal {
                added += op.new_range().len();
                removed += op.old_range().len();
            }
        }
        details["addedLines"] = json!(added);
        details["removedLines"] = json!(removed);
    }
    if normalized_any {
        details["normalizedMatch"] = json!(true);
    }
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
        replace_hunk(
            text,
            &EditHunk {
                old_string,
                new_string,
                replace_all,
            },
            std::path::Path::new("test.txt"),
        )
        .map(|(out, _)| out)
        .map_err(|err| err.message)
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
    fn parses_single_and_atomic_multi_hunk_edit_arguments() {
        assert!(parse_args(&json!({
            "file_path": "a",
            "old_string": "x",
            "new_string": "y"
        }))
        .is_ok());
        let multi_args = json!({
            "file_path": "a",
            "edits": [
                { "old_string": "x", "new_string": "y" },
                { "old_string": "p", "new_string": "q", "replace_all": true }
            ]
        });
        let multi = parse_args(&multi_args).unwrap();
        assert_eq!(multi.len(), 2);
        assert!(multi[1].replace_all);
        assert!(parse_args(&json!({
            "file_path": "a",
            "old_string": "x",
            "new_string": "y",
            "edits": [{ "old_string": "p", "new_string": "q" }]
        }))
        .is_err());
        assert!(parse_args(&json!({ "file_path": "a", "edits": [] })).is_err());
        assert!(parse_args(&json!({
            "path": "a",
            "oldText": "x",
            "newText": "y"
        }))
        .is_err());
        let noop = parse_args(&json!({
            "file_path": "a",
            "old_string": "x",
            "new_string": "x"
        }))
        .unwrap_err();
        assert!(noop.recoverable);
        assert_eq!(noop.kind, "edit_noop");
    }

    #[test]
    fn unique_normalized_match_handles_go_tabs_and_alignment_but_rejects_ambiguity() {
        let go_src = "type Channel struct {\n\tID       uint   `json:\"id\"`\n\tProtocol string `json:\"protocol\"`\n}\n";
        let (updated, normalized) = replace_hunk(
            go_src,
            &EditHunk {
                old_string: "    Protocol string `json:\"protocol\"`",
                new_string: "    Protocol string `json:\"upstream_protocol\"`",
                replace_all: false,
            },
            std::path::Path::new("entities.go"),
        )
        .unwrap();
        assert!(normalized);
        assert!(updated.contains("\tProtocol string `json:\"upstream_protocol\"`"));

        let (aligned, aligned_norm) = replace_hunk(
            go_src,
            &EditHunk {
                old_string: "    ID uint `json:\"id\"`",
                new_string: "    ID uint64 `json:\"id\"`",
                replace_all: false,
            },
            std::path::Path::new("entities.go"),
        )
        .unwrap();
        assert!(aligned_norm);
        assert!(aligned.contains("\tID uint64 `json:\"id\"`"));

        // Multiple normalized hits must stay rejected (use indentation wider than
        // both lines so tier-1 exact substring matching finds 0 hits first).
        let dup_src = "\tfoo = 1\n    foo = 1\n";
        let err = replace_hunk(
            dup_src,
            &EditHunk {
                old_string: "      foo = 1",
                new_string: "      foo = 2",
                replace_all: false,
            },
            std::path::Path::new("dup.go"),
        )
        .unwrap_err();
        assert!(err.recoverable);
        assert_eq!(err.kind, "edit_ambiguous");
        assert!(err.message.contains("[1, 2]"), "{}", err.message);
    }

    #[test]
    fn missing_edit_returns_closest_line_and_tab_hint() {
        let go_src =
            "type Channel struct {\n\tProtocol string `gorm:\"size:32\" json:\"protocol\"`\n}\n";
        let err = replace_hunk(
            go_src,
            &EditHunk {
                old_string: "    Protocol string `gorm:\"size:64\" json:\"protocol\"`",
                new_string: "    Protocol string `json:\"proto\"`",
                replace_all: false,
            },
            std::path::Path::new("entities.go"),
        )
        .unwrap_err();
        assert!(err.recoverable);
        assert_eq!(err.kind, "edit_not_found");
        assert!(err.message.contains("L2:"), "{}", err.message);
        assert!(err.message.contains("tabs"), "{}", err.message);
    }

    #[tokio::test]
    async fn atomic_multi_hunk_edit_applies_all_or_writes_nothing() {
        let dir = std::env::temp_dir().join(format!("pragent-edit-multi-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sample.go");
        let original = "package p\n\nconst (\n\ta = 1\n\tb = 2\n)\n";
        std::fs::write(&file, original).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let cancel = CancellationToken::new();

        // Hunk #2 fails -> disk content must stay completely unchanged.
        let fail = EditTool
            .execute(
                json!({
                    "file_path": "sample.go",
                    "edits": [
                        { "old_string": "\ta = 1", "new_string": "\ta = 10" },
                        { "old_string": "\tmissing = 9", "new_string": "\tmissing = 90" }
                    ]
                }),
                &ctx,
                cancel.clone(),
            )
            .await
            .unwrap();
        assert!(fail.is_error);
        assert_eq!(
            fail.details.as_ref().unwrap()["recoverableMiss"],
            json!(true)
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), original);

        // Both hunks succeed atomically in order (even using spaces for Go tabs).
        let ok = EditTool
            .execute(
                json!({
                    "file_path": "sample.go",
                    "edits": [
                        { "old_string": "    a = 1", "new_string": "    a = 10" },
                        { "old_string": "    b = 2", "new_string": "    b = 20" },
                        { "old_string": "    b = 20", "new_string": "    b = 21" }
                    ]
                }),
                &ctx,
                cancel,
            )
            .await
            .unwrap();
        assert!(!ok.is_error);
        let details = ok.details.unwrap();
        assert_eq!(details["editCount"], 3);
        assert_eq!(details["addedLines"], 2);
        assert_eq!(details["removedLines"], 2);
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "package p\n\nconst (\n\ta = 10\n\tb = 21\n)\n"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
