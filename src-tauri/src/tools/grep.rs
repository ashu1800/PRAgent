use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use async_trait::async_trait;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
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

const MAX_GREP_FILES: usize = 20_000;
const DEFAULT_GREP_LIMIT: usize = 100;
const MAX_GREP_LINE_CHARS: usize = 500;

pub struct GrepTool;

#[async_trait]
impl AgentTool for GrepTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "grep".to_string(),
            description: "Search file contents for a regex or literal pattern. Always respects `.gitignore` (ignored build/dependency files are skipped; use `bash` if you must search ignored artifacts). Returns matching lines (`mode='content'`), file paths (`mode='files'`), or per-file counts (`mode='count'`). Non-UTF-8 text (GB18030/GBK, UTF-16 with or without BOM, Windows-1252) is decoded before matching, so results agree with `read`.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Search pattern (regex by default, or literal string when literal=true)" },
                    "path": { "type": "string", "description": "Directory or file to search (defaults to workspace root)" },
                    "glob": { "type": "string", "description": "Filter files with comma-separated globs or brace alternatives such as *.{ts,tsx},*.rs. Basenames match at any depth. Paths with / are relative to the search directory or workspace. Use ** for nested directories." },
                    "mode": { "type": "string", "enum": ["content", "files", "count"], "description": "Output mode: 'content' (matching lines, default), 'files' (matching file paths only), or 'count' (match count per file)" },
                    "ignoreCase": { "type": "boolean", "description": "Case-insensitive search (default: false)" },
                    "literal": { "type": "boolean", "description": "Treat pattern as literal string instead of regex (default: false)" },
                    "context": { "type": "integer", "minimum": 0, "maximum": 20, "description": "Number of context lines before and after each match (default: 0; applies to mode='content')" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 2000, "description": "Maximum number of matching lines or files to return (default: 100). In mode='content' it counts matching lines only; context lines are shown in addition and do not consume the limit." }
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
        // NOTE: `pattern` is matched verbatim and is never trimmed — a literal-space
        // pattern like " " is legal and keeps its spaces.
        let Some(raw_pattern) = args.get("pattern").and_then(|v| v.as_str()) else {
            return Ok(err_output(
                "Missing required parameter: pattern. Example: {\"pattern\": \"fn main\", \"path\": \"src\", \"mode\": \"content\"}. If you have not located the target file yet, run `ls` or `find` first.",
            ));
        };
        if raw_pattern.is_empty() {
            return Ok(err_output(
                "Parameter 'pattern' must not be empty. It is used verbatim (never trimmed): to search literal spaces pass {\"pattern\": \" \", \"literal\": true}, or use {\"pattern\": \"\\\\s+\"} for any whitespace run. To browse files instead of searching, use `ls` or `find`.",
            ));
        }

        let raw_path = args
            .get("path")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(".");
        let glob_raw = match args.get("glob") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(g)) => Some(g.trim()),
            _ => {
                return Ok(err_output(
                    "Invalid glob. Supply a string such as `*.rs,*.ts`.",
                ))
            }
        };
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
            Err(e) => return Ok(err_output(&format!(
                "Invalid regex pattern: {e}\nUse `literal: true` to search for this exact string. Rust regex does not support look-around or backreferences."
            ))),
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
        let snapshots = ctx.edit_snapshots.clone();
        let search_task = tokio::task::spawn_blocking(move || {
            run_grep_blocking(
                &canon_cwd,
                &target,
                &regex,
                glob_filter.as_ref(),
                mode,
                context_lines,
                match_limit,
                snapshots.as_ref(),
                &cancel_clone,
            )
        });
        let search_res = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(crate::error::AppError::Aborted),
            res = search_task => res.map_err(|e| crate::error::AppError::Tool(format!("grep worker failed: {e}")))?,
        };

        let outcome = match search_res {
            Ok(v) => v,
            Err(msg) => return Ok(err_output(&msg)),
        };

        let mut text = if outcome.lines.is_empty() {
            "No matches found.".to_string()
        } else {
            outcome.lines.join("\n")
        };
        let mut notices = Vec::new();
        if outcome.file_limit_reached {
            notices.push(format!(
                "[Stopped after {MAX_GREP_FILES} files. Results are incomplete. Narrow `path` or `glob`.]"
            ));
        }
        if outcome.match_limit_reached {
            let unit = match mode {
                GrepMode::Files => "matching files",
                GrepMode::Count => "files with matches",
                GrepMode::Content => "matching lines (context lines shown but not counted)",
            };
            notices.push(format!(
                "[Limit of {match_limit} {unit} reached. Refine your pattern or path, or increase 'limit'.]"
            ));
        }
        if outcome.byte_truncated {
            notices.push(format!(
                "[Output truncated at {} KB limit.]",
                MAX_TOOL_BYTES / 1024
            ));
        }
        if outcome.lines_truncated {
            notices.push(format!(
            "[Some long lines were shortened to at most {MAX_GREP_LINE_CHARS} characters; match lines keep the match itself.]"
        ));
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
                "fileLimitReached": outcome.file_limit_reached,
                "truncated": outcome.byte_truncated || outcome.match_limit_reached || outcome.file_limit_reached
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
    file_limit_reached: bool,
    byte_truncated: bool,
    lines_truncated: bool,
}

// Only top-level commas separate filters. Keep the contents of alternatives
// and character classes intact for globset, including Windows path separators.
fn split_glob_tokens(raw: &str) -> impl Iterator<Item = &str> {
    let mut depth = 0usize;
    let mut in_class = false;
    raw.split(move |ch| {
        match ch {
            ']' => in_class = false,
            _ if in_class => (),
            '[' => in_class = true,
            '{' => depth += 1,
            '}' => depth = depth.saturating_sub(1),
            ',' => return depth == 0,
            _ => (),
        }
        false
    })
    .map(str::trim)
    .filter(|s| !s.is_empty())
}

fn compile_glob_filter(raw: &str) -> Result<GlobSet, String> {
    let mut builder = GlobSetBuilder::new();
    for raw_token in split_glob_tokens(raw) {
        let normalized = raw_token.replace('\\', "/");
        let token = normalized.trim_start_matches("./");
        let pattern = if !token.contains('/') {
            format!("**/{token}")
        } else {
            token.trim_start_matches('/').to_string()
        };
        if pattern.is_empty() {
            return Err("Invalid glob. Supply a file pattern such as `*.rs`.".into());
        }
        let glob = GlobBuilder::new(&pattern).literal_separator(true).build()
            .map_err(|e| format!("Invalid glob '{raw_token}': {e}. Check braces and brackets or use separate patterns such as `*.ts,*.tsx`."))?;
        builder.add(glob);
    }
    let set = builder
        .build()
        .map_err(|e| format!("Failed to compile glob filter: {e}"))?;
    if set.is_empty() {
        return Err("Invalid glob. Supply at least one file pattern.".into());
    }
    Ok(set)
}

struct FileSearchHit {
    rel: String,
    lines: Vec<(bool, String, Option<usize>)>,
    file_matches: usize,
    lines_truncated: bool,
    /// True when the per-file match cap stopped a file that still had more
    /// matches, so the caller must surface `match_limit_reached` even if no
    /// later file triggers the usual limit check (e.g. single-file searches).
    limit_hit_in_file: bool,
}

#[allow(clippy::too_many_arguments)]
fn search_single_file(
    rel: String,
    file_path: &Path,
    regex: &Regex,
    mode: GrepMode,
    context_lines: usize,
    max_matches_per_file: usize,
    line_buf: &mut Vec<u8>,
    cancel: &CancellationToken,
) -> Option<FileSearchHit> {
    const MAX_GREP_FILE_BYTES: u64 = 10 * 1024 * 1024;
    if cancel.is_cancelled() {
        return None;
    }
    if std::fs::metadata(file_path)
        .map(|m| m.len() > MAX_GREP_FILE_BYTES)
        .unwrap_or(false)
    {
        return None;
    }
    let file = File::open(file_path).ok()?;
    let mut reader = BufReader::with_capacity(16 * 1024, file.take(MAX_GREP_FILE_BYTES + 1));

    // Sniff a buffered head sample first. UTF-16 text (with or without BOM)
    // cannot be split on raw `\n` bytes, so those files are decoded whole —
    // exactly like `read` does — and searched from the decoded lines. All other
    // files keep the streaming line-by-line path below.
    let sample: Vec<u8> = reader.fill_buf().unwrap_or(&[]).to_vec();
    if crate::text_encoding::is_utf16_sample(&sample) {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).ok()?;
        let decoded = crate::text_encoding::decode_text(&bytes)?;
        // split_terminator avoids a phantom empty line after a trailing newline,
        // which would shift context line numbers and inflate count mode.
        let all_lines: Vec<String> = decoded
            .text
            .split_terminator('\n')
            .map(|line| line.trim_end_matches('\r').to_string())
            .collect();
        return search_lines_all(
            rel,
            &all_lines,
            regex,
            mode,
            context_lines,
            max_matches_per_file,
        );
    }
    if crate::text_encoding::is_likely_binary_sample(&sample) {
        return None;
    }

    if mode != GrepMode::Content || context_lines == 0 {
        let mut line_no = 0usize;
        let mut file_matches = 0usize;
        let mut lines = Vec::new();
        let mut lines_truncated = false;
        let mut limit_hit_in_file = false;
        loop {
            if cancel.is_cancelled() {
                return None;
            }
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
                        lines: vec![(true, rel, None)],
                        file_matches: 1,
                        lines_truncated: false,
                        limit_hit_in_file: false,
                    });
                }
                GrepMode::Count => {}
                GrepMode::Content => {
                    let (rendered_line, was_long) =
                        format_line_snippet(&s, first_match_span(regex, &s));
                    if was_long {
                        lines_truncated = true;
                    }
                    lines.push((
                        true,
                        format!("{rel}:{line_no}: {rendered_line}"),
                        (!was_long).then_some(line_no),
                    ));
                    if file_matches >= max_matches_per_file {
                        // Cap reached: keep scanning (without rendering) until the
                        // next match or EOF so truncation is reported honestly.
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
                            let rest = crate::text_encoding::decode_line(line_buf);
                            if regex.is_match(&rest) {
                                limit_hit_in_file = true;
                                break;
                            }
                        }
                        break;
                    }
                }
            }
        }
        if file_matches == 0 {
            return None;
        }
        if mode == GrepMode::Count {
            lines.push((true, format!("{rel}: {file_matches}"), None));
        }
        return Some(FileSearchHit {
            rel,
            lines,
            file_matches,
            lines_truncated,
            limit_hit_in_file,
        });
    }

    let mut all_lines = Vec::new();
    for line_res in reader.split(b'\n') {
        if cancel.is_cancelled() {
            return None;
        }
        let Ok(raw_bytes) = line_res else {
            break;
        };
        let mut s = crate::text_encoding::decode_line(&raw_bytes).into_owned();
        if s.ends_with('\r') {
            s.pop();
        }
        all_lines.push(s);
    }

    search_lines_all(
        rel,
        &all_lines,
        regex,
        mode,
        context_lines,
        max_matches_per_file,
    )
}

/// Shared renderer for a fully decoded line list. Used by the content+context
/// streaming path and by whole-file UTF-16 decoding; handles all three modes.
fn search_lines_all(
    rel: String,
    all_lines: &[String],
    regex: &Regex,
    mode: GrepMode,
    context_lines: usize,
    max_matches_per_file: usize,
) -> Option<FileSearchHit> {
    let mut matching_indices: Vec<usize> = Vec::new();
    let mut limit_hit_in_file = false;
    for (idx, line) in all_lines.iter().enumerate() {
        if regex.is_match(line) {
            if mode == GrepMode::Content && matching_indices.len() >= max_matches_per_file {
                // One probe past the cap: the file had more matches than the
                // per-file limit, which the caller must surface as truncation.
                limit_hit_in_file = true;
                break;
            }
            matching_indices.push(idx);
            if mode == GrepMode::Files {
                return Some(FileSearchHit {
                    rel: rel.clone(),
                    lines: vec![(true, rel.clone(), None)],
                    file_matches: 1,
                    lines_truncated: false,
                    limit_hit_in_file: false,
                });
            }
        }
    }
    if matching_indices.is_empty() {
        return None;
    }
    if mode == GrepMode::Count {
        let count = matching_indices.len();
        let line = format!("{rel}: {count}");
        return Some(FileSearchHit {
            rel,
            lines: vec![(true, line, None)],
            file_matches: count,
            lines_truncated: false,
            limit_hit_in_file: false,
        });
    }

    // GrepMode::Content, with or without context.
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
        if context_lines > 0 {
            if let Some(prev_idx) = prev_emitted_idx {
                if start > prev_idx + 1 {
                    lines.push((false, "--".to_string(), None));
                }
            }
        }
        for i in start..=end {
            if emitted[i] {
                continue;
            }
            emitted[i] = true;
            let line = &all_lines[i];
            let span = if is_match[i] {
                first_match_span(regex, line)
            } else {
                None
            };
            let (rendered_line, was_long) = format_line_snippet(line, span);
            if was_long {
                lines_truncated = true;
            }
            let sep = if is_match[i] { ':' } else { '-' };
            lines.push((
                is_match[i],
                format!("{rel}{sep}{}{sep} {rendered_line}", i + 1),
                (!was_long).then_some(i + 1),
            ));
            prev_emitted_idx = Some(i);
        }
    }

    Some(FileSearchHit {
        rel,
        lines,
        file_matches: matching_indices.len(),
        lines_truncated,
        limit_hit_in_file,
    })
}

// 搜索可能提前停止，不能用已扫描的前缀代表文件版本。仅复核将要展示的文件，
// 超出本次预算时照常返回匹配行，模型可用 read 获取版本。
fn grep_revision(
    store: &super::edit::snapshot::Store,
    path: &Path,
    hit: &FileSearchHit,
    budget: &mut u64,
) -> Option<String> {
    let file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    if len > *budget || len > 10 * 1024 * 1024 {
        return None;
    }
    *budget -= len;
    let mut bytes = Vec::with_capacity(len as usize);
    file.take(len + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 != len {
        return None;
    }
    let mut source = std::str::from_utf8(&bytes).ok()?.lines().enumerate();
    let mut rows = Vec::new();
    let mut remaining = MAX_TOOL_BYTES;
    for (matched, row, number) in hit.lines.iter().take(MAX_TOOL_LINES) {
        if row.len() > remaining {
            break;
        }
        remaining -= row.len();
        let Some(n) = *number else { continue };
        let (_, text) = source.find(|(idx, _)| *idx + 1 == n)?;
        let sep = if *matched { ':' } else { '-' };
        if *row != format!("{}{sep}{n}{sep} {text}", hit.rel) {
            return None;
        }
        rows.push((n, row.clone()));
    }
    if rows.is_empty() {
        return None;
    }
    store.register("grep", path, &bytes, rows)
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
    snapshots: Option<&super::edit::snapshot::Store>,
    cancel: &CancellationToken,
) -> Result<GrepOutcome, String> {
    use ignore::WalkState;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    let scanned_files = AtomicUsize::new(0);
    let mut file_hits: Vec<(PathBuf, FileSearchHit)> = if target.is_file() {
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
            cancel,
        )
        .map(|hit| (target.to_owned(), hit))
        .into_iter()
        .collect()
    } else {
        let collected = Mutex::new(Vec::new());
        let approx_hits = AtomicUsize::new(0);
        let early_cap = match_limit.saturating_mul(4).max(match_limit);
        let threads = std::thread::available_parallelism().map_or(4, |n| n.get().clamp(2, 8));

        struct LocalHits<'a> {
            items: Vec<(PathBuf, FileSearchHit)>,
            line_buf: Vec<u8>,
            collected: &'a Mutex<Vec<(PathBuf, FileSearchHit)>>,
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
                    let rel = display_rel_path(cwd, target, entry.path());
                    if let Some(filter) = glob_filter {
                        let relative = entry.path().strip_prefix(target).unwrap_or(entry.path());
                        if !filter.is_match(relative) && !filter.is_match(&rel) {
                            return WalkState::Continue;
                        }
                    }
                    if scanned_files.fetch_add(1, Ordering::Relaxed) >= MAX_GREP_FILES {
                        return WalkState::Quit;
                    }
                    if let Some(hit) = search_single_file(
                        rel,
                        entry.path(),
                        regex,
                        mode,
                        context_lines,
                        match_limit,
                        &mut local.line_buf,
                        cancel,
                    ) {
                        let inc = match mode {
                            GrepMode::Content => hit.file_matches,
                            GrepMode::Files | GrepMode::Count => 1,
                        };
                        approx_hits.fetch_add(inc, Ordering::Relaxed);
                        local.items.push((entry.into_path(), hit));
                    }
                    WalkState::Continue
                })
            });

        if cancel.is_cancelled() {
            return Err("Search cancelled.".to_string());
        }
        collected.into_inner().unwrap_or_else(|e| e.into_inner())
    };

    file_hits.sort_by(|(_, a), (_, b)| a.rel.cmp(&b.rel));
    let mut snapshot_budget = 16 * 1024 * 1024;

    let mut out_lines = Vec::new();
    let mut total_bytes = 0usize;
    let mut match_count = 0usize;
    let mut file_count = 0usize;
    let mut match_limit_reached = false;
    let mut byte_truncated = false;
    let mut lines_truncated = false;

    'outer: for (path, hit) in file_hits {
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
                    .map(|(_, s, _)| s)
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
                    .map(|(_, s, _)| s)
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
                let limit_hit_in_file = hit.limit_hit_in_file;
                if let Some(store) = snapshots
                    .filter(|_| file_count < 32 && match_count < match_limit && snapshot_budget > 0)
                {
                    if let Some(revision) = grep_revision(store, &path, &hit, &mut snapshot_budget)
                    {
                        let header = format!("[revision={revision}]");
                        if total_bytes + header.len() + 1 > MAX_TOOL_BYTES
                            || out_lines.len() >= MAX_TOOL_LINES
                        {
                            byte_truncated = true;
                            break;
                        }
                        total_bytes += header.len() + 1;
                        out_lines.push(header);
                    }
                }
                for (is_match, formatted, _) in hit.lines {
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
                if limit_hit_in_file && match_count >= match_limit {
                    // A capped file still had matches beyond the limit; surface
                    // the truncation even when it is the last matching file
                    // (single-file searches otherwise end silently at the cap).
                    match_limit_reached = true;
                }
            }
        }
    }

    Ok(GrepOutcome {
        lines: out_lines,
        match_count,
        file_count,
        match_limit_reached,
        file_limit_reached: scanned_files.load(Ordering::Relaxed) > MAX_GREP_FILES,
        byte_truncated,
        lines_truncated,
    })
}

/// Character-index span of the first regex match in `line`, for snippet windowing.
fn first_match_span(regex: &Regex, line: &str) -> Option<(usize, usize)> {
    regex.find(line).map(|m| {
        let start = line[..m.start()].chars().count();
        let len = m.as_str().chars().count();
        (start, start + len)
    })
}

/// Character budget reserved for the `…[N chars]…` fold markers.
const SNIPPET_MARKER_RESERVE: usize = 24;

/// Builds the display snippet for a grep output line.
///
/// Short lines pass through unchanged. Long lines are folded: match lines keep
/// a window around the first match so the hit itself stays visible, while
/// context (non-match) lines keep head and tail like `read`'s folding. Returns
/// the snippet and whether folding happened.
fn format_line_snippet(line: &str, match_span: Option<(usize, usize)>) -> (String, bool) {
    let char_count = line.chars().count();
    if char_count <= MAX_GREP_LINE_CHARS {
        return (line.to_string(), false);
    }
    let Some((m_start, m_end)) = match_span else {
        // No match to preserve (context line): keep head and tail.
        return (
            crate::tools::fold_long_line(line, MAX_GREP_LINE_CHARS),
            true,
        );
    };
    let budget = MAX_GREP_LINE_CHARS
        .saturating_sub(SNIPPET_MARKER_RESERVE)
        .max(16);
    let m_len = (m_end - m_start).min(char_count - m_start);
    let (m_take, match_cut) = if m_len > budget {
        (budget, true)
    } else {
        (m_len, false)
    };
    let side_budget = budget - m_take;
    let head_keep = (side_budget / 3).min(m_start);
    let tail_keep = (side_budget - side_budget / 3).min(char_count - m_end);
    let head_skip = m_start - head_keep;
    let tail_skip = char_count - m_end - tail_keep;

    let mut out = String::with_capacity((MAX_GREP_LINE_CHARS + SNIPPET_MARKER_RESERVE) * 2);
    use std::fmt::Write as _;
    if head_skip > 0 {
        let _ = write!(out, "…[{head_skip} chars]…");
    }
    out.extend(
        line.chars()
            .skip(m_start - head_keep)
            .take(head_keep + m_take),
    );
    if match_cut {
        out.push_str("…[match truncated]");
    }
    out.extend(line.chars().skip(m_end).take(tail_keep));
    if tail_skip > 0 {
        let _ = write!(out, "…[{tail_skip} chars]");
    }
    (out, true)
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

fn err_output(msg: &str) -> ToolExecutionOutput {
    ToolExecutionOutput::error(msg)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::ToolContext;
    use serde_json::json;
    use tokio_util::sync::CancellationToken;

    struct WsDir(std::path::PathBuf);

    impl WsDir {
        fn new(tag: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("pragent-grep-{tag}-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for WsDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn ctx_for(dir: &std::path::Path) -> ToolContext {
        ToolContext {
            cwd: dir.to_path_buf(),
            ..Default::default()
        }
    }

    #[test]
    fn glob_tokens_keep_commas_inside_brace_alternation() {
        assert_eq!(
            split_glob_tokens("*.{rs,ts},src/**/*.md").collect::<Vec<_>>(),
            vec!["*.{rs,ts}".to_string(), "src/**/*.md".to_string()]
        );
        let filter = compile_glob_filter("*.{rs,ts}").unwrap();
        assert!(filter.is_match("main.rs"));
        assert!(filter.is_match("main.ts"));
        assert!(!filter.is_match("main.py"));
    }

    #[test]
    fn glob_rejects_malformed_filters_and_keeps_class_commas() {
        for pattern in ["*.{rs,ts", "file[", ", ,"] {
            assert!(compile_glob_filter(pattern).is_err());
        }
        let filter = compile_glob_filter("[a,b].rs,*.md").unwrap();
        assert!(filter.is_match("folder/,.rs"));
        assert!(filter.is_match("readme.md"));
        assert!(!filter.is_match("other.rs"));
    }

    #[tokio::test]
    async fn brace_globs_filter_files_relative_to_search_dir_and_respect_gitignore() {
        let ws = WsDir::new("brace");
        let ctx = ctx_for(&ws.0);
        std::fs::create_dir_all(ws.0.join("pkg/src/nested")).unwrap();
        std::fs::write(ws.0.join("pkg/.gitignore"), "ignored.ts\n").unwrap();
        for name in [
            "src/a.ts",
            "src/b.tsx",
            "src/ignored.ts",
            "src/c.js",
            "src/nested/d.ts",
            "README.md",
            "root.ts",
        ] {
            std::fs::write(ws.0.join("pkg").join(name), "needle").unwrap();
        }
        for glob in [
            "./src/*.{ts,tsx},*.md",
            r"src\*.{ts,tsx},*.md",
            "pkg/src/*.{ts,tsx},*.md",
        ] {
            let text = grep_text(
                json!({"path":"pkg", "pattern":"needle", "glob":glob, "mode":"files"}),
                &ctx,
            )
            .await;
            assert_eq!(text, "pkg/README.md\npkg/src/a.ts\npkg/src/b.tsx", "{glob}");
        }
        let text = grep_text(
            json!({"path":"pkg", "pattern":"needle", "glob":"src/**/*.{ts,tsx}", "mode":"files"}),
            &ctx,
        )
        .await;
        assert!(text.contains("pkg/src/nested/d.ts"));
        assert!(!text.contains("root.ts"));
    }

    #[tokio::test]
    async fn regex_errors_never_silently_change_the_search() {
        let ws = WsDir::new("invalid-regex");
        let ctx = ctx_for(&ws.0);
        std::fs::write(ws.0.join("f"), "call(\n").unwrap();
        for pattern in ["call(", "(?=call)"] {
            let out = GrepTool
                .execute(json!({"pattern":pattern}), &ctx, CancellationToken::new())
                .await
                .unwrap();
            assert!(out.is_error);
            assert!(
                matches!(&out.content[0], ToolResultContentPart::Text {text} if text.contains("literal: true"))
            );
        }
        assert_eq!(
            grep_text(json!({"pattern":"call(","literal":true}), &ctx).await,
            "f:1: call("
        );
    }

    async fn grep_text(args: serde_json::Value, ctx: &ToolContext) -> String {
        let out = GrepTool
            .execute(args, ctx, CancellationToken::new())
            .await
            .unwrap();
        assert!(!out.is_error, "grep call failed: {:?}", out.content);
        match &out.content[0] {
            crate::llm::ToolResultContentPart::Text { text } => text.clone(),
            other => panic!("expected text part, got {other:?}"),
        }
    }

    fn utf16_bytes(text: &str, bom: Option<bool>) -> Vec<u8> {
        let mut bytes = match bom {
            Some(true) => crate::text_encoding::UTF16LE_BOM_BYTES.to_vec(),
            Some(false) => crate::text_encoding::UTF16BE_BOM_BYTES.to_vec(),
            None => Vec::new(),
        };
        let le = bom.unwrap_or(true);
        for unit in text.encode_utf16() {
            if le {
                bytes.extend_from_slice(&unit.to_le_bytes());
            } else {
                bytes.extend_from_slice(&unit.to_be_bytes());
            }
        }
        bytes
    }

    fn utf8_bom_bytes(text: &str) -> Vec<u8> {
        let mut bytes = crate::text_encoding::UTF8_BOM_BYTES.to_vec();
        bytes.extend_from_slice(text.as_bytes());
        bytes
    }

    #[tokio::test]
    async fn grep_finds_matches_in_utf16_le_be_and_bom_less_files_like_read() {
        let ws = WsDir::new("utf16");
        let ctx = ctx_for(&ws.0);
        let body = "alpha line\nneedle here\ngamma\nneedle again\n";
        for (name, bytes) in [
            ("le.txt", utf16_bytes(body, Some(true))),
            ("be.txt", utf16_bytes(body, Some(false))),
            ("nobom.txt", utf16_bytes(body, None)),
        ] {
            std::fs::write(ws.0.join(name), bytes).unwrap();
        }

        let text = grep_text(
            json!({ "pattern": "needle", "path": ".", "mode": "content" }),
            &ctx,
        )
        .await;
        for name in ["le.txt", "be.txt", "nobom.txt"] {
            assert!(text.contains(&format!("{name}:2: needle here")), "{text}");
            assert!(text.contains(&format!("{name}:4: needle again")), "{text}");
        }

        // Same behavior on the single-file context path.
        let single = grep_text(
            json!({ "pattern": "needle", "path": "be.txt", "mode": "content" }),
            &ctx,
        )
        .await;
        assert!(single.contains("be.txt:2: needle here"), "{single}");
        assert!(single.contains("be.txt:4: needle again"), "{single}");
    }

    #[tokio::test]
    async fn grep_utf16_files_and_count_modes_match_read() {
        let ws = WsDir::new("utf16-modes");
        let ctx = ctx_for(&ws.0);
        std::fs::write(
            ws.0.join("a.txt"),
            utf16_bytes("x\nneedle\ny\n", Some(true)),
        )
        .unwrap();
        std::fs::write(ws.0.join("b.txt"), utf16_bytes("needle\nneedle\n", None)).unwrap();
        std::fs::write(ws.0.join("plain.txt"), "no match here\n").unwrap();

        let files = grep_text(json!({ "pattern": "needle", "mode": "files" }), &ctx).await;
        assert!(files.contains("a.txt"), "{files}");
        assert!(files.contains("b.txt"), "{files}");
        assert!(!files.contains("plain.txt"), "{files}");

        let count = grep_text(json!({ "pattern": "needle", "mode": "count" }), &ctx).await;
        assert!(count.contains("a.txt: 1"), "{count}");
        assert!(count.contains("b.txt: 2"), "{count}");
    }

    #[tokio::test]
    async fn grep_utf8_bom_and_gbk_files_still_match() {
        let ws = WsDir::new("encodings");
        let ctx = ctx_for(&ws.0);
        std::fs::write(ws.0.join("bom.txt"), utf8_bom_bytes("hello\nneedle\n")).unwrap();
        let mut gbk = Vec::new();
        gbk.extend_from_slice("之前\n".as_bytes());
        gbk.extend_from_slice(&[0xD6, 0xD0, 0xCE, 0xC4]); // "中文" in GBK
        gbk.extend_from_slice(b" needle\n");
        std::fs::write(ws.0.join("gbk.txt"), gbk).unwrap();

        let text = grep_text(json!({ "pattern": "needle", "mode": "content" }), &ctx).await;
        assert!(text.contains("bom.txt:2: needle"), "{text}");
        assert!(text.contains("gbk.txt:2: 中文 needle"), "{text}");
    }

    #[tokio::test]
    async fn grep_binary_file_is_skipped() {
        let ws = WsDir::new("binary");
        let ctx = ctx_for(&ws.0);
        let mut png = vec![0x89, b'P', b'N', b'G'];
        png.extend(std::iter::repeat_n(0u8, 64));
        png.extend_from_slice(b"needle");
        std::fs::write(ws.0.join("img.png"), png).unwrap();

        let text = grep_text(json!({ "pattern": "needle" }), &ctx).await;
        assert_eq!(text, "No matches found.");
    }

    #[tokio::test]
    async fn grep_context_mode_keeps_line_numbers_and_separators() {
        let ws = WsDir::new("context");
        let ctx = ctx_for(&ws.0);
        std::fs::write(
            ws.0.join("c.txt"),
            "l1\nl2\nmatch\nl4\nl5\n\nl7\nmatch\nl9\n",
        )
        .unwrap();

        let text = grep_text(
            json!({ "pattern": "match", "path": "c.txt", "context": 1 }),
            &ctx,
        )
        .await;
        assert!(text.contains("c.txt-2- l2"), "{text}");
        assert!(text.contains("c.txt:3: match"), "{text}");
        assert!(text.contains("c.txt-4- l4"), "{text}");
        assert!(text.contains("--"), "{text}");
        assert!(text.contains("c.txt-7- l7"), "{text}");
        assert!(text.contains("c.txt:8: match"), "{text}");

        let details_count = {
            let out = GrepTool
                .execute(
                    json!({ "pattern": "match", "path": "c.txt", "context": 1, "limit": 1 }),
                    &ctx,
                    CancellationToken::new(),
                )
                .await
                .unwrap();
            let crate::llm::ToolResultContentPart::Text { text } = &out.content[0] else {
                panic!("expected text");
            };
            assert!(text.contains("c.txt:3: match"), "{text}");
            out.details.clone().unwrap()
        };
        assert_eq!(details_count["matchCount"], 1);
    }

    #[tokio::test]
    async fn grep_limit_visibility_on_single_file_and_directory() {
        let ws = WsDir::new("limit");
        let ctx = ctx_for(&ws.0);
        let body: String = (1..=5).map(|i| format!("needle {i}\n")).collect();
        std::fs::write(ws.0.join("solo.txt"), body.clone()).unwrap();
        std::fs::write(ws.0.join("other.txt"), body).unwrap();

        // Single file: cap is per file; a later match beyond the cap must surface truncation.
        let text = grep_text(
            json!({ "pattern": "needle", "path": "solo.txt", "limit": 2 }),
            &ctx,
        )
        .await;
        assert!(text.contains("solo.txt:1: needle 1"), "{text}");
        assert!(text.contains("solo.txt:2: needle 2"), "{text}");
        assert!(text.contains("Limit of 2"), "{text}");

        // Directory mode still reports the limit when capped early.
        let text = grep_text(
            json!({ "pattern": "needle", "path": ".", "limit": 3 }),
            &ctx,
        )
        .await;
        assert!(text.contains("Limit of 3"), "{text}");
    }

    #[tokio::test]
    async fn grep_long_match_line_keeps_the_match_visible() {
        let ws = WsDir::new("snippet");
        let ctx = ctx_for(&ws.0);
        let mut long = "x".repeat(2000);
        long.push_str("NEEDLE");
        long.push_str(&"y".repeat(2000));
        std::fs::write(ws.0.join("long.txt"), format!("{long}\n")).unwrap();

        let text = grep_text(json!({ "pattern": "NEEDLE", "path": "long.txt" }), &ctx).await;
        let line = text.lines().next().unwrap();
        assert!(line.contains("NEEDLE"), "match lost from snippet: {line}");
        assert!(line.contains("chars"), "expected fold marker: {line}");
        assert!(line.chars().count() < 2000, "snippet not shortened: {line}");
        assert!(text.contains("shortened"), "{text}");
    }

    #[tokio::test]
    async fn grep_long_context_line_folds_head_and_tail() {
        let ws = WsDir::new("ctx-fold");
        let ctx = ctx_for(&ws.0);
        let mut ctx_line = "p".repeat(2000);
        ctx_line.push_str("MID");
        ctx_line.push_str(&"q".repeat(2000));
        std::fs::write(ws.0.join("f.txt"), format!("{ctx_line}\nmatch line\n")).unwrap();

        let text = grep_text(
            json!({ "pattern": "match line", "path": "f.txt", "context": 1 }),
            &ctx,
        )
        .await;
        assert!(text.contains("chars folded"), "{text}");
        assert!(
            !text.contains("MID"),
            "context folding keeps head and tail, so the middle is dropped"
        );
        assert!(text.contains("f.txt:2: match line"), "{text}");
    }

    #[tokio::test]
    async fn grep_missing_or_empty_pattern_gives_correction_examples() {
        let ws = WsDir::new("params");
        let ctx = ctx_for(&ws.0);

        let missing = GrepTool
            .execute(json!({}), &ctx, CancellationToken::new())
            .await
            .unwrap();
        assert!(missing.is_error);
        let crate::llm::ToolResultContentPart::Text { text: miss_txt } = &missing.content[0] else {
            panic!("expected text");
        };
        assert!(miss_txt.contains("\"pattern\""), "{miss_txt}");
        assert!(miss_txt.contains("ls"), "{miss_txt}");

        let empty = GrepTool
            .execute(json!({ "pattern": "" }), &ctx, CancellationToken::new())
            .await
            .unwrap();
        assert!(empty.is_error);
        let crate::llm::ToolResultContentPart::Text { text: empty_txt } = &empty.content[0] else {
            panic!("expected text");
        };
        assert!(empty_txt.contains("\\s+"), "{empty_txt}");
    }

    #[tokio::test]
    async fn grep_literal_space_pattern_is_matched_verbatim() {
        let ws = WsDir::new("spaces");
        let ctx = ctx_for(&ws.0);
        std::fs::write(ws.0.join("s.txt"), "two  spaces\nno doubles\n").unwrap();

        // Double-space literal pattern keeps its spaces (no trimming).
        let text = grep_text(
            json!({ "pattern": "two  spaces", "literal": true, "path": "s.txt" }),
            &ctx,
        )
        .await;
        assert!(text.contains("s.txt:1: two  spaces"), "{text}");

        let text = grep_text(
            json!({ "pattern": " ", "literal": true, "path": "s.txt" }),
            &ctx,
        )
        .await;
        assert!(text.contains("s.txt:1"), "{text}");
        assert!(text.contains("s.txt:2"), "{text}");
    }
}
