use std::borrow::Cow;
use std::io::Read;
use std::path::Path;

use async_trait::async_trait;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::{
    commit_file, editable_text, file_diff, format_display_path, run_file_mutation, AgentTool,
    ToolContext, ToolExecutionOutput,
};

pub mod snapshot;

const MAX_EDIT_FILE_BYTES: u64 = 10 * 1024 * 1024; // 10 MB

pub struct EditTool;

struct EditSpec<'a> {
    old_text: &'a str,
    new_text: &'a str,
    replace_all: bool,
    start_line: Option<usize>,
}

fn parse_start_line(args: &serde_json::Value) -> Result<Option<usize>, String> {
    let Some(value) = args.get("startLine").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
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
            let start_line =
                parse_start_line(item).map_err(|msg| format!("Edit #{step} failed: {msg}"))?;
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
        start_line: parse_start_line(args)?,
    }])
}

// 单点编辑只保留前八个候选用于诊断，同时报告真实命中数。
fn sample_matches(
    mut matches: impl Iterator<Item = (usize, usize)>,
) -> (Vec<(usize, usize)>, usize) {
    let sample: Vec<_> = matches.by_ref().take(8).collect();
    let count = sample.len() + matches.count();
    (sample, count)
}

fn locate_matches(
    raw_path: &str,
    content_lf: &str,
    old_lf: &str,
    spec: &EditSpec<'_>,
) -> Result<Vec<(usize, usize)>, String> {
    let hint = spec
        .start_line
        .and_then(|line| line_offset(content_lf, line));
    if let Some(line) = spec.start_line {
        if let Some(start) = hint {
            let tail = &content_lf[start..];
            let line_len = tail.find('\n').map_or(tail.len(), |i| i + 1);
            let mut matches = tail
                .match_indices(old_lf)
                .take_while(|&(i, _)| i < line_len);
            if let Some((offset, matched)) = matches.next() {
                if matches.next().is_some() {
                    let (matches, count) = sample_matches(
                        tail.match_indices(old_lf)
                            .take_while(|&(i, _)| i < line_len)
                            .map(|(i, m)| (start + i, start + i + m.len())),
                    );
                    return Err(format_location_diagnostic(
                        content_lf,
                        &matches,
                        count,
                        format!(
                            "Multiple exact matches start on requested line {line} in {raw_path}"
                        ),
                    ));
                }
                return Ok(vec![(start + offset, start + offset + matched.len())]);
            }
        }
    }

    let (matches, count) = sample_matches(
        content_lf
            .match_indices(old_lf)
            .map(|(start, m)| (start, start + m.len())),
    );
    if count == 1 {
        return Ok(matches);
    }
    if count > 1 {
        if let Some(line) = spec.start_line {
            return Err(format_location_diagnostic(content_lf, &matches, count, format!(
                "No exact match starts on requested line {line} in {raw_path}; the text occurs {count} times"
            )));
        }
        let line_list = format_match_line_numbers(content_lf, &matches, count);
        return Err(format!(
            "Found {count} occurrences of the text in {raw_path} (at {line_list}). Include more surrounding text, set `startLine` to select a line, or set `replaceAll: true` to edit every occurrence."
        ));
    }

    // A location hint must not disable whole-line matching. Prefer the stricter
    // tier across the entire file. Never rank ambiguous hits by distance.
    for allow_indent in [false, true] {
        let mut hinted = None;
        let candidates =
            find_fuzzy_line_matches(content_lf, old_lf, allow_indent).inspect(|&hit| {
                if Some(hit.0) == hint {
                    hinted = Some(hit);
                }
            });
        let (sample, count) = sample_matches(candidates);
        if let Some(hit) = hinted {
            return Ok(vec![hit]);
        }
        match count {
            0 => continue,
            1 => return Ok(sample),
            _ => {
                let lines = format_match_line_numbers(content_lf, &sample, count);
                return Err(format!("Found {count} fuzzy occurrences in {raw_path} (at {lines}). Include more context or specify the current `startLine`."));
            }
        }
    }
    let diagnostic = build_not_found_diagnostic(raw_path, content_lf, old_lf);
    if let Some(line) = spec.start_line {
        return Err(format!("No match starts on line {line} and there is no unique exact match elsewhere. {diagnostic}"));
    }
    Err(diagnostic)
}

fn line_offset(text: &str, line: usize) -> Option<usize> {
    match line {
        0 => None,
        1 => Some(0),
        _ => text.match_indices('\n').nth(line - 2).map(|(i, _)| i + 1),
    }
}

pub(crate) fn valid_edit_arguments(args: &serde_json::Value) -> bool {
    if args.get("revision").is_some() {
        snapshot::parse(args).is_ok()
    } else {
        parse_edit_specs(args).is_ok()
    }
}

#[async_trait]
impl AgentTool for EditTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "edit".to_string(),
            description: "Edit UTF-8 text up to 10 MiB. Pass `edits` even for one change. Copy raw text without `read` line prefixes. Exact matches take priority. A single edit can also match complete lines with trailing whitespace, typographic punctuation or a uniform indent difference. Use `startLine` to select a line among repeats. A missed hint requires a unique match. Edits run in order against the current text and commit together. Preserves UTF-8 BOM and CRLF/LF endings.".to_string(),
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
                                "startLine": { "type": "integer", "minimum": 1, "description": "For one edit, preferred 1-based match line with safe fallback to one unique match elsewhere. With replaceAll=true, only matches on or after this line are replaced. In a batch, earlier edits may shift lines." },
                                "replaceAll": { "type": "boolean", "description": "Replace every occurrence, starting at startLine if given (default false). Omit startLine for the whole file." }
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
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        run_file_mutation(args, ctx, cancel, edit_file).await
    }
}

fn edit_file(
    args: &serde_json::Value,
    ctx: &ToolContext,
    raw_path: &str,
    resolved: &Path,
    cancel: &CancellationToken,
) -> AppResult<ToolExecutionOutput> {
    let (snapshot, specs) = if let Some(store) = &ctx.edit_snapshots {
        match snapshot::parse(args) {
            Ok(batch) => (Some((store, batch)), Vec::new()),
            Err(msg) => return Ok(err_output(&msg)),
        }
    } else {
        if args.get("revision").is_some() {
            return Ok(err_output(
                "Snapshot editing is inactive. Read the current text and use exact edits.",
            ));
        }
        match parse_edit_specs(args) {
            Ok(specs) => (None, specs),
            Err(msg) => return Ok(err_output(&msg)),
        }
    };
    let meta = match std::fs::metadata(resolved) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(err_output(&format!(
                "File not found: {}",
                format_display_path(resolved)
            )))
        }
        Err(e) => return Err(e.into()),
    };
    if !meta.is_file() {
        return Ok(super::non_file_error(resolved, &meta));
    }
    if meta.len() > MAX_EDIT_FILE_BYTES {
        return Ok(err_output(&format!(
            "File too large for edit tool ({} bytes > {} MB limit).",
            meta.len(),
            MAX_EDIT_FILE_BYTES / (1024 * 1024)
        )));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize + 1);
    std::fs::File::open(resolved)?
        .take(meta.len() + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 != meta.len() {
        return Ok(err_output(
            "File changed while reading; read it again before retrying.",
        ));
    }
    let raw_content = match editable_text(bytes, resolved) {
        Ok(text) => text,
        Err(msg) => return Ok(err_output(&msg)),
    };
    // 精确替换在上一步结果上定位；快照批次始终使用原始行号。两者共用差异和提交逻辑。
    let original = raw_content.strip_prefix('\u{feff}').unwrap_or(&raw_content);
    let max_body = MAX_EDIT_FILE_BYTES as usize - (raw_content.len() - original.len());
    let (mut rolling, mut replacement_count) = if let Some((store, batch)) = snapshot {
        match batch.apply(store, resolved, &raw_content) {
            Ok((text, count)) => (Cow::Owned(text), count),
            Err(msg) => {
                return Ok(location_err_output(
                    raw_path,
                    &format!("{msg} No edits were written."),
                ))
            }
        }
    } else {
        (Cow::Borrowed(original), 0)
    };
    for (idx, spec) in specs.iter().enumerate() {
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        if spec.new_text.contains('\0') {
            return Ok(err_output("`newText` must be text without NUL bytes."));
        }
        match apply_step(raw_path, &rolling, spec, max_body) {
            Ok((text, count)) => {
                rolling = Cow::Owned(text);
                replacement_count += count;
            }
            Err(StepError::TooLarge) => {
                return Ok(err_output(
                    "Edit result exceeds the 10 MiB file size limit. No edits were written.",
                ))
            }
            Err(StepError::Location(msg)) => {
                let msg = if specs.len() == 1 {
                    msg
                } else {
                    format!(
                        "Edit #{} of {} failed. No edits were written. {msg}",
                        idx + 1,
                        specs.len()
                    )
                };
                return Ok(location_err_output(raw_path, &msg));
            }
        }
    }
    if rolling == original {
        return Ok(ToolExecutionOutput::text_with_details(
            format!("No changes needed in {raw_path}; replacement produced identical content."),
            json!({ "path": raw_path, "diff": "", "hunks": [], "addedLines": 0, "removedLines": 0,
                "firstChangedLine": null, "replacements": replacement_count, "fileUnchanged": true }),
        ));
    }
    let mut final_text = rolling.into_owned();
    if raw_content.starts_with('\u{feff}') {
        final_text.insert(0, '\u{feff}');
    }
    let diff = file_diff(&raw_content, &final_text);
    let omitted = diff.is_none();
    let (diff, hunks, added, removed, first_changed) = diff.unwrap_or_default();
    // 大块差异计算期间编辑器可能保存过文件，提交前再次比较原始字节。
    if ctx.edit_snapshots.is_some() {
        let mut current = Vec::with_capacity(raw_content.len());
        std::fs::File::open(resolved)?
            .take(raw_content.len() as u64 + 1)
            .read_to_end(&mut current)?;
        if current != raw_content.as_bytes() {
            return Ok(location_err_output(
                raw_path,
                "Stale revision: file changed before commit. No edits were written. Read it again.",
            ));
        }
    }
    let checkpoint = commit_file(ctx, resolved, Some(&raw_content), &final_text, cancel)?;
    let summary = if omitted {
        "large file; diff omitted".to_string()
    } else {
        let line_hint = first_changed
            .map(|l| format!(", starting around line {l}"))
            .unwrap_or_default();
        format!("+{added} -{removed}{line_hint}")
    };
    let summary_msg = if ctx.edit_snapshots.is_some() {
        format!("Applied {replacement_count} line edits in {raw_path} ({summary}). Read again for a new revision.")
    } else if replacement_count > 1 {
        format!("Successfully replaced {replacement_count} occurrences in {raw_path} ({summary}).")
    } else {
        format!("Successfully replaced text in {raw_path} ({summary}).")
    };
    Ok(ToolExecutionOutput::text_with_details(
        summary_msg,
        json!({
            "path": raw_path,
            "diff": diff,
            "diffOmitted": omitted,
            "hunks": hunks,
            "addedLines": added,
            "removedLines": removed,
            "firstChangedLine": first_changed,
            "replacements": replacement_count,
            "fileRewindId": checkpoint.as_ref().map(|(id, _)| id),
            "recordedPath": checkpoint.as_ref().map(|(_, path)| path),
        }),
    ))
}

pub(super) fn normalize_lf(text: &str) -> Cow<'_, str> {
    if text.contains("\r\n") {
        Cow::Owned(text.replace("\r\n", "\n"))
    } else {
        Cow::Borrowed(text)
    }
}

#[derive(Debug)]
enum StepError {
    Location(String),
    TooLarge,
}

/// `match_indices` skips matches that start inside the previous match. Check
/// only the overlapping window, keeping the total search linear in file size.
fn overlaps_exact_match(text: &str, start: usize, needle: &str, same_line_only: bool) -> bool {
    let first_len = needle.chars().next().map_or(0, char::len_utf8);
    let width = if same_line_only {
        needle.find('\n').map_or(needle.len(), |i| i + 1)
    } else {
        needle.len()
    };
    if width <= first_len {
        return false;
    }
    let stop = text.floor_char_boundary(start + needle.len() + width - 1);
    text[start + first_len..stop].contains(needle)
}

fn apply_step(
    path: &str,
    raw: &str,
    spec: &EditSpec<'_>,
    max_body: usize,
) -> Result<(String, usize), StepError> {
    let text = normalize_lf(raw);
    let old = normalize_lf(spec.old_text);
    let mut new = normalize_lf(spec.new_text);
    let identical = old == new;
    // Scope the search once. An earlier exact match must not suppress a valid
    // whole-line match in the requested section or trigger a per-hit rescan.
    let scope = if spec.replace_all {
        line_offset(&text, spec.start_line.unwrap_or(1)).unwrap_or(text.len())
    } else {
        0
    };
    let region = &text[scope..];
    let mut exact = region
        .match_indices(old.as_ref())
        .map(|(start, m)| (scope + start, scope + start + m.len()))
        .peekable();
    let mut located;
    let mut fuzzy;
    let mut selected_line = false;
    let matches: &mut dyn Iterator<Item = (usize, usize)> = if !spec.replace_all {
        let hits = locate_matches(path, &text, &old, spec).map_err(StepError::Location)?;
        let (start, end) = hits[0];
        selected_line = spec.start_line.is_some_and(|line| {
            line_offset(&text, line)
                .is_some_and(|from| from <= start && !text[from..start].contains('\n'))
        });
        let matched = &text[start..end];
        if !identical && matched != old {
            if let Some(adjusted) = reindent_replacement(matched, &old, &new, max_body)? {
                new = Cow::Owned(adjusted);
            }
        }
        located = hits.into_iter();
        &mut located
    } else if exact.peek().is_some() {
        &mut exact
    } else {
        // A bulk replacement never infers a new indentation level.
        fuzzy = find_fuzzy_line_matches(region, &old, false)
            .map(|(start, end)| (scope + start, scope + end));
        &mut fuzzy
    };
    // 按升序消费 CRLF 即可还原原文位置，无需为每个字节分配一个 usize。
    let mut breaks = raw.match_indices("\r\n").peekable();
    let mut delta = 0;
    let mut raw_offset = |pos: usize| {
        while breaks.next_if(|&(i, _)| i < pos + delta).is_some() {
            delta += 1;
        }
        pos + delta
    };
    let multiline = new.contains('\n');
    let use_crlf = multiline && detect_crlf(raw);
    let mut crlf_text = None;
    let mut next = String::with_capacity(raw.len());
    let mut cursor = 0;
    let mut count = 0;
    for (start, end) in matches {
        if &text[start..end] == old.as_ref()
            && overlaps_exact_match(&text, start, &old, selected_line)
        {
            return Err(StepError::Location("Overlapping exact matches. Include more surrounding text or specify `startLine` to select a single line.".into()));
        }
        let start = raw_offset(start);
        let end = raw_offset(end);
        if start < cursor {
            return Err(StepError::Location("Overlapping matches; use exact non-overlapping text or select one match with `startLine`.".into()));
        }
        let insert = if identical {
            &raw[start..end]
        } else if multiline && insert_uses_crlf(raw, start, end, use_crlf) {
            crlf_text
                .get_or_insert_with(|| new.replace('\n', "\r\n"))
                .as_str()
        } else {
            new.as_ref()
        };
        if next.len() + (start - cursor) + insert.len() > max_body {
            return Err(StepError::TooLarge);
        }
        next.push_str(&raw[cursor..start]);
        next.push_str(insert);
        cursor = end;
        count += 1;
    }
    if count == 0 {
        if let Some(line) = spec.start_line.filter(|_| spec.replace_all) {
            return Err(StepError::Location(format!(
                "No occurrence of the text in {path} starts on or after line {line}. Read the current file and adjust `startLine` or `oldText`."
            )));
        }
        return Err(StepError::Location(build_not_found_diagnostic(
            path, &text, &old,
        )));
    }
    if next.len() + (raw.len() - cursor) > max_body {
        return Err(StepError::TooLarge);
    }
    next.push_str(&raw[cursor..]);
    Ok((next, count))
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
    if before.ends_with('\n') {
        return before.ends_with("\r\n");
    }
    is_crlf
}

fn matching_char(ch: char) -> char {
    match ch {
        '\u{2010}'..='\u{2015}' | '\u{2212}' => '-',
        '\u{2018}'..='\u{201b}' => '\'',
        '\u{201c}'..='\u{201f}' => '"',
        '\u{00a0}' | '\u{2000}'..='\u{200a}' | '\u{202f}' | '\u{205f}' | '\u{3000}' => ' ',
        _ => ch,
    }
}

fn fuzzy_line_eq(left: &str, right: &str, allow_indent: bool) -> bool {
    let (left, right) = if allow_indent {
        (left.trim(), right.trim())
    } else {
        (left.trim_end(), right.trim_end())
    };
    left == right
        || ((!left.is_ascii() || !right.is_ascii())
            && left
                .chars()
                .map(matching_char)
                .eq(right.chars().map(matching_char)))
}

fn find_fuzzy_line_matches<'a>(
    content: &'a str,
    needle: &'a str,
    allow_indent: bool,
) -> impl Iterator<Item = (usize, usize)> + 'a {
    let mut lines = content.split_inclusive('\n');
    let mut start = 0;
    let blank = needle.trim().is_empty();
    std::iter::from_fn(move || {
        if blank {
            return None;
        }
        while let Some(first) = lines.next() {
            let from = start;
            start += first.len();
            let mut candidate = std::iter::once(first).chain(lines.clone());
            let mut end = from;
            if needle.split_inclusive('\n').all(|expected| {
                let Some(actual) = candidate.next() else {
                    return false;
                };
                // A final newline consumes exactly one delimiter and no bytes of
                // the following line. An unterminated last line cannot supply it.
                if expected.ends_with('\n') && !actual.ends_with('\n') {
                    return false;
                }
                end +=
                    actual.len() - usize::from(!expected.ends_with('\n') && actual.ends_with('\n'));
                fuzzy_line_eq(actual, expected, allow_indent)
            }) {
                return Some((from, end));
            }
        }
        None
    })
}

/// Only a common margin may change. Different nesting, or a replacement that
/// cannot be shifted by the same margin, needs an exact edit from a fresh read.
fn reindent_replacement(
    matched: &str,
    old: &str,
    new: &str,
    max_body: usize,
) -> Result<Option<String>, StepError> {
    fn indent(line: &str) -> &str {
        &line[..line.len() - line.trim_start_matches([' ', '\t']).len()]
    }
    let mismatch = || {
        StepError::Location("Inconsistent indentation. Copy `oldText` and its exact indentation from `read` and retry.".into())
    };
    let mut margin = None;
    for (actual, expected) in matched.lines().zip(old.lines()) {
        if expected.trim().is_empty() {
            continue;
        }
        let (a, b) = (indent(actual), indent(expected));
        let delta = if let Some(prefix) = a.strip_suffix(b) {
            ("", prefix)
        } else {
            (b.strip_suffix(a).ok_or_else(mismatch)?, "")
        };
        if *margin.get_or_insert(delta) != delta {
            return Err(mismatch());
        }
    }
    let Some((remove, add)) = margin else {
        return Ok(None);
    };
    if remove == add {
        return Ok(None);
    }
    let mut result = String::new();
    for line in new.split_inclusive('\n') {
        let (prefix, body) = if line.trim().is_empty() {
            ("", line)
        } else {
            (add, line.strip_prefix(remove).ok_or_else(mismatch)?)
        };
        if result.len() + prefix.len() + body.len() > max_body {
            return Err(StepError::TooLarge);
        }
        result.push_str(prefix);
        result.push_str(body);
    }
    Ok(Some(result))
}

fn format_match_line_numbers(content_lf: &str, matches: &[(usize, usize)], count: usize) -> String {
    let mut parts: Vec<String> = matches
        .iter()
        .map(|&(start, _)| {
            let line = content_lf[..start].bytes().filter(|&b| b == b'\n').count() + 1;
            format!("line {line}")
        })
        .collect();
    if count > matches.len() {
        parts.push(format!("... (+{} more)", count - matches.len()));
    }
    parts.join(", ")
}

fn format_location_diagnostic(
    content_lf: &str,
    matches: &[(usize, usize)],
    count: usize,
    summary: String,
) -> String {
    let line_numbers = format_match_line_numbers(content_lf, matches, count);
    let snippets = matches
        .iter()
        .take(3)
        .map(|&(start, end)| {
            let line = content_lf[..start].bytes().filter(|&b| b == b'\n').count() + 1;
            let line_start = content_lf[..start].rfind('\n').map_or(0, |idx| idx + 1);
            let line_end = content_lf[end..]
                .find('\n')
                .map_or(content_lf.len(), |offset| end + offset);
            format!(
                "line {line}: {}",
                super::fold_long_line(content_lf[line_start..line_end].trim(), 320)
            )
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
    let non_empty = old_lf.lines().map(str::trim).filter(|l| !l.is_empty());
    if non_empty.clone().next().is_some()
        && non_empty.clone().take(3).all(looks_like_read_line_prefix)
    {
        return format!(
            "Could not find the exact text in {raw_path}. It looks like `oldText` includes `<line>| ` prefixes from `read`; remove those line-number prefixes and pass the raw file text."
        );
    }

    let anchor = non_empty.max_by_key(|l| l.len()).unwrap_or("");
    if anchor.len() >= 4 {
        let mut lines = content_lf.split('\n');
        if let Some(hit_idx) = lines.position(|l| l.trim().contains(anchor)) {
            let start = hit_idx.saturating_sub(2);
            let snippet = content_lf
                .split('\n')
                .enumerate()
                .skip(start)
                .take(hit_idx + 5 - start)
                .map(|(idx, line)| format!("{}| {}", idx + 1, super::fold_long_line(line, 320)))
                .collect::<Vec<_>>()
                .join("\n");
            return format!(
                "Could not find the exact text in {raw_path}. Closest matching line is {}. Copy the current block without line prefixes:\n```text\n{snippet}\n```",
                hit_idx + 1
            );
        }
    }

    format!(
        "Could not find the exact text in {raw_path}. Read the current block and copy its indentation, punctuation and line breaks into `oldText`."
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
        let is_crlf = detect_crlf(raw);
        assert!(is_crlf);
        let b = raw.find('b').unwrap();
        let cc = raw.find("cc").unwrap();
        assert!(!insert_uses_crlf(raw, b, cc + 2, is_crlf));
        assert!(!insert_uses_crlf(raw, b, b + 1, is_crlf));
        assert!(insert_uses_crlf(raw, cc, cc + 2, is_crlf));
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
            edit_snapshots: None,
            jobs: None,
            web_search: None,
            computer_observation_id: None,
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

    #[test]
    fn replace_all_with_start_line_limits_matches_to_the_requested_section() {
        let args = json!({
            "oldText": "target",
            "newText": "updated",
            "startLine": 3,
            "replaceAll": true
        });
        let spec = &parse_edit_specs(&args).unwrap()[0];
        let (output, count) =
            apply_step("f", "target\nkeep\ntarget\ntarget\n", spec, 1024).unwrap();
        assert_eq!(count, 2);
        assert_eq!(output, "target\nkeep\nupdated\nupdated\n");
    }

    #[test]
    fn fuzzy_match_accepts_indentation_and_unicode_punctuation() {
        let args = json!({ "oldText": "fn main() – test", "newText": "fn main() - changed" });
        let spec = &parse_edit_specs(&args).unwrap()[0];
        let (output, count) = apply_step("f", "    fn main() — test\n", spec, 1024).unwrap();
        assert_eq!(count, 1);
        assert_eq!(output, "    fn main() - changed\n");
    }
    #[test]
    fn single_edit_rebases_only_a_uniform_margin_and_respects_line_boundaries() {
        let mut spec = EditSpec {
            old_text: "if ready:\n    work()\n",
            new_text: "if ready:\n    run()\n    done()\n",
            start_line: Some(12),
            replace_all: false,
        };
        let input = "pre\r\n    if ready:  \r\n        work()\r\nnext\n";
        assert_eq!(
            apply_step("f", input, &spec, 1024).unwrap().0,
            "pre\r\n    if ready:\r\n        run()\r\n        done()\r\nnext\n"
        );
        for bad in [
            "    if ready:  \n    work()\n",
            "    if ready:\n        work()",
            "    if ready:\n        work( )\n",
        ] {
            assert!(apply_step("f", bad, &spec, 1024).is_err());
        }
        assert!(apply_step("f", &input.repeat(2), &spec, 1024).is_err());
        spec.start_line = Some(2);
        let (text, count) = apply_step("f", &input.repeat(2), &spec, 1024).unwrap();
        assert_eq!(count, 1);
        assert!(text.ends_with(input));
        spec.replace_all = true;
        assert!(apply_step("f", input, &spec, 1024).is_err());
    }

    #[test]
    fn scoped_replace_all_selects_before_matching_and_errors_if_out_of_range() {
        let mut spec = EditSpec {
            old_text: "'old'\n",
            new_text: "new\n",
            start_line: Some(2),
            replace_all: true,
        };
        let input = "'old'\r\n‘old’  \r\nnext\n";
        assert_eq!(
            apply_step("f", input, &spec, 1024).unwrap(),
            ("'old'\r\nnew\r\nnext\n".into(), 1)
        );
        for offset in [3, usize::MAX] {
            spec.start_line = Some(offset);
            assert!(matches!(
                apply_step("f", input, &spec, 1024),
                Err(StepError::Location(_))
            ));
        }
    }

    #[test]
    fn repetitive_matches_bound_diagnostics_but_replace_every_occurrence() {
        for (line, needle) in [("x", "x"), ("‘x’  ", "'x'")] {
            let input = format!("{line}\r\n").repeat(10_000);
            let mut spec = EditSpec {
                old_text: needle,
                new_text: "y",
                replace_all: false,
                start_line: None,
            };
            let message = locate_matches("f", &input, needle, &spec).unwrap_err();
            assert!(message.contains("10000") && message.contains("(+9992 more)"));
            assert!(message.len() < 512);
            spec.replace_all = true;
            let Ok((output, count)) = apply_step("f", &input, &spec, input.len()) else {
                panic!("replaceAll failed");
            };
            assert_eq!(count, 10_000);
            assert_eq!(output, "y\r\n".repeat(count));
        }
    }

    #[tokio::test]
    async fn batch_uses_current_text_for_ambiguity_and_replace_all() {
        let dir = std::env::temp_dir().join(format!("pragent-sequence-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("batch.txt");
        let original = "\u{feff}甲\r\n乙\n";
        std::fs::write(&file, original).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let mut args = json!({"path":"batch.txt", "edits":[
            {"oldText":"甲", "newText":"乙"}, {"oldText":"乙", "newText":"丙"}
        ]});
        let out = EditTool
            .execute(args.clone(), &ctx, CancellationToken::new())
            .await
            .unwrap();
        assert!(out.is_error, "{:?}", out.content);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), original);
        args["edits"][1]["replaceAll"] = json!(true);
        let out = EditTool
            .execute(args, &ctx, CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(out.details.unwrap()["replacements"], 3);
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "\u{feff}丙\r\n丙\n"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn exact_overlaps_are_ambiguous_and_never_partially_commit() {
        let dir = std::env::temp_dir().join(format!("pragent-overlap-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let path = dir.join("file");
        let original = "\u{feff}heading\r\nababa\r\n中文中中中\n甲\n甲\n甲\n";
        std::fs::write(&path, original).unwrap();
        for (needle, hint) in [
            ("aba", None),
            ("aba", Some(2)),
            ("中中", None),
            ("甲\n甲", None),
        ] {
            for all in [false, true] {
                let args = json!({"path":"file", "edits":[
                    {"oldText":"heading", "newText":"updated"},
                    {"oldText":needle, "newText":"replacement", "replaceAll":all, "startLine":hint}
                ]});
                let result = EditTool
                    .execute(args, &ctx, CancellationToken::new())
                    .await
                    .unwrap();
                assert!(result.is_error, "{needle:?}, replaceAll={all}");
                assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
            }
        }
        let spec = EditSpec {
            old_text: "甲\n甲",
            new_text: "乙",
            start_line: Some(4),
            replace_all: false,
        };
        assert!(apply_step("file", original, &spec, 1024)
            .unwrap()
            .0
            .ends_with("乙\n甲\n"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn overlapping_fuzzy_matches_fail_without_writing() {
        let dir = std::env::temp_dir().join(format!("pragent-overlap-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("overlap.txt");
        let original = "a  \na  \na  \n";
        std::fs::write(&file, original).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            ..Default::default()
        };
        let out = EditTool
            .execute(
                json!({"path":"overlap.txt","edits":[
                    {"oldText":"a\na", "newText":"b", "replaceAll":true}
                ]}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(out.is_error, "{:?}", out.content);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), original);
        std::fs::remove_dir_all(dir).unwrap();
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
        .is_ok());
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
