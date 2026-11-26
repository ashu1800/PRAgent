use async_trait::async_trait;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::AppResult;
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::{
    build_structured_diff, resolve_workspace_write_path, AgentTool, ToolContext,
    ToolExecutionOutput,
};

const MAX_EDIT_FILE_BYTES: u64 = 10 * 1024 * 1024; // 10 MB

pub struct EditTool;

#[async_trait]
impl AgentTool for EditTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "edit".to_string(),
            description: "Edit a file by replacing exact text. oldText must match uniquely (including whitespace). Prefer this over write for modifying existing files.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Path to the file to edit (relative or absolute)" },
                    "oldText": { "type": "string", "description": "Exact text to find and replace (must match uniquely)" },
                    "newText": { "type": "string", "description": "New text to replace the matched text with" }
                },
                "required": ["path", "oldText", "newText"]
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
        let Some(old_text) = args.get("oldText").and_then(|v| v.as_str()) else {
            return Ok(err_output("Missing required parameter: oldText"));
        };
        let Some(new_text) = args.get("newText").and_then(|v| v.as_str()) else {
            return Ok(err_output("Missing required parameter: newText"));
        };
        if raw_path.is_empty() {
            return Ok(err_output("Missing required parameter: path"));
        }

        let resolved = match resolve_workspace_write_path(&ctx.cwd, raw_path) {
            Ok(p) => p,
            Err(e) => return Ok(err_output(&e.to_string())),
        };
        if !resolved.exists() {
            return Ok(err_output(&format!(
                "File not found: {}",
                resolved.display()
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

        let raw_content = tokio::fs::read_to_string(&resolved).await?;
        let (has_bom, without_bom) = match raw_content.strip_prefix('\u{FEFF}') {
            Some(s) => (true, s),
            None => (false, raw_content.as_str()),
        };

        let is_crlf = detect_crlf(without_bom);
        let (content_lf, lf_to_raw) = normalize_lf_with_map(without_bom);
        let old_lf = old_text.replace("\r\n", "\n");
        let new_lf = new_text.replace("\r\n", "\n");

        // 1. Exact match in LF-normalized content
        let exact_matches: Vec<(usize, usize)> = content_lf
            .match_indices(&old_lf)
            .map(|(start, m)| (start, start + m.len()))
            .collect();

        let (match_start, match_end) = if exact_matches.len() == 1 {
            exact_matches[0]
        } else if exact_matches.len() > 1 {
            return Ok(err_output(&format!(
                "Found {} occurrences of the text in {raw_path}. The text must be unique. Please provide more surrounding context.",
                exact_matches.len()
            )));
        } else {
            // 2. Fuzzy line-end-trimmed fallback
            let fuzzy = find_fuzzy_line_matches(&content_lf, &old_lf);
            if fuzzy.is_empty() {
                return Ok(err_output(&format!(
                    "Could not find the exact text in {raw_path}. The oldText must match exactly including whitespace and newlines."
                )));
            }
            if fuzzy.len() > 1 {
                return Ok(err_output(&format!(
                    "Found {} fuzzy occurrences of the text in {raw_path}. Please provide more surrounding context.",
                    fuzzy.len()
                )));
            }
            fuzzy[0]
        };

        let mut updated_lf = String::with_capacity(content_lf.len() + new_lf.len());
        updated_lf.push_str(&content_lf[..match_start]);
        updated_lf.push_str(&new_lf);
        updated_lf.push_str(&content_lf[match_end..]);

        if updated_lf == content_lf {
            return Ok(err_output(&format!(
                "No changes made to {raw_path}. The replacement produced identical content."
            )));
        }

        let (diff, hunks, added, removed, first_changed) =
            build_structured_diff(&content_lf, &updated_lf);

        // Preserve original byte line endings outside the replaced slice so mixed-ending files aren't clobbered.
        let raw_start = lf_to_raw[match_start];
        let raw_end = lf_to_raw[match_end];
        let matched_raw = &without_bom[raw_start..raw_end];
        let use_crlf_for_insert = if matched_raw.contains("\r\n") {
            true
        } else if matched_raw.contains('\n') {
            false
        } else {
            is_crlf
        };
        let inserted_raw = if use_crlf_for_insert {
            new_lf.replace('\n', "\r\n")
        } else {
            new_lf
        };

        let mut final_text = String::with_capacity(without_bom.len() + inserted_raw.len() + 3);
        if has_bom {
            final_text.push('\u{FEFF}');
        }
        final_text.push_str(&without_bom[..raw_start]);
        final_text.push_str(&inserted_raw);
        final_text.push_str(&without_bom[raw_end..]);

        crate::config::write_file_atomic(&resolved, final_text.as_bytes())?;

        Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text {
                text: format!("Successfully replaced text in {raw_path} (+{added} -{removed})."),
            }],
            is_error: false,
            details: Some(json!({
                "path": raw_path,
                "diff": diff,
                "hunks": hunks,
                "addedLines": added,
                "removedLines": removed,
                "firstChangedLine": first_changed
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

fn detect_crlf(text: &str) -> bool {
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count();
    crlf > 0 && crlf * 2 >= lf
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

fn err_output(msg: &str) -> ToolExecutionOutput {
    ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text {
            text: msg.to_string(),
        }],
        is_error: true,
        details: None,
    }
}
