use serde::ser::{Serialize, SerializeMap, Serializer};
use serde_json::Value;

/// 部分模型按工具声明的字段顺序流式输出。serde_json 默认按字母排序，
/// 会让 edits/content 先于 path 到达。只调整请求中这两个工具的属性顺序，
/// 不改变会话历史、工具调用参数或其他 JSON 的序列化方式。
pub(super) struct RequestBody<'a>(pub &'a Value);

impl Serialize for RequestBody<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let obj = match self.0 {
            Value::Array(items) => return serializer.collect_seq(items.iter().map(RequestBody)),
            Value::Object(obj) => obj,
            other => return other.serialize(serializer),
        };
        let mut map = serializer.serialize_map(Some(obj.len()))?;
        for (key, value) in obj {
            match key.as_str() {
                // OpenAI Chat 和 Gemini 分别多包一层 function 和 functionDeclarations。
                "tools" | "function" | "functionDeclarations" => {
                    map.serialize_entry(key, &RequestBody(value))?;
                }
                "parameters" | "input_schema"
                    if matches!(self.0["name"].as_str(), Some("edit" | "write")) =>
                {
                    map.serialize_entry(key, &RequestBody(value))?;
                }
                "properties" => {
                    map.serialize_entry(key, &PathFirst(value))?;
                }
                _ => map.serialize_entry(key, value)?,
            }
        }
        map.end()
    }
}

struct PathFirst<'a>(&'a Value);

impl Serialize for PathFirst<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let Some(properties) = self.0.as_object() else {
            return self.0.serialize(serializer);
        };
        let Some(path) = properties.get("file_path") else {
            return properties.serialize(serializer);
        };
        let mut map = serializer.serialize_map(Some(properties.len()))?;
        map.serialize_entry("file_path", path)?;
        for (key, value) in properties {
            if key != "file_path" {
                map.serialize_entry(key, value)?;
            }
        }
        map.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::{edit::EditTool, write::WriteTool, AgentTool};
    use serde_json::json;

    #[test]
    fn leaves_other_tools_and_history_unchanged() {
        let schema = json!({"properties": {"content": {}, "path": {}}});
        let body = json!({
            "tools": [{"name": "other", "parameters": schema}],
            "messages": [{"name": "write", "parameters": schema}]
        });
        let wire = serde_json::to_string(&RequestBody(&body)).unwrap();
        assert_eq!(wire, body.to_string());
    }

    #[test]
    fn file_tools_declare_file_path_before_body_across_providers() {
        for tool in [EditTool.definition(), WriteTool.definition()] {
            let function = json!({"name": tool.name, "parameters": tool.parameters});
            for declaration in [
                function.clone(),
                json!({"type": "function", "function": function}),
                json!({"name": tool.name, "input_schema": tool.parameters}),
                json!({"functionDeclarations": [function]}),
            ] {
                let body = json!({"tools": [declaration], "messages": [{"content": "path"}]});
                let wire = serde_json::to_string(&RequestBody(&body)).unwrap();
                assert!(wire.contains(r#""properties":{"file_path":"#), "{wire}");
                assert_eq!(serde_json::from_str::<Value>(&wire).unwrap(), body);
            }
        }
    }
}
