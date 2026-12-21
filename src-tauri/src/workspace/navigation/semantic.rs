//! 只返回当前文档的必要字段，避免将语言服务的完整对象和外部文档送入上下文。
use super::{Diagnostic, DocumentSymbol, Language, NavigationResult, MAX_RESULTS};
use crate::tools::truncate_utf8_prefix;
use serde_json::Value;

pub(super) fn hover(result: &Value, language: Language) -> NavigationResult {
    let value = if language == Language::TypeScript {
        &result["displayString"]
    } else {
        &result["contents"]
    };
    let Some(text) = value.as_str().or_else(|| value["value"].as_str()) else {
        return NavigationResult::Unavailable;
    };
    let shown = truncate_utf8_prefix(text, 2048);
    NavigationResult::Hover {
        text: shown.into(),
        limited: shown.len() < text.len(),
    }
}

// tsserver 坐标是 1 起，LSP 坐标是 0 起，两者的列均为 UTF-16。
fn coordinates(value: &Value, ts: bool) -> Option<(u32, u32)> {
    let n = |key: &str| u32::try_from(value[key].as_u64()?).ok();
    if ts {
        let (line, column) = (n("line")?, n("offset")?);
        (line > 0 && column > 0).then_some((line, column))
    } else {
        Some((n("line")?.checked_add(1)?, n("character")?.checked_add(1)?))
    }
}

pub(super) fn symbols(result: &Value, language: Language) -> NavigationResult {
    let ts = language == Language::TypeScript;
    let children = if ts { "childItems" } else { "children" };
    let roots = if ts { &result[children] } else { result };
    let mut stack: Vec<_> = roots.as_array().into_iter().flatten().rev().collect();
    let mut items = Vec::new();
    let mut limited = false;
    while let Some(item) = stack.pop() {
        if items.len() == MAX_RESULTS {
            limited = true;
            break;
        }
        stack.extend(item[children].as_array().into_iter().flatten().rev());
        let name = &item[if ts { "text" } else { "name" }];
        let start = if ts {
            item.pointer("/nameSpan/start")
                .unwrap_or(&item["spans"][0]["start"])
        } else {
            &item["selectionRange"]["start"]
        };
        let (Some(name), Some((line, column))) = (name.as_str(), coordinates(start, ts)) else {
            limited = true;
            continue;
        };
        let shown = truncate_utf8_prefix(name, 160);
        limited |= shown.len() < name.len();
        items.push(DocumentSymbol {
            name: shown.into(),
            line,
            column,
        });
    }
    NavigationResult::Symbols { items, limited }
}

pub(super) fn diagnostics(result: &Value, language: Language) -> NavigationResult {
    let ts = language == Language::TypeScript;
    let values = if ts { result } else { &result["items"] };
    let Some(values) = values.as_array() else {
        return NavigationResult::Unavailable;
    };
    let mut items = Vec::new();
    let mut limited = values.len() > 20;
    for value in values.iter().take(20) {
        let start = if ts {
            &value["startLocation"]
        } else {
            &value["range"]["start"]
        };
        let (Some(message), Some((line, column))) =
            (value["message"].as_str(), coordinates(start, ts))
        else {
            limited = true;
            continue;
        };
        let severity = match (value["category"].as_str(), value["severity"].as_u64()) {
            (Some("error"), _) | (_, Some(1)) => "error",
            (Some("warning"), _) | (_, Some(2)) => "warning",
            _ => "info",
        };
        let shown = truncate_utf8_prefix(message, 400);
        limited |= shown.len() < message.len();
        items.push(Diagnostic {
            line,
            column,
            severity,
            message: shown.into(),
        });
    }
    NavigationResult::Diagnostics { items, limited }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn preserves_utf8_boundaries_and_limits_semantic_results() {
        let long = "中文😀".repeat(300);
        let tip = hover(&json!({"contents":{"value":long}}), Language::Rust);
        assert!(
            matches!(tip, NavigationResult::Hover { text, limited: true } if text.len() <= 2048 && long.starts_with(&text))
        );
        let symbol = json!({"name":"字段","selectionRange":{"start":{"line":1,"character":5}}});
        let result = symbols(&Value::Array(vec![symbol; MAX_RESULTS + 1]), Language::Rust);
        assert!(
            matches!(result, NavigationResult::Symbols { items, limited: true }
            if items.len() == MAX_RESULTS && (items[0].line, items[0].column) == (2, 6))
        );
        let warning =
            json!({"message":long,"category":"warning","startLocation":{"line":2,"offset":6}});
        let result = diagnostics(&Value::Array(vec![warning; 21]), Language::TypeScript);
        let NavigationResult::Diagnostics { items, limited } = result else {
            unreachable!()
        };
        assert!(limited);
        assert_eq!(items.len(), 20);
        assert_eq!(
            (items[0].line, items[0].column, items[0].severity),
            (2, 6, "warning")
        );
        assert!(items[0].message.len() <= 400 && long.starts_with(&items[0].message));
    }

    #[test]
    fn a_missing_report_is_not_a_clean_diagnostic_result() {
        assert!(matches!(
            diagnostics(&json!({}), Language::Rust),
            NavigationResult::Unavailable
        ));
        assert!(matches!(diagnostics(&json!({"items":[]}), Language::Rust),
            NavigationResult::Diagnostics { items, limited: false } if items.is_empty()));
    }
}
