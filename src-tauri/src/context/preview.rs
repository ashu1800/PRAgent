//! Deterministic excerpts for tool results. All offsets refer to the saved output.
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt::Write;

use serde_json::Value;

use crate::tools::{truncate_utf8_prefix, truncate_utf8_suffix};

const MAX_LINE: usize = 440;
const MAX_CANDIDATES: usize = 32;

/// Keep the preview reproducible across retries. The query is only a ranking hint,
/// never part of the saved excerpt or of the index.
pub(super) fn render(
    tool: &str,
    text: &str,
    id: &str,
    details: &Value,
    intent: &str,
    budget: usize,
) -> String {
    let terms = keywords(intent);
    let mut first = Vec::new();
    let mut last = VecDeque::with_capacity(MAX_CANDIDATES);
    let mut best = BTreeSet::new();
    let mut lines = 0;
    for (i, line) in text.lines().enumerate() {
        lines = i + 1;
        if line.trim().is_empty() {
            continue;
        }
        if first.len() < MAX_CANDIDATES {
            first.push((lines, line));
        }
        if last.len() == MAX_CANDIDATES {
            last.pop_front();
        }
        last.push_back((lines, line));
        let (score, pos) = rank(line, &terms);
        if score > 0 {
            best.insert((score, lines, pos, line));
            if best.len() > MAX_CANDIDATES {
                best.pop_first();
            }
        }
    }
    let mut out = format!(
        "[Excerpt of {tool} output, {} bytes, {lines} lines. Use context_search with result_id=\"{id}\" and query or 1-based offset for saved lines.]\n",
        text.len()
    );
    if tool == "bash" {
        if let Some(code) = details["exitCode"].as_i64() {
            let _ = writeln!(out, "Exit code {code}");
        }
    } else if tool == "grep" {
        if let Some(count) = details["matches"]
            .as_array()
            .map(|rows| rows.len() as u64)
            .or_else(|| details["matchCount"].as_u64())
        {
            let _ = writeln!(out, "Matches reported by grep: {count}");
        }
        if details["truncated"] == true
            || details["incomplete"].is_string()
            || text.starts_with("Found 250 of ")
        {
            out.push_str("Search incomplete. This snapshot contains only the returned matches. Narrow the original search for more.\n");
        }
    } else if tool == "web_fetch" {
        if let Some(next) = details["webFetch"]["nextOffset"].as_u64() {
            let _ = writeln!(
                out,
                "Only the fetched page is indexed. Continue web_fetch with offset={next}."
            );
        }
    } else if tool == "read" {
        let next = details["nextOffset"].as_u64().or_else(|| {
            let end = details["lines"].as_array()?.last()?["number"].as_u64()?;
            (end < details["totalLines"].as_u64()?).then(|| end + 1)
        });
        if let Some(next) = next {
            let _ = writeln!(
                out,
                "Only the returned page is indexed. Continue read with offset={next}."
            );
        }
        if details["linesFolded"] == true {
            out.push_str("The original read folded long lines.\n");
        }
    }
    if let Some(shape) = json_shape(text) {
        let _ = writeln!(out, "{}", truncate_utf8_prefix(&shape, 256));
    }

    // Reserve both ends, then prefer diagnostics, headings and matches over
    // progress noise. Sorting the chosen lines preserves stack trace order.
    let mut kept = BTreeMap::new();
    let mut remaining = budget.saturating_sub(out.len());
    let mut add = |n: usize, line: &str, pos: usize| {
        if remaining < 42 || kept.contains_key(&n) {
            return;
        }
        let prefix = format!("{n}| ");
        let excerpt = excerpt(line, pos, MAX_LINE.min(remaining - prefix.len() - 1));
        remaining -= prefix.len() + excerpt.len() + 1;
        kept.insert(n, format!("{prefix}{excerpt}\n"));
    };
    if let Some(&(n, line)) = first.first() {
        add(n, line, rank(line, &terms).1);
    }
    if let Some(&(n, line)) = last.back() {
        add(n, line, rank(line, &terms).1);
    }
    for (_, n, pos, line) in best.into_iter().rev() {
        add(n, line, pos);
    }
    for (head, tail) in first.into_iter().zip(last.into_iter().rev()) {
        add(head.0, head.1, 0);
        add(tail.0, tail.1, 0);
    }
    for line in kept.into_values() {
        out.push_str(&line);
    }
    out
}

fn keywords(intent: &str) -> Vec<String> {
    let mut result = Vec::new();
    for term in intent.split(|c: char| !c.is_alphanumeric() && c != '_') {
        if (4..=72).contains(&term.len()) {
            let word = term.to_ascii_lowercase();
            if !result.contains(&word) {
                result.push(word);
            }
            if result.len() == 10 {
                break;
            }
        }
    }
    result
}

fn rank(line: &str, terms: &[String]) -> (usize, usize) {
    const DIAGNOSTICS: &[&str] = &[
        "error:",
        "error[",
        "fatal",
        "exception",
        "panicked",
        "assertion failed",
        "failed:",
        "failure",
        "traceback",
        "错误",
        "异常",
        "失败",
        "超时",
    ];
    // Most very short lines in tabular output have nothing to rank.
    if line.len() < 4 {
        return (0, 0);
    }
    let lower = line.to_ascii_lowercase();
    let mut score = 0;
    let mut pos = 0;
    if let Some(offset) = DIAGNOSTICS.iter().find_map(|marker| lower.find(marker)) {
        score = 20;
        pos = offset;
    } else if lower.starts_with('#') || lower.contains("test result:") || lower.contains("warning:")
    {
        score = 4;
    }
    for term in terms {
        if let Some(offset) = lower.find(term) {
            if score == 0 {
                pos = offset;
            }
            score += 2;
        }
    }
    (score, pos)
}

fn excerpt(line: &str, pos: usize, limit: usize) -> String {
    if line.len() <= limit {
        return line.to_owned();
    }
    let budget = limit - "… …".len();
    if pos > budget / 2 {
        let start = line.floor_char_boundary(pos - budget / 3);
        return format!("…{}…", truncate_utf8_prefix(&line[start..], budget));
    }
    let left = budget * 2 / 3;
    format!(
        "{}… {}",
        truncate_utf8_prefix(line, left),
        truncate_utf8_suffix(line, budget - left)
    )
}

fn json_shape(text: &str) -> Option<String> {
    if text.len() > 512 * 1024 || !text.trim_start().starts_with(['{', '[']) {
        return None;
    }
    let data = serde_json::from_str::<Value>(text).ok()?;
    let (prefix, fields) = match &data {
        Value::Array(items) => (
            format!("JSON array ({} items)", items.len()),
            items.first().and_then(Value::as_object),
        ),
        Value::Object(fields) => (
            format!("JSON object ({} fields)", fields.len()),
            Some(fields),
        ),
        _ => return None,
    };
    let Some(fields) = fields else {
        return Some(prefix);
    };
    let keys: Vec<_> = fields
        .keys()
        .take(10)
        .map(|s| truncate_utf8_prefix(s, 40))
        .collect();
    Some(format!("{prefix}, sample keys {keys:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn middle_diagnostics_and_requested_terms_survive_large_utf8_output() {
        let padding = "building...\n".repeat(2000);
        let text = format!("start\n{padding}error: missing dependency\n任务超时\n{padding}last");
        let out = render(
            "bash",
            &text,
            "r_test",
            &json!({"exitCode":0}),
            "依赖",
            2048,
        );
        assert!(out.len() <= 2048);
        for expected in [
            "start",
            "error: missing dependency",
            "任务超时",
            "last",
            "Exit code 0",
            "r_test",
        ] {
            assert!(out.contains(expected), "missing {expected}");
        }
        let long = format!("{}needle中{}", "开".repeat(20_000), "尾".repeat(20_000));
        let out = render("mcp__s__t", &long, "r_test", &Value::Null, "needle", 2048);
        assert!(out.contains("needle中") && out.len() <= 2048);
    }

    #[test]
    fn retains_source_limits_and_json_shape() {
        let text = "a\n".repeat(15000);
        let out = render(
            "grep",
            &text,
            "r_test",
            &json!({"matchCount": 20, "truncated":true}),
            "",
            4096,
        );
        assert!(out.contains("incomplete") && out.contains("20"));
        let out = render(
            "web_fetch",
            &text,
            "r_test",
            &json!({"webFetch":{"nextOffset":630}}),
            "",
            4096,
        );
        assert!(out.contains("offset=630"));
        let out = render(
            "bash",
            r#"[{"name":"one"},{"name":"two"}]"#,
            "r_test",
            &Value::Null,
            "",
            4096,
        );
        assert!(out.contains("2 items") && out.contains("name"));
    }
}
