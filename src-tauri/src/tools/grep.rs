use std::collections::HashMap;
use std::fmt::Write as _;
use std::io::Read;
use std::path::Path;

use async_trait::async_trait;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ignore::WalkBuilder;
use regex::bytes::{Regex as ByteRegex, RegexBuilder as ByteRegexBuilder};
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::tools::{resolve_workspace_read_path, AgentTool, ToolContext, ToolExecutionOutput};

/// Upstream `grep.ts` 的 inline match 上限。
pub const GREP_MAX_MATCHES: usize = 250;
/// Upstream `grep.ts` 的单条匹配行预览字节上限。
pub const GREP_MAX_LINE_BYTES: usize = 2000;
/// Upstream `search-core.ts` 的 raw output 预算；本地流式扫描也用它
/// 作为单行缓冲的硬上限，避免恶意超长行导致内存无界增长。
pub const RAW_OUTPUT_MAX_BYTES: usize = 20_000_000;
/// Upstream `search-core.ts` 的诊断尾部预算。
pub const GREP_STDERR_MAX_BYTES: usize = 64 * 1024;

const PARTIAL_SEARCH_NOTE: &str = "(Incomplete result: ripgrep reported an error for part of this search, so some results are missing.)";

pub struct GrepTool;

#[derive(Debug, Clone)]
struct GrepArgs {
    pattern: String,
    path: Option<String>,
    include: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct GrepMatch {
    path: String,
    line_number: usize,
    line: String,
}

enum FileScanOutcome {
    Scanned,
    Binary,
    Failed(String),
}

pub(crate) fn valid_grep_arguments(args: &serde_json::Value) -> bool {
    parse_args(args).is_ok()
}

fn parse_args(args: &serde_json::Value) -> Result<GrepArgs, String> {
    super::fs_backend::validate_keys(args, &["pattern", "path", "include"])?;
    let pattern = args
        .get("pattern")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "pattern must be a string".to_string())?;
    if pattern.is_empty() {
        return Err("pattern must be a non-empty string".into());
    }
    let path = match args.get("path") {
        None => None,
        Some(value) => {
            let value = value
                .as_str()
                .ok_or_else(|| "path must be a string when given".to_string())?;
            if value.trim().is_empty() {
                return Err("path must be a non-empty string when given".into());
            }
            Some(value.to_owned())
        }
    };
    let include = match args.get("include") {
        None => None,
        Some(value) => {
            let value = value
                .as_str()
                .ok_or_else(|| "include must be a string when given".to_string())?;
            if value.is_empty() {
                None
            } else {
                validate_include(value)?;
                Some(value.to_owned())
            }
        }
    };
    compile_regex(pattern)?;
    Ok(GrepArgs {
        pattern: pattern.to_owned(),
        path,
        include,
    })
}

fn validate_include(include: &str) -> Result<(), String> {
    if include.trim().is_empty() {
        return Err("include must be a non-empty glob when given".into());
    }
    if include.starts_with('!') {
        return Err(
            "include must be a positive glob filter; negated patterns (\"!…\") are not supported"
                .into(),
        );
    }
    let mut depth = 0usize;
    for ch in include.chars() {
        match ch {
            '{' => depth += 1,
            '}' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                return Err(
                    "include must be one glob, not a comma-separated list (use {a,b} alternation instead)"
                        .into(),
                )
            }
            _ => {}
        }
    }
    Ok(())
}

fn compile_regex(pattern: &str) -> Result<ByteRegex, String> {
    ByteRegexBuilder::new(pattern)
        .build()
        .map_err(|error| format!("Invalid regex pattern: {error}"))
}

fn compile_include(include: Option<&str>) -> Result<Option<GlobSet>, String> {
    let Some(include) = include else {
        return Ok(None);
    };
    let pattern = if include.contains(['/', '\\']) {
        include.replace('\\', "/")
    } else {
        format!("**/{include}")
    };
    let glob = GlobBuilder::new(&pattern)
        .literal_separator(true)
        .build()
        .map_err(|error| format!("Invalid include glob `{include}`: {error}"))?;
    let mut builder = GlobSetBuilder::new();
    builder.add(glob);
    builder
        .build()
        .map(Some)
        .map_err(|error| format!("Invalid include glob `{include}`: {error}"))
}

#[async_trait]
impl AgentTool for GrepTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "grep".into(),
            description: "Search file contents with a ripgrep regular expression. Returns matching lines with line numbers, grouped by file. Returns up to 250 matching lines and the total count. Narrow pattern, path, or include for larger results.".into(),
            parameters: json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "pattern": { "type": "string", "description": "Regular expression to search for (ripgrep syntax)." },
                    "path": { "type": "string", "description": "File or directory to search. Defaults to the session workspace; a relative path resolves against it." },
                    "include": { "type": "string", "description": "One glob filter for which files to search (e.g. \"*.ts\", \"*.{js,jsx}\"). Not a list; negation is not supported." }
                },
                "required": ["pattern"]
            }),
        }
    }

    async fn execute(
        &self,
        args: serde_json::Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        let input = match parse_args(&args) {
            Ok(value) => value,
            Err(error) => return Ok(ToolExecutionOutput::error(error)),
        };
        let target = match resolve_workspace_read_path(ctx, input.path.as_deref().unwrap_or(".")) {
            Ok(path) => path,
            Err(error) => return Ok(ToolExecutionOutput::error(error.to_string())),
        };
        let include = match compile_include(input.include.as_deref()) {
            Ok(value) => value,
            Err(error) => return Ok(ToolExecutionOutput::error(error)),
        };
        let regex = match compile_regex(&input.pattern) {
            Ok(value) => value,
            Err(error) => return Ok(ToolExecutionOutput::error(error)),
        };

        let cwd = std::fs::canonicalize(&ctx.cwd).unwrap_or_else(|_| ctx.cwd.clone());
        let mut matches: Vec<GrepMatch> = Vec::new();
        let mut total = 0usize;
        let mut diagnostics: Vec<String> = Vec::new();
        let mut diagnostic_bytes = 0usize;

        let target_path: &Path = &target;
        let walker = WalkBuilder::new(target_path)
            .require_git(false)
            .standard_filters(true)
            .follow_links(false)
            .filter_entry(|entry| entry.file_name() != ".git")
            .build();
        for entry in walker {
            if cancel.is_cancelled() {
                return Err(AppError::Aborted);
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    record_diagnostic(&mut diagnostics, &mut diagnostic_bytes, error.to_string());
                    continue;
                }
            };
            let path = entry.path();
            // Directory traversal never follows symbolic links. An explicitly
            // requested root is read even when it is itself a symbolic link.
            if entry.path_is_symlink() && path != target_path {
                continue;
            }
            if !path.is_file() {
                continue;
            }
            let rel = display_relative(&cwd, path);
            if include.as_ref().is_some_and(|glob| !glob.is_match(&rel)) {
                continue;
            }
            let start_len = matches.len();
            let start_total = total;
            match search_file_streaming(path, &rel, &regex, &cancel, &mut matches, &mut total)? {
                FileScanOutcome::Scanned => {}
                FileScanOutcome::Binary => {
                    matches.truncate(start_len);
                    total = start_total;
                }
                FileScanOutcome::Failed(message) => {
                    matches.truncate(start_len);
                    total = start_total;
                    record_diagnostic(&mut diagnostics, &mut diagnostic_bytes, message);
                }
            }
        }
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }

        if !diagnostics.is_empty() && total == 0 {
            return Ok(ToolExecutionOutput::error(format!(
                "grep search failed: {}",
                diagnostics.join("\n")
            )));
        }

        let retained = matches;
        let truncated = total > retained.len();
        let mut text = format_matches(&retained, total);
        if !diagnostics.is_empty() {
            let diag_text = diagnostics.join("\n");
            text = with_partial_diagnostics(text, Some(diag_text.as_str()));
        }
        let details = json!({
            "matches": retained,
            "matchCount": total,
            "truncated": truncated,
            "incomplete": (!diagnostics.is_empty()).then(|| diagnostics.join("\n")),
        });
        Ok(ToolExecutionOutput::text_with_details(text, details))
    }
}

fn display_relative(cwd: &Path, path: &Path) -> String {
    crate::workspace::format_display_path(path.strip_prefix(cwd).unwrap_or(path)).replace('\\', "/")
}

fn search_file_streaming(
    path: &Path,
    rel: &str,
    regex: &ByteRegex,
    cancel: &CancellationToken,
    output: &mut Vec<GrepMatch>,
    seen: &mut usize,
) -> AppResult<FileScanOutcome> {
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) => return Ok(FileScanOutcome::Failed(format!("{rel}: {error}"))),
    };
    let mut buffer = [0u8; 16 * 1024];
    let mut line: Vec<u8> = Vec::new();
    let mut line_number = 0usize;
    let mut line_has_bytes = false;
    loop {
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        let n = match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => n,
            Err(ref error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Ok(FileScanOutcome::Failed(format!("{rel}: {error}"))),
        };
        let chunk = &buffer[..n];
        for &byte in chunk.iter() {
            if byte == 0 {
                // ripgrep/rg treats a file containing NUL as binary and omits
                // it from content matches. Control bytes without NUL remain
                // searchable text.
                return Ok(FileScanOutcome::Binary);
            }
            if byte == b'\n' {
                line_number += 1;
                let content = &line[..];
                let content = content.strip_suffix(b"\r").unwrap_or(content);
                process_matched_line(content, rel, line_number, regex, output, seen);
                line.clear();
                line_has_bytes = false;
            } else {
                if line.len() >= RAW_OUTPUT_MAX_BYTES {
                    return Ok(FileScanOutcome::Failed(format!(
                        "{rel}: line {} exceeds the {RAW_OUTPUT_MAX_BYTES}-byte scan limit",
                        line_number + 1
                    )));
                }
                line.push(byte);
                line_has_bytes = true;
            }
        }
    }
    if line_has_bytes {
        line_number += 1;
        let content = &line[..];
        let content = content.strip_suffix(b"\r").unwrap_or(content);
        process_matched_line(content, rel, line_number, regex, output, seen);
    }
    Ok(FileScanOutcome::Scanned)
}

fn process_matched_line(
    line: &[u8],
    rel: &str,
    line_number: usize,
    regex: &ByteRegex,
    output: &mut Vec<GrepMatch>,
    seen: &mut usize,
) {
    if !regex.is_match(line) {
        return;
    }
    *seen += 1;
    if output.len() >= GREP_MAX_MATCHES {
        return;
    }
    output.push(GrepMatch {
        path: rel.to_owned(),
        line_number,
        line: preview_matched_line(line),
    });
}

fn preview_matched_line(line: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(line) {
        return preview_line(text, GREP_MAX_LINE_BYTES);
    }
    "(line is not valid UTF-8)".to_string()
}

fn preview_line(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        value.to_owned()
    } else {
        format!(
            "{} (line truncated)",
            truncate_utf8_prefix(value, max_bytes)
        )
    }
}

fn truncate_utf8_prefix(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_owned()
}

fn record_diagnostic(diagnostics: &mut Vec<String>, bytes: &mut usize, message: String) {
    let remaining = GREP_STDERR_MAX_BYTES.saturating_sub(*bytes);
    if remaining == 0 {
        return;
    }
    let allowance = remaining.min(4096);
    let stored = truncate_utf8_prefix(message.as_str(), allowance);
    *bytes += stored.len() + 1;
    diagnostics.push(stored);
}

fn format_matches(matches: &[GrepMatch], total: usize) -> String {
    if total == 0 {
        return "No matches found".into();
    }
    let header = if total > matches.len() {
        format!("Found {} of {} matches", matches.len(), total)
    } else if total == 1 {
        "Found 1 match".into()
    } else {
        format!("Found {total} matches")
    };
    // 路径按首次出现排序，同一文件内保留匹配顺序。
    let mut groups = Vec::<String>::new();
    let mut indices = HashMap::new();
    for item in matches {
        let index = *indices.entry(item.path.as_str()).or_insert_with(|| {
            groups.push(item.path.clone());
            groups.len() - 1
        });
        let _ = write!(groups[index], "\nLine {}: {}", item.line_number, item.line);
    }
    let mut output = format!("{header}\n\n{}", groups.join("\n\n"));
    if total > matches.len() {
        output.push_str("\n\n(The complete result could not be saved; narrow pattern, path, or include to see more.)");
    }
    output
}

fn with_partial_diagnostics(mut text: String, incomplete: Option<&str>) -> String {
    let Some(incomplete) = incomplete else {
        return text;
    };
    if !incomplete.is_empty() {
        text.push_str("\n\n");
        text.push_str(incomplete);
    }
    text.push_str("\n\n");
    text.push_str(PARTIAL_SEARCH_NOTE);
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_harness_grep_arguments() {
        assert!(parse_args(&json!({
            "pattern": "fn",
            "path": "src",
            "include": "*.rs"
        }))
        .is_ok());
        assert!(parse_args(&json!({ "pattern": "  " })).is_ok());
        assert!(parse_args(&json!({ "pattern": "" })).is_err());
        assert!(parse_args(&json!({ "pattern": "x", "path": "  " })).is_err());
        assert!(parse_args(&json!({ "pattern": "x", "path": 7 })).is_err());
        assert!(parse_args(&json!({ "pattern": "x", "include": "*.rs,*.ts" })).is_err());
        assert!(parse_args(&json!({ "pattern": "x", "include": "!*.rs" })).is_err());
        assert!(parse_args(&json!({ "pattern": "x", "include": "  " })).is_err());
        assert!(parse_args(&json!({ "pattern": "x", "include": "*.{rs,ts}" })).is_ok());
        assert!(parse_args(&json!({ "pattern": "x", "include": 7 })).is_err());
        assert!(parse_args(&json!({ "pattern": "x", "include": "" }))
            .unwrap()
            .include
            .is_none());
        assert!(parse_args(&json!({ "pattern": "x", "glob": "*.rs" })).is_err());
        assert!(parse_args(&json!({ "pattern": "x", "mode": "files" })).is_err());
        assert!(parse_args(&json!({ "pattern": "x", "context": 1 })).is_err());
        assert!(parse_args(&json!({ "pattern": "x", "limit": 10 })).is_err());
        assert!(parse_args(&json!({ "pattern": "(" })).is_err());
        assert!(valid_grep_arguments(&json!({
            "pattern": "needle",
            "path": "src",
            "include": "*.rs"
        })));
        assert!(!valid_grep_arguments(&json!({
            "pattern": "needle",
            "glob": "*.rs"
        })));
    }

    #[test]
    fn rejects_explicit_null_search_filters() {
        assert!(!valid_grep_arguments(
            &json!({"pattern":"x", "include":null})
        ));
        assert!(!valid_grep_arguments(&json!({"pattern":"x", "path":null})));
    }

    #[test]
    fn normalizes_windows_include_before_anchoring() {
        let glob = compile_include(Some(r"src\*.rs")).unwrap().unwrap();
        assert!(glob.is_match("src/main.rs"));
        assert!(!glob.is_match("other/src/main.rs"));
        assert!(!glob.is_match("src/nested/main.rs"));
    }

    #[test]
    fn previews_lines_on_utf8_boundaries_and_marks_cuts() {
        assert_eq!(preview_line("short", 2000), "short");
        assert_eq!(preview_line("ééé", 4), "éé (line truncated)");
        assert_eq!(preview_matched_line(b"ok line"), "ok line");
        assert_eq!(
            preview_matched_line(&[b'o', b'k', 0xFF]),
            "(line is not valid UTF-8)"
        );
    }

    #[test]
    fn formats_grouped_matches_in_first_seen_file_order() {
        let matches = [
            GrepMatch {
                path: "b.rs".into(),
                line_number: 1,
                line: "first".into(),
            },
            GrepMatch {
                path: "a.rs".into(),
                line_number: 2,
                line: "third".into(),
            },
            GrepMatch {
                path: "b.rs".into(),
                line_number: 3,
                line: "second".into(),
            },
        ];
        assert_eq!(
            format_matches(&matches, 3),
            "Found 3 matches\n\nb.rs\nLine 1: first\nLine 3: second\n\na.rs\nLine 2: third"
        );
        assert_eq!(
            format_matches(&matches[..1], 1),
            "Found 1 match\n\nb.rs\nLine 1: first"
        );
        assert_eq!(format_matches(&matches[..0], 0), "No matches found");
    }

    #[test]
    fn reports_capped_and_partial_results() {
        let matches = [
            GrepMatch {
                path: "a.rs".into(),
                line_number: 2,
                line: "fn main".into(),
            },
            GrepMatch {
                path: "b.rs".into(),
                line_number: 4,
                line: "fn other".into(),
            },
        ];
        let capped = format_matches(&matches, 300);
        assert!(capped.starts_with("Found 2 of 300 matches\n\n"));
        assert!(capped.ends_with(
            "(The complete result could not be saved; narrow pattern, path, or include to see more.)"
        ));
        let complete = format_matches(&matches[..1], 1);
        let partial = with_partial_diagnostics(complete, Some("permission denied"));
        assert!(partial.ends_with(
            "permission denied\n\n(Incomplete result: ripgrep reported an error for part of this search, so some results are missing.)"
        ));
        let plain = with_partial_diagnostics("No matches found".into(), None);
        assert_eq!(plain, "No matches found");
    }

    #[test]
    fn matches_unicode_patterns_against_byte_lines() {
        let regex = compile_regex("néedle").unwrap();
        assert!(regex.is_match("a néedle line".as_bytes()));
        assert!(!regex.is_match("a different line".as_bytes()));
    }
}
