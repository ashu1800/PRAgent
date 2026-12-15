use async_trait::async_trait;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::AppResult;
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::session::file_rewind::{lock_file_mutation, FileRewindRecorder};
use crate::tools::{
    build_structured_diff, format_display_path, resolve_tool_path, resolve_workspace_write_path,
    AgentTool, ToolContext, ToolExecutionOutput,
};

const MAX_EDIT_FILE_BYTES: u64 = 10 * 1024 * 1024; // 10 MB

pub struct EditTool;

struct EditSpec<'a> {
    old_text: &'a str,
    new_text: &'a str,
    replace_all: bool,
    start_line: Option<usize>,
}

fn parse_start_line(args: &serde_json::Value, replace_all: bool) -> Result<Option<usize>, String> {
    let Some(value) = args.get("startLine") else {
        return Ok(None);
    };
    if replace_all {
        return Err("`startLine` cannot be combined with `replaceAll: true`.".into());
    }
    value
        .as_u64()
        .and_then(|line| usize::try_from(line).ok())
        .filter(|&line| line > 0)
        .map(Some)
        .ok_or_else(|| "`startLine` must be a positive integer.".into())
}

fn parse_replace_all(args: &serde_json::Value) -> Result<bool, String> {
    match args.get("replaceAll").or_else(|| args.get("replace_all")) {
        None | Some(serde_json::Value::Null) => Ok(false),
        Some(serde_json::Value::Bool(value)) => Ok(*value),
        Some(_) => Err("`replaceAll` must be a boolean.".into()),
    }
}

fn parse_edit_specs(args: &serde_json::Value) -> Result<Vec<EditSpec<'_>>, String> {
    if let Some(edits_val) = args.get("edits") {
        if args.get("oldText").is_some() || args.get("newText").is_some() {
            return Err(
                "Pass either top-level `oldText`/`newText` or `edits` array, not both.".to_string(),
            );
        }
        if args.get("startLine").is_some() {
            return Err("Set `startLine` inside each `edits` item that needs it.".into());
        }
        let arr = edits_val
            .as_array()
            .ok_or_else(|| "Parameter `edits` must be an array of edit objects.".to_string())?;
        if arr.is_empty() {
            return Err("Parameter `edits` must not be empty.".to_string());
        }
        let mut specs = Vec::with_capacity(arr.len());
        for (idx, item) in arr.iter().enumerate() {
            let step = idx + 1;
            let old_text = item
                .get("oldText")
                .and_then(|v| v.as_str())
                .ok_or_else(|| format!("Edit #{step} is missing required parameter: oldText"))?;
            let new_text = item
                .get("newText")
                .and_then(|v| v.as_str())
                .ok_or_else(|| format!("Edit #{step} is missing required parameter: newText"))?;
            if old_text.is_empty() {
                return Err(format!(
                    "Edit #{step} parameter 'oldText' must not be empty."
                ));
            }
            let replace_all =
                parse_replace_all(item).map_err(|msg| format!("Edit #{step} failed: {msg}"))?;
            let start_line = parse_start_line(item, replace_all)
                .map_err(|msg| format!("Edit #{step} failed: {msg}"))?;
            specs.push(EditSpec {
                old_text,
                new_text,
                replace_all,
                start_line,
            });
        }
        return Ok(specs);
    }

    let old_text = args
        .get("oldText")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing required parameter: oldText".to_string())?;
    let new_text = args
        .get("newText")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing required parameter: newText".to_string())?;
    if old_text.is_empty() {
        return Err("Parameter 'oldText' must not be empty.".to_string());
    }
    let replace_all = parse_replace_all(args)?;
    Ok(vec![EditSpec {
        old_text,
        new_text,
        replace_all,
        start_line: parse_start_line(args, replace_all)?,
    }])
}

fn locate_matches(
    raw_path: &str,
    content_lf: &str,
    old_lf: &str,
    spec: &EditSpec<'_>,
) -> Result<Vec<(usize, usize)>, String> {
    if let Some(line) = spec.start_line {
        let line_start = if line == 1 {
            Some(0)
        } else {
            content_lf
                .match_indices('\n')
                .nth(line - 2)
                .map(|(i, _)| i + 1)
        };
        if let Some(start) = line_start {
            let tail = &content_lf[start..];
            let line_len = tail.find('\n').map_or(tail.len(), |i| i + 1);
            let mut matches = tail
                .match_indices(old_lf)
                .take_while(|&(i, _)| i < line_len);
            if let Some((offset, matched)) = matches.next() {
                if matches.next().is_some() {
                    let matches = content_lf
                        .match_indices(old_lf)
                        .map(|(start, matched)| (start, start + matched.len()))
                        .collect::<Vec<_>>();
                    return Err(format_location_diagnostic(
                        content_lf,
                        &matches,
                        format!(
                            "Multiple exact matches start on requested line {line} in {raw_path}"
                        ),
                    ));
                }
                return Ok(vec![(start + offset, start + offset + matched.len())]);
            }
        }

        // Line numbers can become stale after earlier edits. Recover only when the exact
        // text occurs once in the entire current buffer; ambiguity is never guessed.
        let exact_matches: Vec<(usize, usize)> = content_lf
            .match_indices(old_lf)
            .map(|(start, matched)| (start, start + matched.len()))
            .collect();
        if exact_matches.len() == 1 {
            return Ok(exact_matches);
        }
        if exact_matches.len() > 1 {
            return Err(format_location_diagnostic(
                content_lf,
                &exact_matches,
                format!(
                    "No exact match starts on requested line {line} in {raw_path}; the text occurs {} times",
                    exact_matches.len()
                ),
            ));
        }
        return Err(format!("No exact match starts on line {line} in {raw_path}, and the text has no unique exact match elsewhere. Read the current file and update `oldText`/`startLine`."));
    }

    let exact_matches: Vec<(usize, usize)> = content_lf
        .match_indices(old_lf)
        .map(|(start, m)| (start, start + m.len()))
        .collect();

    if !exact_matches.is_empty() {
        if exact_matches.len() > 1 && !spec.replace_all {
            let line_list = format_match_line_numbers(content_lf, &exact_matches);
            return Err(format!(
                "Found {} occurrences of the text in {raw_path} (at {line_list}). Include more surrounding text, set `startLine` to select a line, or set `replaceAll: true` to edit every occurrence.",
                exact_matches.len()
            ));
        }
        return Ok(exact_matches);
    }

    let fuzzy = find_fuzzy_line_matches(content_lf, old_lf);
    if fuzzy.is_empty() {
        return Err(build_not_found_diagnostic(raw_path, content_lf, old_lf));
    }
    if fuzzy.len() > 1 && !spec.replace_all {
        let line_list = format_match_line_numbers(content_lf, &fuzzy);
        return Err(format!(
            "Found {} fuzzy occurrences of the text in {raw_path} (at {line_list}). Read the exact text and use `startLine`, include more surrounding text, or set `replaceAll: true` to edit every occurrence.",
            fuzzy.len()
        ));
    }
    Ok(fuzzy)
}

#[async_trait]
impl AgentTool for EditTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "edit".to_string(),
            description: "Edit a file with exact text replacements. Always pass an `edits` array, even for one change; omit `<line>| ` prefixes from `read` output. Each item requires `oldText` and `newText`. Prefer a distinctive, sufficiently long `oldText`; use `startLine` only as a preferred 1-based hint because earlier edits may shift line numbers. If the requested line misses, the tool falls back only when the exact text has one unique match in the current file; ambiguous matches are never guessed. In a batch, each step sees earlier steps' changes; any failure leaves the entire file unchanged. Preserve BOM and CRLF/LF line endings. Prefer `edit` over `write` for modifying parts of an existing file.".to_string(),
            parameters: json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "path": { "type": "string", "description": "Path to the file to edit (relative to workspace root, or absolute)" },
                    "edits": {
                        "type": "array",
                        "description": "Required array of atomic replacements; use a one-item array for one replacement",
                        "items": {
                            "type": "object",
                            "additionalProperties": false,
                            "properties": {
                                "oldText": { "type": "string", "description": "Exact text to find and replace (without line-number prefixes)" },
                                "newText": { "type": "string", "description": "Replacement text" },
                                "startLine": { "type": "integer", "minimum": 1, "description": "Preferred match line; the tool falls back only to a unique exact match elsewhere. In a batch, earlier edits may shift lines. Never used to guess between multiple matches." },
                                "replaceAll": { "type": "boolean", "description": "Replace all occurrences of oldText (default: false)" }
                            },
                            "required": ["oldText", "newText"]
                        }
                    }
                },
                "required": ["path", "edits"]
            }),
        }
    }

    async fn execute(
        &self,
        args: serde_json::Value,
        ctx: &ToolContext,
        _cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        let raw_path = args
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if raw_path.is_empty() {
            return Ok(err_output("Missing required parameter: path"));
        }
        let specs = match parse_edit_specs(&args) {
            Ok(specs) => specs,
            Err(msg) => return Ok(err_output(&msg)),
        };

        let lock_target = resolve_tool_path(&ctx.cwd, raw_path);
        let _mutation = lock_file_mutation(&lock_target).await;
        let resolved = match resolve_workspace_write_path(ctx, raw_path) {
            Ok(p) => p,
            Err(e) => return Ok(err_output(&e.to_string())),
        };
        if !resolved.exists() {
            return Ok(err_output(&format!(
                "File not found: {}",
                format_display_path(&resolved)
            )));
        }
        if resolved.is_dir() {
            return Ok(err_output(&format!(
                "Path is a directory, not a file: {}",
                format_display_path(&resolved)
            )));
        }
        let meta = tokio::fs::metadata(&resolved).await?;
        if meta.len() > MAX_EDIT_FILE_BYTES {
            return Ok(err_output(&format!(
                "File too large for edit tool ({} bytes > {} MB limit).",
                meta.len(),
                MAX_EDIT_FILE_BYTES / (1024 * 1024)
            )));
        }

        let raw_bytes = tokio::fs::read(&resolved).await?;
        let raw_content = match String::from_utf8(raw_bytes) {
            Ok(text) => text,
            Err(err) => {
                // Never silently re-encode: rewriting a GBK/UTF-16 file as UTF-8 would
                // corrupt every other consumer of that file.
                let display = format_display_path(&resolved);
                let hint = match crate::text_encoding::decode_text(err.as_bytes()) {
                    Some(decoded) if !decoded.is_utf8() => {
                        let encoding = decoded.encoding.to_uppercase();
                        format!(
                            "File is not UTF-8 text (detected {encoding}): {display}. The edit tool only writes UTF-8; convert it first, e.g. `iconv -f {encoding} -t UTF-8 \"{display}\" > \"{display}.tmp\" && mv \"{display}.tmp\" \"{display}\"`."
                        )
                    }
                    _ => format!(
                        "File is not valid UTF-8 text (it looks binary): {display}. Use `bash` to inspect the raw bytes."
                    ),
                };
                return Ok(err_output(&hint));
            }
        };
        let (has_bom, without_bom) = match raw_content.strip_prefix('\u{FEFF}') {
            Some(s) => (true, s),
            None => (false, raw_content.as_str()),
        };

        let is_crlf = detect_crlf(without_bom);
        let (content_lf, lf_to_raw) = normalize_lf_with_map(without_bom);

        // 先尝试将所有替换直接映射到原始 content_lf 且校验互不重叠，
        // 这样可以精确保留混合换行符文件中未改动片段的原始换行风格。
        let mut disjoint_spans: Vec<(usize, usize, String)> = Vec::new();
        // Anchored batches use line numbers from the text produced by preceding edits.
        let needs_sequential =
            specs.len() > 1 && specs.iter().any(|spec| spec.start_line.is_some());
        let mut disjoint_ok = !needs_sequential;
        let mut total_replacements = 0usize;
        for spec in specs.iter().filter(|_| !needs_sequential) {
            let old_lf = spec.old_text.replace("\r\n", "\n");
            let new_lf = spec.new_text.replace("\r\n", "\n");
            match locate_matches(raw_path, &content_lf, &old_lf, spec) {
                Ok(found) => {
                    total_replacements += found.len();
                    for (start, end) in found {
                        disjoint_spans.push((start, end, new_lf.clone()));
                    }
                }
                Err(msg) => {
                    if specs.len() == 1 {
                        return Ok(location_err_output(raw_path, &msg));
                    }
                    disjoint_ok = false;
                    break;
                }
            }
        }

        if disjoint_ok && specs.len() > 1 {
            disjoint_spans.sort_by_key(|(start, end, _)| (*start, *end));
            for pair in disjoint_spans.windows(2) {
                if pair[0].1 > pair[1].0 {
                    disjoint_ok = false;
                    break;
                }
            }
        }

        let (updated_lf, final_text, replacement_count) = if disjoint_ok {
            let mut updated_lf = String::with_capacity(content_lf.len() + 64);
            let mut cursor_lf = 0usize;
            for (m_start, m_end, new_lf) in &disjoint_spans {
                updated_lf.push_str(&content_lf[cursor_lf..*m_start]);
                updated_lf.push_str(new_lf);
                cursor_lf = *m_end;
            }
            updated_lf.push_str(&content_lf[cursor_lf..]);

            let mut final_text = String::with_capacity(without_bom.len() + 64);
            if has_bom {
                final_text.push('\u{FEFF}');
            }
            let mut cursor_raw = 0usize;
            for (m_start, m_end, new_lf) in &disjoint_spans {
                let raw_start = lf_to_raw[*m_start];
                let raw_end = lf_to_raw[*m_end];
                final_text.push_str(&without_bom[cursor_raw..raw_start]);
                let use_crlf_for_insert =
                    insert_uses_crlf(without_bom, raw_start, raw_end, is_crlf);
                if use_crlf_for_insert {
                    final_text.push_str(&new_lf.replace('\n', "\r\n"));
                } else {
                    final_text.push_str(new_lf);
                }
                cursor_raw = raw_end;
            }
            final_text.push_str(&without_bom[cursor_raw..]);
            (updated_lf, final_text, total_replacements)
        } else {
            // Resolve each step against the previous step's text and keep its original line endings.
            let mut rolling = without_bom.to_string();
            let mut seq_count = 0usize;
            for (idx, spec) in specs.iter().enumerate() {
                let old_lf = spec.old_text.replace("\r\n", "\n");
                let new_lf = spec.new_text.replace("\r\n", "\n");
                let (rolling_lf, rolling_map) = normalize_lf_with_map(&rolling);
                let found = match locate_matches(raw_path, &rolling_lf, &old_lf, spec) {
                    Ok(m) => m,
                    Err(msg) => {
                        let step = idx + 1;
                        let count = specs.len();
                        return Ok(location_err_output(
                            raw_path,
                            &format!(
                                "Edit #{step} of {count} failed. No edits were written. {msg}"
                            ),
                        ));
                    }
                };
                seq_count += found.len();
                let rolling_crlf = detect_crlf(&rolling);
                let new_crlf = new_lf.replace('\n', "\r\n");
                let mut next = String::with_capacity(rolling.len());
                let mut cursor = 0;
                for (start, end) in found {
                    let raw_start = rolling_map[start];
                    let raw_end = rolling_map[end];
                    next.push_str(&rolling[cursor..raw_start]);
                    next.push_str(
                        if insert_uses_crlf(&rolling, raw_start, raw_end, rolling_crlf) {
                            &new_crlf
                        } else {
                            &new_lf
                        },
                    );
                    cursor = raw_end;
                }
                next.push_str(&rolling[cursor..]);
                rolling = next;
            }
            let updated_lf = rolling.replace("\r\n", "\n");
            if has_bom {
                rolling.insert(0, '\u{FEFF}');
            }
            (updated_lf, rolling, seq_count)
        };

        if updated_lf == content_lf {
            return Ok(ToolExecutionOutput {
                content: vec![ToolResultContentPart::Text {
                    text: format!(
                        "No changes needed in {raw_path}; replacement produced identical content."
                    ),
                }],
                is_error: false,
                details: Some(json!({
                    "path": raw_path,
                    "diff": "",
                    "hunks": [],
                    "addedLines": 0,
                    "removedLines": 0,
                    "firstChangedLine": null,
                    "replacements": replacement_count,
                    "fileUnchanged": true,
                })),
            });
        }

        let (diff, hunks, added, removed, first_changed) =
            build_structured_diff(&content_lf, &updated_lf);

        let pending = ctx.file_rewind.as_ref().and_then(|_| {
            FileRewindRecorder::capture(&ctx.cwd, &resolved, Some(&raw_content), &final_text)
        });
        crate::config::write_file_atomic(&resolved, final_text.as_bytes())?;
        let checkpoint = ctx
            .file_rewind
            .as_ref()
            .zip(pending)
            .and_then(|(recorder, pending)| recorder.finish(&ctx.cwd, pending, &final_text));

        let line_hint = first_changed
            .map(|l| format!(", starting around line {l}"))
            .unwrap_or_default();
        let summary_msg = if replacement_count > 1 {
            format!(
                "Successfully replaced {replacement_count} occurrences in {raw_path} (+{added} -{removed}{line_hint})."
            )
        } else {
            format!("Successfully replaced text in {raw_path} (+{added} -{removed}{line_hint}).")
        };

        Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text { text: summary_msg }],
            is_error: false,
            details: Some(json!({
                "path": raw_path,
                "diff": diff,
                "hunks": hunks,
                "addedLines": added,
                "removedLines": removed,
                "firstChangedLine": first_changed,
                "replacements": replacement_count,
                "fileRewindId": checkpoint.as_ref().map(|(id, _)| id),
                "recordedPath": checkpoint.as_ref().map(|(_, path)| path),
            })),
        })
    }
}

fn normalize_lf_with_map(raw: &str) -> (String, Vec<usize>) {
    let bytes = raw.as_bytes();
    let mut lf = String::with_capacity(raw.len());
    let mut map = Vec::with_capacity(raw.len() + 1);
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
            map.push(i);
            lf.push('\n');
            i += 2;
        } else {
            let ch = raw[i..].chars().next().unwrap();
            let ch_len = ch.len_utf8();
            for offset in 0..ch_len {
                map.push(i + offset);
            }
            lf.push(ch);
            i += ch_len;
        }
    }
    map.push(bytes.len());
    (lf, map)
}

pub(crate) fn detect_crlf(text: &str) -> bool {
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count();
    crlf > 0 && crlf * 2 >= lf
}

/// Decides the line ending for the replacement text. A single-line match carries no
/// newline of its own, so infer it from the line ending immediately after the match
/// (or before it at EOF) instead of the file-wide majority, which would otherwise
/// gradually homogenise mixed-ending files. `raw[raw_start..raw_end]` is the matched slice.
fn insert_uses_crlf(raw: &str, raw_start: usize, raw_end: usize, is_crlf: bool) -> bool {
    let matched = &raw[raw_start..raw_end];
    if matched.contains("\r\n") {
        return true;
    }
    if matched.contains('\n') {
        return false;
    }
    let after = &raw[raw_end..];
    if after.starts_with("\r\n") {
        return true;
    }
    if after.starts_with('\n') {
        return false;
    }
    let before = &raw[..raw_start];
    if before.ends_with("\r\n") {
        return true;
    }
    is_crlf
}

fn normalize_fuzzy_line(line: &str) -> String {
    line.trim_end()
        .replace(['\u{2018}', '\u{2019}'], "'")
        .replace(['\u{201C}', '\u{201D}'], "\"")
        .replace(['\u{2013}', '\u{2014}'], "-")
}

fn find_fuzzy_line_matches(content: &str, needle: &str) -> Vec<(usize, usize)> {
    let hay_lines: Vec<&str> = content.split('\n').collect();
    let needle_lines: Vec<String> = needle.split('\n').map(normalize_fuzzy_line).collect();
    if needle_lines.is_empty() || hay_lines.len() < needle_lines.len() {
        return Vec::new();
    }
    let hay_norm: Vec<String> = hay_lines.iter().map(|l| normalize_fuzzy_line(l)).collect();

    // Compute byte offset of each line in content
    let mut line_starts = Vec::with_capacity(hay_lines.len());
    let mut offset = 0usize;
    for line in &hay_lines {
        line_starts.push(offset);
        offset += line.len() + 1;
    }

    let mut matches = Vec::new();
    for i in 0..=hay_lines.len() - needle_lines.len() {
        let all_match = needle_lines
            .iter()
            .enumerate()
            .all(|(j, nl)| &hay_norm[i + j] == nl);
        if all_match {
            let start = line_starts[i];
            let last_idx = i + needle_lines.len() - 1;
            let end = line_starts[last_idx] + hay_lines[last_idx].len();
            matches.push((start, end));
        }
    }
    matches
}

fn format_match_line_numbers(content_lf: &str, matches: &[(usize, usize)]) -> String {
    let mut parts: Vec<String> = matches
        .iter()
        .take(8)
        .map(|&(start, _)| {
            let line = content_lf[..start].bytes().filter(|&b| b == b'\n').count() + 1;
            format!("line {line}")
        })
        .collect();
    if matches.len() > 8 {
        parts.push(format!("... (+{} more)", matches.len() - 8));
    }
    parts.join(", ")
}

fn format_location_diagnostic(
    content_lf: &str,
    matches: &[(usize, usize)],
    summary: String,
) -> String {
    let line_numbers = format_match_line_numbers(content_lf, matches);
    let snippets = matches
        .iter()
        .take(3)
        .map(|&(start, end)| {
            let line = content_lf[..start].bytes().filter(|&b| b == b'\n').count() + 1;
            let line_start = content_lf[..start].rfind('\n').map_or(0, |idx| idx + 1);
            let line_end = content_lf[end..]
                .find('\n')
                .map_or(content_lf.len(), |offset| end + offset);
            format!("line {line}: {}", content_lf[line_start..line_end].trim())
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!("{summary} (candidates: {line_numbers}). Include more surrounding text in `oldText` or refresh the file before retrying.\n{snippets}")
}

fn looks_like_read_line_prefix(line: &str) -> bool {
    let trimmed = line.trim_start();
    let mut digits = 0usize;
    for b in trimmed.bytes() {
        if b.is_ascii_digit() {
            digits += 1;
        } else {
            return digits > 0 && b == b'|';
        }
    }
    false
}

fn build_not_found_diagnostic(raw_path: &str, content_lf: &str, old_lf: &str) -> String {
    let non_empty: Vec<&str> = old_lf.lines().filter(|l| !l.trim().is_empty()).collect();
    if !non_empty.is_empty()
        && non_empty
            .iter()
            .take(3)
            .all(|l| looks_like_read_line_prefix(l))
    {
        return format!(
            "Could not find the exact text in {raw_path}. It looks like `oldText` includes `<line>| ` prefixes from `read`; remove those line-number prefixes and pass the raw file text."
        );
    }

    let anchor = non_empty
        .iter()
        .copied()
        .max_by_key(|l| l.trim().len())
        .map(str::trim)
        .unwrap_or("");
    if anchor.len() >= 4 {
        let lines: Vec<&str> = content_lf.split('\n').collect();
        if let Some(hit_idx) = lines.iter().position(|l| l.trim().contains(anchor)) {
            let start = hit_idx.saturating_sub(2);
            let end = (hit_idx + 4).min(lines.len().saturating_sub(1));
            let snippet = (start..=end)
                .map(|idx| format!("{}| {}", idx + 1, lines[idx]))
                .collect::<Vec<_>>()
                .join("\n");
            return format!(
                "Could not find the exact text in {raw_path} (whitespace/newlines must match). Closest match around line {}:\n```text\n{snippet}\n```",
                hit_idx + 1
            );
        }
    }

    format!(
        "Could not find the exact text in {raw_path}. The oldText must match exactly including whitespace and newlines."
    )
}

fn err_output(msg: &str) -> ToolExecutionOutput {
    ToolExecutionOutput::error(msg)
}

fn location_err_output(path: &str, msg: &str) -> ToolExecutionOutput {
    ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text {
            text: msg.to_string(),
        }],
        is_error: true,
        details: Some(json!({ "editLocationFailure": true, "path": path })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_line_match_inherits_adjacent_line_ending_not_file_majority() {
        // Majority is CRLF; the matched LF line sits between two CRLF lines.
        let raw = "a\r\nb\ncc\r\n";
        let (content_lf, lf_to_raw) = normalize_lf_with_map(raw);
        let is_crlf = detect_crlf(raw);
        assert!(
            is_crlf,
            "fixture must be CRLF-majority for the test to mean anything"
        );

        let m_start = content_lf.find("b\ncc").unwrap();
        let (m_start, m_end) = (m_start, m_start + "b\ncc".len());
        // Multi-line match containing "\n" (no "\r\n") -> LF, unchanged behaviour.
        assert!(!insert_uses_crlf(
            raw,
            lf_to_raw[m_start],
            lf_to_raw[m_end],
            is_crlf
        ));

        // Single-line LF match: old behaviour returned is_crlf (true); new behaviour looks ahead.
        let s = content_lf.find("b").unwrap();
        assert!(!insert_uses_crlf(
            raw,
            lf_to_raw[s],
            lf_to_raw[s + 1],
            is_crlf
        ));

        // Single-line match at EOF with no trailing newline: look behind -> CRLF.
        let s = content_lf.find("cc").unwrap();
        assert!(insert_uses_crlf(
            raw,
            lf_to_raw[s],
            lf_to_raw[s + 2],
            is_crlf
        ));
    }

    #[tokio::test]
    async fn edit_keeps_lf_ending_for_single_line_match_in_crlf_majority_file() {
        let dir = std::env::temp_dir().join(format!("pragent-edit-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("mixed.txt");
        std::fs::write(&file, "a\r\nold\ncc\r\n").unwrap();

        let ctx = ToolContext {
            cwd: dir.clone(),
            supports_image: false,
            shell_path_override: None,
            output_tx: None,
            allow_outside_workspace: false,
            strict_workspace_reads: false,
            file_rewind: None,
            jobs: None,
            web_search: None,
        };
        let out = EditTool
            .execute(
                serde_json::json!({ "path": "mixed.txt", "oldText": "old", "newText": "new" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!out.is_error);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "a\r\nnew\ncc\r\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn edit_definition_exposes_one_unambiguous_array_shape() {
        let definition = EditTool.definition();
        let schema = definition.parameters;
        assert_eq!(schema["required"], json!(["path", "edits"]));
        assert_eq!(schema["additionalProperties"], json!(false));
        let properties = schema["properties"].as_object().unwrap();
        assert!(properties.contains_key("edits"));
        assert!(!properties.contains_key("oldText"));
        assert!(!properties.contains_key("newText"));
        assert!(!properties.contains_key("startLine"));
        assert!(!properties.contains_key("replaceAll"));
        assert_eq!(
            properties["edits"]["items"]["required"],
            json!(["oldText", "newText"])
        );
    }

    #[test]
    fn stale_start_line_falls_back_only_to_one_exact_match() {
        let args = json!({"oldText": "unique target", "newText": "updated", "startLine": 1});
        let specs = parse_edit_specs(&args).unwrap();
        let spec = &specs[0];
        assert_eq!(
            locate_matches("f", "prefix\nunique target\nsuffix\n", spec.old_text, spec).unwrap(),
            [(7, 20)]
        );

        let ambiguous_args =
            json!({"oldText": "unique target", "newText": "updated", "startLine": 2});
        let ambiguous_specs = parse_edit_specs(&ambiguous_args).unwrap();
        let ambiguous_spec = &ambiguous_specs[0];
        let ambiguous = locate_matches(
            "f",
            "unique target\nother\nunique target\n",
            ambiguous_spec.old_text,
            ambiguous_spec,
        )
        .unwrap_err();
        assert!(ambiguous.contains("candidates: line 1, line 3"));
        assert!(ambiguous.contains("line 1: unique target"));
        assert!(ambiguous.contains("line 3: unique target"));

        let missing = locate_matches("f", "different text\n", spec.old_text, spec).unwrap_err();
        assert!(missing.contains("no unique exact match elsewhere"));
    }

    #[tokio::test]
    async fn batch_stale_line_falls_back_without_partial_write() {
        let dir =
            std::env::temp_dir().join(format!("pragent-edit-fallback-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("batch.txt");
        let original = "heading\nunique target\ntail\n";
        std::fs::write(&file, original).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let out = EditTool
            .execute(
                json!({
                    "path": "batch.txt",
                    "edits": [
                        { "oldText": "heading", "newText": "heading\ninserted" },
                        { "oldText": "unique target", "newText": "updated", "startLine": 2 }
                    ]
                }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!out.is_error);
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "heading\ninserted\nupdated\ntail\n"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn ambiguous_line_fallback_reports_candidates_and_keeps_batch_atomic() {
        let dir =
            std::env::temp_dir().join(format!("pragent-edit-ambiguous-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("batch.txt");
        let original = "heading\nrepeat\nrepeat\n";
        std::fs::write(&file, original).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let out = EditTool
            .execute(
                json!({
                    "path": "batch.txt",
                    "edits": [
                        { "oldText": "heading", "newText": "changed" },
                        { "oldText": "repeat", "newText": "done", "startLine": 9 }
                    ]
                }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(out.is_error);
        assert!(
            matches!(&out.content[0], ToolResultContentPart::Text { text } if text.contains("candidates: line 2, line 3"))
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), original);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn start_line_requires_a_unique_exact_match_on_the_given_line() {
        let args = json!({"oldText": "foo", "newText": "bar", "startLine": 2});
        let specs = parse_edit_specs(&args).unwrap();
        let spec = &specs[0];
        assert_eq!(
            locate_matches("f", "foo\nfoo\n", spec.old_text, spec).unwrap(),
            [(4, 7)]
        );
        assert!(locate_matches("f", "foo\nfoo foo\n", spec.old_text, spec).is_err());
        assert_eq!(
            locate_matches("f", "foo\nother\n", spec.old_text, spec).unwrap(),
            [(0, 3)]
        );
        assert!(
            parse_edit_specs(&json!({"oldText": "foo", "newText": "bar", "startLine": 0})).is_err()
        );
        assert!(parse_edit_specs(
            &json!({"oldText": "foo", "newText": "bar", "startLine": 2, "replaceAll": true})
        )
        .is_err());
    }

    #[tokio::test]
    async fn batch_start_lines_select_exact_matches_and_follow_earlier_edits() {
        let dir = std::env::temp_dir().join(format!("pragent-edit-lines-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("batch.txt");
        let original = "\u{FEFF}heading\r\n  return (\nseparator\r\n  return (\r\n";
        std::fs::write(&file, original).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };

        let mut args = json!({
            "path": "batch.txt",
            "edits": [
                { "oldText": "heading", "newText": "heading\nsubheading" },
                { "oldText": "  return (", "newText": "  selected (", "startLine": 4 }
            ]
        });
        let failure = EditTool
            .execute(args.clone(), &ctx, CancellationToken::new())
            .await
            .unwrap();
        assert!(failure.is_error);
        assert!(
            matches!(&failure.content[0], ToolResultContentPart::Text { text } if text.contains("Edit #2 of 2 failed") && text.contains("line 4"))
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), original);

        args["edits"][1]["startLine"] = json!(5);
        let success = EditTool
            .execute(args, &ctx, CancellationToken::new())
            .await
            .unwrap();
        assert!(!success.is_error);
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "\u{FEFF}heading\r\nsubheading\r\n  return (\nseparator\r\n  selected (\r\n"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn edit_applies_batch_edits_atomically_and_rolls_back_on_error() {
        let dir = std::env::temp_dir().join(format!("pragent-edit-batch-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("batch.txt");
        std::fs::write(&file, "line1\r\nline2\r\nline3\r\nline4\r\n").unwrap();

        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };

        // Failure in second edit must leave the file untouched.
        let fail = EditTool
            .execute(
                serde_json::json!({
                    "path": "batch.txt",
                    "edits": [
                        { "oldText": "line1", "newText": "LINE1" },
                        { "oldText": "nonexistent", "newText": "X" }
                    ]
                }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(fail.is_error);
        assert!(
            matches!(&fail.content[0], ToolResultContentPart::Text { text } if text.contains("Edit #2 of 2 failed. No edits were written."))
        );
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "line1\r\nline2\r\nline3\r\nline4\r\n"
        );

        // Disjoint batch succeeds in one write and preserves CRLF.
        let ok = EditTool
            .execute(
                serde_json::json!({
                    "path": "batch.txt",
                    "edits": [
                        { "oldText": "line4", "newText": "LINE4" },
                        { "oldText": "line1", "newText": "LINE1" }
                    ]
                }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!ok.is_error);
        assert_eq!(ok.details.as_ref().unwrap()["replacements"], 2);
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "LINE1\r\nline2\r\nline3\r\nLINE4\r\n"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_wrong_type_for_replace_all() {
        assert!(parse_edit_specs(&json!({
            "path": "a",
            "edits": [{"oldText": "old", "newText": "new", "replaceAll": "true"}]
        }))
        .is_err());
        assert!(parse_edit_specs(&json!({
            "path": "a",
            "oldText": "old",
            "newText": "new",
            "replaceAll": 1
        }))
        .is_err());
    }

    #[tokio::test]
    async fn replacing_text_with_itself_succeeds_without_writing() {
        let dir = std::env::temp_dir().join(format!("pragent-edit-noop-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("same.txt");
        std::fs::write(&file, "same content\n").unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };

        let out = EditTool
            .execute(
                json!({"path":"same.txt", "edits":[{"oldText":"same content", "newText":"same content"}]}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!out.is_error, "a no-op replacement is a successful edit");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "same content\n");

        std::fs::remove_dir_all(dir).unwrap();
    }
}
