use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;

use async_trait::async_trait;
use globset::{Glob, GlobSet, GlobSetBuilder};
use ignore::WalkBuilder;
use regex::{Regex, RegexBuilder};
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::AppResult;
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::{
    format_display_path, resolve_workspace_read_path, truncate_utf8_prefix, AgentTool, ToolContext,
    ToolExecutionOutput, MAX_TOOL_BYTES, MAX_TOOL_LINES,
};

const DEFAULT_GREP_LIMIT: usize = 100;
const MAX_GREP_LINE_CHARS: usize = 500;

pub struct GrepTool;

#[async_trait]
impl AgentTool for GrepTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "grep".to_string(),
            description: "Search file contents for a regex or literal pattern. Always respects `.gitignore` (ignored build/dependency files are skipped; use `bash` if you must search ignored artifacts). Returns matching lines (`mode='content'`), file paths (`mode='files'`), or per-file counts (`mode='count'`).".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Search pattern (regex by default, or literal string when literal=true)" },
                    "path": { "type": "string", "description": "Directory or file to search (defaults to workspace root)" },
                    "glob": { "type": "string", "description": "Filter files by glob or comma-separated globs. Basenames without `/` (e.g. '*.ts,*.tsx') match recursively across subdirectories; patterns with `/` (e.g. 'src/**/*.rs') match relative paths." },
                    "mode": { "type": "string", "enum": ["content", "files", "count"], "description": "Output mode: 'content' (matching lines, default), 'files' (matching file paths only), or 'count' (match count per file)" },
                    "ignoreCase": { "type": "boolean", "description": "Case-insensitive search (default: false)" },
                    "literal": { "type": "boolean", "description": "Treat pattern as literal string instead of regex (default: false)" },
                    "context": { "type": "integer", "minimum": 0, "maximum": 20, "description": "Number of context lines before and after each match (default: 0; applies to mode='content')" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 2000, "description": "Maximum number of matching lines or files to return (default: 100)" }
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
        let Some(raw_pattern) = args.get("pattern").and_then(|v| v.as_str()) else {
            return Ok(err_output("Missing required parameter: pattern"));
        };
        if raw_pattern.is_empty() {
            return Ok(err_output("Parameter 'pattern' must not be empty."));
        }

        let raw_path = args
            .get("path")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(".");
        let glob_raw = args.get("glob").and_then(|v| v.as_str()).map(str::trim);
        let mode = match args
            .get("mode")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("content")
        {
            "content" | "" => GrepMode::Content,
            "files" | "files_with_matches" => GrepMode::Files,
            "count" => GrepMode::Count,
            other => {
                return Ok(err_output(&format!(
                    "Invalid 'mode': '{other}'. Expected 'content', 'files', or 'count'."
                )))
            }
        };
        let ignore_case = args
            .get("ignoreCase")
            .or_else(|| args.get("ignore_case"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let literal = args
            .get("literal")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let context_lines = if mode == GrepMode::Content {
            args.get("context")
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
                .min(20) as usize
        } else {
            0
        };
        let match_limit = match args.get("limit").and_then(|v| v.as_i64()) {
            Some(n) if n < 1 => {
                return Ok(err_output(&format!(
                    "Invalid parameter 'limit': {n}. `limit` must be >= 1."
                )));
            }
            Some(n) => (n as usize).min(MAX_TOOL_LINES),
            None => DEFAULT_GREP_LIMIT,
        };

        let regex_str = if literal {
            regex::escape(raw_pattern)
        } else {
            raw_pattern.to_string()
        };
        let regex = match RegexBuilder::new(&regex_str)
            .case_insensitive(ignore_case)
            .build()
        {
            Ok(re) => re,
            Err(e) => return Ok(err_output(&format!("Invalid regex pattern: {e}"))),
        };

        let glob_filter = match glob_raw {
            Some(g) if !g.is_empty() => match compile_glob_filter(g) {
                Ok(gs) => Some(gs),
                Err(msg) => return Ok(err_output(&msg)),
            },
            _ => None,
        };

        let target = match resolve_workspace_read_path(ctx, raw_path) {
            Ok(p) => p,
            Err(e) => return Ok(err_output(&e.to_string())),
        };
        if !target.exists() {
            return Ok(err_output(&format!(
                "Path not found: {}",
                format_display_path(&target)
            )));
        }

        let canon_cwd = std::fs::canonicalize(&ctx.cwd).unwrap_or_else(|_| ctx.cwd.clone());
        let cancel_clone = cancel.clone();
        let search_res = tokio::task::spawn_blocking(move || {
            run_grep_blocking(
                &canon_cwd,
                &target,
                &regex,
                glob_filter.as_ref(),
                mode,
                context_lines,
                match_limit,
                &cancel_clone,
            )
        })
        .await
        .map_err(|e| crate::error::AppError::Tool(format!("grep worker failed: {e}")))?;

        let outcome = match search_res {
            Ok(v) => v,
            Err(msg) => return Ok(err_output(&msg)),
        };

        if outcome.lines.is_empty() {
            return Ok(ToolExecutionOutput {
                content: vec![ToolResultContentPart::Text {
                    text: "No matches found.".to_string(),
                }],
                is_error: false,
                details: Some(json!({
                    "matchCount": 0,
                    "fileCount": 0,
                    "matchLimitReached": false,
                    "truncated": false
                })),
            });
        }

        let mut text = outcome.lines.join("\n");
        let mut notices = Vec::new();
        if outcome.match_limit_reached {
            notices.push(format!(
                "[Match limit of {match_limit} reached. Refine your pattern or path, or increase 'limit'.]"
            ));
        }
        if outcome.byte_truncated {
            notices.push(format!(
                "[Output truncated at {} KB limit.]",
                MAX_TOOL_BYTES / 1024
            ));
        }
        if outcome.lines_truncated {
            notices.push("[Some long lines were truncated at 500 characters.]".to_string());
        }
        if !notices.is_empty() {
            text.push_str("\n\n");
            text.push_str(&notices.join("\n"));
        }

        Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text { text }],
            is_error: false,
            details: Some(json!({
                "matchCount": outcome.match_count,
                "fileCount": outcome.file_count,
                "matchLimitReached": outcome.match_limit_reached,
                "truncated": outcome.byte_truncated || outcome.match_limit_reached
            })),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GrepMode {
    Content,
    Files,
    Count,
}

struct GrepOutcome {
    lines: Vec<String>,
    match_count: usize,
    file_count: usize,
    match_limit_reached: bool,
    byte_truncated: bool,
    lines_truncated: bool,
}

fn compile_glob_filter(raw: &str) -> Result<GlobSet, String> {
    let mut builder = GlobSetBuilder::new();
    for raw_token in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let replaced = raw_token.replace('\\', "/");
        let token = replaced.trim_start_matches("./");
        if token.is_empty() {
            continue;
        }
        let pattern = if !token.contains('/') && !token.contains("**") {
            format!("**/{token}")
        } else {
            token.to_string()
        };
        let glob = Glob::new(&pattern).map_err(|e| format!("Invalid glob '{raw_token}': {e}"))?;
        builder.add(glob);
        if let Ok(direct) = Glob::new(token) {
            builder.add(direct);
        }
    }
    builder
        .build()
        .map_err(|e| format!("Failed to compile glob filter: {e}"))
}

#[allow(clippy::too_many_arguments)]
fn run_grep_blocking(
    cwd: &Path,
    target: &Path,
    regex: &Regex,
    glob_filter: Option<&GlobSet>,
    mode: GrepMode,
    context_lines: usize,
    match_limit: usize,
    cancel: &CancellationToken,
) -> Result<GrepOutcome, String> {
    const MAX_GREP_FILES: usize = 20_000;
    let mut files = Vec::new();
    if target.is_file() {
        files.push(target.to_path_buf());
    } else {
        for entry in WalkBuilder::new(target)
            .hidden(false)
            .require_git(false)
            .filter_entry(|e| {
                // Only `.git` is force-skipped: `ignore` is unreliable on bare `.git` dirs.
                // Everything else follows .gitignore via `require_git(false)`.
                e.file_name() != ".git"
            })
            .build()
            .flatten()
        {
            if cancel.is_cancelled() {
                return Err("Search cancelled.".to_string());
            }
            if entry.path_is_symlink() {
                let Ok(canon) = std::fs::canonicalize(entry.path()) else {
                    continue;
                };
                if !canon.starts_with(cwd) {
                    continue;
                }
            }
            if !entry.path().is_file() {
                continue;
            }
            if files.len() >= MAX_GREP_FILES {
                break;
            }
            if let Some(filter) = glob_filter {
                let rel = display_rel_path(cwd, target, entry.path());
                let name = entry.file_name().to_string_lossy();
                if !filter.is_match(rel.as_str()) && !filter.is_match(name.as_ref()) {
                    continue;
                }
            }
            files.push(entry.path().to_path_buf());
        }
    }
    files.sort();

    let mut out_lines = Vec::new();
    let mut total_bytes = 0usize;
    let mut match_count = 0usize;
    let mut file_count = 0usize;
    let mut match_limit_reached = false;
    let mut byte_truncated = false;
    let mut lines_truncated = false;
    let mut line_buf = Vec::<u8>::with_capacity(1024);

    const MAX_GREP_FILE_BYTES: u64 = 10 * 1024 * 1024;
    for file_path in files {
        if cancel.is_cancelled() {
            return Err("Search cancelled.".to_string());
        }
        if std::fs::metadata(&file_path)
            .map(|m| m.len() > MAX_GREP_FILE_BYTES)
            .unwrap_or(false)
        {
            continue;
        }
        if is_likely_binary(&file_path) {
            continue;
        }
        let Ok(file) = File::open(&file_path) else {
            continue;
        };
        let mut reader = BufReader::new(file);
        let rel = display_rel_path(cwd, target, &file_path);

        // Fast streaming path: no whole-file Vec<String> allocation when context == 0 or mode != Content.
        if mode != GrepMode::Content || context_lines == 0 {
            let mut line_no = 0usize;
            let mut file_matches = 0usize;
            let mut stop_now = false;
            loop {
                line_buf.clear();
                let Ok(n) = reader.read_until(b'\n', &mut line_buf) else {
                    break;
                };
                if n == 0 {
                    break;
                }
                if line_buf.ends_with(b"\n") {
                    line_buf.pop();
                }
                if line_buf.ends_with(b"\r") {
                    line_buf.pop();
                }
                line_no += 1;
                let s = crate::text_encoding::decode_line(&line_buf);
                if !regex.is_match(&s) {
                    continue;
                }

                file_matches += 1;
                match mode {
                    GrepMode::Files => {
                        if file_count >= match_limit {
                            match_limit_reached = true;
                            stop_now = true;
                            break;
                        }
                        file_count += 1;
                        match_count += 1;
                        if total_bytes + rel.len() + 1 > MAX_TOOL_BYTES
                            || out_lines.len() >= MAX_TOOL_LINES
                        {
                            byte_truncated = true;
                            stop_now = true;
                            break;
                        }
                        total_bytes += rel.len() + 1;
                        out_lines.push(rel.clone());
                        break;
                    }
                    GrepMode::Count => {
                        match_count += 1;
                    }
                    GrepMode::Content => {
                        if match_count >= match_limit {
                            match_limit_reached = true;
                            stop_now = true;
                            break;
                        }
                        match_count += 1;
                        if file_matches == 1 {
                            file_count += 1;
                        }
                        let (rendered_line, was_long) = format_line_snippet(&s);
                        if was_long {
                            lines_truncated = true;
                        }
                        let formatted = format!("{rel}:{line_no}: {rendered_line}");
                        if total_bytes + formatted.len() + 1 > MAX_TOOL_BYTES
                            || out_lines.len() >= MAX_TOOL_LINES
                        {
                            byte_truncated = true;
                            stop_now = true;
                            break;
                        }
                        total_bytes += formatted.len() + 1;
                        out_lines.push(formatted);
                    }
                }
            }
            if mode == GrepMode::Count && file_matches > 0 && !stop_now {
                if file_count >= match_limit {
                    match_limit_reached = true;
                    stop_now = true;
                } else {
                    file_count += 1;
                    let formatted = format!("{rel}: {file_matches}");
                    if total_bytes + formatted.len() + 1 > MAX_TOOL_BYTES
                        || out_lines.len() >= MAX_TOOL_LINES
                    {
                        byte_truncated = true;
                        stop_now = true;
                    } else {
                        total_bytes += formatted.len() + 1;
                        out_lines.push(formatted);
                    }
                }
            }
            if stop_now {
                break;
            }
            continue;
        }

        let mut all_lines = Vec::new();
        for line_res in reader.split(b'\n') {
            let Ok(raw_bytes) = line_res else {
                break;
            };
            let mut s = crate::text_encoding::decode_line(&raw_bytes).into_owned();
            if s.ends_with('\r') {
                s.pop();
            }
            all_lines.push(s);
        }

        let mut matching_indices = Vec::new();
        for (idx, line) in all_lines.iter().enumerate() {
            if regex.is_match(line) {
                matching_indices.push(idx);
            }
        }
        if matching_indices.is_empty() {
            continue;
        }

        // Emit lines cleanly with optional context while tracking line ranges to avoid duplicate context lines
        let mut emitted = vec![false; all_lines.len()];
        let is_match = {
            let mut flags = vec![false; all_lines.len()];
            for &m in &matching_indices {
                flags[m] = true;
            }
            flags
        };

        let mut file_emitted = false;
        let mut prev_emitted_idx: Option<usize> = None;
        let mut stop_now = false;
        for &m_idx in &matching_indices {
            if match_count >= match_limit {
                match_limit_reached = true;
                stop_now = true;
                break;
            }
            match_count += 1;
            if !file_emitted {
                file_count += 1;
                file_emitted = true;
            }
            let start = m_idx.saturating_sub(context_lines);
            let end = (m_idx + context_lines).min(all_lines.len().saturating_sub(1));
            if let Some(prev_idx) = prev_emitted_idx {
                if start > prev_idx + 1 {
                    let sep_line = "--".to_string();
                    if total_bytes + sep_line.len() + 1 > MAX_TOOL_BYTES
                        || out_lines.len() >= MAX_TOOL_LINES
                    {
                        byte_truncated = true;
                        stop_now = true;
                        break;
                    }
                    total_bytes += sep_line.len() + 1;
                    out_lines.push(sep_line);
                }
            }
            for i in start..=end {
                if emitted[i] {
                    continue;
                }
                emitted[i] = true;
                let (rendered_line, was_long) = format_line_snippet(&all_lines[i]);
                if was_long {
                    lines_truncated = true;
                }
                let sep = if is_match[i] { ':' } else { '-' };
                let formatted = format!("{rel}{sep}{}{sep} {rendered_line}", i + 1);
                if total_bytes + formatted.len() + 1 > MAX_TOOL_BYTES
                    || out_lines.len() >= MAX_TOOL_LINES
                {
                    byte_truncated = true;
                    stop_now = true;
                    break;
                }
                total_bytes += formatted.len() + 1;
                out_lines.push(formatted);
                prev_emitted_idx = Some(i);
            }
            if stop_now {
                break;
            }
        }
        if stop_now {
            break;
        }
    }

    Ok(GrepOutcome {
        lines: out_lines,
        match_count,
        file_count,
        match_limit_reached,
        byte_truncated,
        lines_truncated,
    })
}

fn format_line_snippet(line: &str) -> (String, bool) {
    let char_count = line.chars().count();
    if char_count <= MAX_GREP_LINE_CHARS {
        return (line.to_string(), false);
    }
    let prefix: String = line.chars().take(MAX_GREP_LINE_CHARS).collect();
    (format!("{prefix}... [truncated]"), true)
}

fn display_rel_path(cwd: &Path, target: &Path, file: &Path) -> String {
    if let Ok(rel) = file.strip_prefix(cwd) {
        if !rel.as_os_str().is_empty() {
            return rel.to_string_lossy().replace('\\', "/");
        }
    }
    if target.is_dir() {
        if let Ok(rel) = file.strip_prefix(target) {
            if !rel.as_os_str().is_empty() {
                return rel.to_string_lossy().replace('\\', "/");
            }
        }
    }
    let clean = format_display_path(file);
    truncate_utf8_prefix(&clean, 400).replace('\\', "/")
}

fn is_likely_binary(path: &Path) -> bool {
    let Ok(mut f) = File::open(path) else {
        return true;
    };
    let mut buf = [0u8; 4096];
    let Ok(n) = f.read(&mut buf) else {
        return true;
    };
    crate::text_encoding::is_likely_binary_sample(&buf[..n])
}

fn err_output(msg: &str) -> ToolExecutionOutput {
    ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text {
            text: msg.to_string(),
        }],
        is_error: true,
        details: None,
    }
}
