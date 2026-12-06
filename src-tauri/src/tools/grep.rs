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

struct FileSearchHit {
    rel: String,
    lines: Vec<(bool, String)>,
    file_matches: usize,
    lines_truncated: bool,
}

fn search_single_file(
    rel: String,
    file_path: &Path,
    regex: &Regex,
    mode: GrepMode,
    context_lines: usize,
    max_matches_per_file: usize,
    line_buf: &mut Vec<u8>,
) -> Option<FileSearchHit> {
    const MAX_GREP_FILE_BYTES: u64 = 10 * 1024 * 1024;
    if std::fs::metadata(file_path)
        .map(|m| m.len() > MAX_GREP_FILE_BYTES)
        .unwrap_or(false)
    {
        return None;
    }
    if is_likely_binary(file_path) {
        return None;
    }
    let file = File::open(file_path).ok()?;
    let mut reader = BufReader::new(file);

    if mode != GrepMode::Content || context_lines == 0 {
        let mut line_no = 0usize;
        let mut file_matches = 0usize;
        let mut lines = Vec::new();
        let mut lines_truncated = false;
        loop {
            line_buf.clear();
            let Ok(n) = reader.read_until(b'\n', line_buf) else {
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
            let s = crate::text_encoding::decode_line(line_buf);
            if !regex.is_match(&s) {
                continue;
            }
            file_matches += 1;
            match mode {
                GrepMode::Files => {
                    return Some(FileSearchHit {
                        rel: rel.clone(),
                        lines: vec![(true, rel)],
                        file_matches: 1,
                        lines_truncated: false,
                    });
                }
                GrepMode::Count => {}
                GrepMode::Content => {
                    let (rendered_line, was_long) = format_line_snippet(&s);
                    if was_long {
                        lines_truncated = true;
                    }
                    lines.push((true, format!("{rel}:{line_no}: {rendered_line}")));
                    if file_matches >= max_matches_per_file {
                        break;
                    }
                }
            }
        }
        if file_matches == 0 {
            return None;
        }
        if mode == GrepMode::Count {
            lines.push((true, format!("{rel}: {file_matches}")));
        }
        return Some(FileSearchHit {
            rel,
            lines,
            file_matches,
            lines_truncated,
        });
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
            if matching_indices.len() >= max_matches_per_file {
                break;
            }
        }
    }
    if matching_indices.is_empty() {
        return None;
    }

    let mut emitted = vec![false; all_lines.len()];
    let mut is_match = vec![false; all_lines.len()];
    for &m in &matching_indices {
        is_match[m] = true;
    }

    let mut lines = Vec::new();
    let mut lines_truncated = false;
    let mut prev_emitted_idx: Option<usize> = None;
    for &m_idx in &matching_indices {
        let start = m_idx.saturating_sub(context_lines);
        let end = (m_idx + context_lines).min(all_lines.len().saturating_sub(1));
        if let Some(prev_idx) = prev_emitted_idx {
            if start > prev_idx + 1 {
                lines.push((false, "--".to_string()));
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
            lines.push((
                is_match[i],
                format!("{rel}{sep}{}{sep} {rendered_line}", i + 1),
            ));
            prev_emitted_idx = Some(i);
        }
    }

    Some(FileSearchHit {
        rel,
        lines,
        file_matches: matching_indices.len(),
        lines_truncated,
    })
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
    use ignore::WalkState;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    const MAX_GREP_FILES: usize = 20_000;
    let mut file_hits: Vec<FileSearchHit> = if target.is_file() {
        let rel = display_rel_path(cwd, target, target);
        let mut line_buf = Vec::with_capacity(1024);
        search_single_file(
            rel,
            target,
            regex,
            mode,
            context_lines,
            match_limit,
            &mut line_buf,
        )
        .into_iter()
        .collect()
    } else {
        let collected: Mutex<Vec<FileSearchHit>> = Mutex::new(Vec::new());
        let scanned_files = AtomicUsize::new(0);
        let approx_hits = AtomicUsize::new(0);
        let early_cap = match_limit.saturating_mul(4).max(match_limit);
        let threads = std::thread::available_parallelism().map_or(4, |n| n.get().clamp(2, 8));

        struct LocalHits<'a> {
            items: Vec<FileSearchHit>,
            line_buf: Vec<u8>,
            collected: &'a Mutex<Vec<FileSearchHit>>,
        }
        impl Drop for LocalHits<'_> {
            fn drop(&mut self) {
                if !self.items.is_empty() {
                    self.collected
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .append(&mut self.items);
                }
            }
        }

        WalkBuilder::new(target)
            .hidden(false)
            .require_git(false)
            .threads(threads)
            .filter_entry(|e| {
                // Only `.git` is force-skipped: `ignore` is unreliable on bare `.git` dirs.
                // Everything else follows .gitignore via `require_git(false)`.
                e.file_name() != ".git"
            })
            .build_parallel()
            .run(|| {
                let mut local = LocalHits {
                    items: Vec::new(),
                    line_buf: Vec::with_capacity(1024),
                    collected: &collected,
                };
                let scanned_files = &scanned_files;
                let approx_hits = &approx_hits;
                Box::new(move |res| {
                    if cancel.is_cancelled() {
                        return WalkState::Quit;
                    }
                    if approx_hits.load(Ordering::Relaxed) >= early_cap {
                        return WalkState::Quit;
                    }
                    let Ok(entry) = res else {
                        return WalkState::Continue;
                    };
                    if entry.path_is_symlink() {
                        let Ok(canon) = std::fs::canonicalize(entry.path()) else {
                            return WalkState::Continue;
                        };
                        if !canon.starts_with(cwd) {
                            return WalkState::Continue;
                        }
                    }
                    if !entry
                        .file_type()
                        .map(|ft| ft.is_file())
                        .unwrap_or_else(|| entry.path().is_file())
                    {
                        return WalkState::Continue;
                    }
                    if scanned_files.fetch_add(1, Ordering::Relaxed) >= MAX_GREP_FILES {
                        return WalkState::Quit;
                    }
                    let rel = display_rel_path(cwd, target, entry.path());
                    if let Some(filter) = glob_filter {
                        let name = entry.file_name().to_string_lossy();
                        if !filter.is_match(rel.as_str()) && !filter.is_match(name.as_ref()) {
                            return WalkState::Continue;
                        }
                    }
                    if let Some(hit) = search_single_file(
                        rel,
                        entry.path(),
                        regex,
                        mode,
                        context_lines,
                        match_limit,
                        &mut local.line_buf,
                    ) {
                        let inc = match mode {
                            GrepMode::Content => hit.file_matches,
                            GrepMode::Files | GrepMode::Count => 1,
                        };
                        approx_hits.fetch_add(inc, Ordering::Relaxed);
                        local.items.push(hit);
                    }
                    WalkState::Continue
                })
            });

        if cancel.is_cancelled() {
            return Err("Search cancelled.".to_string());
        }
        collected.into_inner().unwrap_or_else(|e| e.into_inner())
    };

    file_hits.sort_by(|a, b| a.rel.cmp(&b.rel));

    let mut out_lines = Vec::new();
    let mut total_bytes = 0usize;
    let mut match_count = 0usize;
    let mut file_count = 0usize;
    let mut match_limit_reached = false;
    let mut byte_truncated = false;
    let mut lines_truncated = false;

    'outer: for hit in file_hits {
        if hit.lines_truncated {
            lines_truncated = true;
        }
        match mode {
            GrepMode::Files => {
                if file_count >= match_limit {
                    match_limit_reached = true;
                    break;
                }
                let formatted = hit
                    .lines
                    .into_iter()
                    .next()
                    .map(|(_, s)| s)
                    .unwrap_or(hit.rel);
                if total_bytes + formatted.len() + 1 > MAX_TOOL_BYTES
                    || out_lines.len() >= MAX_TOOL_LINES
                {
                    byte_truncated = true;
                    break;
                }
                file_count += 1;
                match_count += 1;
                total_bytes += formatted.len() + 1;
                out_lines.push(formatted);
            }
            GrepMode::Count => {
                if file_count >= match_limit {
                    match_limit_reached = true;
                    break;
                }
                let formatted = hit
                    .lines
                    .into_iter()
                    .next()
                    .map(|(_, s)| s)
                    .unwrap_or_else(|| format!("{}: {}", hit.rel, hit.file_matches));
                if total_bytes + formatted.len() + 1 > MAX_TOOL_BYTES
                    || out_lines.len() >= MAX_TOOL_LINES
                {
                    byte_truncated = true;
                    break;
                }
                file_count += 1;
                match_count += hit.file_matches;
                total_bytes += formatted.len() + 1;
                out_lines.push(formatted);
            }
            GrepMode::Content => {
                let mut file_counted = false;
                for (is_match, formatted) in hit.lines {
                    if is_match {
                        if match_count >= match_limit {
                            match_limit_reached = true;
                            break 'outer;
                        }
                        match_count += 1;
                        if !file_counted {
                            file_count += 1;
                            file_counted = true;
                        }
                    }
                    if total_bytes + formatted.len() + 1 > MAX_TOOL_BYTES
                        || out_lines.len() >= MAX_TOOL_LINES
                    {
                        byte_truncated = true;
                        break 'outer;
                    }
                    total_bytes += formatted.len() + 1;
                    out_lines.push(formatted);
                }
            }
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
    ToolExecutionOutput::error(msg)
}
