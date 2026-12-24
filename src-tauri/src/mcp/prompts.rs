use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::Value;

use crate::tools::{truncate_utf8_prefix, MAX_TOOL_BYTES};

use super::resources;

const MAX_LOCATOR_BYTES: usize = 2048;
const MAX_PAGE_ENTRIES: usize = 50;
const MAX_PROMPT_NAME_BYTES: usize = 256;
const MAX_TITLE_BYTES: usize = 256;
const MAX_DESCRIPTION_BYTES: usize = 512;
const MAX_PROMPT_ARGUMENTS: usize = 32;
const MAX_ARGUMENT_NAME_BYTES: usize = 128;
const MAX_ARGUMENT_VALUE_BYTES: usize = 8 * 1024;
const MAX_ARGUMENTS_TOTAL_BYTES: usize = 32 * 1024;
const MAX_MESSAGES: usize = 20;
const MAX_CONTENT_PARTS: usize = 8;
const MAX_TEXT_BYTES: usize = 40 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpPromptArgument {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub required: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpPromptEntry {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub arguments: Vec<McpPromptArgument>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpPromptPage {
    pub server: String,
    pub entries: Vec<McpPromptEntry>,
    pub next_cursor: Option<String>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum McpPromptContent {
    Text {
        text: String,
    },
    Image {
        #[serde(rename = "mimeType", skip_serializing_if = "Option::is_none")]
        mime_type: Option<String>,
        #[serde(rename = "dataOmitted")]
        data_omitted: bool,
    },
    Resource {
        uri: String,
        #[serde(rename = "mimeType", skip_serializing_if = "Option::is_none")]
        mime_type: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(rename = "binaryOmitted")]
        binary_omitted: bool,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpPromptMessage {
    pub role: String,
    pub content: Vec<McpPromptContent>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpPromptGet {
    pub server: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub messages: Vec<McpPromptMessage>,
    pub truncated: bool,
}

fn valid_prompt_name(name: &str) -> bool {
    !name.trim().is_empty()
        && name.len() <= MAX_PROMPT_NAME_BYTES
        && !name.chars().any(char::is_control)
}

fn valid_argument_name(name: &str) -> bool {
    !name.trim().is_empty()
        && name.len() <= MAX_ARGUMENT_NAME_BYTES
        && !name.chars().any(char::is_control)
}

pub(super) fn prompt_name(name: &str) -> Result<&str, String> {
    if valid_prompt_name(name) {
        Ok(name)
    } else {
        Err("Invalid MCP prompt name.".into())
    }
}

pub(super) fn cursor_param(cursor: &str) -> Result<&str, String> {
    if cursor.is_empty() || cursor.len() > MAX_LOCATOR_BYTES || cursor.chars().any(char::is_control)
    {
        return Err("Invalid MCP prompt cursor.".into());
    }
    Ok(cursor)
}

pub(super) fn arguments_value(arguments: &BTreeMap<String, String>) -> Result<Value, String> {
    if arguments.len() > MAX_PROMPT_ARGUMENTS {
        return Err("Too many MCP prompt arguments.".into());
    }
    let mut total = 0usize;
    for (name, value) in arguments {
        if !valid_argument_name(name) {
            return Err("Invalid MCP prompt argument name.".into());
        }
        if value.len() > MAX_ARGUMENT_VALUE_BYTES || value.contains('\0') {
            return Err("Invalid MCP prompt argument value.".into());
        }
        total = total.saturating_add(name.len() + value.len());
    }
    if total > MAX_ARGUMENTS_TOTAL_BYTES {
        return Err("MCP prompt arguments exceed the size limit.".into());
    }
    serde_json::to_value(arguments).map_err(|_| "Could not encode MCP prompt arguments.".into())
}

fn field<'a>(value: &'a Value, name: &str) -> Option<&'a str> {
    value.get(name)?.as_str()
}

fn metadata(value: &Value, name: &str, max: usize) -> Option<String> {
    field(value, name).map(|text| truncate_utf8_prefix(text, max).to_owned())
}

pub(super) fn parse_page(
    server: &str,
    value: Value,
    cursor: Option<&str>,
) -> Result<McpPromptPage, String> {
    let array = value
        .get("prompts")
        .and_then(Value::as_array)
        .ok_or("Invalid MCP prompt list response.")?;
    let next_cursor = match value.get("nextCursor") {
        None | Some(Value::Null) => None,
        Some(entry) => {
            let next = entry
                .as_str()
                .ok_or("Invalid MCP prompt cursor response.")?;
            cursor_param(next)?;
            if Some(next) == cursor {
                return Err("The MCP server repeated its prompt cursor.".into());
            }
            Some(next.to_owned())
        }
    };
    let mut page = McpPromptPage {
        server: server.to_owned(),
        entries: Vec::new(),
        next_cursor,
        truncated: false,
    };
    let mut budget = MAX_TOOL_BYTES.saturating_sub(8 * 1024);
    for item in array {
        let Some(name) = field(item, "name").filter(|name| valid_prompt_name(name)) else {
            continue;
        };
        let mut arguments = Vec::new();
        if let Some(items) = item.get("arguments").and_then(Value::as_array) {
            for argument in items {
                let Some(arg_name) =
                    field(argument, "name").filter(|name| valid_argument_name(name))
                else {
                    continue;
                };
                if arguments.len() >= MAX_PROMPT_ARGUMENTS {
                    break;
                }
                arguments.push(McpPromptArgument {
                    name: arg_name.to_owned(),
                    description: metadata(argument, "description", MAX_DESCRIPTION_BYTES),
                    required: argument
                        .get("required")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                });
            }
        }
        let entry = McpPromptEntry {
            name: name.to_owned(),
            title: metadata(item, "title", MAX_TITLE_BYTES),
            description: metadata(item, "description", MAX_DESCRIPTION_BYTES),
            arguments,
        };
        let bytes = serde_json::to_vec(&entry)
            .map_err(|_| "Could not encode MCP prompt entry.")?
            .len()
            + 1;
        if bytes > budget || page.entries.len() >= MAX_PAGE_ENTRIES {
            page.truncated = true;
            break;
        }
        budget -= bytes;
        page.entries.push(entry);
    }
    Ok(page)
}

fn parse_content(
    item: &Value,
    remaining: &mut usize,
    truncated: &mut bool,
) -> Option<McpPromptContent> {
    match item.get("type").and_then(Value::as_str)? {
        "text" => {
            let text = item.get("text").and_then(Value::as_str)?;
            let prefix = truncate_utf8_prefix(text, *remaining);
            *remaining -= prefix.len();
            *truncated |= prefix.len() != text.len();
            Some(McpPromptContent::Text {
                text: prefix.to_owned(),
            })
        }
        "image" => {
            let data = item.get("data").and_then(Value::as_str)?;
            Some(McpPromptContent::Image {
                mime_type: metadata(item, "mimeType", 128),
                data_omitted: !data.is_empty(),
            })
        }
        "resource" => {
            let resource = item.get("resource")?;
            let mime = metadata(resource, "mimeType", 128);
            let uri = field(resource, "uri")
                .filter(|uri| resources::valid_uri(uri))
                .filter(|uri| !resources::is_app(uri, mime.as_deref()))?;
            let text = match field(resource, "text") {
                Some(text) => {
                    let prefix = truncate_utf8_prefix(text, *remaining);
                    *remaining -= prefix.len();
                    *truncated |= prefix.len() != text.len();
                    Some(prefix.to_owned())
                }
                None => None,
            };
            let binary_omitted =
                text.is_none() && field(resource, "blob").is_some_and(|blob| !blob.is_empty());
            if text.is_none() && !binary_omitted {
                return None;
            }
            Some(McpPromptContent::Resource {
                uri: uri.to_owned(),
                mime_type: mime,
                text,
                binary_omitted,
            })
        }
        "resource_link" => {
            let mime = field(item, "mimeType");
            let uri = field(item, "uri")
                .filter(|uri| resources::valid_uri(uri))
                .filter(|uri| !resources::is_app(uri, mime))?;
            let label = field(item, "name").unwrap_or(uri);
            let text = format!("{}: {}", truncate_utf8_prefix(label, 256), uri);
            let prefix = truncate_utf8_prefix(&text, *remaining);
            *remaining -= prefix.len();
            *truncated |= prefix.len() != text.len();
            Some(McpPromptContent::Text {
                text: prefix.to_owned(),
            })
        }
        _ => None,
    }
}

pub(super) fn parse_get(server: &str, name: &str, value: Value) -> Result<McpPromptGet, String> {
    let array = value
        .get("messages")
        .and_then(Value::as_array)
        .ok_or("Invalid MCP prompt response.")?;
    let mut result = McpPromptGet {
        server: server.to_owned(),
        name: name.to_owned(),
        description: metadata(&value, "description", MAX_DESCRIPTION_BYTES),
        messages: Vec::new(),
        truncated: false,
    };
    let mut remaining = MAX_TEXT_BYTES;
    for message in array {
        if result.messages.len() >= MAX_MESSAGES {
            result.truncated = true;
            break;
        }
        let role = match field(message, "role") {
            Some("user") => "user",
            Some("assistant") => "assistant",
            _ => continue,
        };
        let mut content = Vec::new();
        match message.get("content") {
            Some(Value::Array(items)) => {
                for item in items {
                    if content.len() >= MAX_CONTENT_PARTS {
                        result.truncated = true;
                        break;
                    }
                    if let Some(part) = parse_content(item, &mut remaining, &mut result.truncated) {
                        content.push(part);
                    }
                }
            }
            Some(item) if item.is_object() => {
                if let Some(part) = parse_content(item, &mut remaining, &mut result.truncated) {
                    content.push(part);
                }
            }
            _ => continue,
        }
        if content.is_empty() {
            continue;
        }
        result.messages.push(McpPromptMessage {
            role: role.to_owned(),
            content,
        });
    }
    if result.messages.is_empty() {
        return Err("The server returned no supported prompt content.".into());
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn list_page_parses_prompt_arguments_and_cursor() {
        let page = parse_page(
            "notes",
            json!({
                "prompts": [{
                    "name": "review",
                    "title": "Review",
                    "description": "Review code",
                    "arguments": [
                        {"name": "code", "description": "Source", "required": true},
                        {"name": "style"}
                    ]
                }],
                "nextCursor": "page-2"
            }),
            None,
        )
        .unwrap();
        assert_eq!(page.server, "notes");
        assert_eq!(page.entries.len(), 1);
        assert_eq!(page.entries[0].name, "review");
        assert_eq!(page.entries[0].title.as_deref(), Some("Review"));
        assert_eq!(page.entries[0].arguments.len(), 2);
        assert!(page.entries[0].arguments[0].required);
        assert!(!page.entries[0].arguments[1].required);
        assert_eq!(page.next_cursor.as_deref(), Some("page-2"));
        assert!(!page.truncated);
        let encoded = serde_json::to_value(&page).unwrap();
        assert_eq!(encoded["nextCursor"], "page-2");
        assert_eq!(encoded["entries"][0]["arguments"][0]["name"], "code");
    }

    #[test]
    fn list_page_rejects_repeated_or_invalid_cursor_and_caps_entries() {
        let repeated = parse_page(
            "notes",
            json!({"prompts": [], "nextCursor": "same"}),
            Some("same"),
        )
        .unwrap_err();
        assert!(repeated.contains("repeated"));
        assert!(parse_page("notes", json!({"prompts": [], "nextCursor": 7}), None).is_err());
        assert!(parse_page("notes", json!({}), None).is_err());

        let prompts: Vec<_> = (0..60)
            .map(|index| json!({"name": format!("prompt_{index:02}")}))
            .collect();
        let page = parse_page("notes", json!({"prompts": prompts}), None).unwrap();
        assert_eq!(page.entries.len(), MAX_PAGE_ENTRIES);
        assert!(page.truncated);
    }

    #[test]
    fn list_page_skips_invalid_names_and_bounds_arguments() {
        let arguments: Vec<_> = (0..40)
            .map(|index| json!({"name": format!("arg_{index:02}")}))
            .collect();
        let page = parse_page(
            "notes",
            json!({"prompts": [
                {"description": "missing name"},
                {"name": ""},
                {"name": "bad\u{0007}name"},
                {"name": "ok", "arguments": arguments}
            ]}),
            None,
        )
        .unwrap();
        assert_eq!(page.entries.len(), 1);
        assert_eq!(page.entries[0].name, "ok");
        assert_eq!(page.entries[0].arguments.len(), MAX_PROMPT_ARGUMENTS);
    }

    #[test]
    fn get_parses_text_image_and_resource_and_rejects_empty_result() {
        let get = parse_get(
            "notes",
            "review",
            json!({
                "description": "Review prompt",
                "messages": [
                    {"role": "user", "content": {"type": "text", "text": "hello"}},
                    {"role": "assistant", "content": [
                        {"type": "image", "mimeType": "image/png", "data": "aGVsbG8="},
                        {"type": "resource", "resource": {"uri": "notes://doc", "mimeType": "text/plain", "text": "body"}},
                        {"type": "resource", "resource": {"uri": "notes://blob", "mimeType": "application/octet-stream", "blob": "AA=="}},
                        {"type": "resource", "resource": {"uri": "ui://notes/preview", "text": "hidden"}},
                        {"type": "unknown"}
                    ]},
                    {"role": "system", "content": {"type": "text", "text": "ignored"}}
                ]
            }),
        )
        .unwrap();
        assert_eq!(get.description.as_deref(), Some("Review prompt"));
        assert_eq!(get.messages.len(), 2);
        assert_eq!(get.messages[0].role, "user");
        assert_eq!(
            get.messages[0].content,
            vec![McpPromptContent::Text {
                text: "hello".into()
            }]
        );
        assert_eq!(get.messages[1].content.len(), 3);
        assert_eq!(
            get.messages[1].content[0],
            McpPromptContent::Image {
                mime_type: Some("image/png".into()),
                data_omitted: true,
            }
        );
        assert_eq!(
            get.messages[1].content[1],
            McpPromptContent::Resource {
                uri: "notes://doc".into(),
                mime_type: Some("text/plain".into()),
                text: Some("body".into()),
                binary_omitted: false,
            }
        );
        assert_eq!(
            get.messages[1].content[2],
            McpPromptContent::Resource {
                uri: "notes://blob".into(),
                mime_type: Some("application/octet-stream".into()),
                text: None,
                binary_omitted: true,
            }
        );

        let err = parse_get(
            "notes",
            "review",
            json!({"messages": [{"role": "system", "content": {"type": "text", "text": "x"}}]}),
        )
        .unwrap_err();
        assert!(err.contains("no supported prompt content"));
        assert!(parse_get("notes", "review", json!({})).is_err());
    }

    #[test]
    fn get_truncates_text_and_message_count() {
        let big = "a".repeat(MAX_TEXT_BYTES + 100);
        let get = parse_get(
            "notes",
            "review",
            json!({"messages": [{"role": "user", "content": {"type": "text", "text": big}}]}),
        )
        .unwrap();
        assert!(get.truncated);
        let McpPromptContent::Text { text } = &get.messages[0].content[0] else {
            panic!("expected text");
        };
        assert_eq!(text.len(), MAX_TEXT_BYTES);

        let messages: Vec<_> = (0..(MAX_MESSAGES + 5))
            .map(|_| json!({"role": "user", "content": {"type": "text", "text": "x"}}))
            .collect();
        let get = parse_get("notes", "review", json!({"messages": messages})).unwrap();
        assert_eq!(get.messages.len(), MAX_MESSAGES);
        assert!(get.truncated);
    }

    #[test]
    fn validates_prompt_name_and_arguments() {
        assert_eq!(prompt_name("review").unwrap(), "review");
        assert!(prompt_name("").is_err());
        assert!(prompt_name("bad\u{0001}name").is_err());
        assert!(prompt_name(&"x".repeat(MAX_PROMPT_NAME_BYTES + 1)).is_err());

        let mut arguments = BTreeMap::new();
        arguments.insert("code".to_string(), "fn main() {}\n".to_string());
        assert_eq!(
            arguments_value(&arguments).unwrap(),
            json!({"code": "fn main() {}\n"})
        );
        let mut too_many = BTreeMap::new();
        for index in 0..=MAX_PROMPT_ARGUMENTS {
            too_many.insert(format!("arg_{index}"), "x".to_string());
        }
        assert!(arguments_value(&too_many).is_err());
        let mut bad_name = BTreeMap::new();
        bad_name.insert("bad\nkey".to_string(), "x".to_string());
        assert!(arguments_value(&bad_name).is_err());
        let mut too_large = BTreeMap::new();
        too_large.insert("code".to_string(), "x".repeat(MAX_ARGUMENT_VALUE_BYTES + 1));
        assert!(arguments_value(&too_large).is_err());
        let mut null = BTreeMap::new();
        null.insert("code".to_string(), "a\0b".to_string());
        assert!(arguments_value(&null).is_err());
    }
}
