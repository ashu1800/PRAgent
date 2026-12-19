use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::llm::ToolDefinition;

pub const TODO_WRITE_TOOL_NAME: &str = "todo_write";
pub const MAX_TODO_ITEMS: usize = 50;
const MAX_TODO_ID_CHARS: usize = 80;
const MAX_TODO_CONTENT_CHARS: usize = 500;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TodoStatus {
    Pending,
    InProgress,
    Completed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TodoItem {
    pub id: String,
    pub content: String,
    pub status: TodoStatus,
}

pub const TODO_PLANNING_INSTRUCTIONS: &str = r#"## Task planning with todoList

The built-in todoList tool (`todo_write`) is available for this session because the Timeline plugin is not enabled.
- Use `todo_write` when the work has multiple substantial steps or deliverables that benefit from a visible plan. For a small self-contained question or a single localized edit, work directly without creating a todo list.
- On the first todoList call, send the complete ordered list with unique short `id` values, concise outcome-based `content`, and a `status` of `pending`, `in_progress`, or `completed`.
- Keep at most one item `in_progress` while working. Mark an item `completed` as soon as it is genuinely finished, and update the list at meaningful milestones or when scope changes.
- Every `todo_write` call replaces the whole list. Always send all current items in the desired order, including unchanged and completed items; never patch only a subset.
- Send an empty `todos` array only when the list should be cleared. Otherwise keep completed items so the final state remains visible.
- Write todo content in the language of the user's current request. Do not mention the internal tool protocol or todoList UI unless the user asks."#;

pub fn todo_write_tool_definition() -> ToolDefinition {
    ToolDefinition {
        name: TODO_WRITE_TOOL_NAME.to_string(),
        description: format!(
            "Replace the current session todoList with the complete ordered list (max {MAX_TODO_ITEMS} items). \
Use this to plan and track multi-step work: send all current items on every call, including unchanged and completed items. \
Each item needs a unique `id`, concise `content`, and `status` (`pending`, `in_progress`, or `completed`). \
At most one item may be `in_progress`. Send an empty array to clear the list."
        ),
        parameters: serde_json::json!({
            "type": "object",
            "properties": {
                "todos": {
                    "type": "array",
                    "description": "Complete ordered todo list to replace the current one. Empty array clears the list.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": {
                                "type": "string",
                                "description": "Stable unique ID within the list, 1–80 characters."
                            },
                            "content": {
                                "type": "string",
                                "description": "Short outcome-based task description, 1–500 characters."
                            },
                            "status": {
                                "type": "string",
                                "enum": ["pending", "in_progress", "completed"],
                                "description": "pending=not started, in_progress=currently working, completed=finished and verified."
                            }
                        },
                        "required": ["id", "content", "status"]
                    }
                }
            },
            "required": ["todos"]
        }),
    }
}

fn normalize_single_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn parse_todo_write_args(args: &Value) -> Result<Vec<TodoItem>, String> {
    let object = args
        .as_object()
        .ok_or_else(|| "`todo_write` arguments must be an object.".to_string())?;
    let array = object
        .get("todos")
        .ok_or_else(|| "Missing required `todos` array.".to_string())?
        .as_array()
        .ok_or_else(|| "`todos` must be an array.".to_string())?;
    if array.len() > MAX_TODO_ITEMS {
        return Err(format!(
            "`todos` supports at most {MAX_TODO_ITEMS} items (received {}).",
            array.len()
        ));
    }

    let mut seen_ids = HashSet::with_capacity(array.len());
    let mut items = Vec::with_capacity(array.len());
    let mut in_progress_id: Option<&str> = None;

    for (index, value) in array.iter().enumerate() {
        let item = value
            .as_object()
            .ok_or_else(|| format!("`todos[{index}]` must be an object."))?;

        let raw_id = item
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("`todos[{index}].id` is required and must be a string."))?;
        let id = raw_id.trim();
        let id_chars = id.chars().count();
        if id.is_empty() || id_chars > MAX_TODO_ID_CHARS {
            return Err(format!(
                "`todos[{index}].id` must be 1–{MAX_TODO_ID_CHARS} characters after trimming."
            ));
        }
        if id.chars().any(char::is_control) {
            return Err(format!(
                "`todos[{index}].id` must not contain control characters."
            ));
        }
        if !seen_ids.insert(id.to_string()) {
            return Err(format!("Duplicate todo id `{id}` in `todos`."));
        }

        let raw_content = item
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("`todos[{index}].content` is required and must be a string."))?;
        let content = normalize_single_line(raw_content);
        let content_chars = content.chars().count();
        if content.is_empty() || content_chars > MAX_TODO_CONTENT_CHARS {
            return Err(format!(
                "`todos[{index}].content` must be 1–{MAX_TODO_CONTENT_CHARS} non-whitespace characters."
            ));
        }

        let status = match item.get("status").and_then(Value::as_str) {
            Some("pending") => TodoStatus::Pending,
            Some("in_progress") => TodoStatus::InProgress,
            Some("completed") => TodoStatus::Completed,
            Some(other) => {
                return Err(format!(
                    "`todos[{index}].status` must be one of pending, in_progress, completed (got `{other}`)."
                ))
            }
            None => {
                return Err(format!(
                    "`todos[{index}].status` is required and must be pending, in_progress, or completed."
                ))
            }
        };
        if status == TodoStatus::InProgress {
            if let Some(existing) = in_progress_id {
                return Err(format!(
                    "At most one todo item may be `in_progress` (got `{existing}` and `{id}`)."
                ));
            }
            in_progress_id = Some(id);
        }

        items.push(TodoItem {
            id: id.to_string(),
            content,
            status,
        });
    }

    Ok(items)
}

fn status_label(status: TodoStatus) -> &'static str {
    match status {
        TodoStatus::Pending => "pending",
        TodoStatus::InProgress => "in_progress",
        TodoStatus::Completed => "completed",
    }
}

/// 只恢复压缩时尚未完成的任务，后续工具结果会按顺序覆盖这份快照。
pub fn format_current_todo_reminder(todos: &[TodoItem]) -> Option<String> {
    let completed = todos
        .iter()
        .filter(|item| item.status == TodoStatus::Completed)
        .count();
    if completed == todos.len() {
        return None;
    }
    let mut lines = vec![format!(
        "todoList at compaction ({completed}/{} completed). Later successful `todo_write` results supersede this snapshot:",
        todos.len()
    )];
    for item in todos {
        lines.push(format!(
            "- [{}] `{}`: {}",
            status_label(item.status),
            item.id,
            item.content
        ));
    }
    lines.push(
        "Call `todo_write` with the complete updated list to change it; include all unchanged items."
            .to_string(),
    );
    Some(lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn todo(id: &str, content: &str, status: &str) -> Value {
        json!({ "id": id, "content": content, "status": status })
    }

    #[test]
    fn tool_definition_is_complete() {
        let def = todo_write_tool_definition();
        assert_eq!(def.name, TODO_WRITE_TOOL_NAME);
        let props = &def.parameters["properties"];
        assert_eq!(props["todos"]["type"], "array");
        assert_eq!(
            props["todos"]["items"]["required"],
            json!(["id", "content", "status"])
        );
        assert_eq!(
            props["todos"]["items"]["properties"]["status"]["enum"],
            json!(["pending", "in_progress", "completed"])
        );
        assert_eq!(def.parameters["required"], json!(["todos"]));
    }

    #[test]
    fn parses_and_normalizes_valid_list() {
        let parsed = parse_todo_write_args(&json!({
            "todos": [
                todo(" inspect ", "  Inspect   relevant\n files  ", "completed"),
                todo("edit", "Implement todoList", "in_progress"),
                todo("verify", "Run tests", "pending")
            ]
        }))
        .expect("valid list");
        assert_eq!(
            parsed,
            vec![
                TodoItem {
                    id: "inspect".into(),
                    content: "Inspect relevant files".into(),
                    status: TodoStatus::Completed,
                },
                TodoItem {
                    id: "edit".into(),
                    content: "Implement todoList".into(),
                    status: TodoStatus::InProgress,
                },
                TodoItem {
                    id: "verify".into(),
                    content: "Run tests".into(),
                    status: TodoStatus::Pending,
                },
            ]
        );
    }

    #[test]
    fn accepts_empty_list_to_clear() {
        let parsed = parse_todo_write_args(&json!({ "todos": [] })).expect("empty list");
        assert!(parsed.is_empty());
        assert_eq!(format_current_todo_reminder(&parsed), None);
    }

    #[test]
    fn rejects_invalid_arguments() {
        assert!(parse_todo_write_args(&json!([])).is_err());
        assert!(parse_todo_write_args(&json!({})).is_err());
        assert!(parse_todo_write_args(&json!({ "todos": "none" })).is_err());
        assert!(parse_todo_write_args(&json!({ "todos": ["x"] })).is_err());
        assert!(parse_todo_write_args(&json!({ "todos": [todo("", "x", "pending")] })).is_err());
        assert!(parse_todo_write_args(&json!({ "todos": [todo("a", "   ", "pending")] })).is_err());
        assert!(parse_todo_write_args(&json!({ "todos": [todo("a", "x", "doing")] })).is_err());
        assert!(
            parse_todo_write_args(&json!({ "todos": [{ "id": "a", "content": "x" }] })).is_err()
        );
    }

    #[test]
    fn rejects_duplicate_ids_and_multiple_in_progress() {
        let duplicate = parse_todo_write_args(&json!({
            "todos": [
                todo("a", "One", "pending"),
                todo(" a ", "Two", "pending")
            ]
        }))
        .unwrap_err();
        assert!(duplicate.contains("Duplicate todo id"));

        let multiple = parse_todo_write_args(&json!({
            "todos": [
                todo("a", "One", "in_progress"),
                todo("b", "Two", "in_progress")
            ]
        }))
        .unwrap_err();
        assert!(multiple.contains("At most one"));
    }

    #[test]
    fn enforces_length_and_item_limits() {
        let long_content = "x".repeat(MAX_TODO_CONTENT_CHARS + 1);
        assert!(parse_todo_write_args(&json!({
            "todos": [todo("a", &long_content, "pending")]
        }))
        .is_err());

        let long_id = "i".repeat(MAX_TODO_ID_CHARS + 1);
        assert!(parse_todo_write_args(&json!({
            "todos": [todo(&long_id, "x", "pending")]
        }))
        .is_err());

        let too_many: Vec<Value> = (0..=MAX_TODO_ITEMS)
            .map(|index| todo(&format!("t{index}"), "Task", "pending"))
            .collect();
        assert!(parse_todo_write_args(&json!({ "todos": too_many })).is_err());
    }

    #[test]
    fn restores_missing_active_todos_but_not_finished_lists() {
        let todos = [
            TodoItem {
                id: "a".into(),
                content: "Finished".into(),
                status: TodoStatus::Completed,
            },
            TodoItem {
                id: "b".into(),
                content: "Working".into(),
                status: TodoStatus::InProgress,
            },
        ];
        assert_eq!(format_current_todo_reminder(&todos[..1]), None);
        let reminder = format_current_todo_reminder(&todos).expect("reminder");
        assert!(reminder.contains("1/2 completed"));
        assert!(reminder.contains("- [completed] `a`: Finished"));
        assert!(reminder.contains("- [in_progress] `b`: Working"));
        assert!(reminder.contains("Call `todo_write`"));
    }
}
