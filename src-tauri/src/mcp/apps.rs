use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;

use super::resources;

const MAX_HTML_BYTES: usize = 256 * 1024;

pub(super) fn model_visible(tool: &Value) -> bool {
    match tool.pointer("/_meta/ui/visibility") {
        None => true,
        Some(value) => value
            .as_array()
            .is_some_and(|entries| entries.iter().any(|entry| entry.as_str() == Some("model"))),
    }
}

pub(super) fn resource_uri(tool: &Value) -> Option<String> {
    tool.pointer("/_meta/ui/resourceUri")
        .and_then(Value::as_str)
        .filter(|uri| valid_uri(uri))
        .map(str::to_owned)
}

pub(super) fn valid_uri(uri: &str) -> bool {
    uri.starts_with("ui://") && !uri.contains(['{', '}']) && resources::valid_uri(uri)
}

fn is_preview_mime(mime: &str) -> bool {
    let mut parameters = mime.split(';').map(str::trim);
    if !parameters
        .next()
        .is_some_and(|kind| kind.eq_ignore_ascii_case("text/html"))
    {
        return false;
    }
    let mut profile = false;
    let mut charset = false;
    for parameter in parameters {
        let Some((name, value)) = parameter.split_once('=') else {
            return false;
        };
        let value = value.trim();
        let value = value
            .strip_prefix('"')
            .and_then(|inner| inner.strip_suffix('"'))
            .unwrap_or(value);
        match name.trim().to_ascii_lowercase().as_str() {
            "profile" if !profile && value.eq_ignore_ascii_case("mcp-app") => profile = true,
            "charset" if !charset && value.eq_ignore_ascii_case("utf-8") => charset = true,
            _ => return false,
        }
    }
    profile
}

pub(super) fn parse_preview(uri: &str, result: &Value) -> Result<String, String> {
    let invalid = || "Invalid MCP App preview response.".to_string();
    let contents = result
        .get("contents")
        .and_then(Value::as_array)
        .filter(|entries| entries.len() == 1)
        .ok_or_else(invalid)?;
    let entry = &contents[0];
    if entry.get("uri").and_then(Value::as_str) != Some(uri)
        || !entry
            .get("mimeType")
            .and_then(Value::as_str)
            .is_some_and(is_preview_mime)
    {
        return Err(invalid());
    }

    let too_large = || "MCP App preview exceeds the 256 KiB limit.".to_string();
    match (entry.get("text"), entry.get("blob")) {
        (Some(text), None) => {
            let text = text.as_str().ok_or_else(invalid)?;
            if text.len() > MAX_HTML_BYTES {
                return Err(too_large());
            }
            Ok(text.to_owned())
        }
        (None, Some(blob)) => {
            let blob = blob.as_str().ok_or_else(invalid)?;
            if blob.len() > MAX_HTML_BYTES.div_ceil(3) * 4 {
                return Err(too_large());
            }
            let bytes = STANDARD.decode(blob).map_err(|_| invalid())?;
            if bytes.len() > MAX_HTML_BYTES {
                return Err(too_large());
            }
            String::from_utf8(bytes).map_err(|_| invalid())
        }
        _ => Err(invalid()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn preview_accepts_text_or_utf8_blob_and_rejects_ambiguous_contents() {
        let uri = "ui://notes/preview";
        let html = "<h2>笔记</h2>";
        let mime = "text/html; charset=UTF-8; profile=\"mcp-app\"";
        let read = |entry| parse_preview(uri, &json!({"contents": [entry]}));
        assert_eq!(
            read(json!({"uri": uri, "mimeType": mime, "blob": STANDARD.encode(html)})).unwrap(),
            html
        );
        assert!(read(json!({"uri": uri, "mimeType": mime, "blob": "/w=="})).is_err());
        assert!(read(json!({"uri": uri, "mimeType": mime, "text": html, "blob": "YQ=="})).is_err());
        assert!(read(
            json!({"uri": uri, "mimeType": format!("{mime}; profile=other"), "text": html})
        )
        .is_err());
        let entry = json!({"uri": uri, "mimeType": mime, "text": html});
        assert!(parse_preview(uri, &json!({"contents": [&entry, &entry]})).is_err());
    }
}
